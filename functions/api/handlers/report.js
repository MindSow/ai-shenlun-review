'use strict'

/**
 * 报告 handler 组（薄 handler，自 functions/api/index.js 抽出）：
 * 整卷报告数据包（report.paper.get，只读派生）、结构化批改结果报告（report.grade.generate）、
 * AI 个性化报告（report.ai.generate/list/get/remove）。
 *
 * 聚合/模板拼装纯逻辑在 shared/backend/report 与 modules/report；本模块只编排读取、鉴权、
 * 落库（ai_reports 固定 id）与审计，由入口注入依赖（DB 原语、鉴权、共享聚合、审计），
 * 模块自身不持有连接或密钥。action 名与返回/错误码不变。
 */
function createReportHandlers(deps) {
  const {
    AI_REPORT_ID_PREFIX,
    AI_REPORTS_TABLE,
    aiReportLib,
    AppError,
    asArray,
    asString,
    callAiJson,
    enrichSubmissionItems,
    fail,
    getById,
    gradeReportLib,
    grading,
    insertRow,
    isPlainObject,
    isPurgedRubricRow,
    MAX_LIMIT,
    nowIso,
    ok,
    paperSubmissionLib,
    patchData,
    project,
    projectList,
    query,
    queryAll,
    reportQuestionSortKey,
    requireAdmin,
    requireStaffRole,
    resolveActor,
    ROLES,
    stateOf,
    stripPageImage,
    SUBMISSION_STATE,
    toScore,
    writeAudit,
  } = deps || {}

async function handleReportPaperGet(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor
  const role = ctx.role
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER && role !== ROLES.STUDENT) {
    return fail('FORBIDDEN', '当前角色无权查看报告', { caller_role: role || '(未登记)' })
  }

  const anchorId = asString(payload.submission_id, '').trim()
  if (!anchorId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  // 报告维度：paper=整卷（默认，需整卷各题均已确认）；question=单题（仅需本题老师确认）
  const reportScope = asString(payload.scope, '').trim() === 'question' ? 'question' : 'paper'
  const anchor = await getById('submissions', anchorId)
  if (!anchor) return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: anchorId })
  const anchorData = isPlainObject(anchor.data) ? anchor.data : {}
  const isStudentView = ctx.kind === 'student' || role === ROLES.STUDENT
  if (isStudentView && asString(anchorData.student_uid, '') !== actor.uid) {
    return fail('FORBIDDEN', '无权查看该提交的报告', { submission_id: anchorId })
  }

  // 整卷提交：锚点可以是父提交（整份提交、无 question_id）或切分后的逐题子提交
  const anchorIsPaperParent = paperSubmissionLib.isPaperSubmissionData(anchorData)
  const anchorPaperParentId = anchorIsPaperParent
    ? anchorId
    : asString(anchorData.paper_submission_id, '').trim()
  const anchorQid = asString(anchorData.question_id, '').trim()
  const anchorQuestion = anchorQid ? await getById('questions', anchorQid) : null
  if (!anchorQuestion && !anchorIsPaperParent) {
    return fail('QUESTION_NOT_FOUND', '提交未关联题目，无法生成试卷报告', { submission_id: anchorId })
  }
  const anchorQuestionData = isPlainObject(anchorQuestion && anchorQuestion.data) ? anchorQuestion.data : {}
  const paperId =
    (anchorIsPaperParent ? asString(anchorData.paper_id, '').trim() : asString(anchorQuestionData.paper_id, '').trim()) ||
    asString(anchorData.paper_id, '').trim()
  if (!paperId) {
    return fail('QUESTION_NOT_FOUND', '提交未归属试卷，无法生成试卷报告', { submission_id: anchorId })
  }

  let questionRows = []
  if (reportScope === 'question') {
    // 单题报告：只聚合当前提交对应的这道题（不要求整卷其它题已提交/已确认）
    if (anchorQuestion) questionRows = [anchorQuestion]
  }
  if (!questionRows.length && paperId) {
    questionRows = await queryAll('questions', function (q) {
      return q.eq('data->>paper_id', paperId)
    }).catch(function () {
      return []
    })
    questionRows = questionRows.filter(function (row) {
      if (!row) return false
      if (anchorQuestion && row.id === anchorQuestion.id) return true
      const d = isPlainObject(row.data) ? row.data : {}
      return d.is_deleted !== true
    })
  }
  if (!questionRows.length && anchorQuestion) questionRows = [anchorQuestion]
  if (anchorQuestion && !questionRows.some(function (row) { return row && row.id === anchorQuestion.id })) {
    questionRows.push(anchorQuestion)
  }
  questionRows.sort(function (a, b) {
    const na = reportQuestionSortKey(a)
    const nb = reportQuestionSortKey(b)
    if (na !== nb) return na - nb
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''))
  })

  let paperRow = null
  if (paperId) {
    paperRow = await getById('papers', paperId).catch(function () {
      return null
    })
  }

  const studentUid = asString(anchorData.student_uid, '').trim()
  const classId = asString(anchorData.class_id, '').trim()
  // 分页读取该学员全部提交（含历史被替换/软删版本），先过滤软删除与无效记录再按更新时间倒序取候选；
  // 只取前 200 条会让历史提交/重切旧子提交把当前有效提交挤出，报告聚合不到题目
  const mySubmissions = studentUid
    ? (
        await queryAll('submissions', function (q) {
          return q.eq('data->>student_uid', studentUid)
        }).catch(function () {
          return []
        })
      )
        .filter(function (row) {
          const d = isPlainObject(row && row.data) ? row.data : {}
          return d.is_deleted !== true
        })
        .sort(function (a, b) {
          const ta = String(a.updated_at || '')
          const tb = String(b.updated_at || '')
          if (ta !== tb) return ta < tb ? 1 : -1
          return String(b.id || '').localeCompare(String(a.id || ''))
        })
    : []

  const items = []
  const missing = []
  for (let i = 0; i < questionRows.length; i += 1) {
    const qRow = questionRows[i]
    const qData = isPlainObject(qRow.data) ? qRow.data : {}
    const qNo = asString(qData.question_no, '').trim()
    const candidates = mySubmissions.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      if (d.is_deleted === true) return false
      if (asString(d.question_id, '') !== String(qRow.id)) return false
      // 整卷报告只聚合同一父提交下的逐题切分子提交，不与零散逐题提交混算
      if (anchorPaperParentId) {
        if (asString(d.paper_submission_id, '') !== anchorPaperParentId) return false
      } else if (asString(d.paper_submission_id, '')) {
        return false
      }
      if (classId && asString(d.class_id, '') && asString(d.class_id, '') !== classId) return false
      return asString(d.state, '') !== SUBMISSION_STATE.DRAFT
    })
    let chosen = candidates.length ? candidates[0] : null
    if (!chosen && anchorQuestion && String(qRow.id) === String(anchorQuestion.id)) chosen = anchor

    const item = {
      question: project(qRow),
      question_no: qNo,
      submission: null,
      pages: [],
      review: null,
      rubric: null
    }

    if (!chosen) {
      const entry = { question_id: qRow.id, question_no: qNo, reason: 'NO_SUBMISSION' }
      missing.push(entry)
      item.missing_reason = entry.reason
      if (isStudentView) delete item.question.reference_answer
      items.push(item)
      continue
    }

    const chosenData = isPlainObject(chosen.data) ? chosen.data : {}
    item.submission = project(chosen)
    const pageRows = await query('submission_pages', function (q) {
      return q.eq('data->>submission_id', chosen.id).order('data->>page_no', { ascending: true }).limit(20)
    }).catch(function () {
      return []
    })
    const livePageRows = asArray(pageRows).filter(function (row) {
      const d = isPlainObject(row && row.data) ? row.data : {}
      return d.is_deleted !== true
    })
    item.pages = projectList(livePageRows).map(stripPageImage)

    const reviewRows = await query('reviews', function (q) {
      return q.eq('data->>submission_id', chosen.id).order('created_at', { ascending: false }).limit(1)
    }).catch(function () {
      return []
    })
    const reviewRaw = reviewRows.length ? project(reviewRows[0]) : null
    if (reviewRaw) {
      const teacherSnap = isPlainObject(reviewRaw.teacher_snapshot) ? reviewRaw.teacher_snapshot : null
      if (isStudentView) {
        item.review = {
          _id: reviewRaw._id,
          id: reviewRaw.id,
          submission_id: chosen.id,
          ai_snapshot: reviewRaw.ai_snapshot || null,
          teacher_snapshot: teacherSnap,
          final_score: reviewRaw.final_score !== undefined ? reviewRaw.final_score : (teacherSnap && teacherSnap.final_score),
          max_score: reviewRaw.max_score !== undefined ? reviewRaw.max_score : (teacherSnap && teacherSnap.max_score),
          saved_at: reviewRaw.saved_at || null
        }
      } else {
        item.review = reviewRaw
      }
    }

    const rubricId = asString(chosenData.rubric_id, '').trim()
    const rubricVersionRaw = chosenData.rubric_version
    const rubricVersion =
      rubricVersionRaw === undefined || rubricVersionRaw === null || rubricVersionRaw === ''
        ? null
        : Number(rubricVersionRaw)
    if (rubricId && Number.isInteger(rubricVersion) && rubricVersion >= 1) {
      const rubricRow = await getById('rubrics', rubricId + '@v' + rubricVersion).catch(function () {
        return null
      })
      if (rubricRow && !isPurgedRubricRow(rubricRow)) item.rubric = project(rubricRow)
    }

    const teacherSnap = isPlainObject(item.review && item.review.teacher_snapshot)
      ? item.review.teacher_snapshot
      : null
    const confirmed = Boolean(teacherSnap && Array.isArray(teacherSnap.rules) && teacherSnap.rules.length > 0)
    if (!confirmed) {
      const entry = { question_id: qRow.id, question_no: qNo, reason: 'NOT_TEACHER_CONFIRMED' }
      missing.push(entry)
      item.missing_reason = entry.reason
    }

    // 学员视图：未确认提交不下发参考答案；确认后报告需要参考答案
    if (isStudentView && !confirmed) {
      delete item.question.reference_answer
    }
    items.push(item)
  }

  return ok({
    bundle_version: 1,
    template_version: 1,
    anchor_submission_id: anchorId,
    scope: reportScope,
    anchor_question_id: anchorQid,
    anchor_question_no: asString(anchorQuestionData.question_no, ''),
    paper_submission_id: anchorPaperParentId || '',
    is_paper_submission_report: Boolean(anchorPaperParentId),
    paper: {
      paper_id: paperId,
      title: paperRow && isPlainObject(paperRow.data) ? asString(paperRow.data.title, '') : '',
      total_score: paperRow && isPlainObject(paperRow.data) ? toScore(paperRow.data.total_score) : null
    },
    student: {
      name: asString(anchorData.student_name, ''),
      student_no: asString(anchorData.student_no, ''),
      class_id: classId,
      class_name: asString(anchorData.class_name, '')
    },
    questions: items,
    missing: missing,
    ready: missing.length === 0,
    requested_by: actor.uid
  })
}

async function loadRubricForReport(submissionData, questionData) {
  const rid =
    asString(submissionData && submissionData.rubric_id, '').trim() ||
    asString(questionData && questionData.rubric_id, '').trim()
  if (!rid) return null
  const rvRaw =
    submissionData && submissionData.rubric_version !== undefined && submissionData.rubric_version !== null
      ? submissionData.rubric_version
      : questionData && questionData.rubric_version !== undefined && questionData.rubric_version !== null
        ? questionData.rubric_version
        : ''
  const rv = Number(rvRaw)
  if (rvRaw !== '' && Number.isInteger(rv) && rv >= 1) {
    const row = await getById('rubrics', rid + '@v' + rv).catch(function () { return null })
    if (row && !isPurgedRubricRow(row)) return project(row)
  }
  const rows = (
    await queryAll('rubrics', function (q) {
      return q.eq('data->>rubric_id', rid)
    }).catch(function () {
      return []
    })
  ).filter(function (row) {
    return !isPurgedRubricRow(row)
  })
  rows.sort(function (a, b) {
    return (Number((b.data || {}).version) || 0) - (Number((a.data || {}).version) || 0)
  })
  return rows.length ? project(rows[0]) : null
}

async function handleReportGradeGenerate(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const submissionId = asString(payload && payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const submissionRow = await getById('submissions', submissionId)
  if (!submissionRow) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }
  const submissionData = isPlainObject(submissionRow.data) ? submissionRow.data : {}
  const questionId = asString(submissionData.question_id, '').trim()
  const questionRow = questionId
    ? await getById('questions', questionId).catch(function () {
        return null
      })
    : null
  const question = questionRow ? project(questionRow) : {}
  const decoratedList = await enrichSubmissionItems([project(submissionRow)])
  const pages = await query('submission_pages', function (q) {
    return q.eq('data->>submission_id', submissionId).order('data->>page_no', { ascending: true })
  }).catch(function () {
    return []
  })
  const reviews = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  }).catch(function () {
    return []
  })
  const review = reviews.length ? project(reviews[0]) : {}
  const rubric = await loadRubricForReport(submissionData, isPlainObject(questionRow && questionRow.data) ? questionRow.data : {})
  const generatedAt = nowIso()

  const built = gradeReportLib.buildGradeReport({
    submission: Object.assign({}, decoratedList[0] || project(submissionRow), {
      state: stateOf(submissionRow)
    }),
    question: question,
    rubric: rubric || {},
    review: review,
    pages: projectList(pages),
    generatedAt: generatedAt
  })
  if (!built.ok) {
    return fail(built.code || 'REPORT_GENERATE_FAILED', built.message || '生成批改结果报告失败', built.detail || {
      submission_id: submissionId,
      has_ai_snapshot: isPlainObject(review.ai_snapshot),
      has_teacher_snapshot: isPlainObject(review.teacher_snapshot)
    })
  }
  return ok(
    Object.assign({}, built, {
      submission_id: submissionId,
      generated_at: generatedAt,
      requested_by: actor.uid
    })
  )
}

async function loadGradeReportInputs(submissionId) {
  const submissionRow = await getById('submissions', submissionId)
  if (!submissionRow) {
    return {
      error: {
        code: 'SUBMISSION_NOT_FOUND',
        message: '提交记录不存在',
        detail: { submission_id: submissionId }
      }
    }
  }
  const submissionData = isPlainObject(submissionRow.data) ? submissionRow.data : {}
  const questionId = asString(submissionData.question_id, '').trim()
  const questionRow = questionId
    ? await getById('questions', questionId).catch(function () {
        return null
      })
    : null
  const question = questionRow ? project(questionRow) : {}
  const decoratedList = await enrichSubmissionItems([project(submissionRow)])
  const pages = await query('submission_pages', function (q) {
    return q.eq('data->>submission_id', submissionId).order('data->>page_no', { ascending: true })
  }).catch(function () {
    return []
  })
  const reviews = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  }).catch(function () {
    return []
  })
  const review = reviews.length ? project(reviews[0]) : {}
  const rubric = await loadRubricForReport(
    submissionData,
    isPlainObject(questionRow && questionRow.data) ? questionRow.data : {}
  )
  return {
    submissionRow: submissionRow,
    submissionData: submissionData,
    submission: Object.assign({}, decoratedList[0] || project(submissionRow), {
      state: stateOf(submissionRow)
    }),
    question: question,
    rubric: rubric || {},
    review: review,
    pages: projectList(pages)
  }
}

async function handleReportAiGenerate(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const submissionId = asString(payload && payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const inputs = await loadGradeReportInputs(submissionId)
  if (inputs.error) return fail(inputs.error.code, inputs.error.message, inputs.error.detail)

  const teacherSnapshot = isPlainObject(inputs.review.teacher_snapshot) ? inputs.review.teacher_snapshot : null
  const teacherRules = teacherSnapshot && Array.isArray(teacherSnapshot.rules) ? teacherSnapshot.rules : []
  if (!teacherSnapshot || !teacherRules.length) {
    return fail('TEACHER_REVIEW_REQUIRED', '该提交尚无老师终审确认结果，不能生成个性化报告', {
      submission_id: submissionId,
      has_ai_snapshot: isPlainObject(inputs.review.ai_snapshot),
      hint: '请先由老师在审核工作台完成终审确认，再回到报告管理生成 AI 个性化报告。'
    })
  }

  const generatedAt = nowIso()
  const baseReport = gradeReportLib.buildGradeReport({
    submission: inputs.submission,
    question: inputs.question,
    rubric: inputs.rubric,
    review: inputs.review,
    pages: inputs.pages,
    generatedAt: generatedAt
  })
  if (!baseReport.ok) {
    return fail(baseReport.code || 'REPORT_GENERATE_FAILED', baseReport.message || '无法基于老师终审结果生成标准报告', baseReport.detail || {})
  }
  if (baseReport.source_kind !== 'teacher') {
    return fail('TEACHER_REVIEW_REQUIRED', '该提交尚无老师终审确认结果，不能生成个性化报告', {
      submission_id: submissionId
    })
  }

  const prompt = aiReportLib.buildAiReportPrompt({
    baseReport: baseReport,
    answerText: asString(inputs.submissionData.answer_text, ''),
    generatedAt: generatedAt
  })

  let aiResult
  try {
    aiResult = await callAiJson(prompt, {
      maxTokens: 3000,
      timeoutMs: 50000,
      app: aiReportLib.AI_REPORT_APP_ID
    })
  } catch (error) {
    if (error instanceof AppError) {
      return fail(error.code || 'AI_REQUEST_FAILED', error.message || 'AI 生成个性化报告失败', error.detail || undefined)
    }
    throw error
  }

  const parsed = grading.extractJsonObject(aiResult.content)
  const sanitized = aiReportLib.sanitizeAiReportOutput(parsed, baseReport)
  if (!sanitized.ok) {
    return fail(
      sanitized.code || 'AI_REPORT_BAD_SCHEMA',
      sanitized.message || 'AI 返回的个性化报告结构不完整，请重试',
      Object.assign({ sample: asString(aiResult.content, '').slice(0, 400) }, sanitized.detail || {})
    )
  }
  const narrative = sanitized.narrative
  const markdown = aiReportLib.renderAiReportMarkdown({
    baseReport: baseReport,
    narrative: narrative,
    info: { model: aiResult.model, generatedAt: generatedAt, generatedBy: actor.uid }
  })

  const reportId = AI_REPORT_ID_PREFIX + submissionId
  const meta = baseReport.meta || {}
  const summary = baseReport.summary || {}
  const record = {
    kind: 'ai_report',
    submission_id: submissionId,
    student_name: meta.student_name || '',
    student_no: meta.student_no || '',
    class_name: meta.class_name || '',
    paper_title: meta.paper_title || '',
    question_no: meta.question_no || '',
    question_title: meta.question_title || '',
    question_type_label: meta.question_type_label || '',
    rubric_key: meta.rubric_key || '',
    rubric_title: meta.rubric_title || '',
    teacher_name: meta.teacher_name || '',
    teacher_time: meta.teacher_time || '',
    final_total: meta.final_total,
    max_total: meta.max_total,
    status: 'ready',
    deleted: false,
    template_version: aiReportLib.AI_REPORT_TEMPLATE_VERSION,
    template_name: aiReportLib.AI_REPORT_TEMPLATE_NAME,
    model: aiResult.model || '',
    usage: aiResult.usage || null,
    elapsed_ms: Number(aiResult.elapsed_ms) || 0,
    generated_at: generatedAt,
    generated_by: actor.uid,
    headline: narrative.headline,
    narrative: narrative,
    base: {
      meta: meta,
      summary: summary,
      rules: baseReport.rules || [],
      loss_rows: baseReport.loss_rows || [],
      diff_rows: baseReport.diff_rows || []
    },
    markdown: markdown,
    generation_count: 1,
    updated_at: generatedAt
  }

  const existing = await getById(AI_REPORTS_TABLE, reportId).catch(function () {
    return null
  })
  let savedRow = null
  let regenerated = false
  if (existing) {
    const prevCount = Number(existing.data && existing.data.generation_count) || 0
    const patched = await patchData(AI_REPORTS_TABLE, reportId, function (data) {
      return Object.assign({}, data, record, {
        generation_count: prevCount + 1,
        first_generated_at: data.first_generated_at || data.generated_at || generatedAt,
        deleted: false,
        deleted_at: null,
        deleted_by: null
      })
    }).catch(function (error) {
      return { ok: false, reason: 'error', error: error }
    })
    if (!patched.ok) {
      return fail('REPORT_WRITE_FAILED', '保存个性化报告失败', {
        submission_id: submissionId,
        reason: patched.reason || (patched.error && patched.error.message) || 'unknown'
      })
    }
    savedRow = patched.row
    regenerated = true
  } else {
    try {
      savedRow = await insertRow(
        AI_REPORTS_TABLE,
        actor.uid,
        Object.assign({}, record, { first_generated_at: generatedAt }),
        reportId
      )
    } catch (error) {
      return fail('REPORT_WRITE_FAILED', '保存个性化报告失败', {
        submission_id: submissionId,
        reason: (error && error.message) || String(error)
      })
    }
  }

  await writeAudit(actor, 'report.ai.generate', {
    submission_id: submissionId,
    report_id: reportId,
    student_name: record.student_name,
    paper_title: record.paper_title,
    question_no: record.question_no,
    model: record.model,
    final_total: record.final_total,
    max_total: record.max_total,
    template_version: record.template_version,
    regenerated: regenerated
  })

  return ok(
    Object.assign({}, project(savedRow), {
      report_id: reportId,
      regenerated: regenerated
    })
  )
}

async function handleReportAiList(payload) {
  await requireAdmin()
  const keyword = asString(payload && payload.keyword, '').trim().toLowerCase()
  const allReportRows = await queryAll(AI_REPORTS_TABLE).catch(function () {
    return []
  })
  const rows = allReportRows
    .filter(function (row) {
      const data = isPlainObject(row && row.data) ? row.data : {}
      return data.deleted !== true
    })
    .sort(function (a, b) {
      const ta = String(a.updated_at || '')
      const tb = String(b.updated_at || '')
      if (ta !== tb) return ta < tb ? 1 : -1
      return String(b.id || '').localeCompare(String(a.id || ''))
    })
    .slice(0, MAX_LIMIT)
  const items = []
  for (let i = 0; i < rows.length; i += 1) {
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    if (data.deleted === true) continue
    if (keyword) {
      const hay = [
        data.student_name,
        data.student_no,
        data.paper_title,
        data.question_no,
        data.question_title,
        data.teacher_name
      ]
        .map(function (item) {
          return asString(item, '').toLowerCase()
        })
        .join(' ')
      if (hay.indexOf(keyword) === -1) continue
    }
    items.push(
      aiReportLib.toReportListItem(
        Object.assign({}, data, {
          id: rows[i].id,
          report_id: rows[i].id,
          created_at: rows[i].created_at,
          updated_at: rows[i].updated_at
        })
      )
    )
  }
  return ok({ items: items, total: items.length, keyword: keyword })
}

async function handleReportAiGet(payload) {
  await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const reportId = asString(payload && payload.report_id, '').trim()
  const submissionId = asString(payload && payload.submission_id, '').trim()
  let row = null
  if (reportId) row = await getById(AI_REPORTS_TABLE, reportId)
  else if (submissionId) row = await getById(AI_REPORTS_TABLE, AI_REPORT_ID_PREFIX + submissionId)
  else return fail('BAD_ARGUMENT', '缺少 report_id 或 submission_id')
  if (!row || (isPlainObject(row.data) && row.data.deleted === true)) {
    return fail('REPORT_NOT_FOUND', '报告不存在或已删除', {
      report_id: reportId,
      submission_id: submissionId
    })
  }
  const projected = project(row)
  return ok(Object.assign({}, projected, { report_id: projected.id }))
}

async function handleReportAiRemove(payload) {
  const actor = await requireAdmin()
  const reportId = asString(payload && payload.report_id, '').trim()
  if (!reportId) return fail('BAD_ARGUMENT', '缺少 report_id')
  const row = await getById(AI_REPORTS_TABLE, reportId)
  if (!row || (isPlainObject(row.data) && row.data.deleted === true)) {
    return fail('REPORT_NOT_FOUND', '报告不存在或已删除', { report_id: reportId })
  }
  const at = nowIso()
  const patched = await patchData(AI_REPORTS_TABLE, reportId, function (data) {
    return Object.assign({}, data, {
      deleted: true,
      status: 'deleted',
      deleted_at: at,
      deleted_by: actor.uid
    })
  })
  if (!patched.ok) {
    return fail('REPORT_REMOVE_FAILED', '删除报告失败', {
      report_id: reportId,
      reason: patched.reason || 'unknown'
    })
  }
  const rowData = isPlainObject(patched.row && patched.row.data) ? patched.row.data : {}
  await writeAudit(actor, 'report.ai.remove', {
    report_id: reportId,
    submission_id: asString(rowData.submission_id, ''),
    student_name: asString(rowData.student_name, '')
  })
  return ok({ removed: true, report_id: reportId })
}

  return {
    handleReportPaperGet,
    loadRubricForReport,
    handleReportGradeGenerate,
    loadGradeReportInputs,
    handleReportAiGenerate,
    handleReportAiList,
    handleReportAiGet,
    handleReportAiRemove
  }
}

module.exports = { createReportHandlers }
