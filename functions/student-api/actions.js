'use strict'

/**
 * functions/student-api/actions.js
 *
 * 学员端 HTTP 全部 action handler（自 server.js 抽出，保持原声明顺序与文本语义）：
 * 作业读取、提交创建/列表/详情/答案保存/状态推进、单页图片、报告数据包与审核读取、
 * 整卷提交（创建/加页/更新/删页/切分/提交/自动分页与自动定向识别）。
 *
 * 身份解析、DB 原语、响应信封与纯逻辑投影经 ./kernel 注入引用；
 * 共享纯逻辑仍走 ./modules/* 领域门面。本模块不持有连接或密钥。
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
  paperAsyncUtil,
  paperAutoAssignLib,
  paperEnvelope,
  paperOrientationLib,
  paperProjection,
  paperSubmissionLib,
  projectRow,
  queryRowsOrEmpty,
  requireStudent,
  sharedModelVision,
  sharedPageView,
  tableOf
} = require('./kernel')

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
  const mySubRows = await queryRowsOrEmpty(
    db
      .from(submissions)
      .select('*')
      .eq('data->>student_uid', ctx.uid)
      .order('updated_at', { ascending: false })
      .limit(200),
    'assignment list my submissions'
  )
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

  const result = await db
    .from(submissions)
    .select('*')
    .eq('data->>student_uid', ctx.uid)
    .order('updated_at', { ascending: false })
    .limit(limit)

  if (result.error) {
    logInternalError('submission list', result.error)
    return fail('SUBMISSION_LIST_FAILED', '提交列表读取失败，请重试')
  }

  // 整卷提交的逐题切分子提交由父提交代表（父提交自身也在列表里），单列子提交会造成重复报告项
  const items = (Array.isArray(result.data) ? result.data : [])
    .filter(function (row) {
      const d = row && row.data && typeof row.data === 'object' ? row.data : {}
      return d.is_deleted !== true && !paperSubmissionLib.isPaperChildData(d)
    })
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
        const childRows = await queryRowsOrEmpty(
          db.from(submissions).select('*').eq('data->>paper_submission_id', item._id).limit(100),
          'submission list paper children'
        )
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

  const pageRows = (await queryRowsOrEmpty(
    db
      .from(pagesTable)
      .select('*')
      .eq('data->>submission_id', submissionId)
      .order('data->>page_no', { ascending: true })
      .limit(20),
    'submission get pages'
  )).filter(function (row) {
    const d = row && row.data && typeof row.data === 'object' ? row.data : {}
    return d.is_deleted !== true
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

/**
 * 标准化报告数据包（学员本人）：按套卷聚合各题最新非草稿提交与老师确认快照。
 * 仅做本人数据读取与聚合；报告文本/模板由前端固定模板生成，分数来自老师确认快照。
 */
async function actionReportPaperGet(payload) {
  const ctx = await requireStudent(payload)
  const anchorId = String(payload.submission_id || '').trim()
  if (!anchorId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  // 报告维度：paper=整卷（默认）；question=单题（只聚合当前提交对应的题目）
  const reportScope = String(payload.scope || '').trim() === 'question' ? 'question' : 'paper'

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const submissionPages = await tableOf('submission_pages')
  const reviews = await tableOf('reviews')
  const questions = await tableOf('questions')
  const papers = await tableOf('papers')
  const rubrics = await tableOf('rubrics')

  const anchorRows = await queryRowsOrEmpty(
    db.from(submissions).select('*').eq('id', anchorId).limit(1),
    'report anchor submission'
  )
  const anchorRow = anchorRows.length ? anchorRows[0] : null
  if (!anchorRow) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: anchorId })
  }
  const anchorData = anchorRow.data && typeof anchorRow.data === 'object' ? anchorRow.data : {}
  if (String(anchorData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权查看该提交的报告', { submission_id: anchorId })
  }

  // 整卷提交：锚点可以是父提交（整份提交，无 question_id）或切分后的逐题子提交
  const anchorIsPaperParent = paperSubmissionLib.isPaperSubmissionData(anchorData)
  const anchorPaperParentId = anchorIsPaperParent
    ? anchorId
    : String(anchorData.paper_submission_id || '').trim()
  const anchorQid = String(anchorData.question_id || '').trim()
  const anchorQuestions = anchorQid
    ? await queryRowsOrEmpty(
        db.from(questions).select('*').eq('id', anchorQid).limit(1),
        'report anchor question'
      )
    : []
  const anchorQuestionRow = anchorQuestions.length ? anchorQuestions[0] : null
  if (!anchorQuestionRow && !anchorIsPaperParent) {
    return fail('QUESTION_NOT_FOUND', '提交未关联题目，无法生成试卷报告', { submission_id: anchorId })
  }
  const anchorQData =
    anchorQuestionRow && anchorQuestionRow.data && typeof anchorQuestionRow.data === 'object'
      ? anchorQuestionRow.data
      : {}
  const paperId =
    (anchorIsPaperParent ? String(anchorData.paper_id || '').trim() : String(anchorQData.paper_id || '').trim()) ||
    String(anchorData.paper_id || '').trim()
  if (!paperId) {
    return fail('QUESTION_NOT_FOUND', '提交未归属试卷，无法生成试卷报告', { submission_id: anchorId })
  }

  let questionRows = []
  if (anchorQuestionRow) {
    if (reportScope === 'question') {
      questionRows = [anchorQuestionRow]
    } else if (paperId) {
      questionRows = await queryRowsOrEmpty(
        db.from(questions).select('*').eq('data->>paper_id', paperId).limit(MAX_LIMIT),
        'report paper questions'
      )
      questionRows = questionRows.filter(function (row) {
        if (!row) return false
        if (row.id === anchorQuestionRow.id) return true
        const d = row.data && typeof row.data === 'object' ? row.data : {}
        return d.is_deleted !== true
      })
    } else {
      questionRows = [anchorQuestionRow]
    }
  } else if (paperId) {
    // 整卷提交父提交没有锚点题目：按整卷聚合全部题目
    questionRows = await queryRowsOrEmpty(
      db.from(questions).select('*').eq('data->>paper_id', paperId).limit(MAX_LIMIT),
      'report paper questions'
    )
    questionRows = questionRows.filter(function (row) {
      if (!row) return false
      const d = row.data && typeof row.data === 'object' ? row.data : {}
      return d.is_deleted !== true
    })
  }
  if (anchorQuestionRow && !questionRows.some(function (row) { return row && row.id === anchorQuestionRow.id })) {
    questionRows.push(anchorQuestionRow)
  }
  function qNum(row) {
    const d = row && row.data && typeof row.data === 'object' ? row.data : {}
    const m = String(d.question_no || '').match(/(\d+)/)
    if (m) return Number(m[1])
    return Number.MAX_SAFE_INTEGER
  }
  questionRows.sort(function (a, b) {
    const na = qNum(a)
    const nb = qNum(b)
    if (na !== nb) return na - nb
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''))
  })

  let paperRow = null
  if (paperId) {
    const paperRows = await queryRowsOrEmpty(
      db.from(papers).select('*').eq('id', paperId).limit(1),
      'report paper'
    )
    paperRow = paperRows.length ? paperRows[0] : null
  }

  const classId = String(anchorData.class_id || '').trim()
  const mySubmissions = await queryRowsOrEmpty(
    db
      .from(submissions)
      .select('*')
      .eq('data->>student_uid', ctx.uid)
      .order('updated_at', { ascending: false })
      .limit(MAX_LIMIT),
    'report my submissions'
  )

  const items = []
  const missing = []
  for (let i = 0; i < questionRows.length; i += 1) {
    const qRow = questionRows[i]
    const qData = qRow.data && typeof qRow.data === 'object' ? qRow.data : {}
    const qNo = String(qData.question_no || '').trim()
    const candidates = mySubmissions.filter(function (row) {
      const d = row.data && typeof row.data === 'object' ? row.data : {}
      if (String(d.question_id || '') !== String(qRow.id)) return false
      // 整卷提交只聚合同一父提交下的逐题切分子提交，不与零散逐题提交混算
      if (anchorPaperParentId) {
        if (String(d.paper_submission_id || '') !== anchorPaperParentId) return false
      } else if (String(d.paper_submission_id || '')) {
        return false
      }
      if (classId && String(d.class_id || '') && String(d.class_id || '') !== classId) return false
      return String(d.state || '') !== 'draft'
    })
    let chosen = candidates.length ? candidates[0] : null
    if (!chosen && anchorQuestionRow && String(qRow.id) === String(anchorQuestionRow.id)) chosen = anchorRow

    const questionObj = projectRow(qRow)
    const item = {
      question: questionObj,
      question_no: qNo,
      submission: null,
      pages: [],
      review: null,
      rubric: null
    }

    if (!chosen) {
      const entry = { question_id: qRow.id, question_no: qNo, reason: 'NO_SUBMISSION' }
      missing.push(entry)
      item.missing_reason = entry.reason
      delete item.question.reference_answer
      items.push(item)
      continue
    }

    const chosenData = chosen.data && typeof chosen.data === 'object' ? chosen.data : {}
    item.submission = projectRow(chosen)
    const pageRows = await queryRowsOrEmpty(
      db
        .from(submissionPages)
        .select('*')
        .eq('data->>submission_id', chosen.id)
        .order('data->>page_no', { ascending: true })
        .limit(20),
      'report pages'
    )
    item.pages = pageRows.map(function (pageRow) {
      return pageForView(projectRow(pageRow))
    })

    const reviewRows = await queryRowsOrEmpty(
      db
        .from(reviews)
        .select('*')
        .eq('data->>submission_id', chosen.id)
        .order('created_at', { ascending: false })
        .limit(1),
      'report review'
    )
    const reviewRaw = reviewRows.length ? projectRow(reviewRows[0]) : null
    if (reviewRaw) {
      item.review = {
        _id: reviewRaw._id,
        id: reviewRaw.id,
        submission_id: chosen.id,
        ai_snapshot: reviewRaw.ai_snapshot || null,
        teacher_snapshot: reviewRaw.teacher_snapshot || null,
        final_score:
          reviewRaw.final_score !== undefined
            ? reviewRaw.final_score
            : reviewRaw.teacher_snapshot && reviewRaw.teacher_snapshot.final_score,
        max_score:
          reviewRaw.max_score !== undefined
            ? reviewRaw.max_score
            : reviewRaw.teacher_snapshot && reviewRaw.teacher_snapshot.max_score,
        saved_at: reviewRaw.saved_at || null
      }
    }

    const rubricId = String(chosenData.rubric_id || '').trim()
    const rubricVersionRaw = chosenData.rubric_version
    const rubricVersion =
      rubricVersionRaw === undefined || rubricVersionRaw === null || rubricVersionRaw === ''
        ? null
        : Number(rubricVersionRaw)
    if (rubricId && Number.isInteger(rubricVersion) && rubricVersion >= 1) {
      const rubricRows = await queryRowsOrEmpty(
        db.from(rubrics).select('*').eq('id', rubricId + '@v' + rubricVersion).limit(1),
        'report rubric'
      )
      const rubricRow = rubricRows.length ? rubricRows[0] : null
      if (rubricRow) item.rubric = projectRow(rubricRow)
    }

    const teacherSnap =
      item.review && item.review.teacher_snapshot && typeof item.review.teacher_snapshot === 'object'
        ? item.review.teacher_snapshot
        : null
    const confirmed = Boolean(
      teacherSnap && Array.isArray(teacherSnap.rules) && teacherSnap.rules.length > 0
    )
    if (!confirmed) {
      const entry = { question_id: qRow.id, question_no: qNo, reason: 'NOT_TEACHER_CONFIRMED' }
      missing.push(entry)
      item.missing_reason = entry.reason
      delete item.question.reference_answer
    }
    items.push(item)
  }

  const paperData = paperRow && paperRow.data && typeof paperRow.data === 'object' ? paperRow.data : {}
  return ok({
    bundle_version: 1,
    template_version: 1,
    anchor_submission_id: anchorId,
    scope: reportScope,
    anchor_question_id: anchorQid,
    anchor_question_no: String(anchorQData.question_no || ''),
    paper_submission_id: anchorPaperParentId || '',
    is_paper_submission_report: Boolean(anchorPaperParentId),
    paper: {
      paper_id: paperId,
      title: String(paperData.title || ''),
      total_score: Number.isFinite(Number(paperData.total_score)) ? Number(paperData.total_score) : null
    },
    student: {
      name: String(anchorData.student_name || ''),
      student_no: String(anchorData.student_no || ''),
      class_id: classId,
      class_name: String(anchorData.class_name || '')
    },
    questions: items,
    missing: missing,
    ready: missing.length === 0
  })
}

/**
 * 学员读取本人提交的审核快照（AI 初批基线 + 老师终审确认）。
 * 只返回本人提交的 review；不返回 reviewer_uid 等内部字段；不提供任何写入。
 */
async function actionReviewGet(payload) {
  const ctx = await requireStudent(payload)
  const submissionId = String(payload.submission_id || '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const reviews = await tableOf('reviews')

  const found = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }
  const data = rows[0].data && typeof rows[0].data === 'object' ? rows[0].data : {}
  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权查看该提交的审核快照', { submission_id: submissionId })
  }

  const reviewRows = await queryRowsOrEmpty(
    db
      .from(reviews)
      .select('*')
      .eq('data->>submission_id', submissionId)
      .order('created_at', { ascending: false })
      .limit(1),
    'student review get'
  )
  if (!reviewRows.length) {
    return ok({
      exists: false,
      submission_id: submissionId,
      review: null,
      ai_snapshot: null,
      teacher_snapshot: null
    })
  }
  const raw = projectRow(reviewRows[0])
  const aiSnapshot = raw.ai_snapshot && typeof raw.ai_snapshot === 'object' ? raw.ai_snapshot : null
  const teacherSnapshot =
    raw.teacher_snapshot && typeof raw.teacher_snapshot === 'object' ? raw.teacher_snapshot : null
  const review = {
    _id: raw._id,
    id: raw.id,
    submission_id: submissionId,
    ai_snapshot: aiSnapshot,
    teacher_snapshot: teacherSnapshot,
    diff: Array.isArray(raw.diff) ? raw.diff : [],
    final_score: raw.final_score === undefined ? (teacherSnapshot && teacherSnapshot.final_score) : raw.final_score,
    max_score: raw.max_score === undefined ? (teacherSnapshot && teacherSnapshot.max_score) : raw.max_score,
    saved_at: raw.saved_at || (teacherSnapshot && teacherSnapshot.saved_at) || null
  }
  return ok({
    exists: true,
    submission_id: submissionId,
    review: review,
    ai_snapshot: aiSnapshot,
    teacher_snapshot: teacherSnapshot,
    final_score: review.final_score,
    max_score: review.max_score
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

/* ------------------------------------------------------------------ */
/* 整卷提交（整份提交 → 按题切分 → 加载到各题 → 逐题 OCR / 整卷批阅）        */
/* ------------------------------------------------------------------ */

function paperFail(code, message, detail) {
  return paperEnvelope.paperFail(code, message, detail)
}

/**
 * 读取整卷提交上下文：试卷、正式题目（按题号排序）、学员班级的发布记录。
 * 整份提交要求本卷全部正式题目都已发布给该学员班级；否则提示缺哪几题。
 */
async function loadPaperContextForStudent(ctx, paperId) {
  const safePaperId = String(paperId || '').trim()
  if (!safePaperId) return paperFail('BAD_ARGUMENT', '缺少 paper_id')
  if (!ctx.classId) return paperFail('FORBIDDEN', '学员记录缺少班级，无法进行整卷提交')

  const { db } = await getDb()
  const papers = await tableOf('papers')
  const questions = await tableOf('questions')
  const assignments = await tableOf('assignments')

  const paperRes = await db.from(papers).select('*').eq('id', safePaperId).limit(1)
  if (paperRes.error) {
    logInternalError('paper submission load paper', paperRes.error)
    return paperFail('PAPER_LOAD_FAILED', '读取试卷失败，请重试')
  }
  const paperRow = Array.isArray(paperRes.data) && paperRes.data.length ? paperRes.data[0] : null
  const paperData = paperRow && paperRow.data && typeof paperRow.data === 'object' ? paperRow.data : {}
  if (!paperRow || paperData.is_deleted === true) {
    return paperFail('PAPER_NOT_FOUND', '试卷不存在或已删除', { paper_id: safePaperId })
  }

  const questionsRes = await db
    .from(questions)
    .select('*')
    .eq('data->>paper_id', safePaperId)
    .limit(MAX_LIMIT)
  if (questionsRes.error) {
    logInternalError('paper submission load questions', questionsRes.error)
    return paperFail('PAPER_LOAD_FAILED', '读取本卷题目失败，请重试')
  }
  const liveQuestions = paperSubmissionLib.sortQuestionRows(
    (Array.isArray(questionsRes.data) ? questionsRes.data : []).filter(function (row) {
      const d = row && row.data && typeof row.data === 'object' ? row.data : {}
      return d.is_deleted !== true
    })
  )
  if (!liveQuestions.length) {
    return paperFail('PAPER_EMPTY', '本卷还没有正式入库的题目，无法整卷提交', { paper_id: safePaperId })
  }
  const questionMap = {}
  const qidSet = {}
  liveQuestions.forEach(function (row) {
    questionMap[row.id] = row
    qidSet[row.id] = true
  })

  const assignmentRes = await db
    .from(assignments)
    .select('*')
    .eq('data->>class_id', ctx.classId)
    .limit(200)
  if (assignmentRes.error) {
    logInternalError('paper submission load assignments', assignmentRes.error)
    return paperFail('ASSIGNMENT_LOAD_FAILED', '读取本卷发布记录失败，请重试')
  }
  const assignmentByQuestion = {}
  ;(Array.isArray(assignmentRes.data) ? assignmentRes.data : []).forEach(function (row) {
    const d = row && row.data && typeof row.data === 'object' ? row.data : {}
    const qid = String(d.question_id || '')
    if (!qid || !qidSet[qid]) return
    if (String(d.class_id || '') !== ctx.classId) return
    if (d.paper_id && String(d.paper_id) !== safePaperId) return
    if (!assignmentByQuestion[qid]) assignmentByQuestion[qid] = row
  })

  const publishedQuestions = liveQuestions.filter(function (row) {
    return Boolean(assignmentByQuestion[row.id])
  })
  const missingQuestions = liveQuestions.filter(function (row) {
    return !assignmentByQuestion[row.id]
  })
  let totalScore = 0
  liveQuestions.forEach(function (row) {
    const a = assignmentByQuestion[row.id]
    const ad = a && a.data && typeof a.data === 'object' ? a.data : {}
    const qd = row.data && typeof row.data === 'object' ? row.data : {}
    const score = Number(ad.total_score !== undefined && ad.total_score !== null ? ad.total_score : qd.total_score)
    if (Number.isFinite(score) && score > 0) totalScore += score
  })

  return {
    ok: true,
    db: db,
    paperId: safePaperId,
    paperRow: paperRow,
    paper: projectRow(paperRow),
    paperTitle: String(paperData.title || ''),
    questions: liveQuestions,
    questionMap: questionMap,
    publishedIds: publishedQuestions.map(function (row) { return row.id }),
    assignmentByQuestion: assignmentByQuestion,
    missingQuestions: missingQuestions,
    totalScore: Math.round(totalScore * 1000) / 1000
  }
}

function failPaperContext(info) {
  return paperEnvelope.failPaperContext(info)
}

async function loadPagesOfSubmission(db, pagesTable, submissionId) {
  const res = await db
    .from(pagesTable)
    .select('*')
    .eq('data->>submission_id', submissionId)
    .order('data->>page_no', { ascending: true })
    .limit(30)
  return (Array.isArray(res.data) ? res.data : [])
    .map(projectRow)
    .filter(function (page) {
      const d = page && page.data && typeof page.data === 'object' ? page.data : page || {}
      return d.is_deleted !== true
    })
}

/**
 * 接口返回用页面对象：去掉巨大的 image_data（base64 可达 1MB+/页，多页/重复页会让响应
 * 超过网关大小限制而被边缘网关拒绝），只保留 has_image 标记；图片按页走 `page.image` 单独取。
 */
/** 页面视图投影（剥离 image_data / 派生页回退来源页判断）唯一实现在共享内核 */
function pageForView(page) {
  return sharedPageView.pageForView(page)
}

/** 读取整卷原件页（学员上传并旋转/裁剪后的来源页面，始终挂在父提交下） */
async function loadPaperSourcePages(db, pagesTable, parentId) {
  const pages = await loadPagesOfSubmission(db, pagesTable, parentId)
  return pages.filter(function (page) {
    const d = page && page.data && typeof page.data === 'object' ? page.data : page || {}
    return d.page_role !== paperSubmissionLib.PAPER_PAGE_ROLE_DERIVED
  })
}

/** 旋转/裁剪整卷原图或重新切分前：旧的草稿逐题子提交整体作废，等待按新图片重新切分 */
async function discardPaperChildren(db, submissionsTable, parentId) {
  const childRes = await db
    .from(submissionsTable)
    .select('*')
    .eq('data->>paper_submission_id', parentId)
    .limit(100)
  const rows = Array.isArray(childRes.data) ? childRes.data : []
  const at = new Date().toISOString()
  for (let i = 0; i < rows.length; i += 1) {
    const old = rows[i]
    const od = old && old.data && typeof old.data === 'object' ? old.data : {}
    if (od.is_deleted === true) continue
    await db
      .from(submissionsTable)
      .update({
        data: Object.assign({}, od, { is_deleted: true, deleted_at: at }),
        updated_at: at
      })
      .eq('id', old.id)
  }
}

/** 构造整卷父提交重置切分后的字段（原图修改/新增/删除后需重新保存切分） */
function paperParentResetSplitPatch(data) {
  return paperProjection.paperParentResetSplitPatch(data)
}

/* ------------------------------------------------------------------ */
/* 整卷图片自动方向判断（在切分之前先判断，必要时自动转正）                  */
/* ------------------------------------------------------------------ */

/** 从页面投影对象（projectRow）还原干净的 data 字段 */
function paperPageDataOf(page) {
  return paperProjection.paperPageDataOf(page)
}

/**
 * 读取也可用于方向判断的视觉模型运行时：
 * 优先 app_config.model_registry_config 中 ocr_vision 绑定，其次 OCR_VISION_* 环境变量。
 * 只读服务端配置，密钥绝不下发、不写日志。
 */
async function readOrientationVisionRuntime() {
  try {
    const { db } = await getDb()
    const appConfig = await tableOf('app_config')
    const rows = await queryRowsOrEmpty(
      db.from(appConfig).select('*').eq('id', 'model_registry_config').limit(1),
      'orientation model registry'
    )
    const row = rows.length ? rows[0] : null
    const data = row && row.data && typeof row.data === 'object' ? row.data : null
    if (data && Array.isArray(data.services)) {
      const bindings = data.bindings && typeof data.bindings === 'object' ? data.bindings : {}
      const bound = bindings.ocr_vision && typeof bindings.ocr_vision === 'object' ? bindings.ocr_vision : null
      const service = bound && bound.service_id
        ? data.services.find(function (item) { return item && item.id === bound.service_id })
        : null
      const model = service && Array.isArray(service.models)
        ? service.models.find(function (item) { return item && item.id === bound.model_id })
        : null
      const endpoint = service ? String(service.endpoint || '').trim() : ''
      const apiKey = service ? String(service.api_key || '').trim() : ''
      if (service && model && /^https:\/\//i.test(endpoint) && apiKey) {
        return {
          endpoint: endpoint,
          model: String(model.id || bound.model_id || ''),
          apiKey: apiKey,
          source: 'model_registry'
        }
      }
    }
  } catch (error) {
    logInternalError('orientation registry read', error)
  }
  const endpoint = String(process.env.OCR_VISION_ENDPOINT || '').trim()
  const model = String(process.env.OCR_VISION_MODEL || '').trim()
  const apiKey = String(process.env.OCR_VISION_API_KEY || '').trim()
  if (/^https:\/\//i.test(endpoint) && model && apiKey) {
    return { endpoint: endpoint, model: model, apiKey: apiKey, source: 'env' }
  }
  return null
}

/** 思考开关参数复用共享视觉传输底座的规则（已知服务商才附带） */
function orientationThinkingPatch(runtime) {
  return sharedModelVision.buildThinkingDisabledPatch(runtime && runtime.endpoint, runtime && runtime.model)
}

/**
 * 让视觉模型只看文字朝向：返回 {rotate, confidence, reason}。
 * 传输/超时/错误归一化走共享底座 shared/backend/model/vision.js；
 * 本函数只负责领域提示词与结果解析；失败抛带 code 的错误，由上层降级为尺寸兜底。
 */
async function requestOrientationFromVision(runtime, dataUrl) {
  const prompt = imagingPrompts.ORIENTATION_PROMPT
  let result
  try {
    result = await sharedModelVision.callVisionJson({
      endpoint: runtime.endpoint,
      apiKey: runtime.apiKey,
      model: runtime.model,
      promptText: prompt.build(),
      dataUrl: dataUrl,
      maxTokens: 300,
      timeoutMs: paperOrientationLib.ORIENTATION_VISION_TIMEOUT_MS,
      codes: {
        timeout: 'ORIENTATION_TIMEOUT',
        requestFailed: 'ORIENTATION_REQUEST_FAILED',
        httpError: 'ORIENTATION_HTTP_ERROR',
        badResponse: 'ORIENTATION_BAD_RESPONSE'
      }
    })
  } catch (error) {
    const messages = {
      ORIENTATION_TIMEOUT: '方向检测模型请求超时',
      ORIENTATION_REQUEST_FAILED: '方向检测模型请求失败',
      ORIENTATION_HTTP_ERROR: error && error.message,
      ORIENTATION_BAD_RESPONSE: '方向检测模型返回体不是合法 JSON'
    }
    throw Object.assign(new Error(messages[error && error.code] || '方向检测模型请求失败'), {
      code: (error && error.code) || 'ORIENTATION_REQUEST_FAILED',
      detail: error && error.detail ? error.detail : undefined
    })
  }
  const decision = paperOrientationLib.parseOrientationModelText(result.content)
  if (!decision) {
    throw Object.assign(new Error('方向检测模型未返回可解析的旋转角度'), { code: 'ORIENTATION_BAD_RESPONSE' })
  }
  return decision
}

/** 并发受限的 map（方向检测最多 3 页同时请求，避免打爆模型接口/超时） */
async function mapWithConcurrency(items, limit, worker) {
  return paperAsyncUtil.mapWithConcurrency(items, limit, worker)
}

/**
 * 切分前：逐页判断是否需要旋转；需要则把原图转正、写回 submission_pages，
 * 并把本次提交的切分裁切坐标同步旋转到新方向，再交给 planPageSplits 切分。
 * 校验失败的切分不会触发任何旋转（调用方先做 prePlan）。
 */
async function autoOrientPaperPages(db, pagesTable, events, ctx, pages, rawSplits) {
  const at = new Date().toISOString()
  const runtime = await readOrientationVisionRuntime()
  const pending = pages.filter(function (page) {
    if (!page || page.orientation_checked !== true) return true
    // 之前只按尺寸兜底判定的页：配置了视觉模型后重新精确判断（相对当前朝向再旋转）
    return Boolean(runtime) && page.orientation_source === 'dimension_heuristic'
  })
  if (!pending.length) {
    return { ok: true, pages: pages, splits: rawSplits, report: [], rotatedCount: 0 }
  }

  const visionResults = await mapWithConcurrency(pending, 3, async function (page) {
    if (!runtime) return { vision: null, error: '' }
    try {
      const decision = await requestOrientationFromVision(runtime, String(page.image_data || ''))
      return { vision: decision, error: '' }
    } catch (error) {
      return { vision: null, error: (error && error.code) || 'ORIENTATION_FAILED' }
    }
  })

  // 先在内存里完成全部旋转计算（不写库）；任何一页失败都不产生半旋转状态
  const prepared = []
  for (let i = 0; i < pending.length; i += 1) {
    const page = pending[i]
    const base = paperPageDataOf(page)
    const width = Number(base.width) || 0
    const height = Number(base.height) || 0
    const visionInfo = visionResults[i]
    const decision = paperOrientationLib.pickRotationDecision({
      vision: visionInfo.vision,
      width: width,
      height: height
    })
    let rotated = null
    if (decision.rotate !== 0) {
      try {
        rotated = paperOrientationLib.rotateJpegDataUrl(base.image_data, decision.rotate)
      } catch (error) {
        return {
          ok: false,
          code: (error && error.code) || 'AUTO_ROTATE_FAILED',
          message: (error && error.message) || '自动转正作答图片失败，请重新上传该页',
          detail: { page_id: page.id, rotate: decision.rotate }
        }
      }
    }
    const nextWidth = rotated ? rotated.width : width
    const nextHeight = rotated ? rotated.height : height
    const noteParts = []
    if (decision.reason) noteParts.push(decision.reason)
    if (visionInfo.error) noteParts.push('视觉方向检测失败（' + visionInfo.error + '），按尺寸兜底')
    const nextData = Object.assign({}, base, {
      image_data: rotated ? rotated.dataUrl : base.image_data,
      mime: rotated ? rotated.mime : (base.mime || 'image/jpeg'),
      width: nextWidth || width || 0,
      height: nextHeight || height || 0,
      size: rotated ? rotated.bytes : base.size,
      original_width: base.original_width !== undefined ? base.original_width : (width || null),
      original_height: base.original_height !== undefined ? base.original_height : (height || null),
      auto_rotate: decision.rotate,
      orientation_checked: true,
      orientation_source: decision.source,
      orientation_confidence: decision.confidence,
      orientation_uncertain: Boolean(decision.uncertain),
      orientation_note: noteParts.join('；'),
      orientation_checked_at: at,
      auto_rotate_at: decision.rotate !== 0 ? at : (base.auto_rotate_at || null)
    })
    prepared.push({ page: page, data: nextData, decision: decision, error: visionInfo.error, rotated: Boolean(rotated) })
  }

  const rotateByPage = {}
  const report = []
  for (let i = 0; i < prepared.length; i += 1) {
    const item = prepared[i]
    const pageId = String(item.page.id || item.page.page_id || '').trim()
    if (!pageId) continue
    const updated = await db
      .from(pagesTable)
      .update({ data: item.data, updated_at: at })
      .eq('id', pageId)
    if (updated.error) {
      logInternalError('auto orient page update', updated.error)
      return {
        ok: false,
        code: 'AUTO_ORIENT_SAVE_FAILED',
        message: '保存自动转正后的作答图片失败，请重试',
        detail: { page_id: pageId }
      }
    }
    // 同步内存中的页面对象，供后续 planPageSplits 使用
    Object.assign(item.page, item.data)
    if (item.decision.rotate !== 0) rotateByPage[pageId] = item.decision.rotate
    report.push({
      page_id: pageId,
      page_no: Number(item.data.page_no) || 0,
      rotate: item.decision.rotate,
      source: item.decision.source,
      confidence: item.decision.confidence,
      uncertain: Boolean(item.decision.uncertain),
      note: String(item.data.orientation_note || '')
    })
    if (item.decision.rotate !== 0) {
      await insertEventBestEffort(db, events, {
        id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
        owner_id: ctx.uid,
        data: {
          submission_id: String(item.data.paper_submission_id || item.data.submission_id || ''),
          page_id: pageId,
          type: 'paper_auto_rotate',
          actor_uid: ctx.uid,
          actor_name: ctx.name,
          actor_source: 'student_http',
          reason: '切分前自动判断方向并转正 ' + item.decision.rotate + '°（' + item.decision.source + '）',
          rotation: item.decision.rotate,
          created_at: at
        },
        created_at: at,
        updated_at: at
      })
    }
  }

  // 裁切区域随图片旋转同步换算（仅换算被本次旋转的页，且只改提交里的 crop）
  const splits = (Array.isArray(rawSplits) ? rawSplits : []).map(function (item) {
    const safeItem = item && typeof item === 'object' ? item : {}
    const pid = String(safeItem.page_id || safeItem.pageId || '').trim()
    const angle = rotateByPage[pid]
    if (!angle || safeItem.crop === undefined || safeItem.crop === null) return item
    const transformed = paperOrientationLib.transformCropForRotation(safeItem.crop, angle)
    if (!transformed) return item
    return Object.assign({}, safeItem, { crop: transformed })
  })

  return {
    ok: true,
    pages: pages,
    splits: splits,
    report: report,
    rotatedCount: report.filter(function (item) { return item.rotate !== 0 }).length
  }
}

/**
 * 视觉模型一次调用完成：判断方向 + 在正立图上识别本页包含哪些题目及作物区域。
 * 返回 {rotate, confidence, items:[{label,crop}]}；失败抛带 code 的错误。
 */
async function requestAutoAnalyzeFromVision(runtime, dataUrl, questions) {
  const prompt = imagingPrompts.AUTO_ASSIGN_PROMPT
  let result
  try {
    result = await sharedModelVision.callVisionJson({
      endpoint: runtime.endpoint,
      apiKey: runtime.apiKey,
      model: runtime.model,
      promptText: prompt.build(questions),
      dataUrl: dataUrl,
      maxTokens: 700,
      timeoutMs: paperAutoAssignLib.AUTO_ASSIGN_VISION_TIMEOUT_MS,
      codes: {
        timeout: 'AUTO_ANALYZE_TIMEOUT',
        requestFailed: 'AUTO_ANALYZE_REQUEST_FAILED',
        httpError: 'AUTO_ANALYZE_HTTP_ERROR',
        badResponse: 'AUTO_ANALYZE_BAD_RESPONSE'
      }
    })
  } catch (error) {
    const messages = {
      AUTO_ANALYZE_TIMEOUT: '自动识别模型请求超时',
      AUTO_ANALYZE_REQUEST_FAILED: '自动识别模型请求失败',
      AUTO_ANALYZE_HTTP_ERROR: error && error.message,
      AUTO_ANALYZE_BAD_RESPONSE: '自动识别模型返回体不是合法 JSON'
    }
    throw Object.assign(new Error(messages[error && error.code] || '自动识别模型请求失败'), {
      code: (error && error.code) || 'AUTO_ANALYZE_REQUEST_FAILED',
      detail: error && error.detail ? error.detail : undefined
    })
  }
  const decision = paperAutoAssignLib.parseAutoAssignModelText(result.content)
  if (!decision) {
    throw Object.assign(new Error('自动识别模型未返回可解析的结果'), { code: 'AUTO_ANALYZE_BAD_RESPONSE' })
  }
  return decision
}

/**
 * 整卷提交自动处理（切分前）：逐页判断方向并转正 + 识别每页包含哪些题目及按题裁切区域。
 * - 视觉模型优先（一次调用同时取方向与题目归属，crop 以转正后的整图为坐标）；
 * - 无模型/失败/超预算：按页序兜底分配（保证每题有页、每页至少归 1 题），标记 uncertain 提示老师核对；
 * - 结果写回 submission_pages（旋转后的图片、方向检测字段、auto_question_map / auto_assign_source / auto_assign_checked）。
 */
function publishedQuestionsOf(info) {
  return paperProjection.publishedQuestionsOf(info)
}

/**
 * 自动判断方向/转正 + 识别每页题目归属。
 * options.allowVision=false 时只用本地尺寸兜底与页序分配（不发起任何模型网络请求，提交接口专用，保证不超时）。
 * 逐页预处理接口（paper.submission.autoPage）每页单独调用一次（allowVision=true），单次只调一次视觉模型。
 */
async function autoAnalyzePaperPages(db, pagesTable, events, ctx, info, pages, options) {
  const at = new Date().toISOString()
  const allowVision = !options || options.allowVision !== false
  const runtime = allowVision ? await readOrientationVisionRuntime() : null
  const pending = pages.filter(function (page) {
    if (!page) return false
    if (page.auto_assign_checked !== true || page.orientation_checked !== true) return true
    // 之前只能按页序/尺寸兜底的页：配置了视觉模型后允许重试一次，提升自动归属准确度
    return Boolean(runtime) && page.auto_assign_source === 'fallback_pages'
  })

  // 自动归属只面向本卷已发布给本班的题目（未发布题不参与识别，避免切分落到未发布题目）
  const publishedQuestions = publishedQuestionsOf(info)

  const visionResults = {}
  let visionTimeoutHit = false
  if (pending.length && runtime) {
    const startedAt = Date.now()
    await mapWithConcurrency(pending, paperAutoAssignLib.AUTO_ASSIGN_CONCURRENCY, async function (page) {
      const pageId = String(page.id || page.page_id || '')
      if (!pageId) return
      if (Date.now() - startedAt > paperAutoAssignLib.AUTO_ASSIGN_TOTAL_BUDGET_MS) {
        visionTimeoutHit = true
        visionResults[pageId] = { vision: null, error: 'AUTO_ANALYZE_BUDGET_EXCEEDED' }
        return
      }
      try {
        const decision = await requestAutoAnalyzeFromVision(
          runtime,
          String(page.image_data || ''),
          publishedQuestions
        )
        visionResults[pageId] = { vision: decision, error: '' }
      } catch (error) {
        visionResults[pageId] = { vision: null, error: (error && error.code) || 'AUTO_ANALYZE_FAILED' }
      }
    })
  } else if (pending.length) {
    pending.forEach(function (page) {
      visionResults[String(page.id || page.page_id || '')] = { vision: null, error: '' }
    })
  }

  // 1) 先在内存完成逐页旋转与模型结果整理（失败不产生半写状态）
  const preparedById = {}
  const modelResults = {}
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]
    const pageId = String(page.id || page.page_id || '')
    const base = paperPageDataOf(page)
    const isPending = pending.indexOf(page) !== -1
    const prevWidth = Number(base.width) || 0
    const prevHeight = Number(base.height) || 0

    if (!isPending) {
      // 已处理过的页：沿用当前已转正图片与已识别归属
      const stored = Array.isArray(base.auto_question_map) ? base.auto_question_map : []
      modelResults[pageId] = {
        rotate: 0,
        confidence: 1,
        items: stored.map(function (item) {
          return { label: String(item.question_id || ''), crop: item.crop || null }
        })
      }
      preparedById[pageId] = { page: page, data: base, changed: false, rotate: 0, source: String(base.orientation_source || 'stored'), uncertain: Boolean(base.auto_assign_uncertain) }
      continue
    }

    const visionInfo = visionResults[pageId] || { vision: null, error: '' }
    const visionPayload = visionInfo.vision
    const decision = paperOrientationLib.pickRotationDecision({
      vision: visionPayload
        ? { rotate: visionPayload.rotate, confidence: visionPayload.confidence, reason: '' }
        : null,
      width: prevWidth,
      height: prevHeight
    })
    let rotated = null
    if (decision.rotate !== 0) {
      try {
        rotated = paperOrientationLib.rotateJpegDataUrl(base.image_data, decision.rotate)
      } catch (error) {
        return {
          ok: false,
          code: (error && error.code) || 'AUTO_ROTATE_FAILED',
          message: (error && error.message) || '自动转正作答图片失败，请重新上传该页',
          detail: { page_id: pageId, rotate: decision.rotate }
        }
      }
    }
    const nextWidth = rotated ? rotated.width : prevWidth
    const nextHeight = rotated ? rotated.height : prevHeight

    // 只有方向判定来自视觉模型时才采用模型给的题目归属/裁切（其 crop 以正立后图片为坐标）
    if (visionPayload && decision.source === 'vision') {
      modelResults[pageId] = visionPayload
    } else {
      modelResults[pageId] = { rotate: 0, confidence: 0, items: [] }
    }

    const nextData = Object.assign({}, base, {
      image_data: rotated ? rotated.dataUrl : base.image_data,
      mime: rotated ? rotated.mime : (base.mime || 'image/jpeg'),
      width: nextWidth || prevWidth || 0,
      height: nextHeight || prevHeight || 0,
      size: rotated ? rotated.bytes : base.size,
      original_width: base.original_width !== undefined ? base.original_width : (prevWidth || null),
      original_height: base.original_height !== undefined ? base.original_height : (prevHeight || null),
      auto_rotate: decision.rotate,
      orientation_checked: true,
      orientation_source: decision.source,
      orientation_confidence: decision.confidence,
      orientation_uncertain: Boolean(decision.uncertain),
      orientation_note: visionInfo.error
        ? '视觉模型识别失败（' + visionInfo.error + '），按尺寸兜底'
        : String(decision.reason || base.orientation_note || ''),
      orientation_checked_at: at,
      auto_rotate_at: decision.rotate !== 0 ? at : (base.auto_rotate_at || null)
    })
    preparedById[pageId] = {
      page: page,
      data: nextData,
      transformed: Boolean(rotated),
      rotate: decision.rotate,
      source: decision.source,
      uncertain: Boolean(decision.uncertain),
      changed: true
    }
  }

  // 2) 规划页面 → 题目归属（模型结果优先，缺失页走页序兜底）
  const plan = paperAutoAssignLib.planAutoAssignments({
    pages: pages.map(function (page) { return { id: page.id || page.page_id || '' } }),
    questions: publishedQuestions,
    modelResults: modelResults
  })
  const reportByPage = {}
  plan.pageReports.forEach(function (item) {
    reportByPage[item.page_id] = item
  })

  // 3) 写回页面：旋转后的原图 + 归属结果 + 检测标记
  const report = []
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]
    const pageId = String(page.id || page.page_id || '')
    const prep = preparedById[pageId]
    if (!prep) continue
    const pageReport = reportByPage[pageId] || { source: 'fallback_pages', uncertain: true, rotate: 0, question_ids: [] }
    const questionIds = pageReport.question_ids || []
    // 只把视觉模型识别出的题目归属固化到页面；兜底（按页序）不固化，
    // 由提交时按全部页面统一分配，避免逐页预处理时单页兜底被误当成识别结果。
    const questionMap = pageReport.source === 'vision'
      ? questionIds.map(function (qid) {
          const hit = plan.assignments.find(function (a) {
            return a.page_id === pageId && a.question_id === qid
          })
          return { question_id: qid, crop: hit && hit.crop ? hit.crop : null }
        })
      : []
    const nextData = Object.assign({}, prep.data, {
      auto_question_map: questionMap,
      auto_assign_source: pageReport.source,
      auto_assign_uncertain: Boolean(pageReport.uncertain),
      auto_assign_checked: true,
      auto_assign_checked_at: at
    })
    if (prep.changed) {
      const updated = await db
        .from(pagesTable)
        .update({ data: nextData, updated_at: at })
        .eq('id', pageId)
      if (updated.error) {
        logInternalError('auto analyze page update', updated.error)
        return {
          ok: false,
          code: 'AUTO_ANALYZE_SAVE_FAILED',
          message: '保存自动识别/转正后的作答图片失败，请重试',
          detail: { page_id: pageId }
        }
      }
      Object.assign(page, nextData)
    }
    report.push({
      page_id: pageId,
      page_no: Number(nextData.page_no) || 0,
      rotate: prep.rotate,
      source: pageReport.source || prep.source,
      confidence: Number(nextData.orientation_confidence) || 0,
      uncertain: Boolean(pageReport.uncertain),
      question_ids: questionIds,
      note: String(nextData.orientation_note || '')
    })
    if (prep.rotate !== 0) {
      await insertEventBestEffort(db, events, {
        id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
        owner_id: ctx.uid,
        data: {
          submission_id: String(nextData.paper_submission_id || nextData.submission_id || ''),
          page_id: pageId,
          type: 'paper_auto_rotate',
          actor_uid: ctx.uid,
          actor_name: ctx.name,
          actor_source: 'student_http',
          reason: '提交后自动判断方向并转正 ' + prep.rotate + '°（' + prep.source + '）',
          rotation: prep.rotate,
          created_at: at
        },
        created_at: at,
        updated_at: at
      })
    }
  }
  if (visionTimeoutHit) {
    await insertEventBestEffort(db, events, {
      id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
      owner_id: ctx.uid,
      data: {
        submission_id: String(pages[0] && (pages[0].paper_submission_id || pages[0].submission_id) || ''),
        type: 'paper_auto_analyze_budget',
        actor_uid: ctx.uid,
        actor_name: ctx.name,
        actor_source: 'student_http',
        reason: '自动识别总预算用尽，剩余页按页序兜底分配',
        created_at: at
      },
      created_at: at,
      updated_at: at
    })
  }

  return {
    ok: true,
    pages: pages,
    assignments: plan.assignments,
    report: report,
    rotatedCount: report.filter(function (item) { return item.rotate !== 0 }).length,
    uncertainCount: plan.uncertainCount,
    fallbackPages: plan.fallbackPages,
    uncoveredQuestionIds: plan.uncoveredQuestionIds,
    visionUsed: Object.keys(visionResults).some(function (key) { return Boolean(visionResults[key] && visionResults[key].vision) })
  }
}

/**
 * 把切分归属落库：按题目创建逐题切分子提交 + 派生页（保留整卷原件）、父提交记切分结果。
 * 供自动提交（无需学员手动切分）和兼容的手动切分端点共用。
 */
async function applyPaperSplit(db, submissions, pagesTable, events, ctx, parentRow, parentData, info, plan, orientationReport) {
  const parentId = parentRow.id
  const paperId = info.paperId
  // 先标记旧的 draft 子提交失效（重新切分时重建，避免残留空题子提交）；整卷原件页保持不动
  await discardPaperChildren(db, submissions, parentId)

  const at = new Date().toISOString()
  const childIds = []
  const splitMeta = []
  for (const group of plan.groups) {
    const qid = group.question_id
    const qRow = info.questionMap[qid]
    const qData = qRow && qRow.data && typeof qRow.data === 'object' ? qRow.data : {}
    const assignmentRow = info.assignmentByQuestion[qid]
    const assignmentData = assignmentRow && assignmentRow.data && typeof assignmentRow.data === 'object' ? assignmentRow.data : {}
    const childId = 'sub_' + require('node:crypto').randomBytes(12).toString('hex')
    const rubricId = String(assignmentData.rubric_id || qData.rubric_id || '') || null
    const rubricVersionRaw =
      assignmentData.rubric_version !== undefined && assignmentData.rubric_version !== null && assignmentData.rubric_version !== ''
        ? assignmentData.rubric_version
        : qData.rubric_version
    const rubricVersion =
      rubricVersionRaw === undefined || rubricVersionRaw === null || rubricVersionRaw === '' ? null : rubricVersionRaw
    const totalScoreRaw = assignmentData.total_score !== undefined && assignmentData.total_score !== null
      ? assignmentData.total_score
      : qData.total_score
    const totalScore = Number.isFinite(Number(totalScoreRaw)) ? Number(totalScoreRaw) : null
    const derivedPageIds = group.pages.map(function () {
      return 'sp_' + require('node:crypto').randomBytes(12).toString('hex')
    })
    const childData = {
      submission_mode: paperSubmissionLib.PAPER_CHILD_MODE,
      paper_submission_id: parentId,
      paper_id: paperId,
      paper_title: info.paperTitle,
      assignment_id: assignmentRow.id,
      question_id: qid,
      student_uid: ctx.uid,
      student_name: ctx.name,
      student_no: ctx.studentNo,
      identity_kind: 'student',
      class_id: ctx.classId,
      rubric_id: rubricId,
      rubric_version: rubricVersion,
      total_score: totalScore,
      max_score: totalScore,
      question_type: String(qData.question_type || assignmentData.question_type || 'summary'),
      title: String(qData.title || assignmentData.title || ''),
      state: 'draft',
      final_score: null,
      answer_text: '',
      answer_length: 0,
      answer_source: 'paper_split',
      page_count: group.pages.length,
      page_ids: derivedPageIds,
      revision: 1,
      created_at: at
    }
    const insertedChild = await db.from(submissions).insert({
      id: childId,
      owner_id: ctx.uid,
      data: childData,
      created_at: at,
      updated_at: at
    })
    if (insertedChild.error) {
      logInternalError('paper split insert child', insertedChild.error)
      return { ok: false, code: 'PAPER_SPLIT_FAILED', message: '生成逐题提交失败，请重试', detail: { question_id: qid } }
    }
    childIds.push(childId)
    splitMeta.push({
      question_id: qid,
      question_no: String(qData.question_no || ''),
      title: String(qData.title || ''),
      submission_id: childId,
      page_count: group.pages.length,
      state: 'draft'
    })

    // 生成该题的切分页（派生行，保留整卷原图；一图多题时同一原图可派生到多道题，
    // 多图一题时按原图上传顺序重排 page_no；带按题裁切区域 crop）
    for (let i = 0; i < group.pages.length; i += 1) {
      const entry = group.pages[i]
      const sourceData = entry.data && typeof entry.data === 'object' ? entry.data : {}
      const derivedId = derivedPageIds[i]
      const pageData = Object.assign({}, sourceData, {
        submission_id: childId,
        paper_submission_id: parentId,
        assignment_id: assignmentRow.id,
        question_id: qid,
        page_no: i + 1,
        upload_seq: entry.seq,
        upload_id: 'pd_' + derivedId.replace(/^sp_/, ''),
        source_upload_id: String(sourceData.upload_id || ''),
        source_page_id: entry.page_id,
        source_page_no: Number(sourceData.page_no) || Number(sourceData.upload_seq) || entry.seq,
        page_role: paperSubmissionLib.PAPER_PAGE_ROLE_DERIVED,
        crop: entry.crop || null,
        // 派生切片不复制整张原图（避免每道题都存一份 base64 把表/响应撑爆）：
        // 按 source_page_id 回读来源整卷原图，再按 crop 区域展示/OCR 裁切
        image_data: '',
        has_image: true,
        mime: String(sourceData.mime || 'image/jpeg'),
        width: Number(sourceData.width) || 0,
        height: Number(sourceData.height) || 0,
        size: Number(sourceData.size) || 0,
        name: String(sourceData.name || ''),
        ocr_text: '',
        source: 'paper_split_copy',
        is_deleted: false,
        created_at: at,
        updated_at: at
      })
      const insertedPage = await db.from(pagesTable).insert({
        id: derivedId,
        owner_id: ctx.uid,
        data: pageData,
        created_at: at,
        updated_at: at
      })
      if (insertedPage.error) {
        logInternalError('paper split insert derived page', insertedPage.error)
        return {
          ok: false,
          code: 'PAPER_SPLIT_FAILED',
          message: '生成题目切分作答页失败，请重试',
          detail: { question_id: qid, page_id: entry.page_id }
        }
      }
    }

    await insertEventBestEffort(db, events, {
      id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
      owner_id: ctx.uid,
      data: {
        submission_id: childId,
        paper_submission_id: parentId,
        paper_id: paperId,
        question_id: qid,
        type: 'created',
        from: '',
        to: 'draft',
        submission_mode: paperSubmissionLib.PAPER_CHILD_MODE,
        actor_uid: ctx.uid,
        actor_name: ctx.name,
        actor_source: 'student_http',
        reason: '整卷提交自动/按题切分：' + String(qData.question_no || '') + ' 共 ' + group.pages.length + ' 页（待老师 OCR 转写）',
        created_at: at
      },
      created_at: at,
      updated_at: at
    })
  }

  const nextParentData = Object.assign({}, parentData, {
    split_done: true,
    question_splits: splitMeta,
    page_assignments: plan.assignments,
    child_submission_ids: childIds,
    page_count: plan.total_pages,
    orientation_report: orientationReport || parentData.orientation_report || [],
    revision: (Number(parentData.revision) || 1) + 1
  })
  const updatedParent = await db
    .from(submissions)
    .update({ data: nextParentData, updated_at: at })
    .eq('id', parentId)
  if (updatedParent.error) {
    logInternalError('paper split update parent', updatedParent.error)
    return { ok: false, code: 'PAPER_SPLIT_FAILED', message: '保存切分结果失败，请重试', detail: { submission_id: parentId } }
  }
  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: parentId,
      paper_id: paperId,
      type: 'paper_split',
      from: 'draft',
      to: 'draft',
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: '按题目切分整卷图片并加载到各题：' + splitMeta.length + ' 题 / ' + plan.total_pages + ' 页原图 / ' + plan.total_assignments + ' 份题目切片',
      created_at: at
    },
    created_at: at,
    updated_at: at
  })
  return { ok: true, childIds: childIds, splitMeta: splitMeta }
}

/**
 * 读取整卷提交视图：父提交（草稿/已提交）、切分到各题的页、子提交与题目信息。
 */
async function buildPaperSubmissionView(ctx, paperId, explicitParentId) {
  const info = await loadPaperContextForStudent(ctx, paperId)
  if (!info.ok) return info
  const db = info.db
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')

  const parentsRes = await db
    .from(submissions)
    .select('*')
    .eq('data->>student_uid', ctx.uid)
    .eq('data->>paper_id', info.paperId)
    .eq('data->>submission_mode', paperSubmissionLib.PAPER_SUBMISSION_MODE)
    .order('updated_at', { ascending: false })
    .limit(10)
  if (parentsRes.error) {
    logInternalError('paper submission view parents', parentsRes.error)
    return paperFail('PAPER_LOAD_FAILED', '读取整卷提交记录失败，请重试')
  }
  const parentRows = (Array.isArray(parentsRes.data) ? parentsRes.data : []).filter(function (row) {
    const d = row && row.data && typeof row.data === 'object' ? row.data : {}
    return d.is_deleted !== true
  })
  let parentRow = null
  if (explicitParentId) {
    parentRow = parentRows.find(function (row) { return row.id === String(explicitParentId) }) || null
    if (!parentRow) {
      const found = await db.from(submissions).select('*').eq('id', String(explicitParentId)).limit(1)
      const row = Array.isArray(found.data) && found.data.length ? found.data[0] : null
      const d = row && row.data && typeof row.data === 'object' ? row.data : {}
      if (row && d.student_uid === ctx.uid && d.paper_id === info.paperId && d.is_deleted !== true) parentRow = row
    }
    if (!parentRow) return paperFail('SUBMISSION_NOT_FOUND', '整卷提交记录不存在', { submission_id: explicitParentId })
  } else {
    parentRow =
      parentRows.find(function (row) {
        return String((row.data || {}).state || '') === 'draft'
      }) ||
      parentRows[0] ||
      null
  }

  let parent = null
  let parentPages = []
  let children = []
  if (parentRow) {
    const parentData = parentRow.data && typeof parentRow.data === 'object' ? parentRow.data : {}
    parent = Object.assign(projectRow(parentRow), { is_paper: true })
    parentPages = (await loadPaperSourcePages(db, pagesTable, parentRow.id)).map(pageForView)

    const childRes = await db
      .from(submissions)
      .select('*')
      .eq('data->>paper_submission_id', parentRow.id)
      .limit(100)
    const childRows = (Array.isArray(childRes.data) ? childRes.data : []).filter(function (row) {
      const d = row && row.data && typeof row.data === 'object' ? row.data : {}
      return d.is_deleted !== true && paperSubmissionLib.isPaperChildData(d)
    })
    childRows.sort(function (a, b) {
      const qa = info.questionMap[String((a.data || {}).question_id || '')]
      const qb = info.questionMap[String((b.data || {}).question_id || '')]
      const ka = qa ? paperSubmissionLib.paperQuestionSortKey(qa) : 999
      const kb = qb ? paperSubmissionLib.paperQuestionSortKey(qb) : 999
      if (ka !== kb) return ka - kb
      return String(a.id).localeCompare(String(b.id))
    })
    for (const childRow of childRows) {
      const cd = childRow.data && typeof childRow.data === 'object' ? childRow.data : {}
      const qid = String(cd.question_id || '')
      const qRow = info.questionMap[qid] || null
      const qd = qRow && qRow.data && typeof qRow.data === 'object' ? qRow.data : {}
      const pages = (await loadPagesOfSubmission(db, pagesTable, childRow.id)).map(pageForView)
      children.push(
        Object.assign(projectRow(childRow), {
          question_no: String(qd.question_no || ''),
          question_title: String(qd.title || ''),
          question_type: String(qd.question_type || ''),
          total_score: Number(cd.total_score) || Number(qd.total_score) || null,
          pages: pages
        })
      )
    }
    // 父提交上保存的切分信息如与子提交不一致（例如仅部分切分）时，以子提交实际页为准
    parent.question_splits = children.map(function (child) {
      return {
        question_id: String(child.question_id || ''),
        question_no: String(child.question_no || ''),
        submission_id: child.id,
        page_count: Array.isArray(child.pages) ? child.pages.length : 0,
        state: String(child.state || '')
      }
    })
    parent.child_submission_ids = children.map(function (child) { return child.id })
    parent.split_done = children.length > 0
    parent.page_count = parentPages.length || Number(parentData.page_count) || 0
  }

  // 切分归属（一图多题/多图一题）：优先取父提交保存的 page_assignments；旧草稿无该字段时从子提交页反推
  let pageAssignments = []
  const storedAssignments =
    parent && Array.isArray(parent.page_assignments) ? parent.page_assignments : []
  if (storedAssignments.length) {
    pageAssignments = storedAssignments.map(function (item) {
      const a = item && typeof item === 'object' ? item : {}
      return {
        page_id: String(a.page_id || ''),
        question_id: String(a.question_id || ''),
        crop: a.crop ? paperSubmissionLib.normalizeCrop(a.crop) : null
      }
    })
  } else {
    children.forEach(function (child) {
      const qid = String(child.question_id || '')
      ;(Array.isArray(child.pages) ? child.pages : []).forEach(function (page) {
        const pd = page && page.data && typeof page.data === 'object' ? page.data : page || {}
        const sourceId = String(pd.source_page_id || '')
        if (!sourceId) return
        const exists = pageAssignments.some(function (a) {
          return a.page_id === sourceId && a.question_id === qid
        })
        if (!exists) {
          pageAssignments.push({
            page_id: sourceId,
            question_id: qid,
            crop: pd.crop ? paperSubmissionLib.normalizeCrop(pd.crop) : null
          })
        }
      })
    })
  }

  return {
    ok: true,
    db: db,
    info: info,
    page_assignments: pageAssignments,
    paper: {
      paper_id: info.paperId,
      title: info.paperTitle,
      total_score: info.totalScore,
      question_count: info.questions.length,
      class_id: ctx.classId
    },
    // 整卷面板只需要题号/标题/发布状态；不重复下发题干与给定资料（页面已从作业列表读取），
    // 避免单次响应被长材料撑大触发网关拒收
    questions: info.questions.map(function (row) {
      const assignment = info.assignmentByQuestion[row.id] || null
      const ad = assignment && assignment.data && typeof assignment.data === 'object' ? assignment.data : {}
      const qd = row.data && typeof row.data === 'object' ? row.data : {}
      return {
        question_id: row.id,
        question_no: String(qd.question_no || ''),
        title: String(qd.title || ''),
        question_type: String(qd.question_type || ''),
        published: Boolean(assignment),
        assignment_id: assignment ? assignment.id : '',
        total_score: Number(ad.total_score !== undefined && ad.total_score !== null ? ad.total_score : qd.total_score) || null,
        published_at: assignment ? String(ad.published_at || '') : ''
      }
    }),
    missing_questions: info.missingQuestions.map(function (row) {
      const d = row.data && typeof row.data === 'object' ? row.data : {}
      return { question_id: row.id, question_no: String(d.question_no || ''), title: String(d.title || '') }
    }),
    parent: parent,
    parent_pages: parentPages,
    page_assignments: pageAssignments,
    children: children
  }
}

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
 * 修改整卷原图（旋转矫正 / 裁剪去水印）：只允许在整卷草稿、本人来源页上更新图片。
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
  const updated = await db
    .from(pagesTable)
    .update({
      data: Object.assign({}, pageData, {
        image_data: parsedImage.dataUrl,
        mime: parsedImage.mime,
        width: width || pageData.width || 0,
        height: height || pageData.height || 0,
        size: parsedImage.bytes,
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

/** 学员提交整卷：父提交与全部逐题子提交一起进入待初批（老师按整卷批阅） */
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
  let parentData = parentRow.data && typeof parentRow.data === 'object' ? parentRow.data : {}
  if (String(parentData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该整卷提交', { submission_id: parentId })
  }
  if (!paperSubmissionLib.isPaperSubmissionData(parentData)) {
    return fail('NOT_PAPER_SUBMISSION', '该提交不是整卷提交', { submission_id: parentId })
  }
  if (String(parentData.state || '') !== 'draft') {
    return fail('ILLEGAL_TRANSITION', '整卷提交已提交过，不能重复提交', {
      submission_id: parentId,
      state: parentData.state || ''
    })
  }

  async function reloadChildren() {
    const childRes = await db
      .from(submissions)
      .select('*')
      .eq('data->>paper_submission_id', parentId)
      .limit(100)
    return (Array.isArray(childRes.data) ? childRes.data : []).filter(function (row) {
      const d = row && row.data && typeof row.data === 'object' ? row.data : {}
      return d.is_deleted !== true && paperSubmissionLib.isPaperChildData(d)
    })
  }

  let children = await reloadChildren()
  let autoReport = parentData.auto_processing && typeof parentData.auto_processing === 'object'
    ? parentData.auto_processing
    : null

  if (!parentData.split_done || !children.length) {
    // 学员只需上传并提交：系统在提交时自动判断方向/转正、识别每页所属题目（一图多题/多图一题），
    // 按题生成切分子提交后再统一进入待初批。
    const paperId = String(parentData.paper_id || '').trim()
    const autoInfo = await loadPaperContextForStudent(ctx, paperId)
    if (!autoInfo.ok) return failPaperContext(autoInfo)
    const autoPages = await loadPaperSourcePages(db, pagesTable, parentId)
    if (!autoPages.length) {
      return fail('NO_PAGES', '还没有可处理的作答图片，请先上传整卷图片再提交', { submission_id: parentId })
    }
    // 提交接口绝不再发起视觉模型网络请求（视觉识别由前端逐页调用 paper.submission.autoPage 完成并落库），
    // 未预处理/模型失败的页在这里用本地尺寸兜底 + 按页序统一分配，保证提交快速、不触发网关超时。
    const autoAnalyzed = await autoAnalyzePaperPages(db, pagesTable, events, ctx, autoInfo, autoPages, { allowVision: false })
    if (!autoAnalyzed.ok) {
      return fail(autoAnalyzed.code || 'AUTO_ANALYZE_FAILED', autoAnalyzed.message || '整卷图片自动处理失败', autoAnalyzed.detail || undefined)
    }
    // 以各页已固化的视觉识别结果（auto_question_map）为输入，按全部原图统一做题目归属：
    // 视觉识别成功的页沿用其结果；缺失页/兜底页按页序自动补齐，保证每题有页、每页至少 1 题。
    const storedModelResults = {}
    autoAnalyzed.pages.forEach(function (page) {
      const pd = paperPageDataOf(page)
      const pid = String(page.id || page.page_id || '')
      if (!pid) return
      if (pd.auto_assign_source === 'vision' && Array.isArray(pd.auto_question_map)) {
        storedModelResults[pid] = {
          rotate: 0,
          confidence: Number(pd.orientation_confidence) || 0.9,
          items: pd.auto_question_map.map(function (item) {
            return {
              label: String((item && item.question_id) || ''),
              crop: item && item.crop ? item.crop : null
            }
          })
        }
      } else {
        storedModelResults[pid] = { rotate: 0, confidence: 0, items: [] }
      }
    })
    const collective = paperAutoAssignLib.planAutoAssignments({
      pages: autoAnalyzed.pages.map(function (page) { return { id: page.id || page.page_id || '' } }),
      questions: publishedQuestionsOf(autoInfo),
      modelResults: storedModelResults
    })
    const autoAssignments = collective.assignments
    const reportByPage = {}
    collective.pageReports.forEach(function (item) {
      reportByPage[item.page_id] = item
    })
    const autoPlan = paperSubmissionLib.planPageSplits({
      pages: autoAnalyzed.pages,
      splits: autoAssignments,
      question_ids: autoInfo.publishedIds
    })
    if (!autoPlan.ok) return fail(autoPlan.code, autoPlan.message, autoPlan.detail)
    const orientationReport = autoAnalyzed.report.map(function (item) {
      const planReport = reportByPage[item.page_id] || { source: 'fallback_pages', uncertain: true, question_ids: [] }
      return {
        page_id: item.page_id,
        page_no: item.page_no,
        rotate: item.rotate,
        source: planReport.source === 'vision' ? 'vision' : 'fallback_pages',
        confidence: item.confidence,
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
      autoInfo,
      autoPlan,
      orientationReport
    )
    if (!applied.ok) return fail(applied.code || 'PAPER_SPLIT_FAILED', applied.message || '整卷自动切分失败', applied.detail || undefined)
    // 回读父提交与逐题子提交（applyPaperSplit 已写入 split_done / child_submission_ids 等）
    const refreshedParent = await db.from(submissions).select('*').eq('id', parentId).limit(1)
    const refreshedRow = Array.isArray(refreshedParent.data) && refreshedParent.data.length ? refreshedParent.data[0] : parentRow
    parentData = refreshedRow.data && typeof refreshedRow.data === 'object' ? refreshedRow.data : parentData
    children = await reloadChildren()
    autoReport = {
      rotated_count: autoAnalyzed.rotatedCount,
      uncertain_pages: collective.uncertainCount,
      fallback_pages: collective.fallbackPages,
      uncovered_question_ids: collective.uncoveredQuestionIds,
      vision_used: orientationReport.some(function (item) { return item.source === 'vision' }),
      question_count: applied.splitMeta.length,
      page_count: autoPlan.total_pages,
      slice_count: autoPlan.total_assignments,
      pages: orientationReport
    }
    const patchedParent = await db
      .from(submissions)
      .update({
        data: Object.assign({}, parentData, { auto_processing: autoReport }),
        updated_at: new Date().toISOString()
      })
      .eq('id', parentId)
    if (!patchedParent.error) {
      parentData = Object.assign({}, parentData, { auto_processing: autoReport })
    }
  }

  if (!parentData.split_done || !children.length) {
    return fail('PAPER_SPLIT_REQUIRED', '整卷图片自动识别未生成可提交的逐题记录，请稍后重试', {
      submission_id: parentId
    })
  }

  // 核验：整卷原图已经过方向检测（切分时自动转正），每张原图至少归属一道题、每道题子提交都有切分页
  const sourcePages = await loadPaperSourcePages(db, pagesTable, parentId)
  const orientationPending = sourcePages.filter(function (page) {
    return page && page.orientation_checked !== true
  })
  if (orientationPending.length) {
    return fail('PAPER_ORIENTATION_PENDING', '整卷图片尚未完成自动方向检测与转正，请重试提交', {
      submission_id: parentId,
      pending_page_ids: orientationPending.map(function (page) { return page.id || page.page_id || '' })
    })
  }
  const storedAssignments = Array.isArray(parentData.page_assignments) ? parentData.page_assignments : []
  if (sourcePages.length) {
    const unsplit = sourcePages.filter(function (page) {
      return !storedAssignments.some(function (a) {
        return String((a && a.page_id) || '') === String(page.id || '')
      })
    })
    if (unsplit.length) {
      return fail('PAPER_SPLIT_INCOMPLETE', '还有整卷图片没有归属题目，请重试提交', {
        submission_id: parentId,
        total_pages: sourcePages.length,
        unsplit_pages: unsplit.length
      })
    }
  }
  let totalSlices = 0
  for (const child of children) {
    const cd = child.data && typeof child.data === 'object' ? child.data : {}
    const qid = String(cd.question_id || '')
    if (!cd.assignment_id || !qid) {
      return fail('PAPER_SPLIT_INCOMPLETE', '存在未绑定题目或发布记录的切分，请重试提交', {
        submission_id: parentId,
        child_submission_id: child.id
      })
    }
    const childPages = await db
      .from(pagesTable)
      .select('id')
      .eq('data->>submission_id', child.id)
      .limit(MAX_SUBMISSION_PAGES + 1)
    if (!Array.isArray(childPages.data) || !childPages.data.length) {
      return fail('PAPER_SPLIT_INCOMPLETE', '有一道题没有作答图片，请重试提交', {
        submission_id: parentId,
        child_submission_id: child.id,
        question_id: qid
      })
    }
    if (childPages.data.length > MAX_SUBMISSION_PAGES) {
      return fail('PAPER_SPLIT_INCOMPLETE', '有一道题被分到了超过 ' + MAX_SUBMISSION_PAGES + ' 页图片，请减少该题图片后重试提交', {
        submission_id: parentId,
        child_submission_id: child.id,
        question_id: qid,
        max_pages: MAX_SUBMISSION_PAGES
      })
    }
    totalSlices += childPages.data.length
  }
  const totalPageCount = sourcePages.length || totalSlices

  const at = new Date().toISOString()
  const childIds = []
  for (const child of children) {
    const cd = child.data && typeof child.data === 'object' ? child.data : {}
    const nextChildData = Object.assign({}, cd, {
      state: 'queued_initial',
      submitted_at: at,
      queued_initial_at: at,
      state_updated_by: ctx.uid,
      state_updated_at: at,
      revision: (Number(cd.revision) || 1) + 1
    })
    const updatedChild = await db
      .from(submissions)
      .update({ data: nextChildData, updated_at: at })
      .eq('id', child.id)
    if (updatedChild.error) {
      logInternalError('paper submit update child', updatedChild.error)
      return fail('PAPER_SUBMIT_FAILED', '提交逐题子记录失败，请重试', {
        submission_id: parentId,
        child_submission_id: child.id
      })
    }
    childIds.push(child.id)
    await insertEventBestEffort(db, events, {
      id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
      owner_id: ctx.uid,
      data: {
        submission_id: child.id,
        paper_submission_id: parentId,
        question_id: String(cd.question_id || ''),
        type: 'transition',
        from: 'draft',
        to: 'queued_initial',
        actor_uid: ctx.uid,
        actor_name: ctx.name,
        actor_source: 'student_http',
        reason: String(payload.reason || '学员提交整卷作答（系统已自动识别并切分），等待老师逐题 OCR / 批阅'),
        created_at: at
      },
      created_at: at,
      updated_at: at
    })
  }

  const nextParentData = Object.assign({}, parentData, {
    state: 'queued_initial',
    submitted_at: at,
    queued_initial_at: at,
    state_updated_by: ctx.uid,
    state_updated_at: at,
    child_submission_ids: childIds,
    page_count: totalPageCount,
    slice_count: totalSlices,
    auto_processing: autoReport,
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
      reason: String(payload.reason || '学员提交整卷作答：系统自动识别并切分 ' + childIds.length + ' 题 / ' + totalPageCount + ' 页原图 / ' + totalSlices + ' 份切片，等待老师按整卷批阅'),
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  return ok({
    submission_id: parentId,
    paper_id: String(parentData.paper_id || ''),
    state: 'queued_initial',
    submitted_at: at,
    question_count: childIds.length,
    page_count: totalPageCount,
    slice_count: totalSlices,
    child_submission_ids: childIds,
    auto_processing: autoReport
  })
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
  if (String(parentData.state || '') !== 'draft') {
    return fail('SUBMISSION_NOT_DRAFT', '整卷提交已提交，不能再修改', {
      submission_id: parentId,
      state: parentData.state || ''
    })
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
  actionAssignmentGet,
  actionAssignmentList,
  actionPageImageGet,
  actionPaperSubmissionAutoPage,
  actionPaperSubmissionCreate,
  actionPaperSubmissionPageAdd,
  actionPaperSubmissionPageRemove,
  actionPaperSubmissionPageUpdate,
  actionPaperSubmissionSplit,
  actionPaperSubmissionSubmit,
  actionPaperSubmissionView,
  actionReportPaperGet,
  actionReviewGet,
  actionSubmissionAnswerSave,
  actionSubmissionCreate,
  actionSubmissionGet,
  actionSubmissionList,
  actionSubmissionPageAdd,
  actionTransition,
  applyPaperSplit,
  autoAnalyzePaperPages,
  autoOrientPaperPages,
  buildPaperSubmissionView,
  discardPaperChildren,
  failPaperContext,
  loadPagesOfSubmission,
  loadPaperContextForStudent,
  loadPaperSourcePages,
  mapWithConcurrency,
  orientationThinkingPatch,
  pageForView,
  paperFail,
  paperPageDataOf,
  paperParentResetSplitPatch,
  parseImageDataUrl,
  publishedQuestionsOf,
  readOrientationVisionRuntime,
  requestAutoAnalyzeFromVision,
  requestOrientationFromVision
}
