'use strict'

/**
 * functions/student-api/actions/paper/actionsFlow.js
 *
 * 整卷提交 action：切分/提交/定稿/处理错误/自动分页（自 actions.js 拆出，只搬不改）。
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
const { autoAnalyzePaperPages } = require('./autoAnalyze')
const { failPaperContext, loadPaperContextForStudent, loadPaperSourcePages, paperPageDataOf, publishedQuestionsOf } = require('./context')
const { autoOrientPaperPages } = require('./orientation')
const { triggerPaperQueueWorker } = require('./queue')
const { applyPaperSplit } = require('./split')
const { buildPaperSubmissionView } = require('./view')

/**
 * 按题目切分整卷图片：整卷原件页保留在父提交下，按归属为各题生成切分页（一图多题时
 * 同一原图可派生到多题；多图一题时按原图上传顺序重排，可带按题裁切区域）。
 * 各题下面生成 draft 子提交供老师逐题 OCR 转写 / AI 初批。
 */
async function actionPaperSubmissionSplit(payload) {
  const ctx = await requireStudent(payload)
  const parentId = String(payload.paper_submission_id || '').trim()
  if (!parentId) return fail('BAD_ARGUMENT', '缺少 paper_submission_id')
  const splits = Array.isArray(payload.splits) ? payload.splits : []

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const events = await tableOf('submission_events')

  const found = await db.from(submissions).select('*').eq('id', parentId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) return fail('SUBMISSION_NOT_FOUND', '整卷提交不存在', { submission_id: parentId })
  const parentRow = rows[0]
  const parentData = parentRow.data && typeof parentRow.data === 'object' ? parentRow.data : {}
  if (String(parentData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该整卷提交', { submission_id: parentId })
  }
  if (!paperSubmissionLib.isPaperSubmissionData(parentData)) {
    return fail('NOT_PAPER_SUBMISSION', '该提交不是整卷提交', { submission_id: parentId })
  }
  if (String(parentData.state || '') !== 'draft') {
    return fail('SUBMISSION_NOT_DRAFT', '整卷提交已提交，不能再重新切分', {
      submission_id: parentId,
      state: parentData.state || ''
    })
  }
  const paperId = String(parentData.paper_id || '').trim()
  const info = await loadPaperContextForStudent(ctx, paperId)
  if (!info.ok) return failPaperContext(info)

  const pages = await loadPaperSourcePages(db, pagesTable, parentId)
  if (!pages.length) {
    return fail('NO_PAGES', '还没有可切分的作答图片，请先上传整卷图片', { submission_id: parentId })
  }

  // 先用未旋转的图片与提交的裁切坐标校验一次：切分请求本身不合法时不触发旋转等副作用
  const prePlan = paperSubmissionLib.planPageSplits({
    pages: pages,
    splits: splits,
    question_ids: info.publishedIds
  })
  if (!prePlan.ok) return fail(prePlan.code, prePlan.message, prePlan.detail)

  // 切分前自动判断方向并转正（含裁切坐标换算）；已判定过的页不重复判断
  const orientation = await autoOrientPaperPages(db, pagesTable, events, ctx, pages, splits)
  if (!orientation.ok) {
    return fail(orientation.code || 'AUTO_ROTATE_FAILED', orientation.message || '整卷图片自动转正失败', orientation.detail || undefined)
  }

  const plan = paperSubmissionLib.planPageSplits({
    pages: pages,
    splits: orientation.splits,
    question_ids: info.publishedIds
  })
  if (!plan.ok) return fail(plan.code, plan.message, plan.detail)

  const applied = await applyPaperSplit(
    db,
    submissions,
    pagesTable,
    events,
    ctx,
    parentRow,
    parentData,
    info,
    plan,
    orientation.report
  )
  if (!applied.ok) return fail(applied.code || 'PAPER_SPLIT_FAILED', applied.message || '保存切分结果失败', applied.detail || undefined)

  const view = await buildPaperSubmissionView(ctx, paperId, parentId)
  if (!view.ok) return fail(view.code || 'PAPER_LOAD_FAILED', view.message || '读取切分结果失败', view.detail || undefined)
  const { db: _db, info: _info, ...viewBody } = view
  return ok(Object.assign({}, viewBody, {
    auto_orientation: {
      rotated_count: orientation.rotatedCount,
      pages: orientation.report
    }
  }))
}

/** 学员提交整卷：先把图片提交入库（草稿→待初批），成功即返回；方向判断/识别/切图由后台处理 */
async function actionPaperSubmissionSubmit(payload) {
  const ctx = await requireStudent(payload)
  const parentId = String(payload.paper_submission_id || '').trim()
  if (!parentId) return fail('BAD_ARGUMENT', '缺少 paper_submission_id')

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const events = await tableOf('submission_events')

  const found = await db.from(submissions).select('*').eq('id', parentId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) return fail('SUBMISSION_NOT_FOUND', '整卷提交不存在', { submission_id: parentId })
  const parentRow = rows[0]
  const parentData = parentRow.data && typeof parentRow.data === 'object' ? parentRow.data : {}
  if (String(parentData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该整卷提交', { submission_id: parentId })
  }
  if (!paperSubmissionLib.isPaperSubmissionData(parentData)) {
    return fail('NOT_PAPER_SUBMISSION', '该提交不是整卷提交', { submission_id: parentId })
  }
  if (parentData.is_deleted === true) {
    return fail('SUBMISSION_NOT_FOUND', '整卷提交记录不存在', { submission_id: parentId })
  }
  const parentState = String(parentData.state || '')
  if (parentState === 'queued_initial') {
    // 幂等：已提交过直接返回，不重复写库
    const auto = parentData.auto_processing && typeof parentData.auto_processing === 'object' ? parentData.auto_processing : {}
    return ok({
      submission_id: parentId,
      paper_id: String(parentData.paper_id || ''),
      state: parentState,
      submitted_at: String(parentData.submitted_at || ''),
      processing: String(auto.status || 'queued'),
      page_count: Number(parentData.page_count) || 0,
      already: true
    })
  }
  if (parentState !== 'draft') {
    return fail('ILLEGAL_TRANSITION', '整卷提交已提交过，不能重复提交', {
      submission_id: parentId,
      state: parentState
    })
  }
  const pages = await loadPaperSourcePages(db, pagesTable, parentId)
  if (!pages.length) {
    return fail('NO_PAGES', '还没有可提交的作答图片，请先上传整卷图片', { submission_id: parentId })
  }
  // 提交前再次校验每页质量：不合格的图片不允许进入后台识别队列。
  // 上传时 page.add / page.update 已做过质检并写了 page_quality 缓存，这里优先读缓存（不再重复解码）；
  // 缓存缺失（老数据/被改图）时回退到实际解码判定。
  for (let qi = 0; qi < pages.length; qi += 1) {
    const qpd = paperPageDataOf(pages[qi])
    const cached = qpd.page_quality && typeof qpd.page_quality === 'object' ? qpd.page_quality : null
    const qCheck =
      cached && typeof cached.passed === 'boolean'
        ? cached
        : paperQualityLib.analyzeImageQuality(String(qpd.image_data || ''))
    if (!qCheck.passed) {
      const qNo = Number(qpd.page_no) || qi + 1
      return fail(qCheck.code || 'IMAGE_QUALITY_REJECTED', '第 ' + qNo + ' 页：' + (qCheck.message || '图片质量不符合识别要求，请重拍'), {
        submission_id: parentId,
        page_no: qNo,
        metrics: qCheck.metrics,
        reasons: qCheck.reasons || []
      })
    }
  }

  const at = new Date().toISOString()
  const nextParentData = Object.assign({}, parentData, {
    state: 'queued_initial',
    queue_active: true,
    submitted_at: at,
    queued_initial_at: at,
    state_updated_by: ctx.uid,
    state_updated_at: at,
    page_count: pages.length,
    auto_processing: {
      status: 'queued',
      queued_at: at,
      updated_at: at,
      total_pages: pages.length,
      done_pages: 0,
      attempts: 0,
      note: '已进入后台处理队列：等待逐页方向判断/转正、去边、识别题目并按题切分'
    },
    revision: (Number(parentData.revision) || 1) + 1
  })
  const updatedParent = await db
    .from(submissions)
    .update({ data: nextParentData, updated_at: at })
    .eq('id', parentId)
  if (updatedParent.error) {
    logInternalError('paper submit update parent', updatedParent.error)
    return fail('PAPER_SUBMIT_FAILED', '提交整卷记录失败，请重试', { submission_id: parentId })
  }
  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: parentId,
      paper_id: String(parentData.paper_id || ''),
      type: 'transition',
      from: 'draft',
      to: 'queued_initial',
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: String(payload.reason || '学员提交整卷：图片已保存入库，后台自动处理（方向判断/转正、去边、识别题目并按题切分）'),
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  // 写库成功：提交完成，后台队列异步处理（不阻塞本次响应，学员无需等待或停留）
  triggerPaperQueueWorker()

  return ok({
    submission_id: parentId,
    paper_id: String(parentData.paper_id || ''),
    state: 'queued_initial',
    submitted_at: at,
    processing: 'queued',
    page_count: pages.length,
    already: false
  })
}

/**
 * 后台处理收尾：页面方向/题目归属全部完成后，按存储的 auto_question_map 生成逐题子提交与切片，
 * 子提交直接进入待初批（queued_initial）。学员提交成功后由后台逐页处理并调用；可重试（幂等）。
 */
async function actionPaperSubmissionFinalize(payload) {
  const ctx = await requireStudent(payload)
  const parentId = String(payload.paper_submission_id || '').trim()
  if (!parentId) return fail('BAD_ARGUMENT', '缺少 paper_submission_id')

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const events = await tableOf('submission_events')

  const found = await db.from(submissions).select('*').eq('id', parentId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) return fail('SUBMISSION_NOT_FOUND', '整卷提交不存在', { submission_id: parentId })
  const parentRow = rows[0]
  const parentData = parentRow.data && typeof parentRow.data === 'object' ? parentRow.data : {}
  if (String(parentData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该整卷提交', { submission_id: parentId })
  }
  if (!paperSubmissionLib.isPaperSubmissionData(parentData) || parentData.is_deleted === true) {
    return fail('NOT_PAPER_SUBMISSION', '该提交不是整卷提交', { submission_id: parentId })
  }
  const parentState = String(parentData.state || '')
  if (parentState === 'draft') {
    return fail('SUBMISSION_NOT_SUBMITTED', '整卷尚未提交，不能进行后台切分', { submission_id: parentId })
  }
  if (parentData.split_done === true) {
    const doneChildIds = Array.isArray(parentData.child_submission_ids) ? parentData.child_submission_ids : []
    return ok({
      submission_id: parentId,
      done: true,
      already: true,
      state: parentState,
      question_count: doneChildIds.length,
      page_count: Number(parentData.page_count) || 0,
      slice_count: Number(parentData.slice_count) || 0,
      child_submission_ids: doneChildIds
    })
  }
  const paperId = String(parentData.paper_id || '').trim()
  const info = await loadPaperContextForStudent(ctx, paperId)
  if (!info.ok) return failPaperContext(info)
  const pages = await loadPaperSourcePages(db, pagesTable, parentId)
  if (!pages.length) return fail('NO_PAGES', '还没有可处理的作答图片', { submission_id: parentId })

  const storedModelResults = {}
  const pendingPageIds = []
  pages.forEach(function (page) {
    const pd = paperPageDataOf(page)
    const pid = String(page.id || page.page_id || '')
    if (!pid) return
    const ready =
      pd.orientation_checked === true &&
      pd.auto_assign_checked === true &&
      pd.auto_assign_source === 'vision' &&
      Array.isArray(pd.auto_question_map) &&
      pd.auto_question_map.length > 0
    if (!ready) {
      pendingPageIds.push(pid)
      return
    }
    storedModelResults[pid] = {
      rotate: 0,
      confidence: Number(pd.orientation_confidence) || 0.9,
      items: pd.auto_question_map.map(function (item) {
        return { label: String((item && item.question_id) || ''), crop: item && item.crop ? item.crop : null }
      })
    }
  })
  if (pendingPageIds.length) {
    return fail('AUTO_ANALYZE_NOT_READY', '还有 ' + pendingPageIds.length + ' 页作答图片未完成后台识别，请稍后重试', {
      submission_id: parentId,
      pending_pages: pendingPageIds
    })
  }

  const collective = paperAutoAssignLib.planAutoAssignments({
    pages: pages.map(function (page) { return { id: page.id || page.page_id || '' } }),
    questions: publishedQuestionsOf(info),
    modelResults: storedModelResults
  })
  if (collective.missingPages > 0) {
    return fail('AUTO_ASSIGN_INCOMPLETE', '有 ' + collective.missingPages + ' 页作答图片未识别出所属题目，请在提交记录中重试后台处理', {
      submission_id: parentId,
      missing_pages: collective.pageReports.filter(function (item) { return item.source !== 'vision' }).map(function (item) { return item.page_id })
    })
  }
  if (collective.uncoveredQuestionIds.length > 0) {
    return fail('AUTO_ASSIGN_INCOMPLETE', '视觉模型未识别到部分题目的作答区域（' + collective.uncoveredQuestionIds.length + ' 题），请在提交记录中重试后台处理', {
      submission_id: parentId,
      uncovered_question_ids: collective.uncoveredQuestionIds
    })
  }
  const autoPlan = paperSubmissionLib.planPageSplits({
    pages: pages,
    splits: collective.assignments,
    question_ids: info.publishedIds
  })
  if (!autoPlan.ok) return fail(autoPlan.code, autoPlan.message, autoPlan.detail)

  const reportByPage = {}
  collective.pageReports.forEach(function (item) {
    reportByPage[item.page_id] = item
  })
  const orientationReport = pages.map(function (page, index) {
    const pd = paperPageDataOf(page)
    const pid = String(page.id || page.page_id || '')
    const planReport = reportByPage[pid] || { source: 'missing', uncertain: true, question_ids: [] }
    return {
      page_id: pid,
      page_no: Number(pd.page_no) || index + 1,
      rotate: Number(pd.auto_rotate) || 0,
      source: planReport.source === 'vision' ? 'vision' : 'missing',
      confidence: Number(pd.orientation_confidence) || 0,
      uncertain: Boolean(planReport.uncertain),
      question_ids: Array.isArray(planReport.question_ids) ? planReport.question_ids : []
    }
  })

  const applied = await applyPaperSplit(
    db,
    submissions,
    pagesTable,
    events,
    ctx,
    parentRow,
    parentData,
    info,
    autoPlan,
    orientationReport,
    { childState: 'queued_initial', at: new Date().toISOString() }
  )
  if (!applied.ok) {
    return fail(applied.code || 'PAPER_SPLIT_FAILED', applied.message || '后台切分失败', applied.detail || undefined)
  }
  const refreshed = await db.from(submissions).select('*').eq('id', parentId).limit(1)
  const freshRow = Array.isArray(refreshed.data) && refreshed.data.length ? refreshed.data[0] : parentRow
  const freshData = freshRow && freshRow.data && typeof freshRow.data === 'object' ? freshRow.data : parentData
  const finishedAt = new Date().toISOString()
  const prevAuto = parentData.auto_processing && typeof parentData.auto_processing === 'object' ? parentData.auto_processing : {}
  const autoReport = {
    status: 'done',
    started_at: String(prevAuto.started_at || finishedAt),
    updated_at: finishedAt,
    finished_at: finishedAt,
    total_pages: autoPlan.total_pages,
    done_pages: pages.length,
    rotated_count: orientationReport.filter(function (item) { return item.rotate !== 0 }).length,
    uncertain_pages: 0,
    fallback_pages: 0,
    uncovered_question_ids: collective.uncoveredQuestionIds,
    vision_used: true,
    question_count: applied.splitMeta.length,
    page_count: autoPlan.total_pages,
    slice_count: autoPlan.total_assignments,
    pages: orientationReport
  }
  await db
    .from(submissions)
    .update({ data: Object.assign({}, freshData, { auto_processing: autoReport }), updated_at: finishedAt })
    .eq('id', parentId)

  return ok({
    submission_id: parentId,
    done: true,
    already: false,
    state: String(freshData.state || 'queued_initial'),
    question_count: applied.splitMeta.length,
    page_count: autoPlan.total_pages,
    slice_count: autoPlan.total_assignments,
    child_submission_ids: applied.childIds,
    auto_processing: autoReport
  })
}

/** 记录后台处理失败原因（学员端后台流程捕获到错误时调用；不改变提交状态，记录仍保留可重试） */
async function actionPaperSubmissionProcessError(payload) {
  const ctx = await requireStudent(payload)
  const parentId = String(payload.paper_submission_id || '').trim()
  if (!parentId) return fail('BAD_ARGUMENT', '缺少 paper_submission_id')
  const message = String(payload.message || '后台处理失败').slice(0, 300)

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const events = await tableOf('submission_events')
  const found = await db.from(submissions).select('*').eq('id', parentId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) return fail('SUBMISSION_NOT_FOUND', '整卷提交不存在', { submission_id: parentId })
  const parentRow = rows[0]
  const parentData = parentRow.data && typeof parentRow.data === 'object' ? parentRow.data : {}
  if (String(parentData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该整卷提交', { submission_id: parentId })
  }
  if (String(parentData.state || '') !== 'queued_initial' || parentData.split_done === true) {
    return ok({ submission_id: parentId, updated: false })
  }
  const at = new Date().toISOString()
  const prevAuto = parentData.auto_processing && typeof parentData.auto_processing === 'object' ? parentData.auto_processing : {}
  const nextAuto = Object.assign({}, prevAuto, { status: 'failed', updated_at: at, failed_at: at, error: message })
  const updated = await db
    .from(submissions)
    .update({
      data: Object.assign({}, parentData, {
        auto_processing: nextAuto,
        revision: (Number(parentData.revision) || 1) + 1
      }),
      updated_at: at
    })
    .eq('id', parentId)
  if (updated.error) {
    logInternalError('paper process error update', updated.error)
    return fail('PAPER_PROCESS_FAILED', '记录后台处理状态失败', { submission_id: parentId })
  }
  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: parentId,
      paper_id: String(parentData.paper_id || ''),
      type: 'paper_process_failed',
      from: 'queued_initial',
      to: 'queued_initial',
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: '后台处理失败：' + message,
      created_at: at
    },
    created_at: at,
    updated_at: at
  })
  return ok({ submission_id: parentId, updated: true, status: 'failed', error: message })
}

/**
 * 逐页自动预处理（学员草稿整卷，每次只处理一页）：判断该页方向并转正 +
 * 调用视觉模型识别该页包含哪些题目及按题裁切区域，结果固化到该页数据。
 * 拆成逐页请求是为了避免一次提交里连续调用多次视觉模型超过 HTTP 网关/函数超时（524）。
 */
async function actionPaperSubmissionAutoPage(payload) {
  const ctx = await requireStudent(payload)
  const parentId = String(payload.paper_submission_id || '').trim()
  const pageId = String(payload.page_id || '').trim()
  if (!parentId) return fail('BAD_ARGUMENT', '缺少 paper_submission_id')
  if (!pageId) return fail('BAD_ARGUMENT', '缺少 page_id')

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const events = await tableOf('submission_events')

  const found = await db.from(submissions).select('*').eq('id', parentId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) return fail('SUBMISSION_NOT_FOUND', '整卷提交不存在', { submission_id: parentId })
  const parentRow = rows[0]
  const parentData = parentRow.data && typeof parentRow.data === 'object' ? parentRow.data : {}
  if (String(parentData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该整卷提交', { submission_id: parentId })
  }
  if (!paperSubmissionLib.isPaperSubmissionData(parentData)) {
    return fail('NOT_PAPER_SUBMISSION', '该提交不是整卷提交', { submission_id: parentId })
  }
  const autoPageState = String(parentData.state || '')
  if (autoPageState !== 'draft' && autoPageState !== 'queued_initial') {
    return fail('SUBMISSION_NOT_DRAFT', '整卷提交已进入批阅流程，不能再修改图片', {
      submission_id: parentId,
      state: autoPageState
    })
  }
  if (parentData.split_done === true) {
    return ok({ page_id: pageId, processed: true, rotated: 0, source: 'vision', uncertain: false, vision_used: true, remaining: 0, already: true })
  }
  const paperId = String(parentData.paper_id || '').trim()
  const info = await loadPaperContextForStudent(ctx, paperId)
  if (!info.ok) return failPaperContext(info)

  const pages = await loadPaperSourcePages(db, pagesTable, parentId)
  const target = pages.find(function (page) { return String(page.id || page.page_id || '') === pageId })
  if (!target) return fail('PAGE_NOT_FOUND', '整卷图片不存在，请刷新后重试', { submission_id: parentId, page_id: pageId })

  const processed = await autoAnalyzePaperPages(db, pagesTable, events, ctx, info, [target], { allowVision: true })
  if (!processed.ok) {
    return fail(processed.code || 'AUTO_ANALYZE_FAILED', processed.message || '该页图片自动识别失败', processed.detail || undefined)
  }
  const report = processed.report.length ? processed.report[0] : null
  const fresh = await loadPaperSourcePages(db, pagesTable, parentId)
  const remaining = fresh.filter(function (page) {
    return page && (page.orientation_checked !== true || page.auto_assign_checked !== true)
  }).length
  if (autoPageState === 'queued_initial') {
    // 后台处理中的记录：回写进度，便于学员端提交记录展示（不改变提交状态与切分结果）
    const at = new Date().toISOString()
    const prevAuto = parentData.auto_processing && typeof parentData.auto_processing === 'object' ? parentData.auto_processing : {}
    await db
      .from(submissions)
      .update({
        data: Object.assign({}, parentData, {
          auto_processing: Object.assign({}, prevAuto, {
            status: 'processing',
            updated_at: at,
            total_pages: fresh.length,
            done_pages: fresh.length - remaining
          })
        }),
        updated_at: at
      })
      .eq('id', parentId)
  }

  return ok({
    page_id: pageId,
    processed: true,
    rotated: report ? Number(report.rotate) || 0 : 0,
    source: report ? String(report.source || '') : '',
    uncertain: report ? Boolean(report.uncertain) : false,
    vision_used: Boolean(processed.visionUsed),
    remaining: remaining
  })
}


module.exports = {
  actionPaperSubmissionAutoPage,
  actionPaperSubmissionFinalize,
  actionPaperSubmissionProcessError,
  actionPaperSubmissionSplit,
  actionPaperSubmissionSubmit
}
