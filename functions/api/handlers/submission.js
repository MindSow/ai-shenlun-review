'use strict'

/**
 * 提交/审核 handler 组（薄 handler，自 functions/api/index.js 抽出）：
 * 提交列表/详情（submission.list/get，补全可读标签）、作答页图片懒加载（page.image，
 * 单页鉴权）、老师修正作答文本（submission.answer.set）、新建更正版本（submission.revise）、
 * 审核读取/保存（review.get/save，老师终审确认写回与整卷父提交汇总）。
 *
 * 可见性/整卷投影/差异与状态机纯逻辑在 shared/backend 与 modules 门面；本模块只编排
 * 鉴权、班级范围、读写、乐观锁、快照冻结与审计。依赖由入口在加载时注入（DB 原语、
 * 鉴权、审计、共享内核门面），模块自身不持有连接或密钥。action 名与返回/错误码不变。
 */
function createSubmissionHandlers(deps) {
  const {
    AI_MAX_ANSWER_CHARS,
    allowedTransitions,
    applyTransition,
    asArray,
    asString,
    ATTRIBUTIONS,
    CANDIDATE_POOL_ATTRIBUTIONS,
    canTransition,
    computeDiff,
    crypto,
    enrichSubmissionItems,
    fail,
    getById,
    grading,
    insertRow,
    isPlainObject,
    loadScopedClassIds,
    MAX_LIMIT,
    nowIso,
    ok,
    paperSubmissionLib,
    patchData,
    pickLimit,
    project,
    projectList,
    query,
    queryAll,
    requireStaffRole,
    resolveActor,
    REVIEW_QUEUE_STATES,
    ROLES,
    stateOf,
    STATES,
    stripPageImage,
    SUBMISSION_STATE,
    syncPaperParentRollup,
    teacherClassScopeError,
    toScore,
    writeAudit,
  } = deps || {}

/** 教师/管理员列表加载时触发后台队列处理一段（HMAC 签名内部调用 student-api；非学员端） */
async function kickStudentPaperQueueFromList(waitMs) {
  const secret = String(process.env.OPEN_SES_APP_SECRET || '').trim()
  if (!secret) return null
  try {
    const subtle = globalThis.crypto && globalThis.crypto.subtle
    if (!subtle) return null
    const encoder = new TextEncoder()
    const ts = Date.now()
    const key = await subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const mac = await subtle.sign('HMAC', key, encoder.encode('queue|' + String(ts)))
    const sig = Array.from(new Uint8Array(mac))
      .map(function (b) {
        return b.toString(16).padStart(2, '0')
      })
      .join('')
    const origins = []
    ;[process.env.OPEN_SES_DEV_ORIGIN, process.env.OPEN_SES_PROD_ORIGIN].forEach(function (origin) {
      const text = asString(origin, '').trim().replace(/\/+$/, '')
      if (text && /^https?:\/\//i.test(text) && origins.indexOf(text) === -1) origins.push(text)
    })
    const budget = Number(waitMs) > 0 ? Math.floor(Number(waitMs)) : 8000
    for (let i = 0; i < origins.length; i += 1) {
      const controller = new AbortController()
      const timer = setTimeout(function () { controller.abort() }, budget + 8000)
      try {
        const response = await fetch(origins[i] + '/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'paper.processing.queue',
            payload: { ts: ts, sig: sig, wait_ms: budget, background: true }
          }),
          signal: controller.signal
        })
        if (!response.ok) continue
        const body = await response.json()
        if (body && body.ok) return body.data || null
      } catch (error) {
        /* 尝试下一个来源地址 */
      } finally {
        clearTimeout(timer)
      }
    }
  } catch (error) {
    return null
  }
  return null
}

async function handleSubmissionList(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor
  const role = ctx.role
  const scope = asString(payload.scope, '').trim()
  const limit = pickLimit(payload.limit, 50)

  const rawState = payload.state
  const requested = Array.isArray(rawState)
    ? rawState.map(function (item) {
        return asString(item, '').trim()
      })
    : rawState
      ? [asString(rawState, '').trim()]
      : []

  for (let i = 0; i < requested.length; i += 1) {
    if (requested[i] && STATES.indexOf(requested[i]) === -1) {
      return fail('BAD_ARGUMENT', '状态筛选值不合法', {
        state: requested[i],
        states: STATES.slice()
      })
    }
  }

  let states = requested.filter(Boolean)
  if (scope === 'review_queue' && states.length === 0) {
    states = REVIEW_QUEUE_STATES.slice()
  }

  let scopeEnforced = false
  let scopeNote = ''

  if (scope === 'mine') {
    scopeEnforced = true
    scopeNote = '按当前登录身份过滤'
  } else if (scope === 'review_queue') {
    if (role === ROLES.STUDENT) {
      return fail('FORBIDDEN', '学员不能访问审核队列')
    }
    scopeNote = '审核队列：待审核 + 待人工批改'
  } else if (role === ROLES.STUDENT) {
    // 学员未显式指定 scope 时也必须收敛到本人数据，不能返回全量
    scopeEnforced = true
    scopeNote = '学员按当前登录身份过滤（默认）'
  } else {
    scopeNote = '未指定 scope，按角色全量返回（非安全拦截）'
  }

  if (scope === 'review_queue' && role === ROLES.TEACHER) {
    const classIds = await loadScopedClassIds('teacher_scopes', actor.uid)
    if (classIds.length > 0) {
      scopeEnforced = true
      scopeNote = '按 teacher_scopes 内的班级过滤'
    }
  }

  // 不能先按 updated_at 取前 limit 行再过滤：软删除的切片/子提交与旧草稿同样占据最近更新时间，
  // 会把更早的有效提交挤出列表（AI 初批里学员的提交突然“消失”）。改为按 id 游标取全量后在内存排序、过滤、截断。
  const rows = (await queryAll('submissions')).slice().sort(function (a, b) {
    const ua = String((a && (a.updated_at || a.created_at)) || '')
    const ub = String((b && (b.updated_at || b.created_at)) || '')
    if (ua !== ub) return ua < ub ? 1 : -1
    return String((b && b.id) || '') < String((a && a.id) || '') ? -1 : 1
  })

  // 软删除的记录（例如整卷重新切分时作废的旧草稿子提交）不进入任何列表
  let filtered = rows.filter(function (row) {
    const data = isPlainObject(row && row.data) ? row.data : {}
    return data.is_deleted !== true
  })
  if (scope === 'mine' || (role === ROLES.STUDENT && scope !== 'review_queue')) {
    filtered = filtered.filter(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      return asString(data.student_uid, '') === actor.uid
    })
  } else if (role === ROLES.TEACHER && scopeEnforced) {
    // 老师配置了 teacher_scopes：实际按范围班级过滤，而不是只在返回里声称已过滤
    const scoped = await loadScopedClassIds('teacher_scopes', actor.uid)
    filtered = filtered.filter(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      return scoped.indexOf(asString(data.class_id, '').trim()) !== -1
    })
  }
  if (states.length) {
    filtered = filtered.filter(function (row) {
      return states.indexOf(stateOf(row)) !== -1
    })
  }
  // 可选按学员筛选（AI 初批工作台支持按学生维度选提交；不传则保持原有行为）
  const filterStudentUid = asString(payload.student_uid, '').trim()
  if (filterStudentUid) {
    filtered = filtered.filter(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      return asString(data.student_uid, '') === filterStudentUid
    })
  }

  if (filtered.length > limit) filtered = filtered.slice(0, limit)
  const items = await enrichSubmissionItems(projectList(filtered))

  // 列表里存在待后台处理的整卷提交时，顺带推进后台队列一段（受并发上限约束；不改变本次返回）
  const hasPendingPaper = items.some(function (item) {
    const paperMode = item && item.submission_mode === 'paper'
    return Boolean(paperMode) && String(item.state || '') === 'queued_initial' && item.split_done !== true
  })
  if (hasPendingPaper) {
    await kickStudentPaperQueueFromList(8000).catch(function () {
      return null
    })
  }

  return ok({
    items: items,
    total: items.length,
    states: states,
    scope: scope || 'all',
    role: role,
    scope_enforced: scopeEnforced,
    scope_note: scopeNote
  })
}

async function handleSubmissionGet(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor
  const submissionId = asString(payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const submission = await getById('submissions', submissionId)
  if (!submission) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const data = isPlainObject(submission.data) ? submission.data : {}
  const studentUid = asString(data.student_uid, '')
  const role = ctx.role

  // 学员只能看自己的；老师/管理员可看（班级范围由列表接口收敛）
  if (role === ROLES.STUDENT && studentUid && studentUid !== actor.uid) {
    return fail('FORBIDDEN', '无权查看该提交', {
      submission_id: submissionId,
      identity_kind: ctx.kind
    })
  }

  const pages = await query('submission_pages', function (q) {
    return q.eq('data->>submission_id', submissionId).order('data->>page_no', { ascending: true })
  }).catch(function () {
    return []
  })
  // 软删除的旧页（重新上传/删除后作废）不返回到前端，避免列表出现点不开的作答图片
  const livePages = asArray(pages).filter(function (row) {
    const d = isPlainObject(row && row.data) ? row.data : {}
    return d.is_deleted !== true
  })

  const reviews = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  }).catch(function () {
    return []
  })

  const decorated = await enrichSubmissionItems([project(submission)])

  return ok({
    submission: decorated[0] || project(submission),
    // 整卷提交（父提交或逐题切分子提交）可能挂多张原图/重复切片：
    // 不下发图片本体（按页用 page.image 取），避免响应超限
    pages: (paperSubmissionLib.isPaperSubmissionData(data) || asString(data.paper_submission_id, '').trim() !== '')
      ? projectList(livePages).map(stripPageImage)
      : projectList(livePages),
    review: reviews.length ? project(reviews[0]) : null
  })
}

async function handlePageImageGet(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const role = auth.role
  const pageId = asString(payload.page_id, '').trim()
  if (!pageId) return fail('BAD_ARGUMENT', '缺少 page_id')
  const pageRow = await getById('submission_pages', pageId)
  if (!pageRow) return fail('PAGE_NOT_FOUND', '作答图片不存在', { page_id: pageId })
  const pageData = isPlainObject(pageRow.data) ? pageRow.data : {}
  if (pageData.is_deleted === true) return fail('PAGE_NOT_FOUND', '作答图片已删除', { page_id: pageId })
  let classId = asString(pageData.class_id, '').trim()
  if (!classId) {
    const submissionId = asString(pageData.submission_id, '').trim()
    const submissionRow = submissionId ? await getById('submissions', submissionId).catch(function () { return null }) : null
    const sd = isPlainObject(submissionRow && submissionRow.data) ? submissionRow.data : {}
    classId = asString(sd.class_id, '').trim()
  }
  if (classId) {
    const scopeErr = await teacherClassScopeError(actor, role, classId)
    if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)
  }
  let imageData = String(pageData.image_data || '')
  let source = pageData
  if (!imageData && pageData.source_page_id) {
    const sourceRow = await getById('submission_pages', String(pageData.source_page_id)).catch(function () { return null })
    const sd = isPlainObject(sourceRow && sourceRow.data) ? sourceRow.data : {}
    if (sd && sd.is_deleted !== true) {
      imageData = String(sd.image_data || '')
      source = sd
    }
  }
  if (!imageData) return fail('PAGE_IMAGE_EMPTY', '该页没有可显示的作答图片', { page_id: pageId })
  return ok({
    page_id: pageId,
    image_data: imageData,
    mime: asString(source.mime, '') || 'image/jpeg',
    width: Number(source.width) || 0,
    height: Number(source.height) || 0,
    crop: pageData.crop || null,
    source_page_id: asString(pageData.source_page_id, '')
  })
}

async function handleSubmissionAnswerSet(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const submissionId = asString(payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  const answerText = asString(payload.answer_text, '').trim()
  if (answerText.length > AI_MAX_ANSWER_CHARS) {
    return fail('ANSWER_TOO_LONG', '作答文本超出单次批改上限', {
      length: answerText.length,
      max: AI_MAX_ANSWER_CHARS
    })
  }

  const submission = await getById('submissions', submissionId)
  if (!submission) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }
  const existingReviews = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  }).catch(function () {
    return []
  })
  const existingReview = existingReviews.length ? existingReviews[0] : null
  const reviewData = isPlainObject(existingReview && existingReview.data) ? existingReview.data : {}
  if (isPlainObject(reviewData.ai_snapshot) && reviewData.ai_snapshot.created_at) {
    return fail('AI_SNAPSHOT_FROZEN', '该提交已有 AI 初批快照，不能再改用作答文本', {
      submission_id: submissionId,
      existing_created_at: reviewData.ai_snapshot.created_at
    })
  }

  const at = nowIso()
  const patched = await patchData('submissions', submissionId, function (data) {
    data.answer_text = answerText
    data.answer_length = answerText.length
    data.answer_source = 'teacher_edit'
    data.answer_updated_at = at
    data.answer_updated_by = actor.uid
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })
  if (!patched.ok) {
    return fail('ANSWER_SAVE_FAILED', '作答文本保存失败，请重试', {
      submission_id: submissionId,
      reason: patched.reason
    })
  }

  await writeAudit(actor, 'submission.answer.set', {
    submission_id: submissionId,
    answer_length: answerText.length
  })

  return ok({
    submission_id: submissionId,
    answer_text: answerText,
    answer_length: answerText.length,
    saved_at: at
  })
}

async function handleSubmissionRevise(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor
  const oldId = asString(payload.submission_id, '').trim()
  if (!oldId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const old = await getById('submissions', oldId)
  if (!old) return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: oldId })
  const oldData = isPlainObject(old.data) ? old.data : {}
  const ownerStudentUid = asString(oldData.student_uid, '')
  if (ctx.kind === 'student' && ownerStudentUid !== actor.uid) {
    return fail('FORBIDDEN', '只能更正自己的提交', { submission_id: oldId })
  }

  const newSubmissionId = 'sub_' + crypto.randomBytes(12).toString('hex')
  const at = nowIso()

  // 统计旧提交版本号：同一学员同一作业已有版本 +1
  const siblings = await query('submissions', function (q) {
    const base = q.eq('data->>assignment_id', asString(oldData.assignment_id, ''))
    return base.eq('data->>student_uid', ownerStudentUid).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  let maxVersion = 1
  siblings.forEach(function (row) {
    const d = isPlainObject(row && row.data) ? row.data : {}
    const num = Number(d.version_no)
    if (Number.isFinite(num) && num > maxVersion) maxVersion = num
  })

  const clonedData = {
    assignment_id: asString(oldData.assignment_id, '') || null,
    question_id: asString(oldData.question_id, '') || null,
    student_uid: ownerStudentUid,
    student_name: asString(oldData.student_name, ''),
    student_no: asString(oldData.student_no, ''),
    identity_kind: asString(oldData.identity_kind, 'student') || 'student',
    class_id: asString(oldData.class_id, ''),
    rubric_id: asString(oldData.rubric_id, '') || null,
    rubric_version:
      oldData.rubric_version === undefined || oldData.rubric_version === null
        ? null
        : oldData.rubric_version,
    state: SUBMISSION_STATE.DRAFT,
    max_score: toScore(oldData.max_score),
    final_score: null,
    answer_text: asString(oldData.answer_text, ''),
    answer_length: asString(oldData.answer_text, '').length,
    answer_source: 'revised_copy',
    parent_submission_id: oldId,
    version_no: maxVersion + 1,
    page_count: 0
  }

  const created = await insertRow('submissions', ownerStudentUid || actor.uid, clonedData, newSubmissionId)
  if (!created) {
    return fail('SUBMISSION_REVISE_FAILED', '新建更正版本失败，请重试', { submission_id: oldId })
  }

  // 克隆作答图片页（保留原图与 OCR 文本；新页归属于新提交）
  const oldPages = await query('submission_pages', function (q) {
    return q.eq('data->>submission_id', oldId).order('data->>page_no', { ascending: true }).limit(20)
  }).catch(function () {
    return []
  })
  let copiedPages = 0
  for (let i = 0; i < oldPages.length; i += 1) {
    const row = oldPages[i]
    const pd = isPlainObject(row && row.data) ? row.data : {}
    if (!pd.image_data) continue
    const pageId = 'sp_' + crypto.randomBytes(12).toString('hex')
    try {
      await insertRow(
        'submission_pages',
        ownerStudentUid || actor.uid,
        Object.assign({}, pd, {
          submission_id: newSubmissionId,
          cloned_from_page_id: row.id
        }),
        pageId
      )
      copiedPages += 1
    } catch (error) {
      return fail('SUBMISSION_REVISE_FAILED', '复制作答图片失败，请重试', {
        submission_id: oldId,
        page_id: row.id
      })
    }
  }
  if (copiedPages > 0) {
    await patchData('submissions', newSubmissionId, function (data) {
      data.page_count = copiedPages
      return data
    }).catch(function () {
      return null
    })
  }

  await insertRow('submission_events', actor.uid, {
    submission_id: newSubmissionId,
    type: 'created',
    from: '',
    to: SUBMISSION_STATE.DRAFT,
    actor_uid: actor.uid,
    actor_source: 'gateway',
    reason: '基于提交 ' + oldId + ' 新建更正版本',
    parent_submission_id: oldId,
    created_at: at
  }).catch(function () {
    return null
  })

  // 走同一状态机进入待初批（不跳步），之后由 AI 初批页运行
  const fresh = await getById('submissions', newSubmissionId)
  const transitionResult = await applyTransition(
    fresh,
    SUBMISSION_STATE.QUEUED_INITIAL,
    '更正版本提交，等待 AI 初批',
    actor
  )

  await writeAudit(actor, 'submission.revise', {
    parent_submission_id: oldId,
    submission_id: newSubmissionId,
    version_no: maxVersion + 1,
    copied_pages: copiedPages
  })

  return ok({
    submission_id: newSubmissionId,
    parent_submission_id: oldId,
    version_no: maxVersion + 1,
    copied_pages: copiedPages,
    transition: transitionResult,
    note: '已新建更正版本并进入待初批；旧提交的 AI 快照保持只读。'
  })
}

async function handleReviewGet(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const submissionId = asString(payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const reviews = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  }).catch(function () {
    return []
  })

  if (!reviews.length) {
    return ok({
      exists: false,
      submission_id: submissionId,
      review: null,
      ai_snapshot: null,
      teacher_snapshot: null,
      requested_by: actor.uid
    })
  }

  const reviewDoc = project(reviews[0])
  // 同时返回顶层快照字段与 review 包装：审核工作台/报告页直接读顶层，旧调用方仍可用 review
  return ok({
    exists: true,
    submission_id: submissionId,
    review: reviewDoc,
    ai_snapshot: isPlainObject(reviewDoc.ai_snapshot) ? reviewDoc.ai_snapshot : null,
    teacher_snapshot: isPlainObject(reviewDoc.teacher_snapshot) ? reviewDoc.teacher_snapshot : null,
    diff: asArray(reviewDoc.diff),
    candidate_pool: asArray(reviewDoc.candidate_pool),
    final_score: reviewDoc.final_score === undefined ? null : reviewDoc.final_score,
    max_score: reviewDoc.max_score === undefined ? null : reviewDoc.max_score,
    saved_at: reviewDoc.saved_at || null,
    requested_by: actor.uid
  })
}

async function handleReviewSave(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const submissionId = asString(payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const submission = await getById('submissions', submissionId)
  if (!submission) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const currentState = stateOf(submission)
  const targetState = asString(payload.to, '').trim()

  if (targetState) {
    if (STATES.indexOf(targetState) === -1) {
      return fail('BAD_ARGUMENT', '目标状态不合法', { to: targetState, states: STATES.slice() })
    }
    if (!canTransition(currentState, targetState)) {
      return fail('ILLEGAL_TRANSITION', '不允许的状态迁移：' + (currentState || '(空)') + ' -> ' + targetState, {
        from: currentState,
        to: targetState,
        allowed: allowedTransitions(currentState).slice()
      })
    }
  }

  const existingRows = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  })
  const existing = existingRows.length ? existingRows[0] : null
  const existingData = isPlainObject(existing && existing.data) ? existing.data : {}

  // ai_snapshot 只读：已存档的优先，新请求不得覆盖 AI 初批原始判定
  const storedAi = isPlainObject(existingData.ai_snapshot) ? existingData.ai_snapshot : null
  const incomingAi = isPlainObject(payload.ai_snapshot) ? payload.ai_snapshot : null
  const aiSnapshot = storedAi || incomingAi || {}

  let teacherSnapshot = null
  if (isPlainObject(payload.teacher_snapshot)) teacherSnapshot = payload.teacher_snapshot
  else if (isPlainObject(payload.review)) teacherSnapshot = payload.review
  if (!teacherSnapshot) {
    return fail('BAD_ARGUMENT', '缺少 teacher_snapshot（老师终审快照）')
  }

  const rawDiff = Array.isArray(payload.diff) ? payload.diff : computeDiff(aiSnapshot, teacherSnapshot)

  const validatedDiff = []
  const candidatePool = []
  const at = nowIso()

  for (let i = 0; i < rawDiff.length; i += 1) {
    const item = rawDiff[i]
    if (!isPlainObject(item)) return fail('BAD_ARGUMENT', 'diff 项必须是对象', { index: i })

    const attribution = asString(item.attribution, '').trim()
    if (!attribution) {
      return fail('ATTRIBUTION_REQUIRED', '每个差异项必须标注五类归因之一', {
        index: i,
        allowed: ATTRIBUTIONS.slice()
      })
    }
    if (ATTRIBUTIONS.indexOf(attribution) === -1) {
      return fail('BAD_ATTRIBUTION', '差异归因不在允许的闭集内', {
        index: i,
        attribution: attribution,
        allowed: ATTRIBUTIONS.slice()
      })
    }

    const inPool = CANDIDATE_POOL_ATTRIBUTIONS.indexOf(attribution) !== -1
    const entry = Object.assign({}, item, {
      code: asString(item.code || item.rule_code, '').trim(),
      attribution: attribution,
      in_candidate_pool: inPool
    })
    validatedDiff.push(entry)

    // 铁律 3：只有 A/B 归因进入规则候选池；其它归因不记
    if (inPool) {
      candidatePool.push({
        submission_id: submissionId,
        code: entry.code,
        attribution: attribution,
        note: asString(item.note || item.reason, ''),
        created_at: at
      })
    }
  }

  // 最终分数由后端按老师确认后的逐条分值机械累加（不采信前端/模型总分）
  const submissionDataForScore = isPlainObject(submission.data) ? submission.data : {}
  const aiMax = aiSnapshot && toScore(aiSnapshot.max_score)
  const maxScoreForReview =
    toScore(submissionDataForScore.max_score) !== null
      ? toScore(submissionDataForScore.max_score)
      : aiMax
  const confirmedScore = grading.computeConfirmedScore(teacherSnapshot.rules, maxScoreForReview)
  const storedTeacherSnapshot = Object.assign({}, teacherSnapshot, {
    final_score: confirmedScore.total,
    raw_final_score: confirmedScore.raw_total,
    score_capped: confirmedScore.capped,
    max_score: maxScoreForReview
  })

  let reviewRow = null
  const nextData = {
    submission_id: submissionId,
    ai_snapshot: aiSnapshot,
    teacher_snapshot: storedTeacherSnapshot,
    final_score: confirmedScore.total,
    max_score: maxScoreForReview,
    diff: validatedDiff,
    candidate_pool: candidatePool,
    state_at_save: currentState,
    reviewer_uid: actor.uid,
    saved_at: at
  }

  if (existing) {
    const patched = await patchData('reviews', existing.id, function (data) {
      // 刻意不更新 ai_snapshot，保持 AI 初批原始判定只读
      data.teacher_snapshot = nextData.teacher_snapshot
      data.diff = nextData.diff
      data.candidate_pool = nextData.candidate_pool
      data.state_at_save = nextData.state_at_save
      data.reviewer_uid = nextData.reviewer_uid
      data.saved_at = nextData.saved_at
      data.revision = (Number(data.revision) || 1) + 1
      return data
    })
    reviewRow = patched.ok ? patched.row : null
  } else {
    reviewRow = await insertRow('reviews', actor.uid, Object.assign({ revision: 1 }, nextData))
  }

  if (!reviewRow) {
    return fail('CONCURRENT_UPDATE', '审核已被其它请求修改，请刷新后重试', {
      submission_id: submissionId
    })
  }

  // 把后端结算的最终分数写回提交记录，供学员报告与统计直接读取（不信任前端总分）
  {
    const scorePatch = await patchData('submissions', submissionId, function (data) {
      data.final_score = confirmedScore.total
      data.final_max_score = maxScoreForReview
      data.final_score_updated_at = at
      data.final_score_updated_by = actor.uid
      return data
    })
    if (!scorePatch.ok && scorePatch.reason !== 'not_found') {
      console.error('[api] 终审分数写回提交失败', scorePatch.reason)
    }
  }

  await insertRow('submission_events', actor.uid, {
    submission_id: submissionId,
    type: 'review_saved',
    from: currentState,
    to: currentState,
    actor_uid: actor.uid,
    actor_source: 'gateway',
    reason: '',
    diff_count: validatedDiff.length,
    candidate_pool_count: candidatePool.length,
    created_at: at
  }).catch(function (error) {
    console.error('[api] submission_events(review_saved) 写入失败', error && error.message)
    return null
  })

  // 状态迁移必须走同一状态机，不在这里直接改 state
  let transitionResult = null
  if (targetState) {
    const fresh = await getById('submissions', submissionId)
    transitionResult = await applyTransition(fresh, targetState, asString(payload.reason, ''), actor)
  }

  // 整卷提交：任一题终审后，把各题确认结果汇总到父提交（整卷总分 / 已审题数）
  const paperParentIdForRollup = asString(submissionDataForScore.paper_submission_id, '').trim()
  if (paperParentIdForRollup) {
    await syncPaperParentRollup(paperParentIdForRollup).catch(function (error) {
      console.error('[api] 整卷提交汇总更新失败', error && error.message)
      return null
    })
  }

  return ok({
    review_id: reviewRow.id,
    submission_id: submissionId,
    final_score: confirmedScore.total,
    max_score: maxScoreForReview,
    ai_total_score: aiSnapshot && aiSnapshot.ai_total_score,
    diff: validatedDiff,
    candidate_pool: candidatePool,
    transition: transitionResult,
    saved_at: at
  })
}

  return {
    handleSubmissionList,
    handleSubmissionGet,
    handlePageImageGet,
    handleSubmissionAnswerSet,
    handleSubmissionRevise,
    handleReviewGet,
    handleReviewSave
  }
}

module.exports = { createSubmissionHandlers }
