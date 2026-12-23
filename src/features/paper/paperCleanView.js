'use strict'

import { QUESTION_TYPES } from '../../lib/constants.js'
import { PACK_ORIGIN, PACK_REVIEW_STATUS } from './paperPack.js'

/**
 * 文档清洗面板展示辅助（纯函数与常量：选项/来源标签/文档用途标签、题目草稿载荷构造、
 * 入库引用兼容、采分点 id 规范化；不含组件状态或网络调用，页面仅编排与渲染）。
 */

const TYPE_OPTIONS = Object.values(QUESTION_TYPES)
const ORIGIN_LABEL = {
  [PACK_ORIGIN.SOURCE]: '原文抽取',
  [PACK_ORIGIN.AI]: 'AI 归纳',
  [PACK_ORIGIN.MANUAL]: '人工'
}

const DOC_ROLE_LABEL = {
  question_paper: '题本/试卷题目',
  rubric: '评分标准/采分点',
  answer: '参考答案',
  analysis: '答案解析',
  mixed: '混合（多种用途）',
  other: '其他'
}

function idOf(item) {
  if (!item) return ''
  return String(item._id || item.id || '')
}

function newJob(file) {
  return {
    key: file.name + '#' + Date.now() + '#' + Math.random().toString(36).slice(2, 8),
    fileName: file.name || '未命名文档',
    busy: true,
    progress: '正在读取文档…',
    error: null,
    rawText: '',
    notice: '',
    packs: [],
    active: 0,
    importing: false,
    importProgress: '',
    importResults: null,
    importError: null,
    // 入库状态：packIndex -> 已建试卷 ID；packIndex -> { 题号: 题目ID }
    // 未就绪的题留在本页修改后可「补导入」，沿用同一份试卷，不会重复建卷/重复建题
    importedPaperIds: {},
    importedQNos: {}
  }
}

/** 把某题阻塞校验项拼成一行提示（优先展示前 3 条，其余计数） */
function blockingText(blocking) {
  const list = Array.isArray(blocking) ? blocking : []
  if (!list.length) return ''
  const head = list.slice(0, 3).map((item) => item.message).join('；')
  return list.length > 3 ? head + '；…另有 ' + (list.length - 3) + ' 项' : head
}

/** 标准包一道题 → 待修改草稿载荷（允许缺题干/满分/采分点；规则保持原确认状态） */
function draftPayloadFromPackQuestion(pack, qIndex, paperId) {
  const q = (pack && pack.questions && pack.questions[qIndex]) || {}
  const rubric = q.rubric && typeof q.rubric === 'object' ? q.rubric : {}
  const numOrNull = (value) => {
    if (value === null || value === undefined || value === '') return null
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return {
    paper_id: paperId,
    question_no: String(q.question_no || 'Q' + (qIndex + 1)).trim(),
    title: String(q.title || '').trim(),
    question_type: q.question_type,
    subtype: q.subtype || '',
    elements: Array.isArray(q.elements) ? q.elements : [],
    material_scope: q.material_scope || '',
    context: q.context && typeof q.context === 'object' ? q.context : {},
    total_score: numOrNull(q.total_score),
    word_limit: numOrNull(q.word_limit),
    stem: String(q.stem || '').trim(),
    requirements: Array.isArray(q.requirements) ? q.requirements : [],
    reference_answer: String(q.reference_answer || '').trim(),
    analysis: String(q.analysis || '').trim(),
    intent_note: String(q.intent_note || '').trim(),
    source: String((q.source && q.source.file) || (pack && pack.source && pack.source.file) || '').trim(),
    pending_source: 'pack_clean',
    rubric_draft: {
      title: String(rubric.title || '').trim(),
      source: String(rubric.source || '').trim() || 'source_text',
      notes: Array.isArray(rubric.notes) ? rubric.notes : [],
      rules: (Array.isArray(rubric.rules) ? rubric.rules : []).map((r) => ({
        code: String((r && r.code) || '').trim(),
        group: String((r && r.group) || '').trim(),
        point_no: String((r && r.point_no) || '').trim(),
        max_score: numOrNull(r && r.max_score),
        criterion: String((r && r.criterion) || '').trim(),
        negative_example: String((r && r.negative_example) || '').trim(),
        tags: Array.isArray(r && r.tags) ? r.tags : [],
        note: String((r && r.note) || '').trim(),
        origin: (r && r.origin) || 'source_text',
        review_status:
          r && r.review_status === PACK_REVIEW_STATUS.CONFIRMED
            ? PACK_REVIEW_STATUS.CONFIRMED
            : PACK_REVIEW_STATUS.PENDING
      }))
    }
  }
}

/** 兼容旧会话里的 importedQNos（字符串=已入库题目ID）与新格式 { question_id, state } */
function importedRefOf(refs, qNo) {
  const value = refs && refs[qNo]
  if (!value) return null
  if (typeof value === 'string') return { question_id: value, state: 'created' }
  return value.question_id ? value : null
}

function sanitizeRubricId(paperId, questionNo) {
  const raw = `RQ-${String(paperId || '').slice(0, 8)}-${questionNo || 'Q'}`
  return raw.replace(/[^\w-]/g, '').replace(/-+$/g, '') || `RQ-${Date.now()}`
}

export {
  TYPE_OPTIONS,
  ORIGIN_LABEL,
  DOC_ROLE_LABEL,
  idOf,
  newJob,
  blockingText,
  draftPayloadFromPackQuestion,
  importedRefOf,
  sanitizeRubricId
}
