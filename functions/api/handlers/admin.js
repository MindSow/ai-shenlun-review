'use strict'

/**
 * 后台与身份管理 handler 组（薄 handler，自 functions/api/index.js 抽出）：
 * 健康检查、当前用户、状态迁移、单题提交、班级管理、统计、班级邀请码/加学员、
 * 学员列表/启停/登录/校验/登出。
 *
 * 依赖由入口在加载时注入（DB 原语、鉴权、状态机适配、审计），模块自身不持有连接或密钥。
 * 保持原 action 名、返回信封与错误码不变。
 */
function createAdminHandlers(deps) {
  const {
    AI_MAX_ANSWER_CHARS,
    APP_VERSION,
    COLLECTIONS,
    COLLECTIONS_EXPECTED,
    MAX_LIMIT,
    PLATFORM_CONFIG,
    ROLES,
    ROLE_WHITELIST,
    STATES,
    STATE_TIMESTAMP_FIELD,
    SUBMISSION_STATE,
    TRANSITIONS,
    applyTransition,
    asString,
    currentIdentity,
    ensureClassInviteCode,
    fail,
    getById,
    hasAnyAdmin,
    insertRow,
    isPlainObject,
    loadScopedClassIds,
    loadStudentClassIds,
    nowIso,
    ok,
    patchData,
    pickLimit,
    project,
    projectList,
    query,
    queryAll,
    rdb,
    requireIdentity,
    requireStudent,
    resolveActor,
    statsForAdmin,
    statsForStudent,
    statsForTeacher,
    storedRole,
    studentAuth,
    tableOf,
    teacherClassScopeError,
    toScore,
    writeAudit
  } = deps || {}

async function handleHealth() {
  return ok({
    ok: true,
    version: APP_VERSION,
    now: nowIso(),
    database_mode: (PLATFORM_CONFIG && PLATFORM_CONFIG.database_mode) || 'unknown',
    data_api: 'rdb',
    identity_available: Boolean(currentIdentity()),
    states: STATES.slice(),
    transitions: TRANSITIONS,
    collections_expected: COLLECTIONS_EXPECTED.slice(),
    tables_resolved: COLLECTIONS.reduce(function (acc, name) {
      acc[name] = tableOf(name)
      return acc
    }, {})
  })
}

async function handleUserMe() {
  const identity = requireIdentity()
  const row = await getById('users', identity.uid)
  const data = isPlainObject(row && row.data) ? row.data : {}

  let role = asString(data.role, '').trim()
  let roleSource = 'users'
  if (ROLE_WHITELIST.indexOf(role) === -1) {
    role = ''
    roleSource = row ? 'users.role_missing' : 'users.row_missing'
  }

  // 把「系统里有没有管理员」一并告诉前端：
  // 用户在角色不对时能立刻知道自己是「有管理员可求助」还是「系统还没初始化」。
  const adminExists = await hasAnyAdmin()

  return ok({
    uid: identity.uid,
    open_id: identity.open_id,
    signed_in: true,
    name: asString(data.name || data.nickname || data.real_name, ''),
    picture: asString(data.picture || data.avatar_url, ''),
    role: role,
    role_source: roleSource,
    user_record_exists: Boolean(row),
    admin_exists: adminExists,
    can_self_assign: !adminExists,
    can_manage_roles: role === ROLES.ADMIN,
    generated_at: nowIso()
  })
}

async function handleTransition(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor
  const submissionId = asString(payload.submission_id, '').trim()
  const to = asString(payload.to, '').trim()

  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  if (!to) return fail('BAD_ARGUMENT', '缺少目标状态')
  if (STATES.indexOf(to) === -1) {
    return fail('BAD_ARGUMENT', '目标状态不合法', { to: to, states: STATES.slice() })
  }

  const submission = await getById('submissions', submissionId)
  if (!submission) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const ownerId = asString(submission.owner_id, '')
  const role = ctx.role
  if (ownerId && ownerId !== actor.uid && role === ROLES.STUDENT) {
    return fail('FORBIDDEN', '学员不能操作他人的提交', {
      submission_id: submissionId,
      identity_kind: ctx.kind
    })
  }

  // 学员只能把提交推进到「待初批」，不能自己往后推（审核、报告由老师驱动）。
  // 这条是状态机铁律的延伸：前端不能跳步，学员更不行。
  if (role === ROLES.STUDENT && to !== SUBMISSION_STATE.QUEUED_INITIAL) {
    return fail('FORBIDDEN', '学员只能提交待批改，不能推进到该状态', {
      to: to,
      allowed: [SUBMISSION_STATE.QUEUED_INITIAL]
    })
  }

  const result = await applyTransition(submission, to, asString(payload.reason, ''), actor)
  return ok(result)
}

async function handleSubmissionCreate(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor

  const assignmentId = asString(payload.assignment_id, '').trim()
  if (!assignmentId) return fail('BAD_ARGUMENT', '缺少 assignment_id')

  const assignment = await getById('assignments', assignmentId)
  if (!assignment) {
    return fail('ASSIGNMENT_NOT_FOUND', '作业不存在', { assignment_id: assignmentId })
  }

  const assignmentData = isPlainObject(assignment.data) ? assignment.data : {}

  // 满分以发布快照为准；快照缺失时回落到题目当前值。
  // 为什么优先快照：题目日后可能改采分点版本或改分值，
  // 但这次提交必须按发布当时的标准计分，否则历史分数会被悄悄改掉。
  const questionId = asString(assignmentData.question_id, '')
  const questionRow = questionId ? await getById('questions', questionId) : null
  const questionData = isPlainObject(questionRow && questionRow.data) ? questionRow.data : {}

  let maxScore = toScore(assignmentData.total_score)
  if (maxScore === null) maxScore = toScore(questionData.total_score)

  // 采分点版本快照：作业发布时记下的版本，用于 AI 初批
  const rubricId = asString(assignmentData.rubric_id, '') || asString(questionData.rubric_id, '')
  const rubricVersion =
    assignmentData.rubric_version === undefined || assignmentData.rubric_version === null
      ? questionData.rubric_version === undefined ? null : questionData.rubric_version
      : assignmentData.rubric_version

  // 学员只能提交自己班级的作业：班级来自学员记录，不接受参数指定
  if (ctx.kind === 'student') {
    const assignmentClassId = asString(assignmentData.class_id, '')
    if (!ctx.student.class_id || assignmentClassId !== ctx.student.class_id) {
      return fail('FORBIDDEN', '该作业不属于你的班级', {
        assignment_id: assignmentId,
        assignment_class_id: assignmentClassId,
        your_class_id: ctx.student.class_id || '(未登记班级)'
      })
    }
  }

  // 可选：随提交一起写入作答文本。
  // 为什么需要：AI 初批必须拿到 answer_text，而 OCR 通路尚未接入；
  // 允许在创建提交时带上文本，避免"提交存在但无法批改"的空转。
  const answerText = asString(payload.answer_text, '').trim()
  if (answerText.length > AI_MAX_ANSWER_CHARS) {
    return fail('ANSWER_TOO_LONG', '作答文本超出单次批改上限', {
      length: answerText.length,
      max: AI_MAX_ANSWER_CHARS
    })
  }

  // 同一学员同一作业不允许重复创建草稿提交（避免列表/统计混乱与重复计分）
  const existingDrafts = await query('submissions', function (q) {
    return q
      .eq('data->>assignment_id', assignmentId)
      .eq('data->>student_uid', actor.uid)
      .eq('data->>state', SUBMISSION_STATE.DRAFT)
      .limit(1)
  })
  if (existingDrafts.length) {
    return fail('SUBMISSION_DRAFT_EXISTS', '该作业已有待提交草稿，请继续使用原提交或先提交它', {
      submission_id: existingDrafts[0].id
    })
  }

  const record = await insertRow('submissions', actor.uid, {
    assignment_id: assignmentId,
    question_id: questionId || null,
    student_uid: actor.uid,
    student_name: ctx.kind === 'student' ? ctx.student.name : '',
    student_no: ctx.kind === 'student' ? ctx.student.student_no : '',
    identity_kind: ctx.kind,
    class_id: ctx.kind === 'student'
      ? ctx.student.class_id
      : asString(assignmentData.class_id, ''),
    // 评分依据快照：提交时即冻结，后续改题不影响本次计分
    rubric_id: rubricId || null,
    rubric_version: rubricVersion === undefined ? null : rubricVersion,
    // 新建即草稿；状态迁移必须走 transition，这里不做任何跳步
    state: SUBMISSION_STATE.DRAFT,
    max_score: maxScore,
    final_score: null,
    answer_text: answerText || null,
    answer_length: answerText ? answerText.length : 0,
    created_at: nowIso()
  })

  await insertRow('submission_events', actor.uid, {
    submission_id: record.id,
    type: 'created',
    from: '',
    to: SUBMISSION_STATE.DRAFT,
    actor_uid: actor.uid,
    actor_source: 'gateway',
    reason: '',
    created_at: nowIso()
  }).catch(function (error) {
    console.error('[api] submission_events(created) 写入失败', error && error.message)
    return null
  })

  return ok(project(record))
}

async function handleClassList(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  const limit = pickLimit(payload.limit, 50)
  let scopeEnforced = false
  let scopeNote = ''

  if (role === ROLES.STUDENT) {
    const classIds = await loadStudentClassIds(actor.uid)
    if (!classIds.length) {
      return ok({
        items: [],
        total: 0,
        role: role,
        scope_enforced: true,
        scope_note: 'class_members 里未找到该学员的班级'
      })
    }
    const rows = await query('classes', function (q) {
      return q.order('created_at', { ascending: false }).limit(limit)
    })
    const filtered = rows.filter(function (row) {
      return classIds.indexOf(row.id) !== -1
    })
    return ok({ items: projectList(filtered), total: filtered.length, role: role, scope_enforced: true })
  }

  if (role === ROLES.TEACHER) {
    const classIds = await loadScopedClassIds('teacher_scopes', actor.uid)
    scopeEnforced = classIds.length > 0
    if (!scopeEnforced) scopeNote = 'teacher_scopes 为空，未做班级过滤'
    const rows = await query('classes', function (q) {
      return q.order('created_at', { ascending: false }).limit(limit)
    })
    const filtered = classIds.length
      ? rows.filter(function (row) {
          return classIds.indexOf(row.id) !== -1
        })
      : rows
    return ok({
      items: projectList(filtered),
      total: filtered.length,
      role: role,
      scope_enforced: scopeEnforced,
      scope_note: scopeNote
    })
  }

  const rows = await query('classes', function (q) {
    return q.order('created_at', { ascending: false }).limit(limit)
  })

  return ok({
    items: projectList(rows),
    total: rows.length,
    role: role || 'unspecified',
    scope_enforced: false,
    scope_note: '管理员为全局视角，按设计不做班级过滤'
  })
}

async function handleClassCreate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN) {
    return fail('FORBIDDEN', '仅管理员可新建班级', { caller_role: role || '(未登记)' })
  }

  const name = asString(payload.name, '').trim()
  if (!name) return fail('BAD_ARGUMENT', '班级名称不能为空')
  if (name.length > 100) return fail('BAD_ARGUMENT', '班级名称过长（上限 100 字）')

  const at = nowIso()
  const record = await insertRow('classes', actor.uid, {
    name: name,
    note: asString(payload.note, '').trim(),
    teacher_uid: asString(payload.teacher_uid, '').trim() || actor.uid,
    // 建班即发邀请码：学员靠它登录，省掉一次单独操作
    invite_code: studentAuth.generateInviteCode(6),
    invite_code_created_at: at,
    created_at: at
  })

  await writeAudit(actor, 'class.create', { class_id: record.id, name: name })

  const created = asString((record.data || {}).invite_code, '')

  return ok(
    Object.assign(project(record), {
      invite_code: created,
      note: '班级已创建。把邀请码发给学员，配合姓名与手机后四位即可登录学员端。'
    })
  )
}

async function handleClassMembers(payload) {
  const actor = requireIdentity()
  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id')

  const role = await storedRole(actor.uid)
  let scopeEnforced = false
  let allowed = true

  if (role === ROLES.TEACHER) {
    const classIds = await loadScopedClassIds('teacher_scopes', actor.uid)
    if (classIds.length > 0) {
      scopeEnforced = true
      allowed = classIds.indexOf(classId) !== -1
    }
  } else if (role === ROLES.STUDENT) {
    scopeEnforced = true
    const classIds = await loadStudentClassIds(actor.uid)
    allowed = classIds.indexOf(classId) !== -1
  }

  if (!allowed) {
    return fail('FORBIDDEN', '无权查看该班级成员', {
      class_id: classId,
      scope_enforced: scopeEnforced
    })
  }

  // 分页读取班级全部成员（不再固定 200 上限，班级人数增长后成员列表不会被截断）
  const rows = (await queryAll('class_members', function (q) {
    return q.eq('data->>class_id', classId)
  }).catch(function () {
    return []
  })).sort(function (a, b) {
    const ta = String(a.created_at || '')
    const tb = String(b.created_at || '')
    if (ta !== tb) return ta < tb ? -1 : 1
    return String(a.id || '').localeCompare(String(b.id || ''))
  })

  return ok({
    class_id: classId,
    items: projectList(rows),
    total: rows.length,
    scope_enforced: scopeEnforced
  })
}

async function handleStats(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)

  const claimed = asString(payload.role, '').trim()
  if (claimed && ROLE_WHITELIST.indexOf(claimed) === -1) {
    return fail('ROLE_NOT_ALLOWED', '角色不在允许的白名单内', {
      role: claimed,
      allowed: ROLE_WHITELIST.slice()
    })
  }
  if (claimed && role && claimed !== role) {
    return fail('ROLE_MISMATCH', '请求角色与服务端登记角色不一致，已拒绝', {
      claimed: claimed,
      stored_role_available: true
    })
  }

  if (role === ROLES.STUDENT) return statsForStudent(actor.uid)
  if (role === ROLES.TEACHER) return statsForTeacher(actor.uid)
  if (role === ROLES.ADMIN) return statsForAdmin()

  return fail('ROLE_REQUIRED', '当前身份未登记角色，无法返回统计口径', {
    allowed: ROLE_WHITELIST.slice()
  })
}

async function handleClassInviteCode(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可查看邀请码', { caller_role: role || '(未登记)' })
  }

  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id')

  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)

  const result = await ensureClassInviteCode(classId, actor, {
    regenerate: payload.regenerate === true
  })

  if (!result.ok) {
    return fail(
      result.reason === 'class_not_found' ? 'CLASS_NOT_FOUND' : 'INVITE_CODE_FAILED',
      result.reason === 'class_not_found' ? '班级不存在' : '邀请码处理失败',
      { class_id: classId, reason: result.reason }
    )
  }

  if (result.rotated) {
    await writeAudit(actor, 'class.inviteCode.rotate', { class_id: classId })
  }

  return ok({
    class_id: classId,
    invite_code: result.invite_code,
    created: result.created,
    rotated: result.rotated,
    note: result.rotated
      ? '已重置邀请码，旧码立即失效，已登记学员的邀请码也已同步更新。'
      : '把邀请码发给学员，配合姓名与手机后四位即可登录。'
  })
}

async function handleClassAddStudent(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可登记学员', { caller_role: role || '(未登记)' })
  }

  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id')

  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)

  const checked = studentAuth.validateLoginInput({
    invite_code: 'PLACEHOLDER', // 邀请码来自班级，不由调用方提供
    name: payload.name,
    phone_suffix: payload.phone_suffix
  })

  if (!checked.ok) {
    const problems = checked.problems.filter(function (item) {
      return item.field !== 'invite_code'
    })
    return fail('BAD_ARGUMENT', '学员信息不完整', { problems: problems })
  }

  const normalized = checked.normalized
  const codeResult = await ensureClassInviteCode(classId, actor)
  if (!codeResult.ok) {
    return fail(
      codeResult.reason === 'class_not_found' ? 'CLASS_NOT_FOUND' : 'INVITE_CODE_FAILED',
      codeResult.reason === 'class_not_found' ? '班级不存在' : '无法为该班级生成邀请码',
      { class_id: classId, reason: codeResult.reason }
    )
  }

  const classData = isPlainObject(codeResult.row && codeResult.row.data) ? codeResult.row.data : {}

  // 同班同姓名同后四位视为重复登记
  // 分页读取本班全部学员记录：人数超过单页上限后仍能检出同班同姓名同后四位重复登记
  const existing = await queryAll('students', function (q) {
    return q.eq('data->>class_id', classId)
  }).catch(function () {
    return []
  })

  const duplicate = existing.find(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return (
      studentAuth.normalizeName(d.name) === normalized.name &&
      studentAuth.normalizePhoneSuffix(d.phone_suffix) === normalized.phone_suffix
    )
  })

  if (duplicate) {
    return fail('STUDENT_DUPLICATE', '该学员已在此班级登记', {
      student_id: duplicate.id,
      name: normalized.name,
      hint: '如需修改信息请先停用原记录。'
    })
  }

  const at = nowIso()
  const record = await insertRow('students', actor.uid, {
    name: normalized.name,
    phone_suffix: normalized.phone_suffix,
    class_id: classId,
    class_name: asString(classData.name, ''),
    invite_code: codeResult.invite_code,
    student_no: asString(payload.student_no, '').trim(),
    status: 'active',
    created_by: actor.uid,
    created_at: at
  })

  await writeAudit(actor, 'class.addStudent', {
    class_id: classId,
    student_id: record.id,
    name: normalized.name
  })

  return ok({
    student: project(record),
    invite_code: codeResult.invite_code,
    note: '已登记。请把班级邀请码告知学员，配合姓名与手机后四位登录。'
  })
}

async function handleStudentList(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可查看学员名单', { caller_role: role || '(未登记)' })
  }

  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id')

  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)

  const rows = await queryAll('students', function (q) {
    return q.eq('data->>class_id', classId)
  })
  rows.sort(function (a, b) { return String(a.created_at || '').localeCompare(String(b.created_at || '')) })

  // 输出时**不含**任何凭证字段（token 哈希、过期时间都不下发）
  const items = rows.map(function (row) {
    const data = isPlainObject(row.data) ? row.data : {}
    return {
      _id: row.id,
      id: row.id,
      name: asString(data.name, ''),
      phone_suffix: asString(data.phone_suffix, ''),
      student_no: asString(data.student_no, ''),
      status: asString(data.status, 'active'),
      created_at: row.created_at,
      last_login_at: asString(data.last_login_at, ''),
      has_session: Boolean(asString(data.session_token_hash, ''))
    }
  })

  return ok({ class_id: classId, items: items, total: items.length })
}

async function handleStudentSetStatus(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可操作学员状态', { caller_role: role || '(未登记)' })
  }

  const studentId = asString(payload.student_id, '').trim()
  if (!studentId) return fail('BAD_ARGUMENT', '缺少 student_id')

  if (role === ROLES.TEACHER) {
    const studentRow = await getById('students', studentId)
    if (!studentRow) return fail('STUDENT_NOT_FOUND', '学员不存在', { student_id: studentId })
    const sData = isPlainObject(studentRow.data) ? studentRow.data : {}
    const scopeErr = await teacherClassScopeError(actor, role, asString(sData.class_id, ''))
    if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)
  }

  const status = asString(payload.status, '').trim()
  if (status !== 'active' && status !== 'disabled') {
    return fail('BAD_ARGUMENT', 'status 只能是 active 或 disabled', { status: status })
  }

  const patched = await patchData('students', studentId, function (data) {
    data.status = status
    data.status_updated_at = nowIso()
    data.status_updated_by = actor.uid
    if (status === 'disabled') {
      // 停用即踢下线：清空 session，旧 token 立刻失效
      data.session_token_hash = ''
      data.session_expires_at = ''
    }
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })

  if (!patched.ok) {
    return fail('STUDENT_NOT_FOUND', '学员不存在或更新失败', { student_id: studentId, reason: patched.reason })
  }

  await writeAudit(actor, 'student.setStatus', { student_id: studentId, status: status })

  return ok({
    student_id: studentId,
    status: status,
    note: status === 'disabled' ? '已停用，该学员的登录凭证已失效。' : '已恢复启用。'
  })
}

async function handleStudentLogin(payload) {
  const checked = studentAuth.validateLoginInput(payload)
  if (!checked.ok) {
    return fail('BAD_ARGUMENT', '登录信息不完整', { problems: checked.problems })
  }

  const normalized = checked.normalized
  const hasInviteCode = Boolean(normalized.invite_code)

  // 填了邀请码按邀请码查；未填按手机后四位查（再按姓名+后四位筛选）
  const candidates = await queryAll('students', function (q) {
    return hasInviteCode
      ? q.eq('data->>invite_code', normalized.invite_code)
      : q.eq('data->>phone_suffix', normalized.phone_suffix)
  })

  if (hasInviteCode && !candidates.length) {
    return fail('INVITE_CODE_NOT_FOUND', '邀请码无效，请向老师确认', {
      invite_code: normalized.invite_code
    })
  }

  const matches = studentAuth.findMatchingStudents(candidates, normalized)
  if (!matches.length) {
    // 不透露「邀请码对但姓名/手机不对」，避免被用来枚举同学信息
    return fail(
      'STUDENT_NOT_MATCHED',
      hasInviteCode
        ? '邀请码、姓名或手机后四位不匹配，请核对后重试'
        : '姓名或手机后四位不匹配，请核对后重试',
      {
        hint: '请确认姓名与手机后四位和老师登记的信息完全一致。若确认无误仍无法登录，请联系老师核对登记信息。'
      }
    )
  }
  if (matches.length > 1) {
    // 未填邀请码且同名同手机后四位有多名学员时，不擅自选一个
    return fail('STUDENT_AMBIGUOUS', '存在多名姓名与手机后四位相同的学员，请填写班级邀请码或联系老师', {
      hint: '邀请码可留空；若知道所在班级的邀请码，填上即可直接登录。'
    })
  }

  const matched = matches[0]
  const matchedData = isPlainObject(matched.data) ? matched.data : {}
  const matchedStatus = asString(matchedData.status, 'active').trim()
  if (matchedStatus && matchedStatus !== 'active') {
    return fail('STUDENT_DISABLED', '该学员已被停用，无法登录', { student_id: matched.id })
  }
  const session = studentAuth.buildSession({})
  const at = nowIso()

  // 写入 session 哈希。token 明文只返回给客户端，不落库。
  const patched = await patchData('students', matched.id, function (data) {
    data.session_token_hash = session.token_hash
    data.session_issued_at = session.issued_at
    data.session_expires_at = session.expires_at
    data.last_login_at = at
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })

  if (!patched.ok) {
    return fail('STUDENT_LOGIN_WRITE_FAILED', '登录凭证写入失败，请重试', {
      reason: patched.reason
    })
  }

  await writeAudit(
    { uid: 'student:' + matched.id, name: normalized.name },
    'student.login',
    {
      student_id: matched.id,
      class_id: asString(matchedData.class_id, ''),
      name: normalized.name
    }
  )

  return ok({
    student_token: session.token,
    expires_at: session.expires_at,
    student: {
      id: matched.id,
      name: asString(matchedData.name, ''),
      class_id: asString(matchedData.class_id, ''),
      class_name: asString(matchedData.class_name, ''),
      student_no: asString(matchedData.student_no, '')
    },
    note: '凭证 7 天内有效，换设备需重新登录。'
  })
}

async function handleStudentMe(payload) {
  const ctx = await requireStudent(payload)
  const data = ctx.data

  const expiresAt = asString(data.session_expires_at, '')
  const remaining = Date.parse(expiresAt) - Date.now()

  return ok({
    signed_in: true,
    student: {
      id: ctx.student._id,
      name: asString(data.name, ''),
      class_id: asString(data.class_id, ''),
      class_name: asString(data.class_name, ''),
      student_no: asString(data.student_no, '')
    },
    expires_at: expiresAt,
    remaining_ms: Number.isFinite(remaining) ? remaining : null
  })
}

async function handleStudentLogout(payload) {
  const ctx = await requireStudent(payload)

  const patched = await patchData('students', ctx.student._id, function (data) {
    data.session_token_hash = ''
    data.session_expires_at = ''
    data.logged_out_at = nowIso()
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })

  return ok({
    logged_out: patched.ok,
    note: patched.ok ? '已退出，凭证立即失效。' : '退出时写入失败，但本地凭证应已清除。'
  })
}

  return {
    handleHealth,
    handleUserMe,
    handleTransition,
    handleSubmissionCreate,
    handleClassList,
    handleClassCreate,
    handleClassMembers,
    handleStats,
    handleClassInviteCode,
    handleClassAddStudent,
    handleStudentList,
    handleStudentSetStatus,
    handleStudentLogin,
    handleStudentMe,
    handleStudentLogout
  }
}

module.exports = { createAdminHandlers }
