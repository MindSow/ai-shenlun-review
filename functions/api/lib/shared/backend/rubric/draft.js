'use strict'

/**
 * 采分点草稿规则纯内核（不读 DB、不碰网络/密钥）：
 * 规则字段归一、草稿清洗、分组汇总、rubric_id 生成、版本递增推导、题号重复检测。
 * handler 只保留 DB 读取与写回编排。
 */

const DRAFT_RULE_LIMIT = 80

function asString(value, fallback) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback === undefined ? '' : fallback
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function toScore(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function draftRound3(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000
}

function draftRuleFromRaw(raw) {
  const r = isPlainObject(raw) ? raw : {}
  const score = toScore(r.max_score)
  return {
    code: asString(r.code, '').trim(),
    group: asString(r.group, '').trim() || '内容要点',
    point_no: asString(r.point_no, '').trim(),
    max_score: score === null ? null : draftRound3(score),
    criterion: asString(r.criterion, '').trim(),
    negative_example: asString(r.negative_example, '').trim(),
    tags: Array.isArray(r.tags) ? r.tags.map(function (t) { return asString(t, '').trim() }).filter(Boolean).slice(0, 6) : [],
    note: asString(r.note, '').trim(),
    origin: asString(r.origin, '').trim() || 'source_text',
    review_status: asString(r.review_status, '').trim() === 'confirmed' ? 'confirmed' : 'pending'
  }
}

function sanitizeDraftRubric(raw) {
  const r = isPlainObject(raw) ? raw : {}
  const rules = Array.isArray(r.rules) ? r.rules.slice(0, DRAFT_RULE_LIMIT).map(draftRuleFromRaw) : []
  return {
    title: asString(r.title, '').trim(),
    source: asString(r.source, '').trim() || 'source_text',
    notes: (Array.isArray(r.notes) ? r.notes : [])
      .map(function (n) { return asString(n, '').trim() })
      .filter(Boolean)
      .slice(0, 20),
    rules: rules
  }
}

function draftRuleGroups(rules) {
  const map = new Map()
  asArray(rules).forEach(function (rule) {
    const name = asString(rule && rule.group, '').trim() || '未分组'
    const cur = map.get(name) || { name: name, max_score: 0, rule_count: 0 }
    cur.max_score = draftRound3(cur.max_score + (Number(rule && rule.max_score) || 0))
    cur.rule_count += 1
    map.set(name, cur)
  })
  return Array.from(map.values())
}

function draftRubricIdFor(paperId, questionNo) {
  const raw = 'RQ-' + String(paperId || '').slice(0, 8) + '-' + String(questionNo || 'Q').trim()
  const cleaned = raw.replace(/[^\w-]/g, '').replace(/-+$/g, '')
  return cleaned || 'RQ-' + Date.now()
}

function pickNextRubricVersion(rows) {
  let max = 0
  for (let i = 0; i < rows.length; i += 1) {
    const v = Number((rows[i].data || {}).version)
    if (Number.isFinite(v) && v > max) max = v
  }
  return max + 1
}

function hasDuplicateQuestionNo(rows, questionNo, selfId) {
  const key = asString(questionNo, '').trim().toUpperCase()
  if (!key) return false
  return rows.some(function (row) {
    if (selfId && row.id === selfId) return false
    const d = isPlainObject(row.data) ? row.data : {}
    if (d.is_deleted === true) return false
    return asString(d.question_no, '').trim().toUpperCase() === key
  })
}

function draftIsPending(data) {
  return Boolean(data && data.pending_import === true)
}

/**
 * 草稿题的未满足条件清单（纯函数，不读库）。
 * hard=true：连「审核后直接写入」都不能缺的底线（题干、采分点判据、每题分值）；
 * hard=false：可通过正常修改解决，管理员审核后也可放宽（待确认、缺负面示例、分值未闭合、满分缺失等）。
 */
function draftIssueReport(data, extraIssues) {
  const d = isPlainObject(data) ? data : {}
  const qNo = asString(d.question_no, '').trim() || '未编号题'
  const issues = []
  const push = function (code, message, hard) {
    issues.push({ code: code, message: message, hard: Boolean(hard) })
  }

  if (!asString(d.stem, '').trim()) {
    push('QUESTION_STEM_MISSING', qNo + ' 缺少题干（请补填题目正文）', true)
  }
  const total = toScore(d.total_score)
  if (total === null || total <= 0) {
    push('QUESTION_SCORE_MISSING', qNo + ' 缺少明确分值（题目满分）', false)
  }

  const rubric = sanitizeDraftRubric(d.rubric_draft)
  const rules = rubric.rules
  if (!rules.length) {
    push('RUBRIC_MISSING', qNo + ' 还没有采分点，请添加采分点', true)
  } else {
    let sum = 0
    let allScoreValid = true
    let pendingCount = 0
    const seen = {}
    rules.forEach(function (rule, index) {
      const code = rule.code || 'K' + (index + 1)
      if (!rule.code) {
        push('RUBRIC_RULE_CODE_DUPLICATED', qNo + ' 第 ' + (index + 1) + ' 条采分点缺少编号', false)
      } else if (seen[rule.code]) {
        push('RUBRIC_RULE_CODE_DUPLICATED', qNo + ' 采分点编号重复：' + code, false)
      }
      if (rule.code) seen[rule.code] = true
      const score = toScore(rule.max_score)
      if (score === null || score <= 0) {
        allScoreValid = false
        push('RUBRIC_RULE_SCORE_INVALID', qNo + ' ' + code + ' 分值无效（必须大于 0）', true)
      } else {
        sum += score
      }
      if (!rule.criterion) {
        push('RUBRIC_CRITERION_MISSING', qNo + ' ' + code + ' 判据为空（写明出现什么即得分）', true)
      }
      if (!rule.negative_example) {
        push('RUBRIC_NEGATIVE_EXAMPLE_MISSING', qNo + ' ' + code + ' 缺少负面示例（写明什么情况不给分）', false)
      }
      if (rule.review_status !== 'confirmed') pendingCount += 1
    })
    if (pendingCount > 0) {
      push('RUBRIC_PENDING_CONFIRM', qNo + ' 还有 ' + pendingCount + ' 条采分点「待确认」', false)
    }
    if (allScoreValid && total !== null && total > 0 && Math.abs(draftRound3(sum) - draftRound3(total)) > 1e-6) {
      push(
        'RUBRIC_SCORE_NOT_CLOSED',
        qNo + ' 采分点合计 ' + draftRound3(sum) + ' 分，与题目满分 ' + draftRound3(total) + ' 分不一致',
        false
      )
    }
  }

  if (Array.isArray(extraIssues)) {
    extraIssues.forEach(function (item) {
      if (item) issues.push(item)
    })
  }
  const canForce = issues.every(function (item) { return !item.hard })
  return { issues: issues, canForce: canForce }
}

/* ESM-BRIDGE:START */
module.exports = {
  DRAFT_RULE_LIMIT,
  draftRound3,
  draftRuleFromRaw,
  sanitizeDraftRubric,
  draftRuleGroups,
  draftRubricIdFor,
  pickNextRubricVersion,
  hasDuplicateQuestionNo,
  draftIsPending,
  draftIssueReport
}
/* ESM-BRIDGE:END */
