'use strict'

/**
 * 整卷提交读侧投影纯内核（不读 DB、不碰网络/密钥）：
 * - paperPageDataOf：页面数据去掉持久化元字段（_id/id/created_at/updated_at），用于回写与复用
 * - publishedQuestionsOf：从已加载的试卷题目行中筛出本班已发布题目，只投影 id/题号/短标题
 */

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function paperPageDataOf(page) {
  const source = isPlainObject(page) ? Object.assign({}, page) : {}
  delete source._id
  delete source.id
  delete source.created_at
  delete source.updated_at
  return source
}

function publishedQuestionsOf(info) {
  const source = isPlainObject(info) ? info : {}
  const questions = Array.isArray(source.questions) ? source.questions : []
  const assignmentByQuestion = isPlainObject(source.assignmentByQuestion) ? source.assignmentByQuestion : {}
  return questions
    .filter(function (row) {
      return row && assignmentByQuestion[row.id]
    })
    .map(function (row) {
      const d = isPlainObject(row && row.data) ? row.data : {}
      return {
        question_id: row.id,
        question_no: String(d.question_no || ''),
        title: String(d.title || '')
      }
    })
}

/** 把试卷的给定资料作为题级可见材料补到题目/作业上（题级已有 material_text 优先，兼容历史数据） */
function attachPaperMaterial(item, paperRow) {
  if (!item || !paperRow) return item
  const pd = isPlainObject(paperRow.data) ? paperRow.data : {}
  if (!String(item.material_text || '').trim() && String(pd.material_text || '').trim()) {
    item.material_text = String(pd.material_text || '')
    item.material_source = 'paper'
  }
  if (!String(item.paper_title || '').trim()) item.paper_title = String(pd.title || '')
  return item
}

/** 整卷父提交在增删图片后重置旧切分状态（保留页面与其它字段） */
function paperParentResetSplitPatch(data) {
  return Object.assign({}, data, {
    split_done: false,
    page_assignments: [],
    question_splits: [],
    child_submission_ids: []
  })
}

/* ESM-BRIDGE:START */
module.exports = {
  paperPageDataOf,
  publishedQuestionsOf,
  attachPaperMaterial,
  paperParentResetSplitPatch
}
/* ESM-BRIDGE:END */
