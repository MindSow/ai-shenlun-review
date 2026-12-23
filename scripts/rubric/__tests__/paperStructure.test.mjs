import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import {
  PAPER_DOC_CODES,
  validateForImport,
  validateStructuredPaper
} from '../../../src/features/paper/paperDocImport.js'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
const paperLayout = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'paper', 'docStandardize.js'))

/* ------------------------------------------------------------------ */
/* validateStructuredPaper：AI / 结构化结果走同一套底线校验              */
/* ------------------------------------------------------------------ */

function sampleStructured(overrides = {}) {
  return Object.assign(
    {
      paper: {
        title: '2024年山东省考申论A卷',
        year: '2024',
        province: '山东',
        exam_type: '省考',
        source: '',
        material_text: '材料一：非现场执法减少了无效执法和无差别检查……'
      },
      questions: [
        {
          question_no: 'Q1',
          title: '归纳概括',
          question_type: 'summary',
          total_score: 15,
          word_limit: 250,
          stem: '请根据给定资料1，概括F市政务服务改革的主要做法。',
          requirements: ['全面准确', '不超过250字'],
          reference_answer: '',
          intent_note: ''
        },
        {
          question_no: 'Q2',
          title: '综合分析',
          question_type: 'analysis',
          total_score: 20,
          word_limit: 300,
          stem: '谈谈对“先行后列”的理解。',
          requirements: ['理解准确'],
          reference_answer: '参考答案原文',
          intent_note: ''
        }
      ],
      notes: []
    },
    overrides
  )
}

test('validateStructuredPaper：合法结构直接通过并归一字段', () => {
  const result = validateStructuredPaper(sampleStructured())
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.paper.title, '2024年山东省考申论A卷')
  assert.equal(result.questions.length, 2)
  const q1 = result.questions[0]
  assert.equal(q1.question_no, 'Q1')
  assert.equal(q1.question_type, 'summary')
  assert.equal(q1.total_score, 15)
  assert.equal(q1.word_limit, 250)
  assert.deepEqual(q1.requirements, ['全面准确', '不超过250字'])
  assert.equal(result.questions[1].reference_answer, '参考答案原文')
})

test('validateStructuredPaper：缺标题 / 缺题干 / 缺分值 / 无题目不拦整理，只留提醒；确认导入前才校验', () => {
  const noTitle = validateStructuredPaper(
    Object.assign({}, sampleStructured(), {
      paper: Object.assign({}, sampleStructured().paper, { title: '' })
    })
  )
  assert.equal(noTitle.ok, true, JSON.stringify(noTitle.errors))
  assert.equal(noTitle.paper.title, '')
  assert.ok(noTitle.warnings.some((w) => w.code === PAPER_DOC_CODES.PAPER_TITLE_MISSING))
  assert.ok(validateForImport(noTitle).errors.some((e) => e.code === PAPER_DOC_CODES.PAPER_TITLE_MISSING))

  const noStem = sampleStructured()
  noStem.questions[0].stem = ''
  const noStemResult = validateStructuredPaper(noStem)
  assert.equal(noStemResult.ok, true, JSON.stringify(noStemResult.errors))
  assert.equal(noStemResult.questions[0].stem, '')
  assert.ok(noStemResult.warnings.some((w) => w.code === PAPER_DOC_CODES.QUESTION_STEM_MISSING))
  assert.ok(validateForImport(noStemResult).errors.some((e) => e.code === PAPER_DOC_CODES.QUESTION_STEM_MISSING))

  // 缺分值不再拦下解析/整理：照常返回结构（分值保持 null）并留下 QUESTION_SCORE_MISSING 提醒
  const noScore = sampleStructured()
  noScore.questions[0].total_score = null
  noScore.questions[0].stem = '请根据给定资料1，概括主要做法。'
  noScore.questions[0].requirements = ['全面准确']
  const noScoreResult = validateStructuredPaper(noScore)
  assert.equal(noScoreResult.ok, true, JSON.stringify(noScoreResult.errors))
  assert.equal(noScoreResult.questions[0].total_score, null, '不得猜测分值')
  assert.ok(noScoreResult.warnings.some((w) => w.code === PAPER_DOC_CODES.QUESTION_SCORE_MISSING))
  assert.ok(validateForImport(noScoreResult).errors.some((e) => e.code === PAPER_DOC_CODES.QUESTION_SCORE_MISSING))

  const noQuestion = validateStructuredPaper(
    Object.assign({}, sampleStructured(), { questions: [] })
  )
  assert.equal(noQuestion.ok, true, JSON.stringify(noQuestion.errors))
  assert.ok(noQuestion.warnings.some((w) => w.code === PAPER_DOC_CODES.NO_QUESTIONS))
  assert.ok(validateForImport(noQuestion).errors.some((e) => e.code === PAPER_DOC_CODES.NO_QUESTIONS))
})

test('validateStructuredPaper：缺失字段的补齐只来自原文分值/字数要求，并留痕提醒', () => {
  const data = sampleStructured()
  data.questions[0].total_score = null
  data.questions[0].word_limit = null
  data.questions[0].stem = '请根据给定资料1，概括主要做法。（15分）'
  data.questions[0].requirements = ['不超过250字']
  data.questions[0].question_type = null
  const result = validateStructuredPaper(data)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  const q = result.questions[0]
  assert.equal(q.total_score, 15)
  assert.equal(q.word_limit, 250)
  assert.equal(q.question_type, 'summary')
  assert.ok(result.warnings.some((w) => /补齐/.test(w.message)))
  assert.ok(result.warnings.some((w) => /题型/.test(w.message)))
})

test('validateStructuredPaper：题号重复仍提醒；解析阶段不再对题干/资料/标题长度设限', () => {
  const dup = sampleStructured()
  dup.questions[1].question_no = 'Q1'
  const dupResult = validateStructuredPaper(dup)
  assert.ok(dupResult.warnings.some((w) => /题号与前面的题目重复/.test(w.message)))

  const longStem = sampleStructured()
  longStem.questions[0].stem = '请根据材料'.repeat(500)
  const longResult = validateStructuredPaper(longStem)
  assert.equal(longResult.ok, true, '解析阶段不限制题干长度')

  const longMaterial = sampleStructured()
  longMaterial.paper.material_text = '材'.repeat(100001)
  const longMaterialResult = validateStructuredPaper(longMaterial)
  assert.equal(longMaterialResult.ok, true, '解析阶段不限制给定资料长度')

  const longTitle = sampleStructured()
  longTitle.paper.title = '标'.repeat(500)
  assert.equal(validateStructuredPaper(longTitle).ok, true, '解析阶段不限制标题长度')
})

/* ------------------------------------------------------------------ */
/* 后端：prompt 与 sanitize（只抄录、不猜分值）                           */
/* ------------------------------------------------------------------ */

test('paperLayout.sanitizeStructuredPaper：只做收敛，不补分值、过滤多余题目、notes 变字符串数组', () => {
  const sanitized = paperLayout.sanitizeStructuredPaper({
    paper: { title: 123, material_text: '材料' },
    questions: Array.from({ length: paperLayout.MAX_QUESTIONS + 5 }, (_, i) => ({
      question_no: i === 0 ? '' : 'Q' + (i + 1),
      total_score: i === 0 ? null : 10 + i,
      word_limit: '250',
      requirements: ['a', '', null, 'b'],
      stem: ' 题干 '
    })),
    notes: [' 只整理第一套 ', '', null, '截断']
  })
  assert.equal(sanitized.questions.length, paperLayout.MAX_QUESTIONS)
  assert.equal(sanitized.questions[0].question_no, 'Q1')
  assert.equal(sanitized.questions[0].total_score, null, 'null 分值不得被猜测填充')
  assert.equal(sanitized.questions[0].word_limit, 250)
  assert.equal(sanitized.questions[0].stem, '题干')
  assert.deepEqual(sanitized.questions[0].requirements, ['a', 'b'])
  assert.deepEqual(sanitized.notes, ['只整理第一套', '截断'])
  assert.equal(sanitized.paper.title, '123')
})

test('cloudbaserc：api 云函数超时放宽以容纳清洗/整理（最长约 55 秒模型调用）', () => {
  const rc = JSON.parse(readFileSync(path.join(ROOT, 'cloudbaserc.json'), 'utf8'))
  const api = rc.functions.find((f) => f.name === 'api')
  assert.ok(api && Number(api.timeout) >= 60, 'api 云函数 timeout 应不小于 60 秒')
  assert.equal(api.runtime, 'Nodejs20.19')
})
