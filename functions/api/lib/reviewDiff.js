'use strict'

/**
 * 老师终审差异计算（纯函数，无 SDK / 无 I/O），供 api 云函数与 node:test 共用。
 *
 * 为什么单独抽出来：
 * 1. AI 初批快照存的是 `findings`（逐条取证：status/quote/…）与
 *    `score_lines`（后端机械计分明细：awarded），**不是** `rules` 数组；
 *    老师终审快照存的是 `rules`（含每条 score/status/action/attribution）。
 *    比较两份快照时必须先把 AI 的 findings 与 score_lines 合并成「规则 + 分值」，
 *    否则无改动保存时会被误判成「所有规则均为老师新增」，触发 ATTRIBUTION_REQUIRED。
 * 2. 差异归因是铁律 3 的门槛：只有真正改动（状态/分值不同、老师新增、老师移除）
 *    才进入 diff 并要求五类归因之一。
 *
 * 约定：本文件不 require 任何外部包。
 */

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function asString(value, fallback) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback === undefined ? '' : fallback
}

function toScore(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

/**
 * 把 AI 初批快照转成「规则映射」：
 * - 优先 `rules` / `results`（旧格式或回传的规则数组）；
 * - 否则使用 `findings`，并把 `score_lines` 的 awarded / max_score 合并回对应 code。
 */
function buildRuleMap(snapshot) {
  const map = {}
  if (!snapshot || typeof snapshot !== 'object') return map

  const direct = Array.isArray(snapshot.rules)
    ? snapshot.rules
    : Array.isArray(snapshot.results)
      ? snapshot.results
      : null

  if (direct) {
    direct.forEach(function (rule) {
      if (!rule) return
      const code = asString(rule.code || rule.rule_code, '').trim()
      if (code) map[code] = rule
    })
    return map
  }

  const findings = asArray(snapshot.findings)
  const lines = asArray(snapshot.score_lines)
  const lineByCode = {}
  lines.forEach(function (line) {
    if (!line) return
    const code = asString(line.code || line.rule_code, '').trim()
    if (code) lineByCode[code] = line
  })

  findings.forEach(function (finding) {
    if (!finding) return
    const code = asString(finding.code || finding.rule_code, '').trim()
    if (!code) return
    const line = lineByCode[code] || {}
    let score = finding.score !== undefined && finding.score !== null
      ? toScore(finding.score)
      : null
    if (score === null && line.awarded !== undefined && line.awarded !== null) {
      score = toScore(line.awarded)
    }
    if (score === null) {
      // 兜底：与 grading.assign 引擎同口径（appeared 取满分，其余 0），仅用于比较而非结算
      score = asString(finding.status, '') === 'appeared'
        ? (toScore(finding.max_score) !== null ? toScore(finding.max_score) : toScore(line.max_score))
        : 0
      if (score === null) score = 0
    }
    const maxScore = toScore(finding.max_score) !== null
      ? toScore(finding.max_score)
      : toScore(line.max_score)
    map[code] = Object.assign({}, finding, {
      score: score,
      max_score: maxScore === null ? finding.max_score : maxScore
    })
  })
  return map
}

/**
 * 计算 AI 初批快照与老师终审快照的差异项。
 * 返回的每一项都带 attribution（可能为空字符串，由保存接口校验后拒绝）。
 */
function computeDiff(aiSnapshot, teacherSnapshot) {
  const aiMap = buildRuleMap(aiSnapshot)
  const teacherMap = buildRuleMap(teacherSnapshot)
  const codes = Object.keys(aiMap)
  Object.keys(teacherMap).forEach(function (code) {
    if (codes.indexOf(code) === -1) codes.push(code)
  })

  const diff = []
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i]
    const ai = aiMap[code] || null
    const teacher = teacherMap[code] || null

    const aiStatus = ai ? asString(ai.status || ai.finding_status, '').trim() : ''
    const teacherStatus = teacher ? asString(teacher.status || teacher.finding_status, '').trim() : ''
    const aiScore = ai ? toScore(ai.score) : null
    const teacherScore = teacher ? toScore(teacher.score) : null

    if (aiStatus === teacherStatus && aiScore === teacherScore) continue

    diff.push({
      code: code,
      criterion: asString((teacher && teacher.criterion) || (ai && ai.criterion), ''),
      ai_status: aiStatus,
      teacher_status: teacherStatus,
      ai_score: aiScore,
      teacher_score: teacherScore,
      attribution: asString(
        (teacher && (teacher.attribution || teacher.teacher_attribution)) ||
          (ai && ai.attribution),
        ''
      ).trim(),
      note: asString((teacher && teacher.note) || '', '')
    })
  }
  return diff
}

module.exports = {
  buildRuleMap: buildRuleMap,
  computeDiff: computeDiff
}
