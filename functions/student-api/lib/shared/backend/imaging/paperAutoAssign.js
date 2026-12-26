'use strict'

/**
 * 整卷提交「学员只上传提交，系统自动识别归属」的纯逻辑：
 * - 视觉模型判定每页朝向，并给出当前原图坐标系下的题目作答区域 crop（服务端按旋转/去边换算到正立后坐标）；
 * - 统一由视觉模型识别：模型未给出结果的页记为 missing（不按页序猜测、不补位），由调用方明确报错让学员重试；
 * - 题目匹配：支持题目 ID、题号（第一题 / 题目一 / 1 / Q1 / 一、）与标题包含匹配。
 */

const { normalizeCrop } = require('../submission/paperSubmission')

const AUTO_ASSIGN_VISION_TIMEOUT_MS = 12000
/** 切分结果校对（输出前二次校验）超时：失败不阻断主流程，沿用初版 crop */
const AUTO_ASSIGN_VERIFY_TIMEOUT_MS = 8000
const AUTO_ASSIGN_CONCURRENCY = 4
/** 视觉批量识别总预算（毫秒）；逐页由前端分次调用，超时页会明确失败提示重试 */
const AUTO_ASSIGN_TOTAL_BUDGET_MS = 34000

const CN_DIGIT = Object.freeze({
  零: 0,
  〇: 0,
  一: 1,
  壹: 1,
  二: 2,
  两: 2,
  贰: 2,
  三: 3,
  叁: 3,
  四: 4,
  肆: 4,
  五: 5,
  伍: 5,
  六: 6,
  陆: 6,
  七: 7,
  柒: 7,
  八: 8,
  捌: 8,
  九: 9,
  玖: 9
})

/** 中文/阿拉伯混合数字转整数（一 ~ 九十九），解析不出返回 null */
function parseChineseNumber(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  if (/^\d+$/.test(raw)) return Number(raw)
  let total = 0
  let current = 0
  let seen = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '十' || ch === '拾') {
      total += (current || 1) * 10
      current = 0
      seen = true
    } else if (ch === '百' || ch === '佰') {
      total += (current || 1) * 100
      current = 0
      seen = true
    } else if (CN_DIGIT[ch] !== undefined) {
      current = CN_DIGIT[ch]
      seen = true
    } else {
      return null
    }
  }
  if (!seen) return null
  return total + current
}

/** 从题号/标签里提取序号（阿拉伯数字或中文数字）；提取不出返回 null */
function extractQuestionOrdinal(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim()
  if (!text) return null
  const digit = text.match(/\d+/)
  if (digit) {
    const num = Number(digit[0])
    return Number.isFinite(num) && num > 0 ? num : null
  }
  // 中文数字可能被「题目」「第」「题」等包围：找出最长连续中文数字段
  const cnMatch = text.match(/[零〇一壹二两贰三叁四肆五伍六陆七柒八捌九玖十拾百佰]+/)
  if (cnMatch) return parseChineseNumber(cnMatch[0])
  return null
}

function normalizeQuestionId(question, index) {
  return String(
    (question && (question.question_id || question.id || question._id)) || `question-${index + 1}`
  )
}

function normalizeQuestionLabelText(raw) {
  return String(raw === undefined || raw === null ? '' : raw)
    .toLowerCase()
    .replace(/[\s\u3000]/g, '')
    .replace(/[【】\[\]（）()：:、，,。.\-—_]/g, '')
    .replace(/^(第|题目|试题|问题|question|q)/i, '')
    .replace(/(题|小题|大题)$/i, '')
}

/**
 * 将模型/文本返回的题目标签匹配到本卷题目（按顺序排好）。
 * @returns {string} 匹配到的 question_id；匹配不到返回 ''
 */
function matchQuestionLabel(raw, questions) {
  const list = Array.isArray(questions) ? questions.filter(Boolean) : []
  if (!list.length) return ''
  const input = String(raw === undefined || raw === null ? '' : raw).trim()
  if (!input) return ''
  const byId = list.find(function (q, index) {
    return normalizeQuestionId(q, index) === input
  })
  if (byId) return normalizeQuestionId(byId, list.indexOf(byId))

  const targetNorm = normalizeQuestionLabelText(input)
  // 1) 精确题号比对：规范化后相同
  for (let i = 0; i < list.length; i += 1) {
    const q = list[i]
    const no = String((q && (q.question_no || q.no)) || '')
    if (!no) continue
    if (normalizeQuestionLabelText(no) === targetNorm) return normalizeQuestionId(q, i)
  }
  // 2) 标题包含/被包含匹配（标题至少 2 字，避免误命中）
  for (let i = 0; i < list.length; i += 1) {
    const q = list[i]
    const title = String((q && q.title) || '').trim()
    if (title.length >= 2 && (input.indexOf(title) !== -1 || title.indexOf(input) !== -1)) {
      return normalizeQuestionId(q, i)
    }
  }
  // 3) 序号匹配：优先与题目 question_no 中的序号一致，其次按 1..N 映射到题目顺序
  const ordinal = extractQuestionOrdinal(input)
  if (ordinal === null) return ''
  for (let i = 0; i < list.length; i += 1) {
    const qNo = String((list[i] && (list[i].question_no || list[i].no)) || '')
    if (!qNo) continue
    if (extractQuestionOrdinal(qNo) === ordinal) return normalizeQuestionId(list[i], i)
  }
  if (ordinal >= 1 && ordinal <= list.length) {
    return normalizeQuestionId(list[ordinal - 1], ordinal - 1)
  }
  return ''
}

function stripDecorations(text) {
  let out = String(text || '').trim()
  out = out.replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '').trim()
  const fence = out.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/)
  if (fence) out = fence[1].trim()
  return out
}

function readTextContent(content) {
  if (typeof content === 'string') return stripDecorations(content)
  if (Array.isArray(content)) {
    const parts = content
      .map(function (item) {
        if (typeof item === 'string') return item
        if (item && typeof item.text === 'string') return item.text
        if (item && typeof item.content === 'string') return item.content
        return ''
      })
      .filter(Boolean)
    return stripDecorations(parts.join('\n'))
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return stripDecorations(content.text)
    if (typeof content.content === 'string') return stripDecorations(content.content)
  }
  return ''
}

/** 从视觉模型返回文本解析 {rotate, items:[{label, crop}]}；解析不出返回 null */
/**
 * 模型返回的裁切框容错归一化：
 * 提示词要求「右侧/底部要到照片边缘或越过边框」，模型常给出略超出 1 的坐标（如 x+width=1.04）。
 * 旧逻辑直接判非法丢弃 → 那一题就像没识别到一样（整卷报「未识别到部分题目的作答区域」）。
 * 这里先按严格规则归一；不合法但框体大部分落在图内（与图内交集 ≥60%）时，把越界部分夹回 [0,1]；
 * 真正跑到图外（交集很小/坐标非数字/过小）仍返回 null，不误按整页切。
 */
function normalizeModelCrop(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const strict = normalizeCrop(raw)
  if (strict) return strict
  const toNum = function (v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return NaN
    return Number(v)
  }
  const x = toNum(raw.x)
  const y = toNum(raw.y)
  const width = toNum(raw.width)
  const height = toNum(raw.height)
  if (![x, y, width, height].every(function (v) { return Number.isFinite(v) })) return null
  if (width <= 0 || height <= 0) return null
  const left = Math.max(0, x)
  const top = Math.max(0, y)
  const right = Math.min(1, x + width)
  const bottom = Math.min(1, y + height)
  const insideW = right - left
  const insideH = bottom - top
  const minSide = 0.02
  if (insideW < minSide || insideH < minSide) return null
  if ((insideW * insideH) / (width * height) < 0.6) return null
  const round5 = function (v) { return Math.round(v * 100000) / 100000 }
  const rx = round5(left)
  const ry = round5(top)
  const rw = round5(Math.min(insideW, 1 - rx))
  const rh = round5(Math.min(insideH, 1 - ry))
  if (rw < minSide || rh < minSide) return null
  return { x: rx, y: ry, width: rw, height: rh }
}

function parseAutoAssignModelText(text) {
  const raw = stripDecorations(text)
  if (!raw) return null
  let parsed = null
  const tryParse = function (source) {
    try {
      return JSON.parse(source)
    } catch (error) {
      return null
    }
  }
  parsed = tryParse(raw)
  if (!parsed) {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start !== -1 && end > start) parsed = tryParse(raw.slice(start, end + 1))
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  const rawRotate =
    parsed.rotate !== undefined
      ? parsed.rotate
      : parsed.rotation !== undefined
        ? parsed.rotation
        : parsed.angle
  let rotate = 0
  if (rawRotate !== undefined && rawRotate !== null && rawRotate !== '') {
    const num = Number(String(rawRotate).replace(/[^\d.-]/g, ''))
    if (Number.isFinite(num)) {
      const rounded = Math.round(num / 90) * 90
      rotate = ((rounded % 360) + 360) % 360
    }
  }
  let confidence = 0.8
  if (parsed.confidence !== undefined && parsed.confidence !== null && parsed.confidence !== '') {
    const conf = Number(parsed.confidence)
    if (Number.isFinite(conf)) confidence = Math.max(0, Math.min(1, conf))
  }

  const rawItems =
    (Array.isArray(parsed.questions) && parsed.questions) ||
    (Array.isArray(parsed.items) && parsed.items) ||
    (Array.isArray(parsed.assignments) && parsed.assignments) ||
    (Array.isArray(parsed.results) && parsed.results) ||
    []
  const items = []
  for (let i = 0; i < rawItems.length; i += 1) {
    // 支持 crops 数组（一题多块）与旧版单个 crop：统一拆成扁平切片
    const item = rawItems[i]
    let label = ''
    let cropList = []
    let cropProvided = false
    if (typeof item === 'string' || typeof item === 'number') {
      label = String(item)
    } else if (item && typeof item === 'object') {
      label = String(
        item.no !== undefined
          ? item.no
          : item.question_no !== undefined
            ? item.question_no
            : item.question_id !== undefined
              ? item.question_id
              : item.label !== undefined
                ? item.label
                : item.title !== undefined
                  ? item.title
                  : item.index !== undefined
                    ? item.index
                    : item.id !== undefined
                      ? item.id
                      : ''
      )
      const areaSource =
        item.crops !== undefined
          ? item.crops
          : item.parts !== undefined
            ? item.parts
            : item.regions !== undefined
              ? item.regions
              : item.crop !== undefined
                ? item.crop
                : item.region !== undefined
                  ? item.region
                  : item.bbox
      if (areaSource !== undefined) {
        cropProvided = true
        const list = Array.isArray(areaSource) ? areaSource : [areaSource]
        for (let k = 0; k < list.length; k += 1) {
          const rawCrop = list[k] && typeof list[k] === 'object' && list[k].crop !== undefined ? list[k].crop : list[k]
          if (rawCrop && typeof rawCrop === 'object') {
            let normalized = normalizeCrop(rawCrop)
            // 模型给的框略超出图片边缘（贴边作答框常见）：夹回图内而不是整题丢弃
            if (!normalized) normalized = normalizeModelCrop(rawCrop)
            if (normalized) cropList.push(normalized)
          }
        }
        if (!cropList.length) {
          // 模型明确给了 crops 但全部非法：跳过该题，不误按整页切
          continue
        }
      }
    }
    label = label.trim()
    if (!label) continue
    if (!cropProvided) {
      items.push({ label: label, crop: null })
      continue
    }
    for (let k = 0; k < cropList.length; k += 1) {
      items.push({ label: label, crop: cropList[k] })
    }
  }
  return { rotate: rotate, confidence: confidence, items: items }
}

/**
 * 方向 + 题目归属合并的一次调用提示词（并发 B：方向与归属合并为一次视觉调用，省一半调用）。
 * 与 buildAutoAssignPrompt 输出同形（rotate 有真实值而不是固定 0），可直接交给 parseAutoAssignModelText。
 */
function buildCombinedVisionPrompt(questions) {
  const base = buildAutoAssignPrompt(questions)
    .replace('已经由系统转正（未裁切页面边缘，rotate 固定输出 0）', '可能是倒置/侧倒的（rotate 请如实输出旋转角度）')
    .replace('{"rotate":0,"confidence":0.9,', '{"rotate":0|90|180|270,"confidence":0.9,')
  return [
    base,
    '【方向判定（必填）】rotate 表示为了让文字正立，需要把当前图片顺时针旋转多少度：0=文字已经正立；90=文字侧倒，需顺时针转 90°；180=文字倒置，需转 180°；270=文字侧倒，需顺时针转 270°。',
    '特别注意：手机照片默认朝上（0°）是最容易出错的情况。若手写汉字/印刷字的字头朝下，或答题框/表格的横线竖着、文字整体倒置，必须返回 180（或 90/270），不要因为照片构图"看起来正常"就返回 0。',
    '若返回 rotate 不为 0，crops 坐标仍以【当前输入图片】的宽高为基准（系统会按 rotate 转正后换算）；不确定方向时 confidence 调低。'
  ].join('\n')
}

/**
 * 构造视觉模型「题目归属」提示词。
 * 注意：方向判定已由专用提示词完成、服务端已转正并去边；这里模型看到的就是最终图，
 * 所以 crop 直接以「当前输入图片」为坐标，不再做旋转换算。
 * crop 只框作答正文与作答框边框，排除页边留白/桌面/页眉页脚。
 */

function buildAutoAssignPrompt(questions) {
  const list = (Array.isArray(questions) ? questions : []).map(function (q, index) {
    return {
      no: String((q && (q.question_no || q.no)) || `第 ${index + 1} 题`),
      title: String((q && q.title) || '')
    }
  })
  return [
    '你是试卷作答图片整理器。输入是学员整卷作答中的一页照片，已经由系统转正（未裁切页面边缘，rotate 固定输出 0）。',
    '请判断这一页包含本卷哪些题目（只能从下面题目清单里选），并给出每个题目在【当前输入图片】上的每一块作答区域：坐标以当前图片宽高为基准，相对整图归一化 {"x":0~1,"y":0~1,"width":0~1,"height":0~1}（x,y 为区域左上角，宽高为区域尺寸）。',
    '【切块规则——一题多块有严格限制】同一道题在本页通常只有 1 块。只有中间确实被其它题目、明显空白分隔或不同答题框隔开的「两块」作答区域（一题多块仅限这两块），才在该题的 crops 数组里各给一个 crop（同一题同一页最多 2 块）。禁止把一个连续作答区按上下左右象限、行列网格、每几行拆成多块；也不要只框其中一块或把中间夹着其它题的一个大框全框进来。如果本题在本页只有一块，crops 里写 1 个。',
    '每一页只标注确实出现在本页的题目：如果某题作答只在其它页，本页不要为它给框；某道题跨页续写时，只在本页确实有续写内容的页上标出本页 crop。',
    '【关键——不能切掉作答内容 / 必须包含作答框边框 / 右侧与底部要留足】每个 crop 必须完整覆盖该块的全部手写作答（含首字、首行、行尾、末字、标点、批注和涂改）。如果作答区域有印刷的答题框/方格/表格边框，crop 必须把整个边框（上、下、左、右四条边）完整包含在内，不能只框框内文字而把边框切掉；尤其是右侧与底部：x+width 与 y+height 必须到照片边缘或明显越过最右侧/最底部的边框与行尾文字，绝不能紧贴字迹结束（给出坐标后请再核对右边和底边是否留了余量）。边框外再留约 3%~5% 余量（右侧/底部至少 5%）。宁可整块稍大，也绝不能切掉笔迹、半个字或边框；不要把相邻题目的正文和边框框进来。',
    'crop 须排除页边留白、桌面背景、页眉页脚、试卷标题、页码等非作答内容；不要为了避开照片边缘的杂物而缩小或偏移 crop，更不要切掉作答框边框。',
    '【题与题的边界——严防切多 / 切少】一页有多道题时，必须为每一道在本页有作答的题目单独给出 crop，严禁漏题，也严禁把两道题合并进一个 crop（如果两题相邻或标题栏挨着，也必须以它们之间的标题栏/分隔为界拆开）。每个 crop 只能包含本题自己的作答内容与本题作答框边框：不得包含任何「第X题」标题栏、题号条、粉色/彩色分栏条或分隔条（例如第四题作答区上方的「第四题」粉色栏属于下一题标题，不能框进第三题/上一题的 crop），也不得包含上一题或下一题的作答文字与答题框；crop 上边界从本题标题栏下方（本题作答框上边框上方一点）开始，下边界在下一题标题栏上方结束。',
    '一页含多道题时，请分别给出各自区域（按纵向/横向切分），保证不重叠或尽量少重叠。',
    '不要转写作答文字，不要解释，只输出一个 JSON 对象，不要 markdown 代码块：',
    '{"rotate":0,"confidence":0.9,"questions":[{"no":"题目一","crops":[{"x":0,"y":0,"width":1,"height":0.4},{"x":0,"y":0.6,"width":1,"height":0.3}]},{"no":"题目二","crops":[{"x":0,"y":0.42,"width":1,"height":0.16}]}]}',
    '题目清单（no 必须原样使用清单中的 no；若这一页不属于清单中任何题目，questions 返回空数组）：',
    JSON.stringify(list)
  ].join('\n')
}

/**
 * 构造「切分结果校对」提示词：把初版 crop 交给视觉模型核对/修正，专门解决
 * 切多（包含上一题/下一题标题栏或作答区）、切少（漏题、把两题并成一题）和右侧/底部截断。
 */
function buildAutoAssignVerifyPrompt(questions, proposedItems) {
  const list = Array.isArray(questions) ? questions : []
  const noByQid = {}
  const promptList = list.map(function (q, index) {
    const qid = normalizeQuestionId(q, index)
    const no = String((q && (q.question_no || q.no)) || '第 ' + (index + 1) + ' 题')
    noByQid[qid] = no
    return { no: no, title: String((q && q.title) || '') }
  })
  const proposed = []
  ;(Array.isArray(proposedItems) ? proposedItems : []).forEach(function (item) {
    if (!item || typeof item !== 'object') return
    const label = String(item.label || '').trim()
    const qid = matchQuestionLabel(label, list)
    if (!qid) return
    const crop = item.crop ? normalizeCrop(item.crop) : null
    if (!crop) return
    proposed.push({ no: noByQid[qid] || label, crop: crop })
  })
  return [
    '你是试卷切分结果校对员。输入是学员整卷作答中的一页照片（已经由系统转正、未裁切页面边缘，rotate 固定输出 0），以及初版识别出的每道题裁切框（坐标以当前输入图片为基准，相对整图归一化 {"x":0~1,"y":0~1,"width":0~1,"height":0~1}）。',
    '请对照图片逐题核对初版裁切框，修正切多、切少、漏题与边界错位，输出修正后的最终切分 JSON：{"rotate":0,"confidence":0.9,"questions":[{"no":"题目一","crops":[{"x":0,"y":0,"width":1,"height":0.4}]}]}',
    '【必须严格遵守】',
    '1. 每个 crop 只能包含本题自己的作答内容与本题作答框的完整边框：绝不能包含上一题或下一题的作答文字、答题框；绝不能包含任何「第X题」标题栏、题号条、粉色/彩色分栏条或分隔条（如作答区上方的「第四题」粉色栏是下一题的标题，不能框进上一题/第三题的 crop）。crop 上边界必须在本题标题栏下方、本题作答框上边框上方一点；下边界必须在下一题标题栏上方结束。',
    '2. 本页上实际出现作答的每一道题都必须单独给出 crop，不得漏题；初版如果漏了某题或把两道题合并进一个 crop，必须拆开/补上分别给出；同一题在同一页只有连续一整块时只给 1 个 crop，明确被隔开的两块才给 2 个。',
    '3. 不得切掉本题作答框的右边框、下边框和行尾文字：crop 右/下边界留出约 3%~5% 余量（越过本题答题框右边框/下边框一点）；但不要越过下一题标题栏。',
    '4. 题目清单（no 必须原样使用清单中的 no；本页不属于清单中任何题目的作答不要给框）：',
    JSON.stringify(promptList),
    '5. 初版裁切框（供核对修正）：',
    JSON.stringify(proposed),
    '只输出最终 JSON，不要 markdown 代码块，不要解释。'
  ].join('\n')
}

/**
 * 合并校对结果与初版结果（纯逻辑）：
 * - 校对结果按题目覆盖初版（同一题以校对后的 crops 为准，解决切多/切少/并题）；
 * - 校对漏掉的初版题目保留初版 crop（避免校对模型漏输出导致整题丢失）；
 * - 校对额外发现、初版没有的题目也补进来；
 * - 无法匹配题目的条目原样保留（后续 planAutoAssignments 会忽略）。
 * @param {Array} originalItems [{label,crop}]
 * @param {Array} verifiedItems [{label,crop}]
 * @returns {Array} [{label,crop}]
 */
function mergeVerifiedAssignItems(originalItems, verifiedItems, questions) {
  const list = Array.isArray(questions) ? questions : []
  const collect = function (items) {
    const byQid = {}
    const rest = []
    ;(Array.isArray(items) ? items : []).forEach(function (item) {
      if (!item || typeof item !== 'object') return
      const qid = matchQuestionLabel(String(item.label || '').trim(), list)
      if (!qid) {
        if (item.label) rest.push({ label: item.label, crop: item.crop || null })
        return
      }
      if (!byQid[qid]) byQid[qid] = []
      byQid[qid].push({ crop: item.crop || null })
    })
    return { byQid: byQid, rest: rest }
  }
  const orig = collect(originalItems)
  const ver = collect(verifiedItems)
  const verKeys = Object.keys(ver.byQid)
  if (!verKeys.length) return Array.isArray(originalItems) ? originalItems.slice() : []
  const out = []
  const seen = {}
  Object.keys(orig.byQid).forEach(function (qid) {
    seen[qid] = true
    const source = ver.byQid[qid] && ver.byQid[qid].length ? ver.byQid[qid] : orig.byQid[qid]
    source.forEach(function (entry) {
      out.push({ label: qid, crop: entry.crop || null })
    })
  })
  verKeys.forEach(function (qid) {
    if (seen[qid]) return
    ver.byQid[qid].forEach(function (entry) {
      out.push({ label: qid, crop: entry.crop || null })
    })
  })
  orig.rest.forEach(function (item) { out.push(item) })
  return out
}

/** 同页不同题目的 crop 若仍相互重叠：按上下关系中点切开并留 0.4% 间隙，保证不会互相带入另一题内容 */
function clampCrossQuestionCrops(chosen) {
  const round6 = function (v) { return Math.round(v * 1000000) / 1000000 }
  const list = chosen.map(function (entry) {
    const c = entry.crop && typeof entry.crop === 'object' ? entry.crop : null
    return {
      qid: entry.qid,
      crop: c ? { x: Number(c.x), y: Number(c.y), width: Number(c.width), height: Number(c.height) } : null
    }
  })
  const boxes = list.filter(function (entry) {
    return entry.crop &&
      [entry.crop.x, entry.crop.y, entry.crop.width, entry.crop.height].every(function (v) { return Number.isFinite(v) })
  })
  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i]
        const b = boxes[j]
        if (a.qid === b.qid) continue
        const aC = a.crop
        const bC = b.crop
        const xOverlap = Math.min(aC.x + aC.width, bC.x + bC.width) - Math.max(aC.x, bC.x)
        if (xOverlap <= 0.02) continue
        const aBottom = aC.y + aC.height
        const bBottom = bC.y + bC.height
        const yOverlap = Math.min(aBottom, bBottom) - Math.max(aC.y, bC.y)
        if (yOverlap <= 0.008) continue
        const upper = aC.y <= bC.y ? a : b
        const lower = upper === a ? b : a
        const uC = upper.crop
        const lC = lower.crop
        const uTop = uC.y
        const uBottom = uC.y + uC.height
        const lTop = lC.y
        const lBottom = lC.y + lC.height
        if (lBottom - uTop < 0.06) continue
        const gap = 0.004
        let newUpperBottom
        let newLowerTop = lTop
        if (lTop - uTop >= 0.06) {
          // 主路径：模型常把上一题底边向下多画进下一题（提示词强调「底部要到照片边缘/越过边框」），
          // 以上一题底边直接回剪到「下一题 crop 顶部 - gap」：重叠区整段归下一题，
          // 不再按中点均分（均分会把下一题标题栏/作答框前半留给上一题切片）。
          newUpperBottom = Math.max(uTop + 0.02, Math.min(uBottom, lTop - gap))
        } else {
          // 异常：两题从几乎同一高度开始 → 按中点切开，至少保证不重叠、不切没
          let cut = (uBottom + lTop) / 2
          cut = Math.max(uTop + 0.02, Math.min(lBottom - 0.02, cut))
          newUpperBottom = Math.max(uTop + 0.02, cut - gap / 2)
          newLowerTop = Math.min(lBottom - 0.02, cut + gap / 2)
        }
        if (Math.abs(newUpperBottom - uBottom) > 1e-6) {
          uC.height = round6(Math.max(0.02, newUpperBottom - uTop))
          changed = true
        }
        if (Math.abs(newLowerTop - lTop) > 1e-6) {
          lower.crop.y = round6(newLowerTop)
          lower.crop.height = round6(Math.max(0.02, lBottom - newLowerTop))
          changed = true
        }
      }
    }
    if (!changed) break
  }
  boxes.forEach(function (entry) {
    entry.crop.x = round6(Math.max(0, Math.min(1 - 0.02, entry.crop.x)))
    entry.crop.y = round6(Math.max(0, Math.min(1 - 0.02, entry.crop.y)))
    entry.crop.width = round6(Math.max(0.02, Math.min(1 - entry.crop.x, entry.crop.width)))
    entry.crop.height = round6(Math.max(0.02, Math.min(1 - entry.crop.y, entry.crop.height)))
  })
  return list
}

/**
 * 相邻题目的切片外扩边界（纯逻辑）：落库前给每题 crop 向四周留 3.5%+ 余量时，
 * 只允许往空白方向扩，不能越过同页其它题目的 crop（否则会把下一题标题栏 / 作答框带进上一题切片）。
 * 返回与入参同序的相对边界 { left, top, right, bottom }：外扩后 crop 的左/上不得小于 left/top，
 * 右/下不得大于 right/bottom；始终保留原始 crop 本身。
 * @param {Array} assignments [{ page_id, question_id, crop }]
 * @param {number} gap 相邻题目 crop 之间保留的间隙（默认 0.003）
 */
function neighbourPadBounds(assignments, gap) {
  const list = Array.isArray(assignments) ? assignments : []
  const g = Number.isFinite(Number(gap)) && Number(gap) > 0 ? Number(gap) : 0.003
  const round6 = function (v) { return Math.round(v * 1000000) / 1000000 }
  const eps = 0.002
  const rows = list.map(function (item) {
    const c = item && item.crop && typeof item.crop === 'object' ? item.crop : null
    if (!c) return null
    const x = Number(c.x)
    const y = Number(c.y)
    const w = Number(c.width)
    const h = Number(c.height)
    if (![x, y, w, h].every(function (v) { return Number.isFinite(v) })) return null
    return {
      pageId: String((item && item.page_id) || ''),
      qid: String((item && item.question_id) || ''),
      x: x,
      y: y,
      right: x + w,
      bottom: y + h
    }
  })
  return rows.map(function (ci, index) {
    const bounds = { left: 0, top: 0, right: 1, bottom: 1 }
    if (!ci) return bounds
    for (let j = 0; j < rows.length; j += 1) {
      if (j === index) continue
      const cj = rows[j]
      if (!cj || cj.pageId !== ci.pageId || cj.qid === ci.qid) continue
      const overlapY = Math.min(ci.bottom, cj.bottom) - Math.max(ci.y, cj.y)
      const overlapX = Math.min(ci.right, cj.right) - Math.max(ci.x, cj.x)
      if (overlapY > 0) {
        // 同一高度带内的左右相邻题：横向留边只到相邻题 crop 之前
        if (cj.x >= ci.right - eps) bounds.right = Math.min(bounds.right, cj.x - g)
        else if (cj.right <= ci.x + eps) bounds.left = Math.max(bounds.left, cj.right + g)
      }
      if (overlapX > 0) {
        // 上下相邻题：底部余量不越过下一题 crop 顶部，顶部余量不越过上一题 crop 底部
        if (cj.y >= ci.bottom - eps) bounds.bottom = Math.min(bounds.bottom, cj.y - g)
        else if (cj.bottom <= ci.y + eps) bounds.top = Math.max(bounds.top, cj.bottom + g)
      }
    }
    // 至少有原始 crop；边界不能把原 crop 裁掉
    bounds.left = round6(Math.min(Math.max(0, bounds.left), ci.x))
    bounds.top = round6(Math.min(Math.max(0, bounds.top), ci.y))
    bounds.right = round6(Math.max(Math.min(1, bounds.right), ci.right))
    bounds.bottom = round6(Math.max(Math.min(1, bounds.bottom), ci.bottom))
    return bounds
  })
}

function cropAreaOf(crop) {
  return Math.max(0, crop.width) * Math.max(0, crop.height)
}

function cropsGap(a, b) {
  const gapX = Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width))
  const gapY = Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height))
  return Math.max(gapX, gapY)
}

function unionCropRect(a, b) {
  const x = Math.max(0, Math.min(a.x, b.x))
  const y = Math.max(0, Math.min(a.y, b.y))
  const right = Math.min(1, Math.max(a.x + a.width, b.x + b.width))
  const bottom = Math.min(1, Math.max(a.y + a.height, b.y + b.height))
  const round6 = function (v) { return Math.round(v * 1000000) / 1000000 }
  const width = round6(right - x)
  const height = round6(bottom - y)
  if (width <= 0 || height <= 0) return null
  return { x: round6(x), y: round6(y), width: width, height: height }
}

/**
 * 合并同一页同一题的相邻/重叠 crop（例如模型把一块连续作答按 2×2 象限拆成 4 个框）。
 * 只有在两个方向上都相邻（间隙 ≤ tolerance）或重叠时才合并；真正分开的两部分保持独立。
 */
function mergeConnectedCrops(crops, tolerance) {
  const list = (Array.isArray(crops) ? crops : []).filter(function (c) {
    return c && Number.isFinite(Number(c.x)) && Number.isFinite(Number(c.y)) &&
      Number.isFinite(Number(c.width)) && Number.isFinite(Number(c.height))
  }).map(function (c) { return { x: Number(c.x), y: Number(c.y), width: Number(c.width), height: Number(c.height) } })
  const tol = Number(tolerance) > 0 ? Number(tolerance) : 0.015
  let merged = true
  while (merged && list.length > 1) {
    merged = false
    outer: for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if (cropsGap(list[i], list[j]) <= tol) {
          const union = unionCropRect(list[i], list[j])
          if (union) {
            list.splice(j, 1)
            list[i] = union
            merged = true
            break outer
          }
        }
      }
    }
  }
  list.sort(function (a, b) { return a.y - b.y || a.x - b.x })
  return list
}

/**
 * 纯逻辑：把每页的模型识别结果合并成最终切分归属（仅采用模型结果，不做页序兜底）。
 * @param {{pages:Array, questions:Array, modelResults:Object}} input
 *   pages: [{id, page_no?, upload_seq?}]
 *   questions: [{question_id, question_no?, title?}]
 *   modelResults: { [pageId]: {rotate, confidence, items:[{label, crop}]} | null }
 * @returns {{assignments:Array, pageReports:Array, missingPages:number, uncoveredQuestionIds:string[]}}
 */
function planAutoAssignments(input) {
  const safe = input && typeof input === 'object' ? input : {}
  const pages = Array.isArray(safe.pages) ? safe.pages.filter(Boolean) : []
  const questions = Array.isArray(safe.questions) ? safe.questions.filter(Boolean) : []
  const modelResults = safe.modelResults && typeof safe.modelResults === 'object' ? safe.modelResults : {}
  const questionIds = questions.map(function (q, index) { return normalizeQuestionId(q, index) })

  const pageIds = pages.map(function (page, index) {
    return String((page && (page.id || page.page_id || page._id)) || `page-${index + 1}`)
  })

  const assignments = []
  const covered = {}
  const pageReports = []
  let missingPages = 0

  for (let p = 0; p < pages.length; p += 1) {
    const page = pages[p]
    const pageId = pageIds[p]
    const modelResult = modelResults[pageId] && typeof modelResults[pageId] === 'object' ? modelResults[pageId] : null
    const chosen = []
    // 同一页同一题可有多个切块（一题多切片）：按题分组后合并相邻/重叠的框，真正分开的块保留
    let source = 'missing'
    let uncertain = true
    if (modelResult && Array.isArray(modelResult.items)) {
      const byQid = {}
      for (let i = 0; i < modelResult.items.length; i += 1) {
        const item = modelResult.items[i]
        if (!item) continue
        const qid = matchQuestionLabel(item.label, questions)
        if (!qid) continue
        if (!byQid[qid]) byQid[qid] = { crops: [], hasFull: false }
        if (item.crop) byQid[qid].crops.push(item.crop)
        else byQid[qid].hasFull = true
      }
      Object.keys(byQid).forEach(function (qid) {
        const entry = byQid[qid]
        if (entry.hasFull) {
          chosen.push({ qid: qid, crop: null })
          return
        }
        mergeConnectedCrops(entry.crops, 0.015).forEach(function (crop) {
          chosen.push({ qid: qid, crop: Object.assign({}, crop) })
        })
      })
      // 输出前校验：同页不同题目的 crop 不得重叠（重叠按中点切开），避免一题 crop 带入另一题内容
      if (chosen.length) {
        const clamped = clampCrossQuestionCrops(chosen)
        chosen.length = 0
        clamped.forEach(function (entry) { chosen.push(entry) })
        source = 'vision'
        uncertain = false
      }
    }
    if (!chosen.length) missingPages += 1
    const pageQuestionIds = []
    chosen.forEach(function (entry) {
      covered[entry.qid] = true
      if (pageQuestionIds.indexOf(entry.qid) === -1) pageQuestionIds.push(entry.qid)
      assignments.push({
        page_id: pageId,
        question_id: entry.qid,
        crop: entry.crop || null
      })
    })
    pageReports.push({
      page_id: pageId,
      rotate: modelResult && typeof modelResult.rotate === 'number' ? modelResult.rotate : 0,
      source: source,
      uncertain: uncertain,
      question_ids: pageQuestionIds
    })
  }

  const uncoveredQuestionIds = questionIds.filter(function (qid) { return qid && !covered[qid] })

  return {
    assignments: assignments,
    pageReports: pageReports,
    missingPages: missingPages,
    uncoveredQuestionIds: uncoveredQuestionIds
  }
}

module.exports = {
  AUTO_ASSIGN_VISION_TIMEOUT_MS,
  AUTO_ASSIGN_VERIFY_TIMEOUT_MS,
  buildAutoAssignVerifyPrompt,
  mergeVerifiedAssignItems,
  clampCrossQuestionCrops,
  AUTO_ASSIGN_CONCURRENCY,
  AUTO_ASSIGN_TOTAL_BUDGET_MS,
  parseChineseNumber,
  extractQuestionOrdinal,
  matchQuestionLabel,
  readTextContent,
  parseAutoAssignModelText,
  normalizeModelCrop,
  neighbourPadBounds,
  mergeConnectedCrops,
  buildAutoAssignPrompt,
  buildCombinedVisionPrompt,
  planAutoAssignments
}
