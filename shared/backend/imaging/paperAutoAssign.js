'use strict'

/**
 * 整卷提交「学员只上传提交，系统自动识别归属」的纯逻辑：
 * - 视觉模型判定每页朝向，并按旋转后的正立图片识别这一页包含哪些题目及作答区域 crop；
 * - 视觉模型不可用/失败时按页序兜底分配（保证每题都有页、每页至少归属一题）并标记 uncertain；
 * - 题目匹配：支持题目 ID、题号（第一题 / 题目一 / 1 / Q1 / 一、）与标题包含匹配。
 */

const { normalizeCrop } = require('../submission/paperSubmission')

const AUTO_ASSIGN_VISION_TIMEOUT_MS = 7000
const AUTO_ASSIGN_CONCURRENCY = 4
/** 视觉批量识别总预算（毫秒）；超过后剩余页走页序兜底，避免 HTTP 函数 60s 超时 */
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
    const item = rawItems[i]
    let label = ''
    let cropRaw = null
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
      cropRaw = item.crop !== undefined ? item.crop : item.region !== undefined ? item.region : item.bbox
    }
    label = label.trim()
    if (!label) continue
    let crop = null
    if (cropRaw && typeof cropRaw === 'object') {
      const normalized = normalizeCrop(cropRaw)
      if (normalized) crop = normalized
    }
    items.push({ label: label, crop: crop })
  }
  return { rotate: rotate, confidence: confidence, items: items }
}

/** 构造视觉模型「方向 + 题目归属」提示词 */
function buildAutoAssignPrompt(questions) {
  const list = (Array.isArray(questions) ? questions : []).map(function (q, index) {
    return {
      no: String((q && (q.question_no || q.no)) || `第 ${index + 1} 题`),
      title: String((q && q.title) || '')
    }
  })
  return [
    '你是试卷作答图片整理器。输入是学员整卷作答中的一页照片，可能侧着或倒着。请只做两件事：',
    '1) 判断让文字正立需要把当前图片顺时针旋转多少度：rotate 取 0 / 90 / 180 / 270（0=已正立；90=需顺时针转 90°；180=倒置；270=需顺时针转 270°）。',
    '2) 在旋转正立后的图片上，判断这一页包含本卷哪些题目（只能从下面题目清单里选），并给出每个题目在这页上的作答区域 crop：相对正立后整图的归一化坐标 {"x":0~1,"y":0~1,"width":0~1,"height":0~1}；若整页都属于这一题，用 {"x":0,"y":0,"width":1,"height":1}。一页含多道题时，请分别给出各自区域（按纵向/横向切分），保证不重叠或尽量少重叠。',
    '3) 不要转写作答文字，不要解释，只输出一个 JSON 对象，不要 markdown 代码块：',
    '{"rotate":0,"confidence":0.9,"questions":[{"no":"题目一","crop":{"x":0,"y":0,"width":1,"height":0.5}}]}',
    '题目清单（no 必须原样使用清单中的 no；若这一页不属于清单中任何题目，questions 返回空数组）：',
    JSON.stringify(list)
  ].join('\n')
}

/**
 * 纯逻辑：把每页的模型识别结果（或缺失/失败）合并成最终切分归属。
 * @param {{pages:Array, questions:Array, modelResults:Object}} input
 *   pages: [{id, page_no?, upload_seq?}]
 *   questions: [{question_id, question_no?, title?}]
 *   modelResults: { [pageId]: {rotate, confidence, items:[{label, crop}]} | null }
 * @returns {{assignments:Array, pageReports:Array, uncertainCount:number, uncoveredQuestionIds:string[], fallbackPages:number}}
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

  /** 页序兜底：把 Q 道题按顺序连续分配给 P 页，保证每题都有页、每页至少 1 题 */
  function fallbackQuestionIndexes(pageIndex) {
    const P = pages.length
    const Q = questions.length
    if (!P || !Q) return []
    const start = Math.floor((pageIndex * Q) / P)
    let end = Math.ceil(((pageIndex + 1) * Q) / P)
    if (end <= start) end = start + 1
    if (end > Q) end = Q
    if (start >= Q) return [Q - 1]
    const out = []
    for (let i = start; i < end; i += 1) out.push(i)
    return out
  }

  const assignments = []
  const covered = {}
  const pageReports = []
  let uncertainCount = 0
  let fallbackPages = 0

  for (let p = 0; p < pages.length; p += 1) {
    const page = pages[p]
    const pageId = pageIds[p]
    const modelResult = modelResults[pageId] && typeof modelResults[pageId] === 'object' ? modelResults[pageId] : null
    const chosen = []
    const seenQids = {}
    let source = 'fallback_pages'
    let uncertain = true
    if (modelResult && Array.isArray(modelResult.items)) {
      for (let i = 0; i < modelResult.items.length; i += 1) {
        const item = modelResult.items[i]
        if (!item) continue
        const qid = matchQuestionLabel(item.label, questions)
        if (!qid || seenQids[qid]) continue
        seenQids[qid] = true
        chosen.push({ qid: qid, crop: item.crop || null })
      }
      if (chosen.length) {
        source = 'vision'
        uncertain = false
      }
    }
    if (!chosen.length) {
      fallbackPages += 1
      fallbackQuestionIndexes(p).forEach(function (qIndex) {
        const qid = questionIds[qIndex]
        if (!qid || seenQids[qid]) return
        seenQids[qid] = true
        chosen.push({ qid: qid, crop: null })
      })
    }
    chosen.forEach(function (entry) {
      covered[entry.qid] = true
      assignments.push({
        page_id: pageId,
        question_id: entry.qid,
        crop: entry.crop || null
      })
    })
    if (uncertain) uncertainCount += 1
    pageReports.push({
      page_id: pageId,
      rotate: modelResult && typeof modelResult.rotate === 'number' ? modelResult.rotate : 0,
      source: source,
      uncertain: uncertain,
      question_ids: chosen.map(function (entry) { return entry.qid; })
    })
  }

  const uncoveredQuestionIds = questionIds.filter(function (qid) { return qid && !covered[qid] })

  return {
    assignments: assignments,
    pageReports: pageReports,
    uncertainCount: uncertainCount,
    fallbackPages: fallbackPages,
    uncoveredQuestionIds: uncoveredQuestionIds
  }
}

module.exports = {
  AUTO_ASSIGN_VISION_TIMEOUT_MS,
  AUTO_ASSIGN_CONCURRENCY,
  AUTO_ASSIGN_TOTAL_BUDGET_MS,
  parseChineseNumber,
  extractQuestionOrdinal,
  matchQuestionLabel,
  readTextContent,
  parseAutoAssignModelText,
  buildAutoAssignPrompt,
  planAutoAssignments
}
