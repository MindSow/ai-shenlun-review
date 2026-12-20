/**
 * 文档解析结果的「人工补录/修改」纯逻辑（浏览器与 Node 测试共用）。
 *
 * 用途：解析未通过时（例如 OCR 没认出分值 → QUESTION_SCORE_MISSING，或没认出题型/标题），
 * 管理员不必重新上传文件：把已解析结果转成可编辑表单，补填分值、修改题干/标题/要求后
 * 再经同一套 `validateStructuredPaper` 校验，通过后回到预览、确认后才写入试卷库。
 *
 * 绝不猜测：表单里空着的分值保持空；校验仍不通过就继续报错，不放行。
 */
import { validateStructuredPaper } from './paperDocImport.js'

function str(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function numberToInput(value) {
  if (value === null || value === undefined || value === '') return ''
  const n = Number(value)
  return Number.isFinite(n) ? String(n) : ''
}

/** 解析结果（无论 ok 与否）→ 可编辑草稿 */
export function parsedResultToEditable(parsed) {
  const source = parsed && typeof parsed === 'object' ? parsed : {}
  const paper = source.paper && typeof source.paper === 'object' ? source.paper : {}
  const questions = Array.isArray(source.questions) ? source.questions : []
  return {
    paper: {
      title: str(paper.title).trim(),
      year: str(paper.year).trim(),
      province: str(paper.province).trim(),
      exam_type: str(paper.exam_type).trim(),
      source: str(paper.source).trim(),
      material_text: str(paper.material_text)
    },
    questions: questions.map((q, index) => {
      const item = q && typeof q === 'object' ? q : {}
      return {
        question_no: str(item.question_no).trim() || 'Q' + (index + 1),
        title: str(item.title).trim(),
        question_type: str(item.question_type).trim() || 'summary',
        subtype: str(item.subtype).trim(),
        elements: Array.isArray(item.elements) ? item.elements.slice() : [],
        material_scope: str(item.material_scope).trim(),
        context: item.context && typeof item.context === 'object' ? item.context : {},
        total_score: numberToInput(item.total_score),
        word_limit: numberToInput(item.word_limit),
        stem: str(item.stem).trim(),
        requirements_text: (Array.isArray(item.requirements) ? item.requirements : [])
          .map((line) => str(line))
          .filter(Boolean)
          .join('\n'),
        reference_answer: str(item.reference_answer).trim(),
        analysis: str(item.analysis).trim(),
        intent_note: str(item.intent_note).trim()
      }
    })
  }
}

/** 编辑器里的空白新题 */
export function emptyEditableQuestion(index) {
  return {
    question_no: 'Q' + (index + 1),
    title: '',
    question_type: 'summary',
    subtype: '',
    elements: [],
    material_scope: '',
    context: {},
    total_score: '',
    word_limit: '',
    stem: '',
    requirements_text: '',
    reference_answer: '',
    analysis: '',
    intent_note: ''
  }
}

/**
 * 可编辑草稿 → 经同一套严格校验的结构化结果。
 * 返回 { ok, errors, warnings, paper, questions, structure }
 * - 缺标题/缺题干/缺分值/分值非正数都会报错（沿用 validateStructuredPaper 的错误码）；
 * - 分值/字数只来自管理员填写的值或原文里明确写出的值，绝不均分或猜测。
 */
export function editableToValidated(editable) {
  const source = editable && typeof editable === 'object' ? editable : {}
  const paper = source.paper && typeof source.paper === 'object' ? source.paper : {}
  const questions = Array.isArray(source.questions) ? source.questions : []
  const formatErrors = []
  const structure = {
    paper: {
      title: str(paper.title).trim(),
      year: str(paper.year).trim(),
      province: str(paper.province).trim(),
      exam_type: str(paper.exam_type).trim(),
      source: str(paper.source).trim(),
      material_text: str(paper.material_text).trim()
    },
    questions: questions.map((q, index) => {
      const item = q && typeof q === 'object' ? q : {}
      const questionNo = str(item.question_no).trim() || 'Q' + (index + 1)
      // 显式填了非法值（如 abc / -5）要报错，不能悄悄当成空值再被正文里的字面数字补齐
      const scoreRaw = str(item.total_score).trim()
      let totalScore = null
      if (scoreRaw) {
        const n = Number(scoreRaw)
        if (!Number.isFinite(n) || n <= 0 || n > 150) {
          formatErrors.push({
            code: 'QUESTION_SCORE_INVALID',
            question_no: questionNo,
            message: `${questionNo} 满分必须是 0–150 之间的正数（当前填写「${scoreRaw}」）`
          })
        } else totalScore = n
      }
      const limitRaw = str(item.word_limit).trim()
      let wordLimit = null
      if (limitRaw) {
        const n = Number(limitRaw)
        if (!Number.isFinite(n) || n <= 0 || n > 50000) {
          formatErrors.push({
            code: 'WORD_LIMIT_INVALID',
            question_no: questionNo,
            message: `${questionNo} 字数上限必须是正数，或留空（当前填写「${limitRaw}」）`
          })
        } else wordLimit = Math.floor(n)
      }
      return {
        question_no: questionNo,
        title: str(item.title).trim(),
        question_type: str(item.question_type).trim() || 'summary',
        subtype: str(item.subtype).trim(),
        elements: Array.isArray(item.elements) ? item.elements.slice() : [],
        material_scope: str(item.material_scope).trim(),
        context: item.context && typeof item.context === 'object' ? item.context : {},
        total_score: totalScore,
        word_limit: wordLimit,
        stem: str(item.stem).trim(),
        requirements: str(item.requirements_text)
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
        reference_answer: str(item.reference_answer).trim(),
        analysis: str(item.analysis).trim(),
        intent_note: str(item.intent_note).trim()
      }
    })
  }
  const validated = validateStructuredPaper(structure)
  const errors = formatErrors.concat(validated.errors)
  return Object.assign({}, validated, {
    structure: structure,
    ok: errors.length === 0,
    errors: errors
  })
}
