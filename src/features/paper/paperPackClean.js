/**
 * 非标准试卷原件 → 标准试卷包（`shenlun.paper/1`）的规则清洗器（纯浏览器/Node 共用）。
 *
 * 输入：任意文档抽出的纯文本（PDF 文字层 / 扫描 OCR / .docx / .doc / .md / .txt）。
 * 输出：1..N 份标准试卷包（多套卷/解析册按题块自动分组）+ 清洗报告。
 *
 * 清洗步骤：
 * 1. 归一文本（全角→半角、OCR 字间空格清理、去掉 Markdown 标题符号/页眉页码噪声）；
 * 2. 识别文档头（标题/年份/省份/考试类型/来源）与「材料一…」资料块；
 * 3. 按题号行（Q1 / 题目一 / 【题目一】/ 中文序号+题型）切「题块」；同一题号重复出现 → 进下一套分组；
 * 4. 题块内按小标题切段：题干 / 要求 / 参考答案 / 解析 / 评分标准（含赋分/采分点）；
 * 5. 从「评分标准」段抽取逐条采分点规则（编号、分组、分值、判据、负面示例）；
 *    原文没写负面示例的，生成明确占位并标记 negative_example_origin='derived'，整条标「待确认」；
 *    原文没有评分标准段的，rubric.rules=[]，由界面提示人工补录或点 AI 归纳（标待确认）；
 * 6. 每个字段尽量带来源（文件 / 原文片段）；绝不猜分值（只在题干/标题/要求里明确写出的分才算）。
 */
import {
  chineseNumberToInt,
  detectMaterialHeading,
  detectQuestionHeading,
  inferQuestionTypeFromText,
  normalizeOcrText
} from './paperDocImport.js'
import { QUESTION_TYPES, QUESTION_TYPE_LABEL } from '../../lib/constants.js'
import { suggestTaxonomyProfile } from '../rubric/taxonomy.js'
import {
  PACK_ORIGIN,
  PACK_REVIEW_STATUS,
  PACK_SCHEMA,
  emptyPack,
  normalizePaperPack,
  validatePaperPack
} from './paperPack.js'
import { sha256Hex } from '../rubric/rubricTemplate.js'

const TYPE_VALUES = Object.values(QUESTION_TYPES)

export const CLEAN_CODES = Object.freeze({
  EMPTY_SOURCE: 'EMPTY_SOURCE',
  NO_QUESTIONS: 'NO_QUESTIONS'
})

/* ------------------------------------------------------------------ */
/* 文本归一与噪声                                                       */
/* ------------------------------------------------------------------ */

function stripMarkdownLine(raw) {
  let line = String(raw || '')
  line = line.replace(/^\s{0,3}#{1,6}\s*/, '')
  line = line.replace(/\*\*/g, '').replace(/__/g, '')
  return line.replace(/\s+$/, '')
}

const PAGE_NOISE_RE = [
  /^第?\s*\d{1,4}\s*页(?:\s*[\/／,，]?\s*共?\s*\d{1,4}\s*页)?$/,
  /^[-—–]\s*\d{1,4}\s*[-—–]$/,
  /^\d{1,4}\s*[\/／]\s*\d{1,4}$/
]

function isNoiseLine(line) {
  const compact = line.replace(/\s+/g, '')
  if (!compact) return true
  return PAGE_NOISE_RE.some((re) => re.test(compact))
}

const TITLE_NOISE_RE = [
  /共\s*\d+\s*[题道条]/,
  /参考时限/,
  /考试时间|考试时限|答题时间|作答时间/,
  /满分\s*\d+\s*分?/,
  /注意事项|考生须知|答题须知|考试说明|考试范围/,
  /准考证|答题卡|客观题|主观题/,
  /(?:^|\s)第\s*\d+\s*页/,
  /请根据|根据给定资料|请谈谈|请结合|作答要求/
]

/** 是否不像正式试卷标题（封面说明句「申论（共 5 题，参考时限 150 分钟）」、截断行、说明句等） */
export function isNoisePaperTitle(value) {
  const t = String(value === undefined || value === null ? '' : value).trim()
  if (!t) return true
  if (t.length > 60) return true
  if (TITLE_NOISE_RE.some((re) => re.test(t))) return true
  const pairs = [
    [/[（(]/g, /[）)]/g],
    [/【/g, /】/g],
    [/\[/g, /\]/g],
    [/《/g, /》/g],
    [/「/g, /」/g]
  ]
  for (const [leftRe, rightRe] of pairs) {
    const left = (t.match(leftRe) || []).length
    const right = (t.match(rightRe) || []).length
    if (left !== right) return true
  }
  if (!/[\u4e00-\u9fffA-Za-z0-9]/.test(t)) return true
  return false
}

/** 从文件名推导标题候选（去路径、去扩展名、去首尾连接符） */
export function deriveTitleFromFile(name) {
  const base = String(name === undefined || name === null ? '' : name).trim().split(/[\\/]/).pop() || ''
  const noExt = base.replace(/\.[A-Za-z0-9]{1,6}$/, '').trim()
  return noExt
    .replace(/^[\s\-_—·•.．:：]+|[\s\-_—·•.：]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const KNOWN_PROVINCES = ['北京', '上海', '天津', '重庆', '山东', '江苏', '浙江', '广东', '四川', '河南', '河北', '湖北', '湖南', '安徽', '福建', '江西', '山西', '陕西', '辽宁', '吉林', '黑龙江', '内蒙古', '广西', '云南', '贵州', '甘肃', '青海', '宁夏', '新疆', '海南', '西藏']
const EXAM_TYPE_HINTS = [
  ['国考', /国考|国家公务员|中央机关/],
  ['省考', /省考|省级公务员|公务员考试/],
  ['联考', /联考/],
  ['选调', /选调/],
  ['事业单位', /事业单位/]
]

/** 从标题里解析能确定的年份 / 省份 / 考试类型（仅当 meta 为空时补） */
export function derivePaperMetaFromTitle(title) {
  const t = String(title === undefined || title === null ? '' : title)
  const meta = { year: '', province: '', exam_type: '' }
  const yearMatch = t.match(/(19|20)\d{2}/)
  if (yearMatch) meta.year = yearMatch[0]
  for (const p of KNOWN_PROVINCES) {
    if (t.indexOf(p) >= 0) {
      meta.province = p
      break
    }
  }
  for (const [label, re] of EXAM_TYPE_HINTS) {
    if (re.test(t)) {
      meta.exam_type = label
      break
    }
  }
  return meta
}

/** 文档元信息行（年份/省份/考试类型/来源/标题） */
function parseMetaLine(line) {
  const m = line.match(/^(年份|年度|省份|考试类型|考试类别|来源|标题|试卷名称|题本)\s*[:：]\s*(.+)$/)
  if (!m) return null
  const key = m[1]
  const value = m[2].trim()
  if (key === '年份' || key === '年度') return { field: 'year', value }
  if (key === '省份') return { field: 'province', value }
  if (key === '考试类型' || key === '考试类别') return { field: 'exam_type', value }
  if (key === '来源') return { field: 'source', value }
  return { field: 'title', value }
}

/** 识别「A 卷 / B 卷 / 第一套 / 卷二」这类套别标记行 */
function parseSetLabelLine(line) {
  const clean = line.trim()
  if (!clean || clean.length > 30) return ''
  if (/^(?:[A-Za-zＡ-Ｚ]\s*卷|[A-Za-z]\s*类卷|第\s*[一二三四五六七八九十0-9]+\s*(?:套|卷)|卷\s*[A-Za-z一二三四五])(?:\s*[：:].*)?$/.test(clean)) {
    return clean.replace(/[：:].*$/, '').trim()
  }
  return ''
}

/** 宽松的资料块标题识别（材料一 / 材料1：xxx / 【给定资料 1】） */
function parseMaterialHeading(line) {
  const clean = line.trim()
  if (!clean) return null
  const exact = detectMaterialHeading(clean, { allowInline: false })
  if (exact) return { title: clean.replace(/^[【\[]\s*|\s*[】\]]$/g, '').trim() || '材料', rest: '' }
  const m = clean.match(
    /^[【\[]?\s*(给定资料|给定材料|材料原文|材料|资料)\s*([0-9一二三四五六七八九十]+)?\s*[】\]]?\s*(?:（([^）]{0,20})）)?\s*(?:[:：]\s*(.*))?$/
  )
  if (!m) return null
  const rest = String(m[4] || '').trim()
  const title = (m[1] + (m[2] ? m[2] : '')).trim()
  return { title: title || '材料', rest: rest }
}

/* ------------------------------------------------------------------ */
/* 题块内段落标记                                                       */
/* ------------------------------------------------------------------ */

const SUB_MARKERS = [
  {
    mode: 'rubric',
    re: /^(评分标准|评分细则|评分参考|评分办法|评分说明|判分标准|判分细则|判分参考|赋分标准|赋分说明|赋分要点|赋分标准及说明|采分点|采分标准|采分说明|得分点|得分要点|得分标准|给分标准|给分点|扣分说明|扣分标准|阅卷标准|评卷标准)(?:\s*[（(][^）)]{0,20}[）)])?\s*[:：]?\s*(.*)$/
  },
  {
    // 表头即采分点段落的起点：如「采分点 要点内容（关键词） 分值」「板块 内容要求 分值」「档次 分值 判定特征」
    mode: 'rubric',
    re: /^((?:采分点|得分点)\s*(?:要点内容|内容)?(?:\s*[（(][^）)]{0,12}[）)])?\s*分值|板块\s*内容\s*要求\s*分值|档次\s*分值(?:\s*本篇(?:的)?具体判定)?|内容要求\s*分值)\s*[:：]?\s*(.*)$/
  },
  {
    mode: 'answer',
    re: /^(参考答案(?:及解析|与解析|及评分标准|及评分细则|及评分参考)?|标准答案|答案要点|参考答案要点|答案)(?:\s*[（(][^）)]{0,20}[）)])?\s*[:：]?\s*(.*)$/
  },
  {
    mode: 'analysis',
    re: /^(解析|试题解析|答案解析|题目解析|思路点拨|解题思路|考点分析|材料解读|参考解析)(?:\s*[（(][^）)]{0,20}[）)])?\s*[:：]?\s*(.*)$/
  },
  {
    mode: 'requirements',
    re: /^(作答要求|答题要求|写作要求|作答条件|要求)(?:\s*[（(][^）)]{0,20}[）)])?\s*[:：]?\s*(.*)$/
  },
  {
    mode: 'intent',
    re: /^(命题意图|命题思路|考查意图|能力考查|测评要素)(?:\s*[（(][^）)]{0,20}[）)])?\s*[:：]?\s*(.*)$/
  },
  {
    mode: 'stem',
    re: /^(题干内容|题干|题目内容|问题|试题)\s*(?:[（(][^）)]{0,12}[）)])?\s*[:：]?\s*(.*)$/
  },
  {
    mode: 'stem',
    re: /^题目\s*(?:[（(][^）)]{0,12}[）)])?\s*(?:[:：]\s*(.*))?$/
  }
]

function classifySubMarker(line) {
  const clean = line.trim()
  if (!clean) return null

  // 表格型评分标准表头：整个段落模式，表头本身要进 rubric 缓冲供 parseRubricBlock 识别模式
  if (
    /^(?:采分点|得分点)\s*(?:要点内容|内容)?\s*(?:[（(][^）)]{0,12}[）)])?\s*分值\s*$/.test(clean) ||
    /^(?:要点内容|内容要求|评分项|评分要素|评分维度)\s*(?:[（(][^）)]{0,12}[）)])?\s*分值\s*$/.test(clean) ||
    /^板块\s*内容\s*要求\s*分值\s*$/.test(clean) ||
    /^档次\s*分值(?:\s*本篇(?:的)?具体判定)?\s*$/.test(clean)
  ) {
    return { mode: 'rubric', inline: '', header: true }
  }

  // 分值 / 题型 / 字数单列行
  let m = clean.match(/^(?:分值|满分|本题满分|本题分值|分数)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*分?\s*$/)
  if (m) return { mode: 'score', value: Number(m[1]), inline: '' }
  m = clean.match(/^(?:题型|题目类型)\s*[:：]?\s*(.+)$/)
  if (m) return { mode: 'type', inline: m[1].trim() }
  m = clean.match(/^(?:字数上限|字数要求|字数限制|限字)\s*[:：]?\s*(.+)$/)
  if (m) {
    // 「字数要求：1000—1200 字」取上限 1200；单个上限（不超过 250 字 / 250字）取该数
    const value = wordLimitFromText(m[1])
    if (value) return { mode: 'word_limit', value, inline: '' }
  }

  for (let i = 0; i < SUB_MARKERS.length; i += 1) {
    const item = SUB_MARKERS[i]
    const hit = clean.match(item.re)
    if (hit) {
      // 只把「独立标签」或「标签 + 冒号 + 内容」当段落标记，避免正文里偶然以「要求/解析/答案」开头的句子被吃掉
      const inline = String(hit[2] || '').trim()
      if (!inline) return { mode: item.mode, inline: '' }
      const at = clean.lastIndexOf(inline)
      const head = at > 0 ? clean.slice(0, at).trim() : ''
      if (/[:：]$/.test(head)) return { mode: item.mode, inline: inline }
      // 无冒号且后面跟着正文：不是段落标签，继续尝试下一个标记模式；全部不命中按普通正文处理
    }
  }
  return null
}

/** 去除要求行的编号/项目符号，并拆分同一行里并列的（1）（2）… */
function splitRequirementLine(line) {
  let text = line.trim().replace(/^[\s\-•·*]+/, '').trim()
  if (!text) return []
  // 同一行里多个（1）（2）分项
  if ((text.match(/[（(]\s*\d+\s*[)）]/g) || []).length > 1) {
    return text
      .split(/(?=[（(]\s*\d+\s*[)）])/)
      .map((part) => part.replace(/^[（(]\s*\d+\s*[)）]\s*/, '').trim())
      .filter(Boolean)
  }
  text = text.replace(/^(?:[（(]\s*[0-9一二三四五六七八九十]+\s*[)）]|[0-9]{1,2}\s*[.、．)）]|[一二三四五六七八九十]{1,2}\s*[、.．])\s*/, '').trim()
  return text ? [text] : []
}

/* ------------------------------------------------------------------ */
/* 分值 / 字数 / 题型提取（只取原文明确写出的）                          */
/* ------------------------------------------------------------------ */

const SCORE_CONTEXT_REJECT_RE = /(?:丢|扣|失|得|加|每|至少|最多|超过|不低于|不高于|低于|高于|合计|总分|满分率|得分率)\s*$/

function parseScoreNumber(raw) {
  const n = Number(String(raw || '').replace(/\s+/g, ''))
  return Number.isFinite(n) && n > 0 && n <= 150 ? n : null
}

/** 只从题干/要求文本（绝不含参考答案/解析）里找明确写出的本题分值 */
function scoreFromStemText(text) {
  const source = String(text || '')
  // 1) 括号分值：（15 分）【20 分】(25 分)
  const bracketed = source.match(/[（(〈《<〔\[【]\s*(?:共|满分|本题满分|分值)?\s*[:：]?\s*(\d+(?:\s*\d)?)\s*分\s*[）)〉》>〕\]】]/)
  if (bracketed) {
    const n = parseScoreNumber(bracketed[1])
    if (n) return n
  }
  // 2) 明确标注：满分 15 分 / 分值：20 分 / 本题 25 分
  const labeled = source.match(/(?:满分|分值|本题满分|本题分值|本题)\s*[:：]?\s*(\d{1,3})\s*分/)
  if (labeled) {
    const n = parseScoreNumber(labeled[1])
    if (n) return n
  }
  // 3) 行尾直接跟「15 分」「20分」（排除丢 1 分 / 每题 2 分 等描述）
  const lines = source.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line || line.length > 160) continue
    const m = line.match(/(\d(?:\s*\d){0,2})\s*分\s*(?:）|\))?\s*[。.．]?\s*$/)
    if (!m) continue
    const prefix = line.slice(0, m.index).trim()
    if (prefix && SCORE_CONTEXT_REJECT_RE.test(prefix)) continue
    const n = parseScoreNumber(m[1])
    if (n) return n
  }
  return null
}

function wordLimitFromText(text) {
  const source = String(text || '').replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  if (!source.trim()) return null
  const pick = (n) => {
    const v = Number(n)
    return Number.isFinite(v) && v >= 10 && v <= 5000 ? Math.floor(v) : null
  }
  // 区间取上限：字数 1000—1200 字 / 1000～1200字 / 1000-1200字 / 字数上限 1000 至 1200
  let m = source.match(/(?:字数(?:上限|要求|限制)?|限)\s*[:：]?\s*(\d{2,4})\s*字?\s*[—\-–~～至到]+\s*(\d{2,4})\s*字?/)
  if (!m) m = source.match(/(\d{2,4})\s*字?\s*[—\-–~～至到]+\s*(\d{2,4})\s*字/)
  if (m) {
    const upper = pick(Math.max(Number(m[1]), Number(m[2])))
    if (upper) return upper
  }
  m = source.match(/(?:不超过|不多于|至多|字数(?:上限|要求|限制)?|上限|限)\s*[:：]?\s*(\d{2,4})\s*字?/)
  if (m) {
    const n = pick(m[1])
    if (n) return n
  }
  m = source.match(/(\d{2,4})\s*字(?:以内|以下|左右)/)
  if (m) {
    const n = pick(m[1])
    if (n) return n
  }
  return null
}

/* ------------------------------------------------------------------ */
/* 评分标准段 → 采分点规则                                              */
/* ------------------------------------------------------------------ */

function scoreAtEnd(line) {
  const m = line.match(/[（(【\[]?\s*(?:共|计|满分|合计)?\s*[:：]?\s*(\d+(?:\.\d+)?)\s*分\s*[）)】\]]?\s*[。.；;]?\s*$/)
  if (!m) return null
  const prefix = line.slice(0, m.index).trim()
  if (prefix && /(?:丢|扣|失|少得|最多扣)\s*$/.test(prefix)) return null
  const n = parseScoreNumber(m[1])
  if (!n) return null
  return { score: n, prefix: prefix, index: m.index }
}

function scoreAtStart(line) {
  const m = line.match(/^[（(【\[]?\s*(?:共|计|满分)?\s*(\d+(?:\.\d+)?)\s*分\s*[）)】\]]?\s*[:：、.．\-]?\s*(.+)$/)
  if (!m) return null
  const n = parseScoreNumber(m[1])
  if (!n) return null
  return { score: n, rest: m[2].trim() }
}

const GROUP_WORDS_RE = /(?:要点|内容|结构|格式|语言|表达|卷面|观点|论证|逻辑|规范|标准|部分|方面|分)$/

function isLikelyGroupHeading(text, scoreInfo) {
  if (!text) return false
  const clean = text
    .replace(/^[（(]\s*[0-9一二三四五六七八九十]+\s*[)）]\s*/, '')
    .replace(/^[0-9一二三四五六七八九十]{1,3}\s*[、.．)）]\s*/, '')
    .trim()
  if (!clean || clean.length > 14) return false
  if (/[：:，,。；;]/.test(clean)) return false
  if (/(?:出现|写出|答出|答到|必须|不得|不给分|得分|关键词|采用|结合|指出|概括)/.test(clean)) return false
  // 无论有没有写分值，独立成行的「内容要点 / 结构分 / 语言表达」都按分组标题处理
  return GROUP_WORDS_RE.test(clean)
}

const GROUP_HEADING_RE = /^(?:[一二三四五六七八九十]+|[0-9]{1,2})\s*[、.．]\s*(.+?)(?:[（(]\s*\d+(?:\.\d+)?\s*分\s*[）)])?$/

/** 独立成行的分组标题（「一、内容要点（12 分）」「二、结构分（3 分）」「三、语言表达」），整行吃掉 */
function headingGroupName(text) {
  const compact = String(text || '').trim()
  if (!compact || compact.length > 20) return ''
  const m = compact.match(GROUP_HEADING_RE)
  if (!m) return ''
  const name = m[1].trim()
  if (!name || name.length > 12) return ''
  if (/[：:，,。；;]/.test(name)) return ''
  // 行尾裸分值（如「1. 打包办 15 分」）是规则行而不是分组标题；括号分值（「二、语言分（2 分）」）已在正则里剥离
  if (/\d+(?:\.\d+)?\s*分\s*$/.test(name)) return ''
  if (!/(?:要点|内容|结构|条理|格式|语言|表达|卷面|观点|论证|逻辑|规范|标准|部分|方面|分)$/.test(name)) return ''
  return name
}

function deriveNegativeExample(criterion) {
  const firstPart = String(criterion || '').split(/[：:]/)[0].trim()
  const label = (firstPart.length >= 2 && firstPart.length <= 16 ? firstPart : String(criterion || ''))
    .replace(/[「」『』"“”'‘’]/g, '')
    .replace(/\s+/g, '')
    .slice(0, 16)
  if (!label) return ''
  return `未出现「${label}」等要点/关键词（或未达到上述判据）的，不得分`
}

/**
 * 解析评分标准段落 → rules（每条的 origin=source_text，review_status=pending）
 * @param {string[]} lines
 */
export function parseRubricBlock(lines) {
  const rules = []
  const bands = []
  const seenCodes = {}
  let group = '内容要点'
  let tableMode = false
  let bandMode = false
  function current() {
    return rules.length ? rules[rules.length - 1] : null
  }

  function parseTableRow(text) {
    const m = text.match(
      /^(格式|内容|结构|语言|表达|观点|论证|卷面|整体|标题|格式与结构|内容要素|语言与结构)\s*([①②③④⑤⑥⑦⑧⑨⑩]?\d?)\s*[:：]\s*(.+?)\s*(\d{1,2})\s*$/
    )
    if (!m) return null
    const content = m[3].trim()
    const score = parseScoreNumber(m[4])
    if (!score || !content) return null
    const code = 'K' + (rules.length + 1)
    seenCodes[code] = true
    rules.push({
      code: code,
      group: m[1] || '内容要点',
      point_no: String(rules.length + 1),
      max_score: score,
      criterion: content,
      negative_example: deriveNegativeExample(content),
      negative_example_origin: 'derived',
      tags: [],
      note: '',
      origin: PACK_ORIGIN.SOURCE,
      review_status: PACK_REVIEW_STATUS.PENDING
    })
  }

  for (let i = 0; i < (lines || []).length; i += 1) {
    const raw = String(lines[i] || '').trim()
    if (!raw) continue
    const text = raw.replace(/^[\s\-•·*]+/, '').trim()
    if (!text) continue
    if (/^(?:评分标准|评分细则|评分参考|判分标准|赋分标准|赋分说明|采分点|采分标准|得分要点)[:：]?$/.test(text)) continue
    // 表格式评分标准的表头行（「采分点 要点内容（关键词） 分值」等）→ 进入表格模式
    const compactLine = text.replace(/\s+/g, '')
    if (
      /^(?:采分点|得分点)?(?:要点内容|内容)?(?:（[^）]*）|\([^)]*\))?分值$/.test(compactLine) ||
      /^(?:采分点|得分点)要点内容（[^）]*）分值$/.test(compactLine) ||
      /^板块内容要求分值$/.test(compactLine) ||
      /^内容要求(?:（[^）]*）)?分值$/.test(compactLine)
    ) {
      tableMode = true
      continue
    }
    if (/^档次/.test(compactLine) && /分值|判定/.test(compactLine)) {
      bandMode = true
      tableMode = false
      continue
    }
    if (bandMode) {
      // 档位制（档次 + 分数区间）不是累加型采分点：原样收进 bands 供人工/AI 再整理，绝不硬拆成分值
      bands.push(text)
      continue
    }
    if (
      /^(?:序号|分值|关键词|要点内容|题目|板块|档次|内容要求)$/.test(compactLine) ||
      /^(?:采分点|得分点)(?:要点内容|内容)(?:（[^）]*）|\([^)]*\))分值$/.test(compactLine)
    ) {
      continue
    }

    if (tableMode) {
      const row = parseTableRow(text)
      if (row !== null) continue
      // 表格续行：只把「不是新规则开头」的折行并入上一条判据
      const startsRule =
        /^(?:[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]|[Kk]\s*\d|[0-9]{1,2}\s*[、.．)）]|[一二三四五六七八九十]{1,2}\s*[、.．]|(?:格式|内容|结构|语言|表达|观点|论证|卷面|整体|标题)\s*[①-⑳0-9]?\s*[:：])/.test(
          text
        )
      if (current() && !startsRule && text.length <= 160 && !/[：:]/.test(text.slice(0, 4))) {
        current().criterion = current().criterion ? current().criterion + text : text
        continue
      }
    }

    // 负面示例 / 判据 续行
    let m = text.match(/^(?:负面示例|不采分示例|不给分示例|负面|扣分示例)\s*[:：]\s*(.+)$/)
    if (m && current()) {
      current().negative_example = m[1].trim()
      current().negative_example_origin = 'source_text'
      continue
    }
    m = text.match(/^(?:判据|得分条件|给分条件|采分条件)\s*[:：]\s*(.+)$/)
    if (m && current()) {
      current().criterion = m[1].trim()
      continue
    }

    // 先剥离内联负面示例 / 标签 / 备注（它们常写在分值后面），再读分值
    let workText = text
    let negativePart = ''
    const negMatch = workText.match(/[；;。]?\s*(?:负面示例|不采分示例|不给分示例|不采分)\s*[:：]\s*(.+)$/)
    if (negMatch) {
      negativePart = negMatch[1].trim()
      workText = workText.slice(0, negMatch.index).trim()
    }
    const tags = []
    const tagMatch = workText.match(/[；;。]?\s*(?:考点标签|标签|考点)\s*[:：]\s*([^；;。]+)$/)
    if (tagMatch) {
      tagMatch[1]
        .split(/[、,，\s]+/)
        .map((t) => t.trim())
        .filter(Boolean)
        .forEach((t) => tags.push(t))
      workText = workText.slice(0, tagMatch.index).trim()
    }
    let note = ''
    const noteMatch = workText.match(/[；;。]?\s*(?:备注|说明)\s*[:：]\s*(.+)$/)
    if (noteMatch) {
      note = noteMatch[1].trim()
      workText = workText.slice(0, noteMatch.index).trim()
    }

    const endScore = scoreAtEnd(workText)
    const startScore = !endScore ? scoreAtStart(workText) : null
    let body = endScore ? endScore.prefix : startScore ? startScore.rest : workText
    body = body.trim()
    let score = endScore ? endScore.score : startScore ? startScore.score : null

    // 表格式评分标准（如「① 业务打包办…线上线3」）：分值列是一个粘在首行末尾的裸数字（没有「分」字）。
    // 只在「行首有规则编号，且前面不是数字」时按末尾 1~2 位数字读作分值；读不到就保持 null（绝不均分/猜）。
    if (score === null) {
      const hasRulePrefix =
        /^(?:[Kk]\s*[-_]?\s*\d+|要点\s*[0-9一二三四五六七八九十]+|[（(]\s*[0-9一二三四五六七八九十]+\s*[）)]|[0-9]{1,2}\s*[、.．)）]|[一二三四五六七八九十]{1,2}\s*[、.．]|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳])/.test(
          body
        )
      const tailDigit = body.match(/(\d{1,2})\s*$/)
      if (hasRulePrefix && tailDigit) {
        const before = body.slice(0, tailDigit.index).trim()
        const beforeLast = before.slice(-1)
        const n = parseScoreNumber(tailDigit[1])
        if (n && !/[0-9]/.test(beforeLast) && !/(?:项|条|则|个|份|字|天|年|页|分|％|%)$/.test(beforeLast)) {
          score = n
          body = before.replace(/[，,；;、]\s*$/, '').trim()
        }
      }
    }

    // 独立成行的分组标题（「一、内容要点（8 分）」「二、语言分（2 分）」）
    const standaloneGroup = headingGroupName(text)
    if (standaloneGroup) {
      group = standaloneGroup
      continue
    }

    // 分组标题（如「一、内容要点（8 分）」「结构分（2 分）」「一、内容要点」）
    const beforeCode = body
      .replace(/^(?:[Kk]\s*[-_]?\s*\d+|要点\s*[0-9一二三四五六七八九十]+|[（(]\s*[0-9一二三四五六七八九十]+\s*[）)]|[0-9]{1,2}\s*[、.．)）]|[一二三四五六七八九十]{1,2}\s*[、.．]|[①②③④⑤⑥⑦⑧⑨⑩])\s*[、.．:：]?\s*/, '')
      .trim()
    if (score !== null && isLikelyGroupHeading(beforeCode, { score })) {
      group = beforeCode.replace(/[（(][^）)]*[）)]/g, '').trim() || group
      continue
    }
    if (
      score === null &&
      beforeCode !== body &&
      isLikelyGroupHeading(beforeCode, { score: null }) &&
      /(?:要点|内容|结构|格式|语言|表达|卷面|观点|论证|逻辑|规范|标准|部分|方面|分)$/.test(beforeCode) &&
      !/[：:，,。；;]/.test(beforeCode)
    ) {
      group = beforeCode.trim() || group
      continue
    }
    if (score !== null && !beforeCode) continue

    // 编号：K1 / 要点1 / （1）/ 1. / 一、 / ①
    let code = ''
    let rest = body
    const codeMatch = body.match(
      /^(?:[Kk]\s*[-_]?\s*(\d+)|要点\s*([0-9一二三四五六七八九十]+)|[（(]\s*([0-9一二三四五六七八九十]+)\s*[)）]|([0-9]{1,2})\s*[、.．)）](?=\s*\D)|([一二三四五六七八九十]{1,2})\s*[、.．](?=\s*\D)|([①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]))\s*[、.．:：]?\s*/
    )
    if (codeMatch) {
      const token = codeMatch[1] || codeMatch[2] || codeMatch[3] || codeMatch[4] || codeMatch[5]
      let num = chineseNumberToInt(token)
      if (!(num > 0)) {
        const idx = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'.indexOf(token)
        num = idx >= 0 ? idx + 1 : 0
      }
      if (num > 0) {
        const candidate = 'K' + num
        code = seenCodes[candidate] ? 'K' + (rules.length + 1) : candidate
      }
      rest = body.slice(codeMatch[0].length).trim()
    }
    if (!code) code = 'K' + (rules.length + 1)
    seenCodes[code] = true

    const criterionPart = rest.replace(/^[、.．:：\s]+/, '').replace(/[；;。\s]+$/, '').trim()

    // 无编号行：以连词/补充说明开头，或没有分值 → 视为上一条规则的续行
    const isContinuation =
      !codeMatch &&
      current() &&
      (score === null ||
        /^(?:并|且|同时|以及|还|另|其中|并写出|并说明|并指出|并答出|并需|须|需)/.test(text))
    if (isContinuation) {
      if (criterionPart) current().criterion = current().criterion ? current().criterion + '；' + criterionPart : criterionPart
      if (score !== null && !(Number(current().max_score) > 0)) current().max_score = score
      continue
    }
    if (!criterionPart && score === null && !codeMatch) continue

    const rule = {
      code: code,
      group: group || '内容要点',
      point_no: code.replace(/^K/, '') || String(rules.length + 1),
      max_score: score,
      criterion: criterionPart,
      negative_example: negativePart || (criterionPart ? deriveNegativeExample(criterionPart) : ''),
      negative_example_origin: negativePart ? 'source_text' : criterionPart ? 'derived' : 'none',
      tags: tags,
      note: note,
      origin: PACK_ORIGIN.SOURCE,
      review_status: PACK_REVIEW_STATUS.PENDING
    }
    rules.push(rule)
  }

  return { rules: rules, bands: bands }
}

/** 兼容旧调用：只要规则数组 */
export function parseRubricLines(lines) {
  return parseRubricBlock(lines).rules
}

/* ------------------------------------------------------------------ */
/* 题块 → 标准题目                                                      */
/* ------------------------------------------------------------------ */

function normalizeQuestionTypeValue(raw) {
  const clean = String(raw || '').trim()
  if (!clean) return ''
  const lower = clean.toLowerCase()
  if (TYPE_VALUES.includes(lower)) return lower
  return inferQuestionTypeFromText(clean)
}

function stripTitleScore(text) {
  return String(text || '')
    .replace(/[（(【\[]?\s*(?:共|满分|计)?\s*\d+(?:\.\d+)?\s*分\s*[）)】\]]?\s*$/, '')
    .trim()
}

function shortTitleFromHeading(title, questionType) {
  const clean = stripTitleScore(String(title || '')).replace(/^[\s、.．:：\-]+/, '').trim()
  if (!clean) return QUESTION_TYPE_LABEL[questionType] || '题目'
  if (clean.length <= 14) return clean
  return QUESTION_TYPE_LABEL[questionType] || clean.slice(0, 14)
}

/** 题块 → 草稿题目对象（不含 set 分组） */
function buildQuestionFromBlock(block) {
  const qh = block.heading || {}
  const bufs = block.buffers || {}
  const joinLines = (list) => (Array.isArray(list) ? list.join('\n').trim() : '')

  let stem = joinLines(bufs.stem)
  // 题干里夹带的「要求：…」拆出来
  const inlineReq = stem.match(/(?:^|[。；;\n])\s*(?:作答要求|要求)\s*[:：]\s*([\s\S]+)$/)
  if (inlineReq) {
    const cut = stem.indexOf(inlineReq[0])
    const tail = inlineReq[1]
    stem = stem.slice(0, cut).trim()
    ;(bufs.requirements || []).push(tail.trim())
  }

  let requirements = []
  ;(bufs.requirements || []).forEach((line) => {
    splitRequirementLine(line).forEach((r) => requirements.push(r))
  })
  requirements = requirements.filter(Boolean)

  const titleText = String(qh.title || '').trim()
  if (!stem && titleText && titleText.length >= 8 && /^(?:请|结合|根据|依据|给定|阅读|谈谈|谈一谈|围绕|简述|指出|概括|归纳|分析|就|起草|写一)/.test(titleText)) {
    stem = stripTitleScore(titleText)
  }

  const explicitType = String(block.explicitType || '').trim()
  let questionType = normalizeQuestionTypeValue(explicitType)
  let typeInferred = false
  if (!questionType) {
    questionType = normalizeQuestionTypeValue(qh.type) || inferQuestionTypeFromText([titleText, stem, requirements.join('\n')].join('\n'))
    if (questionType) typeInferred = true
  }
  if (!questionType) {
    questionType = QUESTION_TYPES.SUMMARY
    typeInferred = true
  }

  const title = shortTitleFromHeading(titleText, questionType)

  let totalScore = qh.headingScore !== null && qh.headingScore !== undefined ? Number(qh.headingScore) : null
  if (!(totalScore > 0) && block.explicitScore !== null && block.explicitScore !== undefined) {
    totalScore = Number(block.explicitScore)
  }
  let scoreInferred = false
  if (!(totalScore > 0)) {
    const fromText = scoreFromStemText([titleText, stem, requirements.join('\n')].join('\n'))
    if (fromText) {
      totalScore = fromText
      scoreInferred = true
    }
  }
  if (totalScore !== null && Number.isFinite(totalScore)) totalScore = Math.round(totalScore * 1000) / 1000
  else totalScore = null

  let wordLimit = block.explicitWordLimit !== null && block.explicitWordLimit !== undefined ? Number(block.explicitWordLimit) : null
  let wordLimitInferred = false
  if (!(wordLimit > 0)) {
    const fromText = wordLimitFromText([titleText, stem, requirements.join('\n')].join('\n'))
    if (fromText) {
      wordLimit = fromText
      wordLimitInferred = true
    } else wordLimit = null
  }

  const answer = joinLines(bufs.answer)
  const analysis = joinLines(bufs.analysis)
  const intentNote = joinLines(bufs.intent)
  const rubricLines = bufs.rubric || []
  const rubricBlock = parseRubricBlock(rubricLines)
  const rules = rubricBlock.rules
  const bands = rubricBlock.bands
  const rubricNotes = []
  if (bands.length) {
    rubricNotes.push('原文按档次给分（档位制，非累加）：' + bands.join('；').slice(0, 600))
  }

  const no = String(qh.questionNo || '').trim()
  const rawExcerpt = [block.headingLine].concat((block.allLines || []).slice(0, 6)).join('\n').slice(0, 400)
  // 标准类目档案：题型命中的子类 + 作答要素/材料范围/应用文四要素（仅按题干特征建议，人工可在预览修改）
  const taxonomy = suggestTaxonomyProfile(
    [title, questionType === QUESTION_TYPES.SUMMARY ? '' : titleText, stem, requirements.join('\n')].join('\n'),
    questionType
  )

  return {
    question_no: no,
    title: title,
    question_type: questionType,
    subtype: taxonomy.subtype || '',
    elements: taxonomy.elements || [],
    material_scope: taxonomy.material_scope || '',
    context: taxonomy.context || {},
    total_score: totalScore,
    word_limit: wordLimit,
    stem: stem,
    requirements: requirements,
    reference_answer: answer,
    analysis: analysis,
    intent_note: intentNote,
    source: {
      file: block.sourceFile || '',
      page: null,
      raw_excerpt: rawExcerpt
    },
    inferred: {
      score: scoreInferred,
      type: typeInferred,
      word_limit: wordLimitInferred
    },
    rubric: {
      title: (title || QUESTION_TYPE_LABEL[questionType] || '题目') + '采分点',
      source: rules.length ? 'text' : bands.length ? 'tier_bands' : 'none',
      notes: rubricNotes,
      rules: rules
    }
  }
}

/* ------------------------------------------------------------------ */
/* 主流程：文本 → 标准包                                                 */
/* ------------------------------------------------------------------ */

/**
 * 清洗非标准原件文本 → 标准试卷包（1..N 份）。
 * @param {string} rawText
 * @param {object} [meta] { file, format, now }
 * @returns {{ ok:boolean, packs:object[], report:object, error:object|null }}
 */
export function cleanPaperSource(rawText, meta = {}) {
  const sourceText = String(rawText === undefined || rawText === null ? '' : rawText)
  if (!sourceText.trim()) {
    return {
      ok: false,
      packs: [],
      report: { lines: 0, keptLines: 0, noiseRemoved: 0, questionBlocks: 0, sets: 0, materials: 0 },
      error: { code: CLEAN_CODES.EMPTY_SOURCE, message: '文档内容为空' }
    }
  }

  const normalized = normalizeOcrText(sourceText)
  const rawLines = normalized.split('\n')
  const lines = []
  let noiseRemoved = 0
  for (let i = 0; i < rawLines.length; i += 1) {
    const stripped = stripMarkdownLine(rawLines[i]).trim()
    if (!stripped) {
      lines.push('')
      continue
    }
    if (isNoiseLine(stripped)) {
      noiseRemoved += 1
      continue
    }
    lines.push(stripped)
  }

  const sourceFile = String(meta.file || '').trim()
  const format = String(meta.format || '').trim()

  const paper = {
    title: '',
    year: '',
    province: '',
    exam_type: '',
    source: sourceFile,
    material_text: ''
  }
  let titleSet = false
  let preambleLines = []

  const materials = []
  let currentMaterial = null
  // 最近一段「资料区」从第几份资料开始 + 当前连续事件是否在资料区（用于把资料按套分组）
  let materialRunStart = 0
  let lastEventWasMaterial = false

  const blocks = []
  let currentBlock = null
  let mode = 'stem'
  let explicitScore = null
  let explicitType = ''
  let explicitWordLimit = null
  let pendingSetLabel = ''

  function addBuffer(target, line) {
    if (!target || !line) return
    target.push(line)
  }

  function finishBlock() {
    if (!currentBlock) return
    currentBlock.explicitScore = explicitScore
    currentBlock.explicitType = explicitType
    currentBlock.explicitWordLimit = explicitWordLimit
    blocks.push(currentBlock)
    currentBlock = null
    mode = 'stem'
    explicitScore = null
    explicitType = ''
    explicitWordLimit = null
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line) continue

    const setLabel = parseSetLabelLine(line)
    if (setLabel) {
      pendingSetLabel = setLabel
      if (!currentBlock) preambleLines.push(line)
      continue
    }

    const heading = detectQuestionHeading(line, { requireEvidence: false })
    // 题块内部（答案/解析/评分标准里）的「1. 解释含义（8 分）」这类带序号行不是新题：
    // 题块内只认强题号（Q1 / 第1题 / 题目一 / 【题目一】），题块外才允许弱序号起题。
    if (heading && (currentBlock ? heading.strong === true : true)) {
      finishBlock()
      currentBlock = {
        headingLine: line,
        heading: heading,
        setLabel: pendingSetLabel,
        materialCountAtStart: materials.length,
        materialRunStart: materialRunStart,
        hasFreshMaterialRun: lastEventWasMaterial,
        buffers: { stem: [], requirements: [], answer: [], analysis: [], rubric: [], intent: [] },
        allLines: []
      }
      pendingSetLabel = ''
      lastEventWasMaterial = false
      mode = 'stem'
      explicitScore = null
      explicitType = ''
      explicitWordLimit = null
      continue
    }

    const mat = parseMaterialHeading(line)
    if (mat) {
      finishBlock()
      if (!lastEventWasMaterial) materialRunStart = materials.length
      lastEventWasMaterial = true
      const matTextLines = []
      if (mat.rest) matTextLines.push(mat.rest)
      currentMaterial = {
        id: 'M' + (materials.length + 1),
        title: mat.title,
        text: '',
        lines: matTextLines
      }
      materials.push(currentMaterial)
      continue
    }

    // 资料收集中（尚未进入题块）
    if (currentMaterial && !currentBlock) {
      // 题块缓冲为空说明还在材料区
      currentMaterial.lines.push(line)
      continue
    }

    // 文档头（尚未遇到第一道题任何行）
    if (!blocks.length && !currentBlock) {
      const metaLine = parseMetaLine(line)
      if (metaLine) {
        if (metaLine.field === 'title' && isNoisePaperTitle(metaLine.value)) {
          // 「标题：申论（共 5 题，参考时限 150 分钟）」这类封面说明不是正式卷名 → 留在 preamble 供后续筛标题
          preambleLines.push(line)
          continue
        }
        paper[metaLine.field] = metaLine.value
        if (metaLine.field === 'title') {
          titleSet = true
          paper.title = metaLine.value
        }
        continue
      }
      if (!titleSet && !materials.length && preambleLines.length === 0) {
        // 首个非空行作为标题候选（清洗后允许编辑）；明显是封面说明/截断行时不采用
        const firstCandidate = stripTitleScore(line)
        if (!isNoisePaperTitle(firstCandidate)) {
          paper.title = firstCandidate
          titleSet = true
        }
        preambleLines.push(line)
        continue
      }
      preambleLines.push(line)
      continue
    }

    if (!currentBlock) {
      // 材料之后、第一题之前的自由行 → 忽略但记录到 preamble
      preambleLines.push(line)
      continue
    }

    currentBlock.allLines.push(line)
    const marker = classifySubMarker(line)

    // 题块里出现新一段「评分标准/参考答案/解析/要求/题干」
    if (marker) {
      if (marker.mode === 'rubric' && marker.header) {
        mode = 'rubric'
        addBuffer(currentBlock.buffers.rubric, line)
        continue
      }
      if (marker.mode === 'score') {
        explicitScore = marker.value
        continue
      }
      if (marker.mode === 'type') {
        explicitType = marker.inline
        continue
      }
      if (marker.mode === 'word_limit') {
        explicitWordLimit = marker.value
        continue
      }
      mode = marker.mode
      if (marker.inline) addBuffer(currentBlock.buffers[mode], marker.inline)
      continue
    }

    if (mode === 'score' || mode === 'type' || mode === 'word_limit') {
      // 单列分值后紧跟的正文（如「分值：15」下一行就是题干）回到题干
      mode = 'stem'
    }
    if (mode === 'rubric' && currentBlock.buffers.rubric.length === 0) {
      // 评分标准标记行自身也可能带首条内容，classifySubMarker 的 inline 已加入 buffers
    }
    addBuffer(currentBlock.buffers[mode === 'title' ? 'stem' : mode], line)
  }
  finishBlock()

  // 收尾材料文本
  materials.forEach((m) => {
    m.text = (m.lines || []).join('\n').trim()
    delete m.lines
  })
  // 若只有文档头里的材料标题但无题块，也保留
  const materialTotal = materials.map((m) => m.text).filter(Boolean).join('\n\n')

  // 标题兜底：封面若被 pdfjs 抽成拉丁字母逐字带空格（如「S h a n d o n g…」）或没有中文，
  // 从文档头里挑一条像中文标题的短行；再不行用文件名（去扩展名）。
  const cjkCount = (value) => (String(value || '').match(/[\u4e00-\u9fff]/g) || []).length
  const looksGarbledTitle = (value) => {
    const s = String(value || '')
    if (!s) return true
    if (/(?:^|\s)[A-Za-z](?:\s[A-Za-z]){3,}/.test(s)) return true
    return cjkCount(s) < 2
  }
  if (looksGarbledTitle(paper.title) || isNoisePaperTitle(paper.title)) {
    const candidate = preambleLines.find(
      (l) =>
        l &&
        cjkCount(l) >= 4 &&
        l.length <= 48 &&
        !isNoisePaperTitle(stripTitleScore(l)) &&
        !parseMetaLine(l) &&
        !parseSetLabelLine(l) &&
        !detectQuestionHeading(l) &&
        !/^(?:说明|目录|前言|序言|目录|致|关于|考生注意|注意事项)[：:]/.test(l)
    )
    paper.title = candidate ? stripTitleScore(candidate) : ''
  }
  if (!paper.title && blocks.length && pendingSetLabel) paper.title = pendingSetLabel
  if (!paper.title && sourceFile) paper.title = deriveTitleFromFile(sourceFile)

  // 构建题目草稿
  const built = blocks.map((block) => ({
    block: block,
    question: buildQuestionFromBlock(Object.assign({ sourceFile: sourceFile }, block))
  }))

  if (!built.length) {
    const pack = normalizePaperPack(
      emptyPack({
        title: paper.title,
        year: paper.year,
        province: paper.province,
        exam_type: paper.exam_type,
        paper_source: paper.source,
        material_text: materialTotal,
        file: sourceFile,
        format: format,
        cleaned_by: 'rules',
        now: meta.now
      })
    )
    pack.materials = materials
    pack.paper.material_text = materialTotal
    return {
      ok: false,
      packs: [pack],
      report: { lines: lines.length, keptLines: lines.filter(Boolean).length, noiseRemoved, questionBlocks: 0, sets: 1, materials: materials.length },
      error: { code: CLEAN_CODES.NO_QUESTIONS, message: '没有识别到任何题块（缺题干/题号）：可手工添加题目，或检查原件格式' }
    }
  }

  // 按重复题号分组（成套）
  const sets = []
  built.forEach((item) => {
    const qNoRaw = String(item.question.question_no || '').trim()
    let set = sets[sets.length - 1]
    if (!set) {
      // 第一套包含文档开头到第二套开始前的全部资料
      set = { label: item.block.setLabel || '', materialStart: 0, items: [] }
      sets.push(set)
    }
    let qNo = qNoRaw
    if (!qNo) qNo = 'Q' + (set.items.length + 1)
    if (set.items.some((q) => q.question_no === qNo)) {
      set = {
        label: item.block.setLabel || '',
        materialStart: item.block.hasFreshMaterialRun
          ? item.block.materialRunStart
          : item.block.materialCountAtStart,
        items: []
      }
      sets.push(set)
    }
    item.question.question_no = qNo
    set.items.push(item.question)
  })

  // 资料按套切片
  const packs = sets.map((set, sIndex) => {
    const endMaterial = sIndex + 1 < sets.length ? sets[sIndex + 1].materialStart : materials.length
    const setMaterials = materials.slice(Math.min(set.materialStart, materials.length), Math.max(set.materialStart, endMaterial))
    const matText = setMaterials.map((m) => m.text).filter(Boolean).join('\n\n') || (sets.length === 1 ? materialTotal : '')
    const autoLabel = sets.length > 1 ? '第 ' + (sIndex + 1) + ' 组' : ''
    const label = set.label || autoLabel
    const baseTitle = !isNoisePaperTitle(paper.title) ? paper.title : deriveTitleFromFile(sourceFile) || pendingSetLabel || '未命名试卷'
    const derivedMeta = derivePaperMetaFromTitle(baseTitle)
    let title = baseTitle
    if (label && !title.includes(label)) title = title + '（' + label + '）'
    const pack = emptyPack({
      title: title,
      year: paper.year || derivedMeta.year,
      province: paper.province || derivedMeta.province,
      exam_type: paper.exam_type || derivedMeta.exam_type,
      paper_source: paper.source || sourceFile,
      material_text: matText,
      set_label: label,
      file: sourceFile,
      format: format,
      cleaned_by: 'rules',
      now: meta.now
    })
    pack.materials = setMaterials.map((m) => ({ id: m.id, title: m.title, text: m.text }))
    pack.questions = set.items.map((q) =>
      Object.assign({}, q, { inferred: q.inferred || { score: false, type: false, word_limit: false } })
    )
    // 每份包用稳定的 pack_id：文件 + 套别 + 首题号
    const firstNo = pack.questions[0] ? pack.questions[0].question_no : ''
    pack.pack_id = 'PACK-' + sha256Hex([sourceFile, label, firstNo, paper.title].join('|')).slice(0, 12)
    return normalizePaperPack(pack)
  })

  return {
    ok: true,
    packs: packs,
    report: {
      lines: lines.length,
      keptLines: lines.filter(Boolean).length,
      noiseRemoved: noiseRemoved,
      questionBlocks: built.length,
      sets: packs.length,
      materials: materials.length
    },
    error: null
  }
}

/** 汇总清洗结果的快速预览信息（给界面/测试用） */
export function summarizeCleanResult(result) {
  const packs = (result && Array.isArray(result.packs) && result.packs) || []
  const rows = packs.map((pack) => {
    const report = validatePaperPack(pack)
    return {
      pack_id: pack.pack_id,
      title: pack.paper.title,
      set_label: pack.set_label,
      questions: report.stats.questions,
      rules: report.stats.rules,
      pendingRules: report.stats.pendingRules,
      blocking: report.blockingIssues.length,
      readyForImport: report.readyForImport
    }
  })
  return {
    ok: !!(result && result.ok),
    packCount: packs.length,
    rows: rows,
    totalQuestions: rows.reduce((acc, r) => acc + r.questions, 0),
    totalRules: rows.reduce((acc, r) => acc + r.rules, 0),
    schema: PACK_SCHEMA
  }
}
