'use strict'

/**
 * functions/student-api/actions/paper/context.js
 *
 * 整卷提交的上下文/加载/页工具（自 actions.js 拆出，只搬不改）。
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

/** 并发受限的 map（方向检测最多 3 页同时请求，避免打爆模型接口/超时） */
async function mapWithConcurrency(items, limit, worker) {
  return paperAsyncUtil.mapWithConcurrency(items, limit, worker)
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

/** 学员可删除的整卷提交状态：尚未进入终审/报告阶段前可自行删除（软删除，保留审计事件） */
const STUDENT_REMOVABLE_STATES = Object.freeze([
  'draft',
  'queued_initial',
  'initial_done',
  'manual_pending',
  'pending_review'
])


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

module.exports = {
  padVisionCrop,
  STUDENT_REMOVABLE_STATES,
  discardPaperChildren,
  failPaperContext,
  loadPagesOfSubmission,
  loadPaperContextForStudent,
  loadPaperSourcePages,
  mapWithConcurrency,
  pageForView,
  paperFail,
  paperPageDataOf,
  paperParentResetSplitPatch,
  publishedQuestionsOf
}
