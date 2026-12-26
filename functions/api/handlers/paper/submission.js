'use strict'

/**
 * functions/api/handlers/paper/submission.js
 *
 * 整卷提交（管理端）：整卷详情/删除/恢复/切片排序/处理失败列表/重试/队列 tick（自 handlers/paper.js 拆出，只搬不改）。
 */

function createSubmissionHandlers(deps, siblings) {
  const {
    AppError,
    applyPaperMaterial,
    asArray,
    assignmentMerge,
    asString,
    countRowsByQuestionIds,
    deleteRowsByIds,
    fail,
    getById,
    getManyByIds,
    insertRow,
    isPlainObject,
    isPurgedRubricRow,
    MAX_LIMIT,
    nextQuestionNo,
    normalizeRequirements,
    normalizeRuleCode,
    nowIso,
    ok,
    paperLayout,
    paperQuestionNumber,
    paperSubmissionLib,
    patchData,
    pickLimit,
    project,
    projectList,
    projectListForStudent,
    projectPaper,
    query,
    queryAll,
    requireIdentity,
    requireStaffRole,
    resolveActor,
    resolveRubricBind,
    REVIEW_QUEUE_STATES,
    reviewDiff,
    ROLES,
    rdb,
    rubricDraft,
    sortQuestionsByNo,
    STATES,
    storedRole,
    stripPageImage,
    stripTeacherOnlyFields,
    STUDENT_TODO_STATES,
    SUBMISSION_STATE,
    teacherClassScopeError,
    toScore,
    visibleClassIdsFor,
    writeAudit,
  } = deps || {}
  const {
    callStudentPaperInternal,
    fireStudentPaperInternal,
    fireStudentPaperProcessing,
    fireStudentPaperQueue,
    kickStudentPaperProcessing,
    kickStudentPaperQueue,
    syncPaperParentRollup
  } = siblings || {}


async function handlePaperSubmissionGet(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const role = auth.role
  const submissionId = asString(payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const row = await getById('submissions', submissionId)
  if (!row) return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  const rowData = isPlainObject(row.data) ? row.data : {}
  let parentId = ''
  if (paperSubmissionLib.isPaperSubmissionData(rowData)) parentId = row.id
  else if (asString(rowData.paper_submission_id, '').trim()) parentId = asString(rowData.paper_submission_id, '').trim()
  else {
    return fail('NOT_PAPER_SUBMISSION', '该提交不是整份试卷提交，请进入单题审核工作台', {
      submission_id: submissionId
    })
  }

  const parentRow = parentId === row.id ? row : await getById('submissions', parentId)
  if (!parentRow) return fail('SUBMISSION_NOT_FOUND', '整卷提交记录不存在', { submission_id: parentId })
  const parentData = isPlainObject(parentRow.data) ? parentRow.data : {}
  const paperId = asString(parentData.paper_id, '').trim()
  const classId = asString(parentData.class_id, '').trim()
  if (classId) {
    const scopeErr = await teacherClassScopeError(actor, role, classId)
    if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)
  }

  // 老师/管理员查看整卷提交时，若后台处理尚未完成（学员关闭页面/函数中断导致停在处理中），
  // 由服务端把推进请求发出去（background，不等整批识别跑完）：整卷读取与页面轮询不再被
  // 一页 15~40s 的视觉调用拖住；处理进度与结果由下次轮询/心跳自然带出。
  if (
    parentId === row.id &&
    String(parentData.state || '') === 'queued_initial' &&
    parentData.split_done !== true &&
    parentData.is_deleted !== true
  ) {
    await fireStudentPaperProcessing(parentId, 1200).catch(function () {
      return null
    })
  }

  const paperRow = paperId
    ? await getById('papers', paperId).catch(function () {
        return null
      })
    : null
  const paperData = isPlainObject(paperRow && paperRow.data) ? paperRow.data : {}

  const rawQuestions = paperId
    ? await queryAll('questions', function (q) {
        return q.eq('data->>paper_id', paperId)
      }).catch(function () {
        return []
      })
    : []
  const questions = paperSubmissionLib.sortQuestionRows(
    rawQuestions.filter(function (qRow) {
      const d = isPlainObject(qRow && qRow.data) ? qRow.data : {}
      return d.is_deleted !== true
    })
  )

  // 分页读取全部子提交再过滤软删除/非切片：多次重切会累积大量已软删子提交，固定 limit 会把当前子提交挤出
  const childRows = await queryAll('submissions', function (q) {
    return q.eq('data->>paper_submission_id', parentId)
  }).catch(function () {
    return []
  })
  const childrenByQuestion = {}
  childRows.forEach(function (childRow) {
    const cd = isPlainObject(childRow && childRow.data) ? childRow.data : {}
    if (cd.is_deleted === true || !paperSubmissionLib.isPaperChildData(cd)) return
    const qid = asString(cd.question_id, '').trim()
    if (qid && !childrenByQuestion[qid]) childrenByQuestion[qid] = childRow
  })

  const items = []
  let submittedCount = 0
  let reviewedCount = 0
  let initialDoneCount = 0
  for (let i = 0; i < questions.length; i += 1) {
    const qRow = questions[i]
    const qData = isPlainObject(qRow.data) ? qRow.data : {}
    const qNo = asString(qData.question_no, '')
    const childRow = childrenByQuestion[qRow.id] || null
    const item = {
      question: project(qRow),
      question_no: qNo,
      child: childRow ? project(childRow) : null,
      pages: [],
      review: null,
      rubric: null,
      has_ai_snapshot: false,
      confirmed: false
    }
    if (!childRow) {
      item.missing_reason = 'NO_CHILD_SUBMISSION'
      items.push(item)
      continue
    }
    submittedCount += 1
    const cd = isPlainObject(childRow.data) ? childRow.data : {}
    const pages = await queryAll('submission_pages', function (q) {
      return q.eq('data->>submission_id', childRow.id)
    }).catch(function () {
      return []
    })
    const livePages = asArray(pages)
      .filter(function (row) {
        const d = isPlainObject(row && row.data) ? row.data : {}
        return d.is_deleted !== true
      })
      .sort(function (a, b) {
        const da = isPlainObject(a && a.data) ? a.data : {}
        const db2 = isPlainObject(b && b.data) ? b.data : {}
        return (Number(da.page_no) || 0) - (Number(db2.page_no) || 0) || String(a.id || '').localeCompare(String(b.id || ''))
      })
    item.pages = projectList(livePages).map(stripPageImage)

    const reviewRows = await query('reviews', function (q) {
      return q.eq('data->>submission_id', childRow.id).order('created_at', { ascending: false }).limit(1)
    }).catch(function () {
      return []
    })
    if (reviewRows.length) {
      const reviewDoc = project(reviewRows[0])
      const teacherSnap = isPlainObject(reviewDoc.teacher_snapshot) ? reviewDoc.teacher_snapshot : null
      item.review = {
        _id: reviewDoc._id,
        id: reviewDoc.id,
        submission_id: childRow.id,
        ai_snapshot: reviewDoc.ai_snapshot || null,
        teacher_snapshot: teacherSnap,
        diff: asArray(reviewDoc.diff),
        final_score: reviewDoc.final_score !== undefined ? reviewDoc.final_score : teacherSnap ? teacherSnap.final_score : null,
        max_score: reviewDoc.max_score !== undefined ? reviewDoc.max_score : teacherSnap ? teacherSnap.max_score : null,
        saved_at: reviewDoc.saved_at || null
      }
      item.has_ai_snapshot = isPlainObject(reviewDoc.ai_snapshot) && Boolean(reviewDoc.ai_snapshot.created_at || reviewDoc.ai_snapshot.ai_total_score !== undefined)
      item.confirmed = Boolean(teacherSnap && Array.isArray(teacherSnap.rules) && teacherSnap.rules.length > 0)
    }
    const stateValue = asString(cd.state, '')
    if (['initial_done', 'pending_review', 'final_reviewed', 'annotating', 'reporting', 'read'].indexOf(stateValue) !== -1) {
      initialDoneCount += 1
    }
    if (item.confirmed) reviewedCount += 1

    const rubricId = asString(cd.rubric_id, '').trim()
    const rvRaw = cd.rubric_version
    const rv = rvRaw === undefined || rvRaw === null || rvRaw === '' ? null : Number(rvRaw)
    if (rubricId && Number.isInteger(rv) && rv >= 1) {
      const rubricRow = await getById('rubrics', rubricId + '@v' + rv).catch(function () {
        return null
      })
      if (rubricRow && !isPurgedRubricRow(rubricRow)) item.rubric = project(rubricRow)
    }
    items.push(item)
  }

  const total = questions.length
  const allReviewed = total > 0 && reviewedCount >= total
  const rollup = await syncPaperParentRollup(parentId).catch(function () {
    return null
  })
  const freshParent = await getById('submissions', parentId)
  const freshParentData = isPlainObject(freshParent && freshParent.data) ? freshParent.data : parentData

  return ok({
    bundle_version: 1,
    submission_id: parentId,
    parent: Object.assign(project(freshParent || parentRow), {
      is_paper_submission: true,
      final_score: rollup ? rollup.final_score : freshParentData.final_score,
      final_max_score: rollup ? rollup.final_max_score : freshParentData.final_max_score,
      paper_total_count: rollup ? rollup.paper_total_count : freshParentData.paper_total_count,
      paper_reviewed_count: rollup ? rollup.paper_reviewed_count : freshParentData.paper_reviewed_count,
      paper_all_reviewed: rollup ? rollup.paper_all_reviewed : freshParentData.paper_all_reviewed
    }),
    paper: {
      paper_id: paperId,
      title: asString(paperData.title, '') || asString(parentData.paper_title, ''),
      total_score: Number.isFinite(Number(paperData.total_score)) ? Number(paperData.total_score) : null,
      question_count: total
    },
    student: {
      uid: asString(parentData.student_uid, ''),
      name: asString(parentData.student_name, ''),
      student_no: asString(parentData.student_no, ''),
      class_id: classId,
      class_name: ''
    },
    questions: items,
    progress: {
      total: total,
      submitted: submittedCount,
      initial_done: initialDoneCount,
      reviewed: reviewedCount,
      all_reviewed: allReviewed,
      all_submitted: total > 0 && submittedCount >= total
    }
  })
}

/**
 * 老师/管理员：调整某道整卷切片题的切片顺序（例如模型给出的两页顺序相反）。
 * 只改 derived 页的 page_no/slice_order 与子提交 page_ids；不影响 OCR 文本与审核内容。
 */
async function handlePaperSliceReorder(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const role = auth.role
  const submissionId = asString(payload && payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  const rawIds = Array.isArray(payload && payload.page_ids) ? payload.page_ids : []
  const pageIds = []
  const seen = {}
  rawIds.forEach(function (item) {
    const id = asString(item, '').trim()
    if (!id || seen[id]) return
    seen[id] = true
    pageIds.push(id)
  })
  if (!pageIds.length) return fail('BAD_ARGUMENT', '缺少 page_ids')
  const childRow = await getById('submissions', submissionId)
  if (!childRow) return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  const cd = isPlainObject(childRow.data) ? childRow.data : {}
  if (cd.is_deleted === true || !paperSubmissionLib.isPaperChildData(cd)) {
    return fail('NOT_PAPER_SUBMISSION', '只能调整整卷切分子提交的切片顺序', { submission_id: submissionId })
  }
  const classId = asString(cd.class_id, '').trim()
  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)
  const pageRows = await queryAll('submission_pages', function (q) {
    return q.eq('data->>submission_id', submissionId)
  }).catch(function () {
    return []
  })
  const live = (Array.isArray(pageRows) ? pageRows : []).filter(function (row) {
    const d = isPlainObject(row && row.data) ? row.data : {}
    return d.is_deleted !== true && d.page_role === paperSubmissionLib.PAPER_PAGE_ROLE_DERIVED
  })
  if (live.length !== pageIds.length || live.some(function (row) { return !seen[row.id] })) {
    return fail('PAGE_ORDER_INVALID', '切片列表已变化，请刷新后重试', {
      submission_id: submissionId,
      page_ids: pageIds
    })
  }
  const at = nowIso()
  for (let i = 0; i < pageIds.length; i += 1) {
    const patched = await patchData('submission_pages', pageIds[i], function (data) {
      return Object.assign({}, data, { page_no: i + 1, slice_order: i + 1, slice_order_at: at })
    }).catch(function () {
      return null
    })
    if (!patched || patched.ok === false) {
      return fail('PAGE_ORDER_SAVE_FAILED', '保存切片顺序失败，请刷新后重试', { submission_id: submissionId })
    }
  }
  const childPatched = await patchData('submissions', submissionId, function (data) {
    return Object.assign({}, data, { page_ids: pageIds, page_count: pageIds.length, slice_order_at: at })
  }).catch(function () {
    return null
  })
  if (!childPatched || childPatched.ok === false) {
    return fail('PAGE_ORDER_SAVE_FAILED', '保存切片顺序失败，请刷新后重试', { submission_id: submissionId })
  }
  await writeAudit(actor, 'paper.slice.reorder', {
    submission_id: submissionId,
    question_id: asString(cd.question_id, ''),
    page_ids: pageIds
  })
  return ok({ submission_id: submissionId, page_ids: pageIds, count: pageIds.length })
}

/**
 * 管理员：清理整卷提交的「切片与 OCR 识别文字」并自动重新切分。
 * 不会删除学员的整卷提交与原始作答图片：只软删除逐题切片子提交、派生切片页、审核记录，
 * 清空子提交上的 OCR 转写文字（answer_text），重置父提交切分状态后由后台按新规则重新判方向并切分。
 * 仅管理员可操作；不物理删除数据库行，保留来源图片。
 */
async function handlePaperSubmissionDelete(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN])
  const actor = auth.actor
  const rawId = asString(payload && (payload.submission_id || payload.paper_submission_id), '').trim()
  if (!rawId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  const row = await getById('submissions', rawId)
  if (!row) return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: rawId })
  const d = isPlainObject(row.data) ? row.data : {}
  let parentId = ''
  if (paperSubmissionLib.isPaperSubmissionData(d)) parentId = row.id
  else if (asString(d.paper_submission_id, '').trim()) parentId = asString(d.paper_submission_id, '').trim()
  else {
    return fail('NOT_PAPER_SUBMISSION', '只能清理整卷提交（或其逐题切片）', { submission_id: rawId })
  }
  const parentRow = parentId === row.id ? row : await getById('submissions', parentId)
  if (!parentRow) return fail('SUBMISSION_NOT_FOUND', '整卷提交不存在', { submission_id: parentId })
  const parentData = isPlainObject(parentRow.data) ? parentRow.data : {}
  if (!paperSubmissionLib.isPaperSubmissionData(parentData)) {
    return fail('NOT_PAPER_SUBMISSION', '该记录不是整卷提交', { submission_id: parentId })
  }
  if (parentData.is_deleted === true) {
    return fail('SUBMISSION_DELETED', '该整卷提交已不存在（已被删除），无法清理切片', { submission_id: parentId })
  }
  const at = nowIso()
  const children = await queryAll('submissions', function (q) {
    return q.eq('data->>paper_submission_id', parentId)
  }).catch(function () {
    return []
  })
  const childRows = (Array.isArray(children) ? children : []).filter(function (childRow) {
    const cd = isPlainObject(childRow && childRow.data) ? childRow.data : {}
    return cd.is_deleted !== true
  })
  const childIds = childRows.map(function (childRow) { return String(childRow.id || '') }).filter(Boolean)
  const markDeleted = async function (logical, id, extra) {
    const patched = await patchData(logical, id, function (data) {
      return Object.assign({}, data, { is_deleted: true, deleted_at: at, deleted_by: actor.uid }, extra || {})
    }).catch(function () {
      return null
    })
    return Boolean(patched && patched.ok !== false)
  }
  let removedChildren = 0
  for (let i = 0; i < childIds.length; i += 1) {
    // 软删除逐题子提交（连同其上的 OCR 转写 answer_text、作答文本与批改状态一并作废）
    if (
      await markDeleted('submissions', childIds[i], {
        deleted_reason: 'admin_clear_paper_slices',
        answer_text: '',
        answer_length: 0
      })
    ) {
      removedChildren += 1
    } else {
      return fail('PAPER_DELETE_FAILED', '清理逐题切片提交失败，请重试', { submission_id: parentId })
    }
  }
  // 只删除派生切片页（page_role=derived）；学员上传的原图页（page_role=source）保留
  let removedPages = 0
  const allPages = await queryAll('submission_pages', function (q) {
    return q.eq('data->>paper_submission_id', parentId)
  }).catch(function () {
    return []
  })
  const derivedPages = (Array.isArray(allPages) ? allPages : []).filter(function (page) {
    const pd = isPlainObject(page && page.data) ? page.data : {}
    if (pd.is_deleted === true) return false
    if (pd.page_role === paperSubmissionLib.PAPER_PAGE_ROLE_DERIVED) return true
    return childIds.indexOf(String(pd.submission_id || '')) !== -1
  })
  for (let k = 0; k < derivedPages.length; k += 1) {
    const page = derivedPages[k]
    if (await markDeleted('submission_pages', page.id, { deleted_reason: 'admin_clear_paper_slices' })) removedPages += 1
    else return fail('PAPER_DELETE_FAILED', '清理切片图片失败，请重试', { submission_id: parentId })
  }
  // 审核记录随切片一起作废（保留原图与父提交）
  let removedReviews = 0
  for (let i = 0; i < childIds.length; i += 1) {
    const reviews = await query('reviews', function (q) {
      return q.eq('data->>submission_id', childIds[i]).limit(50)
    }).catch(function () {
      return []
    })
    for (let k = 0; k < reviews.length; k += 1) {
      const review = reviews[k]
      const rd = isPlainObject(review && review.data) ? review.data : {}
      if (rd.is_deleted === true) continue
      if (await markDeleted('reviews', review.id, { deleted_reason: 'admin_clear_paper_slices' })) removedReviews += 1
    }
  }
  // 父提交保留：清空切分结果与 OCR 文本相关字段，回到「待后台处理」状态以便按新规则重新切分
  const sourceCount = (Array.isArray(allPages) ? allPages : []).filter(function (page) {
    const pd = isPlainObject(page && page.data) ? page.data : {}
    return pd.is_deleted !== true && pd.page_role !== paperSubmissionLib.PAPER_PAGE_ROLE_DERIVED &&
      String(pd.submission_id || '') === parentId
  }).length
  const resetParent = await patchData('submissions', parentId, function (data) {
    const next = Object.assign({}, data, {
      split_done: false,
      queue_active: true,
      child_submission_ids: [],
      question_splits: [],
      page_assignments: [],
      answer_text: '',
      answer_length: 0,
      final_score: null,
      final_max_score: null,
      paper_reviewed_count: 0,
      paper_all_reviewed: false,
      state: 'queued_initial',
      auto_processing: {
        status: 'queued',
        queued_at: at,
        updated_at: at,
        total_pages: Number(sourceCount) || Number(data.page_count) || 0,
        done_pages: 0,
        attempts: 0,
        note: '管理员清理切片与 OCR 文字：保留原图，按新规则重新判方向并切分'
      }
    })
    delete next.is_deleted
    delete next.deleted_at
    delete next.deleted_by
    return next
  }).catch(function () {
    return null
  })
  if (!resetParent || resetParent.ok === false) {
    return fail('PAPER_DELETE_FAILED', '重置整卷切分状态失败，请重试', { submission_id: parentId })
  }
  // 触发后台重新切分（不删除原图；只重新判方向/识别题目并切分）：
  // 发完即返回（background），不等整批视觉识别跑完，避免「删除切片并重切」按钮卡 40s+ 或前端超时。
  const reprocess = await fireStudentPaperInternal(
    'paper.processing.kick',
    { paper_submission_id: parentId, reset_attempts: true, resplit: true },
    parentId,
    2000
  ).catch(function () {
    return null
  })
  await writeAudit(actor, 'paper.submission.delete', {
    submission_id: parentId,
    paper_id: asString(parentData.paper_id, ''),
    student_uid: asString(parentData.student_uid, ''),
    kept_source_pages: sourceCount,
    removed_children: removedChildren,
    removed_pages: removedPages,
    removed_reviews: removedReviews,
    reprocess_started: Boolean(reprocess),
    reprocess_done: Boolean(reprocess && reprocess.done === true)
  })
  return ok({
    submission_id: parentId,
    deleted: false,
    cleared_slices: true,
    kept_source_pages: sourceCount,
    removed_children: removedChildren,
    removed_pages: removedPages,
    removed_reviews: removedReviews,
    reprocess_started: Boolean(reprocess),
    reprocess_done: Boolean(reprocess && reprocess.done === true)
  })
}

/**
 * 管理员：恢复被「旧版删除整卷提交」误删的整卷提交（is_deleted 仅软删标记，未物理删除）。
 * 旧版 v0.1.198 的删除会软删父提交、来源原图页、子提交与审核记录；本接口按 deleted_reason
 * 'admin_delete_paper_submission' 找回整卷父提交与来源原图页，清空软删标记并重新进入后台切分；
 * 旧的子提交/派生切片/审核记录保持作废（避免与新切分生成的子提交重复）。
 * 不传 submission_id 时恢复全部该类误删记录；重复调用幂等。
 */
async function handlePaperSubmissionRestore(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN])
  const actor = auth.actor
  const rawId = asString(payload && (payload.submission_id || payload.paper_submission_id), '').trim()
  const at = nowIso()
  const deleted = await queryAll('submissions', function (q) {
    return q.eq('data->>deleted_reason', 'admin_delete_paper_submission')
  }).catch(function () {
    return []
  })
  let targets = (Array.isArray(deleted) ? deleted : []).filter(function (row) {
    const d = isPlainObject(row && row.data) ? row.data : {}
    return d.is_deleted === true && paperSubmissionLib.isPaperSubmissionData(d)
  })
  if (rawId) {
    targets = targets.filter(function (row) {
      return String(row.id || '') === rawId || String((row.data && row.data.id) || '') === rawId
    })
    if (!targets.length) {
      const existing = await getById('submissions', rawId)
      const existingData = isPlainObject(existing && existing.data) ? existing.data : {}
      if (!existing) return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: rawId })
      if (existingData.is_deleted !== true) {
        return ok({ submission_id: rawId, restored: false, already: true, restored_pages: 0, reprocess_started: false })
      }
      if (existingData.deleted_reason !== 'admin_delete_paper_submission') {
        return fail('SUBMISSION_NOT_RESTORABLE', '该提交不是被旧版管理员删除整卷误删的记录，无法恢复', { submission_id: rawId })
      }
      if (!paperSubmissionLib.isPaperSubmissionData(existingData)) {
        return fail('NOT_PAPER_SUBMISSION', '只能恢复整卷提交（不是逐题切片）', { submission_id: rawId })
      }
      targets = [existing]
    }
  }
  const clearDeleted = async function (logical, id) {
    const patched = await patchData(logical, id, function (data) {
      const next = Object.assign({}, data)
      delete next.is_deleted
      delete next.deleted_at
      delete next.deleted_by
      delete next.deleted_reason
      delete next.deleted_by_role
      return next
    }).catch(function () {
      return null
    })
    return Boolean(patched && patched.ok !== false)
  }
  const restored = []
  let restoredPages = 0
  for (let i = 0; i < targets.length; i += 1) {
    const row = targets[i]
    const parentId = String(row.id || '')
    if (!parentId) continue
    const restoredParent = await patchData('submissions', parentId, function (data) {
      const next = Object.assign({}, data)
      delete next.is_deleted
      delete next.deleted_at
      delete next.deleted_by
      delete next.deleted_reason
      delete next.deleted_by_role
      next.split_done = false
      next.queue_active = true
      next.child_submission_ids = []
      next.question_splits = []
      next.page_assignments = []
      next.answer_text = ''
      next.answer_length = 0
      next.final_score = null
      next.final_max_score = null
      next.paper_reviewed_count = 0
      next.paper_all_reviewed = false
      next.state = 'queued_initial'
      next.auto_processing = {
        status: 'queued',
        queued_at: at,
        updated_at: at,
        total_pages: Number(data.page_count) || 0,
        done_pages: 0,
        attempts: 0,
        note: '管理员恢复误删的整卷提交：保留原图，重新判方向并切分'
      }
      return next
    }).catch(function () {
      return null
    })
    if (!restoredParent || restoredParent.ok === false) {
      return fail('PAPER_RESTORE_FAILED', '恢复整卷提交失败，请重试', { submission_id: parentId })
    }
    // 恢复该整卷父提交下被软删的来源原图页（划分子提交的派生页保持作废）
    const pages = await queryAll('submission_pages', function (q) {
      return q.eq('data->>submission_id', parentId)
    }).catch(function () {
      return []
    })
    let pagesOk = 0
    const livePages = (Array.isArray(pages) ? pages : []).filter(function (page) {
      const pd = isPlainObject(page && page.data) ? page.data : {}
      if (pd.is_deleted !== true) return true
      return pd.deleted_reason === 'admin_delete_paper_submission' && pd.page_role !== paperSubmissionLib.PAPER_PAGE_ROLE_DERIVED
    })
    for (let k = 0; k < livePages.length; k += 1) {
      const page = livePages[k]
      const pd = isPlainObject(page && page.data) ? page.data : {}
      if (pd.is_deleted === true) {
        if (await clearDeleted('submission_pages', page.id)) {
          pagesOk += 1
          restoredPages += 1
        }
      }
    }
    const reprocess = await fireStudentPaperInternal(
      'paper.processing.kick',
      { paper_submission_id: parentId, reset_attempts: true, resplit: true },
      parentId,
      2000
    ).catch(function () {
      return null
    })
    restored.push({
      submission_id: parentId,
      restored: true,
      restored_pages: pagesOk,
      reprocess_started: Boolean(reprocess),
      reprocess_done: Boolean(reprocess && reprocess.done === true)
    })
    await writeAudit(actor, 'paper.submission.restore', {
      submission_id: parentId,
      paper_id: asString((row.data && row.data.paper_id) || '', ''),
      student_uid: asString((row.data && row.data.student_uid) || '', ''),
      restored_pages: pagesOk,
      reprocess_started: Boolean(reprocess),
      reprocess_done: Boolean(reprocess && reprocess.done === true)
    })
  }
  if (rawId && restored.length) {
    const first = restored[0]
    return ok(Object.assign({ restored_total: restored.length, restored_pages: restoredPages, items: restored }, first))
  }
  return ok({ restored_total: restored.length, restored_pages: restoredPages, items: restored })
}

/** 心跳节流配置：app_config 的一行（全局共享），20 秒内只认真执行一次 */
const PAPER_TICK_THROTTLE_CONFIG_ID = 'paper.processing.tick.throttle'
const PAPER_TICK_THROTTLE_MS = 20000

/** 读共享节流时间戳（毫秒）；失败返回 0（不节流，宁可多跑一次） */
async function readPaperTickLastAt() {
  try {
    const rows = await query('app_config', function (q) {
      return q.eq('id', PAPER_TICK_THROTTLE_CONFIG_ID).limit(1)
    })
    const data = rows.length && isPlainObject(rows[0].data) ? rows[0].data : {}
    return Number(data.last_at) || 0
  } catch (error) {
    return 0
  }
}

/**
 * 写共享节流时间戳。
 * 用 id 做主键 upsert：第一次没有行时写入，以后更新同一行；
 * 并发场景两方同时写也只影响一次节流判定，不会产生重复处理（worker 本身有租约）。
 */
async function writePaperTickLastAt(at) {
  try {
    await rdb()
      .from(tableOf('app_config'))
      .upsert(
        {
          id: PAPER_TICK_THROTTLE_CONFIG_ID,
          owner_id: '__mcp_system__',
          data: { kind: 'paper.processing.tick', last_at: at },
          created_at: nowIso(),
          updated_at: nowIso()
        },
        { onConflict: 'id' }
      )
  } catch (error) {
    /* 节流写失败不影响本次执行 */
  }
}

/**
 * 方案 A · 在线页面心跳推进队列（教师/管理员页面可见时每 45~60 秒调用一次）。
 *
 * 云应用发布通道不允许源码声明定时触发器（cloudbaserc.json 的 triggers 会被平台校验拒绝），
 * 所以用「有人开着页面」来等价地补上「定时巡检」：只要教师/管理员有页面在前台，
 * 队列就按接近每分钟的节奏自动往前跑；没人开页面时不会空耗资源。
 *
 * 流程：
 * 1. 先数有没有待处理整卷（countPendingPaperQueue）；没有就直接返回，不碰 worker；
 * 2. 读共享节流（app_config 一行）：20 秒内已被别的页面/心跳推进过，直接返回 throttled；
 * 3. 有积压且未节流：写节流时间戳 → 调现有 kickStudentPaperQueue(≤12s)（内部已签名，复用同一套 worker + 租约）。
 */
async function handlePaperProcessingTick(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const role = auth.role
  const startedAt = Date.now()
  const now = startedAt
  // 1. 无积压直接返回
  let pending = 0
  try {
    pending = typeof countPendingPaperQueue === 'function' ? await countPendingPaperQueue() : 0
  } catch (error) {
    pending = 0
  }
  if (!pending) {
    return ok({
      role: role,
      pending: 0,
      throttled: false,
      started: false,
      wait_ms: 0,
      elapsed_ms: Date.now() - startedAt
    })
  }
  // 2. 共享节流（20s 内只认真执行一次）
  const lastAt = await readPaperTickLastAt()
  if (lastAt && now - lastAt < PAPER_TICK_THROTTLE_MS) {
    return ok({
      role: role,
      pending: pending,
      throttled: true,
      started: false,
      last_at: lastAt,
      wait_ms: 0,
      elapsed_ms: Date.now() - startedAt
    })
  }
  // 3. 写入节流时间戳后触发一段队列（background：发完即返回，不等整批跑完，心跳请求不再被拖住）
  await writePaperTickLastAt(now)
  const waitMs = Math.min(Math.max(Number(payload && payload.wait_ms) || 12000, 5000), 20000)
  let result = null
  try {
    result = await fireStudentPaperQueue(1500)
  } catch (error) {
    result = null
  }
  return ok({
    role: role,
    pending: pending,
    throttled: false,
    started: Boolean(result && result.ok !== false),
    wait_ms: waitMs,
    processed: result ? Number(result.processed) || 0 : 0,
    failed: result ? Number(result.failed) || 0 : 0,
    pending_after: result && result.pending !== undefined ? result.pending : null,
    elapsed_ms: Date.now() - startedAt
  })
}

/** 管理端/老师端：查看整卷后台处理失败列表（仅员工） */
async function handlePaperProcessingIssues(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const role = auth.role
  const ctx = { role: role, kind: 'staff', actor: actor, actor_uid: actor.uid, uid: actor.uid }
  const scope = await visibleClassIdsFor(ctx)
  const failures = await collectPaperProcessingFailures(scope)
  return ok({
    role: role,
    failures: failures,
    total: failures.length,
    scope_enforced: Boolean(scope && scope.enforced),
    generated_at: nowIso()
  })
}

/** 管理端/老师端：重试整卷后台处理（重置失败次数并由服务端重新推进一段） */
async function handlePaperProcessingRetry(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const role = auth.role
  const submissionId = asString(payload && payload.submission_id, '').trim()
  const resplit = Boolean(payload && payload.resplit === true)
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  const row = await getById('submissions', submissionId)
  if (!row) return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  const d = isPlainObject(row.data) ? row.data : {}
  if (d.is_deleted === true || !paperSubmissionLib.isPaperSubmissionData(d)) {
    return fail('NOT_PAPER_SUBMISSION', '该提交不是整卷提交', { submission_id: submissionId })
  }
  if (d.split_done === true && !resplit) {
    return ok({ submission_id: submissionId, started: false, done: true, state: asString(d.state, '') })
  }
  if (asString(d.state, '') !== 'queued_initial') {
    return fail('SUBMISSION_NOT_SUBMITTED', '该整卷尚未提交，无法后台处理', {
      submission_id: submissionId,
      state: asString(d.state, '')
    })
  }
  const classId = asString(d.class_id, '').trim()
  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)
  // 发完即返回（background）：重试/重新切分接口不再等整批视觉识别，页面立即进入「正在后台处理」提示。
  const retried = await fireStudentPaperInternal(
    'paper.processing.kick',
    { paper_submission_id: submissionId, reset_attempts: true, resplit: resplit },
    submissionId,
    2000
  )
  if (!retried) {
    return fail('PAPER_RETRY_FAILED', '无法连接后台处理服务，请稍后重试', { submission_id: submissionId })
  }
  if (retried.ok === false) {
    return fail(asString(retried.code, '') || 'PAPER_RETRY_FAILED', asString(retried.error, '') || '后台处理失败，请稍后重试', {
      submission_id: submissionId,
      detail: retried.detail || null
    })
  }
  await writeAudit(actor, resplit ? 'paper.processing.resplit' : 'paper.processing.retry', {
    submission_id: submissionId,
    paper_id: asString(d.paper_id, ''),
    result_done: retried.done === true,
    result_error: asString(retried.error, '').slice(0, 120)
  })
  return ok(
    Object.assign({ submission_id: submissionId, started: true, retried: true, resplit: resplit }, retried, {
      submission_id: submissionId,
      started: true,
      retried: true,
      resplit: resplit
    })
  )
}

/**
 * 收集整卷后台处理失败记录（管理员看全部；老师按 teacher_scopes 范围过滤）。
 * 失败状态落在父提交 data.auto_processing（status='failed'），供管理端/老师端提示与重试。
 */
async function collectPaperProcessingFailures(scope) {
  const rows = await queryAll('submissions').catch(function () {
    return []
  })
  const list = []
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    const d = isPlainObject(row && row.data) ? row.data : {}
    if (d.is_deleted === true) continue
    if (!paperSubmissionLib.isPaperSubmissionData(d)) continue
    if (asString(d.state, '') !== 'queued_initial' || d.split_done === true) continue
    const auto = isPlainObject(d.auto_processing) ? d.auto_processing : {}
    if (asString(auto.status, '') !== 'failed') continue
    const classId = asString(d.class_id, '').trim()
    if (scope && Array.isArray(scope.classIds) && scope.enforced && scope.classIds.indexOf(classId) === -1) continue
    list.push({
      submission_id: row.id,
      paper_id: asString(d.paper_id, ''),
      paper_title: asString(d.paper_title, ''),
      student_uid: asString(d.student_uid, ''),
      student_name: asString(d.student_name, ''),
      student_no: asString(d.student_no, ''),
      class_id: classId,
      page_count: Number(auto.total_pages) || Number(d.page_count) || 0,
      done_pages: Number(auto.done_pages) || 0,
      error: asString(auto.error, '') || '后台处理失败',
      attempts: Number(auto.attempts) || 0,
      failed_at: asString(auto.failed_at || auto.updated_at, ''),
      submitted_at: asString(d.submitted_at, '')
    })
  }
  list.sort(function (a, b) {
    return String(b.failed_at || '').localeCompare(String(a.failed_at || ''))
  })
  return list
}

/**
 * 定时触发器（cloudbaserc.json 的 api.triggers[].type=timer，每 60s 一次）：
 * 让整卷后台处理队列在没有学员/老师访问时也能自己往前走——并行发多个 paper.processing.queue 调用，
 * 让平台按并发起多个 student-api 实例（实例之间靠 paperBgLeaseFresh 租约去重，同一实例由 workerRunning 跳过）。
 * 不经过 HANDLERS 表：定时事件没有 action，由 index.js 的 main 识别后直接调用本函数。
 */
async function handlePaperProcessingQueueTick(payload) {
  const fans = Math.min(Math.max(Number(payload && payload.fanout) || 4, 1), 5)
  const waitMs = Math.min(Math.max(Number(payload && payload.wait_ms) || 20000, 5000), 25000)
  const startedAt = Date.now()
  const calls = []
  for (let i = 0; i < fans; i += 1) {
    calls.push(
      kickStudentPaperQueue(waitMs).catch(function () {
        return null
      })
    )
  }
  const results = await Promise.all(calls)
  const okCount = results.filter(function (r) {
    return r && r.ok !== false
  }).length
  return ok({
    fanout: fans,
    wait_ms: waitMs,
    started: okCount,
    results: results.map(function (r) {
      if (!r) return null
      return { ok: r.ok !== false, processed: Number(r.processed) || 0, failed: Number(r.failed) || 0, pending: r.pending === undefined ? null : r.pending }
    }),
    elapsed_ms: Date.now() - startedAt
  })
}

  return {
    handlePaperSubmissionGet,
    handlePaperSliceReorder,
    handlePaperSubmissionDelete,
    handlePaperSubmissionRestore,
    handlePaperProcessingIssues,
    handlePaperProcessingRetry,
    collectPaperProcessingFailures,
    handlePaperProcessingTick,
    handlePaperProcessingQueueTick
  }
}

module.exports = { createSubmissionHandlers }
