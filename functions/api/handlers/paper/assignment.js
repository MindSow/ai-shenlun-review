'use strict'

/**
 * functions/api/handlers/paper/assignment.js
 *
 * 作业：读取/新建/按试卷整套发布/列表 + 提交可读标签补全/差异/父提交汇总（自 handlers/paper.js 拆出，只搬不改）。
 */

function createAssignmentHandlers(deps, siblings) {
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
  const { draftIsPending } = siblings || {}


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

  return {
    handleAssignmentGet,
    handleAssignmentCreate,
    handlePaperAssignmentCreate,
    mergeAssignmentWithQuestion,
    handleAssignmentList,
    enrichSubmissionItems,
    reportQuestionSortKey,
    computeDiff,
    syncPaperParentRollup
  }
}

module.exports = { createAssignmentHandlers }
