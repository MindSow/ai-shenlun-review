'use strict'

/**
 * 扫描版 PDF OCR 文本 → 试卷结构（AI 版式整理）的纯逻辑：
 * - 只构造 prompt（不发送请求、不接触密钥，密钥由 index.js 的 callAiJson 在服务端使用）；
 * - 只做结构清洗（sanitizeStructuredPaper），不做任何评分、不改写语义。
 *
 * 安全与真实性边界：
 * 1. 模型只能「整理版式」：把 OCR 文本里已有的试卷标题、给定资料、题干、分值、字数要求搬到 JSON 字段；
 *    禁止编造或计算分值、禁止改写题干；
 * 2. 前端拿到结果后仍走严格校验（validateStructuredPaper）并进入「预览」，
 *    管理员确认后才会建试卷与题目；不会自动写入数据库；
 * 3. 这是可选的兜底路径：先走本地规则解析（免费、确定），规则解析失败时由管理员手动点按钮触发。
 */

// 解析/整理先不设严格上限（仅保留一个防误粘超大文本的极端护栏）
const MAX_SOURCE_CHARS = 2000000
const MAX_QUESTIONS = 500

function asString(value, fallback) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback === undefined ? '' : fallback
}

/**
 * 解析 AI 返回的数值（分值/字数）：兼容数字与带单位字符串，如 0.5、"0.5分"、"（1 分）"、"250 字"。
 * 只接受「数字 + 可选单位」的明确写法；文字描述（如「约三分」「若干」）返回 null，绝不做猜测估算。
 */
function parseNumericValue(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const text = value
    .trim()
    .replace(/[０-９]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0xfee0) })
    .replace(/[．。]/g, '.')
  if (!text) return null
  const match = text.match(/^[（(]?\s*(-?\d+(?:\.\d+)?)\s*(?:分|字)?\s*[）)]?$/)
  if (!match) return null
  const n = Number(match[1])
  return Number.isFinite(n) ? n : null
}

function clampInt(value) {
  const n = parseNumericValue(value)
  if (n === null || n <= 0) return null
  return Math.floor(n)
}

function clampScore(value) {
  const n = parseNumericValue(value)
  if (n === null || n <= 0 || n > 150) return null
  return Math.round(n * 1000) / 1000
}

/**
 * 从题干/要求原文里读取「字数上限」数字：
 * - 区间（1000—1200 字、1000～1200 字、1000-1200字、字数 1000 至 1200）取更大的上限 1200；
 * - 明确上限（不超过 250 字、250 字以内、字数上限：250）取该数；
 * - 只有下限（不少于 1000 字）不视作上限，返回 null。
 */
function wordLimitUpperFromText(rawText) {
  const text = asString(rawText, '').replace(/[０-９]/g, function (ch) {
    return String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  })
  if (!text) return null
  const pick = function (n) {
    const v = Number(n)
    return Number.isFinite(v) && v >= 10 && v <= 5000 ? Math.floor(v) : null
  }
  // 1) 带「字数/限」前缀的区间（结尾「字」可省略）
  let m = text.match(/(?:字数(?:上限|要求|限制)?|限)\s*[:：]?\s*(\d{2,4})\s*字?\s*[—\-–~～至到]+\s*(\d{2,4})\s*字?/)
  if (!m) {
    // 2) 裸区间（必须带结尾「字」，避免误把年份区间当字数）
    m = text.match(/(\d{2,4})\s*字?\s*[—\-–~～至到]+\s*(\d{2,4})\s*字/)
  }
  if (m) {
    const upper = Math.max(Number(m[1]), Number(m[2]))
    const v = pick(upper)
    if (v) return v
  }
  // 3) 明确上限：不超过 / 不多于 / 至多 / 字数上限 / 限
  m = text.match(/(?:不超过|不多于|至多|字数(?:上限|要求|限制)?|上限|限)\s*[:：]?\s*(\d{2,4})\s*字?/)
  if (m) {
    const v = pick(m[1])
    if (v) return v
  }
  // 4) 250 字以内 / 250 字左右
  m = text.match(/(\d{2,4})\s*字(?:以内|以下|左右)/)
  if (m) {
    const v = pick(m[1])
    if (v) return v
  }
  return null
}

/* ------------------------------------------------------------------ */
/* 试卷标题 / 元信息清洗：拒绝封面说明句、截断括号行，回退到套别或文件名   */
/* ------------------------------------------------------------------ */

const TITLE_NOISE_PATTERNS = [
  /共\s*\d+\s*[题道条]/,
  /参考时限/,
  /考试时间|考试时限|答题时间|作答时间/,
  /满分\s*\d+\s*分?/,
  /注意事项|考生须知|答题须知|考试说明|考试范围/,
  /准考证|答题卡|客观题|主观题/,
  /(?:^|\s)第\s*\d+\s*页/,
  /请根据|根据给定资料|请谈谈|请结合|作答要求/
]

/** 判断一段文本是否不像正式试卷标题（封面说明、截断行、说明句等） */
function isNoisePaperTitle(value) {
  const t = asString(value, '').trim()
  if (!t) return true
  if (t.length > 60) return true
  if (TITLE_NOISE_PATTERNS.some(function (re) { return re.test(t) })) return true
  // 括号/引号不平衡（典型为被截断的「申论（共 5 题，参考时限」）
  const pairs = [[/[（(]/g, /[）)]/g], [/【/g, /】/g], [/\[/g, /\]/g], [/《/g, /》/g], [/「/g, /」/g]]
  for (let i = 0; i < pairs.length; i += 1) {
    const left = (t.match(pairs[i][0]) || []).length
    const right = (t.match(pairs[i][1]) || []).length
    if (left !== right) return true
  }
  // 纯标点/空白
  if (!/[\u4e00-\u9fffA-Za-z0-9]/.test(t)) return true
  return false
}

/** 从文件名推导标题候选（去路径、去扩展名、去首尾连接符） */
function deriveTitleFromFile(name) {
  const base = asString(name, '').trim().split(/[\\/]/).pop() || ''
  const noExt = base.replace(/\.[A-Za-z0-9]{1,6}$/, '').trim()
  return noExt
    .replace(/^[\s\-_—·•.．:：]+|[\s\-_—·•.：]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 标题清洗：依次尝试 raw 与候选列表，首个合法标题胜出；全不合法返回 '' */
function sanitizePaperTitle(raw, fallbacks) {
  const list = [raw].concat(Array.isArray(fallbacks) ? fallbacks : [])
  for (let i = 0; i < list.length; i += 1) {
    const candidate = asString(list[i], '')
      .trim()
      .replace(/^[「“"'【\[]\s*|\s*[」”"'】\]]$/g, '')
      .replace(/^(?:试卷名称|试卷标题|标题|题本)\s*[:：]\s*/, '')
      .trim()
    if (!candidate || isNoisePaperTitle(candidate)) continue
    return candidate
  }
  return ''
}

/** 从标题里解析能确定的年份 / 省份 / 考试类型（仅当 meta 为空时补） */
const KNOWN_PROVINCES = ['北京', '上海', '天津', '重庆', '山东', '江苏', '浙江', '广东', '四川', '河南', '河北', '湖北', '湖南', '安徽', '福建', '江西', '山西', '陕西', '辽宁', '吉林', '黑龙江', '内蒙古', '广西', '云南', '贵州', '甘肃', '青海', '宁夏', '新疆', '海南', '西藏']
const EXAM_TYPE_HINTS = [
  ['国考', /国考|国家公务员|中央机关/],
  ['省考', /省考|省级公务员|公务员考试/],
  ['联考', /联考/],
  ['选调', /选调/],
  ['事业单位', /事业单位/]
]

function derivePaperMetaFromTitle(title) {
  const t = asString(title, '')
  const meta = { year: '', province: '', exam_type: '' }
  const yearMatch = t.match(/(19|20)\d{2}/)
  if (yearMatch) meta.year = yearMatch[0]
  for (let i = 0; i < KNOWN_PROVINCES.length; i += 1) {
    if (t.indexOf(KNOWN_PROVINCES[i]) >= 0) {
      meta.province = KNOWN_PROVINCES[i]
      break
    }
  }
  for (let i = 0; i < EXAM_TYPE_HINTS.length; i += 1) {
    if (EXAM_TYPE_HINTS[i][1].test(t)) {
      meta.exam_type = EXAM_TYPE_HINTS[i][0]
      break
    }
  }
  return meta
}

/* ------------------------------------------------------------------ */
/* 标准类目（shenlun.taxonomy/1，随云函数目录附带同一份 JSON）             */
/* 清洗/整理 output 必须落在类目枚举内：题型 5 类、子类 32 个、要素 10 个、  */
/* 材料范围 3 个、应用文四要素；采分点分组必须属于该题型模板分组。           */
/* ------------------------------------------------------------------ */

const TAXONOMY = require('./shenlunTaxonomy.json')
const TAXONOMY_TYPES = Array.isArray(TAXONOMY.question_types) ? TAXONOMY.question_types : []
const TAXONOMY_TYPE_CODES = TAXONOMY_TYPES.map(function (t) { return t.code })
const TAXONOMY_SUBTYPE_MAP = {}
TAXONOMY_TYPES.forEach(function (t) {
  (t.subtypes || []).forEach(function (s) {
    TAXONOMY_SUBTYPE_MAP[s.code] = { question_type: t.code, label: s.label }
  })
})
const TAXONOMY_ELEMENT_CODES = (TAXONOMY.answer_elements || []).map(function (e) { return e.code })
const TAXONOMY_SCOPE_CODES = (TAXONOMY.material_scopes || []).map(function (s) { return s.code })
const TAXONOMY_CONTEXT_KEYS = ['doc_type', 'identity', 'audience', 'purpose']

/** 某题型在类目表中允许的采分点分组（按维度声明顺序去重） */
function taxonomyGroupsForType(type) {
  const meta = TAXONOMY_TYPES.find(function (t) { return t.code === type })
  if (!meta) return []
  const seen = []
  ;(meta.dimensions || []).forEach(function (entry) {
    const group = asString(entry && entry.group, '').trim()
    if (group && seen.indexOf(group) < 0) seen.push(group)
  })
  return seen
}

/** 某题型的默认内容分组（第一条 content 维度对应的分组） */
function taxonomyDefaultGroup(type) {
  const meta = TAXONOMY_TYPES.find(function (t) { return t.code === type })
  const dim = meta && (meta.dimensions || []).find(function (d) { return d && d.dimension === 'content' })
  return (dim && asString(dim.group, '').trim()) || '内容要点'
}

/** 把模型给的分组收敛到该题型允许的分组；未知/越界分组回落到默认内容分组 */
function normalizeRuleGroup(group, type) {
  const raw = asString(group, '').trim()
  const allowed = taxonomyGroupsForType(type)
  if (!allowed.length) return raw || '内容要点'
  if (allowed.indexOf(raw) >= 0) return raw
  return taxonomyDefaultGroup(type)
}

/** 提示词里的标准类目清单（题型固定 5 类；子类/要素/范围/应用文四要素均为有限枚举） */
function taxonomyPromptGuide() {
  const subtypeLines = TAXONOMY_TYPES.map(function (t) {
    return (
      '- ' +
      t.code +
      '（' +
      t.label +
      '）：' +
      (t.subtypes || [])
        .map(function (s) { return s.code + '=' + s.label })
        .join('、')
    )
  })
  return [
    '【标准类目（必须对应，只能取枚举值）】',
    '一级题型 question_type 只能是：' + TAXONOMY_TYPE_CODES.join(' | ') + '（无法判断填 null，不要猜）。',
    '二级子类 subtype 必须与题型匹配，取自下列枚举（无法判断填 null）：',
    ...subtypeLines,
    '作答要素 elements（可选数组，≤6 个，只能取）：' +
      (TAXONOMY.answer_elements || []).map(function (e) { return e.code + '=' + e.label }).join('、') +
      '。',
    '材料范围 material_scope 只能是：' +
      (TAXONOMY.material_scopes || []).map(function (s) { return s.code + '=' + s.label }).join('、') +
      '（不限定/无法判断填 null）。',
    '应用文四要素 context 仅 execution 题型需要尽量填：{"doc_type":"文种","identity":"身份/发文主体","audience":"收文对象","purpose":"写作目的"}，其余题型留空对象。',
    '采分点分组 rubric.rules[].group 必须使用该题型允许的分组名（题型的评分维度分组）：归纳概括=内容要点/结构与条理；综合分析=释义/作用/原因/收束/作答条理；提出对策=对策要点/作答语言；贯彻执行=内容/格式；文章写作不走按点分组。不得自造分组名。'
  ].join('\n')
}

/** 收敛标准类目字段：question_type/subtype/elements/material_scope/context 全按枚举校验 */
function sanitizeTaxonomyProfile(raw, fallbackType) {
  const data = raw && typeof raw === 'object' ? raw : {}
  const typeRaw = asString(data.question_type, '').trim().toLowerCase()
  const subtypeRaw = asString(data.subtype || data.question_subtype || data.subtype_code, '').trim().toLowerCase()
  let questionType = TAXONOMY_TYPE_CODES.indexOf(typeRaw) >= 0 ? typeRaw : ''
  let subtype = ''
  if (subtypeRaw && TAXONOMY_SUBTYPE_MAP[subtypeRaw]) {
    const subType = TAXONOMY_SUBTYPE_MAP[subtypeRaw].question_type
    if (!questionType || questionType === subType) {
      subtype = subtypeRaw
      questionType = subType
    }
  }
  if (!questionType) {
    const fallback = asString(fallbackType, '').trim().toLowerCase()
    // fallback 也必须落在枚举集合内；都非法就留空，绝不回填未校验的原值
    questionType = TAXONOMY_TYPE_CODES.indexOf(fallback) >= 0 ? fallback : ''
  }
  const elementsRaw = Array.isArray(data.elements) ? data.elements : []
  const elements = elementsRaw
    .map(function (x) { return asString(x, '').trim().toLowerCase() })
    .filter(function (code, idx, list) { return TAXONOMY_ELEMENT_CODES.indexOf(code) >= 0 && list.indexOf(code) === idx })
    .slice(0, 6)
  const scopeRaw = asString(data.material_scope, '').trim().toLowerCase()
  const materialScope = TAXONOMY_SCOPE_CODES.indexOf(scopeRaw) >= 0 ? scopeRaw : ''
  const ctxRaw = data.context && typeof data.context === 'object' && !Array.isArray(data.context) ? data.context : {}
  const context = {}
  TAXONOMY_CONTEXT_KEYS.forEach(function (key) {
    const value = asString(ctxRaw[key], '').trim().slice(0, 200)
    if (value) context[key] = value
  })
  return {
    question_type: questionType,
    subtype: subtype,
    elements: elements,
    material_scope: materialScope,
    context: context
  }
}

/**
 * 清洗模型返回的结构（只做类型收敛，不填充/不推断字段）。
 * @returns {{paper:object, questions:object[], notes:string[]}}
 */
function sanitizeStructuredPaper(raw) {
  const data = raw && typeof raw === 'object' ? raw : {}
  const paperRaw = data.paper && typeof data.paper === 'object' ? data.paper : {}
  const paper = {
    title: sanitizePaperTitle(paperRaw.title),
    year: asString(paperRaw.year, '').trim(),
    province: asString(paperRaw.province, '').trim(),
    exam_type: asString(paperRaw.exam_type, '').trim(),
    source: asString(paperRaw.source, '').trim(),
    material_text: asString(paperRaw.material_text, '').trim()
  }
  const questionsRaw = Array.isArray(data.questions) ? data.questions.slice(0, MAX_QUESTIONS) : []
  const questions = questionsRaw.map(function (q, index) {
    const item = q && typeof q === 'object' ? q : {}
    const requirements = Array.isArray(item.requirements)
      ? item.requirements.map(function (line) { return asString(line, '').trim() }).filter(Boolean)
      : []
    const profile = sanitizeTaxonomyProfile(item)
    return {
      question_no: asString(item.question_no, '').trim() || 'Q' + (index + 1),
      title: asString(item.title, '').trim(),
      question_type: profile.question_type,
      subtype: profile.subtype,
      elements: profile.elements,
      material_scope: profile.material_scope,
      context: profile.context,
      total_score: clampInt(item.total_score),
      word_limit: clampInt(item.word_limit),
      stem: asString(item.stem, '').trim(),
      requirements: requirements,
      reference_answer: asString(item.reference_answer, '').trim(),
      intent_note: asString(item.intent_note, '').trim()
    }
  })
  const notes = Array.isArray(data.notes)
    ? data.notes.map(function (n) { return asString(n, '').trim() }).filter(Boolean).slice(0, 12)
    : []
  return { paper: paper, questions: questions, notes: notes }
}

/* ------------------------------------------------------------------ */
/* 直接输入「题目 + 赋分要点」→ 结构化（AI 整理，管理员确认/修改后才入库） */
/* ------------------------------------------------------------------ */

/**
 * 构造「直接输入整理」prompt：
 * 用户直接粘贴题目与赋分要点（可含材料/参考答案），模型负责拆成
 * 试卷 + 题目 + 每题的采分点规则（criterion / negative_example / max_score）。
 *
 * 约束：
 * - 赋分要点与分值只能来自用户输入；用户没写单条分值就填 null（绝不均分/猜测）；
 * - 不编造题干、材料、参考答案；不改写要点关键词；
 * - 每题规则合计必须等于题目满分（用户写明时）；若输入本身分值与要点数量对不上，
 *   在 notes 里说明，不要把不存在的分值硬凑到要点上。
 */
function buildComposePrompt(rawInput) {
  const text = asString(rawInput, '').trim()
  const system = [
    '你是一个「申论题目与赋分要点整理」助手。用户会直接粘贴一道或多道申论题目、以及每道题的赋分要点（采分点），',
    '可能还包含给定资料、参考答案或命题意图。你要把它整理成结构化的 JSON：试卷信息、题目、每题采分点规则。',
    '',
    '【铁律 · 必须遵守】',
    '1. 只整理用户输入里明确写出的内容：不得编造题目、不得改写题干、不得补写材料原文或参考答案。',
    '   用户没提供给定资料时 material_text 为空字符串（除非用户粘贴了材料原文，才抄录进来）。',
    '2. 分值只采用用户明确写出的数字：',
    '   - 题目满分 total_score：来自题目上/赋分要点里写明的「满分 15 分」「本题 20 分」等；没写就填 null；',
    '   - 每条采分点 max_score：来自该要点旁写明的分值（如「3 分」「（3 分）」「3」）；没写就填 null；',
    '   - 绝对禁止把总分平均分给各要点、禁止凭经验估算分值。',
    '3. 每道题的采分点 max_score 合计必须等于该题 total_score（用户写明时）。若输入的分值与要点对不上，',
    '   照实保留能确认的数字，把问题写入 notes（例如「总分 15 分，但列出的要点分值合计 12 分」）。',
    '4. criterion（判据）必须逐条对应用户给出的每个赋分要点，保留用户在要点里写的关键词原样（可用「、」列出并列词）。',
    '   每条 criterion 写成一个可检验的条件：出现哪些关键词/含义即得分。',
    '   negative_example（不采分示例）必须由该要点的反面推导一句（如「只写……未出现「关键词」」），必须非空。',
    '5. 每条要点一条规则：code 从 K1 开始顺序编号（若用户用了编号就沿用它，如 K1/K2 或 1/2）；',
    '   group 用用户的分组名（没有就归入「内容要点」）；point_no 用顺序号。',
    '5.5 试卷标题 title 只取正式卷名；不得抄录「申论（共 5 题，参考时限 150 分钟）」「满分 100 分」「注意事项」等封面说明句。',
    '6. question_type / subtype 必须对应标准类目枚举（归纳概括 / 综合分析 / 提出对策 / 贯彻执行 / 文章写作），',
    '   按题型选择匹配的 subtype；elements（作答要素）/ material_scope（材料范围）/ context（应用文四要素）同样按类目枚举填，',
    '   无法判断填 null / 空数组；规则 group 只能取该题型允许的分组名（见下方【标准类目】）。',
    '7. word_limit（字数上限）：只在用户写明时填数字（「不超过 250 字」「1000—1200 字」等区间取更大的上限 1200；只有「不少于 1000 字」这类下限时填 null），否则 null。',
    '8. 如果用户输入了多道题，拆成多个 questions；只有一道题就放一个。',
    '9. 每次整理解释简短；需要管理员注意的问题（缺分值、要点合计不闭合、缺题干、多套卷等）写入 notes 数组。',
    '',
    taxonomyPromptGuide(),
    '',
    '【输出格式】必须只输出单个 JSON 对象，不要任何解释文字、不要 markdown 代码块：',
    '{',
    '  "paper": {',
    '    "title": "正式卷名（用户写了就抄，如「2024 山东省考申论 A 卷」；没写可留空或按用户提到的年份/卷别概括；不得抄「共 5 题，参考时限…」「满分 100 分」等封面说明句）",',
    '    "year": "年份或空字符串",',
    '    "province": "省份或空字符串",',
    '    "exam_type": "考试类型或空字符串",',
    '    "source": "来源或空字符串",',
    '    "material_text": "用户给出的给定资料原文，没有就空字符串"',
    '  },',
    '  "questions": [',
    '    {',
    '      "question_no": "Q1",',
    '      "title": "题目短标题（如 归纳概括 / 词句理解），或题干首句",',
    '      "question_type": "summary | analysis | measure | execution | essay | null",',
    '      "subtype": "标准类目里的子类 code（与题型匹配），无法判断填 null",',
    '      "elements": ["problem | cause | effect | measure | feature | change | viewpoint | relation | fact | subject"],',
    '      "material_scope": "single | multiple | all | null",',
    '      "context": { "doc_type": "", "identity": "", "audience": "", "purpose": "" },',
    '      "total_score": 15,',
    '      "word_limit": 250,',
    '      "stem": "题干原文",',
    '      "requirements": ["要求一", "要求二"],',
    '      "reference_answer": "用户给了参考答案才填，否则空字符串",',
    '      "intent_note": "用户给了命题意图才填，否则空字符串",',
    '      "rubric": {',
    '        "title": "采分点标题（如 归纳概括采分点）",',
    '        "rules": [',
    '          {',
    '            "code": "K1",',
    '            "group": "内容要点",',
    '            "point_no": "1",',
    '            "max_score": 3,',
    '            "criterion": "出现「打包办」或「一件事」等关键词，即得该点分",',
    '            "negative_example": "只写「优化服务」而未出现任何具体做法关键词",',
    '            "tags": ["必答点"],',
    '            "note": ""',
    '          }',
    '        ]',
    '      }',
    '    }',
    '  ],',
    '  "notes": ["需要管理员核对的说明；没有就空数组"]',
    '}'
  ].join('\n')

  const user = [
    '以下是用户直接输入的题目与赋分要点（可能包含多道题），请按要求整理：',
    '"""',
    text,
    '"""'
  ].join('\n')
  return { system: system, user: user }
}

/**
 * 清洗模型返回的「题目 + 赋分要点」结构（只收敛类型，不猜分值/不填内容）。
 * 与 paperLayout.sanitizeStructuredPaper 的差异：额外带每题 rubric.rules，
 * 数值无效时保留 null，让前端校验明确要求管理员补填。
 */
function sanitizeComposedResult(raw) {
  const base = sanitizeStructuredPaper(raw)
  const data = raw && typeof raw === 'object' ? raw : {}
  const sourceQuestions = Array.isArray(data.questions) ? data.questions.slice(0, MAX_QUESTIONS) : []
  const questions = base.questions.map(function (q, index) {
    const item = sourceQuestions[index] && typeof sourceQuestions[index] === 'object' ? sourceQuestions[index] : {}
    const rubricRaw = item.rubric && typeof item.rubric === 'object' ? item.rubric : {}
    const rulesRaw = Array.isArray(rubricRaw.rules) ? rubricRaw.rules.slice(0, 80) : []
    const rules = rulesRaw.map(function (rule, rIndex) {
      const r = rule && typeof rule === 'object' ? rule : {}
      const tags = Array.isArray(r.tags)
        ? r.tags.map(function (t) { return asString(t, '').trim() }).filter(Boolean).slice(0, 6)
        : []
      return {
        code: asString(r.code, '').trim() || 'K' + (rIndex + 1),
        group: normalizeRuleGroup(asString(r.group, '').trim(), q.question_type),
        point_no: asString(r.point_no, '').trim() || String(rIndex + 1),
        max_score: clampScore(r.max_score),
        criterion: asString(r.criterion, '').trim(),
        negative_example: asString(r.negative_example, '').trim(),
        tags: tags,
        note: asString(r.note, '').trim()
      }
    })
    return Object.assign({}, q, {
      rubric: {
        title: asString(rubricRaw.title, '').trim() || (q.title ? q.title + '采分点' : '采分点'),
        rules: rules
      }
    })
  })
  return { paper: base.paper, questions: questions, notes: base.notes }
}

/* ------------------------------------------------------------------ */
/* 标准包缺采分点时：按题干/参考答案/解析归纳采分点（标 AI 归纳 · 待确认） */
/* ------------------------------------------------------------------ */

function buildRubricInferPrompt(question) {
  const q = question && typeof question === 'object' ? question : {}
  const requirements = Array.isArray(q.requirements)
    ? q.requirements.map(function (r) { return asString(r, '').trim() }).filter(Boolean)
    : []
  const totalScore = Number(q.total_score)
  const totalText = Number.isFinite(totalScore) && totalScore > 0 ? String(totalScore) + ' 分' : '（未知）'
  const system = [
    '你是一个「申论采分点归纳」助手。用户会给你一道题的题干、要求、参考答案、解析、参考答案与题目满分。',
    '原文没有明确的评分标准，请依据参考答案与解析归纳出可机械检验的采分点（逐条给分）。',
    '',
    '【铁律 · 必须遵守】',
    '1. 只能依据用户提供的题干、要求、参考答案、解析归纳，不得编造原文没有的要点或数据。',
    '2. 每条采分点包含：group（分组，如 内容要点 / 结构分 / 语言表达）、max_score（分值，允许小数）、',
    '   criterion（可检验的判据：写出「出现……即得分」一类可判断的条件，必须包含具体关键词或动作，不要只写形容词）、',
    '   negative_example（明确写出「什么样不给分」，必须非空且不与 criterion 相同）、tags（可选标签数组）。',
    '3. 分配合计必须严格等于题目满分；题目满分未知时只写 criterion/negative_example，max_score 填 null。',
    '4. 不允许编造与题目无关的要点；如果参考答案/解析信息不足以支撑这么多分，也要按可确认的要点分配合计=满分，',
    '   并在 notes 里说明你的分配依据与不确定性。',
    '5. 最多 20 条，优先 3–8 条；答案信息很少时可以合并为「答案要点是否覆盖」等更概括但可检验的条目。',
    '',
    '【输出格式】只输出单个 JSON 对象，不要 markdown 代码块与解释文字：',
    '{',
    '  "rules": [',
    '    { "group": "内容要点", "max_score": 3, "criterion": "出现……即得分", "negative_example": "只写……不给分", "tags": [] }',
    '  ],',
    '  "notes": ["给管理员看的归纳依据与风险提示"]',
    '}'
  ].join('\n')

  const user = [
    '题目：' + (asString(q.question_no, '') || '（未编号）') + ' ' + asString(q.title, ''),
    '题型：' + asString(q.question_type, '') + '（' + (asString(q.intent_note, '') || '') + '）',
    '满分：' + totalText,
    '字数上限：' + (Number(q.word_limit) > 0 ? String(q.word_limit) + ' 字' : '（未写明）'),
    '',
    '【题干】',
    asString(q.stem, '').trim() || '（未提供）',
    '',
    '【要求】',
    requirements.length ? requirements.map(function (r) { return '- ' + r }).join('\n') : '（未提供）',
    '',
    '【参考答案】',
    asString(q.reference_answer, '').trim() || '（未提供）',
    '',
    '【解析】',
    asString(q.analysis, '').trim() || '（未提供）',
    '',
    '请归纳逐条采分点。'
  ].join('\n')
  return { system: system, user: user }
}

function sanitizeInferredRubric(raw, questionType) {
  const data = raw && typeof raw === 'object' ? raw : {}
  const list = Array.isArray(data.rules) ? data.rules.slice(0, 30) : []
  const rules = list.map(function (rRaw) {
    const r = rRaw && typeof rRaw === 'object' ? rRaw : {}
    const tags = Array.isArray(r.tags)
      ? r.tags.map(function (t) { return asString(t, '').trim() }).filter(Boolean).slice(0, 6)
      : []
    return {
      group: normalizeRuleGroup(asString(r.group, '').trim(), questionType),
      max_score: clampScore(r.max_score),
      criterion: asString(r.criterion, '').trim(),
      negative_example: asString(r.negative_example, '').trim(),
      tags: tags,
      note: asString(r.note, '').trim() || 'AI 归纳，待人工确认'
    }
  })
  const notes = Array.isArray(data.notes)
    ? data.notes.map(function (n) { return asString(n, '').trim() }).filter(Boolean).slice(0, 12)
    : []
  return { rules: rules, notes: notes }
}

/* ------------------------------------------------------------------ */
/* 多文档综合清洗：题本 / 评分标准 / 答案 / 解析 → 按套归类成标准包        */
/* ------------------------------------------------------------------ */

const MAX_STANDARDIZE_DOCS = 12
const MAX_STANDARDIZE_TOTAL_CHARS = 100000
const STANDARDIZE_MIN_DOC_CHARS = 2500

/** 文本超预算时保留「开头 + 结尾」并标出中间截断（评分标准/KEY 节点常在文档末尾，不能只留开头） */
function clipMiddleForStandardize(text, budget) {
  const source = asString(text, '')
  if (source.length <= budget) return { text: source, truncated: false }
  const marker = '\n……（中间部分因篇幅限制已截断，已保留开头与结尾）……\n'
  const room = Math.max(200, budget - marker.length)
  const headLen = Math.ceil(room * 0.6)
  const tailLen = room - headLen
  return {
    text: source.slice(0, headLen) + marker + (tailLen > 0 ? source.slice(source.length - tailLen) : ''),
    truncated: true
  }
}

/** 按总字数预算裁剪文档（每份保底 2500 字，超出标 truncated，保留头尾） */
function trimDocumentsForStandardize(documents) {
  const list = (Array.isArray(documents) ? documents : [])
    .slice(0, MAX_STANDARDIZE_DOCS)
    .map(function (d) {
      const item = d && typeof d === 'object' ? d : {}
      return { name: asString(item.name, '').trim() || '文档', text: asString(item.text, '').trim() }
    })
    .filter(function (d) { return d.text.length > 0 })
  const total = list.reduce(function (acc, d) { return acc + d.text.length }, 0)
  if (total <= MAX_STANDARDIZE_TOTAL_CHARS) {
    return list.map(function (d) { return { name: d.name, text: d.text, truncated: false } })
  }
  let remaining = MAX_STANDARDIZE_TOTAL_CHARS
  return list.map(function (d, idx) {
    const left = list.length - idx
    const budget = Math.max(STANDARDIZE_MIN_DOC_CHARS, Math.floor(remaining / Math.max(1, left)))
    const take = Math.min(d.text.length, budget)
    const clipped = clipMiddleForStandardize(d.text, take)
    remaining -= clipped.text.length
    return { name: d.name, text: clipped.text, truncated: clipped.truncated }
  })
}

function buildStandardizePrompt(documents) {
  const docs = trimDocumentsForStandardize(documents)
  const truncatedNote = docs.some(function (d) { return d.truncated })
    ? '\n注意：有文档因篇幅被截断（每份标了「【已截断】」）。截断可能造成该文档末尾的题目/采分点缺失，请在 notes 里说明受影响的文档。'
    : ''

  const system = [
    '你是一个「申论文档综合清洗与归类」助手。用户会一次提交一批相关的申论文档（可能包括：试卷/题本、评分标准或采分点清单、参考答案、答案解析、解析册、考情说明等，文件名已给出）。',
    '你需要综合所有文档，识别它们分别是什么用途、涉及哪几套试卷，然后按「一套试卷＝一份标准试卷包」把相关信息归并、清洗成结构化 JSON。',
    '',
    '【第一步：归类】doc_roles 数组逐份说明：{ "name": "文件名", "role": "question_paper|rubric|answer|analysis|mixed|other", "note": "这份文档提供了什么、涉及哪套卷" }。',
    '【第二步：合并】按试卷套别输出 packs[]。同一套卷的题干/要求/字数来自题本；逐条采分点来自评分标准/赋分要点；参考答案与解析来自对应文档。',
    '   多套卷（如 A 卷/B 卷）分别成为不同的 pack；只有一套卷就输出 1 个 pack。',
    '',
    '【铁律 · 必须遵守】',
    '1. 只能使用文档原文里明确写出的内容：不得编造题目、不得补写材料、不得改写题干；原文没有的字段留空字符串或 null，并在 notes 说明缺什么。',
    '2. 不得猜测或计算分值，不得均分：题目 total_score 和采分点 max_score 只采用原文明确写出的数字（如「（15 分）」「满分 20 分」「分值：25」或评分标准表的分值列）；找不到就填 null。',
    '   如果采分点分值合计与题目满分不一致，照实保留，不要为了凑分修改任何一条分值，并在该题 rubric.notes 里说明。',
    '3. 采分点逐条对应原文的评分标准/赋分要点：group（分组）、max_score、criterion（可检验的判据，如「出现……即得分」，不要只写形容词）、negative_example（负面示例，非空且与 criterion 不同；原文没写就按该要点写出明确反面情形）。',
    '   origin 只能是 "source_text"（从原文评分标准/赋分要点抽取）或 "ai_inferred"（原文没有评分标准时，依据参考答案与解析归纳）；review_status 一律填 "pending"。',
    '4. 不得用 AI 自己生成参考答案或解析：参考文答案/解析只有原文明确提供时才填，否则留空。唯一允许 AI 归纳的是「采分点」（且 origin=ai_inferred、review_status=pending）。',
    '5. 给定资料 material_text 只抄录原文里明确属于该套试卷的给定资料；原文没给就留空字符串，不要用题目或解析凑材料。',
    '6. question_type 只能是 "summary"（归纳概括）、"analysis"（综合分析/词句理解）、"measure"（提出对策）、"execution"（应用文/公文/贯彻执行）、"essay"（文章论述/大作文），无法判断填 null。',
    '7. 每套卷内题号唯一（如 Q1、Q2…），不同套可以都从 Q1 开始；相同题号的题目必须属于同一道题，不要重复建。',
    '8. 每道题的 source.raw_excerpt 摘录该题在原文中最具代表性的一段（≤160 字）便于人工核对。',
    '9. 篇幅很长时，优先保证题目（题干/要求/满分/题型）与对应的采分点完整；参考答案/解析/给定资料可截断并在 notes 注明。',
    '10. 如果文档里实际只有部分是试卷题目（如解析册混排了其他内容），只提取真实题目，其余写进 notes。',
    '',
    '【输出格式】只输出单个 JSON 对象，不要解释文字、不要 markdown 代码块：',
    '{',
    '  "doc_roles": [ { "name": "文件名", "role": "question_paper|rubric|answer|analysis|mixed|other", "note": "说明" } ],',
    '  "packs": [',
    '    {',
    '      "set_label": "A 卷（或第 1 套）",',
    '      "paper": {',
    '        "title": "正式卷名（如「2024 年山东省考申论 A 卷」）；找不到填 null，不得抄封面说明句",',
    '        "year": "年份或空字符串", "province": "省份或空字符串", "exam_type": "考试类型或空字符串",',
    '        "source": "来源说明或空字符串", "material_text": "该套试卷共享的给定资料原文"',
    '      },',
    '      "materials": [ { "title": "材料一", "text": "原文" } ],',
    '      "questions": [',
    '        {',
    '          "question_no": "Q1", "title": "短标题（如 归纳概括）",',
    '          "question_type": "summary | analysis | measure | execution | essay | null",',
    '          "total_score": 15, "word_limit": 250,',
    '          "stem": "题干完整原文", "requirements": ["要求一", "要求二"],',
    '          "reference_answer": "（原文给出才填，否则空字符串）", "analysis": "（原文给出才填）",',
    '          "intent_note": "（原文给出才填）",',
    '          "source": { "file": "来自哪份文件名", "raw_excerpt": "原文摘录" },',
    '          "rubric": { "title": "本题采分点", "source": "source_text | ai_inferred | none", "notes": ["本题需人工核对之处"], "rules": [',
    '            { "code": "K1", "group": "内容要点", "point_no": "1", "max_score": 3,',
    '              "criterion": "出现……即得分", "negative_example": "只写……不给分", "tags": [], "note": "",',
    '              "origin": "source_text | ai_inferred", "review_status": "pending" }',
    '          ] }',
    '        }',
    '      ]',
    '    }',
    '  ],',
    '  "notes": ["整体归类说明、缺失/冲突/待人工核对事项"]',
    '}'
  ]
    .concat(truncatedNote ? [truncatedNote] : [])
    .join('\n')

  const blocks = docs.map(function (d, idx) {
    return [
      '===== 文档 ' + (idx + 1) + '：' + d.name + (d.truncated ? '（已截断）' : '') + ' =====',
      d.text
    ].join('\n')
  })
  const user = [
    '以下是用户一次提交的 ' + docs.length + ' 份相关文档，请综合归类并清洗为按套的标准试卷包 JSON：',
    '',
    blocks.join('\n\n'),
    '',
    '请只输出 JSON。'
  ].join('\n')
  return { system: system, user: user, doc_count: docs.length }
}

function sanitizeStandardizedResult(raw, fallbackTitles) {
  const data = raw && typeof raw === 'object' ? raw : {}
  const fallbackList = Array.isArray(fallbackTitles) ? fallbackTitles : []
  const packsRaw = Array.isArray(data.packs) ? data.packs.slice(0, 12) : Array.isArray(raw) ? raw.slice(0, 12) : []
  const packs = packsRaw
    .filter(function (p) { return p && typeof p === 'object' && !Array.isArray(p) })
    .map(function (p) {
      const paperRaw = p.paper && typeof p.paper === 'object' ? p.paper : {}
      const setLabelRaw = asString(p.set_label, '').trim()
      // 标题必须是正式卷名：拒绝封面说明句/截断行，回退到套别或外部候选（文件名），再回退到空
      const title = sanitizePaperTitle(paperRaw.title, [isNoisePaperTitle(setLabelRaw) ? '' : setLabelRaw].concat(fallbackList))
      const materialText = asString(paperRaw.material_text, '').trim()
      const materials = Array.isArray(p.materials)
        ? p.materials
            .filter(function (m) { return m && typeof m === 'object' })
            .slice(0, 20)
            .map(function (m) {
              return { title: asString(m.title, '').trim() || '材料', text: asString(m.text, '').trim() }
            })
            .filter(function (m) { return m.text.length > 0 })
        : []
      const questionsRaw = Array.isArray(p.questions) ? p.questions.slice(0, MAX_QUESTIONS) : []
      const questions = questionsRaw
        .filter(function (q) { return q && typeof q === 'object' && !Array.isArray(q) })
        .map(function (q, idx) {
          const rubricRaw = q.rubric && typeof q.rubric === 'object' ? q.rubric : {}
          const rulesRaw = Array.isArray(rubricRaw.rules) ? rubricRaw.rules.slice(0, 80) : []
          const profile = sanitizeTaxonomyProfile(q)
          const rules = rulesRaw.map(function (rRaw, rIdx) {
            const r = rRaw && typeof rRaw === 'object' ? rRaw : {}
            const originRaw = asString(r.origin, '').trim()
            const origin = originRaw === 'source_text' ? 'source_text' : originRaw === 'ai_inferred' ? 'ai_inferred' : 'ai_inferred'
            const tags = Array.isArray(r.tags)
              ? r.tags.map(function (t) { return asString(t, '').trim() }).filter(Boolean).slice(0, 6)
              : []
            return {
              code: asString(r.code, '').trim() || 'K' + (rIdx + 1),
              group: normalizeRuleGroup(asString(r.group, '').trim(), profile.question_type),
              point_no: asString(r.point_no, '').trim() || String(rIdx + 1),
              max_score: clampScore(r.max_score),
              criterion: asString(r.criterion, '').trim(),
              negative_example: asString(r.negative_example, '').trim(),
              negative_example_origin: asString(r.negative_example_origin, '').trim() || (origin === 'source_text' ? 'source_text' : 'ai_inferred'),
              tags: tags,
              note: asString(r.note, '').trim(),
              origin: origin,
              // 模型/接口无论返回什么，一律 pending：必须人工逐题确认后才能入库
              review_status: 'pending'
            }
          })
          const sourceRaw = q.source && typeof q.source === 'object' ? q.source : {}
          const reqs = Array.isArray(q.requirements)
            ? q.requirements.map(function (x) { return asString(x, '').trim() }).filter(Boolean)
            : []
          return {
            question_no: asString(q.question_no, '').trim() || 'Q' + (idx + 1),
            title: asString(q.title, '').trim(),
            question_type: profile.question_type,
            subtype: profile.subtype,
            elements: profile.elements,
            material_scope: profile.material_scope,
            context: profile.context,
            total_score: clampScore(q.total_score),
            word_limit: clampInt(q.word_limit),
            stem: asString(q.stem, '').trim(),
            requirements: reqs,
            reference_answer: asString(q.reference_answer, '').trim(),
            analysis: asString(q.analysis, '').trim(),
            intent_note: asString(q.intent_note, '').trim(),
            source: {
              file: asString(sourceRaw.file, '').trim(),
              raw_excerpt: asString(sourceRaw.raw_excerpt, '').trim().slice(0, 400)
            },
            rubric: {
              title: asString(rubricRaw.title, '').trim(),
              source:
                asString(rubricRaw.source, '').trim() ||
                (rules.length
                  ? (rules.some(function (rule) { return rule && rule.origin === 'ai_inferred' }) ? 'ai_inferred' : 'source_text')
                  : 'none'),
              notes: Array.isArray(rubricRaw.notes)
                ? rubricRaw.notes.map(function (n) { return asString(n, '').trim() }).filter(Boolean).slice(0, 10)
                : [],
              rules: rules
            }
          }
        })
      const derivedMeta = derivePaperMetaFromTitle(title)
      return {
        set_label: setLabelRaw,
        paper: {
          title: title,
          year: asString(paperRaw.year, '').trim() || derivedMeta.year,
          province: asString(paperRaw.province, '').trim() || derivedMeta.province,
          exam_type: asString(paperRaw.exam_type, '').trim() || derivedMeta.exam_type,
          source: asString(paperRaw.source, '').trim(),
          material_text: materialText
        },
        materials: materials,
        questions: questions
      }
    })

  const docRoles = Array.isArray(data.doc_roles)
    ? data.doc_roles
        .filter(function (d) { return d && typeof d === 'object' && asString(d.name, '').trim() })
        .slice(0, 20)
        .map(function (d) {
          const role = asString(d.role, '').trim().toLowerCase()
          const allowed = ['question_paper', 'rubric', 'answer', 'analysis', 'mixed', 'other']
          return {
            name: asString(d.name, '').trim(),
            role: allowed.indexOf(role) >= 0 ? role : 'other',
            note: asString(d.note, '').trim().slice(0, 200)
          }
        })
    : []
  const notes = Array.isArray(data.notes)
    ? data.notes.map(function (n) { return asString(n, '').trim() }).filter(Boolean).slice(0, 16)
    : []
  return { doc_roles: docRoles, packs: packs, notes: notes }
}

/* ------------------------------------------------------------------ */
/* 多文档综合清洗（两阶段，控制单次模型输出大小，避免被截断）             */
/* ------------------------------------------------------------------ */

const DOC_ROLES_ALLOWED = ['question_paper', 'rubric', 'answer', 'analysis', 'mixed', 'other']

/**
 * 阶段 1：归类 + 拆套（输出很小，只输出 doc_roles 与按套的 sets 计划，不输出题目全文）。
 * @returns {{system:string, user:string}}
 */
function buildStandardizePlanPrompt(documents) {
  const docs = trimDocumentsForStandardize(documents)
  const system = [
    '你是一个「申论文档综合清洗」的归类规划助手。用户会一次提交一批相关文档（题本、评分标准、参考答案、解析、解析册等，文件名已给出）。',
    '你的任务只有两步，输出很小的 JSON：',
    '1. doc_roles：逐份说明每份文档的用途 role ∈ question_paper（题目/题本）、rubric（评分标准/采分点）、answer（参考答案）、analysis（答案解析）、mixed（混合）、other（其他），并写一句 note。',
    '2. sets：按「一套试卷 = 一个 set」列出文档里涉及的全部试卷套别，每套写 set_label（如「2024 山东省考申论 A 卷」或「A 卷」）、question_nos（该套题目编号，如 ["Q1","Q2","Q3","Q4"]）、files（涉及该套的文件名）、note（该套各文档分别提供什么、有没有缺项）。',
    '',
    '规则：',
    '- 只能依据文档原文里真实的题号、卷别与标题，不得编造；文档里没有明确题号时，按可见题目内容归纳 question_nos，实在没有就留空数组。',
    '- 多套卷（A 卷/B 卷、卷一/卷二）分别列出不同 set；只有一套就只列 1 个 set。',
    '- 这一步不要输出题干、参考答案、解析或采分点原文。',
    '- 只输出单个 JSON 对象，不要解释文字、不要 markdown 代码块。',
    '{',
    '  "doc_roles": [ { "name": "文件名", "role": "question_paper|rubric|answer|analysis|mixed|other", "note": "一句话说明" } ],',
    '  "sets": [ { "set_label": "A 卷", "question_nos": ["Q1","Q2"], "files": ["文件名"], "note": "缺项说明" } ],',
    '  "notes": ["整体归类说明或需要提醒的冲突"]',
    '}'
  ]
    .concat(
      docs.some(function (d) { return d.truncated })
        ? ['注意：有文档因总字数限制被截断（标【已截断】），请在 notes 里说明。']
        : []
    )
    .join('\n')

  const blocks = docs.map(function (d, idx) {
    return '===== 文档 ' + (idx + 1) + '：' + d.name + (d.truncated ? '【已截断】' : '') + ' =====\n' + d.text
  })
  const user = [
    '以下是用户一次提交的 ' + docs.length + ' 份相关文档。请先归类文档用途，再按套列出 sets（只输出规划 JSON，不要输出题目全文）：',
    '',
    blocks.join('\n\n'),
    '',
    '请只输出 JSON。'
  ].join('\n')
  return { system: system, user: user, doc_count: docs.length }
}

function sanitizeStandardizePlan(raw) {
  const data = raw && typeof raw === 'object' ? raw : {}
  const docRoles = (Array.isArray(data.doc_roles) ? data.doc_roles : [])
    .filter(function (d) { return d && typeof d === 'object' && asString(d.name, '').trim() })
    .slice(0, 20)
    .map(function (d) {
      const role = asString(d.role, '').trim().toLowerCase()
      return {
        name: asString(d.name, '').trim(),
        role: DOC_ROLES_ALLOWED.indexOf(role) >= 0 ? role : 'other',
        note: asString(d.note, '').trim().slice(0, 200)
      }
    })
  const sets = (Array.isArray(data.sets) ? data.sets : Array.isArray(data.packs) ? data.packs : [])
    .filter(function (s) { return s && typeof s === 'object' })
    .slice(0, 8)
    .map(function (s, idx) {
      const nos = (Array.isArray(s.question_nos) ? s.question_nos : [])
        .map(function (n) { return asString(n, '').trim() })
        .filter(Boolean)
        .slice(0, 30)
      const files = (Array.isArray(s.files) ? s.files : [])
        .map(function (f) { return asString(f, '').trim() })
        .filter(Boolean)
        .slice(0, 12)
      const rawLabel = asString(s.set_label, '').trim()
      const note = asString(s.note, '').trim().slice(0, 300)
      return {
        set_label: rawLabel || (nos.length || files.length || note ? '第 ' + (idx + 1) + ' 套' : ''),
        question_nos: nos,
        files: files,
        note: note
      }
    })
    .filter(function (s) { return Boolean(s.set_label) })
  const notes = (Array.isArray(data.notes) ? data.notes : [])
    .map(function (n) { return asString(n, '').trim() })
    .filter(Boolean)
    .slice(0, 16)
  return { doc_roles: docRoles, sets: sets, notes: notes }
}

/**
 * 阶段 2/3/4：每套分三步生成，每一步输出都很小，避免单次响应达到 max_tokens 被截断：
 *   outline  → 题目骨架（标题/题型/满分/字数/题干/要求）
 *   material → 给定资料原文抄录
 *   question → 单题的参考答案/解析/命题意图/采分点
 */

function standardizeDocsBlocks(docs) {
  return docs
    .map(function (d, idx) {
      return '===== 文档 ' + (idx + 1) + '：' + d.name + (d.truncated ? '【已截断】' : '') + ' =====\n' + d.text
    })
    .join('\n\n')
}

function standardizeRoleLines(docRoles) {
  const roles = Array.isArray(docRoles) ? docRoles : []
  return roles
    .map(function (r) {
      return '- ' + asString(r.name, '') + '：' + asString(r.role, '') + (r.note ? '（' + asString(r.note, '') + '）' : '')
    })
    .join('\n')
}

function standardizeSetLine(planSet) {
  const set = planSet && typeof planSet === 'object' ? planSet : {}
  const label = asString(set.set_label, '').trim() || '这一套试卷'
  const nos = Array.isArray(set.question_nos) ? set.question_nos.join('、') : ''
  return label + (nos ? '；规划题号：' + nos : '') + (set.note ? '；规划说明：' + asString(set.note, '') : '')
}

function buildStandardizeOutlinePrompt(documents, planSet, docRoles) {
  const docs = trimDocumentsForStandardize(documents)
  const set = planSet && typeof planSet === 'object' ? planSet : {}
  const setLabel = asString(set.set_label, '').trim() || '这一套试卷'
  const system = [
    '你是一个「申论试卷骨架识别」助手。用户已对一批相关文档做了归类规划，现在请你只整理其中「一套试卷」的**骨架**：',
    '试卷元信息 + 每道题的题号、短标题、题型、满分、字数上限、题干、要求。',
    '目标套别：' + standardizeSetLine(set),
    '',
    '【铁律 · 必须遵守】',
    '1. 只使用文档原文里明确写出的内容：不得编造题目、不得改写题干；原文没有的字段留空字符串或 null，并在 notes 说明缺什么。',
    '   试卷标题 title 只取**正式卷名**（如「2024 年山东省考申论 A 卷」「《公考摸底卷》卷五·申论」「2024 年国家公务员考试申论（地市级）」）；',
    '   绝对不得把封面/说明句当标题，例如「申论（共 5 题，参考时限 150 分钟）」「申论真题（共 5 题）」「满分 100 分」「注意事项」「考试说明」等；',
    '   找不到正式卷名时 title 填 null（不要截取半句、不要带未闭合的括号）。年份 year / 省份 province / 考试类型 exam_type 只在原文明确写出时填。',
    '2. 不得猜测或计算分值，不得均分：total_score 只采用原文明确写出的数字（如「（15 分）」「满分 20 分」「分值：25」）；找不到就填 null。',
    '   word_limit 只在原文写明字数要求时填数字：明确上限（「不超过 250 字」「250 字以内」）填该数；',
    '   区间字数（「1000—1200 字」「1000～1200 字」「1000-1200字」）取上限（更大的数，如 1200）填入；',
    '   只有下限（「不少于 1000 字」）或未写明时填 null（不得编造）。',
    '3. question_type / subtype 必须对应标准类目枚举（归纳概括 / 综合分析 / 提出对策 / 贯彻执行 / 文章写作），',
    '   按题型选择匹配的 subtype；elements（作答要素）/ material_scope（材料范围）/ context（应用文四要素）同样按类目枚举填，',
    '   无法判断填 null / 空数组，不要自造 code（清单见下方【标准类目】）。',
    '4. 只整理这一套试卷的题目；每套内题号唯一（Q1、Q2…），最多 12 道题；本题的 source.raw_excerpt 摘录原文最具代表性的片段 ≤80 字。',
    '5. 本次**不要**输出参考答案、解析、命题意图、采分点、给定资料原文（这些由后续步骤单独整理）。',
    '6. 严格精简并保证 JSON 完整闭合：字符串内不要有未转义的换行符，不要输出任何解释文字。',
    '',
    taxonomyPromptGuide(),
    '',
    '【输出格式】只输出单个 JSON 对象，不要 markdown 代码块：',
    '{',
    '  "outline": {',
    '    "set_label": "' + setLabel + '",',
    '    "paper": { "title": "正式卷名（如「2024 年山东省考申论 A 卷」）；找不到填 null，不得抄封面说明句", "year": "", "province": "", "exam_type": "", "source": "" },',
    '    "questions": [',
    '      { "question_no": "Q1", "title": "短标题（如 归纳概括）", "question_type": "summary | analysis | measure | execution | essay | null",',
    '        "subtype": "标准类目里的子类 code（与题型匹配），无法判断填 null",',
    '        "elements": ["problem | cause | effect | measure | feature | change | viewpoint | relation | fact | subject"],',
    '        "material_scope": "single | multiple | all | null",',
    '        "context": { "doc_type": "", "identity": "", "audience": "", "purpose": "" },',
    '        "total_score": 15, "word_limit": 250, "stem": "题干原文", "requirements": ["要求一"], "source": { "file": "", "raw_excerpt": "" } }',
    '    ]',
    '  },',
    '  "notes": ["缺项或需核对事项"]',
    '}'
  ].join('\n')
  const user = [
    '已做的文档归类：',
    standardizeRoleLines(docRoles) || '（无）',
    '',
    '请只整理「' + setLabel + '」这一套试卷的题目骨架（不要参考答案/解析/采分点/给定资料）：',
    '',
    standardizeDocsBlocks(docs),
    '',
    '请只输出 JSON。'
  ].join('\n')
  return { system: system, user: user, doc_count: docs.length }
}

function sanitizeStandardizeOutline(raw, fallbackTitles) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { outline: null, notes: [] }
  const packRaw = raw.outline && typeof raw.outline === 'object' && !Array.isArray(raw.outline) ? raw.outline : raw
  const wrapped = sanitizeStandardizedResult(
    {
      packs: [packRaw],
      notes: Array.isArray(raw.notes) ? raw.notes : []
    },
    fallbackTitles
  )
  const p = wrapped.packs[0]
  if (!p) return { outline: null, notes: wrapped.notes }
  const notes = wrapped.notes.slice()
  const outline = {
    set_label: p.set_label,
    paper: {
      title: p.paper.title,
      year: p.paper.year,
      province: p.paper.province,
      exam_type: p.paper.exam_type,
      source: p.paper.source
    },
    questions: p.questions.map(function (q) {
      let wordLimit = q.word_limit
      // 模型没填 word_limit 时，从题干/要求原文兜底读取（区间取上限）；只读原文，不猜
      if (!(Number(wordLimit) > 0)) {
        const inferred = wordLimitUpperFromText(
          [q.title, q.stem, Array.isArray(q.requirements) ? q.requirements.join('\n') : '', q.source && q.source.raw_excerpt]
            .filter(Boolean)
            .join('\n')
        )
        if (inferred) {
          wordLimit = inferred
          notes.push('「' + q.question_no + '」字数上限按原文区间/上限取 ' + inferred + ' 字，请核对')
        }
      }
      return {
        question_no: q.question_no,
        title: q.title,
        question_type: q.question_type,
        subtype: q.subtype,
        elements: q.elements,
        material_scope: q.material_scope,
        context: q.context,
        total_score: q.total_score,
        word_limit: wordLimit,
        stem: q.stem,
        requirements: q.requirements,
        source: q.source
      }
    })
  }
  return { outline: outline, notes: notes }
}

function buildStandardizeMaterialPrompt(documents, planSet) {
  const docs = trimDocumentsForStandardize(documents)
  const set = planSet && typeof planSet === 'object' ? planSet : {}
  const system = [
    '你是一个「申论给定资料抄录」助手。请只抄录其中「一套试卷」的**给定资料原文**。',
    '目标套别：' + standardizeSetLine(set),
    '',
    '规则：',
    '1. 只抄录原文里明确属于这一套试卷的给定资料（材料一/给定资料1 等），按原文顺序完整保留；保留「材料一」「材料二」等小标题。',
    '2. 不得改写、总结、润色或补写；不要用题目、参考答案、解析、评分标准凑材料。',
    '3. 如果原文里没有给定资料，material_text 返回空字符串，并在 notes 里说明。',
    '4. **篇幅上限（必须遵守，防止输出被截断）**：material_text 最多输出前 8000 字（覆盖一般申论 4–6 则材料全文）——超过时在 8000 字处截断，末尾写「……（给定资料已截断）」，并在 notes 里说明原文总长与已截断（管理员可在预览里补全）。',
    '   不可用「……略」等方式跳过中间材料（那会导致资料缺失且无法察觉）；不要因为怕长就只输出第一则材料。',
    '5. 严格保证 JSON 完整闭合：字符串内换行写成 \\n 转义，不要输出 markdown 代码块与解释文字。',
    '',
    '【输出格式】只输出单个 JSON 对象：',
    '{ "material_text": "该套试卷给定资料原文；没有就空字符串", "notes": ["说明"] }'
  ].join('\n')
  const user = [
    '请抄录「' + (asString(set.set_label, '').trim() || '这一套试卷') + '」的给定资料原文：',
    '',
    standardizeDocsBlocks(docs),
    '',
    '请只输出 JSON。'
  ].join('\n')
  return { system: system, user: user, doc_count: docs.length }
}

function sanitizeStandardizeMaterial(raw) {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  let text = asString(data.material_text, '').trim()
  if (!text && data.materials !== undefined) {
    if (Array.isArray(data.materials)) {
      text = data.materials
        .map(function (m) {
          if (!m || typeof m !== 'object') return ''
          const title = asString(m.title, '').trim()
          const body = asString(m.text, '').trim()
          if (!body) return ''
          return title ? title + '：' + body : body
        })
        .filter(Boolean)
        .join('\n\n')
    } else if (data.materials && typeof data.materials === 'object') {
      text = asString(data.materials.material_text || data.materials.text, '').trim()
    }
  }
  const notes = (Array.isArray(data.notes) ? data.notes : [])
    .map(function (n) { return asString(n, '').trim() })
    .filter(Boolean)
    .slice(0, 10)
  return { material_text: text, notes: notes }
}

function buildStandardizeQuestionPrompt(documents, planSet, docRoles, question) {
  const docs = trimDocumentsForStandardize(documents)
  const set = planSet && typeof planSet === 'object' ? planSet : {}
  const q = question && typeof question === 'object' ? question : {}
  const qNo = asString(q.question_no, '').trim() || 'Q1'
  const qNoKey = qNo.toUpperCase()
  const total = clampScore(q.total_score)
  const totalText = total ? String(total) + ' 分' : '（未知）'
  const reqs = Array.isArray(q.requirements) ? q.requirements.map(function (r) { return asString(r, '').trim() }).filter(Boolean) : []
  const otherQNos = (Array.isArray(set.question_nos) ? set.question_nos : [])
    .map(function (n) { return asString(n, '').trim() })
    .filter(function (n) { return n && n.toUpperCase() !== qNoKey })
  const system = [
    '你是一个「申论单题答案与采分点整理」助手。用户有一批相关文档（题本、评分标准、参考答案、解析等，文件名与归类已给出）。',
    '现在只需为下面这道题整理：参考答案、解析、命题意图、采分点。题干已由前一步识别，不要改写题干。',
    '目标套别：' + standardizeSetLine(set),
    '本题：' + qNo + ' ' + asString(q.title, '') + '（题型 ' + (asString(q.question_type, '') || '未知') + '；满分 ' + totalText + '；字数上限 ' + (Number(q.word_limit) > 0 ? String(q.word_limit) + ' 字' : '未写明') + '）',
    '',
    '【铁律 · 必须遵守】',
    '1. 只使用文档原文里明确写出的内容，不得编造；不得用 AI 自己生成参考答案或解析——原文没有就填空字符串并在 notes 说明。',
    '   唯一允许 AI 归纳的是「采分点」：当原文有参考答案或解析、但没有逐条评分标准时，才可依据它们归纳（origin=ai_inferred）。',
    '1.5 **文章写作（essay）特别说明**：若原文给的是「档次/档位 + 分数区间」（如一类文 35–40 分、二类文 30–34 分）的档位制，不是累加型赋分要点，则不要硬拆成累加采分点、也不要编造逐条分值：请把每个档位的原文要求完整抄录进 rubric.notes（注明「档位制，非累加」），rules 只保留原文明确写出的分项分值；原文没有分项分值就保持 rules 为空数组，交给管理员人工处理。若原文是分项赋分（立意 X 分、结构 Y 分…），照常逐条输出。',
    '2. 不得猜测或计算分值，不得均分：每条采分点 max_score 只采用原文明确写出的数字（如「（3 分）」「3 分」「（0.5 分）」或评分标准表的分值列）；找不到就填 null。',
    '   - max_score 必须是 JSON 数字（0.5、1、2.5 等，不带「分」字、不要写成字符串 "0.5分"、不要四舍五入成整数）；原文写「0.5 分」「0.5分」就填 0.5。',
    '   - 不得因为该节点分值是小数值（0.5 等）或原文把总述（如「共 2 分」）与各节点分值分开写而漏填 max_score：每个关键词节点旁括注的分值都必须填进该条 max_score。',
    '   - 若采分点合计与题目满分 ' + totalText + ' 不一致，照实保留，不要改任何一条分值，并在 rubric.notes 里说明。',
    '3. 采分点逐条对应原文里的评分标准/赋分要点：group 只能取本题题型允许的评分分组（' +
      (taxonomyGroupsForType(q.question_type).join(' / ') || '内容要点') +
      '；不得自造分组名）、max_score、criterion（可检验的判据，如「出现……即得分」，不要只写形容词）、',
    '   negative_example（负面示例，非空且与 criterion 不同；原文没写就按该要点写出明确反面情形）。',
    '   每条规则 origin 只能填 "source_text"（原文评分标准/赋分要点抽取）或 "ai_inferred"（依据参考答案/解析归纳）；review_status 一律填 "pending"。',
    '3.5 **严格限定归属本题（' + qNo + '）**：本次只整理「' + qNo + '」这道题。文档里往往同时包含整套卷多道题的评分标准/答案/解析——',
    '   只有明确属于本题（题号 ' + qNo + '、与本题题干/材料一致的题目）的评分标准、关键词节点、答案要点才能输出；' +
      (otherQNos.length ? '本套其他题（' + otherQNos.join('、') + '）的评分标准、关键词节点、答案一律不得写入本题 rules。' : '其他题的评分标准、关键词节点、答案一律不得写入本题 rules。'),
    '   每条 rule 必须带 "from_question_no" 字段，填该条来源所属的题号（本题一律填 "' + qNo + '"）；无法确认某条属于本题时不要输出，并在 notes 说明「疑似其他题的节点已忽略」。不得把其他题的「收束/对策」等节点凑进本题。',
    '4. **原文给出了评分标准/赋分要点/关键词节点时，必须完整逐条输出，不得遗漏或合并**：原文列出的每一个采分点、每一个「关键词节点 N」都各自输出为一条 rule（原文写了几条就输出几条；即使超过 10 条也要全部输出，最多 60 条；若原文节点累计超过 60 条才在 notes 说明未输出部分）。',
    '   不得只输出前 10 条，不得为了精简把多个节点合并成一条，不得略去分值小的节点（如 0.5 分）。',
    '   原文没有评分标准、也没有参考答案/解析可依据时，rules 返回空数组；仅在完全没有逐条评分标准、需依据参考答案/解析归纳时，才归并为 3–15 条（origin=ai_inferred）。',
    '   输出前自检：所有 rules.max_score 之和应等于题目满分（原文每项分值逐条采用，不得改写成整数、不得为凑分调整分值）；若因原文缺失或文档截断导致合计小于满分，在 rubric.notes 中明确写出「合计 X 分 / 满分 Y 分，缺原文第几部分/哪些节点」，并在 notes 提醒人工补录。',
    '5. **篇幅上限（必须遵守，防止输出被截断）**：reference_answer 最多 1500 字、analysis 最多 1000 字、intent_note 最多 400 字；超过时在各自上限处截断并在末尾写「……（已截断）」，同时在 notes 注明已截断；rules 逐条输出全部原文采分点（最多 60 条），每条 criterion/negative_example 尽量精简（各 ≤120 字）。',
    '6. 严格精简并保证 JSON 合法闭合：所有字符串值内不得出现未转义的英文双引号 "（引用原文请改用「」），换行写成 \\n，不要有尾随逗号，不要输出解释文字与 markdown 代码块。',
    '',
    '【输出格式】只输出单个 JSON 对象：',
    '{',
    '  "question": {',
    '    "question_no": "' + qNo + '",',
    '    "reference_answer": "原文给出的参考答案/答案要点；没有填空字符串",',
    '    "analysis": "原文给出的解析；没有填空字符串",',
    '    "intent_note": "原文给出的命题意图/批改提示；没有填空字符串",',
    '    "rubric": { "title": "", "source": "source_text | ai_inferred | none", "notes": ["需核对事项"],',
    '      "rules": [ { "code": "K1", "from_question_no": "' + qNo + '", "group": "内容要点", "point_no": "1", "max_score": 3, "criterion": "出现……即得分", "negative_example": "只写……不给分", "tags": [], "note": "", "origin": "source_text | ai_inferred", "review_status": "pending" } ] }',
    '  },',
    '  "notes": ["本题缺项或需核对事项"]',
    '}'
  ].join('\n')
  const user = [
    '已做的文档归类：',
    standardizeRoleLines(docRoles) || '（无）',
    '',
    '本题（' + set.set_label + ' · ' + qNo + '）：',
    otherQNos.length ? '本套其他题号（只作排除用，其评分标准/答案不得写入本题）：' + otherQNos.join('、') : '',
    '题干：' + (asString(q.stem, '').trim() || '（未提供）'),
    '要求：' + (reqs.length ? reqs.map(function (r) { return '- ' + r }).join('\n') : '（未提供）'),
    '',
    '请只为这道题整理参考答案、解析、命题意图与采分点：',
    '',
    standardizeDocsBlocks(docs),
    '',
    '请只输出 JSON。'
  ].join('\n')
  return { system: system, user: user, doc_count: docs.length }
}

function sanitizeStandardizeQuestionDetail(raw, questionType, questionNo) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { detail: null, notes: [] }
  let qRaw = raw.question && typeof raw.question === 'object' && !Array.isArray(raw.question) ? raw.question : raw
  const wantNoRaw = asString(questionNo, '').trim().toUpperCase().replace(/\s+/g, '')
  const wantNo = /^\d+$/.test(wantNoRaw) ? 'Q' + wantNoRaw : wantNoRaw
  const notes = (Array.isArray(raw.notes) ? raw.notes : []).map(function (n) { return asString(n, '').trim() }).filter(Boolean)

  // 归属过滤：模型明确标注 from_question_no 为其他题（如 Q3 / 3）的规则不得进入本题；
  // 只过滤能明确判定为「题号」且与本题不同的，无法判定的沿用原规则并留给人工核对。
  const rubricRaw = qRaw && typeof qRaw.rubric === 'object' && !Array.isArray(qRaw.rubric) ? qRaw.rubric : null
  if (wantNo && rubricRaw && Array.isArray(rubricRaw.rules)) {
    const kept = []
    const dropped = []
    rubricRaw.rules.forEach(function (rule) {
      const r = rule && typeof rule === 'object' ? rule : {}
      const fromRaw = asString(
        r.from_question_no !== undefined ? r.from_question_no : (r.question_no !== undefined ? r.question_no : r.source_question_no),
        ''
      ).trim().toUpperCase().replace(/\s+/g, '')
      let from = ''
      if (/^Q\d+$/.test(fromRaw)) from = fromRaw
      else if (/^\d+$/.test(fromRaw)) from = 'Q' + fromRaw
      if (from && from !== wantNo) {
        dropped.push(from)
        return
      }
      kept.push(rule)
    })
    if (dropped.length) {
      const uniq = dropped.filter(function (v, i) { return dropped.indexOf(v) === i })
      if (!kept.length) {
        // 全部规则都被标成其他题：很可能是模型把本题题号标错，不能把整题采分点清空；
        // 保留全部规则并给出明确提示，交由人工核对归属（宁可多提示，不可丢采分点）。
        const keepNote =
          '本题全部 ' +
          dropped.length +
          ' 条规则的来源题号被标为其他题（' +
          uniq.join('、') +
          '），已保留全部规则供人工核对，请确认是否属于本题'
        notes.push(keepNote)
        qRaw = Object.assign({}, qRaw, {
          rubric: Object.assign({}, rubricRaw, {
            notes: (Array.isArray(rubricRaw.notes) ? rubricRaw.notes : []).concat([keepNote]).slice(0, 20)
          })
        })
      } else {
        qRaw = Object.assign({}, qRaw, {
          rubric: Object.assign({}, rubricRaw, { rules: kept })
        })
        notes.push('已忽略 ' + dropped.length + ' 条来源标注为其他题（' + uniq.join('、') + '）的采分点，请核对本题评分标准')
      }
    }
  }

  const wrapped = sanitizeStandardizedResult({
    packs: [{ questions: [Object.assign({ question_type: questionType, question_no: wantNo || undefined }, qRaw)] }],
    notes: notes
  })
  const p = wrapped.packs[0]
  const q = p ? p.questions[0] : null
  if (!q) return { detail: null, notes: wrapped.notes }
  const detail = {
    question_no: wantNo || q.question_no,
    reference_answer: q.reference_answer,
    analysis: q.analysis,
    intent_note: q.intent_note,
    rubric: {
      title: q.rubric.title,
      source: q.rubric.source,
      notes: q.rubric.notes,
      rules: q.rubric.rules.map(function (rule) {
        const out = Object.assign({}, rule)
        delete out.from_question_no
        return out
      })
    }
  }
  return { detail: detail, notes: wrapped.notes }
}

module.exports = {
  MAX_SOURCE_CHARS: MAX_SOURCE_CHARS,
  MAX_QUESTIONS: MAX_QUESTIONS,
  MAX_STANDARDIZE_DOCS: MAX_STANDARDIZE_DOCS,
  MAX_STANDARDIZE_TOTAL_CHARS: MAX_STANDARDIZE_TOTAL_CHARS,
  sanitizeStructuredPaper: sanitizeStructuredPaper,
  buildComposePrompt: buildComposePrompt,
  sanitizeComposedResult: sanitizeComposedResult,
  buildRubricInferPrompt: buildRubricInferPrompt,
  sanitizeInferredRubric: sanitizeInferredRubric,
  trimDocumentsForStandardize: trimDocumentsForStandardize,
  buildStandardizePrompt: buildStandardizePrompt,
  sanitizeStandardizedResult: sanitizeStandardizedResult,
  buildStandardizePlanPrompt: buildStandardizePlanPrompt,
  sanitizeStandardizePlan: sanitizeStandardizePlan,
  buildStandardizeOutlinePrompt: buildStandardizeOutlinePrompt,
  sanitizeStandardizeOutline: sanitizeStandardizeOutline,
  wordLimitUpperFromText: wordLimitUpperFromText,
  buildStandardizeMaterialPrompt: buildStandardizeMaterialPrompt,
  sanitizeStandardizeMaterial: sanitizeStandardizeMaterial,
  buildStandardizeQuestionPrompt: buildStandardizeQuestionPrompt,
  sanitizeStandardizeQuestionDetail: sanitizeStandardizeQuestionDetail,
  isNoisePaperTitle: isNoisePaperTitle,
  sanitizePaperTitle: sanitizePaperTitle,
  deriveTitleFromFile: deriveTitleFromFile,
  derivePaperMetaFromTitle: derivePaperMetaFromTitle,
  taxonomyGroupsForType: taxonomyGroupsForType,
  taxonomyDefaultGroup: taxonomyDefaultGroup,
  normalizeRuleGroup: normalizeRuleGroup,
  taxonomyPromptGuide: taxonomyPromptGuide,
  sanitizeTaxonomyProfile: sanitizeTaxonomyProfile
}
