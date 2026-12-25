'use strict'

/**
 * functions/api/handlers/paper/stats.js
 *
 * 统计聚合：状态计数/平均审核时长/学员/老师/管理员统计（自 handlers/paper.js 拆出，只搬不改）。
 */

function createStatsHandlers(deps) {
  const {
    AppError,
    applyPaperMaterial,
    asArray,
    assignmentMerge,
    asString,
    countRowsByQuestionIds,
    deleteRowsByIds,
    fail,
    getById,
    getManyByIds,
    insertRow,
    isPlainObject,
    isPurgedRubricRow,
    MAX_LIMIT,
    nextQuestionNo,
    normalizeRequirements,
    normalizeRuleCode,
    nowIso,
    ok,
    paperLayout,
    paperQuestionNumber,
    paperSubmissionLib,
    patchData,
    pickLimit,
    project,
    projectList,
    projectListForStudent,
    projectPaper,
    query,
    queryAll,
    requireIdentity,
    requireStaffRole,
    resolveActor,
    resolveRubricBind,
    REVIEW_QUEUE_STATES,
    reviewDiff,
    ROLES,
    rubricDraft,
    sortQuestionsByNo,
    STATES,
    storedRole,
    stripPageImage,
    stripTeacherOnlyFields,
    STUDENT_TODO_STATES,
    SUBMISSION_STATE,
    teacherClassScopeError,
    toScore,
    visibleClassIdsFor,
    writeAudit,
  } = deps || {}


/**
 * 统计口径（v0.1.183）：全量分页读取 submissions 后：
 * - 过滤软删除（is_deleted === true）的记录；
 * - 整卷提交只按父提交计 1 份：逐题切分子提交（带 paper_submission_id）不重复计数；
 * - 只有确实是「整卷父提交」或「普通单题提交」的有效记录才进入统计。
 */
async function listAllSubmissions() {
  try {
    return await queryAll('submissions')
  } catch (error) {
    return []
  }
}

function isEffectiveSubmissionRow(row) {
  const data = isPlainObject(row && row.data) ? row.data : {}
  if (data.is_deleted === true) return false
  if (asString(data.paper_submission_id, '').trim()) return false
  return true
}

function buildStateCounts(rows, baseFilter) {
  const out = {}
  for (let i = 0; i < STATES.length; i += 1) out[STATES[i]] = 0
  let counted = 0
  for (let i = 0; i < rows.length; i += 1) {
    if (!isEffectiveSubmissionRow(rows[i])) continue
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    if (baseFilter && asString(data.student_uid, '') !== baseFilter.student_uid) continue
    const state = asString(data.state, '')
    if (out[state] !== undefined) out[state] += 1
    counted += 1
  }
  return { by_state: out, counted: counted }
}

async function countSubmissionsByState(baseFilter) {
  const rows = await listAllSubmissions()
  const counted = buildStateCounts(rows, baseFilter)
  // queryAll 最多翻 50 页 × 200 条；达到上限时标记 sampled，提示统计可能被截断
  const sampled = rows.length >= MAX_LIMIT * 50
  return {
    by_state: counted.by_state,
    counted: counted.counted,
    sampled: sampled,
    sample_size: rows.length
  }
}

async function averageReviewSeconds() {
  const rows = await query('submission_events', function (q) {
    return q.order('created_at', { ascending: true }).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  const buckets = {}
  for (let i = 0; i < rows.length; i += 1) {
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    if (asString(data.type, '') === 'review_saved') continue
    const sid = asString(data.submission_id, '')
    if (!sid) continue
    const ts = Date.parse(asString(data.created_at || rows[i].created_at, ''))
    if (!Number.isFinite(ts)) continue
    const bucket = buckets[sid] || { pending: null, final: null }
    if (data.to === SUBMISSION_STATE.PENDING_REVIEW) {
      if (bucket.pending === null || ts < bucket.pending) bucket.pending = ts
    } else if (data.to === SUBMISSION_STATE.FINAL_REVIEWED) {
      if (bucket.final === null || ts < bucket.final) bucket.final = ts
    }
    buckets[sid] = bucket
  }

  let sum = 0
  let samples = 0
  Object.keys(buckets).forEach(function (sid) {
    const bucket = buckets[sid]
    if (bucket.pending !== null && bucket.final !== null && bucket.final >= bucket.pending) {
      sum += bucket.final - bucket.pending
      samples += 1
    }
  })

  if (samples === 0) return { seconds: null, samples: 0 }
  return { seconds: Math.round(sum / samples / 1000), samples: samples }
}

async function statsForStudent(uid) {
  const result = await countSubmissionsByState({ student_uid: uid })
  const byState = result.by_state

  let total = 0
  for (let i = 0; i < STATES.length; i += 1) total += byState[STATES[i]] || 0

  let todoCount = 0
  const todo = {}
  for (let i = 0; i < STUDENT_TODO_STATES.length; i += 1) {
    const state = STUDENT_TODO_STATES[i]
    const n = byState[state] || 0
    todo[state] = n
    todoCount += n
  }

  return ok({
    role: ROLES.STUDENT,
    scope: 'self',
    scope_enforced: true,
    student_uid: uid,
    by_state: byState,
    total: total,
    todo: {
      by_state: todo,
      continue_draft: byState[SUBMISSION_STATE.DRAFT] || 0,
      unread_report: byState[SUBMISSION_STATE.REPORTING] || 0,
      count: todoCount
    },
    sampled: result.sampled,
    sample_size: result.sample_size,
    generated_at: nowIso()
  })
}

async function statsForTeacher(uid) {
  const byState = await countSubmissionsByState(null)
  const pendingReview = byState.by_state[SUBMISSION_STATE.PENDING_REVIEW] || 0
  const manualPending = byState.by_state[SUBMISSION_STATE.MANUAL_PENDING] || 0
  const duration = await averageReviewSeconds()

  return ok({
    role: ROLES.TEACHER,
    scope: 'global',
    scope_enforced: false,
    scope_note: '老师统计为全局口径，班级范围由列表接口收敛',
    teacher_uid: uid,
    pending_review: pendingReview,
    manual_pending: manualPending,
    pending_total: pendingReview + manualPending,
    by_state: byState.by_state,
    avg_review_seconds: duration.seconds,
    avg_review_samples: duration.samples,
    counting_note: '已排除软删除记录；整卷提交按父提交计 1 份（逐题切片不重复计数）',
    sampled: byState.sampled,
    sample_size: byState.sample_size,
    generated_at: nowIso()
  })
}

async function statsForAdmin() {
  const rows = await listAllSubmissions()
  const counted = buildStateCounts(rows, null)

  let total = 0
  for (let i = 0; i < STATES.length; i += 1) total += counted.by_state[STATES[i]] || 0

  const classMap = {}
  for (let i = 0; i < rows.length; i += 1) {
    if (!isEffectiveSubmissionRow(rows[i])) continue
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    const cid = asString(data.class_id, '').trim() || '(未分班)'
    if (!classMap[cid]) classMap[cid] = { class_id: cid, total: 0, by_state: {} }
    classMap[cid].total += 1
    const st = asString(data.state, '').trim() || 'unknown'
    classMap[cid].by_state[st] = (classMap[cid].by_state[st] || 0) + 1
  }

  const byClass = Object.keys(classMap).map(function (key) {
    return classMap[key]
  })
  byClass.sort(function (a, b) {
    return b.total - a.total
  })
  const sampled = rows.length >= MAX_LIMIT * 50

  return ok({
    role: ROLES.ADMIN,
    scope: 'global',
    scope_enforced: false,
    scope_note: '管理员为全局视角，按设计不做班级过滤',
    counting_note: '已排除软删除记录；整卷提交按父提交计 1 份（逐题切片不重复计数）',
    by_state: counted.by_state,
    total: total,
    by_class: byClass,
    sampled: sampled,
    by_class_sampled: sampled,
    by_class_sample_size: rows.length,
    sample_size: rows.length,
    generated_at: nowIso()
  })
}

  return {
    listAllSubmissions,
    isEffectiveSubmissionRow,
    buildStateCounts,
    countSubmissionsByState,
    averageReviewSeconds,
    statsForStudent,
    statsForTeacher,
    statsForAdmin
  }
}

module.exports = { createStatsHandlers }
