'use strict'

/**
 * functions/api/handlers/paper/question.js
 *
 * 题目：草稿保存/定稿/新建/更新/列表/详情/统计 + 草稿校验辅助（自 handlers/paper.js 拆出，只搬不改）。
 */

function createQuestionHandlers(deps) {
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

  return {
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
    handleQuestionGet
  }
}

module.exports = { createQuestionHandlers }
