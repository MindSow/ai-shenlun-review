'use strict'

/**
 * 试卷/题目/作业/批阅数据包 handler 组（薄 handler，自 functions/api/index.js 抽出）：
 * 试卷列表/详情/新建/更新/软删除/回收站/恢复/彻底删除；题目草稿保存/定稿/新建/更新/列表/
 * 详情与统计；作业读取/新建/按试卷整套发布/列表；提交可读标签补全、整卷批阅数据包、
 * 整卷父提交汇总、差异计算与学员/老师/管理员统计聚合。
 *
 * 领域纯逻辑（试卷规则/草稿校验/发布合并/整卷投影/报告排序/审计）在 shared/backend 与
 * modules 门面；本模块只编排鉴权、班级范围、读写、乐观锁、快照冻结与审计写入。
 * 依赖由入口在加载时注入（DB 原语、鉴权、审计、共享内核门面与模型调用），
 * 模块自身不持有连接或密钥。action 名、返回信封与错误码不变。
 */
function createPaperHandlers(deps) {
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

function draftRound3(value) {
  return rubricDraft.draftRound3(value)
}

function draftRuleFromRaw(raw) {
  return rubricDraft.draftRuleFromRaw(raw)
}

function sanitizeDraftRubric(raw) {
  return rubricDraft.sanitizeDraftRubric(raw)
}

function draftIsPending(data) {
  return rubricDraft.draftIsPending(data)
}

function draftIssueReport(data, extraIssues) {
  return rubricDraft.draftIssueReport(data, extraIssues)
}

function draftRuleGroups(rules) {
  return rubricDraft.draftRuleGroups(rules)
}

function draftRubricIdFor(paperId, questionNo) {
  return rubricDraft.draftRubricIdFor(paperId, questionNo)
}

async function nextRubricVersionForId(rubricId) {
  const rows = await query('rubrics', function (q) {
    return q.eq('data->>rubric_id', rubricId).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  return rubricDraft.pickNextRubricVersion(rows)
}

async function draftQuestionNoDuplicated(paperId, questionNo, selfId) {
  if (!asString(questionNo, '').trim()) return false
  const rows = await query('questions', function (q) {
    return q.eq('data->>paper_id', paperId).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  return rubricDraft.hasDuplicateQuestionNo(rows, questionNo, selfId)
}

async function handleQuestionDraftSave(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可保存待修改题目', { caller_role: role || '(未登记)' })
  }

  const questionId = asString(payload && payload.question_id, '').trim()
  let existing = null
  let existingData = {}
  if (questionId) {
    existing = await getById('questions', questionId)
    if (!existing) return fail('QUESTION_NOT_FOUND', '题目不存在', { question_id: questionId })
    existingData = isPlainObject(existing.data) ? existing.data : {}
    if (existingData.is_deleted === true) {
      return fail('QUESTION_NOT_FOUND', '题目已删除，无法修改', { question_id: questionId })
    }
    if (!draftIsPending(existingData)) {
      return fail('NOT_A_DRAFT', '只有「待修改」的草稿题可用此入口保存；已入库题目请用题目详情修改', {
        question_id: questionId
      })
    }
  }

  const paperId = asString(
    payload && payload.paper_id !== undefined ? payload.paper_id : existingData.paper_id,
    ''
  ).trim()
  if (!paperId) return fail('PAPER_REQUIRED', '保存待修改题必须指定所属试卷 paper_id')
  const paperRow = await getById('papers', paperId)
  if (!paperRow) return fail('PAPER_NOT_FOUND', '试卷不存在，无法保存待修改题', { paper_id: paperId })
  const paperData = isPlainObject(paperRow.data) ? paperRow.data : {}
  if (paperData.is_deleted === true) {
    return fail('PAPER_NOT_FOUND', '试卷已删除，无法保存待修改题', { paper_id: paperId })
  }

  const pick = function (key, fallback) {
    return payload && payload[key] !== undefined ? payload[key] : fallback
  }
  let questionNo = asString(pick('question_no', existingData.question_no), '').trim()
  if (!questionNo) questionNo = await nextQuestionNo(paperId)

  const stem = asString(pick('stem', existingData.stem), '').trim()
  if (stem.length > 50000) return fail('BAD_ARGUMENT', '题干过长（上限 50000 字）', { length: stem.length })
  const title = asString(pick('title', existingData.title), '').trim() || (stem ? stem.slice(0, 40) : '待修改题目')
  if (title.length > 1000) return fail('BAD_ARGUMENT', '题目标题过长（上限 1000 字）')

  let totalScore = toScore(pick('total_score', existingData.total_score))
  if (totalScore !== null && totalScore <= 0) totalScore = null

  let wordLimit = existingData.word_limit === undefined ? null : existingData.word_limit
  if (payload && payload.word_limit !== undefined) {
    const wordLimitRaw = payload.word_limit
    if (wordLimitRaw === null || wordLimitRaw === '') {
      wordLimit = null
    } else {
      const n = Number(wordLimitRaw)
      if (!Number.isFinite(n) || n <= 0 || n > 50000) {
        return fail('BAD_ARGUMENT', '字数上限必须是 1–50000 之间的数字', { word_limit: wordLimitRaw })
      }
      wordLimit = Math.floor(n)
    }
  }

  const requirements =
    payload && payload.requirements !== undefined
      ? normalizeRequirements(payload.requirements)
      : normalizeRequirements(existingData.requirements)
  const profile = paperLayout.sanitizeTaxonomyProfile(
    {
      question_type: pick('question_type', existingData.question_type),
      subtype: pick('subtype', existingData.subtype),
      elements: pick('elements', existingData.elements),
      material_scope: pick('material_scope', existingData.material_scope),
      context: pick('context', existingData.context)
    },
    existingData.question_type || 'summary'
  )
  const materialText =
    payload && payload.material_text !== undefined
      ? asString(payload.material_text, '').trim()
      : asString(existingData.material_text, '').trim()
  if (materialText.length > 500000) return fail('BAD_ARGUMENT', '材料原文过长（上限 500000 字）')

  const rubricDraft =
    payload && payload.rubric_draft !== undefined
      ? sanitizeDraftRubric(payload.rubric_draft)
      : sanitizeDraftRubric(existingData.rubric_draft)

  const extra = []
  if (await draftQuestionNoDuplicated(paperId, questionNo, existing ? existing.id : '')) {
    extra.push({
      code: 'QUESTION_NO_DUPLICATED',
      message: questionNo + ' 在本卷已存在相同题号',
      hard: false
    })
  }
  const report = draftIssueReport(
    {
      question_no: questionNo,
      stem: stem,
      total_score: totalScore,
      rubric_draft: rubricDraft
    },
    extra
  )

  const at = nowIso()
  const savedFields = {
    paper_id: paperId,
    paper: asString(paperData.title, '') || asString(pick('paper', existingData.paper), '').trim(),
    question_no: questionNo,
    title: title,
    question_type: profile.question_type || 'summary',
    subtype: profile.subtype || '',
    elements: profile.elements || [],
    material_scope: profile.material_scope || '',
    context: profile.context || {},
    total_score: totalScore,
    word_limit: wordLimit,
    stem: stem,
    requirements: requirements,
    material_text: materialText,
    reference_answer: asString(pick('reference_answer', existingData.reference_answer), '').trim(),
    analysis: asString(pick('analysis', existingData.analysis), '').trim(),
    intent_note: asString(pick('intent_note', existingData.intent_note), '').trim(),
    source: asString(pick('source', existingData.source), '').trim(),
    pending_import: true,
    pending_source: asString(pick('pending_source', existingData.pending_source), '').trim() || 'pack_clean',
    pending_note: asString(pick('pending_note', existingData.pending_note), '').trim().slice(0, 500),
    pending_saved_at: at,
    pending_issues: report.issues,
    pending_can_force: report.canForce,
    rubric_draft: rubricDraft
  }

  let row = null
  if (existing) {
    const patched = await patchData('questions', existing.id, function (data) {
      Object.assign(data, savedFields)
      data.created_at = existingData.created_at || data.created_at || at
      data.created_by = existingData.created_by || actor.uid
      data.rubric_id = asString(data.rubric_id, '')
      data.rubric_version = data.rubric_version === undefined ? null : data.rubric_version
      data.updated_by = actor.uid
      data.revision = (Number(existingData.revision) || 1) + 1
      return data
    })
    if (!patched.ok) {
      return fail(
        patched.reason === 'conflict' ? 'QUESTION_UPDATE_CONFLICT' : 'QUESTION_NOT_FOUND',
        patched.reason === 'conflict' ? '题目已被其他操作修改，请刷新后重试' : '题目不存在',
        { question_id: questionId, reason: patched.reason }
      )
    }
    row = patched.row
  } else {
    row = await insertRow(
      'questions',
      actor.uid,
      Object.assign({}, savedFields, {
        rubric_id: '',
        rubric_version: null,
        created_by: actor.uid,
        revision: 1,
        created_at: at
      })
    )
  }

  await writeAudit(actor, 'question.draftSave', {
    question_id: row.id,
    paper_id: paperId,
    question_no: questionNo,
    issue_count: report.issues.length,
    can_force: report.canForce
  })

  return ok(
    Object.assign(project(row), {
      pending_issues: report.issues,
      pending_can_force: report.canForce
    })
  )
}

async function handleQuestionFinalize(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可确认入库题目', { caller_role: role || '(未登记)' })
  }
  const questionId = asString(payload && payload.question_id, '').trim()
  if (!questionId) return fail('BAD_ARGUMENT', '缺少 question_id')

  const row = await getById('questions', questionId)
  if (!row) return fail('QUESTION_NOT_FOUND', '题目不存在', { question_id: questionId })
  const data = isPlainObject(row.data) ? row.data : {}
  if (data.is_deleted === true) return fail('QUESTION_NOT_FOUND', '题目已删除，无法入库', { question_id: questionId })
  if (!draftIsPending(data)) {
    return fail('NOT_A_DRAFT', '该题目不是待修改草稿（可能已经入库），无需再次写入', { question_id: questionId })
  }

  const paperId = asString(data.paper_id, '').trim()
  if (!paperId) return fail('PAPER_NOT_FOUND', '草稿题缺少所属试卷，无法入库', { question_id: questionId })
  const paperRow = await getById('papers', paperId)
  if (!paperRow) return fail('PAPER_NOT_FOUND', '试卷不存在，无法入库', { paper_id: paperId })
  const paperData = isPlainObject(paperRow.data) ? paperRow.data : {}
  if (paperData.is_deleted === true) {
    return fail('PAPER_NOT_FOUND', '试卷已删除，无法入库', { paper_id: paperId })
  }

  // 只导入题目（不建采分点）：题面齐全（题干 + 满分）即可转正为正式题目，
  // 采分点稍后在试卷详情逐题「导入采分点」；发布作业前仍会被「未绑定采分点」拦住。
  if (payload && payload.mode === 'question_only') {
    const stemText = asString(data.stem, '').trim()
    const totalScoreOnly = toScore(data.total_score)
    if (!stemText) {
      return fail('DRAFT_FORCE_BLOCKED', '仍缺少题干，无法只导入题目', { question_id: questionId })
    }
    if (totalScoreOnly === null || totalScoreOnly <= 0) {
      return fail('DRAFT_FORCE_BLOCKED', '仍缺少题目满分，无法只导入题目', { question_id: questionId })
    }
    const onlyAt = nowIso()
    const onlyNo = asString(data.question_no, '').trim() || 'Q1'
    const onlyPatched = await patchData('questions', questionId, function (d) {
      d.title = asString(d.title, '').trim() || (stemText ? stemText.slice(0, 40) : onlyNo)
      d.total_score = totalScoreOnly
      d.rubric_id = ''
      d.rubric_version = null
      d.rubric_bound_at = null
      d.pending_import = false
      d.pending_issues = []
      d.pending_can_force = false
      d.imported_at = onlyAt
      d.imported_by = actor.uid
      d.import_mode = 'question_only'
      d.updated_by = actor.uid
      d.revision = (Number(d.revision) || 1) + 1
      return d
    })
    if (!onlyPatched.ok) {
      return fail(
        onlyPatched.reason === 'conflict' ? 'QUESTION_UPDATE_CONFLICT' : 'QUESTION_NOT_FOUND',
        onlyPatched.reason === 'conflict' ? '题目已被其他操作修改，请刷新后重试' : '题目不存在',
        { question_id: questionId, reason: onlyPatched.reason }
      )
    }
    await writeAudit(actor, 'question.questionOnlyImport', {
      question_id: questionId,
      paper_id: paperId,
      question_no: onlyNo,
      note: '只导入题目，未建采分点'
    })
    return ok(
      Object.assign(project(onlyPatched.row), {
        rubric_id: '',
        rubric_version: null,
        rubric_bound: false,
        question_only: true
      })
    )
  }

  const mode = payload && payload.mode === 'reviewed' ? 'reviewed' : 'strict'
  const force = mode === 'reviewed'
  if (force) {
    if (role !== ROLES.ADMIN) {
      return fail('FORBIDDEN', '只有管理员可以「审核后直接写入」', { caller_role: role || '(未登记)' })
    }
    if (payload.confirm_reviewed !== true) {
      return fail('REVIEW_CONFIRM_REQUIRED', '请确认已人工审核本题内容与采分点，再执行审核后直接写入', {
        question_id: questionId
      })
    }
  }

  const extra = []
  if (await draftQuestionNoDuplicated(paperId, data.question_no, questionId)) {
    extra.push({
      code: 'QUESTION_NO_DUPLICATED',
      message: asString(data.question_no, '') + ' 在本卷已存在相同题号',
      hard: false
    })
  }
  const report = draftIssueReport(data, extra)
  if (!force && report.issues.length) {
    return fail(
      'DRAFT_NOT_READY',
      '还有 ' + report.issues.length + ' 项未满足入库条件，请先按提示修改；或由管理员「审核后直接写入」',
      { issues: report.issues }
    )
  }
  if (force) {
    const hard = report.issues.filter(function (item) { return item.hard })
    if (hard.length) {
      return fail(
        'DRAFT_FORCE_BLOCKED',
        '仍缺少必要内容，无法直接写入：' + hard.map(function (i) { return i.message }).join('；'),
        { issues: report.issues, hard_issues: hard }
      )
    }
  }

  const rubricDraft = sanitizeDraftRubric(data.rubric_draft)
  const rawRules = rubricDraft.rules
  const seen = {}
  const rules = rawRules.map(function (rule, index) {
    let code = rule.code
    if (!code || seen[normalizeRuleCode(code)]) {
      if (force) {
        let n = index + 1
        let candidate = 'K' + n
        while (seen[normalizeRuleCode(candidate)]) {
          n += 1
          candidate = 'K' + n
        }
        code = candidate
      }
    }
    if (code) seen[normalizeRuleCode(code)] = true
    const maxScore = toScore(rule.max_score)
    return {
      code: code,
      group: rule.group || '内容要点',
      point_no: rule.point_no || String(index + 1),
      layer: 'content',
      max_score: draftRound3(maxScore),
      criterion: rule.criterion,
      negative_example: rule.negative_example,
      tags: Array.isArray(rule.tags) ? rule.tags : [],
      note: rule.note || '',
      // 保留规则来源与确认状态，供审计与「哪些是 AI 归纳」追溯
      origin: asString(rule.origin, '').trim() || 'source_text',
      review_status: asString(rule.review_status, '').trim() === 'confirmed' ? 'confirmed' : 'pending'
    }
  })

  const totalInput = toScore(data.total_score)
  const sum = draftRound3(rules.reduce(function (acc, r) { return acc + (Number(r.max_score) || 0) }, 0))
  const totalInferred = force && (totalInput === null || !(totalInput > 0))
  const totalScore = totalInput !== null && totalInput > 0 ? totalInput : force ? sum : totalInput
  if (!(totalScore > 0)) {
    return fail('SCORE_NOT_CLOSED', '无法确定本题满分：请先填写题目满分或补全采分点分值', {
      issues: report.issues
    })
  }
  const scoreMismatch = Math.abs(draftRound3(sum) - draftRound3(totalScore)) > 1e-6

  const questionNo = asString(data.question_no, '').trim() || 'Q1'
  const rubricId = draftRubricIdFor(paperId, questionNo)
  const version = await nextRubricVersionForId(rubricId)
  const recordId = rubricId + '@v' + version
  if (await getById('rubrics', recordId)) {
    return fail('RUBRIC_VERSION_FROZEN', '采分点版本已存在，请刷新后重试', { rubric_id: rubricId, version: version })
  }

  const at = nowIso()
  const issueCodes = force ? report.issues.map(function (i) { return i.code }) : []
  const rubricTitle =
    rubricDraft.title ||
    (asString(data.title, '').trim() ? asString(data.title, '').trim() + '采分点' : questionNo + '采分点')
  const rubricRow = await insertRow(
    'rubrics',
    actor.uid,
    {
      rubric_id: rubricId,
      version: version,
      title: rubricTitle,
      question_type: asString(data.question_type, '').trim() || 'summary',
      total_score: totalScore,
      scoring_strategy: 'assign',
      rule_count: rules.length,
      rules: rules,
      groups: draftRuleGroups(rules),
      checksum: '',
      template_ref: null,
      layer_summary: { reusable_rule_count: 0, non_reusable_rule_count: rules.length },
      version_policy: 'append_only',
      source: {
        file: asString(data.source, ''),
        kind: asString(data.pending_source, '').trim() || 'pack_clean',
        total_score_inferred: totalInferred,
        rules_sum: draftRound3(sum),
        score_mismatch: scoreMismatch
      },
      reviewed_override: force,
      override_issues: force ? issueCodes : [],
      imported_by: actor.uid,
      imported_at: at
    },
    recordId
  )

  const patched = await patchData('questions', questionId, function (d) {
    d.title = asString(d.title, '').trim() || (asString(d.stem, '').trim() ? asString(d.stem, '').trim().slice(0, 40) : questionNo)
    d.total_score = totalScore
    d.rubric_id = rubricId
    d.rubric_version = version
    d.rubric_bound_at = at
    d.reviewed_override = force ? true : Boolean(d.reviewed_override)
    d.override_issues = force ? issueCodes : []
    d.pending_import = false
    d.pending_issues = []
    d.pending_can_force = false
    d.imported_at = at
    d.imported_by = actor.uid
    d.updated_by = actor.uid
    d.revision = (Number(d.revision) || 1) + 1
    return d
  })
  if (!patched.ok) {
    // 题目写入失败：把刚插入的采分点标记为作废墓碑，避免留下孤儿有效版本
    try {
      await patchData('rubrics', rubricRow.id, function (r) {
        r.purged = true
        r.purged_at = nowIso()
        r.purged_by = actor.uid
        r.purge_reason = 'question_finalize_failed'
        return r
      })
    } catch (error) {
      console.error('[api] 回滚孤儿采分点失败', error && error.message)
    }
    return fail('QUESTION_UPDATE_CONFLICT', '题目在写入过程中被修改，请刷新后重试', { question_id: questionId })
  }

  await writeAudit(actor, 'rubric.import', {
    rubric_id: rubricId,
    version: version,
    record_id: rubricRow.id,
    rule_count: rules.length,
    source: force ? 'draft_reviewed_override' : 'pack_clean',
    question_id: questionId,
    paper_id: paperId,
    force: force,
    bypassed_issues: issueCodes
  })
  await writeAudit(actor, force ? 'question.reviewedForceImport' : 'question.finalizeImport', {
    question_id: questionId,
    paper_id: paperId,
    rubric_id: rubricId,
    rubric_version: version,
    rule_count: rules.length,
    bypassed_issues: issueCodes
  })

  return ok(
    Object.assign(project(patched.row), {
      rubric_id: rubricId,
      rubric_version: version,
      rubric_bound: true,
      reviewed_override: force,
      override_issues: issueCodes
    })
  )
}

async function handleQuestionCreate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可新建题目', { caller_role: role || '(未登记)' })
  }

  const paperId = asString(payload.paper_id, '').trim()
  if (!paperId) {
    return fail('PAPER_REQUIRED', '新建题目必须归属一套试卷', {
      field: 'paper_id',
      hint: '先在「试卷库」新建或进入一套试题，再在试卷内添加题目。'
    })
  }
  const paperRow = await getById('papers', paperId)
  if (!paperRow) {
    return fail('PAPER_NOT_FOUND', '试卷不存在，无法添加题目', { paper_id: paperId })
  }
  const paperData = isPlainObject(paperRow.data) ? paperRow.data : {}
  if (paperData.is_deleted === true) {
    return fail('PAPER_NOT_FOUND', '试卷已删除，无法添加题目', { paper_id: paperId })
  }

  const stem = asString(payload.stem, '').trim()
  if (!stem) {
    return fail('BAD_ARGUMENT', '题干不能为空：学员需要看到题目才能作答', {
      field: 'stem',
      hint: '至少填写题目正文，例如「请根据给定资料 1，概括 F 市如何实现……」。'
    })
  }
  if (stem.length > 50000) {
    return fail('BAD_ARGUMENT', '题干过长（上限 50000 字）', { length: stem.length })
  }

  const title = asString(payload.title, '').trim() || stem.slice(0, 40)
  if (title.length > 1000) return fail('BAD_ARGUMENT', '题目标题过长（上限 1000 字）')

  const totalScore = toScore(payload.total_score)
  if (totalScore === null || totalScore <= 0) {
    return fail('BAD_ARGUMENT', '满分必须是正数', { total_score: payload.total_score })
  }

  const requirements = normalizeRequirements(payload.requirements)

  const wordLimitRaw = payload.word_limit
  let wordLimit = null
  if (wordLimitRaw !== undefined && wordLimitRaw !== null && wordLimitRaw !== '') {
    const n = Number(wordLimitRaw)
    if (!Number.isFinite(n) || n <= 0 || n > 50000) {
      return fail('BAD_ARGUMENT', '字数上限必须是 1–50000 之间的数字', { word_limit: wordLimitRaw })
    }
    wordLimit = Math.floor(n)
  }

  const materialText = asString(payload.material_text, '').trim()
  if (materialText.length > 500000) {
    return fail('BAD_ARGUMENT', '材料原文过长（上限 500000 字）', { length: materialText.length })
  }

  let questionNo = asString(payload.question_no, '').trim()
  if (!questionNo) questionNo = await nextQuestionNo(paperId)

  // 采分点在这里允许暂不绑定（附后导入）；传了就必须合法且满分闭合
  const bind = await resolveRubricBind(payload.rubric_id, payload.rubric_version, { required: false })
  if (!bind.ok) {
    return fail(bind.code, bind.message, bind.detail)
  }
  if (bind.rubric_id) {
    const rubricScore = toScore((bind.row.data || {}).total_score)
    if (rubricScore !== null && Math.abs(rubricScore - totalScore) > 0.001) {
      return fail('SCORE_NOT_CLOSED', '题目满分与采分点合计不一致，无法计分', {
        total_score: totalScore,
        rubric_total_score: rubricScore,
        hint: '请调整题目满分，或改用与满分一致的采分点版本。'
      })
    }
  }

  const taxonomyProfile = paperLayout.sanitizeTaxonomyProfile({
    question_type: payload.question_type,
    subtype: payload.subtype,
    elements: payload.elements,
    material_scope: payload.material_scope,
    context: payload.context
  }, 'summary')
  const questionType = taxonomyProfile.question_type || 'summary'

  const at = nowIso()
  const record = await insertRow('questions', actor.uid, {
    paper_id: paperId,
    paper: asString(paperData.title, '') || asString(payload.paper, '').trim(),
    question_no: questionNo,
    title: title,
    question_type: questionType,
    subtype: taxonomyProfile.subtype || '',
    elements: taxonomyProfile.elements || [],
    material_scope: taxonomyProfile.material_scope || '',
    context: taxonomyProfile.context || {},
    total_score: totalScore,
    word_limit: wordLimit,
    stem: stem,
    requirements: requirements,
    material_text: materialText,
    reference_answer: asString(payload.reference_answer, '').trim(),
    intent_note: asString(payload.intent_note, '').trim(),
    source: asString(payload.source, '').trim(),
    // 采分点绑定：题与采分点是一对一，版本号随题保存；可先在试卷内建题，之后再导入绑定
    rubric_id: bind.rubric_id || '',
    rubric_version: bind.version === undefined ? null : bind.version,
    rubric_bound_at: bind.rubric_id ? at : null,
    created_by: actor.uid,
    revision: 1,
    created_at: at
  })

  await writeAudit(actor, 'question.create', {
    question_record_id: record.id,
    paper_id: paperId,
    question_no: questionNo,
    title: title,
    rubric_id: bind.rubric_id || '',
    rubric_version: bind.version === undefined ? null : bind.version
  })

  return ok(project(record))
}

async function handleQuestionUpdate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可修改题目', { caller_role: role || '(未登记)' })
  }

  const questionId = asString(payload.question_id, '').trim()
  if (!questionId) return fail('BAD_ARGUMENT', '缺少 question_id')

  const existing = await getById('questions', questionId)
  if (!existing) return fail('QUESTION_NOT_FOUND', '题目不存在', { question_id: questionId })
  const existingData = isPlainObject(existing.data) ? existing.data : {}
  if (existingData.is_deleted === true) {
    return fail('QUESTION_NOT_FOUND', '题目已删除，无法修改', { question_id: questionId })
  }

  // 未传字段沿用原值：便于只补录材料原文或参考答案，不会误清空其它内容
  const title =
    payload.title === undefined ? asString(existingData.title, '') : asString(payload.title, '').trim()
  if (!title) return fail('BAD_ARGUMENT', '题目标题不能为空')
  if (title.length > 1000) return fail('BAD_ARGUMENT', '题目标题过长（上限 1000 字）')

  const stem =
    payload.stem === undefined ? asString(existingData.stem, '') : asString(payload.stem, '').trim()
  if (!stem) {
    return fail('BAD_ARGUMENT', '题干不能为空：学员需要看到题目才能作答', {
      field: 'stem',
      hint: '至少填写题目正文，例如「请根据给定资料 1，概括 F 市如何实现……」。'
    })
  }
  if (stem.length > 50000) {
    return fail('BAD_ARGUMENT', '题干过长（上限 50000 字）', { length: stem.length })
  }

  const totalScore =
    payload.total_score === undefined ? toScore(existingData.total_score) : toScore(payload.total_score)
  if (totalScore === null || totalScore <= 0) {
    return fail('BAD_ARGUMENT', '满分必须是正数', { total_score: payload.total_score })
  }

  const requirements =
    payload.requirements === undefined
      ? normalizeRequirements(existingData.requirements)
      : normalizeRequirements(payload.requirements)

  let wordLimit = existingData.word_limit === undefined ? null : existingData.word_limit
  if (payload.word_limit !== undefined) {
    const wordLimitRaw = payload.word_limit
    if (wordLimitRaw === null || wordLimitRaw === '') {
      wordLimit = null
    } else {
      const n = Number(wordLimitRaw)
      if (!Number.isFinite(n) || n <= 0 || n > 5000) {
        return fail('BAD_ARGUMENT', '字数上限必须是 1–5000 之间的数字', { word_limit: wordLimitRaw })
      }
      wordLimit = Math.floor(n)
    }
  }

  const materialText =
    payload.material_text === undefined
      ? asString(existingData.material_text, '')
      : asString(payload.material_text, '').trim()
  if (materialText.length > 500000) {
    return fail('BAD_ARGUMENT', '材料原文过长（上限 500000 字）', { length: materialText.length })
  }

  // 采分点绑定可为空（试卷内先建题、后导入采分点）；一旦绑定则满分必须闭合
  const rubricIdRaw = payload.rubric_id === undefined ? existingData.rubric_id : payload.rubric_id
  const rubricVersionRaw =
    payload.rubric_version === undefined ? existingData.rubric_version : payload.rubric_version
  const bind = await resolveRubricBind(rubricIdRaw, rubricVersionRaw, { required: false })
  if (!bind.ok) return fail(bind.code, bind.message, bind.detail)

  if (bind.rubric_id) {
    const rubricScore = toScore((bind.row.data || {}).total_score)
    if (rubricScore !== null && Math.abs(rubricScore - totalScore) > 0.001) {
      return fail('SCORE_NOT_CLOSED', '题目满分与采分点合计不一致，无法计分', {
        total_score: totalScore,
        rubric_total_score: rubricScore,
        hint: '请调整题目满分，或改用与满分一致的采分点版本。'
      })
    }
  }

  const taxonomyProfile = paperLayout.sanitizeTaxonomyProfile({
    question_type:
      payload.question_type === undefined ? existingData.question_type : payload.question_type,
    subtype: payload.subtype === undefined ? existingData.subtype : payload.subtype,
    elements: payload.elements === undefined ? existingData.elements : payload.elements,
    material_scope:
      payload.material_scope === undefined ? existingData.material_scope : payload.material_scope,
    context: payload.context === undefined ? existingData.context : payload.context
  }, existingData.question_type || 'summary')
  const questionType =
    taxonomyProfile.question_type || asString(existingData.question_type, 'summary') || 'summary'
  const questionSubtype = taxonomyProfile.subtype || ''
  const questionElements = taxonomyProfile.elements || []
  const questionMaterialScope = taxonomyProfile.material_scope || ''
  const questionContext = taxonomyProfile.context || {}

  const rubricChanged =
    asString(existingData.rubric_id, '') !== asString(bind.rubric_id, '') ||
    Number(existingData.rubric_version) !== Number(bind.version)
  const at = nowIso()

  const patched = await patchData('questions', questionId, function (data) {
    data.paper = payload.paper === undefined ? asString(existingData.paper, '') : asString(payload.paper, '').trim()
    data.question_no =
      payload.question_no === undefined ? asString(existingData.question_no, '') : asString(payload.question_no, '').trim()
    data.title = title
    data.question_type = questionType
    data.subtype = questionSubtype
    data.elements = questionElements
    data.material_scope = questionMaterialScope
    data.context = questionContext
    data.total_score = totalScore
    data.word_limit = wordLimit
    data.stem = stem
    data.requirements = requirements
    data.material_text = materialText
    data.reference_answer =
      payload.reference_answer === undefined
        ? asString(existingData.reference_answer, '')
        : asString(payload.reference_answer, '').trim()
    data.intent_note =
      payload.intent_note === undefined
        ? asString(existingData.intent_note, '')
        : asString(payload.intent_note, '').trim()
    data.rubric_id = bind.rubric_id || ''
    data.rubric_version = bind.version === undefined ? null : bind.version
    if (rubricChanged) data.rubric_bound_at = bind.rubric_id ? at : null
    data.updated_by = actor.uid
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })

  if (!patched.ok) {
    return fail(
      patched.reason === 'conflict' ? 'QUESTION_UPDATE_CONFLICT' : 'QUESTION_NOT_FOUND',
      patched.reason === 'conflict' ? '题目已被其他操作修改，请刷新后重试' : '题目不存在',
      { question_id: questionId, reason: patched.reason }
    )
  }

  await writeAudit(actor, 'question.update', {
    question_id: questionId,
    title: title,
    rubric_id: bind.rubric_id,
    rubric_version: bind.version,
    material_changed: materialText !== asString(existingData.material_text, ''),
    revision: Number(patched.row && patched.row.data && patched.row.data.revision) || null
  })

  return ok(project(patched.row))
}

async function handleQuestionList(payload) {
  const ctx = await resolveActor(payload)
  const limit = pickLimit(payload.limit, 100)
  const paperFilter = asString(payload.paper_id, '').trim()

  const rawRows = await queryAll('questions', function (q) {
    if (paperFilter) return q.eq('data->>paper_id', paperFilter)
    return q
  })
  // 软删除的题目不再出现在列表；清洗导入未就绪的草稿题只在「进入试卷」里展示修改；
  // 先全量分页过滤再按创建时间排序截断 limit，避免软删/草稿历史题挤占名额
  const rows = rawRows
    .filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return d.is_deleted !== true && !draftIsPending(d)
    })
    .sort(function (a, b) {
      const ta = String(a.created_at || '')
      const tb = String(b.created_at || '')
      if (ta !== tb) return ta < tb ? 1 : -1
      return String(b.id || '').localeCompare(String(a.id || ''))
    })
    .slice(0, limit)

  // 统计需要「这道题发给了几个班、收到几份提交」，
  // 这些是列表页做取舍的依据（没发过的题 vs 已收 20 份的题，优先级完全不同）
  const stats = await buildQuestionStats()

  const items = (
    ctx.role === ROLES.STUDENT ? projectListForStudent(rows) : projectList(rows)
  ).map(function (item) {
    const key = asString(item._id, '')
    const s = stats[key] || { published_class_count: 0, submission_count: 0, pending_review_count: 0 }
    return Object.assign({}, item, s)
  })

  return ok({
    items: items,
    total: items.length,
    identity_kind: ctx.kind,
    can_see_reference: ctx.role !== ROLES.STUDENT
  })
}

async function buildQuestionStats() {
  const stats = {}

  function bump(questionId, field, delta) {
    const key = asString(questionId, '')
    if (!key) return
    if (!stats[key]) {
      stats[key] = { published_class_count: 0, submission_count: 0, pending_review_count: 0 }
    }
    stats[key][field] += delta
  }

  const assignmentRows = await query('assignments', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  for (let i = 0; i < assignmentRows.length; i += 1) {
    const d = isPlainObject(assignmentRows[i].data) ? assignmentRows[i].data : {}
    bump(d.question_id, 'published_class_count', 1)
  }

  const submissionRows = await query('submissions', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  for (let i = 0; i < submissionRows.length; i += 1) {
    const d = isPlainObject(submissionRows[i].data) ? submissionRows[i].data : {}
    // 草稿不算「已提交」：学员还没交，统计进去会虚高
    if (asString(d.state, '') === SUBMISSION_STATE.DRAFT) continue
    bump(d.question_id, 'submission_count', 1)
    if (REVIEW_QUEUE_STATES.indexOf(asString(d.state, '')) !== -1) {
      bump(d.question_id, 'pending_review_count', 1)
    }
  }

  return stats
}

async function handleQuestionGet(payload) {
  const ctx = await resolveActor(payload)
  const questionId =
    asString(payload.question_id, '').trim() || asString(payload.question_record_id, '').trim()
  if (!questionId) return fail('BAD_ARGUMENT', '缺少 question_id')

  const row = await getById('questions', questionId)
  if (!row) return fail('QUESTION_NOT_FOUND', '题目不存在', { question_id: questionId })
  {
    const d = isPlainObject(row.data) ? row.data : {}
    if (d.is_deleted === true) return fail('QUESTION_NOT_FOUND', '题目已删除', { question_id: questionId })
  }

  const raw = project(row)
  const data = isPlainObject(row.data) ? row.data : {}
  const isStudent = ctx.role === ROLES.STUDENT
  if (isStudent && draftIsPending(data)) {
    return fail('QUESTION_NOT_FOUND', '题目不存在', { question_id: questionId })
  }

  // 绑定的采分点：老师需要看到规则全文，以便判断「题目与评分标准是否对得上」
  let rubric = null
  const rubricId = asString(data.rubric_id, '')
  const rubricVersion = data.rubric_version
  if (rubricId && rubricVersion !== undefined && rubricVersion !== null) {
    const rubricRow = await getById('rubrics', rubricId + '@v' + rubricVersion)
    if (rubricRow && !isPurgedRubricRow(rubricRow)) rubric = project(rubricRow)
  }

  // 所属试卷：给定资料在试卷上共享，题目详情展示试卷信息与给定资料入口
  let paper = null
  const paperId = asString(data.paper_id, '').trim()
  if (paperId) {
    const paperRow = await getById('papers', paperId)
    if (paperRow) paper = projectPaper(paperRow)
  }

  // 发布明细：这道题发给了哪些班、各收到几份提交
  let publications = []
  if (!isStudent) {
    const assignmentRows = await query('assignments', function (q) {
      return q.eq('data->>question_id', questionId).limit(MAX_LIMIT)
    }).catch(function () {
      return []
    })

    const classMap = await getManyByIds(
      'classes',
      assignmentRows.map(function (a) {
        const d = isPlainObject(a.data) ? a.data : {}
        return asString(d.class_id, '')
      })
    )

    const submissionRows = await query('submissions', function (q) {
      return q.eq('data->>question_id', questionId).limit(MAX_LIMIT)
    }).catch(function () {
      return []
    })

    const countByClass = {}
    for (let i = 0; i < submissionRows.length; i += 1) {
      const d = isPlainObject(submissionRows[i].data) ? submissionRows[i].data : {}
      if (asString(d.state, '') === SUBMISSION_STATE.DRAFT) continue
      const cid = asString(d.class_id, '')
      countByClass[cid] = (countByClass[cid] || 0) + 1
    }

    publications = assignmentRows.map(function (a) {
      const d = isPlainObject(a.data) ? a.data : {}
      const cid = asString(d.class_id, '')
      const classRow = classMap[cid] || null
      const cd = classRow && isPlainObject(classRow.data) ? classRow.data : {}
      return {
        assignment_id: a.id,
        class_id: cid,
        class_name: asString(cd.name, '') || cid.slice(0, 8),
        deadline: asString(d.deadline, ''),
        published_at: asString(d.published_at, '') || asString(a.created_at, ''),
        submission_count: countByClass[cid] || 0,
        rubric_version: d.rubric_version === undefined ? null : d.rubric_version
      }
    })
  }

  return ok({
    item: isStudent ? stripTeacherOnlyFields(raw) : raw,
    paper: paper,
    rubric: isStudent ? null : rubric,
    publications: publications,
    identity_kind: ctx.kind,
    can_see_reference: !isStudent
  })
}

async function handleAssignmentGet(payload) {
  const ctx = await resolveActor(payload)
  const assignmentId = asString(payload.assignment_id, '').trim()
  if (!assignmentId) return fail('BAD_ARGUMENT', '缺少 assignment_id')

  const row = await getById('assignments', assignmentId)
  if (!row) return fail('ASSIGNMENT_NOT_FOUND', '作业不存在', { assignment_id: assignmentId })

  const data = isPlainObject(row.data) ? row.data : {}
  const assignmentClassId = asString(data.class_id, '')

  // 学员只能看自己班级的作业
  if (ctx.role === ROLES.STUDENT) {
    const visible = await visibleClassIdsFor(ctx)
    if (!visible.classIds.length || visible.classIds.indexOf(assignmentClassId) === -1) {
      return fail('FORBIDDEN', '该作业不属于你的班级', {
        assignment_id: assignmentId,
        assignment_class_id: assignmentClassId,
        your_class_ids: visible.classIds
      })
    }
  }

  const questionId = asString(data.question_id, '')
  const questionRow = questionId ? await getById('questions', questionId) : null
  const qData = questionRow && isPlainObject(questionRow.data) ? questionRow.data : {}
  const paperId = asString(qData.paper_id, '').trim()
  const paperRow = paperId ? await getById('papers', paperId) : null

  const merged = mergeAssignmentWithQuestion(row, questionRow, ctx.role)
  applyPaperMaterial(merged, paperRow)

  return ok({
    item: merged,
    identity_kind: ctx.kind,
    can_see_reference: ctx.role !== ROLES.STUDENT
  })
}

async function handleAssignmentCreate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可发布作业', { caller_role: role || '(未登记)' })
  }

  // 按「试卷」维度整套发布：payload 传 paper_id（不传 question_id）→ 本卷全部正式题目一次发给该班
  const publishPaperId = asString(payload.paper_id, '').trim()
  if (publishPaperId && !asString(payload.question_id, '').trim() && !asString(payload.question_record_id, '').trim()) {
    return handlePaperAssignmentCreate(payload, actor, role, publishPaperId)
  }

  const questionId = asString(payload.question_id, '').trim() || asString(payload.question_record_id, '').trim()
  if (!questionId) {
    return fail('BAD_ARGUMENT', '缺少 question_id：作业是「把题发给班」，必须指定题目', {
      hint: '先在试卷库里建题，再发布给班级。'
    })
  }

  const questionRow = await getById('questions', questionId)
  if (!questionRow) {
    return fail('QUESTION_NOT_FOUND', '题目不存在，无法发布', { question_id: questionId })
  }
  if (isPlainObject(questionRow.data) && questionRow.data.is_deleted === true) {
    return fail('QUESTION_NOT_FOUND', '题目已删除（试卷在回收站），无法发布', { question_id: questionId })
  }

  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id（作业必须归属班级）')

  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)

  const classRow = await getById('classes', classId)
  if (!classRow) return fail('CLASS_NOT_FOUND', '班级不存在', { class_id: classId })

  const qData = isPlainObject(questionRow.data) ? questionRow.data : {}

  // 清洗导入未就绪的草稿题不能发布：必须先进入试卷修改并正式入库
  if (draftIsPending(qData)) {
    return fail('QUESTION_PENDING_IMPORT', '这道题还是清洗导入的待修改草稿，尚未正式入库，不能发布', {
      question_id: questionId,
      hint: '请先进入所属试卷，在「待修改题目」里补全并「保存并入库」，或由管理员「审核后直接写入」。'
    })
  }

  // 发布前必须已导入并绑定采分点：没有评分标准的题无法计分，不能发给学员
  const boundRubricId = asString(qData.rubric_id, '').trim()
  const boundRubricVersion = qData.rubric_version
  if (
    !boundRubricId ||
    boundRubricVersion === undefined ||
    boundRubricVersion === null ||
    boundRubricVersion === ''
  ) {
    return fail('RUBRIC_NOT_BOUND', '这道题还没有导入并绑定采分点，无法发布（否则无法计分）', {
      question_id: questionId,
      hint: '请先回到试卷详情，在该题后面「导入采分点」后再发布。'
    })
  }
  const boundRubricRow = await getById('rubrics', boundRubricId + '@v' + boundRubricVersion)
  if (!boundRubricRow || isPurgedRubricRow(boundRubricRow)) {
    return fail('RUBRIC_NOT_FOUND', '题目绑定的采分点版本不存在，无法发布', {
      question_id: questionId,
      rubric_id: boundRubricId,
      rubric_version: boundRubricVersion
    })
  }

  // 重复发布检查：同一道题发给同一个班只应有一条有效记录，否则学员会看到两条一样的作业
  // 分页读取本班全部发布记录：历史发布超过单页上限后仍能检出重复发布
  const existing = await queryAll('assignments', function (q) {
    return q.eq('data->>class_id', classId)
  })
  const duplicated = existing.find(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return asString(d.question_id, '') === questionId
  })
  if (duplicated) {
    return fail('ASSIGNMENT_ALREADY_PUBLISHED', '这道题已经发布给该班级', {
      assignment_id: duplicated.id,
      question_id: questionId,
      class_id: classId,
      hint: '如需重新发布，请先在下方的发布记录里撤销，或等旧记录删除后再发。'
    })
  }

  const deadlineRaw = asString(payload.deadline, '').trim()
  let deadline = ''
  if (deadlineRaw) {
    const parsed = Date.parse(deadlineRaw)
    if (!Number.isFinite(parsed)) {
      return fail('BAD_ARGUMENT', '截止时间格式不合法', { deadline: deadlineRaw })
    }
    deadline = new Date(parsed).toISOString()
  }

  const at = nowIso()
  const record = await insertRow('assignments', actor.uid, {
    question_id: questionId,
    paper_id: asString(qData.paper_id, '') || null,
    class_id: classId,
    teacher_uid: actor.uid,
    // 版本快照：日后题目改绑新版本，已发布的作业仍按当时版本计分
    rubric_id: asString(qData.rubric_id, '') || null,
    rubric_version: qData.rubric_version === undefined ? null : qData.rubric_version,
    total_score: toScore(qData.total_score),
    question_type: asString(qData.question_type, '') || 'summary',
    title: asString(qData.title, ''),
    deadline: deadline,
    published_at: at,
    state: 'published',
    created_at: at
  })

  await writeAudit(actor, 'assignment.create', {
    assignment_id: record.id,
    question_id: questionId,
    paper_id: asString(qData.paper_id, '') || null,
    class_id: classId,
    rubric_id: asString(qData.rubric_id, ''),
    rubric_version: qData.rubric_version === undefined ? null : qData.rubric_version
  })

  return ok(project(record))
}

async function handlePaperAssignmentCreate(payload, actor, role, paperId) {
  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id（作业必须归属班级）')

  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)

  const classRow = await getById('classes', classId)
  if (!classRow) return fail('CLASS_NOT_FOUND', '班级不存在', { class_id: classId })
  const classData = isPlainObject(classRow.data) ? classRow.data : {}

  const paperRow = await getById('papers', paperId)
  if (!paperRow || (isPlainObject(paperRow.data) && paperRow.data.is_deleted === true)) {
    return fail('PAPER_NOT_FOUND', '试卷不存在或已删除，无法发布', { paper_id: paperId })
  }
  const paperData = isPlainObject(paperRow.data) ? paperRow.data : {}

  const rawQuestions = await query('questions', function (q) {
    return q.eq('data->>paper_id', paperId).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  const liveQuestions = rawQuestions.filter(function (row) {
    const d = isPlainObject(row && row.data) ? row.data : {}
    return d.is_deleted !== true
  })
  const pendingQuestions = liveQuestions.filter(function (row) {
    return draftIsPending(row.data)
  })
  if (pendingQuestions.length > 0) {
    return fail(
      'PAPER_PENDING_QUESTIONS',
      '本卷还有 ' + pendingQuestions.length + ' 道待修改草稿题尚未入库，补全后才能整套发布',
      {
        paper_id: paperId,
        pending_count: pendingQuestions.length,
        pending_question_ids: pendingQuestions.map(function (row) { return row.id }),
        pending_question_nos: pendingQuestions.map(function (row) {
          return asString(row.data && row.data.question_no, '')
        }),
        hint: '请先进入试卷详情，在「待修改题目」里补全并「保存并入库」后再整套发布。'
      }
    )
  }
  const formalQuestions = liveQuestions
  if (formalQuestions.length === 0) {
    return fail('PAPER_EMPTY', '本卷还没有正式入库的题目，无法发布', { paper_id: paperId })
  }

  // 整套发布前一次性校验所有题的采分点绑定与版本存在性
  const rubricProblems = []
  for (let i = 0; i < formalQuestions.length; i += 1) {
    const row = formalQuestions[i]
    const d = isPlainObject(row.data) ? row.data : {}
    const rid = asString(d.rubric_id, '').trim()
    const rv = d.rubric_version
    if (!rid || rv === undefined || rv === null || rv === '') {
      rubricProblems.push({
        question_id: row.id,
        question_no: asString(d.question_no, ''),
        reason: 'RUBRIC_NOT_BOUND'
      })
      continue
    }
    const rubricRow = await getById('rubrics', rid + '@v' + rv)
    if (!rubricRow || isPurgedRubricRow(rubricRow)) {
      rubricProblems.push({
        question_id: row.id,
        question_no: asString(d.question_no, ''),
        reason: 'RUBRIC_NOT_FOUND',
        rubric_id: rid,
        rubric_version: rv
      })
    }
  }
  if (rubricProblems.length > 0) {
    return fail(
      'PAPER_NOT_READY',
      '本卷还有 ' + rubricProblems.length + ' 道题未就绪（未绑定或缺失采分点），无法整套发布',
      {
        paper_id: paperId,
        problems: rubricProblems,
        hint: '请先回到试卷详情，为这些题目导入采分点后再整套发布。'
      }
    )
  }

  let deadline = ''
  const deadlineRaw = asString(payload.deadline, '').trim()
  if (deadlineRaw) {
    const parsed = Date.parse(deadlineRaw)
    if (!Number.isFinite(parsed)) {
      return fail('BAD_ARGUMENT', '截止时间格式不合法', { deadline: deadlineRaw })
    }
    deadline = new Date(parsed).toISOString()
  }

  const ordered = sortQuestionsByNo(formalQuestions)
  // 分页读取本班全部发布记录：历史发布超过单页上限后仍能正确跳过已发布题目
  const existing = await queryAll('assignments', function (q) {
    return q.eq('data->>class_id', classId)
  }).catch(function () {
    return []
  })
  const existingByQid = {}
  existing.forEach(function (row) {
    const d = isPlainObject(row && row.data) ? row.data : {}
    const qid = asString(d.question_id, '')
    if (qid && !existingByQid[qid]) existingByQid[qid] = row
  })

  const toCreate = ordered.filter(function (row) { return !existingByQid[row.id] })
  const skipped = ordered
    .filter(function (row) { return Boolean(existingByQid[row.id]) })
    .map(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return {
        question_id: row.id,
        question_no: asString(d.question_no, ''),
        assignment_id: existingByQid[row.id].id
      }
    })
  if (toCreate.length === 0) {
    return fail('ASSIGNMENT_ALREADY_PUBLISHED', '本卷所有题目都已经发布给该班级', {
      paper_id: paperId,
      class_id: classId,
      assignment_ids: skipped.map(function (item) { return item.assignment_id })
    })
  }

  const at = nowIso()
  const created = []
  for (let i = 0; i < toCreate.length; i += 1) {
    const row = toCreate[i]
    const d = isPlainObject(row.data) ? row.data : {}
    try {
      const record = await insertRow('assignments', actor.uid, {
        question_id: row.id,
        paper_id: paperId,
        class_id: classId,
        teacher_uid: actor.uid,
        rubric_id: asString(d.rubric_id, '') || null,
        rubric_version: d.rubric_version === undefined ? null : d.rubric_version,
        total_score: toScore(d.total_score),
        question_type: asString(d.question_type, '') || 'summary',
        title: asString(d.title, ''),
        deadline: deadline,
        published_at: at,
        state: 'published',
        created_at: at
      })
      created.push(project(record))
    } catch (error) {
      return fail(
        'ASSIGNMENT_CREATE_FAILED',
        '整套发布中途失败：已发布 ' + created.length + ' 题，其余未发布，请核对后重试（已发布题目会自动跳过）',
        {
          paper_id: paperId,
          class_id: classId,
          created_count: created.length,
          created_assignment_ids: created.map(function (item) { return item.id }),
          failed_question_id: row.id,
          reason: (error && error.message) || String(error)
        }
      )
    }
  }

  await writeAudit(actor, 'assignment.paper.publish', {
    paper_id: paperId,
    paper_title: asString(paperData.title, ''),
    class_id: classId,
    created_count: created.length,
    created_assignment_ids: created.map(function (item) { return item.id }),
    skipped_count: skipped.length,
    skipped_question_ids: skipped.map(function (item) { return item.question_id }),
    deadline: deadline
  })

  return ok({
    paper_id: paperId,
    paper_title: asString(paperData.title, ''),
    class_id: classId,
    class_name: asString(classData.name || classData.title, ''),
    created_count: created.length,
    skipped_count: skipped.length,
    assignments: created,
    skipped: skipped
  })
}

function mergeAssignmentWithQuestion(assignmentRow, questionRow, role) {
  const merged = assignmentMerge.mergeAssignmentWithQuestion(assignmentRow, questionRow)
  return role === ROLES.STUDENT ? stripTeacherOnlyFields(merged) : merged
}

async function handleAssignmentList(payload) {
  // 双身份：学员用自建 token，员工用平台身份
  const ctx = await resolveActor(payload)
  const role = ctx.role
  const limit = pickLimit(payload.limit, 50)

  const visible = await visibleClassIdsFor(ctx)
  const classIds = visible.classIds
  const scopeEnforced = visible.enforced
  const scopeNote = visible.note

  if (role === ROLES.STUDENT && !scopeEnforced) {
    return ok({
      items: [],
      total: 0,
      scope_enforced: true,
      scope_note: scopeNote,
      role: role,
      identity_kind: ctx.kind
    })
  }

  const allAssignments = await queryAll('assignments')
  // 先按可见班级过滤再按创建时间排序截断 limit：全库历史作业不能把本班作业挤出列表
  const filtered = (
    classIds.length
      ? allAssignments.filter(function (row) {
          const data = isPlainObject(row.data) ? row.data : {}
          return classIds.indexOf(asString(data.class_id, '')) !== -1
        })
      : allAssignments
  )
    .sort(function (a, b) {
      const ta = String(a.created_at || '')
      const tb = String(b.created_at || '')
      if (ta !== tb) return ta < tb ? 1 : -1
      return String(b.id || '').localeCompare(String(a.id || ''))
    })
    .slice(0, limit)

  // join 题目：assignment 只是指针，题干在 questions 里
  const questionIds = filtered.map(function (row) {
    const data = isPlainObject(row.data) ? row.data : {}
    return asString(data.question_id, '')
  })
  const questionMap = await getManyByIds('questions', questionIds)

  // 题目归属试卷时，给定资料在试卷上（共享），这里批量取回补到作业上
  const paperIds = []
  for (const qid of Object.keys(questionMap)) {
    const qd = isPlainObject(questionMap[qid].data) ? questionMap[qid].data : {}
    const pid = asString(qd.paper_id, '').trim()
    if (pid && paperIds.indexOf(pid) === -1) paperIds.push(pid)
  }
  const paperMap = paperIds.length ? await getManyByIds('papers', paperIds) : {}

  const items = filtered.map(function (row) {
    const data = isPlainObject(row.data) ? row.data : {}
    const questionRow = questionMap[asString(data.question_id, '')] || null
    const merged = mergeAssignmentWithQuestion(row, questionRow, role)
    const qd = questionRow && isPlainObject(questionRow.data) ? questionRow.data : {}
    return applyPaperMaterial(merged, paperMap[asString(qd.paper_id, '')] || null)
  })

  return ok({
    items: items,
    total: items.length,
    scope_enforced: scopeEnforced,
    scope_note: scopeNote,
    role: role,
    identity_kind: ctx.kind
  })
}

async function enrichSubmissionItems(items) {
  const list = asArray(items).filter(function (item) { return isPlainObject(item) })
  if (!list.length) return list

  const questionIds = []
  const classIds = []
  list.forEach(function (item) {
    const qid = asString(item.question_id, '').trim()
    if (qid) questionIds.push(qid)
    const cid = asString(item.class_id, '').trim()
    if (cid) classIds.push(cid)
  })
  const questionMap = await getManyByIds('questions', questionIds)
  const classMap = await getManyByIds('classes', classIds)

  const paperIds = []
  Object.keys(questionMap).forEach(function (qid) {
    const qRow = questionMap[qid]
    const qd = isPlainObject(qRow && qRow.data) ? qRow.data : {}
    const pid = asString(qd.paper_id, '').trim()
    if (pid) paperIds.push(pid)
  })
  list.forEach(function (item) {
    const pid = asString(item.paper_id, '').trim()
    if (pid) paperIds.push(pid)
  })
  const paperMap = await getManyByIds('papers', paperIds)
  const rubricKeys = []
  list.forEach(function (item) {
    const rid = asString(item.rubric_id, '').trim()
    const rv = item.rubric_version
    if (rid && rv !== undefined && rv !== null && rv !== '') rubricKeys.push(rid + '@v' + rv)
  })
  const rubricMap = await getManyByIds('rubrics', rubricKeys)

  return list.map(function (item) {
    const out = Object.assign({}, item)
    const qid = asString(out.question_id, '').trim()
    const qRow = qid ? questionMap[qid] : null
    const qd = isPlainObject(qRow && qRow.data) ? qRow.data : {}
    const cid = asString(out.class_id, '').trim()
    const cRow = cid ? classMap[cid] : null
    const cd = isPlainObject(cRow && cRow.data) ? cRow.data : {}
    const pid = asString(out.paper_id, '').trim() || asString(qd.paper_id, '').trim()
    const pRow = pid ? paperMap[pid] : null
    const pd = isPlainObject(pRow && pRow.data) ? pRow.data : {}
    const rid = asString(out.rubric_id, '').trim()
    const rv = out.rubric_version
    const rubricKey = rid && rv !== undefined && rv !== null && rv !== '' ? rid + '@v' + rv : ''
    const rubricRow = rubricKey ? rubricMap[rubricKey] : null
    const rd = isPlainObject(rubricRow && rubricRow.data) ? rubricRow.data : {}

    out.student_name = asString(out.student_name, '').trim() || '未知学员'
    out.student_no = asString(out.student_no, '').trim()
    out.class_name = asString(cd.name || cd.title, '') || asString(out.class_name, '').trim()
    out.question_no = asString(qd.question_no, '').trim()
    out.question_title = asString(qd.title, '').trim()
    out.question_type = asString(qd.question_type, '').trim() || asString(out.question_type, '').trim()
    out.paper_id = pid
    out.paper_title = asString(pd.title, '').trim()
    out.rubric_key = rubricKey
    out.rubric_title = asString(rd.title, '').trim()
    out.rubric_total_score = toScore(rd.total_score)
    out.rubric_rule_count = Array.isArray(rd.rules) ? rd.rules.length : null
    // 整卷提交（整份上传后按题切分）：父提交无题目，子提交属于父提交的某一题
    const paperParentId = asString(out.paper_submission_id, '').trim()
    const paperMode = asString(out.submission_mode, '').trim()
    out.is_paper_submission = paperSubmissionLib.isPaperSubmissionData(out)
    out.is_paper_child = Boolean(paperParentId) || paperMode === paperSubmissionLib.PAPER_CHILD_MODE
    out.paper_submission_id = out.is_paper_submission ? '' : paperParentId
    const parts = []
    if (out.paper_title) parts.push(out.paper_title)
    if (out.question_no) parts.push(out.question_no)
    if (out.question_title) parts.push(out.question_title)
    if (out.is_paper_submission) {
      parts.length = 0
      if (out.paper_title) parts.push(out.paper_title)
      parts.push('整份提交')
      if (Number(out.question_count) > 0) parts.push(String(Number(out.question_count)) + ' 题')
    }
    out.assignment_title = parts.join(' · ') || asString(out.assignment_title, '') || '未命名作业'
    return out
  })
}

function reportQuestionSortKey(row) {
  const data = isPlainObject(row && row.data) ? row.data : {}
  return paperQuestionNumber(data.question_no)
}

function computeDiff(aiSnapshot, teacherSnapshot) {
  return reviewDiff.computeDiff(aiSnapshot, teacherSnapshot)
}

async function syncPaperParentRollup(parentId) {
  const id = asString(parentId, '').trim()
  if (!id) return null
  const parent = await getById('submissions', id)
  if (!parent || !isPlainObject(parent.data) || parent.data.is_deleted === true) return null

  // 分页读取全部子提交再过滤软删除：多次重切累积的旧子提交不能把当前子提交挤出
  const childRows = await queryAll('submissions', function (q) {
    return q.eq('data->>paper_submission_id', id)
  }).catch(function () {
    return []
  })
  const children = childRows.filter(function (row) {
    const d = isPlainObject(row && row.data) ? row.data : {}
    return d.is_deleted !== true && paperSubmissionLib.isPaperChildData(d)
  })

  let finalScore = 0
  let maxScore = 0
  let hasFinal = false
  let reviewedCount = 0
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]
    const cd = isPlainObject(child.data) ? child.data : {}
    const max = toScore(cd.max_score)
    if (max !== null) maxScore += max
    if (cd.final_score !== null && cd.final_score !== undefined && cd.final_score !== '') {
      const fin = toScore(cd.final_score)
      if (fin !== null) {
        finalScore += fin
        hasFinal = true
      }
    }
    const reviewRows = await query('reviews', function (q) {
      return q.eq('data->>submission_id', child.id).order('created_at', { ascending: false }).limit(1)
    }).catch(function () {
      return []
    })
    const reviewData = reviewRows.length && isPlainObject(reviewRows[0].data) ? reviewRows[0].data : {}
    const teacherSnap = isPlainObject(reviewData.teacher_snapshot) ? reviewData.teacher_snapshot : null
    if (teacherSnap && Array.isArray(teacherSnap.rules) && teacherSnap.rules.length > 0) reviewedCount += 1
  }

  const total = children.length
  const summary = {
    final_score: hasFinal ? Math.round(finalScore * 1000) / 1000 : null,
    final_max_score: Math.round(maxScore * 1000) / 1000,
    paper_total_count: total,
    paper_reviewed_count: reviewedCount,
    paper_all_reviewed: total > 0 && reviewedCount >= total,
    paper_rollup_at: nowIso()
  }
  await patchData('submissions', id, function (data) {
    data.final_score = summary.final_score
    data.final_max_score = summary.final_max_score
    data.paper_total_count = summary.paper_total_count
    data.paper_reviewed_count = summary.paper_reviewed_count
    data.paper_all_reviewed = summary.paper_all_reviewed
    data.paper_rollup_at = summary.paper_rollup_at
    return data
  })
  return summary
}

/** 计算内部调用签名（HMAC-SHA256，WebCrypto，不直接 require） */
async function signStudentInternal(message, ts) {
  const secret = String(process.env.OPEN_SES_APP_SECRET || '').trim()
  if (!secret) return ''
  try {
    const subtle = globalThis.crypto && globalThis.crypto.subtle
    if (!subtle) return ''
    const encoder = new TextEncoder()
    const key = await subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const mac = await subtle.sign('HMAC', key, encoder.encode(String(message) + '|' + String(ts)))
    return Array.from(new Uint8Array(mac))
      .map(function (b) {
        return b.toString(16).padStart(2, '0')
      })
      .join('')
  } catch (error) {
    return ''
  }
}

/** 调用 student-api 内部处理通道（带签名；返回 null 表示调用失败或未配置） */
async function callStudentPaperInternal(action, payload, signMessage, waitMs) {
  const ts = Date.now()
  const sig = await signStudentInternal(signMessage, ts)
  if (!sig) return null
  const origins = []
  ;[process.env.OPEN_SES_DEV_ORIGIN, process.env.OPEN_SES_PROD_ORIGIN].forEach(function (origin) {
    const text = asString(origin, '').trim().replace(/\/+$/, '')
    if (text && /^https?:\/\//i.test(text) && origins.indexOf(text) === -1) origins.push(text)
  })
  const budget = Number(waitMs) > 0 ? Math.floor(Number(waitMs)) : 12000
  // 单次视觉调用最长 15s（方向）/12s（归属）+方向复核 5s，一页最坏约 32s；再留出网络与落库余量，
  // 但整体必须短于 api 函数 60s 时限，避免外层被平台掐断后前端只拿到网络错误。
  const clientBudget = Math.min(52000, budget + 33000)
  const startedAtCall = Date.now()
  for (let i = 0; i < origins.length; i += 1) {
    const remaining = clientBudget - (Date.now() - startedAtCall)
    if (remaining <= 1500) break
    const controller = new AbortController()
    const timer = setTimeout(function () { controller.abort() }, remaining)
    try {
      const response = await fetch(origins[i] + '/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: action,
          payload: Object.assign({ ts: ts, sig: sig, wait_ms: budget }, payload || {})
        }),
        signal: controller.signal
      })
      const text = await response.text()
      if (!response.ok) continue
      let body = null
      try {
        body = JSON.parse(text)
      } catch (error) {
        body = null
      }
      if (body && body.ok) return body.data || null
    } catch (error) {
      /* 尝试下一个来源地址 */
    } finally {
      clearTimeout(timer)
    }
  }
  return null
}

/** 教师侧触发指定整卷的后台处理：以 OPEN_SES_APP_SECRET 做 HMAC 签名调用 student-api 内部通道 */
async function kickStudentPaperProcessing(parentId, waitMs) {
  const id = asString(parentId, '').trim()
  if (!id) return null
  return callStudentPaperInternal('paper.processing.kick', { paper_submission_id: id }, id, waitMs)
}

/** 教师/管理员列表触发后台队列处理一批（受并发上限约束）：签名消息为 'queue' */
async function kickStudentPaperQueue(waitMs) {
  return callStudentPaperInternal('paper.processing.queue', {}, 'queue', waitMs)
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
  // 立即触发后台重新切分（不删除原图；只重新判方向/识别题目并切分）
  const reprocess = await callStudentPaperInternal(
    'paper.processing.kick',
    { paper_submission_id: parentId, reset_attempts: true, resplit: true },
    parentId,
    12000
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
    const reprocess = await callStudentPaperInternal(
      'paper.processing.kick',
      { paper_submission_id: parentId, reset_attempts: true, resplit: true },
      parentId,
      12000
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
  const retried = await callStudentPaperInternal(
    'paper.processing.kick',
    { paper_submission_id: submissionId, reset_attempts: true, resplit: resplit },
    submissionId,
    12000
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
  // 由服务端代为推进一段（最多约 12 秒）；推进完成后本次读取即可看到切片。
  if (
    parentId === row.id &&
    String(parentData.state || '') === 'queued_initial' &&
    parentData.split_done !== true &&
    parentData.is_deleted !== true
  ) {
    const kicked = await kickStudentPaperProcessing(parentId, 10000).catch(function () {
      return null
    })
    if (kicked && kicked.done !== true && !kicked.ok) {
      // 推进失败（例如未配置视觉模型）：不阻断读取，失败原因已写回父提交 auto_processing
    }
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
 * 统计口径（v0.1.183）：全量分页读取 submissions 后：
 * - 过滤软删除（is_deleted === true）的记录；
 * - 整卷提交只按父提交计 1 份：逐题切分子提交（带 paper_submission_id）不重复计数；
 * - 只有确实是「整卷父提交」或「普通单题提交」的有效记录才进入统计。
 */
async function listAllSubmissions() {
  try {
    return await queryAll('submissions')
  } catch (error) {
    return []
  }
}

function isEffectiveSubmissionRow(row) {
  const data = isPlainObject(row && row.data) ? row.data : {}
  if (data.is_deleted === true) return false
  if (asString(data.paper_submission_id, '').trim()) return false
  return true
}

function buildStateCounts(rows, baseFilter) {
  const out = {}
  for (let i = 0; i < STATES.length; i += 1) out[STATES[i]] = 0
  let counted = 0
  for (let i = 0; i < rows.length; i += 1) {
    if (!isEffectiveSubmissionRow(rows[i])) continue
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    if (baseFilter && asString(data.student_uid, '') !== baseFilter.student_uid) continue
    const state = asString(data.state, '')
    if (out[state] !== undefined) out[state] += 1
    counted += 1
  }
  return { by_state: out, counted: counted }
}

async function countSubmissionsByState(baseFilter) {
  const rows = await listAllSubmissions()
  const counted = buildStateCounts(rows, baseFilter)
  // queryAll 最多翻 50 页 × 200 条；达到上限时标记 sampled，提示统计可能被截断
  const sampled = rows.length >= MAX_LIMIT * 50
  return {
    by_state: counted.by_state,
    counted: counted.counted,
    sampled: sampled,
    sample_size: rows.length
  }
}

async function averageReviewSeconds() {
  const rows = await query('submission_events', function (q) {
    return q.order('created_at', { ascending: true }).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  const buckets = {}
  for (let i = 0; i < rows.length; i += 1) {
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    if (asString(data.type, '') === 'review_saved') continue
    const sid = asString(data.submission_id, '')
    if (!sid) continue
    const ts = Date.parse(asString(data.created_at || rows[i].created_at, ''))
    if (!Number.isFinite(ts)) continue
    const bucket = buckets[sid] || { pending: null, final: null }
    if (data.to === SUBMISSION_STATE.PENDING_REVIEW) {
      if (bucket.pending === null || ts < bucket.pending) bucket.pending = ts
    } else if (data.to === SUBMISSION_STATE.FINAL_REVIEWED) {
      if (bucket.final === null || ts < bucket.final) bucket.final = ts
    }
    buckets[sid] = bucket
  }

  let sum = 0
  let samples = 0
  Object.keys(buckets).forEach(function (sid) {
    const bucket = buckets[sid]
    if (bucket.pending !== null && bucket.final !== null && bucket.final >= bucket.pending) {
      sum += bucket.final - bucket.pending
      samples += 1
    }
  })

  if (samples === 0) return { seconds: null, samples: 0 }
  return { seconds: Math.round(sum / samples / 1000), samples: samples }
}

async function statsForStudent(uid) {
  const result = await countSubmissionsByState({ student_uid: uid })
  const byState = result.by_state

  let total = 0
  for (let i = 0; i < STATES.length; i += 1) total += byState[STATES[i]] || 0

  let todoCount = 0
  const todo = {}
  for (let i = 0; i < STUDENT_TODO_STATES.length; i += 1) {
    const state = STUDENT_TODO_STATES[i]
    const n = byState[state] || 0
    todo[state] = n
    todoCount += n
  }

  return ok({
    role: ROLES.STUDENT,
    scope: 'self',
    scope_enforced: true,
    student_uid: uid,
    by_state: byState,
    total: total,
    todo: {
      by_state: todo,
      continue_draft: byState[SUBMISSION_STATE.DRAFT] || 0,
      unread_report: byState[SUBMISSION_STATE.REPORTING] || 0,
      count: todoCount
    },
    sampled: result.sampled,
    sample_size: result.sample_size,
    generated_at: nowIso()
  })
}

async function statsForTeacher(uid) {
  const byState = await countSubmissionsByState(null)
  const pendingReview = byState.by_state[SUBMISSION_STATE.PENDING_REVIEW] || 0
  const manualPending = byState.by_state[SUBMISSION_STATE.MANUAL_PENDING] || 0
  const duration = await averageReviewSeconds()

  return ok({
    role: ROLES.TEACHER,
    scope: 'global',
    scope_enforced: false,
    scope_note: '老师统计为全局口径，班级范围由列表接口收敛',
    teacher_uid: uid,
    pending_review: pendingReview,
    manual_pending: manualPending,
    pending_total: pendingReview + manualPending,
    by_state: byState.by_state,
    avg_review_seconds: duration.seconds,
    avg_review_samples: duration.samples,
    counting_note: '已排除软删除记录；整卷提交按父提交计 1 份（逐题切片不重复计数）',
    sampled: byState.sampled,
    sample_size: byState.sample_size,
    generated_at: nowIso()
  })
}

async function statsForAdmin() {
  const rows = await listAllSubmissions()
  const counted = buildStateCounts(rows, null)

  let total = 0
  for (let i = 0; i < STATES.length; i += 1) total += counted.by_state[STATES[i]] || 0

  const classMap = {}
  for (let i = 0; i < rows.length; i += 1) {
    if (!isEffectiveSubmissionRow(rows[i])) continue
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    const cid = asString(data.class_id, '').trim() || '(未分班)'
    if (!classMap[cid]) classMap[cid] = { class_id: cid, total: 0, by_state: {} }
    classMap[cid].total += 1
    const st = asString(data.state, '').trim() || 'unknown'
    classMap[cid].by_state[st] = (classMap[cid].by_state[st] || 0) + 1
  }

  const byClass = Object.keys(classMap).map(function (key) {
    return classMap[key]
  })
  byClass.sort(function (a, b) {
    return b.total - a.total
  })
  const sampled = rows.length >= MAX_LIMIT * 50

  return ok({
    role: ROLES.ADMIN,
    scope: 'global',
    scope_enforced: false,
    scope_note: '管理员为全局视角，按设计不做班级过滤',
    counting_note: '已排除软删除记录；整卷提交按父提交计 1 份（逐题切片不重复计数）',
    by_state: counted.by_state,
    total: total,
    by_class: byClass,
    sampled: sampled,
    by_class_sampled: sampled,
    by_class_sample_size: rows.length,
    sample_size: rows.length,
    generated_at: nowIso()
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
    handlePaperPurge,
    draftRound3,
    draftRuleFromRaw,
    sanitizeDraftRubric,
    draftIsPending,
    draftIssueReport,
    draftRuleGroups,
    draftRubricIdFor,
    nextRubricVersionForId,
    draftQuestionNoDuplicated,
    handleQuestionDraftSave,
    handleQuestionFinalize,
    handleQuestionCreate,
    handleQuestionUpdate,
    handleQuestionList,
    buildQuestionStats,
    handleQuestionGet,
    handleAssignmentGet,
    handleAssignmentCreate,
    handlePaperAssignmentCreate,
    mergeAssignmentWithQuestion,
    handleAssignmentList,
    enrichSubmissionItems,
    reportQuestionSortKey,
    computeDiff,
    syncPaperParentRollup,
    handlePaperSubmissionGet,
    handlePaperProcessingIssues,
    handlePaperProcessingRetry,
    handlePaperProcessingQueueTick,
    handlePaperSubmissionDelete,
    handlePaperSubmissionRestore,
    handlePaperSliceReorder,
    countSubmissionsByState,
    averageReviewSeconds,
    statsForStudent,
    statsForTeacher,
    statsForAdmin
  }
}

module.exports = { createPaperHandlers }
