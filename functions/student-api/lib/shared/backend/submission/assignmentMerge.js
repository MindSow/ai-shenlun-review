'use strict'

/**
 * 发布记录与题目合并投影纯内核（两端共享，不读 DB、不碰网络/密钥）：
 * - 员工端（api）：发布记录 + 题目 → 含 question_record_id / assignment_state 的完整视图
 * - 学员端（student-api）：发布记录 + 题目 → 学员作业视图（草稿题不下发内容，教师字段由调用方剥离）
 */

const { asString, toScore, isPlainObject } = require('../util/base')

function mergeAssignmentWithQuestion(assignmentRow, questionRow) {
  const aData = isPlainObject(assignmentRow && assignmentRow.data) ? assignmentRow.data : {}
  const qData = isPlainObject(questionRow && questionRow.data) ? questionRow.data : {}
  const aTotal = toScore(aData.total_score)
  const merged = Object.assign({}, qData, {
    // 题目层字段在前，发布层字段覆盖同名字段
    _id: assignmentRow.id,
    id: assignmentRow.id,
    assignment_id: assignmentRow.id,
    question_record_id: questionRow ? questionRow.id : '',
    question_id: asString(aData.question_id, ''),
    paper_id: asString(aData.paper_id, '') || asString(qData.paper_id, ''),
    class_id: asString(aData.class_id, ''),
    deadline: asString(aData.deadline, ''),
    published_at: asString(aData.published_at, ''),
    assignment_state: asString(aData.state, 'published'),
    // 版本快照优先于题目当前值：历史依据不可被后续改题影响
    rubric_id: asString(aData.rubric_id, '') || asString(qData.rubric_id, ''),
    rubric_version:
      aData.rubric_version === undefined || aData.rubric_version === null
        ? qData.rubric_version
        : aData.rubric_version,
    total_score: aTotal === null ? toScore(qData.total_score) : aTotal,
    // 题目标题优先；发布时若记了标题则用它兜底
    title: asString(qData.title, '') || asString(aData.title, ''),
    question_missing: !questionRow,
    created_at: assignmentRow.created_at,
    updated_at: assignmentRow.updated_at
  })
  return merged
}

function mergeForStudent(assignmentRow, questionRow) {
  const aData = isPlainObject(assignmentRow && assignmentRow.data) ? assignmentRow.data : {}
  const qData = isPlainObject(questionRow && questionRow.data) ? questionRow.data : {}
  const merged = Object.assign({}, qData, {
    // 草稿题（未入库）绝不向学员下发内容
    ...(qData.pending_import === true
      ? { stem: '', requirements: [], reference_answer: '', analysis: '', intent_note: '', question_pending: true }
      : {}),
    _id: assignmentRow.id,
    id: assignmentRow.id,
    assignment_id: assignmentRow.id,
    question_id: String(aData.question_id || ''),
    paper_id: String(aData.paper_id || qData.paper_id || ''),
    class_id: String(aData.class_id || ''),
    deadline: String(aData.deadline || ''),
    published_at: String(aData.published_at || ''),
    // 版本快照优先：题目日后改绑新版本，已发布的作业仍按当时版本
    rubric_id: String(aData.rubric_id || qData.rubric_id || ''),
    rubric_version:
      aData.rubric_version === undefined || aData.rubric_version === null
        ? qData.rubric_version
        : aData.rubric_version,
    total_score: Number(aData.total_score) || Number(qData.total_score) || null,
    title: String(qData.title || aData.title || ''),
    question_missing: !questionRow,
    created_at: assignmentRow.created_at,
    updated_at: assignmentRow.updated_at
  })
  return merged
}

/* ESM-BRIDGE:START */
module.exports = {
  mergeAssignmentWithQuestion,
  mergeForStudent
}
/* ESM-BRIDGE:END */
