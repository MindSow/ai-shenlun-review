import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseRubric } from '../parse.mjs'
import { validateRubric, checkScoreClosure, checkCriterion, CHECK_CODES } from '../validate.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')

async function loadRules() {
  return JSON.parse(await readFile(path.join(ROOT, 'tag-rules.json'), 'utf8'))
}

async function runSample(name) {
  const text = await readFile(path.join(ROOT, 'samples', name), 'utf8')
  const parsed = parseRubric({ text, filename: name })
  const rules = await loadRules()
  return { parsed, rules, result: validateRubric({ ...parsed, rules }) }
}

function codesOf(result) {
  return [...new Set(result.violations.map((v) => v.code))].sort()
}

test('健康样例四项全过', async () => {
  const { result } = await runSample('healthy.md')

  assert.equal(result.passed, true)
  assert.equal(result.error_count, 0)
  assert.deepEqual(codesOf(result), [])
  assert.equal(result.checks.length, 4)
  assert.deepEqual(
    result.checks.map((c) => c.status),
    ['PASS', 'PASS', 'PASS', 'PASS']
  )
})

test('校验项顺序固定，便于报告与前端对齐', async () => {
  const { result } = await runSample('healthy.md')
  assert.deepEqual(
    result.checks.map((c) => c.code),
    ['SCORE_NOT_CLOSED', 'CODE_DUPLICATED', 'CRITERION_EMPTY', 'TAG_CONFLICT']
  )
})

test('分值不闭合：只命中 SCORE_NOT_CLOSED', async () => {
  const { result } = await runSample('bad-score.md')

  assert.equal(result.passed, false)
  assert.deepEqual(codesOf(result), [CHECK_CODES.SCORE_NOT_CLOSED])
  const item = result.violations[0]
  assert.equal(item.detail.reason, 'total_mismatch')
  assert.equal(item.detail.expected, 22)
  assert.equal(item.detail.actual, 20)
  assert.equal(item.detail.diff, -2)
})

test('编号重复：全角与半角视为同一编号，只命中 CODE_DUPLICATED', async () => {
  const { result } = await runSample('bad-dup-code.md')

  assert.equal(result.passed, false)
  assert.deepEqual(codesOf(result), [CHECK_CODES.CODE_DUPLICATED])
  const item = result.violations[0]
  assert.equal(item.detail.code_key, 'K1')
  assert.deepEqual(item.detail.codes, ['K1', 'Ｋ１'])
  assert.equal(item.rows.length, 2)
})

test('判据不可检验且缺负面示例：同一校验码下出现两条不同原因', async () => {
  const { result } = await runSample('bad-criterion.md')

  assert.equal(result.passed, false)
  assert.deepEqual(codesOf(result), [CHECK_CODES.CRITERION_EMPTY])
  const reasons = result.violations.map((v) => v.detail.reason).sort()
  assert.deepEqual(reasons, ['adjective_only', 'missing_negative_example'])

  const adjective = result.violations.find((v) => v.detail.reason === 'adjective_only')
  assert.deepEqual(adjective.detail.adjectives.sort(), ['准确', '清楚'].sort())
})

test('标签互斥：只命中 TAG_CONFLICT', async () => {
  const { result } = await runSample('bad-tag.md')

  assert.equal(result.passed, false)
  assert.deepEqual(codesOf(result), [CHECK_CODES.TAG_CONFLICT])
  const item = result.violations[0]
  assert.deepEqual(item.detail.pair, ['必答点', '可选加分点'])
  assert.equal(item.detail.code, 'K1')
})

test('分组小分不闭合会被单独报出', () => {
  const meta = { rubric_id: 'T', version: 1, total_score: 20, group_scores: { 要点归纳: 10, 结构表述: 8 } }
  const rows = [
    { row_no: 1, line_no: 4, code: 'K1', group: '要点归纳', max_score: 6, criterion: '', negative_example: '', tags: [] },
    { row_no: 2, line_no: 5, code: 'K2', group: '要点归纳', max_score: 6, criterion: '', negative_example: '', tags: [] },
    { row_no: 3, line_no: 6, code: 'S1', group: '结构表述', max_score: 8, criterion: '', negative_example: '', tags: [] }
  ]
  const found = checkScoreClosure({ meta, rows })
  assert.equal(found.length, 1)
  assert.equal(found[0].detail.reason, 'group_mismatch')
  assert.equal(found[0].detail.group, '要点归纳')
  assert.equal(found[0].detail.actual, 12)

  // 总分 20 = 6+6+8，所以不应报 total_mismatch
  assert.ok(!found.some((v) => v.detail.reason === 'total_mismatch'))
})

test('负面示例与判据同文视为没写', () => {
  const rows = [
    {
      row_no: 1,
      line_no: 4,
      code: 'K1',
      group: 'G',
      max_score: 4,
      criterion: '必须点出产业融合',
      negative_example: '必须点出产业融合',
      tags: []
    }
  ]
  const found = checkCriterion({ rows }, { adjective_blacklist: ['准确'], testable_markers: ['必须'] })
  assert.equal(found.length, 1)
  assert.equal(found[0].detail.reason, 'negative_equals_criterion')
})

test('含数字的判据即使带形容词也放行（避免误伤合法判据）', () => {
  const rows = [
    {
      row_no: 1,
      line_no: 4,
      code: 'K1',
      group: 'G',
      max_score: 4,
      criterion: '表达清楚，分点不少于 3 条',
      negative_example: '只写一段',
      tags: []
    }
  ]
  const found = checkCriterion({ rows }, { adjective_blacklist: ['清楚'], testable_markers: ['不少于'] })
  assert.equal(found.length, 0)
})
