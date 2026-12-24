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
      questionRows = await queryAllRows(db, questions, function (q) {
        return q.eq('data->>paper_id', paperId)
      })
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
    questionRows = await queryAllRows(db, questions, function (q) {
      return q.eq('data->>paper_id', paperId)
    })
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
  const mySubmissions = await queryAllRows(db, submissions, function (q) {
    return q.eq('data->>student_uid', ctx.uid)
  })
  mySubmissions.sort(function (a, b) {
    const ta = String(a.updated_at || '')
    const tb = String(b.updated_at || '')
    if (ta !== tb) return ta < tb ? 1 : -1
    return String(a.id || '').localeCompare(String(b.id || ''))
  })

  const items = []
  const missing = []
  for (let i = 0; i < questionRows.length; i += 1) {
    const qRow = questionRows[i]
    const qData = qRow.data && typeof qRow.data === 'object' ? qRow.data : {}
    const qNo = String(qData.question_no || '').trim()
    const candidates = mySubmissions.filter(function (row) {
      const d = row.data && typeof row.data === 'object' ? row.data : {}
      if (d.is_deleted === true) return false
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

  const questionRows = await queryAllRows(db, questions, function (q) {
    return q.eq('data->>paper_id', safePaperId)
  })
  const liveQuestions = paperSubmissionLib.sortQuestionRows(
    questionRows.filter(function (row) {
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

  // 按 id 游标分页读取本班全部发布记录后再筛选本卷题目：
  // 不能只取前 200 条——班级里历史作业/试卷积累超过 200 条后，后面发布的本卷题目（如第四、五题）
  // 会被截掉，publishedQuestions 变成只有前几题，重新切分时模型题目清单里没有这些题，于是「切不出来」。
  const assignmentByQuestion = {}
  let lastAssignmentId = ''
  for (let page = 0; page < 50; page += 1) {
    let pageQuery = db.from(assignments).select('*').eq('data->>class_id', ctx.classId)
    if (lastAssignmentId) pageQuery = pageQuery.gt('id', lastAssignmentId)
    const assignmentRes = await pageQuery.order('id', { ascending: true }).limit(200)
    if (assignmentRes.error) {
      logInternalError('paper submission load assignments', assignmentRes.error)
      return paperFail('ASSIGNMENT_LOAD_FAILED', '读取本卷发布记录失败，请重试')
    }
    const rows = Array.isArray(assignmentRes.data) ? assignmentRes.data : []
    rows.forEach(function (row) {
      const d = row && row.data && typeof row.data === 'object' ? row.data : {}
      const qid = String(d.question_id || '')
      if (!qid || !qidSet[qid]) return
      if (String(d.class_id || '') !== ctx.classId) return
      if (d.paper_id && String(d.paper_id) !== safePaperId) return
      if (!assignmentByQuestion[qid]) assignmentByQuestion[qid] = row
    })
    if (rows.length < 200) break
    lastAssignmentId = String(rows[rows.length - 1].id || '')
  }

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
  // 分页取全部页面再过滤软删除：重传/重切产生的软删除页不能占满固定条数把有效页挤掉
  const rows = await queryAllRows(db, pagesTable, function (q) {
    return q.eq('data->>submission_id', submissionId)
  })
  return rows
    .map(projectRow)
    .filter(function (page) {
      const d = page && page.data && typeof page.data === 'object' ? page.data : page || {}
      return d.is_deleted !== true
    })
    .sort(function (a, b) {
      const da = a.data && typeof a.data === 'object' ? a.data : {}
      const db2 = b.data && typeof b.data === 'object' ? b.data : {}
      return (Number(da.page_no) || 0) - (Number(db2.page_no) || 0) || String(a.id || '').localeCompare(String(b.id || ''))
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
  // 分页取全部旧子提交（重切多次会累积大量已软删子提交，固定 limit 会漏掉更早的仍存活子提交）
  const rows = await queryAllRows(db, submissionsTable, function (q) {
    return q.eq('data->>paper_submission_id', parentId)
  })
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

/**
 * 腾讯云 OCR 题号锚点（路线1）运行时配置：
 * 优先 app_config.ocr_tencent_config，其次 TENCENT_OCR_* 环境变量。
 * mode 默认 off（不调用、不产生费用）：shadow=只记录锚点与视觉 crop 的偏差，不改切分结果；
 * commit=探针 PASS 时用锚点切分替换视觉 crop。密钥只在服务端内存中使用，不写日志、不下发前端。
 */
async function readTencentAnchorRuntime() {
  let cfg = null
  try {
    const { db } = await getDb()
    const appConfig = await tableOf('app_config')
    const rows = await queryRowsOrEmpty(
      db.from(appConfig).select('*').eq('id', 'ocr_tencent_config').limit(1),
      'tencent ocr config'
    )
    const row = rows.length ? rows[0] : null
    cfg = row && row.data && typeof row.data === 'object' ? row.data : null
  } catch (error) {
    logInternalError('tencent ocr config read', error)
  }
  const pick = function (keys, envKey) {
    if (cfg) {
      for (let i = 0; i < keys.length; i += 1) {
        const value = cfg[keys[i]]
        if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim()
      }
    }
    return String(process.env[envKey] || '').trim()
  }
  const secretId = pick(['secret_id', 'secretId'], 'TENCENT_OCR_SECRET_ID')
  const secretKey = pick(['secret_key', 'secretKey'], 'TENCENT_OCR_SECRET_KEY')
  const region = pick(['region'], 'TENCENT_OCR_REGION') || 'ap-guangzhou'
  const rawMode = pick(['mode'], 'TENCENT_OCR_MODE').toLowerCase()
  const mode = rawMode === 'shadow' || rawMode === 'commit' ? rawMode : 'off'
  const engine = pick(['engine'], 'TENCENT_OCR_ENGINE') === 'GeneralAccurateOCR' ? 'GeneralAccurateOCR' : 'GeneralHandwritingOCR'
  const rawSample = Number(pick(['sample_rate', 'sampleRate'], 'TENCENT_OCR_SAMPLE_RATE'))
  const sampleRate = Number.isFinite(rawSample) ? Math.min(1, Math.max(0, rawSample)) : 1
  const rawTimeout = Number(pick(['timeout_ms', 'timeoutMs'], 'TENCENT_OCR_TIMEOUT_MS'))
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 1000 ? Math.min(rawTimeout, 20000) : 12000
  const rawTol = Number(pick(['diff_tol_ratio', 'diffTolRatio'], 'TENCENT_OCR_DIFF_TOL'))
  const diffTolRatio = Number.isFinite(rawTol) && rawTol > 0 ? rawTol : 0.02
  if (mode === 'off' || !secretId || !secretKey) {
    return { mode: 'off', configured: Boolean(secretId && secretKey), engine: engine, sampleRate: 0, region: region, timeoutMs: timeoutMs }
  }
  return {
    mode: mode,
    configured: true,
    engine: engine,
    secretId: secretId,
    secretKey: secretKey,
    region: region,
    sampleRate: sampleRate,
    timeoutMs: timeoutMs,
    diffTolRatio: diffTolRatio,
    source: cfg && (cfg.secret_id || cfg.secretId) ? 'app_config' : 'env'
  }
}

/** 影子抽样：按 pageId 稳定哈希，同一页每次结论一致（便于复现与对账） */
function stableSample(id, rate) {
  const p = Number(rate)
  if (!Number.isFinite(p)) return true
  if (p >= 1) return true
  if (p <= 0) return false
  const text = String(id || '')
  let hash = 0
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 1000003
  return hash % 1000 < Math.round(p * 1000)
}

/**
 * 对已转正的最终页跑一次腾讯云 OCR 题号锚点探针（每页 1 次调用）。
 * 返回可直接落库的审计对象：verdict / anchors / cuts / gates / items / 与视觉 crop 的 diff。
 * 任何失败都只影响本条审计，不阻断视觉链路（由调用方 catch）。
 */
async function runTencentAnchorProbe(runtime, dataUrl, pageMeta, questions) {
  const startedAt = Date.now()
  const meta = pageMeta && typeof pageMeta === 'object' ? pageMeta : {}
  const base64 = tencentOcrLib.extractBase64(dataUrl)
  if (!base64) {
    return {
      mode: runtime.mode,
      algo_version: paperAnchorLib.ANCHOR_ALGO_VERSION,
      engine: runtime.engine,
      verdict: 'ERROR',
      error: 'OCR_TENCENT_NO_IMAGE',
      at: new Date().toISOString()
    }
  }
  const callOptions = {
    imageBase64: base64,
    secretId: runtime.secretId,
    secretKey: runtime.secretKey,
    region: runtime.region,
    timeoutMs: runtime.timeoutMs
  }
  const response = runtime.engine === 'GeneralAccurateOCR'
    ? await tencentOcrLib.recognizeAccurate(callOptions)
    : await tencentOcrLib.recognizeHandwriting(callOptions)
  const detections = Array.isArray(response.TextDetections) ? response.TextDetections : []
  const probe = paperAnchorLib.probePage({
    detections: detections,
    pageWidth: Number(meta.pageWidth) || 0,
    pageHeight: Number(meta.pageHeight) || 0,
    angle: response.Angle !== undefined ? response.Angle : response.Angel
  })
  // 题号文本 → question_id：复用视觉归属同一套匹配，保证锚点结果可直接进 planAutoAssignments
  const commitItems = []
  const unmatched = []
  probe.items.forEach(function (item) {
    const qid = paperAutoAssignLib.matchQuestionLabel(item.label, questions)
    if (qid) commitItems.push({ label: qid, crop: item.crop, question_no: item.label })
    else unmatched.push(item.label)
  })
  const visionItems = (Array.isArray(meta.visionItems) ? meta.visionItems : []).map(function (item) {
    const qid = paperAutoAssignLib.matchQuestionLabel(item && item.label, questions)
    return { label: qid || String((item && item.label) || ''), crop: item && item.crop ? item.crop : null }
  })
  const diff = paperAnchorLib.diffVsVision(commitItems, visionItems, { tolRatio: runtime.diffTolRatio })
  return {
    mode: runtime.mode,
    algo_version: probe.algo_version,
    engine: runtime.engine,
    verdict: probe.verdict,
    page_w: probe.page_w,
    page_h: probe.page_h,
    angle: probe.angle,
    line_count: probe.line_count,
    anchors: probe.anchors,
    dropped: probe.dropped.slice(0, 20),
    footer: probe.footer,
    head: probe.head,
    cuts: probe.cuts,
    gates: probe.gates,
    items: probe.items,
    commit_items: commitItems,
    unmatched_labels: unmatched,
    diff: diff,
    elapsed_ms: Date.now() - startedAt,
    at: new Date().toISOString()
  }
}

/** 思考开关参数复用共享视觉传输底座的规则（已知服务商才附带） */
function orientationThinkingPatch(runtime) {
  return sharedModelVision.buildThinkingDisabledPatch(runtime && runtime.endpoint, runtime && runtime.model)
}

/**
 * 让视觉模型只看文字朝向：返回 {rotate, confidence, reason}。
 * 传输/超时/错误归一化走共享底座 shared/backend/model/vision.js；
 * 本函数只负责领域提示词与结果解析；失败抛带 code 的错误，由上层明确报错并提示重新上传/配置模型。
 */
async function requestOrientationFromVision(runtime, dataUrl, timeoutMs) {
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
      timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : paperOrientationLib.ORIENTATION_VISION_TIMEOUT_MS,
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
    // 历史版本曾按尺寸兜底判定过的页：现在统一由视觉模型重新精确判定
    return page.orientation_source === 'dimension_heuristic'
  })
  if (!pending.length) {
    return { ok: true, pages: pages, splits: rawSplits, report: [], rotatedCount: 0 }
  }
  if (!runtime) {
    return {
      ok: false,
      code: 'AUTO_VISION_NOT_CONFIGURED',
      message: '尚未配置视觉模型（OCR 方案B），无法自动判断图片方向；请管理员在「应用设置」中绑定支持图片输入的视觉模型后重试'
    }
  }

  const visionResults = await mapWithConcurrency(pending, 3, async function (page) {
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
    const vision = visionInfo && visionInfo.vision
    const decision = paperOrientationLib.pickRotationDecision({ vision: vision })
    if (!decision) {
      return {
        ok: false,
        code: 'AUTO_ORIENTATION_UNKNOWN',
        message:
          '视觉模型未能确定该页作答图片的方向（' +
          ((visionInfo && visionInfo.error) || (vision && vision.confidence < 0.55 ? '置信度不足' : '返回结果不可用')) +
          '），请重新拍摄/上传更清晰的照片后重试',
        detail: { page_id: page.id || page.page_id, page_no: Number(base.page_no) || 0 }
      }
    }
    let processed = null
    try {
      processed = paperOrientationLib.rotateAndTrimJpegDataUrl(base.image_data, decision.rotate, {})
    } catch (error) {
      return {
        ok: false,
        code: (error && error.code) || 'AUTO_ROTATE_FAILED',
        message: (error && error.message) || '自动转正/去边作答图片失败，请重新上传该页',
        detail: { page_id: page.id || page.page_id, rotate: decision.rotate }
      }
    }
    const trimmed = Boolean(processed && processed.trimmed)
    const rotatedWidth = processed ? Number(processed.rotatedWidth) || processed.width : width
    const rotatedHeight = processed ? Number(processed.rotatedHeight) || processed.height : height
    const trimPx = processed && processed.trim ? processed.trim : { left: 0, top: 0, right: 0, bottom: 0 }
    const nextWidth = processed ? processed.width : width
    const nextHeight = processed ? processed.height : height
    const noteParts = []
    if (decision.reason) noteParts.push(decision.reason)
    if (trimmed) noteParts.push('已自动去除边缘留白')
    const trimNormalized = trimmed
      ? {
          x: Math.round((trimPx.left / Math.max(1, rotatedWidth)) * 100000) / 100000,
          y: Math.round((trimPx.top / Math.max(1, rotatedHeight)) * 100000) / 100000,
          width: Math.round((nextWidth / Math.max(1, rotatedWidth)) * 100000) / 100000,
          height: Math.round((nextHeight / Math.max(1, rotatedHeight)) * 100000) / 100000
        }
      : null
    const nextData = Object.assign({}, base, {
      image_data: processed ? processed.dataUrl : base.image_data,
      mime: processed ? processed.mime : (base.mime || 'image/jpeg'),
      width: nextWidth || width || 0,
      height: nextHeight || height || 0,
      size: processed ? processed.bytes : base.size,
      original_width: base.original_width !== undefined ? base.original_width : (width || null),
      original_height: base.original_height !== undefined ? base.original_height : (height || null),
      auto_rotate: decision.rotate,
      auto_trim: trimNormalized,
      orientation_checked: true,
      orientation_source: decision.source,
      orientation_confidence: decision.confidence,
      orientation_uncertain: false,
      orientation_note: noteParts.join('；'),
      orientation_checked_at: at,
      auto_rotate_at: decision.rotate !== 0 ? at : (base.auto_rotate_at || null)
    })
    prepared.push({
      page: page,
      data: nextData,
      decision: decision,
      error: '',
      transformed: Boolean(processed && (processed.rotated || trimmed)),
      rotate: decision.rotate,
      rotatedWidth: rotatedWidth,
      rotatedHeight: rotatedHeight,
      trimPx: trimPx
    })
  }

  const transformByPage = {}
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
    if (item.transformed) {
      transformByPage[pageId] = {
        rotate: item.rotate,
        rotatedWidth: item.rotatedWidth,
        rotatedHeight: item.rotatedHeight,
        trim: item.trimPx
      }
    }
    report.push({
      page_id: pageId,
      page_no: Number(item.data.page_no) || 0,
      rotate: item.rotate,
      source: item.decision.source,
      confidence: item.decision.confidence,
      uncertain: false,
      note: String(item.data.orientation_note || '')
    })
    if (item.rotate !== 0 || item.transformed) {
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
          reason: '切分前由视觉模型判断方向并自动处理：旋转 ' + item.rotate + '°、去除边缘留白',
          rotation: item.rotate,
          created_at: at
        },
        created_at: at,
        updated_at: at
      })
    }
  }

  // 裁切区域随图片旋转与自动去边同步换算（仅换算被本次处理过的页，且只改提交里的 crop）
  const splits = (Array.isArray(rawSplits) ? rawSplits : []).map(function (item) {
    const safeItem = item && typeof item === 'object' ? item : {}
    const pid = String(safeItem.page_id || safeItem.pageId || '').trim()
    const change = transformByPage[pid]
    if (!change || safeItem.crop === undefined || safeItem.crop === null) return item
    const transformed = paperOrientationLib.rebaseCropAfterTrimAndRotation(
      safeItem.crop,
      change.rotate,
      change.rotatedWidth,
      change.rotatedHeight,
      change.trim
    )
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
 * 切分结果二次校对（输出前校验层）：把初版 crop 与题目清单发给视觉模型核对修正，
 * 专门修复切多（包含上一题/下一题标题栏或作答区）、切少（漏题、两题并成一题）与边界错位。
 * 失败/超时返回 null（不阻断主流程，沿用初版 crop）。
 */
async function requestAutoAssignVerifyFromVision(runtime, dataUrl, questions, proposedItems) {
  const proposed = Array.isArray(proposedItems) ? proposedItems : []
  if (!runtime || !dataUrl || !proposed.length) return null
  const promptText = paperAutoAssignLib.buildAutoAssignVerifyPrompt(questions, proposed)
  let result
  try {
    result = await sharedModelVision.callVisionJson({
      endpoint: runtime.endpoint,
      apiKey: runtime.apiKey,
      model: runtime.model,
      promptText: promptText,
      dataUrl: dataUrl,
      maxTokens: 800,
      timeoutMs: paperAutoAssignLib.AUTO_ASSIGN_VERIFY_TIMEOUT_MS,
      codes: {
        timeout: 'AUTO_VERIFY_TIMEOUT',
        requestFailed: 'AUTO_VERIFY_REQUEST_FAILED',
        httpError: 'AUTO_VERIFY_HTTP_ERROR',
        badResponse: 'AUTO_VERIFY_BAD_RESPONSE'
      }
    })
  } catch (error) {
    return null
  }
  const decision = paperAutoAssignLib.parseAutoAssignModelText(result.content)
  if (!decision || !Array.isArray(decision.items) || !decision.items.length) return null
  return decision
}

/**
 * 整卷提交自动处理（切分前）：逐页判断方向并转正 + 识别每页包含哪些题目及按题裁切区域。
 * - 统一由视觉模型处理（一次调用同时取方向与题目归属；crop 以输入原图为坐标，服务端换算到旋转/去边后的新图）；
 * - 未配置视觉模型 / 模型失败 / 置信度不足 / 识别不出题目：明确报错，不做尺寸猜测或页序兜底；
 * - 结果写回 submission_pages（旋转去边后的图片、方向检测字段、auto_question_map / auto_assign_source / auto_assign_checked）。
 */
function publishedQuestionsOf(info) {
  return paperProjection.publishedQuestionsOf(info)
}

/**
 * 自动判断方向/转正 + 识别每页题目归属（统一由视觉模型完成，不做尺寸猜测/页序兜底）。
 * - 逐页预处理接口（paper.submission.autoPage）每页单独调用一次（allowVision=true），单次只调一次视觉模型；
 * - 提交接口传 allowVision=false：不再发起模型请求，但要求全部页已完成模型识别，否则明确报错让前端重试；
 * - 未配置视觉模型、模型失败/置信度不足、识别不出所属题目：一律返回明确错误，不猜测方向、不按页序乱分。
 */
/** 模型给出的 crop 向四周微扩 1.5%（不越界），避免把笔迹边缘/半个字切掉 */
function padVisionCrop(crop, ratio) {
  if (!crop || typeof crop !== 'object') return null
  const pad = Number(ratio) > 0 ? Number(ratio) : 0.015
  const x0 = Number(crop.x)
  const y0 = Number(crop.y)
  const w0 = Number(crop.width)
  const h0 = Number(crop.height)
  if (![x0, y0, w0, h0].every(function (v) { return Number.isFinite(v) })) return null
  const round6 = function (v) { return Math.round(v * 1000000) / 1000000 }
  const left = Math.max(0, x0 - pad)
  const top = Math.max(0, y0 - pad)
  const right = Math.min(1, x0 + w0 + pad)
  const bottom = Math.min(1, y0 + h0 + pad)
  const width = round6(right - left)
  const height = round6(bottom - top)
  if (width < 0.02 || height < 0.02) return null
  return { x: round6(left), y: round6(top), width: width, height: height }
}

async function autoAnalyzePaperPages(db, pagesTable, events, ctx, info, pages, options) {
  const at = new Date().toISOString()
  const allowVision = !options || options.allowVision !== false
  const pending = pages.filter(function (page) {
    if (!page) return false
    if (page.auto_assign_checked !== true || page.orientation_checked !== true) return true
    // 历史版本按尺寸兜底判定过的页：现统一由视觉模型重新判定
    if (page.orientation_source === 'dimension_heuristic') return true
    // 历史版本识别失败的页：允许重试一次
    return page.auto_assign_source === 'missing'
  })

  const publishedQuestions = publishedQuestionsOf(info)
  if (!publishedQuestions.length) {
    return {
      ok: false,
      code: 'NO_PUBLISHED_QUESTIONS',
      message: '本卷尚未发布题目给班级，无法自动识别归属'
    }
  }

  if (pending.length && !allowVision) {
    return {
      ok: false,
      code: 'AUTO_ANALYZE_NOT_READY',
      message: '还有 ' + pending.length + ' 页作答图片未完成视觉模型识别，请稍后重试',
      detail: {
        pending_pages: pending.map(function (page) {
          return String(page.id || page.page_id || '')
        })
      }
    }
  }

  const runtime = pending.length ? await readOrientationVisionRuntime() : null
  if (pending.length && !runtime) {
    return {
      ok: false,
      code: 'AUTO_VISION_NOT_CONFIGURED',
      message: '尚未配置视觉模型（OCR 方案B），无法自动识别图片方向与所属题目；请管理员在「应用设置」中绑定支持图片输入的视觉模型后重试'
    }
  }

  const tencentAnchor = pending.length ? await readTencentAnchorRuntime() : null

  const visionResults = {}
  if (pending.length && runtime) {
    await mapWithConcurrency(pending, 2, async function (page) {
      const pageId = String(page.id || page.page_id || '')
      if (!pageId) return
      try {
        const base = paperPageDataOf(page)
        // 可重新派生的原图：新版页面上传时保存了 original_image_data；历史页面回退当前 image_data
        const pristineImage = String(base.original_image_data || base.image_data || '')
        if (!String(pristineImage || '').trim()) {
          throw Object.assign(new Error('该页作答图片内容为空'), { code: 'PAGE_IMAGE_EMPTY' })
        }
        // 第一步：只用「方向判定」专用提示词判断文字朝向（单任务，避免与题目归属混在一次调用里被忽略）
        const orientationDone = base.orientation_checked === true && base.orientation_source === 'vision'
        let rotate = 0
        let orientationReason = String(base.orientation_note || '')
        let orientationConfidence = Number(base.orientation_confidence) || 0
        if (!orientationDone) {
          const orientation = await requestOrientationFromVision(runtime, pristineImage)
          const decided = paperOrientationLib.pickRotationDecision({ vision: orientation })
          if (!decided) {
            throw Object.assign(new Error('模型无法确定图片方向（置信度不足）'), { code: 'AUTO_ANALYZE_FAILED' })
          }
          rotate = decided.rotate
          orientationReason = String(decided.reason || '')
          orientationConfidence = decided.confidence
        }
        // 第二步：服务端按判定角度转正（默认不裁页面边缘，避免切掉正文/作答框边框）。
        // 有原图时每次都从原图重新派生（重新切分/重试不会在上一次结果上反复旋转或裁边导致累积损坏）；
        // 历史记录已无原图时，若此前处理过则只旋转、不再裁边。
        let processed = null
        if (!orientationDone) {
          const hasPristine = Boolean(String(base.original_image_data || '').trim())
          const legacyProcessed = !hasPristine && (
            Object.prototype.hasOwnProperty.call(base, 'auto_trim') ||
            (base.original_width !== undefined && base.original_width !== null)
          )
          const trimOptions = legacyProcessed
            ? { trim: { maxTrimRatio: 0, minContentRatio: 1 } }
            : {}
          processed = paperOrientationLib.rotateAndTrimJpegDataUrl(pristineImage, rotate, trimOptions)
          // 方向复核：在转正后的图上再判一次方向；模型仍认为明显偏转（置信度>=0.75）时追加旋转纠正。
          // 复试只旋转、不裁边，不改写已确定的 trim 结果。
          try {
            // 复核只再判一次方向（超时更短，复核失败不影响主流程）；仅在改写方向时避免与首次判定同样长等待
            const recheck = await requestOrientationFromVision(runtime, processed.dataUrl, 5000)
            const recheckDecision = paperOrientationLib.pickRotationDecision({ vision: recheck })
            if (recheckDecision && recheckDecision.rotate !== 0 && recheckDecision.confidence >= 0.75) {
              const fixed = paperOrientationLib.rotateAndTrimJpegDataUrl(processed.dataUrl, recheckDecision.rotate, {
                trim: { maxTrimRatio: 0, minContentRatio: 1 }
              })
              processed = fixed
              rotate = (rotate + recheckDecision.rotate) % 360
              orientationReason = (orientationReason ? orientationReason + '；' : '') + '方向复核追加旋转 ' + recheckDecision.rotate + '°'
              orientationConfidence = Math.max(orientationConfidence, recheckDecision.confidence)
            }
          } catch (verifyError) {
            // 复核失败不影响主流程（按首次判定结果继续）
          }
        }
        const assignImage = processed ? processed.dataUrl : String(base.image_data || '')
        // 第三步：在已正立的图上识别每页题目归属与裁切区域（crop 直接以该最终图为坐标，无需再做换算）
        let assign = await requestAutoAnalyzeFromVision(runtime, assignImage, publishedQuestions)
        // 第四步（输出前校验）：一页多题、或单块区域过大（疑似把多道题框在一起/切多切少）时，
        // 把初版 crop 交视觉模型二次核对并修正；失败/超时沿用初版，不阻断后台处理。
        let verifyApplied = false
        const proposedItems = Array.isArray(assign && assign.items) ? assign.items : []
        const multiQuestionPage = proposedItems.length > 1
        const oversizedCrop = proposedItems.some(function (item) {
          const c = item && item.crop && typeof item.crop === 'object' ? item.crop : null
          if (!c) return false
          const h = Number(c.height) || 0
          const w = Number(c.width) || 0
          const area = h * w
          return h >= 0.5 || area >= 0.5 || (w >= 0.9 && h >= 0.35)
        })
        if (proposedItems.length && (multiQuestionPage || oversizedCrop)) {
          const verified = await requestAutoAssignVerifyFromVision(runtime, assignImage, publishedQuestions, proposedItems)
          if (verified && Array.isArray(verified.items) && verified.items.length) {
            const mergedItems = paperAutoAssignLib.mergeVerifiedAssignItems(proposedItems, verified.items, publishedQuestions)
            if (Array.isArray(mergedItems) && mergedItems.length) {
              assign = Object.assign({}, assign, { items: mergedItems })
              verifyApplied = true
            }
          }
        }
        // 第五步（可选，默认关闭）：腾讯云 OCR 题号锚点探针。
        // shadow：只写审计（ocr_anchor）与偏差，不改切分；commit：PASS 时由锚点切分替换视觉 crop。
        let anchorAudit = null
        if (tencentAnchor && tencentAnchor.mode !== 'off' && stableSample(pageId, tencentAnchor.sampleRate)) {
          try {
            anchorAudit = await runTencentAnchorProbe(
              tencentAnchor,
              assignImage,
              {
                pageId: pageId,
                pageWidth: processed ? Number(processed.width) || 0 : Number(base.width) || 0,
                pageHeight: processed ? Number(processed.height) || 0 : Number(base.height) || 0,
                visionItems: assign && Array.isArray(assign.items) ? assign.items : []
              },
              publishedQuestions
            )
          } catch (error) {
            anchorAudit = {
              mode: tencentAnchor.mode,
              algo_version: paperAnchorLib.ANCHOR_ALGO_VERSION,
              engine: tencentAnchor.engine,
              verdict: 'ERROR',
              error: (error && error.code) || 'OCR_TENCENT_FAILED',
              error_message: (error && error.message) || '',
              elapsed_ms: 0,
              at: new Date().toISOString()
            }
          }
        }
        visionResults[pageId] = {
          result: {
            rotate: rotate,
            orientationReason: orientationReason,
            orientationConfidence: orientationConfidence,
            processed: processed,
            assign: assign,
            verifyApplied: verifyApplied,
            anchor: anchorAudit
          },
          error: ''
        }
      } catch (error) {
        visionResults[pageId] = {
          result: null,
          error: (error && error.message) || (error && error.code) || 'AUTO_ANALYZE_FAILED'
        }
      }
    })
  }

  // 1) 先在内存完成逐页旋转、去边与模型结果整理（任何一页失败都不产生半写状态）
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
      // 已完成模型识别的页：沿用当前已转正图片与已识别归属
      const stored = Array.isArray(base.auto_question_map) ? base.auto_question_map : []
      if (!stored.length || base.auto_assign_source !== 'vision') {
        return {
          ok: false,
          code: 'AUTO_ANALYZE_NOT_READY',
          message: '作答图片尚未完成视觉模型识别，请稍后重试',
          detail: { page_id: pageId }
        }
      }
      modelResults[pageId] = {
        rotate: 0,
        confidence: 1,
        items: stored.map(function (item) {
          return { label: String(item.question_id || ''), crop: item.crop || null }
        })
      }
      preparedById[pageId] = { page: page, data: base, changed: false, rotate: 0, source: 'vision', transformed: false }
      continue
    }

    const outcome = visionResults[pageId] || { result: null, error: 'AUTO_ANALYZE_FAILED' }
    if (!outcome.result) {
      return {
        ok: false,
        code: 'AUTO_ANALYZE_FAILED',
        message:
          '第 ' + (Number(base.page_no) || i + 1) + ' 页作答图片后台识别失败（' + outcome.error + '），请稍后重试',
        detail: { page_id: pageId, page_no: Number(base.page_no) || i + 1, error: outcome.error }
      }
    }
    const result = outcome.result
    const assign = result.assign && typeof result.assign === 'object' ? result.assign : {}
    const rawItems = Array.isArray(assign.items) ? assign.items : []
    const transformedItems = []
    for (let itemIndex = 0; itemIndex < rawItems.length; itemIndex += 1) {
      const rawItem = rawItems[itemIndex] && typeof rawItems[itemIndex] === 'object' ? rawItems[itemIndex] : {}
      const label = String(rawItem.label || '').trim()
      if (!label) continue
      // 识别基于「已转正并去边的最终图」，crop 直接就是最终图坐标；
      // 这里保留原始 crop 供相邻块合并，外扩留边在落库切片时统一做（applyPaperSplit），避免先扩边导致相邻块误合并
      transformedItems.push({ label: label, crop: rawItem.crop || null })
    }
    // 锚点审计（影子/提交共用）：commit 且 PASS 时用锚点切分替换视觉 crop；否则只记录不改切分
    const anchorAudit = result.anchor && typeof result.anchor === 'object' ? result.anchor : null
    if (
      anchorAudit &&
      anchorAudit.mode === 'commit' &&
      anchorAudit.verdict === 'PASS' &&
      Array.isArray(anchorAudit.commit_items) &&
      anchorAudit.commit_items.length
    ) {
      transformedItems.length = 0
      anchorAudit.commit_items.forEach(function (item) {
        transformedItems.push({ label: item.label, crop: item.crop })
      })
      anchorAudit.commit_applied = true
    }
    if (!transformedItems.length) {
      return {
        ok: false,
        code: 'AUTO_ASSIGN_UNMATCHED',
        message:
          '第 ' + (Number(base.page_no) || i + 1) + ' 页图片中未识别出本卷任何题目的作答区域，请重新上传该页或联系老师核对题目清单',
        detail: { page_id: pageId, page_no: Number(base.page_no) || i + 1 }
      }
    }
    modelResults[pageId] = {
      rotate: 0,
      confidence: Number(assign.confidence) || 0.8,
      items: transformedItems
    }

    const processed = result.processed
    const trimmed = Boolean(processed && processed.trimmed)
    const trimPx = processed && processed.trim ? processed.trim : { left: 0, top: 0, right: 0, bottom: 0 }
    const rotatedWidth = processed ? Number(processed.rotatedWidth) || processed.width : prevWidth
    const rotatedHeight = processed ? Number(processed.rotatedHeight) || processed.height : prevHeight
    const nextWidth = processed ? processed.width : prevWidth
    const nextHeight = processed ? processed.height : prevHeight
    const rotate = Number(result.rotate) || 0
    const trimNormalized = trimmed
      ? {
          x: Math.round((trimPx.left / Math.max(1, rotatedWidth)) * 100000) / 100000,
          y: Math.round((trimPx.top / Math.max(1, rotatedHeight)) * 100000) / 100000,
          width: Math.round((nextWidth / Math.max(1, rotatedWidth)) * 100000) / 100000,
          height: Math.round((nextHeight / Math.max(1, rotatedHeight)) * 100000) / 100000
        }
      : null
    const baseNote = String(result.orientationReason || base.orientation_note || '')
    const nextData = Object.assign({}, base, {
      image_data: processed ? processed.dataUrl : base.image_data,
      mime: processed ? processed.mime : (base.mime || 'image/jpeg'),
      width: nextWidth || prevWidth || 0,
      height: nextHeight || prevHeight || 0,
      size: processed ? processed.bytes : base.size,
      original_width: base.original_width !== undefined ? base.original_width : (prevWidth || null),
      original_height: base.original_height !== undefined ? base.original_height : (prevHeight || null),
      auto_rotate: rotate,
      auto_trim: trimNormalized || base.auto_trim || null,
      orientation_checked: true,
      orientation_source: 'vision',
      orientation_confidence: Number(result.orientationConfidence) || Number(base.orientation_confidence) || 0,
      orientation_uncertain: false,
      orientation_note: baseNote + (trimmed ? '；已自动去除边缘留白' : ''),
      orientation_checked_at: at,
      auto_rotate_at: rotate !== 0 ? at : (base.auto_rotate_at || null),
      ocr_anchor: anchorAudit || base.ocr_anchor || null,
      ocr_anchor_at: anchorAudit ? at : (base.ocr_anchor_at || null)
    })
    preparedById[pageId] = {
      page: page,
      data: nextData,
      transformed: Boolean(processed && (processed.rotated || trimmed)),
      rotate: rotate,
      source: 'vision',
      changed: true
    }
  }

  // 2) 规划页面 → 题目归属（只采用视觉模型结果，没有模型结果的页不会乱分）
  const plan = paperAutoAssignLib.planAutoAssignments({
    pages: pages.map(function (page) { return { id: page.id || page.page_id || '' } }),
    questions: publishedQuestions,
    modelResults: modelResults
  })
  if (plan.missingPages > 0) {
    const missing = plan.pageReports
      .filter(function (item) { return item.source !== 'vision' })
      .map(function (item) { return item.page_id })
    return {
      ok: false,
      code: 'AUTO_ASSIGN_UNMATCHED',
      message: '视觉模型未能识别部分页面的题目归属，请重新上传或重试',
      detail: { page_ids: missing }
    }
  }
  const reportByPage = {}
  plan.pageReports.forEach(function (item) {
    reportByPage[item.page_id] = item
  })

  // 3) 写回页面：转正/去边后的原图 + 模型归属结果 + 检测标记
  const report = []
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]
    const pageId = String(page.id || page.page_id || '')
    const prep = preparedById[pageId]
    if (!prep) continue
    const pageReport = reportByPage[pageId] || { source: 'missing', uncertain: true, rotate: 0, question_ids: [] }
    const pageAssignments = plan.assignments.filter(function (a) {
      return a.page_id === pageId
    })
    const questionIds = []
    pageAssignments.forEach(function (a) {
      if (questionIds.indexOf(a.question_id) === -1) questionIds.push(a.question_id)
    })
    // 同一页同一题可有多块作答：auto_question_map 每项对应一个切片 crop（按出现顺序）
    const questionMap = pageAssignments.map(function (a) {
      return { question_id: a.question_id, crop: a.crop || null }
    })
    const nextData = Object.assign({}, prep.data, {
      auto_question_map: questionMap,
      auto_assign_source: pageReport.source,
      auto_assign_uncertain: false,
      auto_assign_checked: true,
      auto_assign_checked_at: at,
      auto_assign_verified: Boolean(result && result.verifyApplied),
      auto_assign_verified_at: result && result.verifyApplied ? at : null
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
      source: 'vision',
      confidence: Number(nextData.orientation_confidence) || 0,
      uncertain: false,
      question_ids: questionIds,
      note: String(nextData.orientation_note || '')
    })
    if (prep.rotate !== 0 || prep.transformed) {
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
          reason: '提交后由视觉模型判断方向并自动处理：旋转 ' + prep.rotate + '°、去除边缘留白',
          rotation: prep.rotate,
          created_at: at
        },
        created_at: at,
        updated_at: at
      })
    }
  }

  return {
    ok: true,
    pages: pages,
    assignments: plan.assignments,
    report: report,
    rotatedCount: report.filter(function (item) { return item.rotate !== 0 }).length,
    uncertainCount: 0,
    fallbackPages: 0,
    uncoveredQuestionIds: plan.uncoveredQuestionIds,
    visionUsed: true
  }
}

/**
 * 把切分归属落库：按题目创建逐题切分子提交 + 派生页（保留整卷原件）、父提交记切分结果。
 * 供自动提交（无需学员手动切分）和兼容的手动切分端点共用。
 */
async function applyPaperSplit(db, submissions, pagesTable, events, ctx, parentRow, parentData, info, plan, orientationReport, options) {
  const parentId = parentRow.id
  // 切片落库前向四周外扩 3.5%，右/下再多留 3%（贴近照片边缘的右侧/底部最易显示不全）：
  // 把作答框的印刷边框和边缘笔迹完整包含进来；同一题相邻/重叠的原始 crop 已在 planAutoAssignments 阶段合并，不会因扩边被并成一块。
  const splitCropOf = function (crop) {
    if (!crop || typeof crop !== 'object') return null
    // 切片外扩：常规向四周扩 3.5%，右/下再多留一点余量（照片右侧/底部最常贴近作答框与照片边缘），
    // 同时保留左/上 3.5%，避免再出现「右侧显示不全/边框被切掉」。
    const base = padVisionCrop(crop, 0.035) || crop
    const x0 = Number(crop.x)
    const y0 = Number(crop.y)
    const w0 = Number(crop.width)
    const h0 = Number(crop.height)
    if (![x0, y0, w0, h0].every(function (v) { return Number.isFinite(v) })) return base
    const extra = 0.03
    const left = Math.max(0, Number(base.x) || 0)
    const top = Math.max(0, Number(base.y) || 0)
    const right = Math.min(1, x0 + w0 + 0.035 + extra)
    const bottom = Math.min(1, y0 + h0 + 0.035 + extra)
    const round6 = function (v) { return Math.round(v * 1000000) / 1000000 }
    const width = round6(Math.max(0.02, right - left))
    const height = round6(Math.max(0.02, bottom - top))
    return { x: round6(left), y: round6(top), width: round6(Math.min(width, 1 - left)), height: round6(Math.min(height, 1 - top)) }
  }
  const paperId = info.paperId
  const splitOpts = options && typeof options === 'object' ? options : {}
  // 后台处理路径：子提交创建时即进入待初批（queued_initial）；旧的手动切分路径保持 draft
  const readyState = splitOpts.childState === 'queued_initial' ? 'queued_initial' : 'draft'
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
      state: readyState,
      final_score: null,
      answer_text: '',
      answer_length: 0,
      answer_source: 'paper_split',
      page_count: group.pages.length,
      page_ids: derivedPageIds,
      revision: 1,
      created_at: at
    }
    if (readyState === 'queued_initial') {
      childData.submitted_at = at
      childData.queued_initial_at = at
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
      state: readyState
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
        slice_order: i + 1,
        upload_seq: entry.seq,
        upload_id: 'pd_' + derivedId.replace(/^sp_/, ''),
        source_upload_id: String(sourceData.upload_id || ''),
        source_page_id: entry.page_id,
        source_page_no: Number(sourceData.page_no) || Number(sourceData.upload_seq) || entry.seq,
        page_role: paperSubmissionLib.PAPER_PAGE_ROLE_DERIVED,
        crop: splitCropOf(entry.crop),
        // 来源页是否保存了原始上传图（v0.1.200 之前上传的旧记录没有原图，之前被裁掉的边缘无法恢复）
        source_has_original_image: Boolean(String(sourceData.original_image_data || '').trim()),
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
    queue_active: false,
    question_splits: splitMeta,
    page_assignments: plan.assignments.map(function (item) {
      return Object.assign({}, item, { crop: splitCropOf(item.crop) })
    }),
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

  const parentAll = await queryAllRows(db, submissions, function (q) {
    return q
      .eq('data->>student_uid', ctx.uid)
      .eq('data->>paper_id', info.paperId)
      .eq('data->>submission_mode', paperSubmissionLib.PAPER_SUBMISSION_MODE)
  })
  const parentRows = parentAll
    .filter(function (row) {
      const d = row && row.data && typeof row.data === 'object' ? row.data : {}
      return d.is_deleted !== true
    })
    .sort(function (a, b) {
      const ta = String(a.updated_at || '')
      const tb = String(b.updated_at || '')
      if (ta !== tb) return ta < tb ? 1 : -1
      return String(a.id || '').localeCompare(String(b.id || ''))
    })
    .slice(0, 10)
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

    const childAll = await queryAllRows(db, submissions, function (q) {
      return q.eq('data->>paper_submission_id', parentRow.id)
    })
    const childRows = childAll.filter(function (row) {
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

  // 学员端提交记录：该试卷全部未删除的整卷提交（含历史已提交/已终审记录），供「提交记录」列表展示与删除
  const records = parentRows.map(function (row) {
    const d = row && row.data && typeof row.data === 'object' ? row.data : {}
    const recordState = String(d.state || 'draft')
    return {
      submission_id: row.id,
      state: recordState,
      created_at: row.created_at || d.created_at || '',
      submitted_at: String(d.submitted_at || ''),
      updated_at: row.updated_at || '',
      page_count: Number(d.page_count) || 0,
      question_count: Array.isArray(d.child_submission_ids) ? d.child_submission_ids.length : 0,
      final_score: d.final_score !== undefined && d.final_score !== null ? d.final_score : null,
      final_max_score: d.final_max_score !== undefined && d.final_max_score !== null ? d.final_max_score : null,
      has_auto_processing: Boolean(d.auto_processing && typeof d.auto_processing === 'object'),
      // 学员端不展示后台处理状态/失败原因（后台失败只通知管理员与老师）
      can_delete: STUDENT_REMOVABLE_STATES.indexOf(recordState) !== -1
    }
  })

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
    records: records,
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

/** 学员可删除的整卷提交状态：尚未进入终审/报告阶段前可自行删除（软删除，保留审计事件） */
const STUDENT_REMOVABLE_STATES = Object.freeze([
  'draft',
  'queued_initial',
  'initial_done',
  'manual_pending',
  'pending_review'
])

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

/* ------------------------------------------------------------------ */
/* 整卷后台处理队列：与学员端完全解耦，提交成功即入队，服务端按队列处理    */
/* ------------------------------------------------------------------ */

/** 单页识别并发（同一份整卷内最多同时处理 2 页，每页 1 次方向 + 1 次归属视觉调用） */
const PAPER_BG_PAGE_CONCURRENCY = 2
/** 队列任务并发（后台队列同时最多处理 2 份整卷提交） */
const PAPER_QUEUE_JOB_CONCURRENCY = 2
/** 单次队列处理预算：到点停止并让出，等下一次触发续跑（HTTP 函数超时 60s，留足余量） */
const PAPER_QUEUE_BUDGET_MS = 25000
const PAPER_LEASE_TTL_MS = 45000
const PAPER_MAX_ATTEMPTS = 3
const PAPER_FAILED_RETRY_GAP_MS = 15000
const PAPER_TRIGGER_THROTTLE_MS = 1200

const paperBgState = {
  inFlight: new Set(),
  workerRunning: false,
  lastTriggerAt: 0,
  continueTimer: null
}

function paperBgCtxFromParent(parentData) {
  const d = parentData && typeof parentData === 'object' ? parentData : {}
  return {
    uid: String(d.student_uid || ''),
    name: String(d.student_name || ''),
    studentNo: String(d.student_no || ''),
    classId: String(d.class_id || '')
  }
}

async function paperBgReadParent(db, submissions, parentId) {
  const res = await db.from(submissions).select('*').eq('id', parentId).limit(1)
  const rows = Array.isArray(res.data) ? res.data : []
  if (!rows.length) return null
  const row = rows[0]
  return { row: row, data: row.data && typeof row.data === 'object' ? row.data : {} }
}

function paperBgPagePending(page) {
  const pd = paperPageDataOf(page)
  return !(
    pd.orientation_checked === true &&
    pd.auto_assign_checked === true &&
    pd.auto_assign_source === 'vision' &&
    Array.isArray(pd.auto_question_map) &&
    pd.auto_question_map.length > 0
  )
}

/**
 * 重置「题目归属」识别结果（保留已转正/去边的图片与方向记录），
 * 让下一次后台处理会重新调用视觉模型识别题目与裁切块。
 * 用于：老师/管理员手动重试失败记录；以及「有题目未被识别覆盖」失败后再次尝试。
 */
async function paperBgResetAssignments(db, pagesTable, pages, options) {
  const at = new Date().toISOString()
  const opts = options && typeof options === 'object' ? options : {}
  const resetOrientation = opts.resetOrientation === true
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]
    const pageId = String((page && (page.id || page.page_id)) || '')
    if (!pageId) continue
    const pd = paperPageDataOf(page)
    const hasWork =
      pd.orientation_checked === true ||
      pd.auto_assign_checked === true ||
      (Array.isArray(pd.auto_question_map) && pd.auto_question_map.length > 0)
    if (!hasWork) continue
    const nextFields = {
      auto_assign_checked: false,
      auto_assign_checked_at: null,
      auto_assign_source: '',
      auto_assign_uncertain: false,
      auto_assign_verified: false,
      auto_assign_verified_at: null,
      auto_question_map: []
    }
    // 手动重试允许重新判断方向（旧版可能把倒置图片误判成 0 或已转错）；
    // 图片本身保留（已是上一次处理后的图），重新判方向时只旋转不再裁边，避免越裁越狠。
    if (resetOrientation) {
      nextFields.orientation_checked = false
      nextFields.orientation_source = ''
      nextFields.orientation_confidence = 0
      nextFields.orientation_uncertain = false
      nextFields.orientation_checked_at = null
      nextFields.auto_rotate = 0
      nextFields.orientation_note = ''
    }
    const nextData = Object.assign({}, pd, nextFields)
    try {
      await db.from(pagesTable).update({ data: nextData, updated_at: at }).eq('id', pageId)
    } catch (error) {
      logInternalError('paper background reset page assignments', error)
    }
  }
}

/**
 * 未覆盖题目的补救识别：只把尚未被任何页覆盖的题目交给视觉模型，在每页上重新找这些题的作答块，
 * 把新找到的切片合并回页面 auto_question_map（仅新增，不删除已识别块）。
 * 用于模型第一轮遗漏部分题目时的自动补救，避免整卷直接失败。
 */
/**
 * 未覆盖题目的补救：用「完整题目清单」重新识别（不再只给缺失题目——只给缺失题会让模型倾向在每页都回答它，
 * 导致同一题被分配到所有页、切片暴增）。候选必须与已有题目区域不大量重叠，且非作文类题目只能落到一个来源页。
 */
async function paperBgSupplementUncovered(db, pagesTable, info, pages, uncoveredIds, runtime) {
  const allPublished = publishedQuestionsOf(info)
  const missingIds = {}
  ;(Array.isArray(uncoveredIds) ? uncoveredIds : []).forEach(function (qid) {
    missingIds[String(qid)] = true
  })
  const missing = allPublished.filter(function (q) {
    return missingIds[String(q.question_id || '')]
  })
  if (!runtime || !missing.length) return { added: 0 }
  const at = new Date().toISOString()
  const cropKey = function (crop) {
    return crop && typeof crop === 'object' ? [crop.x, crop.y, crop.width, crop.height].join(',') : 'full'
  }
  const isEssayLike = function (q) {
    const text = String((q && q.title) || '') + ' ' + String((q && q.question_no) || '')
    return /作文|写作|论述|文章/.test(text)
  }
  const overlapRatio = function (a, b) {
    if (!a || !b) return 0
    const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
    const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
    const minArea = Math.max(1e-9, Math.min(a.width * a.height, b.width * b.height))
    return (ix * iy) / minArea
  }
  // 第一轮补救：每页都发「完整题目清单」，只收集缺失题目的候选（附模型置信度与页面顺序）
  const candidates = {}
  const pageList = Array.isArray(pages) ? pages : []
  for (let pi = 0; pi < pageList.length; pi += 1) {
    const page = pageList[pi]
    const pageId = String((page && (page.id || page.page_id)) || '')
    const pd = paperPageDataOf(page)
    const dataUrl = String(pd.image_data || '')
    if (!pageId || !dataUrl) continue
    let assign = null
    try {
      assign = await requestAutoAnalyzeFromVision(runtime, dataUrl, allPublished)
    } catch (error) {
      continue
    }
    const existing = Array.isArray(pd.auto_question_map) ? pd.auto_question_map : []
    const rawItems = Array.isArray(assign.items) ? assign.items : []
    const grouped = {}
    for (let i = 0; i < rawItems.length; i += 1) {
      const raw = rawItems[i] && typeof rawItems[i] === 'object' ? rawItems[i] : {}
      const qid = paperAutoAssignLib.matchQuestionLabel(String(raw.label || '').trim(), allPublished)
      if (!qid || !missingIds[qid]) continue
      // 与已识别为其它题目的区域大量重叠（>=50%）→ 可疑，丢弃
      const clash = existing.some(function (item) {
        return item && item.question_id !== qid && item.crop && raw.crop && overlapRatio(item.crop, raw.crop) >= 0.5
      })
      if (clash) continue
      if (!grouped[qid]) grouped[qid] = { crops: [], hasFull: false }
      if (raw.crop) grouped[qid].crops.push(raw.crop)
      else grouped[qid].hasFull = true
    }
    Object.keys(grouped).forEach(function (qid) {
      const entry = grouped[qid]
      const crops = entry.hasFull
        ? [null]
        : paperAutoAssignLib.mergeConnectedCrops(entry.crops, 0.015).map(function (c) { return c })
      if (!crops.length) return
      if (!candidates[qid]) candidates[qid] = []
      candidates[qid].push({
        pageId: pageId,
        pageIndex: pi,
        confidence: Number(assign.confidence) || 0,
        crops: crops
      })
    })
  }
  // 每道缺失题只接受一个来源页（作文类允许跨页续写）；多页候选时取模型置信度最高的那一页
  let added = 0
  for (let mi = 0; mi < missing.length; mi += 1) {
    const q = missing[mi]
    const qid = String(q.question_id || '')
    const list = candidates[qid] || []
    if (!list.length) continue
    let chosen = list
    if (!isEssayLike(q) && list.length > 1) {
      const best = list.slice().sort(function (a, b) {
        if (b.confidence !== a.confidence) return b.confidence - a.confidence
        return a.pageIndex - b.pageIndex
      })[0]
      chosen = [best]
    }
    for (let ci = 0; ci < chosen.length; ci += 1) {
      const cand = chosen[ci]
      const page = pageList[cand.pageIndex]
      const pageId = String((page && (page.id || page.page_id)) || '')
      const pd = paperPageDataOf(page)
      const prevMap = Array.isArray(pd.auto_question_map) ? pd.auto_question_map.slice() : []
      const seen = {}
      prevMap.forEach(function (item) {
        if (item && item.question_id) seen[String(item.question_id) + '|' + cropKey(item.crop)] = true
      })
      let changed = false
      cand.crops.forEach(function (crop) {
        const key = qid + '|' + cropKey(crop)
        if (seen[key]) return
        const nearDup = prevMap.some(function (item) {
          return item && String(item.question_id) === qid && overlapRatio(item.crop, crop) >= 0.7
        })
        if (nearDup) return
        seen[key] = true
        prevMap.push({ question_id: qid, crop: crop || null })
        added += 1
        changed = true
      })
      if (!changed) continue
      const nextData = Object.assign({}, pd, {
        auto_question_map: prevMap,
        auto_assign_checked: true,
        auto_assign_source: 'vision',
        auto_assign_uncertain: false
      })
      const res = await db.from(pagesTable).update({ data: nextData, updated_at: at }).eq('id', pageId)
      if (res && res.error) logInternalError('paper background supplement save', res.error)
    }
  }
  return { added: added }
}

/** 标记整卷是否仍在后台处理队列中（true=待/正在处理；false=已完成/失败到上限，离开队列） */
async function paperBgSetQueueActive(db, submissions, parentId, active) {
  try {
    const fresh = await paperBgReadParent(db, submissions, parentId)
    if (!fresh) return
    const at = new Date().toISOString()
    await db
      .from(submissions)
      .update({ data: Object.assign({}, fresh.data, { queue_active: active === true }), updated_at: at })
      .eq('id', parentId)
  } catch (error) {
    logInternalError('paper background set queue active', error)
  }
}

function paperBgAutoOf(data) {
  return data && data.auto_processing && typeof data.auto_processing === 'object' ? data.auto_processing : {}
}

function paperBgLeaseFresh(auto) {
  const lease = auto && auto.lease && typeof auto.lease === 'object' ? auto.lease : null
  if (!lease) return false
  return Date.now() - (Date.parse(lease.at || '') || 0) < PAPER_LEASE_TTL_MS
}

function paperBgEligible(row, auto) {
  const d = row && row.data && typeof row.data === 'object' ? row.data : {}
  if (!row || !row.id || d.is_deleted === true || d.split_done === true) return false
  if (!paperSubmissionLib.isPaperSubmissionData(d)) return false
  if (String(d.state || '') !== 'queued_initial') return false
  if (paperBgState.inFlight.has(row.id)) return false
  const status = String(auto.status || 'queued')
  if (status === 'done') return false
  if (paperBgLeaseFresh(auto)) return false
  if (status === 'failed') {
    const attempts = Number(auto.attempts) || 0
    if (attempts >= PAPER_MAX_ATTEMPTS) return false
    const updatedAt = Date.parse(auto.updated_at || auto.failed_at || row.updated_at || '') || 0
    if (Date.now() - updatedAt < PAPER_FAILED_RETRY_GAP_MS) return false
  }
  return true
}

async function paperBgPatchAuto(db, submissions, parentId, mutate) {
  const fresh = await paperBgReadParent(db, submissions, parentId)
  if (!fresh) return null
  const auto = paperBgAutoOf(fresh.data)
  const nextAuto = mutate(Object.assign({}, auto), fresh.data)
  const at = new Date().toISOString()
  nextAuto.updated_at = at
  await db
    .from(submissions)
    .update({ data: Object.assign({}, fresh.data, { auto_processing: nextAuto }), updated_at: at })
    .eq('id', parentId)
  return fresh
}

async function paperBgReleaseLease(db, submissions, parentId, token) {
  try {
    await paperBgPatchAuto(db, submissions, parentId, function (auto) {
      if (auto.lease && auto.lease.token === token) auto.lease = null
      return auto
    })
  } catch (error) {
    logInternalError('paper background release lease', error)
  }
}

async function paperBgMarkFailed(db, submissions, events, parentId, message) {
  try {
    const fresh = await paperBgReadParent(db, submissions, parentId)
    if (!fresh) return
    if (fresh.data.split_done === true || String(fresh.data.state || '') !== 'queued_initial') return
    const prev = paperBgAutoOf(fresh.data)
    const at = new Date().toISOString()
    const attempts = (Number(prev.attempts) || 0) + 1
    const next = Object.assign({}, prev, {
      status: 'failed',
      error: String(message || '后台处理失败').slice(0, 300),
      failed_at: at,
      updated_at: at,
      attempts: attempts,
      lease: null
    })
    const exhausted = attempts >= PAPER_MAX_ATTEMPTS
    await db
      .from(submissions)
      .update({ data: Object.assign({}, fresh.data, { auto_processing: next, queue_active: exhausted ? false : true }), updated_at: at })
      .eq('id', parentId)
    await insertEventBestEffort(db, events, {
      id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
      owner_id: String(fresh.data.student_uid || ''),
      data: {
        submission_id: parentId,
        paper_id: String(fresh.data.paper_id || ''),
        type: 'paper_process_failed',
        from: 'queued_initial',
        to: 'queued_initial',
        actor_uid: String(fresh.data.student_uid || ''),
        actor_name: String(fresh.data.student_name || ''),
        actor_source: 'system_background',
        reason: '后台处理失败（第 ' + attempts + ' 次）：' + String(message || '').slice(0, 200),
        created_at: at
      },
      created_at: at,
      updated_at: at
    })
  } catch (error) {
    logInternalError('paper background mark failed', error)
  }
}

/**
 * 处理单个整卷提交：逐页调用视觉模型（先方向判断并转正去边，再识别题目归属与裁切区域），
 * 全部页面就绪后按题切分生成逐题子提交（直接待初批）。幂等、可重试：
 * - 已处理的页会跳过；已切分的记录直接返回；
 * - 处理期间持有租约（lease），同一提交同时只允许一个处理者；
 * - options.budgetMs > 0 时最多处理到预算时间后让出，由队列后续继续。
 */
/**
 * 重新切分前的保护：只允许「尚未开始老师处理」的整卷（子提交都是待初批/草稿、无作答文本/终审分）。
 * 一旦有 OCR 转写文本、AI 初批或终审，就不能作废切片，避免丢失老师工作。
 */
async function paperBgResplitGuard(db, submissions, parentId) {
  const childAll = await queryAllRows(db, submissions, function (q) {
    return q.eq('data->>paper_submission_id', parentId)
  })
  const rows = childAll.filter(function (row) {
    const d = row && row.data && typeof row.data === 'object' ? row.data : {}
    return d.is_deleted !== true
  })
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    const d = row.data && typeof row.data === 'object' ? row.data : {}
    const state = String(d.state || '')
    const started =
      (state !== 'queued_initial' && state !== 'draft') ||
      String(d.answer_text || '').trim().length > 0 ||
      (d.final_score !== null && d.final_score !== undefined) ||
      Boolean(d.ai_snapshot) ||
      Boolean(d.initial_done_at)
    if (started) {
      return {
        ok: false,
        code: 'PAPER_RESPLIT_LOCKED',
        message: '该整卷已有 OCR 转写/批改内容，不能重新切分；如需重切请先删除本次整卷提交由学员重新上传',
        detail: { submission_id: row.id, state: state }
      }
    }
  }
  return { ok: true }
}

async function runPaperBackgroundProcessing(parentId, options) {
  const id = String(parentId || '').trim()
  if (!id) return { ok: false, error: '缺少整卷提交 ID' }
  if (paperBgState.inFlight.has(id)) return { ok: false, skipped: true, reason: 'in_flight', pending: null }
  paperBgState.inFlight.add(id)
  const opts = options && typeof options === 'object' ? options : {}
  const budgetMs = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : 0
  const startedAt = Date.now()
  const token = 'bg_' + require('node:crypto').randomBytes(8).toString('hex')
  let leaseHeld = false
  let queueActivated = false
  try {
    const { db } = await getDb()
    const submissions = await tableOf('submissions')
    const pagesTable = await tableOf('submission_pages')
    const events = await tableOf('submission_events')
    const initial = await paperBgReadParent(db, submissions, id)
    if (!initial) return { ok: false, error: '整卷提交不存在' }
    let parentData0 = initial.data
    if (String(parentData0.state || '') !== 'queued_initial' || parentData0.is_deleted === true) {
      return { ok: true, skipped: true, done: parentData0.split_done === true, pending: 0 }
    }
    if (!paperSubmissionLib.isPaperSubmissionData(parentData0)) return { ok: false, error: '该提交不是整卷提交' }
    // 重新切分：仅老师/管理员手动触发（resplit=true）且尚未开始批改；作废旧切片后按新规则重新判方向/识别/切分
    if (parentData0.split_done === true) {
      if (opts.resplit !== true) return { ok: true, skipped: true, done: true, pending: 0 }
      const guard = await paperBgResplitGuard(db, submissions, id)
      if (!guard.ok) return { ok: false, error: guard.message, code: guard.code, detail: guard.detail || null }
      await discardPaperChildren(db, submissions, id)
      const resetAt = new Date().toISOString()
      const resetData = Object.assign({}, parentData0, {
        split_done: false,
        queue_active: true,
        page_assignments: [],
        question_splits: [],
        child_submission_ids: [],
        auto_processing: {
          status: 'queued',
          queued_at: resetAt,
          updated_at: resetAt,
          total_pages: Number(parentData0.auto_processing && parentData0.auto_processing.total_pages) || Number(parentData0.page_count) || 0,
          done_pages: 0,
          attempts: 0,
          note: '手动重新切分：重新判断方向并识别题目与裁切区域'
        }
      })
      const resetRes = await db
        .from(submissions)
        .update({ data: resetData, updated_at: resetAt })
        .eq('id', id)
      if (resetRes.error) {
        logInternalError('paper resplit reset parent', resetRes.error)
        return { ok: false, error: '重新切分重置提交失败，请重试', code: 'PAPER_RESPLIT_FAILED' }
      }
      parentData0 = resetData
    }
    const auto0 = paperBgAutoOf(parentData0)
    const lock = auto0.lease && typeof auto0.lease === 'object' ? auto0.lease : null
    if (lock && lock.token !== token && paperBgLeaseFresh(auto0)) {
      return { ok: false, skipped: true, reason: 'locked', pending: null }
    }
    const attempts0 = Number(auto0.attempts) || 0
    if (String(auto0.status || '') === 'failed' && attempts0 >= PAPER_MAX_ATTEMPTS && opts.resetAttempts !== true) {
      return { ok: false, skipped: true, reason: 'attempts_exhausted', pending: null }
    }
    const ctx = paperBgCtxFromParent(parentData0)
    if (!ctx.uid || !ctx.classId) {
      await paperBgMarkFailed(db, submissions, events, id, '整卷提交缺少学员或班级信息，无法后台处理')
      return { ok: false, error: '整卷提交缺少学员或班级信息' }
    }
    const info = await loadPaperContextForStudent(ctx, String(parentData0.paper_id || ''))
    if (!info.ok) {
      const message = String(info.message || '读取试卷题目失败')
      await paperBgMarkFailed(db, submissions, events, id, message)
      return { ok: false, error: message }
    }
    await paperBgPatchAuto(db, submissions, id, function (auto) {
      auto.status = 'processing'
      auto.started_at = auto.started_at || new Date().toISOString()
      auto.lease = { token: token, at: new Date().toISOString() }
      if (opts.resetAttempts === true) auto.attempts = 0
      delete auto.error
      delete auto.failed_at
      return auto
    })
    leaseHeld = true
    // 进入实际处理即标记在队列中（涵盖手动重试/整卷批阅读取/恢复等直接 kick 的旧记录：即使原记录缺少 queue_active 也会被重新纳入队列续跑）
    if (!queueActivated) {
      queueActivated = true
      await paperBgSetQueueActive(db, submissions, id, true)
    }

    let pages = await loadPaperSourcePages(db, pagesTable, id)
    if (!pages.length) {
      await paperBgMarkFailed(db, submissions, events, id, '整卷提交没有可处理的作答图片')
      leaseHeld = false
      return { ok: false, error: '整卷提交没有可处理的作答图片' }
    }
    let pendingPages = pages.filter(paperBgPagePending)
    // 重新切分（老师/管理员显式操作）：重置全部页的方向+归属结果，重新判方向（从原图重新派生）并识别；
    // 失败重试：只在「所有页都已识别过」（失败发生在最终归属/切分阶段）时才清空归属重新识别，且保留已转正方向；
    // 若仍有未处理完的页（例如某页方向请求超时），直接续跑未完成的页，不把已完成页重跑一遍导致超时。
    if (opts.resplit === true) {
      await paperBgResetAssignments(db, pagesTable, pages, { resetOrientation: true })
      pages = await loadPaperSourcePages(db, pagesTable, id)
      pendingPages = pages.filter(paperBgPagePending)
    } else if (
      (opts.resetAttempts === true || opts.resetAssignments === true) &&
      pendingPages.length === 0
    ) {
      await paperBgResetAssignments(db, pagesTable, pages, { resetOrientation: false })
      pages = await loadPaperSourcePages(db, pagesTable, id)
      pendingPages = pages.filter(paperBgPagePending)
    }
    const processingDeadline = budgetMs > 0 ? startedAt + budgetMs : 0
    while (pendingPages.length > 0) {
      // 到预算就不再开始新一批（单批内仍会把已开始的页做完），避免超出函数/网关时限导致客户端读不到响应
      if (processingDeadline && Date.now() >= processingDeadline) break
      const batch = pendingPages.slice(0, PAPER_BG_PAGE_CONCURRENCY)
      const batchResults = await Promise.all(
        batch.map(async function (page) {
          try {
            const result = await autoAnalyzePaperPages(db, pagesTable, events, ctx, info, [page], {
              allowVision: true
            })
            return { page: page, result: result }
          } catch (error) {
            return {
              page: page,
              result: {
                ok: false,
                code: (error && error.code) || 'AUTO_ANALYZE_FAILED',
                message: (error && error.message) || '后台识别失败'
              }
            }
          }
        })
      )
      const failed = batchResults.find(function (item) {
        return !item.result || item.result.ok !== true
      })
      if (failed) {
        const errResult = failed.result || {}
        const pageNo = Number(paperPageDataOf(failed.page).page_no) || 1
        const rawMessage = String(errResult.message || '后台识别失败')
        const message = rawMessage.indexOf('第 ' + pageNo + ' 页') === 0 ? rawMessage : '第 ' + pageNo + ' 页：' + rawMessage
        await paperBgMarkFailed(db, submissions, events, id, message)
        leaseHeld = false
        return { ok: false, error: message, code: errResult.code || 'AUTO_ANALYZE_FAILED' }
      }
      pages = await loadPaperSourcePages(db, pagesTable, id)
      pendingPages = pages.filter(paperBgPagePending)
      const total = pages.length
      const done = total - pendingPages.length
      await paperBgPatchAuto(db, submissions, id, function (auto) {
        auto.status = 'processing'
        auto.total_pages = total
        auto.done_pages = done
        auto.lease = { token: token, at: new Date().toISOString() }
        return auto
      })
      if (budgetMs > 0 && Date.now() - startedAt >= budgetMs) break
    }

    if (pendingPages.length > 0) {
      await paperBgReleaseLease(db, submissions, id, token)
      leaseHeld = false
      return { ok: true, done: false, pending: pendingPages.length, total: pages.length }
    }

    // 全部页就绪：按已存储的识别结果统一做题目归属并切分
    const storedModelResults = {}
    pages.forEach(function (page) {
      const pd = paperPageDataOf(page)
      const pid = String(page.id || page.page_id || '')
      if (!pid) return
      const map = Array.isArray(pd.auto_question_map) ? pd.auto_question_map : []
      storedModelResults[pid] = {
        rotate: 0,
        confidence: Number(pd.orientation_confidence) || 0.9,
        items: map.map(function (item) {
          return { label: String((item && item.question_id) || ''), crop: item && item.crop ? item.crop : null }
        })
      }
    })
    let collective = paperAutoAssignLib.planAutoAssignments({
      pages: pages.map(function (page) {
        return { id: page.id || page.page_id || '' }
      }),
      questions: publishedQuestionsOf(info),
      modelResults: storedModelResults
    })
    // 第一轮识别有题目未被任何页覆盖：用「只含缺失题目」的提示词逐页再找一次并合并切片
    if (
      collective.uncoveredQuestionIds.length > 0 &&
      collective.missingPages === 0 &&
      (budgetMs === 0 || Date.now() - startedAt < budgetMs * 0.5)
    ) {
      try {
        const runtime = await readOrientationVisionRuntime()
        if (runtime) {
          const supplemented = await paperBgSupplementUncovered(
            db,
            pagesTable,
            info,
            pages,
            collective.uncoveredQuestionIds,
            runtime
          )
          if (supplemented.added > 0) {
            pages = await loadPaperSourcePages(db, pagesTable, id)
            const rebuilt = {}
            pages.forEach(function (page) {
              const pd = paperPageDataOf(page)
              const pid = String(page.id || page.page_id || '')
              if (!pid) return
              const map = Array.isArray(pd.auto_question_map) ? pd.auto_question_map : []
              rebuilt[pid] = {
                rotate: 0,
                confidence: Number(pd.orientation_confidence) || 0.9,
                items: map.map(function (item) {
                  return { label: String((item && item.question_id) || ''), crop: item && item.crop ? item.crop : null }
                })
              }
            })
            collective = paperAutoAssignLib.planAutoAssignments({
              pages: pages.map(function (page) {
                return { id: page.id || page.page_id || '' }
              }),
              questions: publishedQuestionsOf(info),
              modelResults: rebuilt
            })
          }
        }
      } catch (error) {
        logInternalError('paper background supplement pass', error)
      }
    }
    if (collective.missingPages > 0) {
      const message = '有 ' + collective.missingPages + ' 页作答图片未识别出所属题目'
      await paperBgMarkFailed(db, submissions, events, id, message)
      leaseHeld = false
      return { ok: false, error: message, code: 'AUTO_ASSIGN_INCOMPLETE' }
    }
    if (collective.uncoveredQuestionIds.length > 0) {
      const missingNames = collective.uncoveredQuestionIds.map(function (qid) {
        const q = info.questionMap && info.questionMap[qid] ? info.questionMap[qid].data || {} : {}
        return String(q.question_no || qid).slice(0, 20)
      })
      const message = '后台未识别到部分题目的作答区域（' + collective.uncoveredQuestionIds.length + ' 题：' + missingNames.join('、') + '）'
      // 下次重试重新调用视觉模型（旧识别结果未覆盖这些题目，直接复用必然再次失败）
      await paperBgResetAssignments(db, pagesTable, pages)
      await paperBgMarkFailed(db, submissions, events, id, message)
      leaseHeld = false
      return { ok: false, error: message, code: 'AUTO_ASSIGN_INCOMPLETE' }
    }
    const plan = paperSubmissionLib.planPageSplits({
      pages: pages,
      splits: collective.assignments,
      question_ids: info.publishedIds
    })
    if (!plan.ok) {
      const message = String(plan.message || '后台按题切分失败')
      await paperBgMarkFailed(db, submissions, events, id, message)
      leaseHeld = false
      return { ok: false, error: message, code: plan.code }
    }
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
    const splitAt = new Date().toISOString()
    const freshParent = await paperBgReadParent(db, submissions, id)
    if (!freshParent) return { ok: false, error: '整卷提交不存在' }
    const applied = await applyPaperSplit(
      db,
      submissions,
      pagesTable,
      events,
      ctx,
      freshParent.row,
      freshParent.data,
      info,
      plan,
      orientationReport,
      { childState: 'queued_initial', at: splitAt }
    )
    if (!applied.ok) {
      const message = String(applied.message || '后台按题切分失败')
      await paperBgMarkFailed(db, submissions, events, id, message)
      leaseHeld = false
      return { ok: false, error: message, code: applied.code || 'PAPER_SPLIT_FAILED' }
    }
    const finishedAt = new Date().toISOString()
    await paperBgPatchAuto(db, submissions, id, function (auto) {
      auto.status = 'done'
      auto.finished_at = finishedAt
      auto.total_pages = plan.total_pages
      auto.done_pages = pages.length
      auto.rotated_count = orientationReport.filter(function (item) {
        return item.rotate !== 0
      }).length
      auto.question_count = applied.splitMeta.length
      auto.page_count = plan.total_pages
      auto.slice_count = plan.total_assignments
      auto.pages = orientationReport
      auto.lease = null
      auto.error = ''
      return auto
    })
    leaseHeld = false
    return {
      ok: true,
      done: true,
      question_count: applied.splitMeta.length,
      page_count: plan.total_pages,
      slice_count: plan.total_assignments
    }
  } catch (error) {
    logInternalError('paper background process', error)
    try {
      const { db } = await getDb()
      const submissions = await tableOf('submissions')
      const events = await tableOf('submission_events')
      await paperBgMarkFailed(db, submissions, events, id, (error && error.message) || '后台处理异常')
    } catch (inner) {
      /* ignore */
    }
    return { ok: false, error: (error && error.message) || '后台处理异常' }
  } finally {
    if (leaseHeld) {
      try {
        const { db } = await getDb()
        const submissions = await tableOf('submissions')
        await paperBgReleaseLease(db, submissions, id, token)
      } catch (error) {
        /* ignore */
      }
    }
    paperBgState.inFlight.delete(id)
  }
}

/**
 * 扫描后台队列待处理任务（只读 submissions，不区分学员/老师触发）。
 * 队列只装「在队列中」的整卷：提交/重切/重试/恢复时写 queue_active=true；切分完成或失败到上限时写 false。
 * 历史已完成记录不再留在待处理队列里（此前它们同为 state='queued_initial'，靠内存过滤，日积月累会挤占候选名额）。
 * 候选按 queue_active=true 过滤后仍按 id 游标分页、内存做租约/重试间隔等 eligibility 判断，再按 updated_at 升序取最旧。
 */
async function listPaperQueueCandidates(limit) {
  const max = Number(limit) > 0 ? Number(limit) : 40
  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const eligible = []
  let lastId = ''
  for (let page = 0; page < 50; page += 1) {
    let builder = db
      .from(submissions)
      .select('*')
      .eq('data->>state', 'queued_initial')
      .eq('data->>submission_mode', paperSubmissionLib.PAPER_SUBMISSION_MODE)
      .eq('data->>queue_active', 'true')
    if (lastId) builder = builder.gt('id', lastId)
    const res = await builder.order('id', { ascending: true }).limit(200)
    if (res && res.error) break
    const rows = Array.isArray(res.data) ? res.data : []
    if (!rows.length) break
    rows.forEach(function (row) {
      const d = row && row.data && typeof row.data === 'object' ? row.data : {}
      if (paperBgEligible({ id: row.id, data: d, updated_at: row.updated_at }, paperBgAutoOf(d))) {
        eligible.push({ id: row.id, updated_at: String(row.updated_at || '') })
      }
    })
    lastId = String(rows[rows.length - 1].id || '')
    if (rows.length < 200) break
  }
  eligible.sort(function (a, b) {
    if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? -1 : 1
    return String(a.id || '') < String(b.id || '') ? -1 : 1
  })
  return eligible.slice(0, max)
}

async function countPendingPaperQueue() {
  try {
    const list = await listPaperQueueCandidates(100)
    return list.length
  } catch (error) {
    logInternalError('paper queue count', error)
    return 0
  }
}

function schedulePaperQueueContinuation(delayMs) {
  if (paperBgState.continueTimer) return
  const delay = Number(delayMs) > 0 ? Number(delayMs) : 250
  paperBgState.continueTimer = setTimeout(function () {
    paperBgState.continueTimer = null
    void (async function () {
      try {
        await runPaperQueueWorker({ budgetMs: PAPER_QUEUE_BUDGET_MS })
      } catch (error) {
        logInternalError('paper queue continuation', error)
      }
    })()
  }, delay)
  // 后台定时器不阻止进程退出
  if (paperBgState.continueTimer && typeof paperBgState.continueTimer.unref === 'function') {
    paperBgState.continueTimer.unref()
  }
}

/**
 * 后台队列 worker：扫描待处理整卷列表，按并发上限领取任务并逐页识别、切分。
 * - 同时最多处理 PAPER_QUEUE_JOB_CONCURRENCY 份整卷（每份内部最多 2 页并发视觉调用）；
 * - 单次调用最多运行 budgetMs（默认 25s），到点让出并在仍有任务时安排续跑；
 * - 多实例并发安全：每份提交的租约保证同一提交只被一个处理者处理。
 */
async function runPaperQueueWorker(options) {
  if (paperBgState.workerRunning) {
    return { ok: true, skipped: true, reason: 'worker_busy', processed: 0, pending: null }
  }
  paperBgState.workerRunning = true
  const opts = options && typeof options === 'object' ? options : {}
  const budget = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : PAPER_QUEUE_BUDGET_MS
  const startedAt = Date.now()
  let processed = 0
  let failed = 0
  let skipped = 0
  let hadWork = false
  try {
    while (Date.now() - startedAt < budget) {
      const candidates = await listPaperQueueCandidates(20)
      const ids = candidates
        .map(function (row) {
          return row.id
        })
        .filter(function (id) {
          return !paperBgState.inFlight.has(id)
        })
        .slice(0, PAPER_QUEUE_JOB_CONCURRENCY)
      if (!ids.length) break
      hadWork = true
      const remaining = Math.max(4000, budget - (Date.now() - startedAt))
      const results = await Promise.all(
        ids.map(function (id) {
          return runPaperBackgroundProcessing(id, { budgetMs: remaining })
        })
      )
      results.forEach(function (result) {
        if (!result) return
        if (result.skipped) skipped += 1
        else if (result.ok === false) failed += 1
        else processed += 1
      })
      if (results.every(function (result) { return result && result.skipped })) break
    }
  } finally {
    paperBgState.workerRunning = false
  }
  const pending = await countPendingPaperQueue()
  if (pending > 0) schedulePaperQueueContinuation(250)
  else if (failed > 0) schedulePaperQueueContinuation(PAPER_FAILED_RETRY_GAP_MS + 1000)
  return {
    ok: true,
    processed: processed,
    failed: failed,
    skipped: skipped,
    pending: pending,
    done: pending === 0,
    budget_ms: budget,
    job_concurrency: PAPER_QUEUE_JOB_CONCURRENCY,
    page_concurrency: PAPER_BG_PAGE_CONCURRENCY
  }
}

/** 提交/内部触发：后台启动队列 worker（节流，避免每个请求都启动） */
function triggerPaperQueueWorker(options) {
  const now = Date.now()
  if (paperBgState.workerRunning) return false
  if (now - paperBgState.lastTriggerAt < PAPER_TRIGGER_THROTTLE_MS) return false
  paperBgState.lastTriggerAt = now
  setTimeout(function () {
    void (async function () {
      try {
        await runPaperQueueWorker(Object.assign({ budgetMs: PAPER_QUEUE_BUDGET_MS }, options || {}))
      } catch (error) {
        logInternalError('paper queue trigger', error)
      }
    })()
  }, 30)
  return true
}

/* --------------------------- 内部处理通道（HMAC 签名） --------------------------- */

function paperInternalSecret() {
  return String(process.env.OPEN_SES_APP_SECRET || '').trim()
}

function paperInternalSign(message, ts) {
  const secret = paperInternalSecret()
  if (!secret) return ''
  return require('node:crypto')
    .createHmac('sha256', secret)
    .update(String(message) + '|' + String(ts))
    .digest('hex')
}

function paperInternalVerify(message, ts, sig) {
  const expected = paperInternalSign(message, ts)
  const expectedBuf = Buffer.from(expected || '')
  const sigBuf = Buffer.from(String(sig || ''))
  if (!expected || !ts || Math.abs(Date.now() - ts) > 10 * 60 * 1000) return false
  if (expectedBuf.length !== sigBuf.length) return false
  return require('node:crypto').timingSafeEqual(expectedBuf, sigBuf)
}

/**
 * 内部处理通道（平台员工侧 api 函数调用，非学员浏览器调用）：
 * 用 OPEN_SES_APP_SECRET 的 HMAC 签名校验，代替学员 token 触发指定整卷的后台处理。
 */
async function actionPaperProcessingKick(payload) {
  const parentId = String(payload.paper_submission_id || '').trim()
  const ts = Number(payload.ts) || 0
  const sig = String(payload.sig || '')
  if (!parentId) return fail('BAD_ARGUMENT', '缺少 paper_submission_id')
  if (!paperInternalVerify(parentId, ts, sig)) return fail('FORBIDDEN', '内部处理签名无效或已过期')
  const waitMs = Math.min(Math.max(Number(payload.wait_ms) || 20000, 5000), 28000)
  const result = await runPaperBackgroundProcessing(parentId, {
    budgetMs: waitMs,
    resetAttempts: payload.reset_attempts === true,
    resplit: payload.resplit === true
  })
  // 到预算仍有待处理页：交给后台队列续跑（与提交后入队同一套队列 worker）
  if (result && result.ok === true && result.done !== true && Number(result.pending) > 0) {
    try {
      triggerPaperQueueWorker()
    } catch (error) {
      logInternalError('paper kick continuation trigger', error)
    }
  }
  return ok(Object.assign({ submission_id: parentId }, result))
}

/**
 * 后台队列内部推进通道（api 函数/内部调用）：按并发上限处理待处理整卷列表一段，
 * 签名消息为 'queue|' + ts；学员端不调用、不感知。
 */
async function actionPaperProcessingQueue(payload) {
  const ts = Number(payload.ts) || 0
  const sig = String(payload.sig || '')
  if (!paperInternalVerify('queue', ts, sig)) return fail('FORBIDDEN', '内部队列签名无效或已过期')
  const waitMs = Math.min(Math.max(Number(payload.wait_ms) || PAPER_QUEUE_BUDGET_MS, 5000), 28000)
  const result = await runPaperQueueWorker({ budgetMs: waitMs })
  return ok(Object.assign({}, result))
}

module.exports = {
  actionAssignmentGet,
  actionAssignmentList,
  actionPageImageGet,
  actionPaperProcessingKick,
  actionPaperProcessingQueue,
  actionPaperSubmissionAutoPage,
  actionPaperSubmissionCheckImage,
  actionPaperSubmissionCreate,
  actionPaperSubmissionFinalize,
  actionPaperSubmissionPageAdd,
  actionPaperSubmissionPageRemove,
  actionPaperSubmissionPageUpdate,
  actionPaperSubmissionProcessError,
  actionPaperSubmissionRemove,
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
