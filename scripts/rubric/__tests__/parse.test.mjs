import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseRubric, RubricParseError, normalizeCode, parseScore, parseTags } from '../parse.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SAMPLES = path.join(HERE, '..', 'samples')

async function loadSample(name) {
  return readFile(path.join(SAMPLES, name), 'utf8')
}

test('解析健康样例：文件头、行数、分值、标签都归一到预期结构', async () => {
  const text = await loadSample('healthy.md')
  const { meta, rows, warnings } = parseRubric({ text, filename: 'healthy.md' })

  assert.equal(meta.rubric_id, 'RQ-SL-GL-2024-001')
  assert.equal(meta.version, 2)
  assert.equal(meta.question_type, 'summary')
  assert.equal(meta.total_score, 20)
  assert.equal(meta.scoring_strategy, 'assign')
  assert.equal(meta.total_score_inferred, false)
  assert.deepEqual(meta.group_scores, { 要点归纳: 12, 结构表述: 8 })

  assert.equal(rows.length, 5)
  assert.equal(rows[0].code, 'K1')
  assert.equal(rows[0].group, '要点归纳')
  assert.equal(rows[0].max_score, 4)
  assert.equal(typeof rows[0].max_score, 'number')
  assert.match(rows[0].criterion, /产业融合/)
  assert.deepEqual(rows[0].tags, ['产业融合', '必答点'])
  assert.equal(rows[0].code_key, 'K1')
  // 没有任何解析提醒，说明脏输入防护没有被误触发
  assert.equal(warnings.length, 0)
})

test('解析制表符文本（Excel 复制粘贴路径）', () => {
  const text = [
    '编号\t分组\t序号\t分值\t判据\t负面示例\t考点标签',
    'K1\t要点归纳\t1\t4\t至少列举两类具体业态\t只写发展产业\t产业融合;必答点',
    'K2\t要点归纳\t2\t4\t必须出现「返乡」字样\t只写人才不足\t人才返乡'
  ].join('\n')

  const { meta, rows, warnings } = parseRubric({ text, filename: 'from-excel.txt' })

  assert.equal(rows.length, 2)
  assert.equal(rows[0].code, 'K1')
  assert.equal(rows[1].max_score, 4)
  // 没写文件头：rubric_id 由文件名推断，总分由分值列推断
  assert.equal(meta.rubric_id, 'from-excel')
  assert.equal(meta.version, 1)
  assert.equal(meta.total_score, 8)
  assert.equal(meta.total_score_inferred, true)
  assert.ok(warnings.some((w) => w.code === 'TOTAL_SCORE_INFERRED'))
})

test('缺必需列时抛 HEADER_INVALID，不静默丢列', () => {
  const text = [
    '| 编号 | 分值 | 负面示例 |',
    '| --- | --- | --- |',
    '| K1 | 4 | 只写发展产业 |'
  ].join('\n')

  assert.throws(
    () => parseRubric({ text, filename: 'x.md' }),
    (error) => {
      assert.ok(error instanceof RubricParseError)
      assert.equal(error.code, 'HEADER_INVALID')
      assert.ok(error.detail.missing.includes('criterion'))
      return true
    }
  )
})

test('分值无法解析时抛 ROW_INVALID，并定位到行', () => {
  const text = [
    '| 编号 | 分组 | 分值 | 判据 | 负面示例 |',
    '| --- | --- | --- | --- | --- |',
    '| K1 | 要点归纳 | 待定 | 必须至少列举两类业态 | 只写发展产业 |'
  ].join('\n')

  assert.throws(
    () => parseRubric({ text, filename: 'x.md' }),
    (error) => {
      assert.equal(error.code, 'ROW_INVALID')
      assert.equal(error.detail.problems[0].reason, 'INVALID_SCORE')
      assert.equal(error.detail.problems[0].code, 'K1')
      return true
    }
  )
})

test('未闭合的 --- 不被当成文件头，正文不丢', () => {
  const text = [
    '---',
    'rubric_id: BROKEN',
    '| 编号 | 分组 | 分值 | 判据 | 负面示例 |',
    '| --- | --- | --- | --- | --- |',
    '| K1 | 要点归纳 | 4 | 必须至少列举两类业态 | 只写发展产业 |'
  ].join('\n')

  const { meta, rows } = parseRubric({ text, filename: 'broken.md' })
  assert.equal(rows.length, 1)
  assert.equal(meta.rubric_id, 'broken')
})

test('归一化工具：全角编号、带单位分值、多种标签分隔', () => {
  assert.equal(normalizeCode(' Ｋ１ '), 'K1')
  assert.equal(normalizeCode('k-1'), 'K1')
  assert.equal(normalizeCode('K 1'), 'K1')
  assert.equal(parseScore('4分'), 4)
  assert.equal(parseScore('２.５ 分'), 2.5)
  assert.ok(Number.isNaN(parseScore('待定')))
  assert.deepEqual(parseTags('产业融合、必答点；结构清晰 产业融合'), ['产业融合', '必答点', '结构清晰'])
})
