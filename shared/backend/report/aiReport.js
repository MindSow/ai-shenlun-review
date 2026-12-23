'use strict'

/**
 * AI 个性化批改报告（纯逻辑，无 SDK、无 I/O）。
 *
 * 输入：老师终审确认后的标准报告（lib/gradeReport.js 的 buildGradeReport 结果，
 *       source_kind 必须为 'teacher'）。
 * 输出：prompt → 模型返回 → 清洗后的 narrative → 注入标准模板的 Markdown。
 *
 * 铁律边界：
 * 1. 分数、判定、失分类型、证据摘句全部来自后端老师终审冻结结果；AI 只写个性化文字
 *    点评（总体评价 / 亮点 / 逐条点评 / 薄弱点 / 靶向任务 / 寄语），不得改写分数与判定；
 * 2. 模型只允许引用给定规则编号与给定证据，不编造材料原文、名次、他人成绩等；
 * 3. 模板固定四段（与标准《能力诊断报告》一致）：总体评分与概述 / 分题型作答诊断 /
 *    个性化诊断分析 / 靶向改进任务清单；模板版本升级必须同步改 AI_REPORT_TEMPLATE_VERSION；
 * 4. 本模块不写数据库；落库由云函数 report.ai.generate 负责。
 */

const AI_REPORT_TEMPLATE_VERSION = 1
const AI_REPORT_TEMPLATE_NAME = '申论个性化批改报告'
const AI_REPORT_APP_ID = 'ai_report'

/** 标准模板固定四段（对齐 src/lib/report.js 的能力诊断报告章节） */
const AI_REPORT_SECTIONS = Object.freeze([
  Object.freeze({ key: 'overview', title: '一、总体评分与概述' }),
  Object.freeze({ key: 'diagnosis', title: '二、分题型作答诊断' }),
  Object.freeze({ key: 'analysis', title: '三、个性化诊断分析' }),
  Object.freeze({ key: 'plan', title: '四、靶向改进任务清单' })
])

const MAX_ANSWER_EXCERPT = 1200
const MAX_STRENGTH_ITEMS = 5
const MAX_WEAKNESS_ITEMS = 5
const MAX_ACTION_ITEMS = 6
const MAX_RULE_COMMENTS = 30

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

/** 单行清洗：折叠空白、去控制字符、限制长度 */
function cleanLine(value, max) {
  const s = text(value)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s.slice(0, max)
}

function formatScore(value) {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return String(value)
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100)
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

/** 从标准报告抽出喂给模型的权威数据包（不含提示词以外内容） */
function buildPromptData(baseReport, answerText) {
  const meta = isObj(baseReport.meta) ? baseReport.meta : {}
  const summary = isObj(baseReport.summary) ? baseReport.summary : {}
  const counts = isObj(summary.counts) ? summary.counts : {}
  const rules = Array.isArray(baseReport.rules) ? baseReport.rules : []
  const lossRows = Array.isArray(baseReport.loss_rows) ? baseReport.loss_rows : []
  return {
    template: {
      name: AI_REPORT_TEMPLATE_NAME,
      version: AI_REPORT_TEMPLATE_VERSION,
      sections: AI_REPORT_SECTIONS.map(function (item) {
        return { key: item.key, title: item.title }
      }),
      note: 'AI 只补充个性化文字点评；分数表格、判定与证据由后端按老师终审冻结结果拼接，AI 不改写。'
    },
    student: {
      name: meta.student_name || '',
      student_no: meta.student_no || '',
      class_name: meta.class_name || ''
    },
    paper: {
      title: meta.paper_title || '',
      question_no: meta.question_no || '',
      question_title: meta.question_title || '',
      question_type_label: meta.question_type_label || '',
      rubric_key: meta.rubric_key || '',
      rubric_title: meta.rubric_title || ''
    },
    final_result: {
      source: 'teacher',
      confirmed: true,
      reviewer: meta.teacher_name || '',
      reviewed_at: meta.teacher_time || '',
      total_score: summary.final_total === undefined ? null : summary.final_total,
      max_score: summary.max_total === undefined ? null : summary.max_total,
      counts: {
        appeared: Number(counts.appeared) || 0,
        partial: Number(counts.partial) || 0,
        not_appeared: Number(counts.not_appeared) || 0,
        uncertain: Number(counts.uncertain) || 0,
        removed: Number(counts.removed) || 0
      },
      loss_count: Number(summary.loss_count) || lossRows.length
    },
    rules: rules.map(function (rule) {
      return {
        code: rule.code,
        criterion: rule.criterion || '',
        key_node: rule.key_node || '',
        status_label: rule.status_label || '',
        score: rule.score_text,
        max_score: formatScore(rule.max_score),
        loss_type: rule.loss_type || '',
        quote: rule.quote || '',
        reason: rule.reason || '',
        teacher_action: rule.action_label || '',
        attribution: rule.attribution_label || ''
      }
    }),
    loss_items: lossRows.map(function (row) {
      return {
        code: row.code,
        loss_type: row.loss_type || '',
        criterion: row.criterion || '',
        status_label: row.status_label || '',
        score: row.score_text,
        max_score: formatScore(row.max_score),
        quote: row.quote || '',
        reason: row.reason || '',
        suggestion: row.suggestion || ''
      }
    }),
    answer_excerpt: text(answerText).replace(/\s+/g, ' ').trim().slice(0, MAX_ANSWER_EXCERPT)
  }
}

/**
 * 生成「根据老师终审结果 + 标准模板」的个性化报告 prompt。
 * @param {{baseReport: object, answerText?: string, generatedAt?: string}} input
 */
function buildAiReportPrompt(input) {
  const safe = isObj(input) ? input : {}
  const baseReport = isObj(safe.baseReport) ? safe.baseReport : {}
  const data = buildPromptData(baseReport, safe.answerText)

  const system = [
    '你是资深申论教研老师，负责根据「老师终审确认后的批改结果」和固定标准模板，为一名考生撰写贴合其本次考试情况的个性化批改报告文字点评。',
    '',
    '必须遵守的硬约束：',
    '1. 只能使用用户消息 JSON 中给出的数据（规则编号、判定、分值、失分类型、证据摘句、老师说明、作答摘录）；不得编造分数、名次、排名、人数、未给出的材料原文、未给出的采分点或评语。',
    '2. 分数、判定、失分类型、证据摘句一律以给定数据为准，不得改写、重算或质疑；你只写文字点评。',
    '3. 语言使用简体中文，具体、贴合该生本次作答、可执行；禁止空泛套话、夸大或贬低。',
    '4. 只输出一个 JSON 对象（不要 Markdown 代码围栏，不要额外解释），字段如下：',
    '{',
    '  "headline": "一句话总评标题，不超过 30 字",',
    '  "overall_comment": "总体评价，120—320 字，结合最终得分、命中情况与作答表现，先肯定再指出核心问题",',
    '  "strengths": ["作答亮点 2—4 条，每条不超过 60 字，须有给定数据依据"],',
    '  "rule_comments": [{"code": "规则编号（必须来自给定 rules/loss_items 的 code）", "comment": "针对该条的老师终审结果写个性化点评，不超过 90 字；只点评失分或部分命中的规则"}],',
    '  "weaknesses": ["薄弱能力归纳 2—4 条，每条不超过 70 字，结合失分类型与判定"],',
    '  "action_plan": [{"priority": "高|中|低", "goal": "目标，不超过 25 字", "actions": "具体可执行的改进动作，不超过 90 字", "practice": "训练或自查方式，不超过 50 字"}],',
    '  "encouragement": "给考生的寄语，不超过 60 字"',
    '}',
    '5. action_plan 必须有 2—5 条，按优先级从高到低排列；rule_comments 的 code 不得出现给定数据之外的编号，不得重复。',
    '6. 若没有失分项（loss_items 为空），weaknesses 可给出保持优势的提醒，action_plan 侧重冲刺提升。'
  ].join('\n')

  const user = JSON.stringify(
    {
      task: '根据老师终审确认结果与标准模板，为考生生成个性化批改报告文字点评（JSON）',
      template: data.template,
      student: data.student,
      paper: data.paper,
      final_result: data.final_result,
      rules: data.rules,
      loss_items: data.loss_items,
      answer_excerpt: data.answer_excerpt
    },
    null,
    2
  )

  return { system: system, user: user }
}

function normalizePriority(value) {
  const raw = trim(value).toLowerCase()
  if (raw === '高' || raw === 'high' || raw === 'h' || raw === '1') return '高'
  if (raw === '低' || raw === 'low' || raw === 'l' || raw === '3') return '低'
  return '中'
}

/**
 * 清洗模型返回的 JSON：只保留固定 schema，规则编号必须在标准报告内，优先级闭集归一。
 * @returns {{ok: true, narrative: object} | {ok: false, code: string, message: string, detail?: object}}
 */
function sanitizeAiReportOutput(raw, baseReport) {
  if (!isObj(raw)) {
    return {
      ok: false,
      code: 'AI_REPORT_BAD_SCHEMA',
      message: 'AI 返回的个性化报告不是 JSON 对象，请重试',
      detail: { reason: 'not_object' }
    }
  }
  const report = isObj(baseReport) ? baseReport : {}
  const rules = Array.isArray(report.rules) ? report.rules : []
  const allowedCodes = {}
  rules.forEach(function (rule) {
    if (rule && rule.code) allowedCodes[String(rule.code)] = true
  })

  const headline = cleanLine(raw.headline, 60)
  const overallComment = cleanLine(raw.overall_comment, 600)
  const missing = []
  if (!headline) missing.push('headline')
  if (!overallComment) missing.push('overall_comment')

  const strengths = []
  const seenStrengths = {}
  if (Array.isArray(raw.strengths)) {
    raw.strengths.forEach(function (item) {
      if (strengths.length >= MAX_STRENGTH_ITEMS) return
      const line = cleanLine(item, 120)
      if (!line || seenStrengths[line]) return
      seenStrengths[line] = true
      strengths.push(line)
    })
  }

  const weaknesses = []
  const seenWeaknesses = {}
  if (Array.isArray(raw.weaknesses)) {
    raw.weaknesses.forEach(function (item) {
      if (weaknesses.length >= MAX_WEAKNESS_ITEMS) return
      const line = cleanLine(item, 140)
      if (!line || seenWeaknesses[line]) return
      seenWeaknesses[line] = true
      weaknesses.push(line)
    })
  }

  const ruleComments = []
  const seenCommentCodes = {}
  if (Array.isArray(raw.rule_comments)) {
    raw.rule_comments.forEach(function (item) {
      if (ruleComments.length >= MAX_RULE_COMMENTS) return
      if (!isObj(item)) return
      const code = trim(item.code)
      const comment = cleanLine(item.comment, 180)
      if (!code || !comment) return
      if (!allowedCodes[code]) return
      if (seenCommentCodes[code]) return
      seenCommentCodes[code] = true
      ruleComments.push({ code: code, comment: comment })
    })
  }

  const actionPlan = []
  const rawPlan = Array.isArray(raw.action_plan) ? raw.action_plan : []
  rawPlan.forEach(function (item) {
    if (actionPlan.length >= MAX_ACTION_ITEMS) return
    if (!isObj(item)) return
    const goal = cleanLine(item.goal, 60)
    const actions = cleanLine(item.actions, 200)
    const practice = cleanLine(item.practice, 120)
    if (!goal || !actions) return
    actionPlan.push({
      priority: normalizePriority(item.priority),
      goal: goal,
      actions: actions,
      practice: practice
    })
  })

  const encouragement = cleanLine(raw.encouragement, 160)

  if (!actionPlan.length) missing.push('action_plan')
  if (missing.length) {
    return {
      ok: false,
      code: 'AI_REPORT_BAD_SCHEMA',
      message: 'AI 返回的个性化报告缺少必要字段（' + missing.join('、') + '），请重试',
      detail: { missing: missing }
    }
  }

  return {
    ok: true,
    narrative: {
      headline: headline,
      overall_comment: overallComment,
      strengths: strengths,
      weaknesses: weaknesses,
      rule_comments: ruleComments,
      action_plan: actionPlan,
      encouragement: encouragement
    }
  }
}

/**
 * 把标准报告（老师终审结果）与 AI 个性化点评拼成固定模板 Markdown。
 * 表格中的分数、判定、证据全部取 baseReport；AI 文字仅注入点评段落。
 */
function renderAiReportMarkdown(input) {
  const safe = isObj(input) ? input : {}
  const baseReport = isObj(safe.baseReport) ? safe.baseReport : {}
  const narrative = isObj(safe.narrative) ? safe.narrative : {}
  const info = isObj(safe.info) ? safe.info : {}
  const meta = isObj(baseReport.meta) ? baseReport.meta : {}
  const summary = isObj(baseReport.summary) ? baseReport.summary : {}
  const counts = isObj(summary.counts) ? summary.counts : {}
  const rules = Array.isArray(baseReport.rules) ? baseReport.rules : []
  const lossRows = Array.isArray(baseReport.loss_rows) ? baseReport.loss_rows : []
  const diffRows = Array.isArray(baseReport.diff_rows) ? baseReport.diff_rows : []
  const ruleByCode = {}
  rules.forEach(function (rule) {
    if (rule && rule.code) ruleByCode[String(rule.code)] = rule
  })
  const diffAttrByCode = {}
  diffRows.forEach(function (row) {
    if (row && row.code && row.attribution_label && row.attribution_label !== '—') {
      diffAttrByCode[String(row.code)] = row.attribution_label
    }
  })
  const commentMap = {}
  ;(Array.isArray(narrative.rule_comments) ? narrative.rule_comments : []).forEach(function (item) {
    if (item && item.code) commentMap[String(item.code)] = item.comment || ''
  })

  const title =
    (meta.paper_title ? meta.paper_title + '｜' : '') +
    (meta.student_name || '考生') +
    ' 个性化批改报告'

  const lines = []
  lines.push('# ' + title)
  lines.push('')
  if (narrative.headline) lines.push('> **一句话总评：** ' + narrative.headline)
  lines.push('> 生成时间：' + (info.generatedAt || meta.generated_at || '—') + ' ｜ 模板版本：v' + AI_REPORT_TEMPLATE_VERSION + '（' + AI_REPORT_TEMPLATE_NAME + '）')
  lines.push('> 数据来源：老师终审确认结果（' + (meta.teacher_name || '老师') + ' · ' + (meta.teacher_time || '—') + '）')
  lines.push('> AI 模型：' + (info.model || '—') + '（AI 仅生成个性化文字点评；分数、判定与证据均取自后端冻结结果）')
  lines.push('')

  // 一、总体评分与概述
  lines.push('## ' + AI_REPORT_SECTIONS[0].title)
  lines.push('')
  lines.push(mdRow(['项目', '内容']))
  lines.push(mdRow(['---', '---']))
  lines.push(mdRow(['考生', (meta.student_name || '—') + (meta.student_no ? '（' + meta.student_no + '）' : '')]))
  if (meta.class_name) lines.push(mdRow(['班级', meta.class_name]))
  lines.push(mdRow(['试卷', meta.paper_title || '—']))
  lines.push(mdRow(['题目', [meta.question_no, meta.question_title].filter(Boolean).join(' ') || '—']))
  lines.push(mdRow(['题型', meta.question_type_label || '—']))
  lines.push(mdRow(['冻结采分点', meta.rubric_key ? meta.rubric_key + (meta.rubric_title ? ' · ' + meta.rubric_title : '') : '—']))
  lines.push(mdRow(['最终得分（老师终审）', '**' + formatScore(summary.final_total) + ' / ' + formatScore(summary.max_total) + '**']))
  lines.push(
    mdRow([
      '逐条判定统计',
      '已命中 ' + (Number(counts.appeared) || 0) +
        ' 条 · 部分命中 ' + (Number(counts.partial) || 0) +
        ' 条 · 未命中 ' + (Number(counts.not_appeared) || 0) +
        ' 条 · 存疑 ' + (Number(counts.uncertain) || 0) +
        ' 条' + (counts.removed ? ' · 老师移除 ' + counts.removed + ' 条' : '')
    ])
  )
  lines.push('')
  lines.push('**总体评价：** ' + (narrative.overall_comment || '—'))
  lines.push('')
  const strengths = Array.isArray(narrative.strengths) ? narrative.strengths : []
  if (strengths.length) {
    lines.push('**作答亮点：**')
    lines.push('')
    strengths.forEach(function (item) {
      lines.push('- ' + item)
    })
    lines.push('')
  }

  // 二、分题型作答诊断
  lines.push('## ' + AI_REPORT_SECTIONS[1].title)
  lines.push('')
  lines.push('> 本题所属题型：' + (meta.question_type_label || '—') + '；判定与得分来自老师终审确认结果，「个性化点评」由 AI 依据给定数据生成。')
  lines.push('')
  lines.push(mdRow(['编号', '判据 / 要点', '判定', '得分 / 满分', '证据摘句', '老师终审说明', 'AI 个性化点评']))
  lines.push(mdRow(['---', '---', '---', '---', '---', '---', '---']))
  rules.forEach(function (rule) {
    const code = rule.code || ''
    lines.push(
      mdRow([
        code,
        rule.criterion || rule.key_node || '—',
        rule.status_label || '—',
        formatScore(rule.score) + ' / ' + formatScore(rule.max_score),
        rule.quote || '—',
        rule.reason || rule.action_label || '—',
        commentMap[code] || '—'
      ])
    )
  })
  lines.push('')

  // 三、个性化诊断分析
  lines.push('## ' + AI_REPORT_SECTIONS[2].title)
  lines.push('')
  const weaknesses = Array.isArray(narrative.weaknesses) ? narrative.weaknesses : []
  if (weaknesses.length) {
    lines.push('**薄弱点归纳：**')
    lines.push('')
    weaknesses.forEach(function (item) {
      lines.push('- ' + item)
    })
    lines.push('')
  }
  if (lossRows.length) {
    lines.push('**失分要点与老师终审归因：**')
    lines.push('')
    lines.push(mdRow(['编号', '失分类型', '失分要点', '判定', '证据摘句', '老师确认说明', '五类归因']))
    lines.push(mdRow(['---', '---', '---', '---', '---', '---', '---']))
    lossRows.forEach(function (row) {
      lines.push(
        mdRow([
          row.code || '',
          row.loss_type || '—',
          row.criterion || '—',
          row.status_label || '—',
          row.quote || '—',
          row.reason || '—',
          row.attribution_label ||
            (ruleByCode[row.code] && ruleByCode[row.code].attribution_label) ||
            diffAttrByCode[row.code] ||
            '—'
        ])
      )
    })
    lines.push('')
  } else {
    lines.push('本次老师终审未发现失分点。')
    lines.push('')
  }

  // 四、靶向改进任务清单
  lines.push('## ' + AI_REPORT_SECTIONS[3].title)
  lines.push('')
  const plan = Array.isArray(narrative.action_plan) ? narrative.action_plan : []
  lines.push(mdRow(['优先级', '目标', '具体行动', '训练 / 自查方式']))
  lines.push(mdRow(['---', '---', '---', '---']))
  plan.forEach(function (item) {
    lines.push(mdRow([item.priority || '中', item.goal || '—', item.actions || '—', item.practice || '—']))
  })
  lines.push('')
  if (narrative.encouragement) {
    lines.push('**老师寄语：** ' + narrative.encouragement)
    lines.push('')
  }

  lines.push('---')
  lines.push('')
  lines.push('> 说明：本报告依据老师终审确认结果与固定标准模板（v' + AI_REPORT_TEMPLATE_VERSION + '）生成；AI 只负责个性化文字点评，不改变分数、判定与证据摘句。分数由后端按冻结采分点版本 ' + (meta.rubric_key || '—') + ' 机械计分，AI 初批快照只读。')
  lines.push('')
  return lines.join('\n')
}

/** 列表项精简投影（不含 markdown / base 大字段） */
function toReportListItem(record) {
  const safe = isObj(record) ? record : {}
  return {
    id: safe.id || safe.report_id || '',
    report_id: safe.report_id || safe.id || '',
    submission_id: safe.submission_id || '',
    student_name: safe.student_name || '',
    student_no: safe.student_no || '',
    class_name: safe.class_name || '',
    paper_title: safe.paper_title || '',
    question_no: safe.question_no || '',
    question_title: safe.question_title || '',
    question_type_label: safe.question_type_label || '',
    teacher_name: safe.teacher_name || '',
    teacher_time: safe.teacher_time || '',
    final_total: safe.final_total === undefined ? null : safe.final_total,
    max_total: safe.max_total === undefined ? null : safe.max_total,
    headline: safe.headline || '',
    model: safe.model || '',
    template_version: safe.template_version || AI_REPORT_TEMPLATE_VERSION,
    generated_at: safe.generated_at || '',
    generation_count: Number(safe.generation_count) || 1,
    status: safe.status || 'ready'
  }
}

module.exports = {
  AI_REPORT_TEMPLATE_VERSION,
  AI_REPORT_TEMPLATE_NAME,
  AI_REPORT_APP_ID,
  AI_REPORT_SECTIONS,
  buildPromptData,
  buildAiReportPrompt,
  sanitizeAiReportOutput,
  renderAiReportMarkdown,
  toReportListItem,
  formatScore,
  normalizePriority
}
