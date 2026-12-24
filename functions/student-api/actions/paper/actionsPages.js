'use strict'

/**
 * functions/student-api/actions/paper/actionsPages.js
 *
 * 整卷提交 action：加页/改页/删页（自 actions.js 拆出，只搬不改）。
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
const { discardPaperChildren, loadPaperSourcePages, paperParentResetSplitPatch } = require('./context')
const { parseImageDataUrl } = require('../submission/actions')

/** 上传一页到整卷提交草稿（上传时还未切分到具体题目，切分时再落到各子提交） */
async function actionPaperSubmissionPageAdd(payload) {
  const ctx = await requireStudent(payload)
  const parentId = String(payload.paper_submission_id || payload.submission_id || '').trim()
  const uploadId = String(payload.upload_id || '').trim()
  if (!parentId) return fail('BAD_ARGUMENT', '缺少 paper_submission_id')
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(uploadId)) {
    return fail('BAD_ARGUMENT', '缺少合法的 upload_id（1–80 位字母、数字、下划线或短横线）')
  }
  const parsedImage = parseImageDataUrl(payload.image_data)
  if (!parsedImage.ok) return fail(parsedImage.code, parsedImage.message)

  // 提交前质量检查：分辨率/曝光/空白/清晰度不达标的图片不写入数据库，直接返回失败原因
  const pageQuality = paperQualityLib.analyzeImageQuality(parsedImage.dataUrl)
  if (!pageQuality.passed) {
    return fail(pageQuality.code || 'IMAGE_QUALITY_REJECTED', pageQuality.message || '图片质量不符合识别要求，请重拍', {
      metrics: pageQuality.metrics,
      reasons: pageQuality.reasons || []
    })
  }

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const events = await tableOf('submission_events')

  const found = await db.from(submissions).select('*').eq('id', parentId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) return fail('SUBMISSION_NOT_FOUND', '整卷提交不存在', { submission_id: parentId })
  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}
  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该整卷提交', { submission_id: parentId })
  }
  if (!paperSubmissionLib.isPaperSubmissionData(data)) {
    return fail('NOT_PAPER_SUBMISSION', '该提交不是整卷提交，不能用整卷上传入口', { submission_id: parentId })
  }
  if (String(data.state || '') !== 'draft') {
    return fail('SUBMISSION_NOT_DRAFT', '整卷提交已提交，不能再追加图片', {
      submission_id: parentId,
      state: data.state || ''
    })
  }

  const existingUpload = await db
    .from(pagesTable)
    .select('*')
    .eq('data->>paper_submission_id', parentId)
    .eq('data->>upload_id', uploadId)
    .limit(1)
  const existingRows = (Array.isArray(existingUpload.data) ? existingUpload.data : []).filter(function (p) {
    const pd = p && p.data && typeof p.data === 'object' ? p.data : {}
    return pd.is_deleted !== true && String(pd.submission_id || '') === parentId && pd.page_role !== paperSubmissionLib.PAPER_PAGE_ROLE_DERIVED
  })
  if (existingRows.length) {
    const ed = existingRows[0].data && typeof existingRows[0].data === 'object' ? existingRows[0].data : {}
    return ok({
      page_id: existingRows[0].id,
      submission_id: parentId,
      paper_submission_id: parentId,
      page_no: Number(ed.page_no) || 1,
      upload_seq: Number(ed.upload_seq) || Number(ed.page_no) || 1,
      upload_id: uploadId,
      page_count: Number(data.page_count) || 0,
      already: true
    })
  }

  let existingPages = await loadPaperSourcePages(db, pagesTable, parentId)
  if (existingPages.length >= MAX_PAPER_PAGES) {
    return fail('PAGE_LIMIT_EXCEEDED', '整卷提交最多上传 ' + MAX_PAPER_PAGES + ' 页作答图片', {
      max: MAX_PAPER_PAGES,
      submission_id: parentId
    })
  }
  let maxSeq = 0
  existingPages.forEach(function (p) {
    const pd = p && p.data && typeof p.data === 'object' ? p.data : p
    const n = Number(pd.upload_seq)
    const pn = Number(pd.page_no)
    if (Number.isFinite(n) && n > maxSeq) maxSeq = n
    if (Number.isFinite(pn) && pn > maxSeq) maxSeq = pn
  })
  const nextSeq = maxSeq + 1
  const at = new Date().toISOString()
  const pageId = 'sp_' + require('node:crypto').randomBytes(12).toString('hex')
  const rawName = String(payload.name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 120)
  const width = Math.max(0, Math.min(20000, Math.round(Number(payload.width) || 0)))
  const height = Math.max(0, Math.min(20000, Math.round(Number(payload.height) || 0)))
  const pageData = {
    submission_id: parentId,
    paper_submission_id: parentId,
    paper_id: String(data.paper_id || ''),
    assignment_id: '',
    question_id: null,
    student_uid: ctx.uid,
    class_id: String(data.class_id || ctx.classId || ''),
    page_no: nextSeq,
    upload_seq: nextSeq,
    upload_id: uploadId,
    mime: parsedImage.mime,
    width: width,
    height: height,
    size: parsedImage.bytes,
    name: rawName,
    image_data: parsedImage.dataUrl,
    // 保留学员上传的原图（后续转正/去边/重新切分都从这里重新派生，避免反复处理损坏原图与边框）
    original_image_data: parsedImage.dataUrl,
    original_width: width,
    original_height: height,
    original_size: parsedImage.bytes,
    // 上传时的质量检查结果（metrics）：submit 复核时直接读缓存，避免同一张图重复解码
    page_quality: {
      passed: pageQuality.passed === true,
      code: pageQuality.code || '',
      message: pageQuality.message || '',
      metrics: pageQuality.metrics || {},
      reasons: pageQuality.reasons || [],
      checked_at: at
    },
    ocr_text: '',
    page_role: paperSubmissionLib.PAPER_PAGE_ROLE_SOURCE,
    source: 'student_paper_photo',
    created_at: at
  }
  const inserted = await db.from(pagesTable).insert({
    id: pageId,
    owner_id: ctx.uid,
    data: pageData,
    created_at: at,
    updated_at: at
  })
  if (inserted.error) {
    logInternalError('paper page insert', inserted.error)
    return fail('PAGE_SAVE_FAILED', '整卷作答图片保存失败，请重试', { submission_id: parentId })
  }

  const nextCount = existingPages.length + 1
  // 追加/修改整卷原图后，之前按旧图切分的草稿子提交作废，需重新保存切分
  const hadSplit = Boolean(data.split_done) || (Array.isArray(data.child_submission_ids) && data.child_submission_ids.length > 0)
  if (hadSplit) await discardPaperChildren(db, submissions, parentId)
  const baseParent = hadSplit ? paperParentResetSplitPatch(data) : data
  await db
    .from(submissions)
    .update({
      data: Object.assign({}, baseParent, {
        page_count: nextCount,
        revision: (Number(data.revision) || 1) + 1
      }),
      updated_at: at
    })
    .eq('id', parentId)

  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: parentId,
      paper_id: String(data.paper_id || ''),
      type: 'page_added',
      from: 'draft',
      to: 'draft',
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: '上传整卷作答图片第 ' + nextSeq + ' 页（待切分到题目）',
      page_id: pageId,
      page_no: nextSeq,
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  return ok({
    page_id: pageId,
    submission_id: parentId,
    paper_submission_id: parentId,
    page_no: nextSeq,
    upload_seq: nextSeq,
    upload_id: uploadId,
    mime: parsedImage.mime,
    width: width,
    height: height,
    size: parsedImage.bytes,
    page_count: nextCount,
    already: false
  })
}

/**
 * 修改整卷原图（旋转矫正 / 裁剪）：只允许在整卷草稿、本人来源页上更新图片。
 * 图片变化后旧的按题切分失效（草稿子提交作废），需重新保存切分。
 */
async function actionPaperSubmissionPageUpdate(payload) {
  const ctx = await requireStudent(payload)
  const pageId = String(payload.page_id || '').trim()
  if (!pageId) return fail('BAD_ARGUMENT', '缺少 page_id')
  const parsedImage = parseImageDataUrl(payload.image_data)
  if (!parsedImage.ok) return fail(parsedImage.code, parsedImage.message)

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const events = await tableOf('submission_events')

  const pageRes = await db.from(pagesTable).select('*').eq('id', pageId).limit(1)
  const pageRows = Array.isArray(pageRes.data) ? pageRes.data : []
  if (!pageRows.length) return fail('PAGE_NOT_FOUND', '作答图片不存在', { page_id: pageId })
  const pageRow = pageRows[0]
  const pageData = pageRow.data && typeof pageRow.data === 'object' ? pageRow.data : {}
  if (String(pageData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权修改该作答图片', { page_id: pageId })
  }
  if (pageData.is_deleted === true || pageData.page_role === paperSubmissionLib.PAPER_PAGE_ROLE_DERIVED) {
    return fail('NOT_PAPER_SOURCE_PAGE', '只能修改整卷上传的原图（切分出的题目页请在整卷面板重新切分）', {
      page_id: pageId
    })
  }
  const parentId = String(pageData.paper_submission_id || pageData.submission_id || '').trim()
  const parentRes = await db.from(submissions).select('*').eq('id', parentId).limit(1)
  const parentRow = Array.isArray(parentRes.data) && parentRes.data.length ? parentRes.data[0] : null
  if (!parentRow) return fail('SUBMISSION_NOT_FOUND', '整卷提交不存在', { submission_id: parentId })
  const parentData = parentRow.data && typeof parentRow.data === 'object' ? parentRow.data : {}
  if (String(parentData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该整卷提交', { submission_id: parentId })
  }
  if (!paperSubmissionLib.isPaperSubmissionData(parentData)) {
    return fail('NOT_PAPER_SUBMISSION', '该提交不是整卷提交', { submission_id: parentId })
  }
  if (String(parentData.state || '') !== 'draft') {
    return fail('SUBMISSION_NOT_DRAFT', '整卷提交已提交，不能再修改图片', {
      submission_id: parentId,
      state: parentData.state || ''
    })
  }

  const at = new Date().toISOString()
  const width = Math.max(0, Math.min(20000, Math.round(Number(payload.width) || 0)))
  const height = Math.max(0, Math.min(20000, Math.round(Number(payload.height) || 0)))
  // 改图（旋转/裁剪）也要重新质检：否则 submit 会读到旧的 page_quality 缓存，漏掉改后不合格的图
  const updatedQuality = paperQualityLib.analyzeImageQuality(parsedImage.dataUrl)
  if (!updatedQuality.passed) {
    return fail(updatedQuality.code || 'IMAGE_QUALITY_REJECTED', updatedQuality.message || '图片质量不符合识别要求，请重拍', {
      page_id: pageId,
      metrics: updatedQuality.metrics,
      reasons: updatedQuality.reasons || []
    })
  }
  const updated = await db
    .from(pagesTable)
    .update({
      data: Object.assign({}, pageData, {
        image_data: parsedImage.dataUrl,
        original_image_data: parsedImage.dataUrl,
        original_width: width || pageData.width || 0,
        original_height: height || pageData.height || 0,
        original_size: parsedImage.bytes,
        mime: parsedImage.mime,
        width: width || pageData.width || 0,
        height: height || pageData.height || 0,
        size: parsedImage.bytes,
        page_quality: {
          passed: updatedQuality.passed === true,
          code: updatedQuality.code || '',
          message: updatedQuality.message || '',
          metrics: updatedQuality.metrics || {},
          reasons: updatedQuality.reasons || [],
          checked_at: at
        },
        image_updated_at: at
      }),
      updated_at: at
    })
    .eq('id', pageId)
  if (updated.error) {
    logInternalError('paper page update', updated.error)
    return fail('PAGE_UPDATE_FAILED', '保存旋转/裁剪后的作答图片失败，请重试', { page_id: pageId })
  }

  const hadSplit = Boolean(parentData.split_done) || (Array.isArray(parentData.child_submission_ids) && parentData.child_submission_ids.length > 0)
  if (hadSplit) await discardPaperChildren(db, submissions, parentId)
  const nextParentData = Object.assign(
    {},
    hadSplit ? paperParentResetSplitPatch(parentData) : parentData,
    { revision: (Number(parentData.revision) || 1) + 1 }
  )
  await db
    .from(submissions)
    .update({ data: nextParentData, updated_at: at })
    .eq('id', parentId)
  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: parentId,
      paper_submission_id: parentId,
      page_id: pageId,
      type: 'page_updated',
      from: 'draft',
      to: 'draft',
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: '旋转/裁剪整卷作答图片' + (hadSplit ? '（旧切分已重置，需重新保存切分）' : ''),
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  return ok({
    page_id: pageId,
    paper_submission_id: parentId,
    width: width || pageData.width || 0,
    height: height || pageData.height || 0,
    split_reset: hadSplit,
    updated_at: at
  })
}

/** 删除一页整卷原图（仅草稿；删除后重置按题切分并重排剩余页序） */
async function actionPaperSubmissionPageRemove(payload) {
  const ctx = await requireStudent(payload)
  const pageId = String(payload.page_id || '').trim()
  if (!pageId) return fail('BAD_ARGUMENT', '缺少 page_id')

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const events = await tableOf('submission_events')

  const pageRes = await db.from(pagesTable).select('*').eq('id', pageId).limit(1)
  const pageRows = Array.isArray(pageRes.data) ? pageRes.data : []
  if (!pageRows.length) return fail('PAGE_NOT_FOUND', '作答图片不存在', { page_id: pageId })
  const pageRow = pageRows[0]
  const pageData = pageRow.data && typeof pageRow.data === 'object' ? pageRow.data : {}
  if (String(pageData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权删除该作答图片', { page_id: pageId })
  }
  if (pageData.is_deleted === true || pageData.page_role === paperSubmissionLib.PAPER_PAGE_ROLE_DERIVED) {
    return fail('NOT_PAPER_SOURCE_PAGE', '只能删除整卷上传的原图', { page_id: pageId })
  }
  const parentId = String(pageData.paper_submission_id || pageData.submission_id || '').trim()
  const parentRes = await db.from(submissions).select('*').eq('id', parentId).limit(1)
  const parentRow = Array.isArray(parentRes.data) && parentRes.data.length ? parentRes.data[0] : null
  if (!parentRow) return fail('SUBMISSION_NOT_FOUND', '整卷提交不存在', { submission_id: parentId })
  const parentData = parentRow.data && typeof parentRow.data === 'object' ? parentRow.data : {}
  if (String(parentData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该整卷提交', { submission_id: parentId })
  }
  if (!paperSubmissionLib.isPaperSubmissionData(parentData)) {
    return fail('NOT_PAPER_SUBMISSION', '该提交不是整卷提交', { submission_id: parentId })
  }
  if (String(parentData.state || '') !== 'draft') {
    return fail('SUBMISSION_NOT_DRAFT', '整卷提交已提交，不能再删除图片', {
      submission_id: parentId,
      state: parentData.state || ''
    })
  }

  const at = new Date().toISOString()
  const removed = await db
    .from(pagesTable)
    .update({
      data: Object.assign({}, pageData, { is_deleted: true, deleted_at: at }),
      updated_at: at
    })
    .eq('id', pageId)
  if (removed.error) {
    logInternalError('paper page remove', removed.error)
    return fail('PAGE_REMOVE_FAILED', '删除整卷作答图片失败，请重试', { page_id: pageId })
  }

  // 剩余来源页按原上传顺序重排页序，标签连续
  const remaining = await loadPaperSourcePages(db, pagesTable, parentId)
  for (let i = 0; i < remaining.length; i += 1) {
    const p = remaining[i]
    const pd = p && p.data && typeof p.data === 'object' ? p.data : p || {}
    const nextNo = i + 1
    if (Number(pd.page_no) === nextNo && Number(pd.upload_seq) === nextNo) continue
    await db
      .from(pagesTable)
      .update({
        data: Object.assign({}, pd, { page_no: nextNo, upload_seq: nextNo }),
        updated_at: at
      })
      .eq('id', p.id)
  }

  const hadSplit = Boolean(parentData.split_done) || (Array.isArray(parentData.child_submission_ids) && parentData.child_submission_ids.length > 0)
  if (hadSplit) await discardPaperChildren(db, submissions, parentId)
  const nextParentData = Object.assign(
    {},
    hadSplit ? paperParentResetSplitPatch(parentData) : parentData,
    {
      page_count: remaining.length,
      revision: (Number(parentData.revision) || 1) + 1
    }
  )
  await db
    .from(submissions)
    .update({ data: nextParentData, updated_at: at })
    .eq('id', parentId)
  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: parentId,
      paper_submission_id: parentId,
      page_id: pageId,
      type: 'page_removed',
      from: 'draft',
      to: 'draft',
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: '删除整卷作答图片' + (hadSplit ? '（旧切分已重置，需重新保存切分）' : ''),
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  return ok({
    page_id: pageId,
    paper_submission_id: parentId,
    removed: true,
    page_count: remaining.length,
    split_reset: hadSplit
  })
}


module.exports = {
  actionPaperSubmissionPageAdd,
  actionPaperSubmissionPageRemove,
  actionPaperSubmissionPageUpdate
}
