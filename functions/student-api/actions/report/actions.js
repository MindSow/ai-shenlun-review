'use strict'

/**
 * functions/student-api/actions/report/actions.js
 *
 * 报告数据包与审核读取 action（自 actions.js 拆出，只搬不改）。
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


module.exports = {
  actionReportPaperGet,
  actionReviewGet
}
