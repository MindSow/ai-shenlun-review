/**
 * 标准试卷包（`shenlun.paper/1`）：
 * 非标准化原件（解析册 PDF / Word / 乱格式文本）清洗后的**标准中间文件**，
 * 也是「清洗 → 人工校对 → 入库」之间的唯一契约。
 *
 * 设计：
 * - 以「题块」为单位：一道题 = 题干/要求/分值/字数 + 参考答案/解析 + 本题采分点（逐条规则）+ 来源；
 *   不要求先凑齐「整套卷才允许存在」——按题清洗，成套只是分组；
 * - 每一条采分点规则带 `origin`（source_text 原文抽取 / ai_inferred AI 归纳）与
 *   `review_status`（pending 待人工确认 / confirmed 已确认）：AI 归纳必须人工确认；
 * - `validatePaperPack` 不猜分值、不编题干；缺什么就列成 issues（带 blocking 标记），
 *   `readyForImport` 只有在校验齐全且所有规则已确认时才为 true；
 * - 导出：JSON 标准包（可再导入）+ Markdown 校对稿（便于人在 Word / 评审里批注）。
 *
 * 本模块纯浏览器/Node 共用（不依赖 node:*）。
 */
import { QUESTION_TYPES, QUESTION_TYPE_LABEL } from '../../lib/constants.js'
import { buildAssignedRubric, sha256Hex } from '../rubric/rubricTemplate.js'
import {
  getSubtypeMeta,
  TAXONOMY_ELEMENT_CODES,
  TAXONOMY_SCOPE_CODES
} from '../rubric/taxonomy.js'
import { normalizeRuleCode } from '../../lib/ruleCode.js'

export const PACK_SCHEMA = 'shenlun.paper/1'

export const PACK_ORIGIN = Object.freeze({
  SOURCE: 'source_text',
  AI: 'ai_inferred',
  MANUAL: 'manual'
})

export const PACK_REVIEW_STATUS = Object.freeze({
  PENDING: 'pending',
  CONFIRMED: 'confirmed'
})

export const PACK_CODES = Object.freeze({
  SCHEMA_INVALID: 'SCHEMA_INVALID',
  PAPER_TITLE_MISSING: 'PAPER_TITLE_MISSING',
  NO_QUESTIONS: 'NO_QUESTIONS',
  MATERIAL_MISSING: 'MATERIAL_MISSING',
  QUESTION_NO_DUPLICATED: 'QUESTION_NO_DUPLICATED',
  QUESTION_STEM_MISSING: 'QUESTION_STEM_MISSING',
  QUESTION_SCORE_MISSING: 'QUESTION_SCORE_MISSING',
  QUESTION_TYPE_INVALID: 'QUESTION_TYPE_INVALID',
  WORD_LIMIT_MISSING: 'WORD_LIMIT_MISSING',
  RUBRIC_MISSING: 'RUBRIC_MISSING',
  RUBRIC_RULE_SCORE_INVALID: 'RUBRIC_RULE_SCORE_INVALID',
  RUBRIC_CRITERION_MISSING: 'RUBRIC_CRITERION_MISSING',
  RUBRIC_NEGATIVE_EXAMPLE_MISSING: 'RUBRIC_NEGATIVE_EXAMPLE_MISSING',
  RUBRIC_RULE_CODE_DUPLICATED: 'RUBRIC_RULE_CODE_DUPLICATED',
  RUBRIC_SCORE_NOT_CLOSED: 'RUBRIC_SCORE_NOT_CLOSED',
  RUBRIC_PENDING_CONFIRM: 'RUBRIC_PENDING_CONFIRM',
  QUESTION_SCORE_INFERRED: 'QUESTION_SCORE_INFERRED',
  QUESTION_TYPE_INFERRED: 'QUESTION_TYPE_INFERRED',
  WORD_LIMIT_INFERRED: 'WORD_LIMIT_INFERRED'
})

const TYPE_VALUES = Object.values(QUESTION_TYPES)

function str(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function num(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function round3(value) {
  return Math.round(Number(value) * 1000) / 1000
}

function compact(value) {
  return str(value).replace(/\s+/g, '')
}

/* ------------------------------------------------------------------ */
/* 构造与归一                                                           */
/* ------------------------------------------------------------------ */

export function emptyPackRule(index) {
  return {
    code: 'K' + (index + 1),
    group: '内容要点',
    point_no: String(index + 1),
    max_score: null,
    criterion: '',
    negative_example: '',
    negative_example_origin: 'none',
    tags: [],
    note: '',
    origin: PACK_ORIGIN.MANUAL,
    review_status: PACK_REVIEW_STATUS.PENDING
  }
}

export function emptyPackQuestion(index) {
  return {
    question_no: 'Q' + (index + 1),
    title: '',
    question_type: QUESTION_TYPES.SUMMARY,
    subtype: '',
    elements: [],
    material_scope: '',
    context: {},
    total_score: null,
    word_limit: null,
    stem: '',
    requirements: [],
    reference_answer: '',
    analysis: '',
    intent_note: '',
    source: { file: '', page: null, raw_excerpt: '' },
    rubric: {
      title: '第 ' + (index + 1) + ' 题采分点',
      source: 'none',
      notes: [],
      rules: []
    }
  }
}

export function emptyPack(meta = {}) {
  const source = meta.source && typeof meta.source === 'object' ? meta.source : {}
  const sourceFile = str(meta.file || meta.source && meta.source.file || source.file).trim()
  const packId = 'PACK-' + sha256Hex([sourceFile, str(meta.set_label), str(meta.now)].join('|')).slice(0, 12)
  return {
    schema: PACK_SCHEMA,
    pack_id: packId,
    set_label: str(meta.set_label).trim(),
    generated_at: str(meta.now) || new Date().toISOString(),
    source: {
      file: sourceFile,
      format: str(meta.format || source.format).trim(),
      cleaned_by: str(meta.cleaned_by || 'rules').trim()
    },
    paper: {
      title: str(meta.title).trim(),
      year: str(meta.year).trim(),
      province: str(meta.province).trim(),
      exam_type: str(meta.exam_type).trim(),
      source: str(meta.paper_source || sourceFile).trim(),
      material_text: str(meta.material_text)
    },
    materials: [],
    questions: []
  }
}

/** 标准类目档案收敛：子类必须与题型匹配，要素/范围/应用文四要素按枚举过滤 */
export function sanitizePackTaxonomyProfile(q) {
  const data = q && typeof q === 'object' ? q : {}
  const typeRaw = str(data.question_type).trim().toLowerCase()
  const questionType = TYPE_VALUES.includes(typeRaw) ? typeRaw : ''
  const subtypeRaw = str(data.subtype).trim().toLowerCase()
  const subMeta = getSubtypeMeta(subtypeRaw)
  const subtype = subMeta && (!questionType || subMeta.question_type === questionType) ? subMeta.code : ''
  const elements = (Array.isArray(data.elements) ? data.elements : [])
    .map((x) => str(x).trim().toLowerCase())
    .filter((code, idx, list) => TAXONOMY_ELEMENT_CODES.includes(code) && list.indexOf(code) === idx)
    .slice(0, 6)
  const scopeRaw = str(data.material_scope).trim().toLowerCase()
  const materialScope = TAXONOMY_SCOPE_CODES.includes(scopeRaw) ? scopeRaw : ''
  const ctxRaw = data.context && typeof data.context === 'object' && !Array.isArray(data.context) ? data.context : {}
  const context = {}
  for (const key of ['doc_type', 'identity', 'audience', 'purpose']) {
    const value = str(ctxRaw[key]).trim().slice(0, 200)
    if (value) context[key] = value
  }
  return {
    question_type: questionType || (subMeta ? subMeta.question_type : ''),
    subtype,
    elements,
    material_scope: materialScope,
    context
  }
}

/** 把可能不完整的包归一（不猜字段，只保证结构可读） */
export function normalizePaperPack(raw) {
  const data = raw && typeof raw === 'object' ? raw : {}
  const paperRaw = data.paper && typeof data.paper === 'object' ? data.paper : {}
  const questionsRaw = Array.isArray(data.questions) ? data.questions : []
  return {
    schema: PACK_SCHEMA,
    pack_id: str(data.pack_id).trim() || 'PACK-' + sha256Hex(JSON.stringify(data)).slice(0, 12),
    set_label: str(data.set_label).trim(),
    generated_at: str(data.generated_at),
    source: {
      file: str(data.source && data.source.file).trim(),
      format: str(data.source && data.source.format).trim(),
      cleaned_by: str(data.source && data.source.cleaned_by).trim()
    },
    paper: {
      title: str(paperRaw.title).trim(),
      year: str(paperRaw.year).trim(),
      province: str(paperRaw.province).trim(),
      exam_type: str(paperRaw.exam_type).trim(),
      source: str(paperRaw.source).trim(),
      material_text: str(paperRaw.material_text)
    },
    materials: (Array.isArray(data.materials) ? data.materials : []).map((m, i) => ({
      id: str(m && m.id).trim() || 'M' + (i + 1),
      title: str(m && m.title).trim() || '材料 ' + (i + 1),
      text: str(m && m.text)
    })),
    questions: questionsRaw.map((qRaw, qIndex) => {
      const q = qRaw && typeof qRaw === 'object' ? qRaw : {}
      const rubricRaw = q.rubric && typeof q.rubric === 'object' ? q.rubric : {}
      const rulesRaw = Array.isArray(rubricRaw.rules) ? rubricRaw.rules : []
      const profile = sanitizePackTaxonomyProfile(q)
      return {
        question_no: str(q.question_no).trim() || 'Q' + (qIndex + 1),
        title: str(q.title).trim(),
        question_type: TYPE_VALUES.includes(profile.question_type)
          ? profile.question_type
          : QUESTION_TYPES.SUMMARY,
        subtype: profile.subtype,
        elements: profile.elements,
        material_scope: profile.material_scope,
        context: profile.context,
        total_score: num(q.total_score),
        word_limit: num(q.word_limit),
        stem: str(q.stem).trim(),
        requirements: (Array.isArray(q.requirements) ? q.requirements : []).map((r) => str(r).trim()).filter(Boolean),
        reference_answer: str(q.reference_answer).trim(),
        analysis: str(q.analysis).trim(),
        intent_note: str(q.intent_note).trim(),
        source: {
          file: str(q.source && q.source.file).trim(),
          page: num(q.source && q.source.page),
          raw_excerpt: str(q.source && q.source.raw_excerpt)
        },
        inferred: {
          score: Boolean(q.inferred && q.inferred.score),
          type: Boolean(q.inferred && q.inferred.type),
          word_limit: Boolean(q.inferred && q.inferred.word_limit)
        },
        rubric: {
          title: str(rubricRaw.title).trim(),
          source: str(rubricRaw.source).trim() || 'none',
          notes: (Array.isArray(rubricRaw.notes) ? rubricRaw.notes : []).map((n) => str(n).trim()).filter(Boolean),
          rules: rulesRaw.map((rRaw, rIndex) => {
            const r = rRaw && typeof rRaw === 'object' ? rRaw : {}
            return {
              code: str(r.code).trim() || 'K' + (rIndex + 1),
              group: str(r.group).trim() || '内容要点',
              point_no: str(r.point_no).trim() || String(rIndex + 1),
              max_score: num(r.max_score),
              criterion: str(r.criterion).trim(),
              negative_example: str(r.negative_example).trim(),
              negative_example_origin: str(r.negative_example_origin).trim() || 'none',
              tags: (Array.isArray(r.tags) ? r.tags : []).map((t) => str(t).trim()).filter(Boolean),
              note: str(r.note).trim(),
              origin: [PACK_ORIGIN.SOURCE, PACK_ORIGIN.AI, PACK_ORIGIN.MANUAL].includes(str(r.origin).trim())
                ? str(r.origin).trim()
                : PACK_ORIGIN.MANUAL,
              review_status:
                str(r.review_status).trim() === PACK_REVIEW_STATUS.CONFIRMED
                  ? PACK_REVIEW_STATUS.CONFIRMED
                  : PACK_REVIEW_STATUS.PENDING
            }
          })
        }
      }
    })
  }
}

/* ------------------------------------------------------------------ */
/* 校验（不猜、不编；列出缺什么）                                       */
/* ------------------------------------------------------------------ */

export function rubricSum(question) {
  const rules = (question && question.rubric && question.rubric.rules) || []
  let sum = 0
  let valid = true
  rules.forEach((r) => {
    const n = num(r && r.max_score)
    if (n !== null && n > 0) sum += n
    else valid = false
  })
  return { sum: round3(sum), allValid: valid, count: rules.length }
}

/**
 * @param {object} pack
 * @returns {{
 *   schemaOk:boolean, ok:boolean, readyForImport:boolean,
 *   issues:Array<{code:string, blocking:boolean, severity:'error'|'warn', question_no?:string, rule_code?:string, message:string}>,
 *   blockingIssues:object[], warningIssues:object[], stats:object
 * }}
 */
export function validatePaperPack(pack) {
  const issues = []
  const push = (item) => issues.push(item)
  const data = pack && typeof pack === 'object' ? pack : null
  if (!data || data.schema !== PACK_SCHEMA) {
    push({
      code: PACK_CODES.SCHEMA_INVALID,
      blocking: true,
      severity: 'error',
      message: `不是标准试卷包（schema 必须是 ${PACK_SCHEMA}）`
    })
    return {
      schemaOk: false,
      ok: false,
      readyForImport: false,
      issues: issues,
      blockingIssues: issues.slice(),
      warningIssues: [],
      stats: { questions: 0, rules: 0, extractedRules: 0, aiRules: 0, pendingRules: 0, materials: 0, materialChars: 0 }
    }
  }

  const paper = data.paper && typeof data.paper === 'object' ? data.paper : {}
  const questions = Array.isArray(data.questions) ? data.questions : []
  if (!str(paper.title).trim()) {
    push({
      code: PACK_CODES.PAPER_TITLE_MISSING,
      blocking: true,
      severity: 'error',
      message: '缺少试卷标题（在顶部填写即可，不拦清洗）'
    })
  }
  if (!questions.length) {
    push({
      code: PACK_CODES.NO_QUESTIONS,
      blocking: true,
      severity: 'error',
      message: '还没有任何题块：可在下方「添加题目」手工补录'
    })
  }
  const materialText = str(paper.material_text).trim()
  const materials = Array.isArray(data.materials) ? data.materials : []
  if (!materialText && !materials.some((m) => str(m && m.text).trim())) {
    push({
      code: PACK_CODES.MATERIAL_MISSING,
      blocking: false,
      severity: 'warn',
      message: '没有识别到给定资料（不拦清洗；入库前可在顶部补填，或导入后到试卷详情补录）'
    })
  }

  const seenNo = {}
  let totalRules = 0
  let extractedRules = 0
  let aiRules = 0
  let pendingRules = 0

  questions.forEach((qRaw, qIndex) => {
    const q = qRaw && typeof qRaw === 'object' ? qRaw : {}
    const qNo = str(q.question_no).trim() || 'Q' + (qIndex + 1)
    const noKey = qNo.toUpperCase()
    if (seenNo[noKey]) {
      push({
        code: PACK_CODES.QUESTION_NO_DUPLICATED,
        blocking: false,
        severity: 'warn',
        question_no: qNo,
        message: `${qNo} 在同一份标准包里重复出现（可能混入了多套卷/解析册），请核对题号或拆成多份`
      })
    }
    seenNo[noKey] = true

    if (!str(q.stem).trim()) {
      push({
        code: PACK_CODES.QUESTION_STEM_MISSING,
        blocking: true,
        severity: 'error',
        question_no: qNo,
        message: `${qNo} 缺少题干（在「题干」里填写，或回到原件补录）`
      })
    }
    const totalScore = num(q.total_score)
    if (!(totalScore > 0)) {
      push({
        code: PACK_CODES.QUESTION_SCORE_MISSING,
        blocking: true,
        severity: 'error',
        question_no: qNo,
        message: `${qNo} 缺少明确分值（原文没写或没识别出来；不猜、不自动均分，请填写满分）`
      })
    }
    const type = str(q.question_type).trim()
    if (!TYPE_VALUES.includes(type)) {
      push({
        code: PACK_CODES.QUESTION_TYPE_INVALID,
        blocking: true,
        severity: 'error',
        question_no: qNo,
        message: `${qNo} 题型不合法：${type || '（空）'}`
      })
    }
    if (!(num(q.word_limit) > 0)) {
      push({
        code: PACK_CODES.WORD_LIMIT_MISSING,
        blocking: false,
        severity: 'warn',
        question_no: qNo,
        message: `${qNo} 没识别到字数上限（可留空；需要时补填）`
      })
    }
    const inferred = q.inferred && typeof q.inferred === 'object' ? q.inferred : {}
    if (inferred.score) {
      push({
        code: PACK_CODES.QUESTION_SCORE_INFERRED,
        blocking: false,
        severity: 'warn',
        question_no: qNo,
        message: `${qNo} 分值是从题干/要求里原文写出的数字读取的，请核对`
      })
    }
    if (inferred.type) {
      push({
        code: PACK_CODES.QUESTION_TYPE_INFERRED,
        blocking: false,
        severity: 'warn',
        question_no: qNo,
        message: `${qNo} 题型是按标题/题干用词推断的，请核对`
      })
    }
    if (inferred.word_limit) {
      push({
        code: PACK_CODES.WORD_LIMIT_INFERRED,
        blocking: false,
        severity: 'warn',
        question_no: qNo,
        message: `${qNo} 字数上限是从题干/要求里读取的，请核对`
      })
    }

    const rubric = q.rubric && typeof q.rubric === 'object' ? q.rubric : {}
    const rules = Array.isArray(rubric.rules) ? rubric.rules : []
    totalRules += rules.length
    if (!rules.length) {
      push({
        code: PACK_CODES.RUBRIC_MISSING,
        blocking: true,
        severity: 'error',
        question_no: qNo,
        message: `${qNo} 还没有采分点：请从原件「评分标准」里核对/补录，或点「AI 归纳采分点（标待确认）」后逐条确认`
      })
    }

    const codeSeen = {}
    let rulesSum = 0
    let rulesAllValid = true
    rules.forEach((rRaw, rIndex) => {
      const r = rRaw && typeof rRaw === 'object' ? rRaw : {}
      const code = str(r.code).trim() || 'K' + (rIndex + 1)
      const normalizedCode = normalizeRuleCode(code)
      if (codeSeen[normalizedCode]) {
        push({
          code: PACK_CODES.RUBRIC_RULE_CODE_DUPLICATED,
          blocking: true,
          severity: 'error',
          question_no: qNo,
          rule_code: code,
          message: `${qNo} 采分点编号重复：${code}`
        })
      }
      codeSeen[normalizedCode] = true
      const score = num(r.max_score)
      if (!(score > 0)) {
        rulesAllValid = false
        push({
          code: PACK_CODES.RUBRIC_RULE_SCORE_INVALID,
          blocking: true,
          severity: 'error',
          question_no: qNo,
          rule_code: code,
          message: `${qNo} ${code} 分值无效（必须大于 0；不猜、不均分）`
        })
      } else {
        rulesSum += score
      }
      if (!str(r.criterion).trim()) {
        push({
          code: PACK_CODES.RUBRIC_CRITERION_MISSING,
          blocking: true,
          severity: 'error',
          question_no: qNo,
          rule_code: code,
          message: `${qNo} ${code} 判据为空（必须写成可检验的条件，如「出现……即得分」）`
        })
      }
      if (!str(r.negative_example).trim()) {
        push({
          code: PACK_CODES.RUBRIC_NEGATIVE_EXAMPLE_MISSING,
          blocking: true,
          severity: 'error',
          question_no: qNo,
          rule_code: code,
          message: `${qNo} ${code} 缺少负面示例（写出「什么样不给分」）`
        })
      }
      const origin = str(r.origin).trim()
      if (origin === PACK_ORIGIN.SOURCE) extractedRules += 1
      if (origin === PACK_ORIGIN.AI) aiRules += 1
      if (str(r.review_status).trim() !== PACK_REVIEW_STATUS.CONFIRMED) {
        pendingRules += 1
        push({
          code: PACK_CODES.RUBRIC_PENDING_CONFIRM,
          blocking: true,
          severity: 'warn',
          question_no: qNo,
          rule_code: code,
          message:
            origin === PACK_ORIGIN.AI
              ? `${qNo} ${code} 是 AI 归纳的采分点，尚未人工确认`
              : `${qNo} ${code} 来自原文抽取，尚未人工核对确认`
        })
      }
    })

    if (rulesAllValid && rules.length && totalScore > 0 && Math.abs(round3(rulesSum) - round3(totalScore)) > 1e-6) {
      push({
        code: PACK_CODES.RUBRIC_SCORE_NOT_CLOSED,
        blocking: true,
        severity: 'error',
        question_no: qNo,
        message: `${qNo} 采分点合计 ${round3(rulesSum)} 分，与题目满分 ${round3(totalScore)} 分不一致（必须闭合，不自动均分）`
      })
    }
  })

  const blockingIssues = issues.filter((item) => item.blocking)
  const warningIssues = issues.filter((item) => !item.blocking)
  // materials 与 paper.material_text 常存的是同一份材料：有分段时只按分段统计，避免翻倍
  const materialChars = materials.some((m) => str(m && m.text).trim())
    ? materials.reduce((acc, m) => acc + str(m && m.text).length, 0)
    : materialText.length
  return {
    schemaOk: true,
    ok: true,
    readyForImport: blockingIssues.length === 0,
    issues: issues,
    blockingIssues: blockingIssues,
    warningIssues: warningIssues,
    stats: {
      questions: questions.length,
      rules: totalRules,
      extractedRules: extractedRules,
      aiRules: aiRules,
      pendingRules: pendingRules,
      materials: materials.length,
      materialChars: materialChars
    }
  }
}

/* ------------------------------------------------------------------ */
/* 编辑辅助（纯函数，返回新包；供页面调用与测试）                        */
/* ------------------------------------------------------------------ */

function mapQuestion(pack, qIndex, updater) {
  const next = normalizePaperPack(pack)
  if (!next.questions[qIndex]) return next
  next.questions[qIndex] = updater(next.questions[qIndex]) || next.questions[qIndex]
  return next
}

export function updatePackPaper(pack, field, value) {
  const next = normalizePaperPack(pack)
  if (!Object.prototype.hasOwnProperty.call(next.paper, field)) return next
  next.paper[field] = str(value)
  return next
}

/** 直接设置整套给定资料（清空分段列表，避免两处不一致） */
export function setPackMaterialText(pack, text) {
  const next = normalizePaperPack(pack)
  next.paper.material_text = str(text)
  next.materials = []
  return next
}

export function addPackQuestion(pack, question) {
  const next = normalizePaperPack(pack)
  const base = question && typeof question === 'object' ? question : emptyPackQuestion(next.questions.length)
  next.questions.push(normalizePaperPack(Object.assign({}, next, { questions: [base] })).questions[0])
  return next
}

export function removePackQuestion(pack, qIndex) {
  const next = normalizePaperPack(pack)
  next.questions = next.questions.filter((_, i) => i !== qIndex)
  return next
}

export function updatePackQuestion(pack, qIndex, field, value) {
  const allowed = ['question_no', 'title', 'question_type', 'stem', 'reference_answer', 'analysis', 'intent_note']
  return mapQuestion(pack, qIndex, (q) => {
    if (allowed.includes(field)) q[field] = str(value)
    // 题型变化时清空旧的子类/要素/材料范围档案，避免把旧题型的子类留在新题型上（下次 normalize 才清已太迟）
    if (field === 'question_type') {
      q.subtype = ''
      q.elements = []
      q.material_scope = ''
      q.context = {}
    }
    if (field === 'total_score' || field === 'word_limit') q[field] = num(value)
    return q
  })
}

export function updatePackQuestionRequirements(pack, qIndex, text) {
  return mapQuestion(pack, qIndex, (q) => {
    q.requirements = str(text)
      .split('\n')
      .map((line) => line.replace(/^[\s\-•·*]+/, '').trim())
      .filter(Boolean)
    return q
  })
}

export function requirementsToText(question) {
  const reqs = question && Array.isArray(question.requirements) ? question.requirements : []
  return reqs.join('\n')
}

export function updatePackRule(pack, qIndex, rIndex, field, value) {
  return mapQuestion(pack, qIndex, (q) => {
    const rules = Array.isArray(q.rubric.rules) ? q.rubric.rules : []
    if (!rules[rIndex]) return q
    const rule = rules[rIndex]
    if (field === 'max_score') {
      rule.max_score = num(value)
      rule.review_status = PACK_REVIEW_STATUS.PENDING
    }
    else if (field === 'tags_text') {
      rule.tags = str(value)
        .split(/[、,，;；\s]+/)
        .map((t) => t.trim())
        .filter(Boolean)
    } else if (['code', 'group', 'point_no', 'criterion', 'negative_example', 'note'].includes(field)) {
      rule[field] = str(value)
      if (field === 'negative_example' && str(value).trim()) rule.negative_example_origin = 'manual'
      // 改动判据/编号/分组/分值等评分依据后，必须重新人工确认（不能沿用旧的「已确认」直接入库）
      if (['code', 'group', 'point_no', 'criterion', 'negative_example'].includes(field)) {
        rule.review_status = PACK_REVIEW_STATUS.PENDING
      }
    } else if (field === 'origin' || field === 'review_status' || field === 'negative_example_origin') {
      rule[field] = str(value)
    }
    q.rubric.rules = rules
    return q
  })
}

export function addPackRule(pack, qIndex) {
  return mapQuestion(pack, qIndex, (q) => {
    const rules = Array.isArray(q.rubric.rules) ? q.rubric.rules : []
    rules.push(emptyPackRule(rules.length))
    q.rubric.rules = rules
    q.rubric.source = q.rubric.source === 'none' ? 'manual' : q.rubric.source
    return q
  })
}

export function removePackRule(pack, qIndex, rIndex) {
  return mapQuestion(pack, qIndex, (q) => {
    q.rubric.rules = (q.rubric.rules || []).filter((_, i) => i !== rIndex)
    return q
  })
}

export function updatePackRubricMeta(pack, qIndex, field, value) {
  return mapQuestion(pack, qIndex, (q) => {
    if (field === 'title') q.rubric.title = str(value)
    return q
  })
}

/** 核对确认该题全部采分点（AI 归纳的也必须经此步骤才入库） */
export function confirmPackQuestionRules(pack, qIndex) {
  return mapQuestion(pack, qIndex, (q) => {
    q.rubric.rules = (q.rubric.rules || []).map((r) =>
      Object.assign({}, r, { review_status: PACK_REVIEW_STATUS.CONFIRMED })
    )
    return q
  })
}

export function confirmPackAllRules(pack) {
  let next = normalizePaperPack(pack)
  next.questions.forEach((_, i) => {
    next = confirmPackQuestionRules(next, i)
  })
  return next
}

/**
 * 单题视角的校验（用于「按题清洗、按题入库」）：
 * 只看该题自己的缺项/待确认/分值闭合，外加试卷标题。
 * @returns {{ blocking:object[], warnings:object[], ready:boolean }}
 */
export function questionIssues(pack, qIndex) {
  const data = normalizePaperPack(pack)
  const question = data.questions[qIndex]
  if (!question) return { blocking: [], warnings: [], ready: false }
  const subset = normalizePaperPack(Object.assign({}, data, { questions: [question] }))
  const report = validatePaperPack(subset)
  const own = (item) => item.question_no === question.question_no || !item.question_no
  return {
    blocking: report.blockingIssues.filter(own),
    warnings: report.warningIssues.filter(own),
    ready: report.blockingIssues.filter(own).length === 0
  }
}

/**
 * 题面是否已齐全、只差采分点（缺采分点 / 待确认 / 未闭合等 RUBRIC_* 阻塞）：
 * 这类题可以先建为正式题目（暂不绑定采分点），之后在试卷详情逐题导入采分点。
 * 返回这些仅剩采分点相关的阻塞项；题面也缺项（或本来就可入库）时返回空数组。
 */
export function rubricOnlyBlocking(issues) {
  const blocking = issues && Array.isArray(issues.blocking) ? issues.blocking : []
  if (!blocking.length) return []
  const rubricOnly = blocking.every((item) => /^RUBRIC_/.test(str(item && item.code)))
  return rubricOnly ? blocking : []
}

/**
 * 应用后端 AI 归纳的采分点（标 origin=ai_inferred、review_status=pending，绝不自动确认）。
 * @param {object} pack
 * @param {number} qIndex
 * @param {{rules:object[], notes?:string[], model?:string}} aiResult
 */
export function applyAiRules(pack, qIndex, aiResult) {
  const result = aiResult && typeof aiResult === 'object' ? aiResult : {}
  const rulesRaw = Array.isArray(result.rules) ? result.rules : []
  return mapQuestion(pack, qIndex, (q) => {
    const existing = Array.isArray(q.rubric.rules) ? q.rubric.rules : []
    const startLen = existing.length
    const mapped = rulesRaw.map((rRaw, i) => {
      const r = rRaw && typeof rRaw === 'object' ? rRaw : {}
      return {
        code: 'A' + (startLen + i + 1),
        group: str(r.group).trim() || '内容要点',
        point_no: str(r.point_no).trim() || String(startLen + i + 1),
        max_score: num(r.max_score),
        criterion: str(r.criterion).trim(),
        negative_example: str(r.negative_example).trim(),
        negative_example_origin: 'ai_inferred',
        tags: (Array.isArray(r.tags) ? r.tags : []).map((t) => str(t).trim()).filter(Boolean),
        note: str(r.note).trim() || 'AI 归纳，待人工确认',
        origin: PACK_ORIGIN.AI,
        review_status: PACK_REVIEW_STATUS.PENDING
      }
    })
    q.rubric.rules = existing.concat(mapped)
    q.rubric.source = existing.length ? q.rubric.source : 'ai'
    q.rubric.notes = (Array.isArray(result.notes) ? result.notes : [])
      .map((n) => str(n).trim())
      .filter(Boolean)
      .concat(result.model ? ['AI 模型：' + result.model] : [])
    return q
  })
}

/* ------------------------------------------------------------------ */
/* 入库前准备：标准包 → buildAssignedRubric / 题目数据                   */
/* ------------------------------------------------------------------ */

export function rubricFromPackQuestion(pack, qIndex, meta) {
  const data = normalizePaperPack(pack)
  const q = data.questions[qIndex]
  if (!q) return { passed: false, violations: [{ code: 'BAD_ARGUMENT', message: '题目不存在' }], rubric: null }
  const rules = (q.rubric.rules || []).map((r) => ({
    code: str(r.code).trim() || 'K1',
    group: str(r.group).trim() || '内容要点',
    point_no: str(r.point_no).trim(),
    max_score: num(r.max_score),
    criterion: str(r.criterion).trim(),
    negative_example: str(r.negative_example).trim(),
    tags: r.tags || [],
    note: str(r.note).trim()
  }))
  const built = buildAssignedRubric({
    rubric: {
      rubric_id: str(meta && meta.rubric_id).trim(),
      version: Number(meta && meta.version),
      title: str(q.rubric.title).trim() || q.title + '采分点',
      question_type: q.question_type,
      total_score: num(q.total_score)
    },
    rules: rules
  })
  if (built.passed && built.rubric) {
    built.rubric.source = {
      file: data.source.file,
      pack_id: data.pack_id,
      kind: 'pack_clean',
      total_score_inferred: false
    }
  }
  return built
}

export function questionPayloadFromPack(pack, qIndex) {
  const data = normalizePaperPack(pack)
  const q = data.questions[qIndex] || emptyPackQuestion(qIndex)
  return {
    question_no: str(q.question_no).trim(),
    title: str(q.title).trim(),
    question_type: str(q.question_type).trim(),
    subtype: str(q.subtype).trim(),
    elements: Array.isArray(q.elements) ? q.elements : [],
    material_scope: str(q.material_scope).trim(),
    context: q.context && typeof q.context === 'object' ? q.context : {},
    total_score: num(q.total_score),
    word_limit: num(q.word_limit),
    stem: str(q.stem).trim(),
    requirements: q.requirements || [],
    reference_answer: str(q.reference_answer).trim(),
    intent_note: str(q.intent_note).trim() || str(q.analysis).trim()
  }
}

export function paperPayloadFromPack(pack) {
  const data = normalizePaperPack(pack)
  return {
    title: data.paper.title,
    year: data.paper.year,
    province: data.paper.province,
    exam_type: data.paper.exam_type,
    source: data.paper.source,
    material_text: data.paper.material_text
  }
}

/**
 * 从「试卷库 → 试卷详情」已保存的数据重建标准包（供导出 JSON 标准包 / Markdown 校对稿）。
 *
 * - 只导出正式入库题目（pending_import 草稿不包含）；
 * - 采分点规则来自绑定的采分点版本（rubricsByKey 的键为 `${rubric_id}@v${version}`），
 *   题目未绑定或版本缺失时规则为空，由校验在导出物里列出缺项；
 * - 已入库绑定的规则一律视为已确认（采分点库本身是冻结版本），避免导出物误标「待确认」。
 */
export function packFromPaperDetail(detail, rubricsByKey, meta) {
  const data = detail && typeof detail === 'object' ? detail : {}
  const paper = data.item || data.paper || {}
  const options = meta && typeof meta === 'object' ? meta : {}
  const lookup = rubricsByKey && typeof rubricsByKey === 'object' ? rubricsByKey : {}
  const formalQuestions = (Array.isArray(data.questions) ? data.questions : []).filter(
    (q) => q && typeof q === 'object' && q.pending_import !== true
  )
  const paperId = str(paper._id || paper.id).trim()
  const questions = formalQuestions.map((q, qIndex) => {
    const rubricId = str(q.rubric_id).trim()
    const rubricVersion = q.rubric_version === undefined || q.rubric_version === null ? '' : String(q.rubric_version)
    const rubricKey = rubricId ? rubricId + '@v' + rubricVersion : ''
    const rubricRaw = q.rubric_bound && rubricKey && lookup[rubricKey] ? lookup[rubricKey] : {}
    const rulesRaw = Array.isArray(rubricRaw.rules) ? rubricRaw.rules : []
    const sourceRaw = q.source && typeof q.source === 'object' ? q.source : {}
    return {
      question_no: str(q.question_no).trim() || 'Q' + (qIndex + 1),
      title: str(q.title).trim(),
      question_type: str(q.question_type).trim(),
      subtype: str(q.subtype).trim(),
      elements: Array.isArray(q.elements) ? q.elements : [],
      material_scope: str(q.material_scope).trim(),
      context: q.context && typeof q.context === 'object' ? q.context : {},
      total_score: num(q.total_score),
      word_limit: num(q.word_limit),
      stem: str(q.stem).trim(),
      requirements: (Array.isArray(q.requirements) ? q.requirements : [])
        .map((r) => str(r).trim())
        .filter(Boolean),
      reference_answer: str(q.reference_answer).trim(),
      analysis: str(q.analysis).trim(),
      intent_note: str(q.intent_note).trim(),
      source: {
        file: str(typeof q.source === 'string' ? q.source : sourceRaw.file).trim(),
        page: num(sourceRaw.page),
        raw_excerpt: str(sourceRaw.raw_excerpt).trim()
      },
      inferred: { score: false, type: false, word_limit: false },
      rubric: {
        title:
          str(rubricRaw.title).trim() ||
          (str(q.title).trim() ? str(q.title).trim() + '采分点' : '采分点'),
        source:
          typeof rubricRaw.source === 'string'
            ? str(rubricRaw.source).trim()
            : str(rubricRaw.source && rubricRaw.source.kind).trim() || 'none',
        notes: Array.isArray(rubricRaw.notes)
          ? rubricRaw.notes.map((n) => str(n).trim()).filter(Boolean)
          : [],
        rules: rulesRaw.map((rRaw, rIndex) => {
          const r = rRaw && typeof rRaw === 'object' ? rRaw : {}
          const originRaw = str(r.origin).trim()
          return {
            code: str(r.code).trim() || 'K' + (rIndex + 1),
            group: str(r.group).trim() || '内容要点',
            point_no: str(r.point_no).trim() || String(rIndex + 1),
            max_score: num(r.max_score),
            criterion: str(r.criterion).trim(),
            negative_example: str(r.negative_example).trim(),
            negative_example_origin: str(r.negative_example_origin).trim() || 'none',
            tags: (Array.isArray(r.tags) ? r.tags : []).map((t) => str(t).trim()).filter(Boolean),
            note: str(r.note).trim(),
            origin: [PACK_ORIGIN.SOURCE, PACK_ORIGIN.AI, PACK_ORIGIN.MANUAL].includes(originRaw)
              ? originRaw
              : PACK_ORIGIN.MANUAL,
            review_status: PACK_REVIEW_STATUS.CONFIRMED
          }
        })
      }
    }
  })
  return normalizePaperPack({
    schema: PACK_SCHEMA,
    pack_id: paperId ? 'PACK-' + sha256Hex('paper-library:' + paperId).slice(0, 12) : '',
    set_label: str(options.set_label !== undefined ? options.set_label : paper.title).trim(),
    generated_at: str(options.generated_at).trim(),
    source: { file: '', format: '', cleaned_by: 'paper-library' },
    paper: {
      title: str(paper.title).trim(),
      year: str(paper.year).trim(),
      province: str(paper.province).trim(),
      exam_type: str(paper.exam_type).trim(),
      source: str(paper.source).trim(),
      material_text: str(paper.material_text)
    },
    materials: [],
    questions: questions
  })
}

/* ------------------------------------------------------------------ */
/* 导出：Markdown 校对稿 + JSON 文本                                     */
/* ------------------------------------------------------------------ */

function mdCell(value) {
  return str(value).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
}

const ORIGIN_LABEL = {
  [PACK_ORIGIN.SOURCE]: '原文抽取',
  [PACK_ORIGIN.AI]: 'AI 归纳',
  [PACK_ORIGIN.MANUAL]: '人工补录'
}

/** 标准包 → 人读的 Markdown 校对稿（含待确认标记与问题清单） */
export function packToMarkdown(pack) {
  const data = normalizePaperPack(pack)
  const report = validatePaperPack(data)
  const lines = []
  lines.push('# ' + (data.paper.title || '（未填写试卷标题）'))
  lines.push('')
  lines.push('- 标准包：`' + PACK_SCHEMA + '` · `' + data.pack_id + '`')
  if (data.set_label) lines.push('- 套别：' + data.set_label)
  if (data.paper.year) lines.push('- 年份：' + data.paper.year)
  if (data.paper.province) lines.push('- 省份：' + data.paper.province)
  if (data.paper.exam_type) lines.push('- 考试类型：' + data.paper.exam_type)
  if (data.paper.source) lines.push('- 来源：' + data.paper.source)
  lines.push(
    '- 清洗状态：' +
      (report.readyForImport ? '已可入库' : '草稿（' + report.blockingIssues.length + ' 项待处理）') +
      '｜题目 ' +
      report.stats.questions +
      ' 道｜采分点规则 ' +
      report.stats.rules +
      ' 条（原文抽取 ' +
      report.stats.extractedRules +
      ' / AI 归纳 ' +
      report.stats.aiRules +
      ' / 待确认 ' +
      report.stats.pendingRules +
      '）'
  )
  lines.push('')

  if (report.issues.length) {
    lines.push('## 待处理与提醒')
    lines.push('')
    report.issues.forEach((item) => {
      lines.push(
        '- [' + (item.blocking ? '待处理' : '提醒') + '] `' + item.code + '` ' + item.message
      )
    })
    lines.push('')
  }

  lines.push('## 给定资料')
  lines.push('')
  const materials = data.materials.filter((m) => str(m.text).trim())
  if (materials.length) {
    materials.forEach((m) => {
      lines.push('### ' + m.title)
      lines.push('')
      lines.push(m.text.trim())
      lines.push('')
    })
  } else if (str(data.paper.material_text).trim()) {
    lines.push(data.paper.material_text.trim())
    lines.push('')
  } else {
    lines.push('（未识别到给定资料）')
    lines.push('')
  }

  data.questions.forEach((q, qIndex) => {
    lines.push('## ' + q.question_no + ' ' + (q.title || '') + '（' + (q.total_score === null ? '分值待填' : q.total_score + ' 分') + '）')
    lines.push('')
    lines.push('- 题型：' + (QUESTION_TYPE_LABEL[q.question_type] || q.question_type) + '（' + q.question_type + '）')
    if (q.subtype) {
      const subMeta = getSubtypeMeta(q.subtype)
      lines.push('- 子类：' + (subMeta ? subMeta.label : q.subtype) + '（' + q.subtype + '）')
    }
    if (q.elements && q.elements.length) lines.push('- 作答要素：' + q.elements.join(' / '))
    if (q.material_scope) lines.push('- 材料范围：' + q.material_scope)
    if (q.context && Object.keys(q.context).length) {
      lines.push(
        '- 应用文四要素：' +
          ['doc_type:文种', 'identity:身份', 'audience:对象', 'purpose:目的']
            .filter((pair) => q.context[pair.split(':')[0]])
            .map((pair) => pair.split(':')[1] + '=' + q.context[pair.split(':')[0]])
            .join('；')
      )
    }
    lines.push('- 字数上限：' + (num(q.word_limit) > 0 ? q.word_limit + ' 字' : '未识别'))
    if (q.source && (q.source.file || q.source.page)) {
      lines.push('- 来源：' + [q.source.file, q.source.page ? '第 ' + q.source.page + ' 页' : ''].filter(Boolean).join(' · '))
    }
    lines.push('')
    lines.push('**题干**')
    lines.push('')
    lines.push(q.stem || '（待补填）')
    lines.push('')
    if (q.requirements.length) {
      lines.push('**要求**')
      lines.push('')
      q.requirements.forEach((r) => lines.push('- ' + r))
      lines.push('')
    }
    lines.push('**参考答案**')
    lines.push('')
    lines.push(q.reference_answer || '（未提供）')
    lines.push('')
    if (q.analysis) {
      lines.push('**解析**')
      lines.push('')
      lines.push(q.analysis)
      lines.push('')
    }
    lines.push('**采分点**（' + (q.rubric.source || 'none') + '）')
    lines.push('')
    if (q.rubric.rules.length) {
      lines.push('| 编号 | 分组 | 分值 | 判据 | 负面示例 | 来源 | 状态 |')
      lines.push('| --- | --- | --- | --- | --- | --- | --- |')
      q.rubric.rules.forEach((r) => {
        lines.push(
          '| ' +
            mdCell(r.code) +
            ' | ' +
            mdCell(r.group) +
            ' | ' +
            mdCell(r.max_score === null ? '待填' : r.max_score) +
            ' | ' +
            mdCell(r.criterion) +
            ' | ' +
            mdCell(r.negative_example) +
            ' | ' +
            (ORIGIN_LABEL[r.origin] || r.origin) +
            ' | ' +
            (r.review_status === PACK_REVIEW_STATUS.CONFIRMED ? '已确认' : '待确认') +
            ' |'
        )
      })
      const sum = rubricSum(q)
      lines.push('')
      lines.push(
        '采分点合计：' + sum.sum + ' 分 / 题目满分：' + (q.total_score === null ? '待填' : q.total_score) + ' 分' +
          (q.total_score > 0 && Math.abs(sum.sum - q.total_score) > 1e-6 ? ' —— ⚠ 未闭合' : '')
      )
      lines.push('')
    } else {
      lines.push('（尚未抽取到采分点）')
      lines.push('')
    }
  })

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

export function packToJsonText(pack) {
  return JSON.stringify(normalizePaperPack(pack), null, 2) + '\n'
}
