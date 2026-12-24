'use strict'

/**
 * functions/student-api/actions/paper/actionsView.js
 *
 * 整卷提交 action：视图/创建/图片质检/删除（自 actions.js 拆出，只搬不改）。
 */

const {
  MAX_LIMIT,
  MAX_PAGE_BYTES,
  MAX_PAPER_PAGES,
  MAX_SUBMISSION_PAGES,
  PAGE_MIME_ALLOWED,
  attachPaperMaterial,
  fail,
  getDb,
  imagingPrompts,
  insertEventBestEffort,
  loadPaperRow,
  logInternalError,
  mergeForStudent,
  ok,
  paperAnchorLib,
  paperAsyncUtil,
  paperAutoAssignLib,
  paperEnvelope,
  paperOrientationLib,
  paperProjection,
  paperQualityLib,
  paperSubmissionLib,
  projectRow,
  queryAllRows,
  queryRowsOrEmpty,
  requireStudent,
  sharedModelVision,
  sharedPageView,
  tableOf,
  tencentOcrLib
} = require('../../kernel')
const { STUDENT_REMOVABLE_STATES, failPaperContext, loadPagesOfSubmission, loadPaperContextForStudent } = require('./context')
const { buildPaperSubmissionView } = require('./view')
const { parseImageDataUrl } = require('../submission/actions')

/** 学员读取整卷提交视图（父提交 + 已切分子提交 + 切分到各题的图片，待 OCR 转写） */
async function actionPaperSubmissionView(payload) {
  const ctx = await requireStudent(payload)
  const paperId = String(payload.paper_id || '').trim()
  const explicitParentId = String(payload.paper_submission_id || '').trim()
  const built = await buildPaperSubmissionView(ctx, paperId, explicitParentId)
  if (!built.ok) return fail(built.code || 'PAPER_LOAD_FAILED', built.message || '读取整卷提交失败', built.detail || undefined)
  const { db, info, ...view } = built
  return ok(view)
}

/** 学员新建整卷提交草稿（同一试卷已有草稿则直接复用返回） */
async function actionPaperSubmissionCreate(payload) {
  const ctx = await requireStudent(payload)
  const paperId = String(payload.paper_id || '').trim()
  const info = await loadPaperContextForStudent(ctx, paperId)
  if (!info.ok) return failPaperContext(info)
  if (info.missingQuestions.length > 0) {
    return fail(
      'PAPER_NOT_FULLY_PUBLISHED',
      '本卷还有 ' + info.missingQuestions.length + ' 道题尚未发布给班级，不能整卷提交；可改用逐题提交，或请老师先整套发布本卷',
      {
        paper_id: paperId,
        class_id: ctx.classId,
        missing_questions: info.missingQuestions.map(function (row) {
          const d = row.data && typeof row.data === 'object' ? row.data : {}
          return { question_id: row.id, question_no: String(d.question_no || ''), title: String(d.title || '') }
        })
      }
    )
  }

  const db = info.db
  const submissions = await tableOf('submissions')
  const events = await tableOf('submission_events')

  const existingRes = await db
    .from(submissions)
    .select('*')
    .eq('data->>student_uid', ctx.uid)
    .eq('data->>paper_id', paperId)
    .eq('data->>submission_mode', paperSubmissionLib.PAPER_SUBMISSION_MODE)
    .eq('data->>state', 'draft')
    .limit(1)
  const existingRows = (Array.isArray(existingRes.data) ? existingRes.data : []).filter(function (row) {
    return !(row.data && row.data.is_deleted === true)
  })
  if (existingRows.length) {
    return ok(Object.assign(projectRow(existingRows[0]), { already: true, paper_id: paperId }))
  }

  const at = new Date().toISOString()
  const submissionId = 'sub_' + require('node:crypto').randomBytes(12).toString('hex')
  const assignmentIds = info.publishedIds.map(function (qid) { return info.assignmentByQuestion[qid].id })
  const parentData = {
    submission_mode: paperSubmissionLib.PAPER_SUBMISSION_MODE,
    paper_id: paperId,
    paper_title: info.paperTitle,
    class_id: ctx.classId,
    assignment_ids: assignmentIds,
    question_ids: info.publishedIds.slice(),
    question_count: info.publishedIds.length,
    student_uid: ctx.uid,
    student_name: ctx.name,
    student_no: ctx.studentNo,
    identity_kind: 'student',
    state: 'draft',
    max_score: info.totalScore,
    final_score: null,
    answer_text: '',
    answer_length: 0,
    page_count: 0,
    split_done: false,
    question_splits: [],
    child_submission_ids: [],
    revision: 1,
    created_at: at
  }
  const inserted = await db.from(submissions).insert({
    id: submissionId,
    owner_id: ctx.uid,
    data: parentData,
    created_at: at,
    updated_at: at
  })
  if (inserted.error) {
    logInternalError('paper submission create', inserted.error)
    return fail('PAPER_SUBMISSION_CREATE_FAILED', '创建整卷提交草稿失败，请重试')
  }
  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: submissionId,
      paper_id: paperId,
      type: 'created',
      from: '',
      to: 'draft',
      submission_mode: paperSubmissionLib.PAPER_SUBMISSION_MODE,
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: '整卷提交草稿（待上传整卷图片并按题切分）',
      created_at: at
    },
    created_at: at,
    updated_at: at
  })
  return ok(Object.assign(projectRow({ id: submissionId, data: parentData, created_at: at, updated_at: at }), {
    already: false,
    paper_id: paperId
  }))
}

/**
 * 学员整卷图片提交前质量检查（清晰度/曝光/分辨率/空白）。
 * 不通过时返回明确错误码与原因，前端提示「第 N 页：原因」让学员重拍；通过才继续写库/入队。
 */
async function actionPaperSubmissionCheckImage(payload) {
  const ctx = await requireStudent(payload)
  if (!ctx || !ctx.uid) return fail('UNAUTHORIZED', '请先登录学员账号')
  const parsed = parseImageDataUrl(payload.image_data)
  if (!parsed.ok) return fail(parsed.code, parsed.message)
  const quality = paperQualityLib.analyzeImageQuality(parsed.dataUrl)
  if (!quality.passed) {
    return fail(quality.code || 'IMAGE_QUALITY_REJECTED', quality.message || '图片质量不符合识别要求，请重拍', {
      metrics: quality.metrics,
      reasons: quality.reasons || []
    })
  }
  return ok({ passed: true, metrics: quality.metrics, reasons: [] })
}

/**
 * 学员删除自己的整卷提交记录：父提交、逐题切分子提交与其图片页一并软删除。
 * 已终审/报告阶段不允许删除（保留成绩与报告可追溯性）；保留提交事件审计。
 */
async function actionPaperSubmissionRemove(payload) {
  const ctx = await requireStudent(payload)
  const submissionId = String(payload.paper_submission_id || payload.submission_id || '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 paper_submission_id')

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const events = await tableOf('submission_events')

  const found = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) return fail('SUBMISSION_NOT_FOUND', '整卷提交不存在', { submission_id: submissionId })
  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}
  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权删除该提交', { submission_id: submissionId })
  }
  if (data.is_deleted === true) return ok({ submission_id: submissionId, deleted: true, already: true })
  if (!paperSubmissionLib.isPaperSubmissionData(data)) {
    return fail('NOT_PAPER_SUBMISSION', '该记录不是整卷提交', { submission_id: submissionId })
  }
  const state = String(data.state || 'draft')
  if (STUDENT_REMOVABLE_STATES.indexOf(state) === -1) {
    return fail('SUBMISSION_LOCKED', '该提交已进入终审或报告阶段，不能删除', {
      submission_id: submissionId,
      state: state
    })
  }

  const at = new Date().toISOString()
  const removedChildren = []
  const childAll = await queryAllRows(db, submissions, function (q) {
    return q.eq('data->>paper_submission_id', submissionId)
  })
  const childRows = childAll.filter(function (childRow) {
    const cd = childRow && childRow.data && typeof childRow.data === 'object' ? childRow.data : {}
    return cd.is_deleted !== true
  })
  const childIds = childRows.map(function (childRow) { return String(childRow.id || '') }).filter(Boolean)
  for (const childRow of childRows) {
    const cd = childRow.data && typeof childRow.data === 'object' ? childRow.data : {}
    const updatedChild = await db
      .from(submissions)
      .update({
        data: Object.assign({}, cd, { is_deleted: true, deleted_at: at, deleted_by: ctx.uid }),
        updated_at: at
      })
      .eq('id', childRow.id)
    if (updatedChild.error) {
      logInternalError('paper submission remove child', updatedChild.error)
      return fail('PAPER_REMOVE_FAILED', '删除整卷提交记录失败，请重试', { submission_id: submissionId })
    }
    removedChildren.push(String(childRow.id))
  }

  // 软删除父提交下的整卷原图页 + 各子提交下的切分派生页
  const pageTargets = [submissionId].concat(childIds)
  let removedPages = 0
  for (const targetSubId of pageTargets) {
    const pageRows = await loadPagesOfSubmission(db, pagesTable, targetSubId)
    for (const pageRow of pageRows) {
      const pd = pageRow && pageRow.data && typeof pageRow.data === 'object' ? pageRow.data : {}
      const updatedPage = await db
        .from(pagesTable)
        .update({
          data: Object.assign({}, pd, { is_deleted: true, deleted_at: at, deleted_by: ctx.uid }),
          updated_at: at
        })
        .eq('id', pageRow.id)
      if (updatedPage.error) {
        logInternalError('paper submission remove page', updatedPage.error)
        return fail('PAPER_REMOVE_FAILED', '删除整卷提交图片失败，请重试', { submission_id: submissionId })
      }
      removedPages += 1
    }
  }

  const updatedParent = await db
    .from(submissions)
    .update({
      data: Object.assign({}, data, { is_deleted: true, deleted_at: at, deleted_by: ctx.uid }),
      updated_at: at
    })
    .eq('id', submissionId)
  if (updatedParent.error) {
    logInternalError('paper submission remove parent', updatedParent.error)
    return fail('PAPER_REMOVE_FAILED', '删除整卷提交记录失败，请重试', { submission_id: submissionId })
  }

  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: submissionId,
      paper_id: String(data.paper_id || ''),
      type: 'removed',
      from: state,
      to: 'removed',
      submission_mode: paperSubmissionLib.PAPER_SUBMISSION_MODE,
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: '学员删除整卷提交记录：' + removedChildren.length + ' 题切片 / ' + removedPages + ' 页图片',
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  return ok({
    submission_id: submissionId,
    deleted: true,
    removed_children: removedChildren.length,
    removed_pages: removedPages
  })
}


module.exports = {
  actionPaperSubmissionCheckImage,
  actionPaperSubmissionCreate,
  actionPaperSubmissionRemove,
  actionPaperSubmissionView
}
