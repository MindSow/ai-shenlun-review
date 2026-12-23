'use strict'

/**
 * AI 批改与 AI 辅助整理 handler 组（薄 handler，自 functions/api/index.js 抽出）：
 * AI 初批（ai.grade）、试卷标准整理（paper.standardize）、试卷内容整理（paper.compose）、
 * 试卷采分点草稿（paper.rubric）。
 *
 * 取证/计分/整理清洗等纯逻辑在 shared/backend 与 modules 门面；本模块只编排鉴权、
 * 读写、快照冻结、模型调用（经注入的 callAiJson/call*Model）与审计。依赖由入口在加载时
 * 注入（DB 原语、鉴权、审计、共享内核与模型底座），模块自身不持有连接或密钥。
 * action 名、返回信封与错误码不变。
 */
function createGradingHandlers(deps) {
  const {
    AI_MAX_ANSWER_CHARS,
    AppError,
    applyTransition,
    asArray,
    asString,
    callAiJson,
    callGradingModel,
    callGradingModelWithBudget,
    canTransition,
    fail,
    FINDING_STATUS,
    getById,
    grading,
    insertRow,
    isPlainObject,
    isPurgedRubricRow,
    nowIso,
    ok,
    paperLayout,
    patchData,
    query,
    requireIdentity,
    ROLES,
    stateOf,
    storedRole,
    SUBMISSION_STATE,
    toScore,
  } = deps || {}

async function handleAiGrade(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可触发 AI 初批', {
      caller_role: role || '(未登记)'
    })
  }

  const submissionId = asString(payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const submission = await getById('submissions', submissionId)
  if (!submission) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const submissionData = isPlainObject(submission.data) ? submission.data : {}
  const storedAnswer = asString(submissionData.answer_text, '').trim()
  const payloadAnswer = asString(payload.answer_text, '').trim()
  if (storedAnswer && payloadAnswer && payloadAnswer !== storedAnswer) {
    return fail('ANSWER_SNAPSHOT_MISMATCH', '评分依据必须使用提交时冻结的作答文本，不能用请求中的其他文本', {
      submission_id: submissionId,
      stored_length: storedAnswer.length,
      payload_length: payloadAnswer.length
    })
  }
  const answerText = storedAnswer || payloadAnswer

  if (!answerText) {
    return fail('ANSWER_TEXT_MISSING', '没有可批改的作答题文本', {
      submission_id: submissionId,
      hint: '当前 OCR 通路尚未接入。请通过 payload.answer_text 传入文本，或先在 submission.data.answer_text 落库。'
    })
  }

  if (answerText.length > AI_MAX_ANSWER_CHARS) {
    return fail('ANSWER_TOO_LONG', '作答文本超出单次批改上限', {
      length: answerText.length,
      max: AI_MAX_ANSWER_CHARS
    })
  }

  // 评分依据必须来自提交时冻结的 rubric 快照；请求参数只能为空或与快照一致
  const frozenRubricId = asString(submissionData.rubric_id, '').trim()
  const frozenVersionRaw = submissionData.rubric_version
  const frozenVersion =
    frozenVersionRaw === undefined || frozenVersionRaw === null || frozenVersionRaw === ''
      ? null
      : Number(frozenVersionRaw)
  if (!frozenRubricId || frozenVersion === null || !Number.isInteger(frozenVersion) || frozenVersion < 1) {
    return fail('RUBRIC_NOT_BOUND', '该提交未冻结采分点版本，无法进行 AI 初批', {
      submission_id: submissionId,
      hint: '请重新发布作业并提交，让提交记录带上 rubric_id / rubric_version 快照'
    })
  }
  const payloadRubricId = asString(payload.rubric_id, '').trim()
  const versionRaw = payload.version
  if (payloadRubricId && payloadRubricId !== frozenRubricId) {
    return fail('RUBRIC_SNAPSHOT_MISMATCH', '评分依据必须使用提交时冻结的采分点版本，不能换用其它 rubric', {
      submission_id: submissionId,
      frozen_rubric_id: frozenRubricId,
      payload_rubric_id: payloadRubricId
    })
  }
  if (
    versionRaw !== undefined &&
    versionRaw !== null &&
    versionRaw !== '' &&
    Number(versionRaw) !== frozenVersion
  ) {
    return fail('RUBRIC_SNAPSHOT_MISMATCH', '评分依据必须使用提交时冻结的采分点版本，不能换用其它版本', {
      submission_id: submissionId,
      frozen_version: frozenVersion,
      payload_version: versionRaw
    })
  }
  const rubricId = frozenRubricId

  let rubricRow = null
  let engine
  try {
    rubricRow = await getById('rubrics', rubricId + '@v' + frozenVersion)

    if (!rubricRow || isPurgedRubricRow(rubricRow)) {
      return fail('RUBRIC_NOT_FOUND', '采分点版本不存在', {
        rubric_id: rubricId,
        version: frozenVersion
      })
    }

    const rubricDataPre = isPlainObject(rubricRow.data) ? rubricRow.data : {}
    engine = grading.getScoringEngine(rubricDataPre.scoring_strategy)
  } catch (error) {
    if (error instanceof AppError) return fail(error.code, error.message, error.detail)
    if (error && error.code) return fail(error.code, error.message, error.detail)
    throw error
  }

  const rubricData = isPlainObject(rubricRow.data) ? rubricRow.data : {}

  // 1) 取证
  const prompt = grading.buildGradingPrompt(rubricData, answerText)
  const gradeStartedAt = Date.now()
  const rubricRuleList = asArray(rubricData.rules)
  const readParsedFindings = function (result) {
    // 最终答案优先取 content；部分推理/兼容实现会把 JSON 放在 reasoning_content 或单独字段
    let candidate = grading.extractJsonObject(result && result.content)
    if (!isPlainObject(candidate) && result && result.reasoning) {
      candidate = grading.extractJsonObject(result.reasoning)
    }
    return candidate
  }

  let aiResult = await callGradingModel(prompt)
  let parsed = readParsedFindings(aiResult)
  let problems = grading.validateFindings(parsed, rubricRuleList)
  let retried = false
  let retryError = null

  // 输出为空/不是对象/被长度截断时，放大输出上限重试一次（受函数 60s 超时约束，仅首轮返回较快时重试）
  const retryable =
    problems.length > 0 &&
    (!isPlainObject(parsed) || aiResult.finish_reason === 'length') &&
    Date.now() - gradeStartedAt < 22000
  if (retryable) {
    try {
      const retryBudgetMs = Math.max(12000, Math.min(45000, 56000 - (Date.now() - gradeStartedAt)))
      const retryResult = await callGradingModelWithBudget(prompt, 9000, retryBudgetMs)
      const retryParsed = readParsedFindings(retryResult)
      const retryProblems = grading.validateFindings(retryParsed, rubricRuleList)
      retried = true
      // 重试拿到可解析对象就采用重试结果；两轮都不可解析时保留重试返回以反映最后状态
      if (isPlainObject(retryParsed) || !isPlainObject(parsed)) {
        aiResult = retryResult
        parsed = retryParsed
        problems = retryProblems
      }
    } catch (error) {
      retryError = {
        code: (error && error.code) || 'AI_RETRY_FAILED',
        message: (error && error.message) || String(error)
      }
    }
  }

  // 2) 解析 + schema 校验；不过就降级，绝不拿半截数据算分
  if (problems.length && !isPlainObject(parsed)) {
    const rawContent = asString(aiResult.content, '')
    const rawReasoning = asString(aiResult.reasoning, '')
    const finishReason = asString(aiResult.finish_reason, '')
    let diagnosis = '模型输出不是 JSON 对象'
    if (!rawContent.trim() && !rawReasoning.trim()) {
      diagnosis =
        finishReason === 'length'
          ? '模型输出为空且达到长度上限（finish_reason=length，可能思考过程占用了 max_tokens）'
          : '模型返回内容为空（finish_reason=' + (finishReason || '未知') + '）'
    } else if (!rawContent.trim() && rawReasoning.trim()) {
      diagnosis = '模型返回了思考内容但没有给出最终 JSON 答案（' + rawContent.length + '/' + rawReasoning.length + ' 字）'
    } else {
      diagnosis = '模型输出不是 JSON 对象（finish_reason=' + (finishReason || '未知') + '）'
    }
    problems = [
      {
        code: 'SCHEMA_INVALID',
        message:
          diagnosis +
          (retried ? '；已放大 max_tokens 重试一次仍失败' : '') +
          (retryError ? '；重试请求失败：' + retryError.message : '')
      }
    ]
  }

  if (problems.length) {
    const at = nowIso()
    let transitionResult = null
    try {
      const fresh = await getById('submissions', submissionId)
      const currentState = stateOf(fresh)
      if (canTransition(currentState, SUBMISSION_STATE.MANUAL_PENDING)) {
        transitionResult = await applyTransition(
          fresh,
          SUBMISSION_STATE.MANUAL_PENDING,
          'AI 初批 schema 校验未通过，降级人工',
          actor
        )
      }
    } catch (error) {
      transitionResult = { error: (error && error.message) || String(error) }
    }

    const diagnostics = {
      model: aiResult.model,
      finish_reason: aiResult.finish_reason || '',
      content_length: asString(aiResult.content, '').length,
      reasoning_length: asString(aiResult.reasoning, '').length,
      retried: retried,
      retry_error: retryError
    }

    await insertRow('ai_usage', actor.uid, {
      submission_id: submissionId,
      rubric_id: rubricId,
      rubric_version: rubricData.version,
      outcome: 'schema_failed',
      problems: problems,
      diagnostics: diagnostics,
      usage: aiResult.usage,
      elapsed_ms: aiResult.elapsed_ms,
      model: aiResult.model,
      raw_content: (asString(aiResult.content, '') || asString(aiResult.reasoning, '')).slice(0, 2000),
      created_at: at
    }).catch(function () {
      return null
    })

    return fail('AI_SCHEMA_INVALID', 'AI 取证结果未通过 schema 校验，已降级为待人工批改', {
      problems: problems,
      diagnostics: diagnostics,
      degraded_to: SUBMISSION_STATE.MANUAL_PENDING,
      transition: transitionResult,
      raw_content: (asString(aiResult.content, '') || asString(aiResult.reasoning, '')).slice(0, 1200),
      note: '未生成任何分数。schema 不过一律不入库，避免半截数据被当成有效初批。'
    })
  }

  // 3) 证据定位 + 4) 机械计分（都在纯逻辑层完成，可被单测覆盖）
  const findings = grading.resolveFindings(parsed.findings, asArray(rubricData.rules), answerText)
  const scored = engine.compute(findings)
  const maxScore = toScore(rubricData.total_score)
  // 分值未闭合/人工放宽的规则合计可能超过声明满分：对外总分封顶并记录原始分，避免超过题目满分
  const rawTotal = scored.total
  const capped = maxScore !== null && rawTotal > maxScore + 1e-6
  const finalTotal = capped ? maxScore : rawTotal

  // 5) 落库：ai_snapshot 只读，老师终审另存
  const at = nowIso()
  const aiSnapshot = {
    model: aiResult.model,
    rubric_id: rubricId,
    rubric_version: rubricData.version,
    rubric_checksum: asString(rubricData.checksum, ''),
    scoring_strategy: engine.id,
    findings: findings,
    score_lines: scored.lines,
    ai_total_score: finalTotal,
    raw_total_score: rawTotal,
    capped: capped,
    max_score: maxScore,
    answer_length: answerText.length,
    created_at: at,
    created_by: actor.uid,
    usage: aiResult.usage,
    elapsed_ms: aiResult.elapsed_ms
  }

  const existingRows = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  })
  const existing = existingRows.length ? existingRows[0] : null
  const existingData = isPlainObject(existing && existing.data) ? existing.data : {}

  if (isPlainObject(existingData.ai_snapshot) && existingData.ai_snapshot.created_at) {
    // ai_snapshot 只读：已存档的不覆盖，避免掩盖老师已确认过的初批基线
    return fail('AI_SNAPSHOT_FROZEN', '该提交已有 AI 初批快照，不能覆盖', {
      submission_id: submissionId,
      existing_created_at: existingData.ai_snapshot.created_at,
      hint: 'AI 初批基线只读。如需重跑，请新建更正版本的提交。'
    })
  }

  if (existing) {
    let snapshotConflict = false
    const patched = await patchData('reviews', existing.id, function (data) {
      if (isPlainObject(data.ai_snapshot) && data.ai_snapshot.created_at) {
        snapshotConflict = true
        return data
      }
      data.ai_snapshot = aiSnapshot
      data.submission_id = submissionId
      return data
    })
    if (snapshotConflict) {
      return fail('AI_SNAPSHOT_FROZEN', '该提交已有 AI 初批快照，不能覆盖', {
        submission_id: submissionId
      })
    }
    if (!patched.ok) {
      return fail('REVIEW_WRITE_FAILED', 'AI 初批结果写库失败（可能被并发请求抢先写入）', {
        reason: patched.reason
      })
    }
  } else {
    try {
      // 以 submission_id 派生的固定主键防止并发插入两条 review
      await insertRow(
        'reviews',
        actor.uid,
        {
          submission_id: submissionId,
          ai_snapshot: aiSnapshot,
          teacher_snapshot: null,
          diff: [],
          candidate_pool: [],
          revision: 1
        },
        'review_' + submissionId
      )
    } catch (error) {
      return fail('REVIEW_WRITE_FAILED', 'AI 初批结果写库失败（可能被并发请求抢先写入）', {
        reason: (error && error.message) || String(error)
      })
    }
  }

  // 6) 状态推进：待初批 → 已初批（走同一状态机，不跳步）
  let transitionResult = null
  const fresh = await getById('submissions', submissionId)
  const currentState = stateOf(fresh)
  if (canTransition(currentState, SUBMISSION_STATE.INITIAL_DONE)) {
    transitionResult = await applyTransition(
      fresh,
      SUBMISSION_STATE.INITIAL_DONE,
      'AI 初批完成',
      actor
    )
  }

  let appeared = 0
  let uncertain = 0
  for (let i = 0; i < findings.length; i += 1) {
    if (findings[i].status === FINDING_STATUS.APPEARED) appeared += 1
    else if (findings[i].status === FINDING_STATUS.UNCERTAIN) uncertain += 1
  }

  await insertRow('ai_usage', actor.uid, {
    submission_id: submissionId,
    rubric_id: rubricId,
    rubric_version: rubricData.version,
    outcome: 'ok',
    finding_count: findings.length,
    appeared: appeared,
    uncertain: uncertain,
    ai_total_score: finalTotal,
    raw_total_score: rawTotal,
    capped: capped,
    usage: aiResult.usage,
    elapsed_ms: aiResult.elapsed_ms,
    model: aiResult.model,
    created_at: at
  }).catch(function () {
    return null
  })

  return ok({
    submission_id: submissionId,
    rubric_id: rubricId,
    rubric_version: rubricData.version,
    scoring_strategy: engine.id,
    ai_total_score: finalTotal,
    raw_total_score: rawTotal,
    capped: capped,
    max_score: maxScore,
    score_lines: scored.lines,
    findings: findings,
    transition: transitionResult,
    model: aiResult.model,
    elapsed_ms: aiResult.elapsed_ms,
    usage: aiResult.usage,
    note: '分数由后端按策略机械累加；uncertain 不计分，留给老师裁决。字符区间由后端定位，非模型输出。'
  })
}

async function handlePaperStandardize(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可综合清洗文档', { caller_role: role || '(未登记)' })
  }

  const rawDocs = payload && Array.isArray(payload.documents) ? payload.documents : null
  if (!rawDocs || !rawDocs.length) return fail('BAD_ARGUMENT', '缺少要清洗的文档列表（documents）')
  if (rawDocs.length > paperLayout.MAX_STANDARDIZE_DOCS) {
    return fail('BAD_ARGUMENT', `一次最多提交 ${paperLayout.MAX_STANDARDIZE_DOCS} 份文档，请分批综合清洗`)
  }
  const documents = []
  let totalChars = 0
  for (let i = 0; i < rawDocs.length; i += 1) {
    const item = rawDocs[i] && typeof rawDocs[i] === 'object' ? rawDocs[i] : {}
    const name = asString(item.name, '').trim() || '文档 ' + (i + 1)
    const text = asString(item.text, '').trim()
    if (!text) {
      return fail('BAD_ARGUMENT', `文档「${name}」没有可清洗的文字（扫描版请先走 OCR）`)
    }
    totalChars += text.length
    documents.push({ name: name, text: text })
  }
  if (totalChars > paperLayout.MAX_SOURCE_CHARS) {
    return fail(
      'BAD_ARGUMENT',
      `文档合计过长（${totalChars} 字，上限 ${paperLayout.MAX_SOURCE_CHARS} 字）；请分批综合清洗`
    )
  }

  // 多步小输出：plan（归类+拆套）→ 每套 outline（题目骨架）→ material（给定资料）→ 逐题 question（答案/解析/采分点）
  // 每一步只输出很小的一段，避免单次响应达到 max_tokens 被截断。
  const mode = asString(payload && payload.mode, '').trim()
  if (mode === 'outline' || mode === 'material' || mode === 'question') {
    const set = payload && payload.set && typeof payload.set === 'object' ? payload.set : {}
    const setLabel = asString(set.set_label, '').trim() || '这一套试卷'
    const docRoles = payload && Array.isArray(payload.doc_roles) ? payload.doc_roles : []
    let prompt
    let budget
    if (mode === 'outline') {
      prompt = paperLayout.buildStandardizeOutlinePrompt(documents, set, docRoles)
      budget = { maxTokens: 4000, timeoutMs: 55000 }
    } else if (mode === 'material') {
      prompt = paperLayout.buildStandardizeMaterialPrompt(documents, set)
      // 给定资料可能到 8000 字，预算放宽避免中途截断导致整段作废
      budget = { maxTokens: 8000, timeoutMs: 55000 }
    } else {
      const question = payload && payload.question && typeof payload.question === 'object' ? payload.question : {}
      if (!asString(question.question_no, '').trim()) {
        return fail('BAD_ARGUMENT', '缺少题目编号（question.question_no）')
      }
      prompt = paperLayout.buildStandardizeQuestionPrompt(documents, set, docRoles, question)
      // 单题要逐条输出原文全部采分点/关键词节点（可到 60 条），预算放宽避免中途截断
      budget = { maxTokens: 8000, timeoutMs: 55000 }
    }
    const aiResult = await callAiJson(prompt, budget)
    const parsed = grading.extractJsonObject(aiResult.content)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const truncated = aiResult.finish_reason === 'length'
      const what = mode === 'outline' ? '题目骨架' : mode === 'material' ? '给定资料' : `「${asString(payload && payload.question && payload.question.question_no, 'Q')}」题`
      return fail(
        'AI_BAD_RESPONSE',
        truncated
          ? `AI 整理「${setLabel}」的${what}时输出达到长度上限被截断，请减少文档数量/拆分文档后重试，或按单文件清洗/手工录入`
          : `AI 整理「${setLabel}」的${what}时没有返回可解析的结构，请重试或按单文件清洗/手工录入`,
        { sample: asString(aiResult.content, '').slice(0, 400), finish_reason: aiResult.finish_reason, mode: mode }
      )
    }
    if (mode === 'outline') {
      // 标题回退顺序：模型给的正式卷名 → 规划套别 → 提交文档的文件名（去扩展名）
      const fallbackTitles = [setLabel]
        .concat(
          documents.map(function (d) {
            return paperLayout.deriveTitleFromFile(d.name)
          })
        )
        .filter(Boolean)
      const standardized = paperLayout.sanitizeStandardizeOutline(parsed, fallbackTitles)
      if (!standardized.outline || !standardized.outline.questions.length) {
        return fail('AI_EMPTY_PACK', `AI 没有从文档里识别出「${setLabel}」的题目骨架，请查看说明或按单文件清洗/手工录入`, {
          notes: standardized.notes
        })
      }
      return ok({
        outline: standardized.outline,
        notes: standardized.notes,
        set_label: setLabel,
        model: aiResult.model,
        usage: aiResult.usage,
        elapsed_ms: aiResult.elapsed_ms
      })
    }
    if (mode === 'material') {
      const standardized = paperLayout.sanitizeStandardizeMaterial(parsed)
      return ok({
        material_text: standardized.material_text,
        notes: standardized.notes,
        set_label: setLabel,
        model: aiResult.model,
        usage: aiResult.usage,
        elapsed_ms: aiResult.elapsed_ms
      })
    }
    const detail = paperLayout.sanitizeStandardizeQuestionDetail(
      parsed,
      payload && payload.question && payload.question.question_type,
      payload && payload.question && payload.question.question_no
    )
    if (!detail.detail) {
      return fail('AI_EMPTY_PACK', `AI 没有为「${setLabel}」的这道题返回可解析的答案/采分点结构，请重试或按单文件清洗/手工录入`, {
        notes: detail.notes
      })
    }
    return ok({
      question: detail.detail,
      notes: detail.notes,
      set_label: setLabel,
      model: aiResult.model,
      usage: aiResult.usage,
      elapsed_ms: aiResult.elapsed_ms
    })
  }

  const prompt = paperLayout.buildStandardizePlanPrompt(documents)
  const aiResult = await callAiJson(prompt, { maxTokens: 2500, timeoutMs: 45000 })
  const parsed = grading.extractJsonObject(aiResult.content)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const truncated = aiResult.finish_reason === 'length'
    return fail(
      'AI_BAD_RESPONSE',
      truncated
        ? 'AI 归类规划输出被截断，请减少一次提交的文档数量后重试'
        : 'AI 没有返回可解析的归类规划，请重试或按单文件清洗/手工录入',
      { sample: asString(aiResult.content, '').slice(0, 400), finish_reason: aiResult.finish_reason }
    )
  }
  const plan = paperLayout.sanitizeStandardizePlan(parsed)
  if (!plan.sets.length) {
    return fail('AI_EMPTY_PLAN', 'AI 没有从这些文档里识别出任何试卷套别，请查看说明或按单文件清洗/手工录入', {
      doc_roles: plan.doc_roles,
      notes: plan.notes
    })
  }
  return ok({
    doc_roles: plan.doc_roles,
    sets: plan.sets,
    notes: plan.notes,
    model: aiResult.model,
    usage: aiResult.usage,
    elapsed_ms: aiResult.elapsed_ms
  })
}

async function handlePaperCompose(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可整理题目与赋分要点', { caller_role: role || '(未登记)' })
  }

  const text = asString(payload.text, '').trim()
  if (!text) return fail('BAD_ARGUMENT', '缺少要整理的题目与赋分要点（请先粘贴或输入）')
  if (text.length > paperLayout.MAX_SOURCE_CHARS) {
    return fail(
      'BAD_ARGUMENT',
      `输入过长（${text.length} 字，上限 ${paperLayout.MAX_SOURCE_CHARS} 字）；请分批整理或只保留本次要导入的题目`
    )
  }

  const prompt = paperLayout.buildComposePrompt(text)
  const aiResult = await callAiJson(prompt, { maxTokens: 8000, timeoutMs: 55000 })
  const parsed = grading.extractJsonObject(aiResult.content)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('AI_BAD_RESPONSE', 'AI 没有返回可解析的题目结构，请重试或直接手动录入', {
      sample: asString(aiResult.content, '').slice(0, 400)
    })
  }
  const structured = paperLayout.sanitizeComposedResult(parsed)
  return ok({
    structured: structured,
    model: aiResult.model,
    usage: aiResult.usage,
    elapsed_ms: aiResult.elapsed_ms
  })
}

async function handlePaperRubric(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可归纳采分点', { caller_role: role || '(未登记)' })
  }

  const question = payload && payload.question && typeof payload.question === 'object' ? payload.question : null
  if (!question) return fail('BAD_ARGUMENT', '缺少题目信息（question）')
  const stem = asString(question.stem, '').trim()
  const answer = asString(question.reference_answer, '').trim()
  const analysis = asString(question.analysis, '').trim()
  if (!stem) return fail('BAD_ARGUMENT', '缺少题干，无法归纳采分点')
  if (!answer && !analysis) {
    return fail('BAD_ARGUMENT', '参考答案与解析都为空，不能凭空归纳采分点；请先补录参考答案或手工填写采分点')
  }
  if (asString(question.stem, '').length > 20000) {
    return fail('BAD_ARGUMENT', '题干过长（上限 20000 字），请只提交本题')
  }

  const prompt = paperLayout.buildRubricInferPrompt(question)
  const aiResult = await callAiJson(prompt, { maxTokens: 3000, timeoutMs: 55000 })
  const parsed = grading.extractJsonObject(aiResult.content)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('AI_BAD_RESPONSE', 'AI 没有返回可解析的采分点结构，请重试或手工填写采分点', {
      sample: asString(aiResult.content, '').slice(0, 400)
    })
  }
  const inferred = paperLayout.sanitizeInferredRubric(parsed, question.question_type)
  return ok({
    rules: inferred.rules,
    notes: inferred.notes,
    model: aiResult.model,
    usage: aiResult.usage,
    elapsed_ms: aiResult.elapsed_ms
  })
}

  return {
    handleAiGrade,
    handlePaperStandardize,
    handlePaperCompose,
    handlePaperRubric
  }
}

module.exports = { createGradingHandlers }
