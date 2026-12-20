import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseRubric } from '../parse.mjs'
import { buildRubric } from '../import.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')

async function healthy() {
  const text = await readFile(path.join(ROOT, 'samples', 'healthy.md'), 'utf8')
  return parseRubric({ text, filename: 'healthy.md' })
}

test('冻结版本对象结构完整：策略固定 assign，版本策略 append_only', async () => {
  const { meta, rows } = await healthy()
  const rubric = buildRubric({ meta, rows, sourceFile: 'healthy.md' })

  assert.equal(rubric.schema_version, 1)
  assert.equal(rubric.rubric_id, 'RQ-SL-GL-2024-001')
  assert.equal(rubric.version, 2)
  assert.equal(rubric.total_score, 20)
  assert.equal(rubric.scoring_strategy, 'assign')
  assert.equal(rubric.version_policy, 'append_only')
  assert.equal(rubric.rule_count, 5)
  assert.equal(rubric.rules.length, 5)
  assert.equal(rubric.rules[0].code, 'K1')
  assert.ok(rubric.rules[0].source_line > 0)

  // 分组小分与条数由规则机械汇总，不手填
  assert.deepEqual(
    rubric.groups.map((g) => [g.name, g.max_score, g.rule_count]),
    [
      ['要点归纳', 12, 3],
      ['结构表述', 8, 2]
    ]
  )
})

test('checksum 只依赖计分内容：换文件路径不变，改分值必变', async () => {
  const { meta, rows } = await healthy()

  const a = buildRubric({ meta, rows, sourceFile: 'a/healthy.md' })
  const b = buildRubric({ meta, rows, sourceFile: 'b/copy.md' })
  assert.equal(a.checksum, b.checksum, '同一份清单换个文件名，checksum 必须一致')

  const mutatedRows = rows.map((row, index) => (index === 0 ? { ...row, max_score: row.max_score + 1 } : row))
  const c = buildRubric({ meta, rows: mutatedRows, sourceFile: 'a/healthy.md' })
  assert.notEqual(a.checksum, c.checksum, '分值变了，checksum 必须变，否则无法作为冻结版本指纹')

  const mutatedCriterion = rows.map((row, index) =>
    index === 0 ? { ...row, criterion: `${row.criterion}（补充条件）` } : row
  )
  const d = buildRubric({ meta, rows: mutatedCriterion, sourceFile: 'a/healthy.md' })
  assert.notEqual(a.checksum, d.checksum, '判据变了，checksum 必须变')
})

test('checksum 与规则顺序无关的字段不参与：只取影响计分的字段', async () => {
  const { meta, rows } = await healthy()
  const a = buildRubric({ meta, rows, sourceFile: 'healthy.md' })
  const rowsWithNoise = rows.map((row) => ({ ...row, note: '这条备注不该影响指纹', row_no: 999 }))
  const b = buildRubric({ meta, rows: rowsWithNoise, sourceFile: 'healthy.md' })
  assert.equal(a.checksum, b.checksum)
})
