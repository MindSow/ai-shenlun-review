'use strict'

/**
 * functions/student-api/actions/paper/split.js
 *
 * 整卷切分落库 applyPaperSplit（自 actions.js 拆出，只搬不改）。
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
const { discardPaperChildren, padVisionCrop } = require('./context')

/**
 * 把切分归属落库：按题目创建逐题切分子提交 + 派生页（保留整卷原件）、父提交记切分结果。
 * 供自动提交（无需学员手动切分）和兼容的手动切分端点共用。
 */
async function applyPaperSplit(db, submissions, pagesTable, events, ctx, parentRow, parentData, info, plan, orientationReport, options) {
  const parentId = parentRow.id
  // 切片落库前向四周外扩 3.5%，右/下再多留 3%（贴近照片边缘的右侧/底部最易显示不全）：
  // 把作答框的印刷边框和边缘笔迹完整包含进来；同一题相邻/重叠的原始 crop 已在 planAutoAssignments 阶段合并，不会因扩边被并成一块。
  // bounds（来自 neighbourPadBounds）：同一页不同题目相邻处的留边边界——往空白方向照常外扩，
  // 朝向相邻题目的方向不外扩（避免把下一题「第X题」标题栏/作答框开头带进上一题切片，看起来范围过大）。
  const splitCropOf = function (crop, bounds) {
    if (!crop || typeof crop !== 'object') return null
    const base = padVisionCrop(crop, 0.035) || crop
    const x0 = Number(crop.x)
    const y0 = Number(crop.y)
    const w0 = Number(crop.width)
    const h0 = Number(crop.height)
    if (![x0, y0, w0, h0].every(function (v) { return Number.isFinite(v) })) return base
    const lim = bounds && typeof bounds === 'object' ? bounds : null
    const minLeft = lim && Number.isFinite(Number(lim.left)) ? Math.max(0, Number(lim.left)) : 0
    const minTop = lim && Number.isFinite(Number(lim.top)) ? Math.max(0, Number(lim.top)) : 0
    const maxRight = lim && Number.isFinite(Number(lim.right)) ? Math.min(1, Number(lim.right)) : 1
    const maxBottom = lim && Number.isFinite(Number(lim.bottom)) ? Math.min(1, Number(lim.bottom)) : 1
    const extra = 0.03
    const left = Math.max(minLeft, Number(base.x) || 0)
    const top = Math.max(minTop, Number(base.y) || 0)
    const right = Math.min(maxRight, x0 + w0 + 0.035 + extra)
    const bottom = Math.min(maxBottom, y0 + h0 + 0.035 + extra)
    const round6 = function (v) { return Math.round(v * 1000000) / 1000000 }
    const width = round6(Math.max(0.02, right - left))
    const height = round6(Math.max(0.02, bottom - top))
    return { x: round6(left), y: round6(top), width: round6(Math.min(width, 1 - left)), height: round6(Math.min(height, 1 - top)) }
  }
  // 每个切分项的外扩边界（与 plan.assignments 同序；同一页不同题目的相邻边不外扩）
  const padBounds = paperAutoAssignLib.neighbourPadBounds(plan.assignments, 0.003)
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
    // 多图一题时按来源整卷页号重排 page_no；带按题裁切区域 crop）
    // 切片页序以「来源整卷页号」为准（整卷第 1 页在前），不依赖上游传入顺序；
    // 同一来源页多块时按从上到下 / 从左到右。此前曾出现跨页题两页顺序颠倒（整卷第 1 页的切片排到了第 2 页）。
    const sourceOrderKey = function (entry) {
      const sd = entry && entry.data && typeof entry.data === 'object' ? entry.data : {}
      const no = Number(sd.page_no)
      if (Number.isFinite(no) && no > 0) return no
      const seq = Number(sd.upload_seq)
      if (Number.isFinite(seq) && seq > 0) return seq
      const fallback = Number(entry && entry.seq)
      return Number.isFinite(fallback) && fallback > 0 ? fallback : 0
    }
    const groupPages = group.pages.slice().sort(function (x, y) {
      const ox = sourceOrderKey(x)
      const oy = sourceOrderKey(y)
      if (ox !== oy) return ox - oy
      const cx = x && x.crop && typeof x.crop === 'object' ? x.crop : null
      const cy = y && y.crop && typeof y.crop === 'object' ? y.crop : null
      if (cx && cy) {
        const yx = Number(cx.y)
        const yy = Number(cy.y)
        if (Number.isFinite(yx) && Number.isFinite(yy) && yx !== yy) return yx - yy
        const xx = Number(cx.x)
        const xy = Number(cy.x)
        if (Number.isFinite(xx) && Number.isFinite(xy) && xx !== xy) return xx - xy
      }
      return (Number(x && x.order) || 0) - (Number(y && y.order) || 0)
    })
    for (let i = 0; i < groupPages.length; i += 1) {
      const entry = groupPages[i]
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
        crop: splitCropOf(entry.crop, padBounds[entry.order]),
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
    page_assignments: plan.assignments.map(function (item, index) {
      return Object.assign({}, item, { crop: splitCropOf(item.crop, padBounds[index]) })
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


module.exports = {
  applyPaperSplit
}
