'use strict'

/**
 * 批改结果报告模块（纯逻辑，无 SDK、无 I/O）。
 *
 * 职责：把「批改结果」（AI 初批快照 / 老师终审快照 + 冻结采分点 + 题目/提交信息）
 * 拼装成一份结构化的「批改结果报告」，并渲染成可下载的 Markdown 文本。
 *
 * 铁律边界：
 * 1. 只读取快照里的既有判定与分值，不重新判分、不重新累加总分；分数缺失显示「—」；
 * 2. 已存档的 AI 快照只读，不覆盖、不改写；有老师终审时以老师终审为最终结果，
 *    同时保留 AI 初批对照（差异逐条列出）；
 * 3. 不编造证据：证据摘句、理由只展示快照/采分点里已有的文字，缺失写「—」；
 * 4. 本模块不写数据库；由调用方（云函数 report.grade.generate）以只读接口暴露。
 */

const REPORT_TEMPLATE_VERSION = 1

const STATUS_LABELS = Object.freeze({
  appeared: '已命中',
  partial: '部分命中',
  not_appeared: '未命中',
  uncertain: '存疑',
  removed: '老师移除'
})

const ACTION_LABELS = Object.freeze({
  accept: '确认',
  correct: '修改',
  reason_only: '改理由',
  remove: '移除',
  add: '新增'
})

const ATTRIBUTION_LABELS = Object.freeze({
  A_rule_missing: 'A 规则缺失',
  B_rule_ambiguous: 'B 规则歧义',
  C_evidence_error: 'C 取证错误',
  D_location_error: 'D 定位错误',
  E_case_exception: 'E 个案例外'
})

const CANDIDATE_POOL_ATTRIBUTIONS = Object.freeze(['A_rule_missing', 'B_rule_ambiguous'])

const LOSS_TYPE_ADVICE = Object.freeze({
  要点遗漏: '回到材料逐段找点，按采分点关键词分条作答，确保每个要点都写到。',
  论点遗漏: '先定总论点与分论点，再围绕分论点补充论据，避免缺少论点维度。',
  语言表达: '规范表达、前置主题词，减少口语化与复述材料，提升概括性。',
  '格式/文体': '按题目要求的文种与格式书写，注意标题、称谓、落款与段落安排。',
  逻辑结构: '分条作答、层次清晰，按「问题—原因—对策」或「总—分」结构展开论证。'
})

const QUESTION_TYPE_LABELS = Object.freeze({
  summary: '归纳概括',
  analysis: '综合分析',
  measure: '提出对策',
  execution: '公文实务',
  essay: '文章写作'
})

const STATE_LABELS = Object.freeze({
  draft: '草稿',
  queued_initial: '待初批',
  initial_done: '已初批',
  manual_pending: '待人工批改',
  pending_review: '待审核',
  final_reviewed: '已终审',
  annotating: '批注合成',
  reporting: '报告中',
  read: '已读'
})

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function text(v) {
  if (typeof v === 'string') return v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function trim(v) {
  return text(v).trim()
}

function num(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function firstNum(values) {
  for (let i = 0; i < values.length; i += 1) {
    const n = num(values[i])
    if (n !== null) return n
  }
  return null
}

function firstText(values) {
  for (let i = 0; i < values.length; i += 1) {
    const s = trim(values[i])
    if (s) return s
  }
  return ''
}

function round2(n) {
  const v = num(n)
  if (v === null) return null
  return Math.round(v * 100) / 100
}

function formatScore(value) {
  const n = num(value)
  if (n === null) return '—'
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100)
}

function statusLabel(status) {
  const key = trim(status)
  return STATUS_LABELS[key] || key || '—'
}

function actionLabel(action) {
  const key = trim(action)
  return ACTION_LABELS[key] || key || '—'
}

function attributionLabel(attr) {
  const key = trim(attr)
  return ATTRIBUTION_LABELS[key] || key || '—'
}

/** 由 AI 快照（findings + score_lines 或 rules）归一出 AI 规则列表（只读既有分值） */
function aiRulesFromSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return []
  const findings = Array.isArray(snapshot.findings)
    ? snapshot.findings
    : Array.isArray(snapshot.rules)
      ? snapshot.rules
      : Array.isArray(snapshot.results)
        ? snapshot.results
        : []
  const lines = Array.isArray(snapshot.score_lines) ? snapshot.score_lines : []
  const lineByCode = {}
  lines.forEach((line) => {
    if (line && line.code !== undefined && line.code !== null) lineByCode[String(line.code)] = line
  })
  return findings
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const code = trim(item.code)
      if (!code) return null
      const line = lineByCode[code] || {}
      const maxScore = firstNum([item.max_score, line.max_score])
      // 只取后端落库的分值：优先 score_lines.awarded，其次规则自带的 score
      let score = firstNum([line.awarded, item.awarded, item.score])
      if (score === null && trim(item.status) === 'appeared' && maxScore !== null) {
        // AI 快照在无 score_lines（历史数据）时，已命中规则按满分显示（仅展示，不写回）
        score = maxScore
      }
      return {
        code,
        status: trim(item.status) || (num(score) > 0 ? 'appeared' : 'not_appeared'),
        score,
        max_score: maxScore,
        quote: trim(item.quote),
        reason: trim(item.reason) || trim(line.reason),
        confidence: num(item.confidence),
        downgrade_reason: trim(item.downgrade_reason),
        source: 'ai'
      }
    })
    .filter(Boolean)
}

/** 由老师终审快照归一出老师规则列表（只读既有分值） */
function teacherRulesFromSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return []
  const rules = Array.isArray(snapshot.rules)
    ? snapshot.rules
    : Array.isArray(snapshot.findings)
      ? snapshot.findings
      : []
  return rules
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const code = trim(item.code)
      if (!code) return null
      const score = firstNum([item.score, item.awarded])
      const maxScore = firstNum([item.max_score])
      return {
        code,
        status: trim(item.status) || (score !== null && score > 0 ? 'appeared' : 'not_appeared'),
        score,
        max_score: maxScore,
        criterion: trim(item.criterion),
        key_node: trim(item.key_node),
        quote: trim(item.quote),
        reason: trim(item.reason),
        action: trim(item.action),
        attribution: trim(item.attribution),
        loss_type: trim(item.loss_type),
        max_score_from_rule: maxScore,
        source: 'teacher'
      }
    })
    .filter(Boolean)
}

function rubricRuleMap(rubric) {
  const map = {}
  const rules = rubric && Array.isArray(rubric.rules) ? rubric.rules : []
  rules.forEach((rule) => {
    if (!rule || typeof rule !== 'object') return
    const code = trim(rule.code)
    if (!code) return
    map[code] = {
      code,
      criterion: trim(rule.criterion) || trim(rule.key_node) || code,
      key_node: trim(rule.key_node),
      group: trim(rule.group),
      max_score: num(rule.max_score),
      loss_type: trim(rule.loss_type),
      material_source: trim(rule.material_source),
      negative_example: trim(rule.negative_example)
    }
  })
  return map
}

function inCandidatePool(attribution) {
  return CANDIDATE_POOL_ATTRIBUTIONS.indexOf(trim(attribution)) !== -1
}

/**
 * 生成批改结果报告主函数。
 * @param {{
 *   submission?: object, question?: object, rubric?: object, review?: object,
 *   pages?: Array, generatedAt?: string, rubric_key?: string
 * }} input
 * @returns {{ok:boolean, code?:string, message?:string, detail?:object}}
 */
function buildGradeReport(input) {
  const safe = isObj(input) ? input : {}
  const submission = isObj(safe.submission) ? safe.submission : {}
  const question = isObj(safe.question) ? safe.question : {}
  const rubric = isObj(safe.rubric) ? safe.rubric : {}
  const review = isObj(safe.review) ? safe.review : {}
  const pages = Array.isArray(safe.pages) ? safe.pages : []

  const aiSnapshot = isObj(review.ai_snapshot) ? review.ai_snapshot : null
  const teacherSnapshot = isObj(review.teacher_snapshot) ? review.teacher_snapshot : null
  const aiRules = aiRulesFromSnapshot(aiSnapshot)
  const teacherRules = teacherRulesFromSnapshot(teacherSnapshot)

  if (!aiSnapshot && !teacherRules.length) {
    return {
      ok: false,
      code: 'REPORT_NO_GRADE_RESULT',
      message: '该提交尚无批改结果（AI 初批或老师终审），请先运行 AI 初批或完成老师终审后再生成报告'
    }
  }

  const rubricMap = rubricRuleMap(rubric)
  const aiMap = {}
  aiRules.forEach((rule) => { aiMap[rule.code] = rule })
  const teacherMap = {}
  teacherRules.forEach((rule) => { teacherMap[rule.code] = rule })

  const hasTeacher = teacherRules.length > 0
  const sourceKind = hasTeacher ? 'teacher' : 'ai'
  const sourceLabel = hasTeacher ? '老师终审确认结果' : 'AI 初批结果（未经老师终审）'

  // 规则顺序：以冻结采分点的规则顺序为准；快照里额外出现的规则追加在后面
  const rubricOrder = Object.keys(rubricMap)
  const seen = {}
  const codes = []
  rubricOrder.forEach((code) => { seen[code] = true; codes.push(code) })
  const baseline = hasTeacher ? teacherRules : aiRules
  baseline.forEach((rule) => {
    if (!seen[rule.code]) {
      seen[rule.code] = true
      codes.push(rule.code)
    }
  })
  // 老师终审后：AI 有但老师未保留的规则 → 老师移除
  if (hasTeacher) {
    aiRules.forEach((rule) => {
      if (!seen[rule.code]) {
        seen[rule.code] = true
        codes.push(rule.code)
      }
    })
  }

  const rules = codes.map((code) => {
    const meta = rubricMap[code] || {}
    const ai = aiMap[code] || null
    const teacher = teacherMap[code] || null
    const base = hasTeacher ? teacher : ai
    const removed = hasTeacher && !teacher && !!ai
    const finalRule = removed ? null : base
    const finalStatus = removed ? 'removed' : finalRule ? finalRule.status : ''
    const maxScore = firstNum([
      meta.max_score,
      finalRule && finalRule.max_score,
      ai && ai.max_score,
      teacher && teacher.max_score
    ])
    const finalScore = removed ? 0 : finalRule ? num(finalRule.score) : null
    const lossType = trim((finalRule && finalRule.loss_type) || meta.loss_type)
    const action = teacher ? trim(teacher.action) : ''
    const attribution = teacher ? trim(teacher.attribution) : ''
    const isLoss =
      removed ||
      finalStatus === 'not_appeared' ||
      finalStatus === 'uncertain' ||
      finalStatus === 'partial' ||
      (finalScore !== null && maxScore !== null && finalScore < maxScore - 1e-6)
    return {
      code,
      criterion: (finalRule && trim(finalRule.criterion)) || meta.criterion || code,
      key_node: (finalRule && trim(finalRule.key_node)) || meta.key_node || '',
      group: meta.group || '',
      max_score: maxScore,
      status: finalStatus,
      status_label: statusLabel(finalStatus),
      score: finalScore,
      score_text: formatScore(finalScore),
      loss_type: lossType,
      quote: (finalRule && trim(finalRule.quote)) || (ai && ai.quote) || '',
      reason: (finalRule && trim(finalRule.reason)) || (ai && ai.reason) || '',
      action,
      action_label: action ? actionLabel(action) : '',
      attribution,
      attribution_label: attribution ? attributionLabel(attribution) : '',
      in_candidate_pool: attribution ? inCandidatePool(attribution) : false,
      loss_candidate: Boolean(isLoss),
      ai: ai
        ? {
            status: ai.status,
            status_label: statusLabel(ai.status),
            score: ai.score,
            score_text: formatScore(ai.score),
            quote: ai.quote,
            reason: ai.reason
          }
        : null,
      teacher: teacher
        ? {
            status: removed ? 'removed' : teacher.status,
            status_label: removed ? STATUS_LABELS.removed : statusLabel(teacher.status),
            score: teacher.score,
            score_text: formatScore(teacher.score),
            reason: teacher.reason,
            action: teacher.action,
            action_label: teacher.action ? actionLabel(teacher.action) : '',
            attribution: teacher.attribution,
            attribution_label: teacher.attribution ? attributionLabel(teacher.attribution) : ''
          }
        : null
    }
  })

  const counts = { appeared: 0, partial: 0, not_appeared: 0, uncertain: 0, removed: 0, other: 0 }
  rules.forEach((rule) => {
    if (Object.prototype.hasOwnProperty.call(counts, rule.status) && rule.status !== 'other') counts[rule.status] += 1
    else counts.other += 1
  })

  const lossRows = rules
    .filter((rule) => rule.loss_candidate)
    .map((rule) => ({
      code: rule.code,
      criterion: rule.criterion,
      key_node: rule.key_node,
      status: rule.status,
      status_label: rule.status_label,
      max_score: rule.max_score,
      score: rule.score,
      score_text: rule.score_text,
      loss_type: rule.loss_type || '要点遗漏',
      quote: rule.quote,
      reason: rule.reason,
      suggestion:
        LOSS_TYPE_ADVICE[rule.loss_type || '要点遗漏'] ||
        LOSS_TYPE_ADVICE['要点遗漏'],
      action_label: rule.action_label,
      attribution_label: rule.attribution_label
    }))

  const diffRows = []
  if (hasTeacher && aiRules.length) {
    const sourceDiff = Array.isArray(review.diff) && review.diff.length ? review.diff : null
    if (sourceDiff) {
      sourceDiff.forEach((item) => {
        if (!item || typeof item !== 'object') return
        const code = trim(item.code) || trim(item.rule_code)
        const ai = aiMap[code] || null
        const teacher = teacherMap[code] || null
        diffRows.push({
          code,
          fields: Array.isArray(item.fields) ? item.fields.map((f) => trim(f)).filter(Boolean) : [],
          ai_status: ai ? statusLabel(ai.status) : '—',
          ai_score: ai ? formatScore(ai.score) : '—',
          teacher_status: teacher ? statusLabel(teacher.status) : '老师移除',
          teacher_score: teacher ? formatScore(teacher.score) : '—',
          attribution: trim(item.attribution),
          attribution_label: attributionLabel(item.attribution),
          in_candidate_pool: inCandidatePool(item.attribution)
        })
      })
    } else {
      codes.forEach((code) => {
        const ai = aiMap[code] || null
        const teacher = teacherMap[code] || null
        const fields = []
        if (ai && !teacher) fields.push('老师移除规则')
        if (!ai && teacher) fields.push('老师新增规则')
        if (ai && teacher) {
          if (ai.status !== teacher.status) fields.push('判定状态')
          if (formatScore(ai.score) !== formatScore(teacher.score)) fields.push('分值')
          if ((ai.reason || '') !== (teacher.reason || '')) fields.push('理由')
        }
        if (!fields.length) return
        diffRows.push({
          code,
          fields,
          ai_status: ai ? statusLabel(ai.status) : '—',
          ai_score: ai ? formatScore(ai.score) : '—',
          teacher_status: teacher ? statusLabel(teacher.status) : '老师移除',
          teacher_score: teacher ? formatScore(teacher.score) : '—',
          attribution: teacher ? trim(teacher.attribution) : '',
          attribution_label: teacher && teacher.attribution ? attributionLabel(teacher.attribution) : '—',
          in_candidate_pool: teacher ? inCandidatePool(teacher.attribution) : false
        })
      })
    }
  }

  const finalTotal = firstNum([
    review.final_score,
    hasTeacher && teacherSnapshot ? teacherSnapshot.total_score : null,
    hasTeacher && teacherSnapshot ? teacherSnapshot.final_score : null,
    submission.final_score,
    aiSnapshot ? aiSnapshot.ai_total_score : null,
    aiSnapshot ? aiSnapshot.total_score : null
  ])
  const maxTotal = firstNum([
    review.max_score,
    hasTeacher && teacherSnapshot ? teacherSnapshot.max_score : null,
    aiSnapshot ? aiSnapshot.max_score : null,
    submission.max_score,
    question.total_score,
    rubric.total_score
  ])
  const rubricId = trim(submission.rubric_id) || trim(question.rubric_id) || trim(rubric.rubric_id)
  const rubricVersion = firstNum([
    submission.rubric_version,
    question.rubric_version,
    rubric.version
  ])
  const rubricKey = rubricId ? rubricId + (rubricVersion !== null ? '@v' + rubricVersion : '') : ''

  const meta = {
    template_version: REPORT_TEMPLATE_VERSION,
    paper_title: trim(submission.paper_title) || trim(question.paper_title) || '未命名试卷',
    question_no: trim(submission.question_no) || trim(question.question_no) || '',
    question_title: trim(submission.question_title) || trim(question.title) || '',
    question_type: trim(question.question_type) || '',
    question_type_label:
      QUESTION_TYPE_LABELS[trim(question.question_type)] || trim(question.question_type) || '—',
    student_name: trim(submission.student_name) || '未命名学员',
    student_no: trim(submission.student_no) || '',
    class_name: trim(submission.class_name) || '',
    state: trim(submission.state) || '',
    state_label: STATE_LABELS[trim(submission.state)] || trim(submission.state) || '—',
    rubric_id: rubricId,
    rubric_version: rubricVersion,
    rubric_key: rubricKey,
    rubric_title: trim(rubric.title) || trim(submission.rubric_title) || '',
    final_total: finalTotal,
    max_total: maxTotal,
    ai_total: aiSnapshot ? firstNum([aiSnapshot.ai_total_score, aiSnapshot.total_score]) : null,
    teacher_total: teacherSnapshot ? firstNum([teacherSnapshot.total_score, teacherSnapshot.final_score]) : null,
    ai_model: aiSnapshot ? firstText([aiSnapshot.model, aiSnapshot.model_name, aiSnapshot.engine]) : '',
    ai_time: aiSnapshot ? firstText([aiSnapshot.created_at, aiSnapshot.saved_at, aiSnapshot.reviewed_at]) : '',
    teacher_name: teacherSnapshot
      ? firstText([teacherSnapshot.reviewer_name, teacherSnapshot.reviewer, teacherSnapshot.teacher_name, teacherSnapshot.saved_by])
      : '',
    teacher_time: teacherSnapshot
      ? firstText([teacherSnapshot.reviewed_at, teacherSnapshot.saved_at, review.saved_at])
      : '',
    answer_length: trim(submission.answer_text).length,
    page_count: pages.length,
    generated_at: trim(safe.generatedAt) || ''
  }

  const title =
    (meta.paper_title ? meta.paper_title + ' · ' : '') +
    (meta.question_no ? meta.question_no + ' ' : '') +
    (meta.question_title || '批改结果报告')

  const markdown = renderMarkdown({
    title,
    meta,
    source_kind: sourceKind,
    source_label: sourceLabel,
    summary: {
      final_total: finalTotal,
      max_total: maxTotal,
      counts,
      loss_count: lossRows.length,
      ai_total: meta.ai_total,
      teacher_total: meta.teacher_total
    },
    rules,
    loss_rows: lossRows,
    diff_rows: diffRows
  })

  return {
    ok: true,
    title,
    template_version: REPORT_TEMPLATE_VERSION,
    generated_at: meta.generated_at,
    source_kind: sourceKind,
    source_label: sourceLabel,
    meta,
    summary: {
      final_total: finalTotal,
      max_total: maxTotal,
      counts,
      loss_count: lossRows.length,
      rule_count: rules.length
    },
    rules,
    loss_rows: lossRows,
    diff_rows: diffRows,
    markdown
  }
}

function mdCell(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/\r?\n/g, '<br>')
    .replace(/\|/g, '\\|')
    .trim()
}

function mdRow(cells) {
  return '| ' + cells.map(mdCell).join(' | ') + ' |'
}

function renderMarkdown(report) {
  const { title, meta, source_label: sourceLabel, summary, rules, loss_rows: lossRows, diff_rows: diffRows } = report
  const lines = []
  lines.push('# ' + title)
  lines.push('')
  lines.push('> 生成时间：' + (meta.generated_at || '—'))
  lines.push('> 数据来源：' + sourceLabel)
  lines.push('> 模板版本：v' + report.template_version)
  lines.push('')
  lines.push('## 一、基本信息')
  lines.push('')
  lines.push(mdRow(['项目', '内容']))
  lines.push(mdRow(['---', '---']))
  lines.push(mdRow(['学员', meta.student_name + (meta.student_no ? '（' + meta.student_no + '）' : '')]))
  if (meta.class_name) lines.push(mdRow(['班级', meta.class_name]))
  lines.push(mdRow(['试卷', meta.paper_title]))
  lines.push(mdRow(['题目', [meta.question_no, meta.question_title].filter(Boolean).join(' ') || '—']))
  lines.push(mdRow(['题型', meta.question_type_label]))
  lines.push(mdRow(['冻结采分点', meta.rubric_key ? meta.rubric_key + (meta.rubric_title ? ' · ' + meta.rubric_title : '') : '—']))
  lines.push(mdRow(['提交状态', meta.state_label]))
  lines.push(mdRow(['作答字数 / 图片页数', meta.answer_length + ' 字 / ' + meta.page_count + ' 页']))
  lines.push('')

  lines.push('## 二、得分概览')
  lines.push('')
  lines.push('- 最终得分：**' + formatScore(summary.final_total) + ' / ' + formatScore(summary.max_total) + '**')
  if (summary.ai_total !== null) lines.push('- AI 初批得分（只读快照）：' + formatScore(summary.ai_total))
  if (summary.teacher_total !== null) lines.push('- 老师终审得分：' + formatScore(summary.teacher_total))
  lines.push(
    '- 逐条判定统计：已命中 ' +
      summary.counts.appeared +
      ' 条 · 部分命中 ' +
      summary.counts.partial +
      ' 条 · 未命中 ' +
      summary.counts.not_appeared +
      ' 条 · 存疑 ' +
      summary.counts.uncertain +
      ' 条' +
      (summary.counts.removed ? ' · 老师移除 ' + summary.counts.removed + ' 条' : '')
  )
  lines.push('- 模型：' + (meta.ai_model || '—') + (meta.ai_time ? '（' + meta.ai_time + '）' : ''))
  lines.push(
    '- 终审老师：' +
      (meta.teacher_name || (meta.teacher_time ? '已确认' : '—')) +
      (meta.teacher_time ? '（' + meta.teacher_time + '）' : '')
  )
  lines.push('')

  lines.push('## 三、逐条规则批改结果')
  lines.push('')
  lines.push(mdRow(['编号', '判据', '满分', '判定', '得分', '证据摘句', '说明', '老师动作']))
  lines.push(mdRow(['---', '---', '---', '---', '---', '---', '---', '---']))
  rules.forEach((rule) => {
    lines.push(
      mdRow([
        rule.code,
        rule.criterion,
        formatScore(rule.max_score),
        rule.status_label,
        rule.score_text,
        rule.quote || '—',
        rule.reason || '—',
        rule.action_label || '—'
      ])
    )
  })
  lines.push('')

  lines.push('## 四、失分要点与改进建议')
  lines.push('')
  if (!lossRows.length) {
    lines.push('本次未发现明显失分点。')
  } else {
    lines.push(mdRow(['编号', '失分类型', '判据 / 要点', '判定', '失分', '证据摘句', '改进建议']))
    lines.push(mdRow(['---', '---', '---', '---', '---', '---', '---']))
    lossRows.forEach((row) => {
      const lost =
        row.score !== null && row.max_score !== null
          ? formatScore(Math.max(0, row.max_score - row.score)) + ' / ' + formatScore(row.max_score)
          : '—'
      lines.push(
        mdRow([
          row.code,
          row.loss_type,
          row.criterion,
          row.status_label,
          lost,
          row.quote || '—',
          row.suggestion
        ])
      )
    })
  }
  lines.push('')

  if (report.source_kind === 'teacher') {
    lines.push('## 五、AI 初批与老师终审差异')
    lines.push('')
    if (!diffRows.length) {
      lines.push('两份快照一致：老师未改动 AI 初批结果。')
    } else {
      lines.push(mdRow(['编号', '差异字段', 'AI 初批', '老师终审', '五类归因', '候选池']))
      lines.push(mdRow(['---', '---', '---', '---', '---', '---']))
      diffRows.forEach((row) => {
        lines.push(
          mdRow([
            row.code,
            row.fields.join('、') || '—',
            row.ai_status + ' / ' + row.ai_score + ' 分',
            row.teacher_status + ' / ' + row.teacher_score + ' 分',
            row.attribution_label,
            row.in_candidate_pool ? 'A/B 进候选池' : 'C/D/E 不进候选池'
          ])
        )
      })
    }
    lines.push('')
  }

  lines.push('## ' + (report.source_kind === 'teacher' ? '六' : '五') + '、溯源说明')
  lines.push('')
  lines.push('- 本报告只读取已落库的 AI 初批快照与老师终审快照展示，不重新判分、不重新累加总分。')
  lines.push('- 分数由后端按冻结采分点版本 ' + (meta.rubric_key || '—') + ' 机械计分；AI 快照只读，不得覆盖。')
  if (report.source_kind !== 'teacher') {
    lines.push('- 本报告基于 AI 初批结果生成（尚未经老师终审确认），仅供老师核对参考，不构成最终成绩。')
  }
  lines.push('')
  return lines.join('\n')
}

module.exports = {
  REPORT_TEMPLATE_VERSION,
  STATUS_LABELS,
  ACTION_LABELS,
  ATTRIBUTION_LABELS,
  LOSS_TYPE_ADVICE,
  aiRulesFromSnapshot,
  teacherRulesFromSnapshot,
  buildGradeReport
}
