'use strict'

/**
 * functions/student-api/actions/submission/actions.js
 *
 * 学员作答域 action：作业读取、提交创建/列表/详情、答案保存、单页图片、状态推进（自 actions.js 拆出，只搬不改）。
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
const { pageForView } = require('../paper/context')

async function actionAssignmentList(payload) {
  const ctx = await requireStudent(payload)
  const limit = Math.min(Math.max(Number(payload.limit) || 50, 1), MAX_LIMIT)

  if (!ctx.classId) {
    return ok({
      items: [],
      total: 0,
      scope_enforced: true,
      scope_note: '学员记录缺少班级，请联系老师补登'
    })
  }

  const { db } = await getDb()
  const assignments = await tableOf('assignments')
  const questions = await tableOf('questions')
  const papers = await tableOf('papers')
  const submissions = await tableOf('submissions')

  const result = await db
    .from(assignments)
    .select('*')
    .eq('data->>class_id', ctx.classId)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (result.error) {
    logInternalError('assignment list', result.error)
    return fail('ASSIGNMENT_LIST_FAILED', '作业列表读取失败，请重试')
  }

  const rows = Array.isArray(result.data) ? result.data : []

  // join 题目内容：逐条取（学员端数据量小，N 次查询可接受）
  const items = []
  for (const row of rows) {
    const aData = row.data && typeof row.data === 'object' ? row.data : {}
    const qid = String(aData.question_id || '')

    let questionRow = null
    if (qid) {
      const qr = await db.from(questions).select('*').eq('id', qid).limit(1)
      const list = Array.isArray(qr.data) ? qr.data : []
      questionRow = list.length ? list[0] : null
    }

    const paperRow = await loadPaperRow(db, papers, questionRow)
    items.push(attachPaperMaterial(mergeForStudent(row, questionRow), paperRow))
  }

  // 附上「我的提交」摘要（状态 / 页数 / 提交时间），供学员卡片显示是否已提交、是否可继续上传
  // 注意：这里只是附加信息，读取失败不应挡住作业列表（也不能直接对查询构造器链 .catch）
  const mySubRows = await queryAllRows(db, submissions, function (q) {
    return q.eq('data->>student_uid', ctx.uid)
  })
  mySubRows.sort(function (a, b) {
    const ta = String(a.updated_at || '')
    const tb = String(b.updated_at || '')
    if (ta !== tb) return ta < tb ? 1 : -1
    return String(b.id || '').localeCompare(String(a.id || ''))
  })
  const latestByAssignment = {}
  for (const row of mySubRows) {
    const d = row.data && typeof row.data === 'object' ? row.data : {}
    const aid = String(d.assignment_id || '')
    if (!aid || latestByAssignment[aid]) continue
    latestByAssignment[aid] = {
      submission_id: row.id,
      state: String(d.state || ''),
      page_count: Number(d.page_count) || 0,
      answer_length: Number(d.answer_length) || 0,
      submitted_at: d.submitted_at || null,
      updated_at: row.updated_at || null,
      submission_mode: String(d.submission_mode || ''),
      paper_submission_id: String(d.paper_submission_id || '')
    }
  }
  for (const item of items) {
    const aid = String(item.assignment_id || item.id || '')
    if (aid && latestByAssignment[aid]) item.my_submission = latestByAssignment[aid]
  }

  return ok({
    items: items,
    total: items.length,
    scope_enforced: true,
    class_id: ctx.classId
  })
}

/** 取单道作业的完整题目（学员视角，不含参考答案） */
async function actionAssignmentGet(payload) {
  const ctx = await requireStudent(payload)
  const assignmentId = String(payload.assignment_id || '').trim()
  if (!assignmentId) return fail('BAD_ARGUMENT', '缺少 assignment_id')

  const { db } = await getDb()
  const assignments = await tableOf('assignments')
  const questions = await tableOf('questions')
  const papers = await tableOf('papers')

  const found = await db.from(assignments).select('*').eq('id', assignmentId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('ASSIGNMENT_NOT_FOUND', '作业不存在', { assignment_id: assignmentId })
  }

  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}

  // 学员只能看自己班级的作业
  if (!ctx.classId || String(data.class_id || '') !== ctx.classId) {
    return fail('FORBIDDEN', '该作业不属于你的班级', { assignment_id: assignmentId })
  }

  const qid = String(data.question_id || '')
  let questionRow = null
  if (qid) {
    const qr = await db.from(questions).select('*').eq('id', qid).limit(1)
    const list = Array.isArray(qr.data) ? qr.data : []
    questionRow = list.length ? list[0] : null
  }

  const paperRow = await loadPaperRow(db, papers, questionRow)

  return ok({
    item: attachPaperMaterial(mergeForStudent(row, questionRow), paperRow),
    can_see_reference: false
  })
}

async function actionSubmissionCreate(payload) {
  const ctx = await requireStudent(payload)

  const assignmentId = String(payload.assignment_id || '').trim()
  if (!assignmentId) return fail('BAD_ARGUMENT', '缺少 assignment_id')

  const { db } = await getDb()
  const assignments = await tableOf('assignments')
  const submissions = await tableOf('submissions')
  const events = await tableOf('submission_events')

  const found = await db.from(assignments).select('*').eq('id', assignmentId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('ASSIGNMENT_NOT_FOUND', '作业不存在', { assignment_id: assignmentId })
  }

  const assignmentData = rows[0].data && typeof rows[0].data === 'object' ? rows[0].data : {}
  const assignmentClassId = String(assignmentData.class_id || '')

  // 班级归属校验：学员只能提交自己班级的作业
  if (!ctx.classId || assignmentClassId !== ctx.classId) {
    return fail('FORBIDDEN', '该作业不属于你的班级', {
      assignment_id: assignmentId,
      assignment_class_id: assignmentClassId,
      your_class_id: ctx.classId || '(未登记班级)'
    })
  }

  const answerText = String(payload.answer_text || '').trim()
  const MAX_ANSWER_CHARS = 12000
  if (answerText.length > MAX_ANSWER_CHARS) {
    return fail('ANSWER_TOO_LONG', '作答文本超出单次批改上限', {
      length: answerText.length,
      max: MAX_ANSWER_CHARS
    })
  }

  // 同一学员同一作业只允许一份草稿提交，避免重复提交/统计混乱
  const existingDrafts = await db
    .from(submissions)
    .select('id')
    .eq('data->>assignment_id', assignmentId)
    .eq('data->>student_uid', ctx.uid)
    .eq('data->>state', 'draft')
    .limit(1)
  if (existingDrafts.error) {
    logInternalError('submission draft lookup', existingDrafts.error)
    return fail('SUBMISSION_CREATE_FAILED', '检查已有提交失败，请重试')
  }
  const draftRows = Array.isArray(existingDrafts.data) ? existingDrafts.data : []
  if (draftRows.length > 0) {
    return fail('SUBMISSION_DRAFT_EXISTS', '该作业已有待提交草稿，请继续使用原提交或先提交它', {
      submission_id: draftRows[0].id
    })
  }

  const at = new Date().toISOString()
  const submissionId = 'sub_' + require('node:crypto').randomBytes(12).toString('hex')

  const inserted = await db.from(submissions).insert({
    id: submissionId,
    owner_id: ctx.uid,
    data: {
      assignment_id: assignmentId,
      question_id: String(assignmentData.question_id || '') || null,
      student_uid: ctx.uid,
      student_name: ctx.name,
      student_no: ctx.studentNo,
      identity_kind: 'student',
      class_id: ctx.classId,
      // 评分依据快照：提交时冻结，后续改题不影响本次计分
      rubric_id: String(assignmentData.rubric_id || '') || null,
      rubric_version:
        assignmentData.rubric_version === undefined || assignmentData.rubric_version === null
          ? null
          : assignmentData.rubric_version,
      state: 'draft',
      max_score: Number(assignmentData.total_score) || null,
      final_score: null,
      answer_text: answerText || null,
      answer_length: answerText ? answerText.length : 0,
      page_count: 0,
      revision: 1,
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  if (inserted.error) {
    logInternalError('submission create', inserted.error)
    return fail('SUBMISSION_CREATE_FAILED', '创建提交失败，请重试')
  }

  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: submissionId,
      type: 'created',
      from: '',
      to: 'draft',
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: '',
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  return ok({
    _id: submissionId,
    id: submissionId,
    assignment_id: assignmentId,
    state: 'draft',
    answer_length: answerText ? answerText.length : 0
  })
}

async function actionSubmissionList(payload) {
  const ctx = await requireStudent(payload)
  const limit = Math.min(Math.max(Number(payload.limit) || 50, 1), MAX_LIMIT)

  const { db } = await getDb()
  const submissions = await tableOf('submissions')

  // 先分页读取全部本人提交再过滤软删除/整卷子提交、按更新时间排序取 limit 条：
  // 不能先 .limit(limit) 再过滤——软删除记录与重切产生的旧子提交会占满名额，把有效提交挤出列表。
  const allRows = await queryAllRows(db, submissions, function (q) {
    return q.eq('data->>student_uid', ctx.uid)
  })
  const items = allRows
    .filter(function (row) {
      const d = row && row.data && typeof row.data === 'object' ? row.data : {}
      return d.is_deleted !== true && !paperSubmissionLib.isPaperChildData(d)
    })
    .sort(function (a, b) {
      const ta = String(a.updated_at || '')
      const tb = String(b.updated_at || '')
      if (ta !== tb) return ta < tb ? 1 : -1
      return String(a.id || '').localeCompare(String(b.id || ''))
    })
    .slice(0, limit)
    .map(projectRow)
  // 附加题目/试卷标题：学员「我的报告」按题或按卷出报告时需要区分是哪道题（读取失败不阻断列表）
  const questions = await tableOf('questions')
  const papers = await tableOf('papers')
  for (const item of items) {
    const qid = String((item && item.question_id) || '').trim()
    if (!qid) {
      // 整卷提交（无 question_id）：用试卷标题标记，报告入口指向整卷报告
      const pid = String((item && item.paper_id) || '').trim()
      if (pid) {
        item.is_paper_submission = true
        const pRows = await queryRowsOrEmpty(
          db.from(papers).select('*').eq('id', pid).limit(1),
          'submission list paper'
        )
        if (pRows.length) {
          const pData = pRows[0].data && typeof pRows[0].data === 'object' ? pRows[0].data : {}
          item.paper_title = String(pData.title || '')
        }
        item.assignment_title =
          [item.paper_title || '整卷', '整份提交', item.question_count ? `${item.question_count} 题` : '']
            .filter(Boolean)
            .join(' · ') || '整卷提交'

        // 汇总逐题切分子提交：老师逐题终审完成后，整卷提交对外呈现为「已终审」并可查看整卷报告
        const childRows = await queryAllRows(db, submissions, function (q) {
          return q.eq('data->>paper_submission_id', item._id)
        })
        const liveChildren = childRows
          .filter(function (row) {
            const d = row && row.data && typeof row.data === 'object' ? row.data : {}
            return d.is_deleted !== true && paperSubmissionLib.isPaperChildData(d)
          })
          .map(function (row) {
            const d = row.data && typeof row.data === 'object' ? row.data : {}
            return { state: String(d.state || ''), final_score: d.final_score }
          })
        const reportedStates = ['final_reviewed', 'annotating', 'reporting', 'read']
        const gradedChildren = liveChildren.filter(function (c) {
          return reportedStates.indexOf(c.state) !== -1
        })
        const allReported = liveChildren.length > 0 && gradedChildren.length >= liveChildren.length
        item.paper_total_count = liveChildren.length
        item.paper_reviewed_count = gradedChildren.length
        item.paper_all_reviewed = allReported
        if (allReported) {
          item.state = 'final_reviewed'
          let sum = 0
          let hasScore = false
          gradedChildren.forEach(function (c) {
            const n = Number(c.final_score)
            if (c.final_score !== null && c.final_score !== undefined && c.final_score !== '' && Number.isFinite(n)) {
              sum += n
              hasScore = true
            }
          })
          if (hasScore) item.final_score = Math.round(sum * 1000) / 1000
        }
      }
      continue
    }
    const qRows = await queryRowsOrEmpty(
      db.from(questions).select('*').eq('id', qid).limit(1),
      'submission list question'
    )
    if (!qRows.length) continue
    const qData = qRows[0].data && typeof qRows[0].data === 'object' ? qRows[0].data : {}
    item.question_no = String(qData.question_no || '')
    item.question_title = String(qData.title || '')
    const paperId = String(qData.paper_id || '').trim()
    if (paperId) {
      item.paper_id = paperId
      const pRows = await queryRowsOrEmpty(
        db.from(papers).select('*').eq('id', paperId).limit(1),
        'submission list paper'
      )
      if (pRows.length) {
        const pData = pRows[0].data && typeof pRows[0].data === 'object' ? pRows[0].data : {}
        item.paper_title = String(pData.title || '')
      }
    }
    const parts = [item.paper_title, item.question_no, item.question_title].filter(Boolean)
    if (parts.length) item.assignment_title = parts.join(' · ')
  }
  return ok({
    items: items,
    total: items.length,
    scope: 'mine',
    scope_enforced: true
  })
}

async function actionSubmissionGet(payload) {
  const ctx = await requireStudent(payload)
  const submissionId = String(payload.submission_id || '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const reviews = await tableOf('reviews')

  const found = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}

  // 学员只能看自己的提交
  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权查看该提交', { submission_id: submissionId })
  }

  const pageRows = (await queryAllRows(db, pagesTable, function (q) {
    return q.eq('data->>submission_id', submissionId)
  })).filter(function (row) {
    const d = row && row.data && typeof row.data === 'object' ? row.data : {}
    return d.is_deleted !== true
  }).sort(function (a, b) {
    const pa = Number((a.data || {}).page_no) || 0
    const pb = Number((b.data || {}).page_no) || 0
    return pa - pb || String(a.id || '').localeCompare(String(b.id || ''))
  })

  const reviewList = await queryRowsOrEmpty(
    db
      .from(reviews)
      .select('*')
      .eq('data->>submission_id', submissionId)
      .order('created_at', { ascending: false })
      .limit(5),
    'submission get reviews'
  )

  return ok({
    submission: projectRow(row),
    // 整卷提交（父提交或逐题切分子提交）可能挂多张原图/重复切片：
    // 不下发图片本体（按页用 page.image 取），避免响应超限
    pages: pageRows.map(function (pageRow) {
      const isPaperRelated = paperSubmissionLib.isPaperSubmissionData(data) ||
        String(data.paper_submission_id || '').trim() !== '' ||
        String(data.submission_mode || '') === paperSubmissionLib.PAPER_CHILD_MODE
      return isPaperRelated ? pageForView(projectRow(pageRow)) : projectRow(pageRow)
    }),
    reviews: reviewList.map(projectRow)
  })
}

/**
 * 读取单页作答图片（学员本人）：只按 page_id 取一页，避免列表接口携带多张 base64 导致响应超限。
 * 派生切片本身带图；若缺失则回退读取其来源整卷原图。
 */
async function actionPageImageGet(payload) {
  const ctx = await requireStudent(payload)
  const pageId = String(payload.page_id || '').trim()
  if (!pageId) return fail('BAD_ARGUMENT', '缺少 page_id')
  const { db } = await getDb()
  const pagesTable = await tableOf('submission_pages')
  const rows = await queryRowsOrEmpty(
    db.from(pagesTable).select('*').eq('id', pageId).limit(1),
    'page image get'
  )
  if (!rows.length) return fail('PAGE_NOT_FOUND', '作答图片不存在', { page_id: pageId })
  const pageRow = rows[0]
  const pageData = pageRow.data && typeof pageRow.data === 'object' ? pageRow.data : {}
  if (String(pageData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权查看该作答图片', { page_id: pageId })
  }
  if (pageData.is_deleted === true) return fail('PAGE_NOT_FOUND', '作答图片已删除', { page_id: pageId })
  let imageData = String(pageData.image_data || '')
  let source = pageData
  if (!imageData && pageData.source_page_id) {
    const sourceRows = await queryRowsOrEmpty(
      db.from(pagesTable).select('*').eq('id', String(pageData.source_page_id)).limit(1),
      'page image source'
    )
    const sourceRow = sourceRows.length ? sourceRows[0] : null
    const sourceData = sourceRow && sourceRow.data && typeof sourceRow.data === 'object' ? sourceRow.data : {}
    if (sourceData && String(sourceData.student_uid || '') === ctx.uid && sourceData.is_deleted !== true) {
      imageData = String(sourceData.image_data || '')
      source = sourceData
    }
  }
  if (!imageData) return fail('PAGE_IMAGE_EMPTY', '该页没有可显示的作答图片', { page_id: pageId })
  return ok({
    page_id: pageId,
    image_data: imageData,
    mime: String(source.mime || pageData.mime || 'image/jpeg'),
    width: Number(source.width) || Number(pageData.width) || 0,
    height: Number(source.height) || Number(pageData.height) || 0,
    crop: pageData.crop || null,
    source_page_id: String(pageData.source_page_id || '')
  })
}

/** 识别图片 data URL 并校验魔数，避免把非图片数据写进作答页 */
function parseImageDataUrl(raw) {
  const text = String(raw || '').trim()
  const m = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(text)
  if (!m) return { ok: false, code: 'INVALID_IMAGE', message: '图片格式必须是 jpeg / png / webp 的 base64 data URL' }
  let mime = m[1].toLowerCase()
  if (mime === 'image/jpg') mime = 'image/jpeg'
  if (PAGE_MIME_ALLOWED.indexOf(mime) === -1) {
    return { ok: false, code: 'INVALID_IMAGE', message: '不支持的图片类型：' + mime }
  }
  const base64 = m[2].replace(/\s+/g, '')
  if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(base64)) {
    return { ok: false, code: 'INVALID_IMAGE', message: '图片 base64 内容不合法' }
  }
  const buffer = Buffer.from(base64, 'base64')
  if (!buffer.length) return { ok: false, code: 'INVALID_IMAGE', message: '图片内容为空' }
  if (buffer.length > MAX_PAGE_BYTES) {
    return {
      ok: false,
      code: 'IMAGE_TOO_LARGE',
      message: '单页图片过大（' + Math.round(buffer.length / 1024) + 'KB，上限 ' + Math.round(MAX_PAGE_BYTES / 1024) + 'KB）'
    }
  }
  const isJpeg = buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
  const isPng = buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
  const isWebp = buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP'
  const magicOk = (mime === 'image/jpeg' && isJpeg) || (mime === 'image/png' && isPng) || (mime === 'image/webp' && isWebp)
  if (!magicOk) return { ok: false, code: 'INVALID_IMAGE', message: '图片内容与声明格式不一致' }
  return { ok: true, mime: mime, dataUrl: 'data:' + mime + ';base64,' + base64, bytes: buffer.length }
}

/**
 * 上传一页作答图片到草稿提交。
 * 约束：只能上传到本人的草稿；提交后不可再改（更正走新版本）；
 * upload_id 作为幂等键，网络中断后前端可用同一 id 重试，不会重复插页。
 */
async function actionSubmissionPageAdd(payload) {
  const ctx = await requireStudent(payload)
  const submissionId = String(payload.submission_id || '').trim()
  const uploadId = String(payload.upload_id || '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(uploadId)) {
    return fail('BAD_ARGUMENT', '缺少合法的 upload_id（1–80 位字母、数字、下划线或短横线）')
  }

  const parsedImage = parseImageDataUrl(payload.image_data)
  if (!parsedImage.ok) {
    return fail(parsedImage.code, parsedImage.message)
  }

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const events = await tableOf('submission_events')

  const found = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }
  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}
  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该提交', { submission_id: submissionId })
  }
  if (String(data.state || '') !== 'draft') {
    return fail('SUBMISSION_NOT_DRAFT', '提交已提交给初批，不能再修改作答图片', {
      submission_id: submissionId,
      state: data.state || ''
    })
  }

  // 幂等：同一 upload_id 已落库时直接返回已存在的页
  const existingResult = await db
    .from(pagesTable)
    .select('*')
    .eq('data->>submission_id', submissionId)
    .eq('data->>upload_id', uploadId)
    .limit(1)
  const existingRows = Array.isArray(existingResult.data) ? existingResult.data : []
  if (existingRows.length) {
    const existingData = existingRows[0].data && typeof existingRows[0].data === 'object' ? existingRows[0].data : {}
    return ok({
      page_id: existingRows[0].id,
      submission_id: submissionId,
      page_no: Number(existingData.page_no) || 1,
      upload_id: uploadId,
      already: true
    })
  }

  const pagesResult = await db
    .from(pagesTable)
    .select('*')
    .eq('data->>submission_id', submissionId)
    .order('data->>page_no', { ascending: true })
    .limit(MAX_SUBMISSION_PAGES + 1)
  if (pagesResult.error) {
    logInternalError('submission page list', pagesResult.error)
    return fail('PAGE_SAVE_FAILED', '读取已有作答页失败，请重试')
  }
  const existingPages = Array.isArray(pagesResult.data) ? pagesResult.data : []
  if (existingPages.length >= MAX_SUBMISSION_PAGES) {
    return fail('PAGE_LIMIT_EXCEEDED', '每次提交最多上传 ' + MAX_SUBMISSION_PAGES + ' 页作答图片', {
      max: MAX_SUBMISSION_PAGES,
      submission_id: submissionId
    })
  }
  const nextPageNo = existingPages.length + 1

  const at = new Date().toISOString()
  const pageId = 'sp_' + require('node:crypto').randomBytes(12).toString('hex')
  const rawName = String(payload.name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 120)
  const width = Math.max(0, Math.min(20000, Math.round(Number(payload.width) || 0)))
  const height = Math.max(0, Math.min(20000, Math.round(Number(payload.height) || 0)))
  // 学生端上传时附带的图片识别文字（浏览器 OCR）：只作为作答文本草稿，提交前可修改
  const ocrText = String(payload.ocr_text || '').trim().slice(0, 8000)

  const inserted = await db.from(pagesTable).insert({
    id: pageId,
    owner_id: ctx.uid,
    data: {
      submission_id: submissionId,
      assignment_id: String(data.assignment_id || ''),
      question_id: data.question_id || null,
      student_uid: ctx.uid,
      class_id: String(data.class_id || ''),
      page_no: nextPageNo,
      upload_id: uploadId,
      mime: parsedImage.mime,
      width: width,
      height: height,
      size: parsedImage.bytes,
      name: rawName,
      image_data: parsedImage.dataUrl,
      ocr_text: ocrText,
      source: 'student_photo',
      created_at: at
    },
    created_at: at,
    updated_at: at
  })
  if (inserted.error) {
    logInternalError('submission page insert', inserted.error)
    return fail('PAGE_SAVE_FAILED', '作答图片保存失败，请重试', { submission_id: submissionId })
  }

  // 更新提交上的页数（乐观锁重试，避免与并发上传冲突）
  let savedCount = nextPageNo
  let updated = false
  for (let attempt = 0; attempt < 3 && !updated; attempt += 1) {
    const fresh = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
    const freshRow = Array.isArray(fresh.data) && fresh.data.length ? fresh.data[0] : null
    if (!freshRow) break
    const freshData = freshRow.data && typeof freshRow.data === 'object' ? freshRow.data : {}
    const revRaw = Number(freshData.revision)
    const hasRev = Number.isInteger(revRaw) && revRaw > 0
    const rev = hasRev ? revRaw : 0
    const count = Math.max(Number(freshData.page_count) || 0, nextPageNo)
    savedCount = count
    let builder = db
      .from(submissions)
      .update({
        data: Object.assign({}, freshData, {
          page_count: count,
          revision: rev + 1
        }),
        updated_at: new Date().toISOString()
      })
      .eq('id', submissionId)
    if (hasRev) builder = builder.eq('data->>revision', String(rev))
    const res = await builder.select('id')
    if (!res.error && Array.isArray(res.data) && res.data.length > 0) updated = true
  }
  if (!updated) {
    logInternalError('submission page count update', 'page saved but submission updated_at not refreshed')
  }

  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: submissionId,
      type: 'page_added',
      from: 'draft',
      to: 'draft',
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: '上传作答图片第 ' + nextPageNo + ' 页',
      page_id: pageId,
      page_no: nextPageNo,
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  return ok({
    page_id: pageId,
    submission_id: submissionId,
    page_no: nextPageNo,
    upload_id: uploadId,
    mime: parsedImage.mime,
    width: width,
    height: height,
    size: parsedImage.bytes,
    ocr_text: ocrText,
    page_count: savedCount,
    already: false
  })
}

/**
 * 保存草稿提交的作答文本（学生端）。
 * 作答图片的 OCR 结果会写入这里，学生可在提交前修改；提交后不可再改。
 */
async function actionSubmissionAnswerSave(payload) {
  const ctx = await requireStudent(payload)
  const submissionId = String(payload.submission_id || '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  const answerText = String(payload.answer_text || '').trim()
  const MAX_ANSWER_CHARS = 12000
  if (answerText.length > MAX_ANSWER_CHARS) {
    return fail('ANSWER_TOO_LONG', '作答文本超出单次批改上限', {
      length: answerText.length,
      max: MAX_ANSWER_CHARS
    })
  }

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const found = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }
  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}
  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该提交', { submission_id: submissionId })
  }
  if (String(data.state || '') !== 'draft') {
    return fail('SUBMISSION_NOT_DRAFT', '提交已进入批改流程，不能再修改作答文本', {
      submission_id: submissionId,
      state: data.state || ''
    })
  }

  const at = new Date().toISOString()
  const updated = await db
    .from(submissions)
    .update({
      data: Object.assign({}, data, {
        answer_text: answerText,
        answer_length: answerText.length,
        answer_updated_at: at,
        revision: (Number(data.revision) || 1) + 1
      }),
      updated_at: at
    })
    .eq('id', submissionId)
    .select('id')
  if (updated.error || !Array.isArray(updated.data) || !updated.data.length) {
    logInternalError('submission answer save', updated.error || 'no rows updated')
    return fail('ANSWER_SAVE_FAILED', '作答文本保存失败，请重试', { submission_id: submissionId })
  }

  return ok({
    submission_id: submissionId,
    answer_length: answerText.length,
    saved_at: at
  })
}

/** 学员唯一允许的状态迁移：draft → queued_initial */
async function actionTransition(payload) {
  const ctx = await requireStudent(payload)
  const submissionId = String(payload.submission_id || '').trim()
  const to = String(payload.to || '').trim()

  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  if (!to) return fail('BAD_ARGUMENT', '缺少目标状态')

  // 状态机铁律的延伸：学员不能自己推进到审核/报告阶段
  if (to !== 'queued_initial') {
    return fail('FORBIDDEN', '学员只能提交待批改，不能推进到该状态', {
      to: to,
      allowed: ['queued_initial']
    })
  }

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const events = await tableOf('submission_events')

  const found = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}

  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该提交', { submission_id: submissionId })
  }

  const from = String(data.state || '')
  if (from !== 'draft') {
    return fail('ILLEGAL_TRANSITION', '不允许的状态迁移：' + (from || '(空)') + ' -> ' + to, {
      from: from,
      to: to,
      allowed: ['queued_initial']
    })
  }

  // 必须至少有一页作答图片或一段作答文本，避免把空提交推进到待初批
  const pagesTable = await tableOf('submission_pages')
  const pageRowsForSubmit = await queryRowsOrEmpty(
    db
      .from(pagesTable)
      .select('id')
      .eq('data->>submission_id', submissionId)
      .limit(MAX_SUBMISSION_PAGES + 1),
    'transition pages'
  )
  const pageCount = pageRowsForSubmit.length
  const hasAnswerText = String(data.answer_text || '').trim().length > 0
  if (pageCount === 0 && !hasAnswerText) {
    return fail('NO_ANSWER_PAGES', '还没有作答内容：请先拍照上传作答图片（或填写作答文本）再提交', {
      submission_id: submissionId
    })
  }

  const at = new Date().toISOString()
  const revRaw = Number(data.revision)
  const hasRev = Number.isInteger(revRaw) && revRaw > 0
  const baseRev = hasRev ? revRaw : 0
  let transitionBuilder = db
    .from(submissions)
    .update({
      data: Object.assign({}, data, {
        state: to,
        state_updated_by: ctx.uid,
        state_updated_at: at,
        submitted_at: at,
        revision: baseRev + 1
      }),
      updated_at: at
    })
    .eq('id', submissionId)
  if (hasRev) transitionBuilder = transitionBuilder.eq('data->>revision', String(revRaw))
  const updated = await transitionBuilder.select('id')

  const updatedRows = Array.isArray(updated.data) ? updated.data : []
  if (updated.error || updatedRows.length === 0) {
    logInternalError('transition update', updated.error || 'no rows updated')
    return fail('ILLEGAL_TRANSITION', '状态已被其它请求改变或写入失败，请刷新后重试', {
      from: from,
      to: to,
      reason: updated.error ? 'write_error' : 'state_changed_concurrently'
    })
  }

  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: submissionId,
      type: 'transition',
      from: from,
      to: to,
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: String(payload.reason || '学员提交待初批'),
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  return ok({
    submission_id: submissionId,
    from: from,
    to: to,
    updated_at: at
  })
}


module.exports = {
  actionAssignmentGet,
  actionAssignmentList,
  actionPageImageGet,
  actionSubmissionAnswerSave,
  actionSubmissionCreate,
  actionSubmissionGet,
  actionSubmissionList,
  actionSubmissionPageAdd,
  actionTransition,
  parseImageDataUrl
}
