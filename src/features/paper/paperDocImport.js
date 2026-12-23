/**
 * 文档导入试卷（纯浏览器 / Node 共用，零第三方依赖）。
 *
 * 解决管理员「已有整套试卷文档，不想逐题手抄」的场景：
 *   - 支持 .md / .markdown / .txt（纯文本，按约定结构写）
 *   - 支持 .docx（Word 文档；内置最小 ZIP 读取 + DecompressionStream('deflate-raw')
 *     解压 word/document.xml，不引第三方库、不依赖任何远程服务）
 *   - 支持 .doc（Word 97-2003 二进制：内置 OLE 复合文档读取 + FIB/分片表抽文本；
 *     也兼容被改名成 .doc 的 .docx / RTF / HTML）
 *   - 支持 .pdf（仅带文字层的电子版；用 pdfjs-dist 抽文本，按坐标重排成行。
 *     扫描版/图片版没有文字层 → 明确报 PDF_NO_TEXT，提示另存为 .docx / .md / .txt）
 *
 * 文档结构约定见 PAPER_DOC_SAMPLE（同时用于页面说明与测试）：
 *
 *   # 2024 山东省考 A 卷
 *   年份: 2024
 *   省份: 山东
 *   考试类型: 省考
 *   来源: 2024 山东省考 A 卷真题
 *
 *   ## 给定资料
 *   （整套试卷共享的给定资料原文，直到下一个 ## 标题）
 *
 *   ## 题目
 *   ### Q1 归纳概括（15 分）
 *   题型: summary
 *   字数上限: 250
 *   题干: 请根据「给定资料 1」，概括……
 *   要求:
 *   - 全面、准确、有条理
 *   - 不超过 250 字
 *   参考答案: ……
 *   命题意图: ……
 *
 * 解析只做结构归一与完整性检查（标题/题干/分值必填），不替用户猜题意；
 * 有问题的条目在 errors 中逐条列出，不丢进数据库。
 */

import { handleDynamicImportFailure } from '../../lib/staleChunk.js'
import { sanitizePackTaxonomyProfile } from './paperPack.js'

export const PAPER_DOC_EXTENSIONS = Object.freeze(['.md', '.markdown', '.txt', '.docx', '.doc', '.pdf'])

export const PAPER_DOC_CODES = Object.freeze({
  UNSUPPORTED_FILE: 'UNSUPPORTED_FILE',
  EMPTY_DOCUMENT: 'EMPTY_DOCUMENT',
  DOCX_INVALID: 'DOCX_INVALID',
  DOCX_NO_DOCUMENT: 'DOCX_NO_DOCUMENT',
  DOCX_DEFLATE_UNSUPPORTED: 'DOCX_DEFLATE_UNSUPPORTED',
  DOC_INVALID: 'DOC_INVALID',
  DOC_NO_TEXT: 'DOC_NO_TEXT',
  PDF_READ_FAILED: 'PDF_READ_FAILED',
  PDF_NO_TEXT: 'PDF_NO_TEXT',
  PAPER_TITLE_MISSING: 'PAPER_TITLE_MISSING',
  PAPER_TITLE_TOO_LONG: 'PAPER_TITLE_TOO_LONG',
  PAPER_MATERIAL_TOO_LONG: 'PAPER_MATERIAL_TOO_LONG',
  QUESTION_STEM_TOO_LONG: 'QUESTION_STEM_TOO_LONG',
  NO_QUESTIONS: 'NO_QUESTIONS',
  QUESTION_STEM_MISSING: 'QUESTION_STEM_MISSING',
  QUESTION_SCORE_MISSING: 'QUESTION_SCORE_MISSING'
})

export const PAPER_DOC_SAMPLE = `# 2024 山东省考 A 卷
年份: 2024
省份: 山东
考试类型: 省考
来源: 2024 山东省考 A 卷真题

## 给定资料

给定资料 1：……（把整套试卷共享的材料原文放在这里，可多段）……

## 题目

### Q1 归纳概括（15 分）
题型: summary
字数上限: 250
题干: 请根据「给定资料 1」，概括 F 市如何实现「从过去的『能办』到现在的『方便办』『高效办』」。
要求:
- 全面、准确、有条理
- 不超过 250 字
参考答案: （仅老师可见的参考答案）
命题意图: （仅老师可见的命题意图 / 批改提示）

### Q2 综合分析（20 分）
题型: analysis
字数上限: 300
题干: 谈谈对「点燃了乡村文化振兴的星火」的理解。
要求:
- 理解准确、分析透彻、条理清晰
- 不超过 300 字
`

const QUESTION_TYPE_ALIASES = Object.freeze({
  summary: 'summary',
  归纳概括: 'summary',
  概括: 'summary',
  概括题: 'summary',
  概括归纳: 'summary',
  analysis: 'analysis',
  综合分析: 'analysis',
  分析: 'analysis',
  词句理解: 'analysis',
  句子理解: 'analysis',
  词句理解题: 'analysis',
  综合分析题: 'analysis',
  measure: 'measure',
  提出对策: 'measure',
  对策: 'measure',
  对策题: 'measure',
  提出对策题: 'measure',
  execution: 'execution',
  贯彻执行: 'execution',
  应用文: 'execution',
  公文: 'execution',
  公文写作: 'execution',
  应用文写作: 'execution',
  贯彻执行题: 'execution',
  essay: 'essay',
  文章论述: 'essay',
  文章写作: 'essay',
  大作文: 'essay',
  作文: 'essay',
  议论文: 'essay',
  申论大作文: 'essay'
})

const FIELD_PATTERNS = Object.freeze([
  ['stem', /^(?:题\s*干|题\s*目\s*内\s*容|题\s*目|问\s*题)\s*[:：]\s*(.*)$/],
  ['requirements', /^(?:作\s*答\s*要\s*求|要\s*求)\s*[:：]\s*(.*)$/],
  ['totalScore', /^(?:分\s*值|满\s*分|本\s*题\s*满\s*分)\s*[:：]\s*(.*)$/],
  ['wordLimit', /^(?:字\s*数\s*上\s*限|字\s*数\s*要\s*求|字\s*数)\s*[:：]\s*(.*)$/],
  ['questionType', /^(?:题\s*型)\s*[:：]\s*(.*)$/],
  ['analysis', /^(?:答\s*案\s*解\s*析|试\s*题\s*解\s*析|题\s*目\s*解\s*析|解\s*析|思\s*路\s*点\s*拨|解\s*题\s*思\s*路)\s*[:：]\s*(.*)$/],
  ['reference', /^(?:参\s*考\s*答\s*案|参\s*考\s*解\s*析|答\s*案)\s*[:：]\s*(.*)$/],
  ['intent', /^(?:命\s*题\s*意\s*图|批\s*改\s*提\s*示|评\s*分\s*意\s*图|考\s*察\s*意\s*图)\s*[:：]\s*(.*)$/],
  ['questionNo', /^(?:题\s*号)\s*[:：]\s*(.*)$/]
])

// 单独成行、没有冒号的字段标签（PDF 抽文本 / Word 复制 / OCR 常见：「题 目」「要 求」「参考答案」）
const LABEL_ONLY_PATTERNS = Object.freeze([
  ['stem', /^(?:题\s*目|题\s*干|问\s*题)\s*[:：]?$/],
  ['requirements', /^(?:作\s*答\s*要\s*求|要\s*求)\s*[:：]?$/],
  ['totalScore', /^(?:分\s*值|满\s*分|本\s*题\s*满\s*分)\s*[:：]?$/],
  ['wordLimit', /^(?:字\s*数\s*上\s*限|字\s*数\s*要\s*求)\s*[:：]?$/],
  ['analysis', /^(?:答\s*案\s*解\s*析|试\s*题\s*解\s*析|题\s*目\s*解\s*析|解\s*析|思\s*路\s*点\s*拨)\s*[:：]?$/],
  ['reference', /^(?:参\s*考\s*答\s*案|参\s*考\s*解\s*析)\s*[:：]?$/],
  ['intent', /^(?:命\s*题\s*意\s*图|批\s*改\s*提\s*示)\s*[:：]?$/]
])

const META_PATTERNS = Object.freeze([
  ['title', /^(?:试卷(?:名称)?|标题)\s*[:：]\s*(.+)$/],
  ['year', /^年份\s*[:：]\s*(.+)$/],
  ['province', /^(?:省份|地区)\s*[:：]\s*(.+)$/],
  ['examType', /^(?:考试类型|考试类别|类型)\s*[:：]\s*(.+)$/],
  ['source', /^来源(?:说明)?\s*[:：]\s*(.+)$/]
])

const LIST_ITEM_RE = /^(?:[-*•·]|\d+[.、．)]|[（(]\d+[)）])\s*(.*)$/
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/
const QUESTION_HEADING_RE =
  /^(?:第\s*(\d+)\s*题|[Qq]\s*(\d+)|(\d+)\s*[.、．]|(\d+)\s*题)(?:\s+|$|[.、．:：])?/

function normalizeText(text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    // 全角数字/字母统一成半角：OCR 和中文排版里「１５ 分」也能被分值规则识别
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

function cleanInline(value) {
  return String(value || '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .trim()
}

function toHalfWidthPunct(text) {
  return String(text || '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/：/g, ':')
    .replace(/，/g, ',')
    .replace(/；/g, ';')
}

function parseNumberLoose(value) {
  const match = String(value || '').match(/-?\d+(?:\.\d+)?/)
  if (!match) return null
  const n = Number(match[0])
  return Number.isFinite(n) ? n : null
}

function normalizeQuestionType(value) {
  const cleaned = toHalfWidthPunct(cleanInline(value))
    .replace(/[()（）\s]/g, '')
    .split(/[/、,，;；]/)[0]
  if (!cleaned) return ''
  const lower = cleaned.toLowerCase()
  if (QUESTION_TYPE_ALIASES[lower]) return QUESTION_TYPE_ALIASES[lower]
  const keys = Object.keys(QUESTION_TYPE_ALIASES)
  for (let i = 0; i < keys.length; i += 1) {
    if (cleaned.includes(keys[i])) return QUESTION_TYPE_ALIASES[keys[i]]
  }
  return ''
}

function detectTypeFromTitle(title) {
  return normalizeQuestionType(String(title || '').replace(/[（(][^）)]*\d+\s*分[^）)]*[）)]/g, ''))
}

// 括号兼容 OCR 常见误形（〈《<〔【 与 ]]〉》>〕】 等），仅用于「（15 分）」这类分值标注；
// OCR 数字间可能夹空格（「1 5 分」），\d(?:\s*\d)* 统一兼容。
const HEADING_SCORE_RE =
  /[（(〈《<〔\[【]\s*(?:共\s*)?(\d(?:\s*\d)*)\s*分\s*[）)〉》>〕\]】][。．.]?/
// 真题解析册常见写法：分值直接跟在题目标题行尾，且与标题之间没有空格、
// 也没有括号（「Q1 归纳概括……15 分」「Q3 应用文……短评25 分」）。
// 只允许出现在行尾，避免把正文/要求里的「丢 1 分」当分值。
const HEADING_SCORE_TAIL_RE =
  /(?:共|满分|分值|本题满分|本题)?\s*[:：]?\s*(\d(?:\s*\d){0,2})\s*分\s*[）)】\]]?[。．.]?\s*$/
// 整行只有分值（OCR 把括号分值拆到下一行：「（15 分）」「满分：15 分」「15 分」）
const SCORE_ONLY_LINE_RE =
  /^[（(〈《<〔\[【]?\s*(?:共|满分|分值|本题满分|本题)?\s*[:：]?\s*(\d(?:\s*\d){0,2})\s*分\s*[）)〉》>〕\]】]?[。．.]?\s*$/
// 分值前的动词/限定词用于排除「至少丢 1 分」「每题 2 分」这类描述性文字
const SCORE_TAIL_CONTEXT_RE = /(?:丢|扣|得|失|加|给|每|至少|最多|不超过)\s*$/

function normalizeScoreDigits(raw) {
  return Number(String(raw || '').replace(/\s+/g, ''))
}

function extractHeadingScore(text) {
  const value = String(text || '')
  let m = value.match(HEADING_SCORE_RE)
  if (!m) {
    const tail = value.match(HEADING_SCORE_TAIL_RE)
    if (tail) {
      const prefix = value.slice(0, tail.index).trim()
      // 「丢 1 分」「每题 2 分」不是本题分值
      if (!prefix || !SCORE_TAIL_CONTEXT_RE.test(prefix)) m = tail
    }
  }
  if (!m) return null
  const n = normalizeScoreDigits(m[1])
  return Number.isFinite(n) && n > 0 && n <= 150 ? n : null
}

function stripHeadingScore(text) {
  return String(text || '')
    .replace(new RegExp(HEADING_SCORE_RE.source, 'g'), '')
    .replace(HEADING_SCORE_TAIL_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 仅当整行就是「15 分 / （15 分）/ 满分：15 分」时返回分值，否则 null */
function extractScoreOnlyLine(line) {
  const m = String(line || '').trim().match(SCORE_ONLY_LINE_RE)
  if (!m) return null
  const n = normalizeScoreDigits(m[1])
  return Number.isFinite(n) && n > 0 && n <= 150 ? n : null
}

/* ------------------------------------------------------------------ */
/* 题号识别（兼容纯文本 / Word / PDF / OCR 识别出的常见题号写法）        */
/* ------------------------------------------------------------------ */

const CN_DIGIT = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

/** 中文小序号转数字：1-99（一 ~ 九十九），无法解析返回 0 */
export function chineseNumberToInt(token) {
  const value = String(token || '').trim()
  if (!value) return 0
  if (/^\d+$/.test(value)) return Number(value)
  if (/^十$/.test(value)) return 10
  const tenIdx = value.indexOf('十')
  if (tenIdx === -1) {
    const digit = CN_DIGIT[value]
    return value.length === 1 && digit ? digit : 0
  }
  const head = value.slice(0, tenIdx)
  const tail = value.slice(tenIdx + 1)
  const tens = head ? CN_DIGIT[head] : 1
  const ones = tail ? CN_DIGIT[tail] : 0
  if (!tens || (tail && !ones)) return 0
  return tens * 10 + ones
}

/**
 * 申论材料标题：`材料一` / `材料二：` / `给定资料1` / `【材料三】`。
 *
 * - 行本身只有标题（可带冒号）时返回序号文本（无序号返回 '资料'）；
 * - 允许正文与标题同一行（`材料一 F 市……`）的情况需显式 `allowInline: true`，
 *   避免题干里引用「材料一……」的句子被误当成新的材料段落。
 * 不是材料标题返回空字符串。
 */
export function detectMaterialHeading(rawLine, opts = {}) {
  const clean = cleanInline(rawLine)
  if (!clean) return ''
  const exact = clean.match(
    /^[【\[]?\s*(?:给定资料|给定材料|材料原文|材料|资料)\s*([0-9一二三四五六七八九十]+)?\s*[】\]]?\s*[：:]?$/
  )
  if (exact) return exact[1] || '资料'
  if (opts && opts.allowInline) {
    const inline = clean.match(
      /^[【\[]?\s*(?:给定资料|给定材料|材料|资料)\s*([0-9一二三四五六七八九十]+)\s*[】\]]?(?:\s|[：:])/
    )
    if (inline) return inline[1]
  }
  return ''
}

/**
 * 从任意一段文本（题干 / 要求 / 标题）里扫描题型词。
 * 用于“标题没写题型 / OCR 丢了题号”时推断，显式字段永远优先。
 */
/** 是否只是一个「题型标签」（如 归纳概括 / 综合分析 / 应用文写作 / 词句理解），
 *  用于允许 OCR 丢掉题号时由「题型标签 + 分值」独立起题；带句子的题干（起草一份倡议书）不算。 */
function isPureQuestionTypeLabel(rawText) {
  const cleaned = stripHeadingScore(String(rawText || ''))
    .replace(/[：:、.．\s]/g, '')
    .trim()
  if (!cleaned) return false
  const candidates = Object.keys(QUESTION_TYPE_ALIASES)
    .filter((key) => /^[\u4e00-\u9fff]+$/.test(key))
  for (let i = 0; i < candidates.length; i += 1) {
    const alias = candidates[i]
    if (cleaned === alias || cleaned === alias + '题') return true
  }
  return false
}

export function inferQuestionTypeFromText(rawText) {
  const text = stripHeadingScore(String(rawText || ''))
  if (!text) return ''
  if (/(?:文章|议论文|大作文|申论作文|论述)/.test(text) && /(?:写|围绕|自拟|题目|立意|1000|800|字数)/.test(text)) return 'essay'
  // 明确的公文/应用文文种（不依赖上下文动词）
  const strongExecution =
    /(?:应用文|公文|发言稿|倡议书|短评|简报|公开信|建议书|宣传稿|讲解稿|编者按|致辞|讲话稿)/.test(text)
  // 容易出现在材料/题干里的文种词（「政府工作报告」「……通知」）：只有出现「写/拟/起草/撰写…」才判应用文
  const softExecution =
    /(?:汇报|报告|通知|方案|提纲|工作总结|调研报告|新闻稿|推介|介绍)/.test(text) &&
    /(?:写|拟|起草|草拟|撰写|拟定|拟写|制作|编发|准备|提交|形成)[^。；;]{0,24}(?:汇报|报告|通知|方案|提纲|工作总结|调研报告|新闻稿|推介|介绍|发言稿|倡议书|短评|简报|公开信|建议书|宣传稿|讲解稿)/.test(text)
  if (strongExecution || softExecution) return 'execution'
  if (/(?:对策|建议|措施|怎么办|如何解决|如何推进|如何做好|提出.*(?:建议|对策|措施))/.test(text)) return 'measure'
  if (/(?:谈谈|谈一谈|如何理解|怎么理解|理解|解释|阐述|评析|含义|词句|句子|分析|认识|看法)/.test(text)) return 'analysis'
  if (/(?:概括|归纳|总结|梳理|提炼|概述|简述)/.test(text)) return 'summary'
  return ''
}

const SCORE_CONTEXT_REJECT_RE =
  /(?:丢|扣|失|得|加|给|每|至少|最多|超过|不低于|不高于|低于|高于|合计|总分|满分率|得分率)\s*$/

/** 从题干/标题/要求的文本里找本题明确写出的分值（不猜、不按比例换算） */
function scoreFromText(rawText) {
  const text = String(rawText || '')
  // 1) 括号写法：（15 分）〈20 分)【25 分】等，任意位置
  const bracketed = text.match(HEADING_SCORE_RE)
  if (bracketed) {
    const n = normalizeScoreDigits(bracketed[1])
    if (n > 0 && n <= 150) return n
  }
  // 2) 文字写明的「满分 15 分 / 分值：20 分 / 本题 25 分」
  const labeled = text.match(/(?:满分|分值|本题满分|本题)\s*[:：]?\s*(\d{1,3})\s*分/)
  if (labeled) {
    const n = Number(labeled[1])
    if (n > 0 && n <= 150) return n
  }
  // 3) 行尾直接跟分值：「…好在哪里15 分」「…案例摘要25 分」「…一篇文章40 分」
  //    只认行尾（先按行扫描），并排除「丢 1 分 / 每题 2 分 / 总分 100 分」等描述性文字。
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line || line.length > 120) continue
    const m = line.match(/(\d(?:\s*\d){0,2})\s*分\s*[）)】\]]?[。．.]?\s*$/)
    if (!m) continue
    const prefix = line.slice(0, m.index).trim()
    if (prefix && SCORE_CONTEXT_REJECT_RE.test(prefix)) continue
    const n = normalizeScoreDigits(m[1])
    if (n > 0 && n <= 150) return n
  }
  return null
}

/** 把从题干里识别出的分值标记从文本行尾去掉（保留题干语义） */
function stripScoreFromText(rawText) {
  return String(rawText || '')
    .split('\n')
    .map((rawLine) => {
      let line = rawLine
      // 去掉行尾的「15 分 / （15 分）/ 满分 15 分」，但不动「丢 1 分」等正文
      const m = line.trim().match(/(\d(?:\s*\d){0,2})\s*分\s*[）)】\]]?[。．.]?\s*$/)
      if (m) {
        const prefix = line.trim().slice(0, m.index).trim()
        if (!prefix || !SCORE_CONTEXT_REJECT_RE.test(prefix)) {
          line = prefix
            .replace(/[（(〈《<〔\[【]\s*(?:共|满分|分值|本题满分|本题)?\s*[:：]?\s*$/, '')
            .trim()
        }
      }
      return line
    })
    .filter((line) => line !== '')
    .join('\n')
}

/**
 * 从题干/要求原文读取「字数上限」：
 * - 区间（1000—1200 字、1000～1200 字、1000-1200字、字数 1000 至 1200）取更大的上限；
 * - 明确上限（不超过 250 字、250 字以内、字数上限：250、不超过 250）取该数；
 * - 只有下限（不少于 1000 字）不当作上限，返回 null。
 */
export function wordLimitFromText(rawText) {
  const text = String(rawText || '').replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  if (!text.trim()) return null
  const pick = (n) => {
    const v = Number(n)
    return Number.isFinite(v) && v >= 10 && v <= 5000 ? Math.floor(v) : null
  }
  // 1) 带「字数/限」前缀的区间（结尾「字」可省略）
  let m = text.match(/(?:字数(?:上限|要求|限制)?|限)\s*[:：]?\s*(\d{2,4})\s*字?\s*[—\-–~～至到]+\s*(\d{2,4})\s*字?/)
  if (!m) {
    // 2) 裸区间（必须带结尾「字」，避免把年份区间误当字数）
    m = text.match(/(\d{2,4})\s*字?\s*[—\-–~～至到]+\s*(\d{2,4})\s*字/)
  }
  if (m) {
    const upper = pick(Math.max(Number(m[1]), Number(m[2])))
    if (upper) return upper
  }
  // 3) 明确上限
  m = text.match(/(?:不超过|不多于|至多|字数(?:上限|要求|限制)?|上限|限)\s*[:：]?\s*(\d{2,4})\s*字?/)
  if (m) {
    const n = pick(m[1])
    if (n) return n
  }
  // 4) 250 字以内 / 250 字左右
  m = text.match(/(\d{2,4})\s*字(?:以内|以下|左右)/)
  if (m) {
    const n = pick(m[1])
    if (n) return n
  }
  return null
}

/**
 * 判断一行是否像一道题的标题行（供 Markdown 标题、纯文本行、材料结束后、OCR 文本共用）。
 *
 * 返回 null（不是题目标题）或：
 *   { questionNo, headingScore, title, type, strong, autoNumber }
 *
 * 兼容写法：
 * - `Q1 归纳概括（15 分）`、`第1题 ...`、`第 一 题 ...`
 * - `【题目一】`、`题目一：...`、`问题二 …`
 * - OCR 误形：`QT1 归纳概括〈15 分)`、`QI 归纳概括（15 分）`、`Q 1 ...`
 * - `一、根据给定资料1，概括……（15 分）`、`（一）归纳概括（15 分）`、`1、归纳概括（15 分）`、`（1）...`
 * - OCR 丢掉题号：短行里同时出现题型词与分值，如 `归纳概括（15 分）`（自动顺序编号）
 *
 * 要求：带「序号但无 Q/第N题/题目N」的写法必须有题型证据，避免把「要求」列表或正文编号
 * 误当新题；`requireEvidence` 为 true（已在某道题内）时更严格，必须有题型 + 分值。
 */
export function detectQuestionHeading(rawLine, opts = {}) {
  const requireEvidence = Boolean(opts && opts.requireEvidence)
  const clean = cleanInline(rawLine)
  if (!clean) return null

  // 章节编号如「1.3 大作文：先定档…」不是题号；小数编号直接排除
  if (/^\d+\.\d+(?:[\s.、．:：]|$|[^\d])/.test(clean)) return null

  // 目录/概览行：同一行出现多个题号（例如「Q1 归纳概括 ｜ Q2 词句理解」）不是题目标题
  const multiNo = clean.match(
    /(?:[Qq]\s*[Tt]?\s*\d|[Qq]\s*[Il|｜](?=\s|$)|第\s*[0-9一二三四五六七八九十]+\s*题|题目\s*[0-9一二三四五六七八九十]+)/g
  )
  if (multiNo && multiNo.length > 1) return null

  // 表格行/自评表/时间分配表不是题目标题：
  //   「Q1 概括15 20 分钟读材料…」「Q1 ①打包办②数据共享…15」「Q4 立意准度 ＋ 分论点递进 ＋ …」
  // 真题目行不会带「分钟」「①②」或大量「＋」；不含括号分值也没有「N 分」的纯表格行直接排除。
  if (/分钟/.test(clean)) return null
  if (/[①②③④⑤⑥⑦⑧⑨⑩]/.test(clean)) return null
  if (/＋/.test(clean) && !/[（(〈《<〔\[【]\s*(?:共\s*)?\d(?:\s*\d)*\s*分/.test(clean)) return null

  const headingScore = extractHeadingScore(clean)
  const withoutScore = stripHeadingScore(clean)
  let type = detectTypeFromTitle(withoutScore)
  const short = clean.length <= 48

  let m
  let questionNo = ''
  let prefixLength = 0
  let strong = false

  if ((m = clean.match(/^第\s*([0-9一二三四五六七八九十]+)\s*题/))) {
    const n = chineseNumberToInt(m[1])
    questionNo = n > 0 ? 'Q' + n : ''
    prefixLength = m[0].length
    strong = true
  } else if ((m = clean.match(/^[【\[]\s*(?:题目|问题)\s*([0-9一二三四五六七八九十]+)\s*[】\]]/))) {
    const n = chineseNumberToInt(m[1])
    questionNo = n > 0 ? 'Q' + n : ''
    prefixLength = m[0].length
    strong = true
  } else if (
    (m = clean.match(/^(?:题目|问题)\s*([0-9一二三四五六七八九十]+)(?=[\s：:、.．\-】\]]|$)/))
  ) {
    const n = chineseNumberToInt(m[1])
    questionNo = n > 0 ? 'Q' + n : ''
    prefixLength = m[0].length
    strong = true
  } else if ((m = clean.match(/^[Qq]\s*[TtIil|｜]?\s*([0-9](?:\s?[0-9])?)(?=\s|[.、．:：\-]|$|[^\x00-\x7F])/))) {
    const n = Number(m[1].replace(/\s+/g, ''))
    questionNo = n > 0 ? 'Q' + n : ''
    prefixLength = m[0].length
    strong = true
  } else if ((m = clean.match(/^[Qq]\s*([Il|｜])(?=\s|[.、．:：\-]|$|[^\x00-\x7F])/))) {
    // OCR 把 Q1 的「1」认成 I / l / |（如「QI 归纳概括（15 分）」）
    questionNo = 'Q1'
    prefixLength = m[0].length
    strong = true
  } else if (
    (m = clean.match(
      /^(?:[（(]\s*([0-9一二三四五六七八九十]+)\s*[)）]|([一二三四五六七八九十]+)\s*[、.．)）]|([0-9]{1,2})\s*[.．、)）])/
    ))
  ) {
    const token = m[1] || m[2] || m[3]
    const n = chineseNumberToInt(token)
    if (!(n > 0)) return null
    // 「一、」后面的整段内容才是题型判断对象（如「一、根据给定资料1，概括……」）
    const tail = stripHeadingScore(clean.slice(m[0].length))
      .replace(/^[\s、.．:：\-]+/, '')
      .trim()
    const tailType = detectTypeFromTitle(tail) || inferQuestionTypeFromText(tail)
    // 序号式标题必须有题型证据 +（已进题目时还要分值），否则可能只是要求列表 / 正文编号
    if (!tailType) return null
    if (requireEvidence && headingScore === null) return null
    if (headingScore === null && !short) return null
    type = tailType
    questionNo = 'Q' + n
    prefixLength = m[0].length
    strong = false
  } else if (headingScore !== null && isPureQuestionTypeLabel(withoutScore)) {
    // 题号被 OCR 完全识丢（或作者没写题号）：仅凭「纯题型标签 + 分值」为证据起题。
    // 带句子的题干（如「起草一份倡议书。（25 分）」）不是标题，避免把题干句拆成新题。
    const bareType = type || detectTypeFromTitle(withoutScore) || inferQuestionTypeFromText(withoutScore)
    if (!bareType) return null
    if (/^(?:请|结合|根据|依据|阅读|谈谈|简述|指出|说明|给定|材料|资料|作答|针对)/.test(withoutScore)) return null
    return {
      questionNo: '',
      headingScore,
      title: withoutScore,
      type: bareType,
      strong: true,
      autoNumber: true
    }
  } else {
    return null
  }

  const title = stripHeadingScore(clean.slice(prefixLength))
    .replace(/^[\s、.．:：\-]+/, '')
    .trim()

  return { questionNo, headingScore, title, type, strong, autoNumber: false }
}

/**
 * OCR 文本归一：Tesseract 识别中文时会在字间插入空格（如「题 干 :」「归 纳 概 括」），
 * 直接进解析器会让字段名、题型、括号分值全部对不上。这里只删除「紧邻 CJK 字符/全角标点」
 * 的空格，保留英文单词之间的空格与换行；不臆造、不纠错字。
 */
function isCjkLike(char) {
  if (!char) return true
  const code = char.codePointAt(0)
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    code === 0x2018 ||
    code === 0x2019 ||
    code === 0x201c ||
    code === 0x201d ||
    code === 0x2014 ||
    code === 0x2026 ||
    code === 0x00b7
  )
}

export function normalizeOcrText(text) {
  const lines = normalizeText(text).split('\n')
  const out = lines.map((line) => {
    const cleaned = line.replace(/[ \t]+/g, ' ').trim()
    let result = ''
    for (let i = 0; i < cleaned.length; i += 1) {
      const ch = cleaned[i]
      if (ch === ' ') {
        const prev = result.slice(-1)
        const next = cleaned[i + 1] || ''
        if (isCjkLike(prev) || isCjkLike(next)) continue
      }
      result += ch
    }
    return result
  })
  return out.join('\n')
}

function parseQuestionNo(raw) {
  const value = String(raw || '').trim()
  if (!value) return ''
  const digit = value.match(/(\d+)/)
  if (!digit) return value.toUpperCase().startsWith('Q') ? value.toUpperCase() : value
  return 'Q' + digit[1]
}

function splitSectionText(text) {
  const lines = normalizeText(text).split('\n')
  const out = []
  for (let i = 0; i < lines.length; i += 1) out.push(lines[i].replace(/\u3000/g, ' ').trimEnd())
  return out
}

/**
 * 纯文本（Markdown / TXT）→ 一套试卷对象。
 *
 * 注意：解析器不删除「未知行」，而是把它们收集到 warnings；
 * 但会影响结构的内容（缺标题、缺题干、缺分值、无题目）都是 errors，
 * 调用方必须在 errors 非空时拒绝导入。
 */
export function parsePaperDocument(rawText) {
  const text = normalizeText(rawText)
  const warnings = []
  const errors = []

  if (!text.trim()) {
    return {
      ok: false,
      errors: [{ code: PAPER_DOC_CODES.EMPTY_DOCUMENT, message: '文档内容为空' }],
      warnings,
      paper: null,
      questions: []
    }
  }

  const lines = splitSectionText(text)
  const paper = { title: '', year: '', province: '', exam_type: '', source: '', material_text: '' }
  let section = 'paper'
  let currentQuestion = null
  const questions = []
  let materialLines = []
  let currentField = ''
  let sawCommentTable = false

  function finishQuestion() {
    if (!currentQuestion) return
    questions.push(currentQuestion)
    currentQuestion = null
    currentField = ''
  }

  function warn(lineNo, message) {
    warnings.push({ line_no: lineNo, message })
  }

  function applyField(question, key, rawValue) {
    if (!question) return
    question.fields[key] = rawValue
  }

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index]
    const line = rawLine.trim()
    const lineNo = index + 1

    if (!line) {
      if (currentQuestion && currentField) currentQuestion.appendBlank = true
      continue
    }

    // Markdown 表格：不是本题格式时跳过，避免把粘贴的采分点表误当正文；离开表格块后状态复位
    if (/^\|.*\|$/.test(line)) {
      const next = lines[index + 1] || ''
      if (/^\|\s*-{2,}/.test(next.trim()) || sawCommentTable) {
        sawCommentTable = /\|\s*-{2,}/.test(next.trim()) || sawCommentTable
        warn(lineNo, '检测到 Markdown 表格，已跳过（本功能只导入题目；采分点请在题目后单独导入）')
        continue
      }
    } else {
      sawCommentTable = false
    }

    const heading = line.match(HEADING_RE)

    /* ---------- 一级/二级标题：试卷标题 / 章节 ---------- */
    if (heading) {
      const level = heading[1].length
      const titleText = cleanInline(heading[2])
      const normalized = toHalfWidthPunct(titleText)

      if (level === 1) {
        finishQuestion()
        if (!paper.title) paper.title = titleText
        else warn(lineNo, `多余的试卷标题（已使用第一个）：「${titleText}」`)
        section = 'paper'
        currentField = ''
        continue
      }

      const mdMaterial = normalized.match(
        /^(?:给定资料|给定材料|材料|材料原文|资料)(?:\s*([0-9一二三四五六七八九十]+))?(?:\s*[（(][^）)]*[）)])?$/
      )
      if (mdMaterial) {
        finishQuestion()
        section = 'material'
        currentField = ''
        // 带序号/备注的标题（「给定资料 1」「材料一（…）」）保留进材料原文便于对照；纯「给定资料」不进正文
        if (mdMaterial[1] || /[（(]/.test(normalized)) materialLines.push(titleText)
        continue
      }
      if (/^(?:题目|试题|题目列表|问题|作答题目)$/.test(normalized)) {
        finishQuestion()
        section = 'questions'
        currentField = ''
        continue
      }

      // 题目标题（### Q1 ... 或任何级别标题里含题号/题型）
      const headingContent = stripHeadingScore(titleText)
      const detectedHeading = detectQuestionHeading(titleText)
      if (
        level >= 2 &&
        (QUESTION_HEADING_RE.test(headingContent) || detectTypeFromTitle(headingContent) || detectedHeading)
      ) {
        finishQuestion()
        section = 'question'
        const q = newQuestionDraft()
        if (detectedHeading) {
          q.question_no = detectedHeading.questionNo || 'Q' + (questions.length + 1)
          q.headingScore = detectedHeading.headingScore
          q.title = detectedHeading.title
          if (detectedHeading.type) {
            q.fields.questionType = detectedHeading.type
            q.typeExplicit = true
          }
        } else {
          const qNo = headingContent.match(QUESTION_HEADING_RE)
          q.question_no = qNo ? parseQuestionNo(qNo[0]) : 'Q' + (questions.length + 1)
          q.headingScore = extractHeadingScore(titleText)
          const typeFromHeading = detectTypeFromTitle(headingContent)
          if (typeFromHeading) {
            q.fields.questionType = typeFromHeading
            q.typeExplicit = true
          }
          q.title = headingContent
            .replace(QUESTION_HEADING_RE, '')
            .replace(/^[\s、.．:：-]+/, '')
            .trim()
        }
        currentQuestion = q
        currentField = ''
        continue
      }

      // 其它二级以上标题：若还在题目内，可能是字段小标题，忽略并告警
      warn(lineNo, `未识别的标题，已忽略：「${line}」`)
      continue
    }

    /* ---------- 无 Markdown 标记的章节行（纯文本 / Word 复制常见） ---------- */
    if (!currentQuestion) {
      const plainSection = toHalfWidthPunct(cleanInline(line))
      if (section !== 'material' && detectMaterialHeading(line, { allowInline: true })) {
        finishQuestion()
        section = 'material'
        currentField = ''
        // 「给定资料」这类纯章节标题不入正文；「材料一 / 给定资料1」带编号的保留在材料里便于对照
        const isBareSectionTitle = /^(?:给定资料|给定材料|材料原文|材料)\s*[：:]?$/.test(
          plainSection.trim()
        )
        if (!isBareSectionTitle) materialLines.push(cleanInline(line))
        continue
      }
      if (/^(?:题目|试题|题目列表|作答题目)$/.test(plainSection)) {
        finishQuestion()
        section = 'questions'
        currentField = ''
        continue
      }
    }

    /* ---------- 试卷元信息（只在没有进入题目且不在材料正文时） ---------- */
    if (!currentQuestion && section !== 'material') {
      let matchedMeta = false
      for (const [key, re] of META_PATTERNS) {
        const m = line.match(re)
        if (m) {
          const value = cleanInline(m[1])
          if (key === 'title') {
            if (!paper.title) paper.title = value
            else warn(lineNo, `重复的试卷标题，已忽略：「${value}」`)
          } else if (key === 'year') paper.year = value
          else if (key === 'province') paper.province = value
          else if (key === 'examType') paper.exam_type = value
          else if (key === 'source') paper.source = value
          matchedMeta = true
          break
        }
      }
      if (matchedMeta) continue
    }

    /* ---------- 章节：给定资料 ---------- */
    if (section === 'material' && !currentQuestion) {
      // 材料里允许出现任意「字段式」文本，原样收录（题干里含「要求:」很常见）。
      // 但纯文本/OCR 里没有「题目」小标题时，遇到题目标题行（Q1 / 第1题 / 一、归纳概括（15分）等）即视为材料结束。
      const looksLikeQuestionStart = Boolean(detectQuestionHeading(line))
      if (!looksLikeQuestionStart) {
        materialLines.push(line)
        continue
      }
      section = 'questions'
    }

    /* ---------- 题目标题行起始（无 Markdown 标记：纯文本 / Word 复制 / PDF / OCR） ---------- */
    if (!currentQuestion && section !== 'material' && section !== 'paper-meta') {
      const bareHeading = detectQuestionHeading(line)
      if (bareHeading) {
        const draft = newQuestionDraft()
        draft.question_no = bareHeading.questionNo || 'Q' + (questions.length + 1)
        draft.headingScore = bareHeading.headingScore
        if (bareHeading.type) {
          draft.fields.questionType = bareHeading.type
          draft.typeExplicit = true
        }
        draft.title = bareHeading.title
        currentQuestion = draft
        section = 'question'
        currentField = ''
        continue
      }
    }

    /* ---------- 题目字段 ---------- */
    if (currentQuestion) {
      // 解析册常见版式：一道题结束后接「材料二 / 给定资料2」再出下一题。
      // 只把「短行且仅材料标题」当作新一段材料，避免题干里引用「材料二……」被截断。
      const cleanLineForMaterial = cleanInline(line)
      if (cleanLineForMaterial.length <= 24 && detectMaterialHeading(cleanLineForMaterial)) {
        finishQuestion()
        section = 'material'
        currentField = ''
        materialLines.push(cleanLineForMaterial)
        continue
      }

      // 已在一道题里时，遇到下一道题的标题行（Q2 / 第2题 / 【题目二】/ 短行「题型+分值」等）先收尾再起题；
      // 这里比首次起题更严格，避免「要求」列表里的编号被误判成新题。
      const nextHeading = detectQuestionHeading(line, { requireEvidence: true })
      if (nextHeading) {
        finishQuestion()
        const nextDraft = newQuestionDraft()
        nextDraft.question_no = nextHeading.questionNo || 'Q' + (questions.length + 1)
        nextDraft.headingScore = nextHeading.headingScore
        if (nextHeading.type) {
          nextDraft.fields.questionType = nextHeading.type
          nextDraft.typeExplicit = true
        }
        nextDraft.title = nextHeading.title
        currentQuestion = nextDraft
        section = 'question'
        currentField = ''
        continue
      }

      // 单独成行的分值（OCR/PDF 常把表格里的分值拆下一行，或题目标题没写分值）：
      // 只在本行明确就是「15 分 / （15 分）/ 满分：15 分」时收下，不再当作题干正文。
      const scoreOnly = extractScoreOnlyLine(line)
      if (scoreOnly !== null && (currentQuestion.headingScore === null || currentQuestion.headingScore === undefined)) {
        currentQuestion.headingScore = scoreOnly
        continue
      }

      // 单独成行的字段标签（无冒号）：「题 目」「要 求」「参考答案」「命题意图」
      let labelOnly = null
      for (const [key, re] of LABEL_ONLY_PATTERNS) {
        if (re.test(cleanInline(line))) {
          labelOnly = key
          break
        }
      }
      if (labelOnly) {
        if (labelOnly === 'stem') {
          // 「Q1 归纳概括」和「题 目」之间若有一句主题说明（PDF 表格里的第二列），先并入题干再续写
          if (currentQuestion.stemLines && currentQuestion.stemLines.length) {
            const existingStem = currentQuestion.fields.stem || ''
            const extraStem = currentQuestion.stemLines.join('\n').trim()
            currentQuestion.fields.stem = existingStem
              ? existingStem + '\n' + extraStem
              : extraStem
            currentQuestion.stemLines = null
          }
        }
        currentField = labelOnly
        continue
      }

      let matchedField = null
      for (const [key, re] of FIELD_PATTERNS) {
        const m = line.match(re)
        if (m) {
          matchedField = { key, value: cleanInline(m[1]) }
          break
        }
      }

      if (matchedField) {
        currentField = matchedField.key
        if (matchedField.key === 'requirements') {
          currentQuestion.requirementLines = currentQuestion.requirementLines || []
          if (matchedField.value) currentQuestion.requirementLines.push(matchedField.value)
        } else if (matchedField.key === 'questionType') {
          const normalizedType = normalizeQuestionType(matchedField.value) || inferQuestionTypeFromText(matchedField.value)
          if (normalizedType) {
            currentQuestion.fields.questionType = normalizedType
            currentQuestion.typeExplicit = true
          } else warn(lineNo, `无法识别题型「${matchedField.value}」，请手动选择`)
        } else if (matchedField.key === 'totalScore') {
          const n = parseNumberLoose(matchedField.value)
          if (n !== null) currentQuestion.fields.totalScore = n
        } else if (matchedField.key === 'wordLimit') {
          const n = parseNumberLoose(matchedField.value)
          if (n !== null) currentQuestion.fields.wordLimit = n
        } else if (matchedField.key === 'questionNo') {
          currentQuestion.question_no = parseQuestionNo(matchedField.value)
        } else {
          currentQuestion.fields[matchedField.key] = matchedField.value
        }
        continue
      }

      // 要求下的列表项
      if (currentField === 'requirements') {
        const item = line.match(LIST_ITEM_RE)
        if (item) {
          currentQuestion.requirementLines = currentQuestion.requirementLines || []
          if (cleanInline(item[1])) currentQuestion.requirementLines.push(cleanInline(item[1]))
          continue
        }
      }

      if (currentField) {
        // 多行字段续行：题干 / 参考答案 / 命题意图按行拼接
        if (currentField === 'requirements') {
          const item = line.match(LIST_ITEM_RE)
          const value = item ? cleanInline(item[1]) : cleanInline(line)
          if (value) {
            currentQuestion.requirementLines = currentQuestion.requirementLines || []
            currentQuestion.requirementLines.push(value)
          }
        } else {
          const existing = currentQuestion.fields[currentField] || ''
          currentQuestion.fields[currentField] = existing ? existing + '\n' + cleanInline(line) : cleanInline(line)
        }
        continue
      }

      // 题目标题之后、字段之前的自由文本视为题干开头（Word 文档常见写法：标题下面直接是题干）
      if (!currentQuestion.fields.stem && !currentQuestion.stemLines) currentQuestion.stemLines = []
      if (currentQuestion.stemLines) currentQuestion.stemLines.push(cleanInline(line))
      continue
    }

    /* ---------- 试卷头部自由行 ---------- */
    if (section === 'paper') {
      if (line.startsWith('#')) continue
      // PDF / 纯文本导出的试卷通常第一行就是标题（没有「#」也没有「试卷名称:」前缀）：
      // 头部第一行非空、非字段、非题号时，作为试卷标题，避免整篇解析失败。
      const looksLikeQuestionOrField =
        detectQuestionHeading(line) !== null ||
        /^(?:第\s*\d+\s*题|[Qq]\s*\d+|题目\s*[0-9一二三四五六七八九十]+|\d+\s*[.、．)）]|[（(]\s*\d+\s*[)）])/.test(
          toHalfWidthPunct(cleanInline(line))
        )
      if (!paper.title && !looksLikeQuestionOrField) {
        paper.title = cleanInline(line)
        continue
      }
      // 头部未知行：可能是文档标题下面的说明文字，忽略并留痕
      warn(lineNo, `试卷头部未识别的行已忽略：「${line.slice(0, 40)}」`)
    } else if (section === 'questions' && !currentQuestion) {
      warn(lineNo, `题目章节中未归入任何题目的行已忽略：「${line.slice(0, 40)}」`)
    }
  }

  finishQuestion()

  /* ---------- 归一与校验 ---------- */

  const paperMaterial = materialLines.join('\n').trim()
  paper.material_text = paperMaterial

  const normalizedQuestions = []
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]
    const f = q.fields || {}
    const rawStemJoined = [f.stem || '', q.stemLines ? q.stemLines.join('\n') : '']
      .map((v) => String(v || '').trim())
      .filter(Boolean)
      .join('\n')
      .trim()
    const requirements = (q.requirementLines || [])
      .map((line) => cleanInline(line))
      .filter(Boolean)
    let title = cleanInline(q.title || '') || (rawStemJoined ? rawStemJoined.slice(0, 40) : '')
    // 有些版式把整句题目直接写在题号同一行（「题目二：请根据给定资料……（20分）」），
    // 没有单独的「题干:」行。标题本身明显是题干句时作为题干兜底，避免误报缺题干；
    // 只写「归纳概括」这类短标题不会触发（仍需正文题干）。
    let stem = rawStemJoined
    if (
      !stem &&
      title &&
      title.length >= 8 &&
      /^(?:请|结合|根据|依据|给定|阅读|谈谈|谈一谈|围绕|简述|指出|概括|归纳|分析|就)/.test(title)
    ) {
      stem = title
    }
    const fallbackText = [title, stem, requirements.join('\n')].filter(Boolean).join('\n')

    let totalScore =
      q.headingScore !== null && q.headingScore !== undefined
        ? q.headingScore
        : f.totalScore !== undefined && f.totalScore !== null
          ? Number(f.totalScore)
          : null
    let scoreInferred = false
    if (totalScore === null || !(totalScore > 0)) {
      const fromText = scoreFromText(fallbackText)
      if (fromText !== null) {
        totalScore = fromText
        scoreInferred = true
      }
    }
    // 分值已经从题干/标题里读出后，把行尾的分值标记从展示文本里去掉（如「…好在哪里15 分」→「…好在哪里」）
    if (totalScore !== null && totalScore > 0) {
      const strippedStem = stripScoreFromText(stem).trim()
      if (strippedStem && strippedStem !== stem) stem = strippedStem
      const strippedTitle = stripScoreFromText(title).trim()
      if (strippedTitle && strippedTitle !== title) title = strippedTitle
    }

    let questionType = f.questionType || ''
    let typeInferredFrom = ''
    if (!q.typeExplicit && !questionType) {
      const inferred = inferQuestionTypeFromText(fallbackText)
      if (inferred) {
        questionType = inferred
        typeInferredFrom = 'text'
      }
    }
    if (!questionType) questionType = 'summary'

    let wordLimit = f.wordLimit === undefined || f.wordLimit === null ? null : Number(f.wordLimit)
    let wordLimitInferred = false
    if (wordLimit === null || !(wordLimit > 0)) {
      const fromText = wordLimitFromText(fallbackText)
      if (fromText !== null) {
        wordLimit = fromText
        wordLimitInferred = true
      }
    }

    const question = {
      question_no: q.question_no || 'Q' + (i + 1),
      title: title,
      question_type: questionType,
      total_score: totalScore,
      word_limit: wordLimit,
      stem: stem,
      requirements: requirements,
      reference_answer: cleanInline(f.reference || ''),
      analysis: cleanInline(f.analysis || ''),
      intent_note: cleanInline(f.intent || '')
    }

    if (scoreInferred) {
      warnings.push({
        line_no: 0,
        question_no: question.question_no,
        message: `${question.question_no} 标题里没有直接分值，已从题干/要求文本中找到「${totalScore} 分」并采用，请核对是否正确。`
      })
    }
    if (typeInferredFrom) {
      warnings.push({
        line_no: 0,
        question_no: question.question_no,
        message: `${question.question_no} 没有写明题型，已按题干用词推断为「${questionType}」，请核对。`
      })
    }
    if (wordLimitInferred) {
      warnings.push({
        line_no: 0,
        question_no: question.question_no,
        message: `${question.question_no} 未单列字数上限，已从题干/要求中的「${wordLimit} 字」推断，请核对。`
      })
    }

    // 解析阶段不因缺题干拦下整份试卷：照常预览，题干留空并在「题干」列/编辑解析结果里补填
    if (!question.stem) {
      warnings.push({
        line_no: 0,
        question_no: question.question_no,
        code: PAPER_DOC_CODES.QUESTION_STEM_MISSING,
        message: `${question.question_no} 没有识别到题干——可在预览「题干」列直接补填，或点「编辑解析结果」填写；确认导入前必须有题干。`
      })
    }
    // 解析阶段不因「没识别到分值」而拦下整份试卷：题目照常预览，分值留空并提醒管理员
    // 在预览的「满分」列或「编辑解析结果」里补填（确认导入前仍要求每题分值 > 0，不猜测/不自动均分）。
    if (question.total_score === null || !(question.total_score > 0)) {
      warnings.push({
        line_no: 0,
        question_no: question.question_no,
        code: PAPER_DOC_CODES.QUESTION_SCORE_MISSING,
        message: `${question.question_no} 原文里没有识别到分值——可在预览「满分」列直接补填，或点「编辑解析结果」填写；分值不会自动猜测。`
      })
    }
    normalizedQuestions.push(question)
  }

  // 同一文档里出现多套试卷（A 卷 Q1-Q4 + B 卷 Q1-Q4，或解析册）时按单套试卷导入会重复题号，
  // 明确提醒管理员只保留一套；不静默猜测“哪套才是目标”。
  const noSeen = {}
  let duplicateNo = false
  for (let i = 0; i < normalizedQuestions.length; i += 1) {
    const no = normalizedQuestions[i].question_no
    if (noSeen[no]) duplicateNo = true
    noSeen[no] = true
  }
  if (duplicateNo) {
    warnings.push({
      line_no: 0,
      message:
        '检测到重复题号（同一文档里可能有 A/B 多套试卷、解析册或自评表）。本功能按「一套试卷」导入；请只保留你要导入的那一套的题干与资料，其余内容删除或另存后重新上传。'
    })
  }

  // 解析阶段不拦「缺标题 / 没有题目」：照常进预览，标题、题干、题目都可在预览里直接补填/添加
  if (!paper.title) {
    warnings.push({
      line_no: 0,
      code: PAPER_DOC_CODES.PAPER_TITLE_MISSING,
      message: '没有识别到试卷标题——可在预览顶部「试卷标题」直接填写，或点「编辑解析结果」补填。'
    })
  }
  if (!normalizedQuestions.length) {
    warnings.push({
      line_no: 0,
      code: PAPER_DOC_CODES.NO_QUESTIONS,
      message: '没有解析到题目——可点「编辑解析结果」→「＋ 添加题目」手工补录（或检查题号/标题格式后重传）。'
    })
  }
  if (normalizedQuestions.length && !paper.material_text) {
    warnings.push({ line_no: 0, message: '未解析到给定资料原文——导入后请到试卷详情补录「给定资料」' })
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    paper,
    questions: normalizedQuestions
  }
}

/**
 * 校验「结构化试卷对象」（来自 AI 版式整理或人工编辑）并归一成与 parsePaperDocument 相同的结构。
 *
 * 与文本解析共用同一套底线：标题、题干、每道题分值 > 0、题型合法、字段上限；
 * 缺分值/缺题干不会被放过；推断出的字段都会进 warnings 让管理员在预览里核对。
 */
export function validateStructuredPaper(raw) {
  const warnings = []
  const errors = []
  const data = raw && typeof raw === 'object' ? raw : {}
  const paperRaw = data.paper && typeof data.paper === 'object' ? data.paper : {}

  const paper = {
    title: cleanInline(paperRaw.title || ''),
    year: cleanInline(paperRaw.year || ''),
    province: cleanInline(paperRaw.province || ''),
    exam_type: cleanInline(paperRaw.exam_type || ''),
    source: cleanInline(paperRaw.source || ''),
    material_text: String(paperRaw.material_text || '').trim()
  }
  if (!paper.title) {
    warnings.push({
      line_no: 0,
      code: PAPER_DOC_CODES.PAPER_TITLE_MISSING,
      message: '没有识别到试卷标题——可在预览顶部「试卷标题」直接填写，或点「编辑解析结果」补填。'
    })
  }
  // 解析阶段不设长度上限：标题/资料/题干再长也先忠实抽出，进入预览由管理员核对。

  const list = Array.isArray(data.questions) ? data.questions : []
  const questions = []
  const seenNo = {}
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i] && typeof list[i] === 'object' ? list[i] : {}
    let questionNo = parseQuestionNo(item.question_no)
    if (!questionNo) questionNo = 'Q' + (i + 1)
    if (seenNo[questionNo]) {
      warnings.push({
        line_no: 0,
        message: `第 ${i + 1} 题题号与前面的题目重复（${questionNo}），请核对题号。`
      })
    }
    seenNo[questionNo] = true

    const requirements = (Array.isArray(item.requirements) ? item.requirements : [])
      .map((line) => cleanInline(line))
      .filter(Boolean)
    const title = cleanInline(item.title || '')
    let stem = String(item.stem || '').trim()
    if (
      !stem &&
      title &&
      title.length >= 8 &&
      /^(?:请|结合|根据|依据|给定|阅读|谈谈|谈一谈|围绕|简述|指出|概括|归纳|分析|就)/.test(title)
    ) {
      stem = title
    }

    let totalScore = null
    const rawScore = item.total_score
    if (rawScore !== null && rawScore !== undefined && rawScore !== '') {
      const n = Number(rawScore)
      if (Number.isFinite(n) && n > 0 && n <= 150) totalScore = n
    }

    let questionType = normalizeQuestionType(item.question_type || '')
    let typeInferred = false
    if (!questionType) {
      questionType = inferQuestionTypeFromText([title, stem, requirements.join('\n')].join('\n'))
      if (questionType) typeInferred = true
    }
    if (!questionType) questionType = 'summary'

    let wordLimit = null
    const rawLimit = item.word_limit
    if (rawLimit !== null && rawLimit !== undefined && rawLimit !== '') {
      const n = Number(rawLimit)
      if (Number.isFinite(n) && n > 0 && n <= 5000) wordLimit = Math.floor(n)
    }

    const fallbackText = [title, stem, requirements.join('\n')].filter(Boolean).join('\n')
    let scoreInferred = false
    if (totalScore === null) {
      const fromText = scoreFromText(fallbackText)
      if (fromText !== null) {
        totalScore = fromText
        scoreInferred = true
      }
    }
    let wordLimitInferred = false
    if (wordLimit === null) {
      const fromText = wordLimitFromText(fallbackText)
      if (fromText !== null) {
        wordLimit = fromText
        wordLimitInferred = true
      }
    }

    const taxonomy = sanitizePackTaxonomyProfile({
      question_type: questionType,
      subtype: item.subtype,
      elements: item.elements,
      material_scope: item.material_scope,
      context: item.context
    })
    const question = {
      question_no: questionNo,
      title: title || (stem ? stem.slice(0, 40) : ''),
      question_type: taxonomy.question_type || questionType,
      subtype: taxonomy.subtype,
      elements: taxonomy.elements,
      material_scope: taxonomy.material_scope,
      context: taxonomy.context,
      total_score: totalScore,
      word_limit: wordLimit,
      stem: stem,
      requirements: requirements,
      reference_answer: cleanInline(item.reference_answer || ''),
      analysis: cleanInline(item.analysis || ''),
      intent_note: cleanInline(item.intent_note || '')
    }

    if (!question.stem) {
      warnings.push({
        line_no: 0,
        question_no: question.question_no,
        code: PAPER_DOC_CODES.QUESTION_STEM_MISSING,
        message: `${question.question_no} 没有识别到题干——可在预览「题干」列直接补填，或点「编辑解析结果」填写；确认导入前必须有题干。`
      })
    }
    // 解析/整理阶段不因缺分值拦下整份试卷：照常进预览并提醒，由管理员在「满分」列或编辑表单补填；
    // 确认导入前仍校验每题分值 > 0（不猜测、不自动均分）。
    if (question.total_score === null || !(question.total_score > 0)) {
      warnings.push({
        line_no: 0,
        question_no: question.question_no,
        code: PAPER_DOC_CODES.QUESTION_SCORE_MISSING,
        message: `${question.question_no} 没有识别到分值（不会猜测）——请在预览「满分」列或编辑解析结果里补填后再确认导入。`
      })
    }
    if (scoreInferred) {
      warnings.push({
        line_no: 0,
        question_no: question.question_no,
        message: `${question.question_no} 缺少结构化分值，已从题干/要求中的「${question.total_score} 分」补齐，请核对。`
      })
    }
    if (typeInferred) {
      warnings.push({
        line_no: 0,
        question_no: question.question_no,
        message: `${question.question_no} 没有明确题型，已按题干用词推断为「${question.question_type}」，请核对。`
      })
    }
    if (!normalizeQuestionType(item.question_type || '') && !typeInferred) {
      warnings.push({
        line_no: 0,
        question_no: question.question_no,
        message: `${question.question_no} 没有识别出题型，暂按「归纳概括」处理，请核对。`
      })
    }
    if (wordLimitInferred) {
      warnings.push({
        line_no: 0,
        question_no: question.question_no,
        message: `${question.question_no} 未给出字数上限，已从题干/要求中的「${wordLimit} 字」补齐，请核对。`
      })
    }
    questions.push(question)
  }

  if (!questions.length) {
    warnings.push({
      line_no: 0,
      code: PAPER_DOC_CODES.NO_QUESTIONS,
      message: '没有整理出任何题目——可点「编辑解析结果」→「＋ 添加题目」手工补录（可能是多套试卷合集/解析册，请只保留一套）'
    })
  }
  if (questions.length && !paper.material_text) {
    warnings.push({ line_no: 0, message: '未整理到给定资料原文——导入后请到试卷详情补录「给定资料」' })
  }

  return {
    ok: errors.length === 0,
    errors: errors,
    warnings: warnings,
    paper: paper,
    questions: questions
  }
}

/**
 * 确认导入前的底线校验（解析/编辑阶段不拦：缺什么先在预览里补填，真正写库前才要求齐全）。
 * 不猜分值、不编题干；只列出还缺什么。
 */
export function validateForImport(parsed) {
  const errors = []
  const data = parsed && typeof parsed === 'object' ? parsed : {}
  const paper = data.paper && typeof data.paper === 'object' ? data.paper : {}
  const questions = Array.isArray(data.questions) ? data.questions : []
  if (!String(paper.title || '').trim()) {
    errors.push({
      code: PAPER_DOC_CODES.PAPER_TITLE_MISSING,
      message: '还没有试卷标题：请在预览顶部「试卷标题」填写（或点「编辑解析结果」）'
    })
  }
  if (!questions.length) {
    errors.push({
      code: PAPER_DOC_CODES.NO_QUESTIONS,
      message: '还没有任何题目：请点「编辑解析结果」→「＋ 添加题目」补录后再导入'
    })
  }
  questions.forEach((item) => {
    const q = item && typeof item === 'object' ? item : {}
    const no = String(q.question_no || '').trim() || '（未编号）'
    if (!String(q.stem || '').trim()) {
      errors.push({
        code: PAPER_DOC_CODES.QUESTION_STEM_MISSING,
        question_no: no,
        message: `${no} 还没有题干：请在预览「题干」列直接填写，或点「编辑解析结果」补填`
      })
    }
    if (!(Number(q.total_score) > 0)) {
      errors.push({
        code: PAPER_DOC_CODES.QUESTION_SCORE_MISSING,
        question_no: no,
        message: `${no} 还没有分值：请在预览「满分」列直接填写，或点「编辑解析结果」补填（不猜、不自动均分）`
      })
    }
  })
  return { ok: errors.length === 0, errors }
}

function newQuestionDraft() {
  return {
    question_no: '',
    title: '',
    headingScore: null,
    typeExplicit: false,
    fields: {},
    requirementLines: [],
    stemLines: null
  }
}

/* ------------------------------------------------------------------ */
/* DOCX：最小 ZIP 读取 + 文本提取（零依赖）                              */
/* ------------------------------------------------------------------ */

function decodeUtf8(bytes) {
  return new TextDecoder('utf-8').decode(bytes)
}

function readZipEntries(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer)
  const view = new DataView(arrayBuffer)

  // 找 End of Central Directory（从末尾往前，最多 64KB 注释）
  let eocd = -1
  const minPos = Math.max(0, bytes.length - 65557)
  for (let i = bytes.length - 4; i >= minPos; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return null

  const entryCount = view.getUint16(eocd + 10, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  if (cdOffset >= bytes.length) return null

  const entries = {}
  let cursor = cdOffset
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > bytes.length) break
    if (view.getUint32(cursor, true) !== 0x02014b50) break
    const method = view.getUint16(cursor + 10, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const name = decodeUtf8(bytes.subarray(cursor + 46, cursor + 46 + nameLen))
    entries[name] = { name, method, compressedSize, uncompressedSize, localOffset }
    cursor += 46 + nameLen + extraLen + commentLen
  }
  return { entries, bytes, view }
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream !== 'function') {
    const err = new Error('当前环境不支持 DecompressionStream，无法解析 .docx；请改用 .md / .txt 导入')
    err.code = PAPER_DOC_CODES.DOCX_DEFLATE_UNSUPPORTED
    throw err
  }
  const ds = new DecompressionStream('deflate-raw')
  const writer = ds.writable.getWriter()
  writer.write(bytes)
  writer.close()
  const reader = ds.readable.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.length
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

async function readZipEntryData(zip, entry) {
  const { bytes, view } = zip
  const offset = entry.localOffset
  if (offset + 30 > bytes.length) return null
  if (view.getUint32(offset, true) !== 0x04034b50) return null
  const nameLen = view.getUint16(offset + 26, true)
  const extraLen = view.getUint16(offset + 28, true)
  const start = offset + 30 + nameLen + extraLen
  const data = bytes.subarray(start, start + entry.compressedSize)
  if (entry.method === 0) return data
  if (entry.method === 8) return inflateRaw(data)
  return null
}

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function headingPrefixFromStyle(xml) {
  const m = String(xml || '').match(/<w:pStyle[^>]*w:val="([^"]+)"/)
  if (!m) return ''
  const style = m[1]
  if (/^Heading\s*([1-6])$/i.test(style)) {
    const level = Number(style.replace(/[^0-9]/g, '')) || 1
    return '#'.repeat(Math.min(Math.max(level, 1), 3)) + ' '
  }
  if (/^标题\s*([1-6])?$/.test(style)) {
    const level = Number(style.replace(/[^0-9]/g, '')) || 1
    return '#'.repeat(Math.min(Math.max(level, 1), 3)) + ' '
  }
  return ''
}

/**
 * 把 word/document.xml 转成近似 Markdown 文本：
 * - 每个段落一行；Heading1/2/3 样式变成 # / ## / ### 前缀；
 * - 段内 <w:br/> 作换行，<w:tab/> 作制表符；
 * - 表格的每个单元格末尾输出 " | "，最后一行有分隔作用。
 */
export function docxXmlToText(xml) {
  const paragraphs = []
  const paraRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g
  let match = paraRe.exec(xml)
  while (match) {
    const inner = match[1]
    const prefix = headingPrefixFromStyle(inner)
    let text = ''
    const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:br\s*\/?>|<w:tab\s*\/?>|<w:tc(?:\s[^>]*)?>|<\/w:tc>/g
    let token = tokenRe.exec(inner)
    while (token) {
      if (token[1] !== undefined) text += decodeXmlEntities(token[1])
      else if (/^<w:br/.test(token[0])) text += '\n'
      else if (/^<w:tab/.test(token[0])) text += '\t'
      else if (/^<\/w:tc/.test(token[0])) text += ' | '
      token = tokenRe.exec(inner)
    }
    const cleaned = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line, idx, arr) => line !== '' || idx === arr.length - 1)
      .join('\n')
      .replace(/\s+\|\s*$/, '')
      .trim()
    if (cleaned) paragraphs.push(prefix + cleaned)
    match = paraRe.exec(xml)
  }
  if (!paragraphs.length) {
    // 极少数文档没有 w:p（纯文本节点）：退化为去标签文本
    const fallback = decodeXmlEntities(xml.replace(/<[^>]+>/g, '\n'))
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    return fallback.join('\n')
  }
  return paragraphs.join('\n')
}

/** 从 .docx（arrayBuffer）提取纯文本 */
export async function extractTextFromDocx(arrayBuffer) {
  if (!arrayBuffer || !arrayBuffer.byteLength) {
    const err = new Error('docx 文件为空')
    err.code = PAPER_DOC_CODES.DOCX_INVALID
    throw err
  }
  const zip = readZipEntries(arrayBuffer)
  if (!zip || !zip.entries['word/document.xml']) {
    const err = new Error('不是有效的 .docx（缺少 word/document.xml）')
    err.code = PAPER_DOC_CODES.DOCX_NO_DOCUMENT
    throw err
  }
  const data = await readZipEntryData(zip, zip.entries['word/document.xml'])
  if (!data) {
    const err = new Error('无法解压 word/document.xml')
    err.code = PAPER_DOC_CODES.DOCX_INVALID
    throw err
  }
  return docxXmlToText(decodeUtf8(data))
}

/* ------------------------------------------------------------------ */
/* PDF：带文字层的电子版（pdfjs-dist 抽文本并按坐标重排成行）            */
/* ------------------------------------------------------------------ */

let pdfjsPromise = null

/**
 * 惰性加载 pdfjs-dist（动态 import：只有处理 .pdf 的页面才会加载它）。
 * 浏览器端需先调用 configurePdfWorker(workerUrl) 指定同源 worker；
 * Node 测试环境不需要 worker（pdfjs 自动走 fake worker）。
 */
export async function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.js')
      .then((mod) => mod.default || mod)
      .catch((error) => {
        pdfjsPromise = null
        throw handleDynamicImportFailure(error)
      })
  }
  return pdfjsPromise
}

/** 指定 pdfjs worker 的同源 URL（浏览器构建时由 ?url 资源导入提供） */
export async function configurePdfWorker(workerUrl) {
  if (!workerUrl) return
  const pdfjs = await loadPdfJs()
  if (pdfjs.GlobalWorkerOptions && !pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
  }
}

function isCjkChar(char) {
  if (!char) return false
  const code = char.codePointAt(0)
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef)
  )
}

/**
 * 把一页的 pdfjs textContent.items 按坐标重排成行文本。
 *
 * 为什么不能直接 join('')：PDF 的文本 item 是按绘制顺序给出的，双栏/表格/页眉
 * 会交错；按 y（基线）降序分组、行内按 x 升序拼接，才能还原出可读的线性文本。
 */
export function pdfItemsToText(items) {
  const list = (Array.isArray(items) ? items : [])
    .filter((item) => item && typeof item.str === 'string' && item.str.trim() !== '' && Array.isArray(item.transform))
    .map((item) => {
      const x = Number(item.transform[4]) || 0
      const y = Number(item.transform[5]) || 0
      const scaleY = Number(item.transform[3])
      const height = Math.abs(Number(item.height) || (Number.isFinite(scaleY) ? scaleY : 0) || 10)
      const width = Number(item.width)
      return {
        str: item.str,
        x,
        y,
        height: height > 0 ? height : 10,
        width: Number.isFinite(width) && width > 0 ? width : item.str.length * (height || 10) * 0.8
      }
    })
  if (!list.length) return ''

  list.sort((a, b) => (Math.abs(b.y - a.y) > 0.5 ? b.y - a.y : a.x - b.x))

  const rows = []
  for (const item of list) {
    const row = rows.length ? rows[rows.length - 1] : null
    const tolerance = Math.max(2, (row ? row.height : item.height) * 0.45)
    if (row && Math.abs(row.y - item.y) <= tolerance) {
      row.items.push(item)
      row.height = Math.max(row.height, item.height)
    } else {
      rows.push({ y: item.y, height: item.height, items: [item] })
    }
  }

  const lines = []
  let prevRow = null
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x)
    let line = ''
    let prev = null
    for (const item of row.items) {
      if (prev) {
        const gap = item.x - (prev.x + prev.width)
        const boundaryLeft = line.slice(-1)
        const boundaryRight = item.str.charAt(0)
        const needSpace = gap > Math.max(1.2, prev.height * 0.28)
        if (
          needSpace &&
          !isCjkChar(boundaryLeft) &&
          !isCjkChar(boundaryRight) &&
          !/\s$/.test(line) &&
          !/^\s/.test(item.str)
        ) {
          line += ' '
        }
      }
      line += item.str
      prev = item
    }
    line = line.replace(/\s+/g, ' ').trim()
    if (!line) continue
    if (prevRow) {
      const rowGap = prevRow.y - row.y
      const typical = Math.max(prevRow.height, row.height)
      // 行距明显大于正常行距 ≈ 段落分隔，补空行（方便纯文本解析按空行断段）
      if (rowGap > typical * 1.75) lines.push('')
    }
    lines.push(line)
    prevRow = row
  }
  return lines.join('\n').trim()
}

/**
 * 从带文字层的 PDF（arrayBuffer）抽取全文文本。
 * 扫描版 / 图片版（没有文字层）会抛 PDF_NO_TEXT —— 不臆造内容。
 */
export async function extractTextFromPdf(arrayBuffer) {
  if (!arrayBuffer || !arrayBuffer.byteLength) {
    const err = new Error('PDF 文件为空')
    err.code = PAPER_DOC_CODES.PDF_READ_FAILED
    throw err
  }

  let pdfjs
  try {
    pdfjs = await loadPdfJs()
  } catch (error) {
    const err = new Error('PDF 解析模块加载失败：' + ((error && error.message) || error))
    err.code = PAPER_DOC_CODES.PDF_READ_FAILED
    throw err
  }

  const data =
    arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer)
  let doc
  try {
    const loadingTask = pdfjs.getDocument({
      data,
      useWorkerFetch: false,
      isEvalSupported: false,
      disableFontFace: true,
      verbosity: 0
    })
    doc = await loadingTask.promise
  } catch (error) {
    const err = new Error('PDF 读取失败（文件可能损坏或加密）：' + ((error && error.message) || error))
    err.code = PAPER_DOC_CODES.PDF_READ_FAILED
    throw err
  }

  try {
    const pages = []
    let totalChars = 0
    const totalPages = doc.numPages
    for (let pageNo = 1; pageNo <= totalPages; pageNo += 1) {
      const page = await doc.getPage(pageNo)
      const content = await page.getTextContent()
      const text = pdfItemsToText(content.items)
      totalChars += text.replace(/\s+/g, '').length
      pages.push(text)
    }
    if (totalChars < 20) {
      const err = new Error(
        '这个 PDF 没有可提取的文字层（可能是扫描版/图片版）。请把原文件另存为 .docx，或用文字版 PDF / .md / .txt 再试。'
      )
      err.code = PAPER_DOC_CODES.PDF_NO_TEXT
      throw err
    }
    return pages.join('\n\n')
  } finally {
    try {
      await doc.destroy()
    } catch (error) {
      /* 销毁失败不影响已抽取的文本 */
    }
  }
}

/* ------------------------------------------------------------------ */
/* .doc（Word 97-2003 二进制）：OLE 复合文档 + 分片表（零依赖）            */
/* ------------------------------------------------------------------ */

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]

function docError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function startsWithBytes(bytes, pattern) {
  if (!bytes || bytes.length < pattern.length) return false
  for (let i = 0; i < pattern.length; i += 1) {
    if (bytes[i] !== pattern[i]) return false
  }
  return true
}

function bytesToLatin1(bytes) {
  let out = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + chunk)))
  }
  return out
}

function decodeBytesWith(bytes, encoding) {
  try {
    return new TextDecoder(encoding).decode(bytes)
  } catch (error) {
    return bytesToLatin1(bytes)
  }
}

function isZipBytes(bytes) {
  return bytes && bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
}

function looksLikeRtf(bytes) {
  return bytes && bytes.length >= 5 && bytesToLatin1(bytes.subarray(0, 5)) === '{\\rtf'
}

function looksLikeHtml(bytes) {
  const head = bytesToLatin1(bytes.subarray(0, 512)).trim().toLowerCase()
  return head.startsWith('<!doctype html') || head.startsWith('<html')
}

/** 读 OLE 复合文档（CFB）中的各流，返回 { streams: {name: Uint8Array}, names: string[] } */
function readOleCompoundFile(bytes) {
  if (!startsWithBytes(bytes, OLE_MAGIC) || bytes.length < 512) {
    throw docError(PAPER_DOC_CODES.DOC_INVALID, '不是有效的 .doc 文件（缺少 OLE 复合文档签名）')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const sectorShift = view.getUint16(30, true)
  const miniShift = view.getUint16(32, true)
  if (sectorShift !== 9 && sectorShift !== 12) {
    throw docError(PAPER_DOC_CODES.DOC_INVALID, '不支持的 .doc 扇区大小：' + sectorShift)
  }
  if (miniShift !== 6) {
    throw docError(PAPER_DOC_CODES.DOC_INVALID, '不支持的 .doc 迷你扇区大小：' + miniShift)
  }
  const sectorSize = 1 << sectorShift
  const miniSize = 1 << miniShift
  const firstDirSector = view.getUint32(48, true)
  const miniCutoff = view.getUint32(56, true)
  const firstMiniFatSector = view.getUint32(60, true)
  const firstDifatSector = view.getUint32(68, true)
  const numDifatSectors = view.getUint32(72, true)

  const sectorOffset = (id) => (id + 1) * sectorSize
  function sectorView(id) {
    const start = sectorOffset(id)
    if (id >= 0xfffffffa || start < 0 || start + sectorSize > bytes.length + sectorSize) {
      return null
    }
    const end = Math.min(bytes.length, start + sectorSize)
    if (end - start < 0 && start >= bytes.length) return null
    return new DataView(bytes.buffer, bytes.byteOffset + start, end - start)
  }

  // DIFAT → FAT 扇区列表
  const fatSectorIds = []
  for (let i = 0; i < 109; i += 1) {
    const v = view.getUint32(76 + i * 4, true)
    if (v < 0xfffffffa) fatSectorIds.push(v)
  }
  let difatSector = firstDifatSector
  for (let i = 0; i < numDifatSectors && difatSector < 0xfffffffa; i += 1) {
    const dv = sectorView(difatSector)
    if (!dv) break
    const perSector = sectorSize / 4 - 1
    for (let j = 0; j < perSector; j += 1) {
      const v = dv.getUint32(j * 4, true)
      if (v < 0xfffffffa) fatSectorIds.push(v)
    }
    difatSector = dv.getUint32(perSector * 4, true)
  }

  // FAT 表
  const fat = []
  for (const sid of fatSectorIds) {
    const dv = sectorView(sid)
    if (!dv) continue
    for (let i = 0; i < sectorSize / 4; i += 1) fat.push(dv.getUint32(i * 4, true))
  }

  function chainFrom(start, table, limit) {
    const out = []
    const seen = {}
    let cur = start
    while (cur < 0xfffffffa && cur < table.length && out.length < (limit || 200000)) {
      if (seen[cur]) break
      seen[cur] = true
      out.push(cur)
      cur = table[cur]
    }
    return out
  }

  function readNormalChain(start, size) {
    const ids = chainFrom(start, fat)
    const out = new Uint8Array(Math.max(0, Math.min(size, ids.length * sectorSize)))
    let at = 0
    for (const id of ids) {
      if (at >= out.length) break
      const off = sectorOffset(id)
      const take = Math.min(sectorSize, out.length - at)
      out.set(bytes.subarray(off, off + take), at)
      at += take
    }
    return out
  }

  // 目录
  const dirIds = chainFrom(firstDirSector, fat)
  const dirBytes = new Uint8Array(dirIds.length * sectorSize)
  dirIds.forEach((id, idx) => {
    const off = sectorOffset(id)
    dirBytes.set(bytes.subarray(off, off + sectorSize), idx * sectorSize)
  })
  const dirView = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength)
  const entries = []
  for (let off = 0; off + 128 <= dirBytes.length; off += 128) {
    const type = dirView.getUint8(off + 66)
    if (type === 0) continue
    const nameLen = dirView.getUint16(off + 64, true)
    let name = ''
    for (let c = 0; c + 1 < Math.min(64, nameLen); c += 2) {
      name += String.fromCharCode(dirView.getUint16(off + c, true))
    }
    entries.push({
      name: name.replace(/\u0000+$/, ''),
      type: type,
      start: dirView.getUint32(off + 116, true),
      size: dirView.getUint32(off + 120, true)
    })
  }
  const root = entries.find((e) => e.type === 5)

  // mini FAT 与 mini stream
  let miniFat = []
  if (firstMiniFatSector < 0xfffffffa) {
    const miniIds = chainFrom(firstMiniFatSector, fat)
    for (const sid of miniIds) {
      const dv = sectorView(sid)
      if (!dv) continue
      for (let i = 0; i < sectorSize / 4; i += 1) {
        miniFat.push(dv.getUint32(i * 4, true))
      }
    }
  }
  let miniStream = null
  function getMiniStream() {
    if (miniStream) return miniStream
    miniStream = root && root.size > 0 && root.start < 0xfffffffa
      ? readNormalChain(root.start, root.size)
      : new Uint8Array(0)
    return miniStream
  }

  function readStream(entry) {
    if (!entry || entry.size === 0) return new Uint8Array(0)
    if (entry.size < miniCutoff && entry.type !== 5 && firstMiniFatSector < 0xfffffffa) {
      const ms = getMiniStream()
      const ids = chainFrom(entry.start, miniFat)
      const out = new Uint8Array(Math.min(entry.size, ids.length * miniSize))
      let at = 0
      for (const id of ids) {
        if (at >= out.length) break
        const off = id * miniSize
        const take = Math.min(miniSize, out.length - at)
        if (off + take <= ms.length) out.set(ms.subarray(off, off + take), at)
        at += take
      }
      return out
    }
    return readNormalChain(entry.start, entry.size)
  }

  const streams = {}
  for (const entry of entries) {
    if (entry.type === 2 && entry.size > 0 && entry.size <= 64 * 1024 * 1024) {
      streams[entry.name] = readStream(entry)
    }
  }
  return { streams: streams, names: entries.map((e) => e.name) }
}

function cleanWordControlText(raw) {
  return String(raw || '')
    // 域指令（\x13 … \x14）与域标记：去掉指令，保留域结果
    .replace(/\u0013[\s\S]*?\u0014/g, '')
    .replace(/[\u0015\u0013\u0014]/g, '')
    // 段落/表格/分页标记 → 换行；表格单元格 \x07 保留为分隔
    .replace(/\r/g, '\n')
    .replace(/[\u000b\u000c]/g, '\n')
    .replace(/\u0007/g, '\t')
    .replace(/[\u0000-\u0008\u000e-\u001f]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Word 二进制（WordDocument 流 + 0Table/1Table 流）→ 纯文本 */
function extractWordBinaryText(wordBytes, tableBytes, tableName) {
  if (!wordBytes || wordBytes.length < 0x200) {
    throw docError(PAPER_DOC_CODES.DOC_INVALID, '.doc 缺少有效的 WordDocument 数据')
  }
  const view = new DataView(wordBytes.buffer, wordBytes.byteOffset, wordBytes.byteLength)
  const flags = view.getUint16(0x0a, true)
  const fExtChar = (flags & 0x1000) !== 0

  // 首选 Word 97 分片表（Clx）：fcClx @ 0x01A2 / lcbClx @ 0x01A6
  const fcClx = view.getUint32(0x01a2, true)
  const lcbClx = view.getUint32(0x01a6, true)
  const table = tableBytes && tableBytes.length ? tableBytes : null

  if (table && lcbClx > 4 && fcClx + lcbClx <= table.length) {
    const clx = table.subarray(fcClx, fcClx + lcbClx)
    const clxView = new DataView(clx.buffer, clx.byteOffset, clx.byteLength)
    let cursor = 0
    let plc = null
    while (cursor < clx.length) {
      const flag = clx[cursor]
      if (flag === 1) {
        const cbGrpprl = clxView.getUint16(cursor + 1, true)
        cursor += 3 + cbGrpprl
      } else if (flag === 2) {
        const lcb = clxView.getUint32(cursor + 1, true)
        if (cursor + 5 + lcb > clx.length) break
        plc = clx.subarray(cursor + 5, cursor + 5 + lcb)
        break
      } else {
        break
      }
    }
    if (plc && plc.length >= 16) {
      const plcView = new DataView(plc.buffer, plc.byteOffset, plc.byteLength)
      const pieceCount = Math.floor((plc.length - 4) / 12)
      if (pieceCount > 0) {
        const cps = []
        for (let i = 0; i <= pieceCount; i += 1) cps.push(plcView.getUint32(i * 4, true))
        const parts = []
        for (let i = 0; i < pieceCount; i += 1) {
          const len = cps[i + 1] - cps[i]
          if (!(len > 0)) continue
          const pcdOff = (pieceCount + 1) * 4 + i * 8
          if (pcdOff + 8 > plc.length) break
          const fcVal = plcView.getUint32(pcdOff + 2, true)
          const compressed = (fcVal & 0x40000000) !== 0
          const fc = fcVal & 0x3fffffff
          if (compressed) {
            const start = Math.floor(fc / 2)
            const end = Math.min(wordBytes.length, start + len)
            if (start >= wordBytes.length) continue
            parts.push(decodeBytesWith(wordBytes.subarray(start, end), 'windows-1252'))
          } else {
            const start = fc
            const end = Math.min(wordBytes.length, start + len * 2)
            if (start >= wordBytes.length) continue
            const evenEnd = start + Math.floor((end - start) / 2) * 2
            parts.push(decodeBytesWith(wordBytes.subarray(start, evenEnd), 'utf-16le'))
          }
        }
        if (parts.length) {
          const text = cleanWordControlText(parts.join(''))
          if (text) return text
        }
      }
    }
  }

  // 旧版 Word 6/95 或无分片表：按 fcMin/fcMac 连续文本
  const fcMin = view.getUint32(0x18, true)
  const fcMac = view.getUint32(0x1c, true)
  if (fcMin < fcMac && fcMac <= wordBytes.length) {
    const slice = wordBytes.subarray(fcMin, fcMac)
    const text = cleanWordControlText(
      fExtChar
        ? decodeBytesWith(slice.subarray(0, Math.floor(slice.length / 2) * 2), 'utf-16le')
        : decodeBytesWith(slice, 'windows-1252')
    )
    if (text) return text
  }
  throw docError(PAPER_DOC_CODES.DOC_NO_TEXT, '这个 .doc 没有可提取的正文文字（可能是空文档或纯图片）；可另存为 .docx 后再上传')
}

/** .doc 有时其实是 RTF / HTML / docx 改了扩展名：按内容嗅探并提取 */
function rtfToText(bytes) {
  const src = bytesToLatin1(bytes)
  const skipDestinations = [
    'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'footnote',
    'annotation', 'generator', 'listtable', 'listoverridetable', 'revtbl', 'rsidtbl', 'filetbl',
    'latentstyles', 'datastore', 'themedata', 'colorschememapping', 'xmlnstbl', 'mmathPr', 'mmathPr'
  ]
  const out = []
  const byteBuf = []
  let codepage = 'windows-1252'
  const cpMatch = src.match(/\\ansicpg(\d+)/)
  if (cpMatch) {
    const cp = cpMatch[1]
    if (cp === '936') codepage = 'gbk'
    else if (cp === '950') codepage = 'big5'
    else if (cp === '65001') codepage = 'utf-8'
    else if (cp === '1251') codepage = 'windows-1251'
    else if (cp === '1252' || cp === '1250' || cp === '1253' || cp === '1254') codepage = 'windows-' + cp
  }
  function flushBytes() {
    if (!byteBuf.length) return
    out.push(decodeBytesWith(new Uint8Array(byteBuf.splice(0, byteBuf.length)), codepage))
  }
  let skip = false
  const stack = []
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (ch === '{') {
      stack.push(skip)
      if (src.slice(i + 1, i + 3) === '\\*') skip = true
      i += 1
      if (skip) {
        // 跳过整个 \* 目标组直到配对 '}'
        let depth = 1
        let j = i
        while (j < src.length && depth > 0) {
          if (src[j] === '\\') j += 2
          else {
            if (src[j] === '{') depth += 1
            else if (src[j] === '}') depth -= 1
            j += 1
          }
        }
        i = j
        skip = stack.pop()
      }
      continue
    }
    if (ch === '}') {
      skip = stack.length ? stack.pop() : false
      i += 1
      continue
    }
    if (ch === '\\') {
      const m = src.slice(i + 1).match(/^([a-zA-Z]+)(-?\d+)? ?/)
      if (m) {
        const word = m[1]
        const num = m[2] !== undefined ? Number(m[2]) : null
        i += 1 + m[0].length
        if (skipDestinations.includes(word)) {
          skip = true
          continue
        }
        if (skip) continue
        if (word === 'par' || word === 'line' || word === 'sect' || word === 'page') {
          flushBytes()
          out.push('\n')
        } else if (word === 'tab') {
          flushBytes()
          out.push('\t')
        } else if (word === 'u' && num !== null) {
          flushBytes()
          const cp = num < 0 ? num + 65536 : num
          out.push(String.fromCharCode(cp))
          // 跳过紧随的替代字符（? 或 \'hh）
          if (src[i] === '?') i += 1
          else if (src.slice(i, i + 2) === "\\'") i += 4
        } else if (word === 'cell' || word === 'row') {
          flushBytes()
          out.push('\t')
        } else if (word === 'emdash') {
          flushBytes()
          out.push('—')
        } else if (word === 'endash') {
          flushBytes()
          out.push('–')
        }
        continue
      }
      const next = src[i + 1]
      if (next === "'") {
        const hex = src.slice(i + 2, i + 4)
        if (/^[0-9a-fA-F]{2}$/.test(hex)) byteBuf.push(parseInt(hex, 16))
        i += 4
        continue
      }
      if (next === '\\' || next === '{' || next === '}') {
        flushBytes()
        out.push(next)
      } else if (next === '~') {
        flushBytes()
        out.push(' ')
      }
      i += 2
      continue
    }
    if (ch === '\r' || ch === '\n') {
      i += 1
      continue
    }
    if (!skip) {
      flushBytes()
      out.push(ch)
    }
    i += 1
  }
  flushBytes()
  return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 从 .doc（Word 97-2003 二进制；也兼容被改名成 .doc 的 docx / RTF / HTML）提取纯文本 */
export async function extractTextFromDoc(arrayBuffer) {
  if (!arrayBuffer || !arrayBuffer.byteLength) {
    throw docError(PAPER_DOC_CODES.DOC_INVALID, '.doc 文件为空')
  }
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer)

  if (isZipBytes(bytes)) {
    // 实际是 docx 改了扩展名
    const asDocx = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    return extractTextFromDocx(asDocx)
  }
  if (looksLikeRtf(bytes)) {
    const text = rtfToText(bytes)
    if (text) return text
    throw docError(PAPER_DOC_CODES.DOC_NO_TEXT, 'RTF 文档里没有提取到文字')
  }
  if (looksLikeHtml(bytes)) {
    const text = htmlToText(decodeBytesWith(bytes, 'utf-8'))
    if (text) return text
    throw docError(PAPER_DOC_CODES.DOC_NO_TEXT, 'HTML 文档里没有提取到文字')
  }
  if (!startsWithBytes(bytes, OLE_MAGIC)) {
    throw docError(
      PAPER_DOC_CODES.DOC_INVALID,
      '不是可识别的 .doc 文档（可能已损坏、加密，或并非 Word 97-2003 格式）；请用 Word/WPS 另存为 .docx 后再上传'
    )
  }

  const cfb = readOleCompoundFile(bytes)
  const word = cfb.streams.WordDocument
  if (!word) {
    throw docError(PAPER_DOC_CODES.DOC_INVALID, '不是 Word 文档（.doc 复合文档中没有 WordDocument 流）；请另存为 .docx 后再上传')
  }
  // 判断表流：FIB flags bit 9（fWhichTblStm）→ 1Table，否则 0Table
  const wordView = new DataView(word.buffer, word.byteOffset, word.byteLength)
  const flags = word.length >= 12 ? wordView.getUint16(0x0a, true) : 0
  const tableName = (flags & 0x0200) !== 0 ? '1Table' : '0Table'
  const table = cfb.streams[tableName] || cfb.streams['1Table'] || cfb.streams['0Table'] || null
  return extractWordBinaryText(word, table, tableName)
}

/* ------------------------------------------------------------------ */
/* 文件入口：按扩展名分派                                                 */
/* ------------------------------------------------------------------ */

export function fileExtension(filename) {
  const name = String(filename || '').trim().toLowerCase()
  const idx = name.lastIndexOf('.')
  return idx >= 0 ? name.slice(idx) : ''
}

/**
 * 读取上传的试卷文档文件（浏览器 File / Blob）。
 * @returns {Promise<{ ok:boolean, errors:object[], warnings:object[], paper:object|null, questions:object[], format:string }>}
 */
/**
 * 读取上传文档的**原始纯文本**（供「清洗为标准包」使用，不走试卷结构解析）。
 * 扫描版 PDF 无文字层时抛 PDF_NO_TEXT，由调用方走本机 OCR。
 * @returns {Promise<{ text:string, format:string }>}
 */
export async function extractPaperDocumentText(file) {
  if (!file) throw new Error('没有选择文件')
  const ext = fileExtension(file.name)
  if (!PAPER_DOC_EXTENSIONS.includes(ext)) {
    const err = new Error(`不支持的文档格式：${ext || '（无扩展名）'}。支持 .md / .markdown / .txt / .docx / .doc / .pdf`)
    err.code = PAPER_DOC_CODES.UNSUPPORTED_FILE
    throw err
  }
  let text = ''
  if (ext === '.docx') {
    const buffer = await file.arrayBuffer()
    text = await extractTextFromDocx(buffer)
  } else if (ext === '.doc') {
    const buffer = await file.arrayBuffer()
    text = await extractTextFromDoc(buffer)
  } else if (ext === '.pdf') {
    const buffer = await file.arrayBuffer()
    text = await extractTextFromPdf(buffer)
  } else {
    text = await file.text()
  }
  return { text: String(text || ''), format: ext }
}

export async function readPaperDocumentFile(file) {
  if (!file) {
    return {
      ok: false,
      errors: [{ code: PAPER_DOC_CODES.UNSUPPORTED_FILE, message: '没有选择文件' }],
      warnings: [],
      paper: null,
      questions: [],
      format: ''
    }
  }
  const ext = fileExtension(file.name)
  if (!PAPER_DOC_EXTENSIONS.includes(ext)) {
    return {
      ok: false,
      errors: [
        {
          code: PAPER_DOC_CODES.UNSUPPORTED_FILE,
          message: `不支持的文档格式：${ext || '（无扩展名）'}。支持 .md / .markdown / .txt / .docx / .doc / .pdf；扫描版 PDF 需先转为 .docx 或文字版`
        }
      ],
      warnings: [],
      paper: null,
      questions: [],
      format: ext
    }
  }

  try {
    let text = ''
    if (ext === '.docx') {
      const buffer = await file.arrayBuffer()
      text = await extractTextFromDocx(buffer)
    } else if (ext === '.doc') {
      const buffer = await file.arrayBuffer()
      text = await extractTextFromDoc(buffer)
    } else if (ext === '.pdf') {
      const buffer = await file.arrayBuffer()
      text = await extractTextFromPdf(buffer)
    } else {
      text = await file.text()
    }
    const parsed = parsePaperDocument(text)
    return Object.assign({ format: ext }, parsed)
  } catch (error) {
    return {
      ok: false,
      errors: [
        {
          code: (error && error.code) || PAPER_DOC_CODES.DOCX_INVALID,
          message: (error && error.message) || '文档读取失败'
        }
      ],
      warnings: [],
      paper: null,
      questions: [],
      format: ext
    }
  }
}
