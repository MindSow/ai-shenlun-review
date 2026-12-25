'use strict'

/**
 * functions/api/handlers/paper/crud.js
 *
 * 试卷 CRUD：列表/详情/新建/更新/软删除/回收站/恢复/彻底删除（自 handlers/paper.js 拆出，只搬不改）。
 */

function createCrudHandlers(deps, siblings) {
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
  const { buildQuestionStats, draftIsPending, draftIssueReport } = siblings || {}


async function handlePaperList(payload) {
  await requireIdentity()
  const allPapers = await queryAll('papers')
  // 软删除的试卷不再出现在题库列表（数据行保留，历史可审计）；先过滤再排序截断，避免历史软删试卷占满名额
  const rows = allPapers
    .filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return d.is_deleted !== true
    })
    .sort(function (a, b) {
      const ta = String(a.created_at || '')
      const tb = String(b.created_at || '')
      if (ta !== tb) return ta < tb ? 1 : -1
      return String(b.id || '').localeCompare(String(a.id || ''))
    })
    .slice(0, MAX_LIMIT)

  const questionRows = await queryAll('questions').catch(function () {
    return []
  })
  const stats = await buildQuestionStats()

  const byPaper = {}
  let unfiledCount = 0
  let unfiledBound = 0
  for (let i = 0; i < questionRows.length; i += 1) {
    const d = isPlainObject(questionRows[i].data) ? questionRows[i].data : {}
    if (d.is_deleted === true) continue
    const pid = asString(d.paper_id, '').trim()
    const pending = draftIsPending(d)
    // 草稿题（清洗导入未就绪）不计入正式题目数/已绑定数，单独统计为 pending_question_count
    const bound =
      !pending && Boolean(asString(d.rubric_id, '').trim()) && d.rubric_version !== undefined && d.rubric_version !== null
    // buildQuestionStats 按题目 id 汇总；试卷维度要把本卷各题的「已发班级数」合并
    const qStats = stats[questionRows[i].id] || { published_class_count: 0 }
    if (!pid) {
      unfiledCount += 1
      if (bound) unfiledBound += 1
      continue
    }
    if (!byPaper[pid]) {
      byPaper[pid] = { question_count: 0, pending_question_count: 0, rubric_bound_count: 0, published_class_count: 0 }
    }
    if (pending) {
      byPaper[pid].pending_question_count += 1
      continue
    }
    byPaper[pid].question_count += 1
    if (bound) byPaper[pid].rubric_bound_count += 1
    byPaper[pid].published_class_count += qStats.published_class_count || 0
  }

  const items = rows.map(function (row) {
    const p = projectPaper(row)
    const counts = byPaper[row.id] || {
      question_count: 0,
      pending_question_count: 0,
      rubric_bound_count: 0,
      published_class_count: 0
    }
    return Object.assign({}, p, {
      question_count: counts.question_count,
      pending_question_count: counts.pending_question_count,
      rubric_bound_count: counts.rubric_bound_count,
      published_class_count: counts.published_class_count
    })
  })

  // 历史遗留：早期建的题没有 paper_id，用虚拟试卷露出，避免数据不可见
  if (unfiledCount > 0) {
    items.push({
      _id: '',
      id: '',
      paper_id: '',
      title: '未归入试卷的题目',
      virtual: true,
      question_count: unfiledCount,
      rubric_bound_count: unfiledBound,
      published_class_count: 0
    })
  }

  return ok({ items: items, total: items.length })
}

async function handlePaperGet(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  // 草稿题（清洗导入未就绪）只给管理员/老师看；学员不能看到未入库题目
  const canSeePending = role === ROLES.ADMIN || role === ROLES.TEACHER
  const paperId = asString(payload.paper_id, '').trim()
  const paperRow = paperId ? await getById('papers', paperId) : null
  if (paperId && !paperRow) {
    return fail('PAPER_NOT_FOUND', '试卷不存在', { paper_id: paperId })
  }
  if (paperRow && isPlainObject(paperRow.data) && paperRow.data.is_deleted === true) {
    return fail('PAPER_NOT_FOUND', '试卷已删除', { paper_id: paperId })
  }

  let questionRows = []
  if (paperId) {
    questionRows = await query('questions', function (q) {
      return q.eq('data->>paper_id', paperId).limit(MAX_LIMIT)
    }).catch(function () {
      return []
    })
    questionRows = questionRows.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return d.is_deleted !== true
    })
  } else if (payload.unfiled === true) {
    const all = await query('questions', function (q) {
      return q.limit(MAX_LIMIT)
    }).catch(function () {
      return []
    })
    questionRows = all.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return !asString(d.paper_id, '').trim()
    })
  } else {
    return fail('BAD_ARGUMENT', '缺少 paper_id')
  }
  if (!canSeePending) {
    questionRows = questionRows.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return !draftIsPending(d)
    })
  }

  const ordered = sortQuestionsByNo(questionRows)
  const stats = await buildQuestionStats()
  const rubricIds = []
  for (let i = 0; i < ordered.length; i += 1) {
    const d = isPlainObject(ordered[i].data) ? ordered[i].data : {}
    const rid = asString(d.rubric_id, '').trim()
    if (rid && d.rubric_version !== undefined && d.rubric_version !== null) {
      rubricIds.push(rid + '@v' + d.rubric_version)
    }
  }
  const rubricMapRaw = await getManyByIds('rubrics', rubricIds)
  const rubricMap = {}
  Object.keys(rubricMapRaw || {}).forEach(function (key) {
    if (!isPurgedRubricRow(rubricMapRaw[key])) rubricMap[key] = rubricMapRaw[key]
  })

  const questions = ordered.map(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    const pending = draftIsPending(d)
    const rid = pending ? '' : asString(d.rubric_id, '').trim()
    const rv = pending ? null : d.rubric_version
    const key = rid + '@v' + rv
    const rubricRow = rid ? rubricMap[key] : null
    const s = stats[row.id] || { published_class_count: 0, submission_count: 0, pending_review_count: 0 }
    const draftReport = pending ? draftIssueReport(d) : null
    return Object.assign({}, d, {
      _id: row.id,
      id: row.id,
      created_at: row.created_at,
      updated_at: row.updated_at,
      pending_import: pending,
      pending_issues: draftReport ? draftReport.issues : [],
      pending_can_force: draftReport ? draftReport.canForce : false,
      pending_saved_at: pending ? asString(d.pending_saved_at, '') : '',
      published_class_count: s.published_class_count,
      submission_count: s.submission_count,
      pending_review_count: s.pending_review_count,
      rubric_bound: Boolean(rid) && rv !== undefined && rv !== null && rv !== '',
      rubric_exists: Boolean(rubricRow),
      rubric_total_score: rubricRow ? toScore((rubricRow.data || {}).total_score) : null
    })
  })
  if (!canSeePending) {
    for (let i = 0; i < questions.length; i += 1) {
      questions[i] = stripTeacherOnlyFields(questions[i])
    }
  }
  const liveQuestions = questions.filter(function (q) { return !q.pending_import })

  return ok({
    item: paperRow ? projectPaper(paperRow) : null,
    questions: questions,
    pending_count: questions.length - liveQuestions.length,
    total_score: liveQuestions.reduce(function (sum, q) {
      return sum + (toScore(q.total_score) || 0)
    }, 0)
  })
}

async function handlePaperCreate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可新建试卷', { caller_role: role || '(未登记)' })
  }

  const title = asString(payload.title, '').trim()
  if (!title) return fail('BAD_ARGUMENT', '试卷名称不能为空', { field: 'title' })
  if (title.length > 1000) return fail('BAD_ARGUMENT', '试卷名称过长（上限 1000 字）')

  const materialText = asString(payload.material_text, '').trim()
  if (materialText.length > 2000000) {
    return fail('BAD_ARGUMENT', '给定资料过长（上限 2000000 字）', { length: materialText.length })
  }

  const at = nowIso()
  const record = await insertRow('papers', actor.uid, {
    title: title,
    year: asString(payload.year, '').trim(),
    province: asString(payload.province, '').trim(),
    exam_type: asString(payload.exam_type, '').trim(),
    source: asString(payload.source, '').trim(),
    material_text: materialText,
    created_by: actor.uid,
    revision: 1,
    created_at: at
  })

  await writeAudit(actor, 'paper.create', { paper_id: record.id, title: title })

  return ok(projectPaper(record))
}

async function handlePaperUpdate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可修改试卷', { caller_role: role || '(未登记)' })
  }

  const paperId = asString(payload.paper_id, '').trim()
  if (!paperId) return fail('BAD_ARGUMENT', '缺少 paper_id')
  const existing = await getById('papers', paperId)
  if (!existing) return fail('PAPER_NOT_FOUND', '试卷不存在', { paper_id: paperId })
  const prev = isPlainObject(existing.data) ? existing.data : {}

  const title = payload.title === undefined ? asString(prev.title, '') : asString(payload.title, '').trim()
  if (!title) return fail('BAD_ARGUMENT', '试卷名称不能为空', { field: 'title' })
  if (title.length > 1000) return fail('BAD_ARGUMENT', '试卷名称过长（上限 1000 字）')

  const materialText =
    payload.material_text === undefined ? asString(prev.material_text, '') : asString(payload.material_text, '').trim()
  if (materialText.length > 2000000) {
    return fail('BAD_ARGUMENT', '给定资料过长（上限 2000000 字）', { length: materialText.length })
  }

  const at = nowIso()
  const patched = await patchData('papers', paperId, function (data) {
    data.title = title
    data.year = payload.year === undefined ? asString(prev.year, '') : asString(payload.year, '').trim()
    data.province =
      payload.province === undefined ? asString(prev.province, '') : asString(payload.province, '').trim()
    data.exam_type =
      payload.exam_type === undefined ? asString(prev.exam_type, '') : asString(payload.exam_type, '').trim()
    data.source = payload.source === undefined ? asString(prev.source, '') : asString(payload.source, '').trim()
    data.material_text = materialText
    data.updated_by = actor.uid
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })

  if (!patched.ok) {
    return fail(
      patched.reason === 'conflict' ? 'PAPER_UPDATE_CONFLICT' : 'PAPER_NOT_FOUND',
      patched.reason === 'conflict' ? '试卷已被其他操作修改，请刷新后重试' : '试卷不存在',
      { paper_id: paperId, reason: patched.reason }
    )
  }

  await writeAudit(actor, 'paper.update', {
    paper_id: paperId,
    title: title,
    material_changed: materialText !== asString(prev.material_text, '')
  })

  return ok(projectPaper(patched.row))
}

async function handlePaperDelete(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可删除试卷', { caller_role: role || '(未登记)' })
  }

  const paperId = asString(payload && payload.paper_id, '').trim()
  if (!paperId) return fail('BAD_ARGUMENT', '缺少 paper_id')

  const existing = await getById('papers', paperId)
  if (!existing) return fail('PAPER_NOT_FOUND', '试卷不存在', { paper_id: paperId })
  const prev = isPlainObject(existing.data) ? existing.data : {}
  if (prev.is_deleted === true) {
    return fail('PAPER_ALREADY_DELETED', '试卷已删除，无需重复删除', { paper_id: paperId })
  }

  let questionRows = []
  try {
    questionRows = await queryAll('questions', function (q) {
      return q.eq('data->>paper_id', paperId)
    })
  } catch (error) {
    return fail('DB_ERROR', (error && error.message) || '无法读取题目，已取消删除', { paper_id: paperId })
  }
  const liveQuestions = questionRows.filter(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return d.is_deleted !== true
  })
  const questionIds = liveQuestions.map(function (row) { return row.id })

  // 保护历史：已发布作业/已提交作答的题不能被软删除
  if (questionIds.length) {
    let blockedAssignments = 0
    try {
      blockedAssignments = await countRowsByQuestionIds('assignments', questionIds)
    } catch (error) {
      return fail('DB_ERROR', (error && error.message) || '无法检查作业引用，已取消删除', { paper_id: paperId })
    }
    if (blockedAssignments > 0) {
      return fail(
        'PAPER_HAS_ASSIGNMENTS',
        `这套试卷下有 ${blockedAssignments} 条已发布给班级的作业记录，不能删除（需保留历史提交与评分依据）`,
        { paper_id: paperId, assignments: blockedAssignments }
      )
    }

    let blockedSubmissions = 0
    try {
      blockedSubmissions = await countRowsByQuestionIds('submissions', questionIds)
    } catch (error) {
      return fail('DB_ERROR', (error && error.message) || '无法检查提交记录引用，已取消删除', { paper_id: paperId })
    }
    if (blockedSubmissions > 0) {
      return fail(
        'PAPER_HAS_SUBMISSIONS',
        `这套试卷下有 ${blockedSubmissions} 份学员提交记录，不能删除（需保留历史成绩）`,
        { paper_id: paperId, submissions: blockedSubmissions }
      )
    }
  }

  const at = nowIso()
  const paperPatched = await patchData('papers', paperId, function (data) {
    data.is_deleted = true
    data.deleted_at = at
    data.deleted_by = actor.uid
    data.updated_by = actor.uid
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })
  if (!paperPatched.ok) {
    return fail(
      paperPatched.reason === 'conflict' ? 'PAPER_DELETE_CONFLICT' : 'PAPER_NOT_FOUND',
      paperPatched.reason === 'conflict' ? '试卷已被其他操作修改，请刷新后重试' : '试卷不存在',
      { paper_id: paperId, reason: paperPatched.reason }
    )
  }

  let deletedQuestions = 0
  const failedQuestions = []
  for (let i = 0; i < liveQuestions.length; i += 1) {
    const row = liveQuestions[i]
    try {
      const res = await patchData('questions', row.id, function (data) {
        data.is_deleted = true
        data.deleted_at = at
        data.deleted_by = actor.uid
        data.updated_by = actor.uid
        data.revision = (Number(data.revision) || 1) + 1
        return data
      })
      if (res && res.ok) deletedQuestions += 1
      else failedQuestions.push(row.id)
    } catch (error) {
      failedQuestions.push(row.id)
    }
  }

  const title = asString(prev.title, '')
  await writeAudit(actor, 'paper.delete', {
    paper_id: paperId,
    title: title,
    deleted_questions: deletedQuestions,
    failed_questions: failedQuestions.length
  })

  return ok({
    paper_id: paperId,
    title: title,
    deleted: true,
    deleted_questions: deletedQuestions,
    failed_questions: failedQuestions,
    deleted_at: at
  })
}

async function handlePaperRecycleList(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可查看回收站', { caller_role: role || '(未登记)' })
  }

  const paperRows = await query('papers', function (q) {
    return q.order('created_at', { ascending: false }).limit(MAX_LIMIT)
  })
  const deletedRows = paperRows.filter(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return d.is_deleted === true
  })
  if (!deletedRows.length) return ok({ items: [], total: 0 })

  const questionRows = await query('questions', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  const counts = {}
  const qidToPaper = {}
  deletedRows.forEach(function (row) {
    counts[row.id] = { question_count: 0, deleted_questions: 0, rubric_bound_count: 0 }
  })
  questionRows.forEach(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    const pid = asString(d.paper_id, '').trim()
    if (!counts[pid]) return
    counts[pid].question_count += 1
    if (d.is_deleted === true) counts[pid].deleted_questions += 1
    if (
      asString(d.rubric_id, '').trim() &&
      d.rubric_version !== undefined &&
      d.rubric_version !== null
    ) {
      counts[pid].rubric_bound_count += 1
    }
    qidToPaper[row.id] = pid
  })

  const assignmentCounts = {}
  const submissionCounts = {}
  deletedRows.forEach(function (row) {
    assignmentCounts[row.id] = 0
    submissionCounts[row.id] = 0
  })
  const assignmentRows = await query('assignments', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  assignmentRows.forEach(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    const pid = qidToPaper[asString(d.question_id, '').trim()]
    if (pid) assignmentCounts[pid] += 1
  })
  const submissionRows = await query('submissions', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  submissionRows.forEach(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    const pid = qidToPaper[asString(d.question_id, '').trim()]
    if (pid) submissionCounts[pid] += 1
  })

  const items = deletedRows
    .map(function (row) {
      const p = projectPaper(row)
      const data = isPlainObject(row.data) ? row.data : {}
      const c = counts[row.id] || { question_count: 0, deleted_questions: 0, rubric_bound_count: 0 }
      return Object.assign({}, p, {
        is_deleted: true,
        deleted_at: asString(data.deleted_at, ''),
        deleted_by: asString(data.deleted_by, ''),
        question_count: c.question_count,
        deleted_questions: c.deleted_questions,
        rubric_bound_count: c.rubric_bound_count,
        assignment_count: assignmentCounts[row.id] || 0,
        submission_count: submissionCounts[row.id] || 0
      })
    })
    .sort(function (a, b) {
      return String(b.deleted_at || '').localeCompare(String(a.deleted_at || ''))
    })

  return ok({ items: items, total: items.length })
}

async function handlePaperRestore(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可恢复试卷', { caller_role: role || '(未登记)' })
  }

  const paperId = asString(payload && payload.paper_id, '').trim()
  if (!paperId) return fail('BAD_ARGUMENT', '缺少 paper_id')

  const existing = await getById('papers', paperId)
  if (!existing) return fail('PAPER_NOT_FOUND', '试卷不存在', { paper_id: paperId })
  const prev = isPlainObject(existing.data) ? existing.data : {}
  if (prev.is_deleted !== true) {
    return fail('PAPER_NOT_DELETED', '试卷不在回收站，无需恢复', { paper_id: paperId })
  }

  const questionRows = await query('questions', function (q) {
    return q.eq('data->>paper_id', paperId).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  const deletedQuestions = questionRows.filter(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return d.is_deleted === true
  })

  const at = nowIso()
  const patched = await patchData('papers', paperId, function (data) {
    delete data.is_deleted
    delete data.deleted_at
    delete data.deleted_by
    data.restored_at = at
    data.restored_by = actor.uid
    data.updated_by = actor.uid
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })
  if (!patched.ok) {
    return fail(
      patched.reason === 'conflict' ? 'PAPER_RESTORE_CONFLICT' : 'PAPER_NOT_FOUND',
      patched.reason === 'conflict' ? '试卷已被其他操作修改，请刷新回收站后重试' : '试卷不存在',
      { paper_id: paperId, reason: patched.reason }
    )
  }

  let restoredQuestions = 0
  const failedQuestions = []
  for (let i = 0; i < deletedQuestions.length; i += 1) {
    const row = deletedQuestions[i]
    try {
      const res = await patchData('questions', row.id, function (data) {
        delete data.is_deleted
        delete data.deleted_at
        delete data.deleted_by
        data.updated_by = actor.uid
        data.revision = (Number(data.revision) || 1) + 1
        return data
      })
      if (res && res.ok) restoredQuestions += 1
      else failedQuestions.push(row.id)
    } catch (error) {
      failedQuestions.push(row.id)
    }
  }

  const title = asString(prev.title, '')
  await writeAudit(actor, 'paper.restore', {
    paper_id: paperId,
    title: title,
    restored_questions: restoredQuestions,
    failed_questions: failedQuestions.length
  })

  return ok({
    paper_id: paperId,
    title: title,
    restored: true,
    restored_questions: restoredQuestions,
    failed_questions: failedQuestions,
    restored_at: at
  })
}

async function handlePaperPurge(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可彻底删除试卷', { caller_role: role || '(未登记)' })
  }

  const paperId = asString(payload && payload.paper_id, '').trim()
  if (!paperId) return fail('BAD_ARGUMENT', '缺少 paper_id')

  const existing = await getById('papers', paperId)
  if (!existing) return fail('PAPER_NOT_FOUND', '试卷不存在', { paper_id: paperId })
  const prev = isPlainObject(existing.data) ? existing.data : {}
  if (prev.is_deleted !== true) {
    return fail('PAPER_NOT_IN_RECYCLE', '只能彻底删除回收站里的试卷；请先删除移入回收站', { paper_id: paperId })
  }

  let questionRows = []
  try {
    questionRows = await queryAll('questions', function (q) {
      return q.eq('data->>paper_id', paperId)
    })
  } catch (error) {
    return fail('DB_ERROR', (error && error.message) || '无法读取题目，已取消彻底删除', { paper_id: paperId })
  }
  const questionIds = questionRows.map(function (row) { return row.id })
  const questionIdSet = {}
  questionIds.forEach(function (id) { questionIdSet[id] = true })

  if (questionIds.length) {
    let blockedAssignments = 0
    try {
      blockedAssignments = await countRowsByQuestionIds('assignments', questionIds)
    } catch (error) {
      return fail('DB_ERROR', (error && error.message) || '无法检查作业引用，已取消彻底删除', { paper_id: paperId })
    }
    if (blockedAssignments > 0) {
      return fail(
        'PAPER_HAS_ASSIGNMENTS',
        `这套试卷下有 ${blockedAssignments} 条已发布给班级的作业记录，不能彻底删除（需保留历史提交与评分依据）`,
        { paper_id: paperId, assignments: blockedAssignments }
      )
    }

    let blockedSubmissions = 0
    try {
      blockedSubmissions = await countRowsByQuestionIds('submissions', questionIds)
    } catch (error) {
      return fail('DB_ERROR', (error && error.message) || '无法检查提交记录引用，已取消彻底删除', { paper_id: paperId })
    }
    if (blockedSubmissions > 0) {
      return fail(
        'PAPER_HAS_SUBMISSIONS',
        `这套试卷下有 ${blockedSubmissions} 份学员提交记录，不能彻底删除（需保留历史成绩）`,
        { paper_id: paperId, submissions: blockedSubmissions }
      )
    }
  }

  // 关联采分点：本卷题目绑定的 rubric_id + 以本卷 ID 派生的 RQ-xxxx-（未被其他题目引用的）记录
  const boundRubricIds = {}
  questionRows.forEach(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    const rid = asString(d.rubric_id, '').trim()
    if (rid) boundRubricIds[rid] = true
  })
  const referencedByOthers = {}
  try {
    const allQuestions = await queryAll('questions')
    allQuestions.forEach(function (row) {
      if (questionIdSet[row.id]) return
      const d = isPlainObject(row.data) ? row.data : {}
      const rid = asString(d.rubric_id, '').trim()
      if (rid) referencedByOthers[rid] = true
    })
  } catch (error) {
    return fail('DB_ERROR', (error && error.message) || '无法检查采分点引用，已取消彻底删除', { paper_id: paperId })
  }
  const rubricPrefix = 'RQ-' + String(paperId).slice(0, 8) + '-'
  let rubricRows = []
  try {
    // 只读取与本卷题目绑定 / 本卷前缀的采分点，避免全表 limit 漏掉目标行
    const candidate = {}
    Object.keys(boundRubricIds).forEach(function (rid) { candidate[rid] = true })
    const allRubrics = await queryAll('rubrics')
    rubricRows = allRubrics.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      const rid = asString(d.rubric_id, '').trim()
      if (!rid || d.purged === true) return false
      return (candidate[rid] || rid.indexOf(rubricPrefix) === 0) && !referencedByOthers[rid]
    })
  } catch (error) {
    return fail('DB_ERROR', (error && error.message) || '无法读取采分点，已取消彻底删除', { paper_id: paperId })
  }

  const purgedAt = nowIso()
  let deletedQuestions = 0
  let deletedRubrics = 0
  try {
    // 1) 采分点先打不可逆墓碑（保留版本账本，禁止同版本重新导入），不物理删除
    for (let i = 0; i < rubricRows.length; i += 1) {
      const res = await patchData('rubrics', rubricRows[i].id, function (data) {
        data.purged = true
        data.purged_at = purgedAt
        data.purged_by = actor.uid
        return data
      })
      if (!res.ok) throw new AppError('PAPER_PURGE_FAILED', '采分点墓碑写入冲突，请刷新后重试')
      deletedRubrics += 1
    }
    // 2) 删除题目并核对数量（缺失则中止，不删试卷，便于重试）
    deletedQuestions = await deleteRowsByIds('questions', questionIds)
    if (deletedQuestions !== questionIds.length) {
      throw new AppError('PAPER_PURGE_FAILED', '题目删除数量不一致，已保留试卷记录，请刷新回收站后重试', {
        paper_id: paperId,
        expected_questions: questionIds.length,
        deleted_questions: deletedQuestions
      })
    }
    // 3) 最后删除试卷记录；前面失败时试卷仍在回收站，可幂等重试
    const deletedPapers = await deleteRowsByIds('papers', [paperId])
    if (deletedPapers < 1) {
      throw new AppError('PAPER_PURGE_FAILED', '未能彻底删除试卷（可能权限不足或记录已变化），请刷新回收站后重试', {
        paper_id: paperId,
        deleted_questions: deletedQuestions,
        deleted_rubrics: deletedRubrics
      })
    }
  } catch (error) {
    const code = error && error.code === 'PAPER_PURGE_FAILED' ? error.code : 'PAPER_PURGE_FAILED'
    return fail(
      code,
      (error && error.message) || '彻底删除失败，请稍后重试',
      Object.assign({ paper_id: paperId }, (error && error.detail) || {})
    )
  }
  const title = asString(prev.title, '')
  await writeAudit(actor, 'paper.purge', {
    paper_id: paperId,
    title: title,
    deleted_questions: deletedQuestions,
    deleted_rubrics: deletedRubrics
  })
  return ok({
    paper_id: paperId,
    title: title,
    purged: true,
    deleted_questions: deletedQuestions,
    deleted_rubrics: deletedRubrics
  })
}

  return {
    handlePaperList,
    handlePaperGet,
    handlePaperCreate,
    handlePaperUpdate,
    handlePaperDelete,
    handlePaperRecycleList,
    handlePaperRestore,
    handlePaperPurge
  }
}

module.exports = { createCrudHandlers }
