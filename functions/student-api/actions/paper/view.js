'use strict'

/**
 * functions/student-api/actions/paper/view.js
 *
 * 整卷提交视图 buildPaperSubmissionView（自 actions.js 拆出，只搬不改）。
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
const { STUDENT_REMOVABLE_STATES, loadPagesOfSubmission, loadPaperContextForStudent, loadPaperSourcePages, pageForView, paperFail } = require('./context')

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


module.exports = {
  buildPaperSubmissionView
}
