/**
 * 采分点四项校验（纯函数，可用 node:test 直接断言）
 *
 * 1. SCORE_NOT_CLOSED  分值闭合（总体 + 分组）
 * 2. CODE_DUPLICATED    编号唯一（归一化后比较）
 * 3. CRITERION_EMPTY    判据非空且可检验 + 负面示例必填
 * 4. TAG_CONFLICT       考点标签冲突（互斥对）
 *
 * 任一 error 级问题都阻止 rubric.json 产出——宁可导入失败，也不让不可检验的
 * 判据进库，否则模型会被迫"自由发挥"，违背「模型只取证、不算分」的前提。
 */

import { normalizeCode } from './parse.mjs'

export const CHECK_CODES = Object.freeze({
  SCORE_NOT_CLOSED: 'SCORE_NOT_CLOSED',
  CODE_DUPLICATED: 'CODE_DUPLICATED',
  CRITERION_EMPTY: 'CRITERION_EMPTY',
  TAG_CONFLICT: 'TAG_CONFLICT'
})

export const CHECK_LABEL = Object.freeze({
  [CHECK_CODES.SCORE_NOT_CLOSED]: '分值闭合',
  [CHECK_CODES.CODE_DUPLICATED]: '编号唯一',
  [CHECK_CODES.CRITERION_EMPTY]: '判据非空且可检验',
  [CHECK_CODES.TAG_CONFLICT]: '考点标签无冲突'
})

const EPS = 1e-6

function round3(value) {
  return Math.round(value * 1000) / 1000
}

function violation(code, message, rowNos, detail = {}) {
  return {
    code,
    severity: 'error',
    message,
    rows: Array.isArray(rowNos) ? rowNos : [],
    detail
  }
}

/* ------------------------------------------------------------------ */
/* 1. 分值闭合                                                         */
/* ------------------------------------------------------------------ */

export function checkScoreClosure({ meta, rows }) {
  const out = []

  if (!Number.isFinite(meta.total_score)) {
    out.push(
      violation(CHECK_CODES.SCORE_NOT_CLOSED, '未声明 total_score，无法校验分值闭合', [], {
        reason: 'total_score_missing'
      })
    )
    return out
  }

  const sum = round3(rows.reduce((acc, row) => acc + (Number.isFinite(row.max_score) ? row.max_score : 0), 0))
  if (Math.abs(sum - meta.total_score) > EPS) {
    out.push(
      violation(
        CHECK_CODES.SCORE_NOT_CLOSED,
        `分值不闭合：各采分点合计 ${sum}，声明满分 ${meta.total_score}，相差 ${round3(sum - meta.total_score)}`,
        rows.map((row) => row.row_no),
        { reason: 'total_mismatch', expected: meta.total_score, actual: sum, diff: round3(sum - meta.total_score) }
      )
    )
  }

  if (meta.group_scores && typeof meta.group_scores === 'object') {
    const totals = {}
    for (const row of rows) {
      const name = row.group || '未分组'
      totals[name] = round3((totals[name] || 0) + (Number.isFinite(row.max_score) ? row.max_score : 0))
    }

    for (const [name, expected] of Object.entries(meta.group_scores)) {
      const actual = totals[name] || 0
      if (Math.abs(actual - expected) > EPS) {
        out.push(
          violation(
            CHECK_CODES.SCORE_NOT_CLOSED,
            `分组「${name}」不闭合：合计 ${actual}，声明 ${expected}`,
            rows.filter((row) => (row.group || '未分组') === name).map((row) => row.row_no),
            { reason: 'group_mismatch', group: name, expected, actual }
          )
        )
      }
    }

    for (const name of Object.keys(totals)) {
      if (!(name in meta.group_scores)) {
        out.push(
          violation(
            CHECK_CODES.SCORE_NOT_CLOSED,
            `分组「${name}」在表格中出现但未在 group_scores 声明分值`,
            rows.filter((row) => (row.group || '未分组') === name).map((row) => row.row_no),
            { reason: 'group_undeclared', group: name, actual: totals[name] }
          )
        )
      }
    }
  }

  return out
}

/* ------------------------------------------------------------------ */
/* 2. 编号唯一                                                         */
/* ------------------------------------------------------------------ */

export function checkCodeUnique({ rows }) {
  const buckets = new Map()
  for (const row of rows) {
    const key = row.code_key || normalizeCode(row.code)
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(row)
  }

  const out = []
  for (const [key, group] of buckets.entries()) {
    if (group.length < 2) continue
    out.push(
      violation(
        CHECK_CODES.CODE_DUPLICATED,
        `编号 ${key} 重复 ${group.length} 次（第 ${group.map((r) => r.line_no).join('、')} 行）`,
        group.map((row) => row.row_no),
        { reason: 'duplicate_code', code_key: key, codes: group.map((row) => row.code), line_nos: group.map((row) => row.line_no) }
      )
    )
  }
  return out
}

/* ------------------------------------------------------------------ */
/* 3. 判据非空且可检验 + 负面示例必填                                   */
/* ------------------------------------------------------------------ */

export function checkCriterion({ rows }, rules = {}) {
  const blacklist = Array.isArray(rules.adjective_blacklist) ? rules.adjective_blacklist : []
  const markers = Array.isArray(rules.testable_markers) ? rules.testable_markers : []
  const out = []

  for (const row of rows) {
    const criterion = String(row.criterion || '').trim()
    const negative = String(row.negative_example || '').trim()

    if (!criterion) {
      out.push(
        violation(CHECK_CODES.CRITERION_EMPTY, `采分点 ${row.code || row.row_no} 判据为空`, [row.row_no], {
          reason: 'missing_criterion',
          code: row.code
        })
      )
    } else {
      const hits = blacklist.filter((word) => criterion.includes(word))
      const hasMarker = markers.some((marker) => criterion.includes(marker))
      const hasDigit = /\d/.test(criterion)
      if (hits.length && !hasMarker && !hasDigit) {
        out.push(
          violation(
            CHECK_CODES.CRITERION_EMPTY,
            `采分点 ${row.code} 判据只有形容词（${hits.join('、')}），没有可检验条件`,
            [row.row_no],
            { reason: 'adjective_only', code: row.code, adjectives: hits, criterion }
          )
        )
      }
    }

    if (!negative) {
      out.push(
        violation(
          CHECK_CODES.CRITERION_EMPTY,
          `采分点 ${row.code || row.row_no} 缺少负面示例（负面示例必填）`,
          [row.row_no],
          { reason: 'missing_negative_example', code: row.code }
        )
      )
    } else if (criterion && negative === criterion) {
      out.push(
        violation(
          CHECK_CODES.CRITERION_EMPTY,
          `采分点 ${row.code} 的负面示例与判据同文，等于没写`,
          [row.row_no],
          { reason: 'negative_equals_criterion', code: row.code }
        )
      )
    }
  }

  return out
}

/* ------------------------------------------------------------------ */
/* 4. 考点标签冲突                                                     */
/* ------------------------------------------------------------------ */

export function checkTagConflict({ rows }, rules = {}) {
  const pairs = Array.isArray(rules.mutually_exclusive_pairs) ? rules.mutually_exclusive_pairs : []
  const out = []

  for (const row of rows) {
    const tags = Array.isArray(row.tags) ? row.tags : []
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length < 2) continue
      const [a, b] = pair
      if (tags.includes(a) && tags.includes(b)) {
        out.push(
          violation(
            CHECK_CODES.TAG_CONFLICT,
            `采分点 ${row.code} 同时带互斥标签「${a}」与「${b}」`,
            [row.row_no],
            { reason: 'mutually_exclusive', code: row.code, pair: [a, b], tags }
          )
        )
      }
    }
  }

  return out
}

/* ------------------------------------------------------------------ */
/* 汇总                                                                */
/* ------------------------------------------------------------------ */

/**
 * 跑完四项校验。
 * @param {{meta:object, rows:object[], rules?:object}} input
 * @returns {{passed:boolean, violations:object[], checks:object[], error_count:number, warn_count:number}}
 */
export function validateRubric({ meta, rows, rules = {} }) {
  const groups = [
    [CHECK_CODES.SCORE_NOT_CLOSED, checkScoreClosure({ meta, rows })],
    [CHECK_CODES.CODE_DUPLICATED, checkCodeUnique({ rows })],
    [CHECK_CODES.CRITERION_EMPTY, checkCriterion({ rows }, rules)],
    [CHECK_CODES.TAG_CONFLICT, checkTagConflict({ rows }, rules)]
  ]

  const violations = []
  const checks = []
  for (const [code, found] of groups) {
    violations.push(...found)
    const errorCount = found.filter((v) => v.severity === 'error').length
    checks.push({
      code,
      label: CHECK_LABEL[code],
      status: errorCount === 0 ? 'PASS' : 'FAIL',
      count: found.length,
      error_count: errorCount
    })
  }

  const errorCount = violations.filter((v) => v.severity === 'error').length
  const warnCount = violations.filter((v) => v.severity === 'warn').length

  return {
    passed: errorCount === 0,
    violations,
    checks,
    error_count: errorCount,
    warn_count: warnCount
  }
}
