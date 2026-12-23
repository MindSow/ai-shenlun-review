import test from 'node:test'
import assert from 'node:assert/strict'
import {
  editableToValidated,
  emptyEditableQuestion,
  parsedResultToEditable
} from '../../../src/features/paper/paperDocEdit.js'
import { parsePaperDocument, validateForImport } from '../../../src/features/paper/paperDocImport.js'

test('解析未通过（缺分值）→ 转可编辑 → 补填分值 → 校验通过', () => {
  const parsed = parsePaperDocument(
    ['# 2024 山东省考 A 卷', '### Q1 归纳概括', '题干: 请根据给定资料 1，概括主要做法。', '字句：不超过 250 字。', ''].join('\n')
  )
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors))
  assert.equal(parsed.questions.length, 1)
  assert.equal(parsed.questions[0].total_score, null)
  assert.ok(parsed.warnings.some((w) => w.code === 'QUESTION_SCORE_MISSING'))

  const editable = parsedResultToEditable(parsed)
  assert.equal(editable.paper.title, '2024 山东省考 A 卷')
  assert.equal(editable.questions.length, 1)
  assert.equal(editable.questions[0].total_score, '', '缺失分值保持空，不猜')
  assert.equal(editable.questions[0].question_no, 'Q1')
  assert.match(editable.questions[0].stem, /请根据给定资料 1/)

  // 未补填前可先应用回预览（不猜分值），并带着缺分值提醒；确认导入时会被拦下要求补填
  const stillMissing = editableToValidated(editable)
  assert.equal(stillMissing.ok, true, JSON.stringify(stillMissing.errors))
  assert.equal(stillMissing.questions[0].total_score, null)
  assert.ok(stillMissing.warnings.some((w) => w.code === 'QUESTION_SCORE_MISSING'))

  editable.questions[0].total_score = '15'
  const fixed = editableToValidated(editable)
  assert.equal(fixed.ok, true, JSON.stringify(fixed.errors))
  assert.equal(fixed.questions[0].total_score, 15)
  assert.equal(fixed.questions[0].question_no, 'Q1')
})

test('缺标题/缺题干时解析不拦、编辑器可补上；未补齐前确认导入校验不通过', () => {
  const noTitle = parsePaperDocument('### Q1 归纳概括（15 分）\n题干: 请概括做法。\n')
  assert.equal(noTitle.ok, true, JSON.stringify(noTitle.errors))
  const editable = parsedResultToEditable(noTitle)
  assert.equal(editable.paper.title, '')
  const stillNoTitle = editableToValidated(editable)
  assert.equal(stillNoTitle.ok, true, JSON.stringify(stillNoTitle.errors))
  assert.ok(validateForImport(stillNoTitle).errors.some((e) => e.code === 'PAPER_TITLE_MISSING'))
  editable.paper.title = '补上的试卷标题'
  const fixed = editableToValidated(editable)
  assert.equal(fixed.ok, true, JSON.stringify(fixed.errors))
  assert.equal(fixed.paper.title, '补上的试卷标题')
  assert.equal(validateForImport(fixed).ok, true)

  const noStem = parsePaperDocument('# 卷\n### Q1 归纳概括（15 分）\n要求: 全面\n')
  assert.equal(noStem.ok, true, JSON.stringify(noStem.errors))
  const ed = parsedResultToEditable(noStem)
  const stillNoStem = editableToValidated(ed)
  assert.equal(stillNoStem.ok, true, JSON.stringify(stillNoStem.errors))
  assert.ok(validateForImport(stillNoStem).errors.some((e) => e.code === 'QUESTION_STEM_MISSING'))
  ed.questions[0].stem = '补上的题干内容'
  const withStem = editableToValidated(ed)
  assert.equal(withStem.ok, true)
  assert.equal(validateForImport(withStem).ok, true)
})

test('要求按行拆分；字数上限可留空；非正数分值/字数被拦下', () => {
  const editable = {
    paper: { title: '卷', year: '', province: '', exam_type: '', source: '', material_text: '' },
    questions: [
      Object.assign(emptyEditableQuestion(0), {
        title: '归纳概括',
        total_score: '15',
        word_limit: '',
        stem: '请概括做法。',
        requirements_text: '全面、准确\n不超过 250 字\n',
        reference_answer: '略',
        intent_note: ''
      })
    ]
  }
  const ok = editableToValidated(editable)
  assert.equal(ok.ok, true, JSON.stringify(ok.errors))
  assert.deepEqual(ok.questions[0].requirements, ['全面、准确', '不超过 250 字'])
  // 字数上限留空时，若题干/要求里明确写了「不超过 250 字」会据此补齐并留痕提醒
  assert.equal(ok.questions[0].word_limit, 250)
  assert.ok(ok.warnings.some((w) => /字数上限/.test(w.message)))

  const badScore = editableToValidated(
    Object.assign({}, editable, {
      questions: [Object.assign({}, editable.questions[0], { total_score: '-5' })]
    })
  )
  assert.equal(badScore.ok, false)
  assert.ok(badScore.errors.some((e) => e.code === 'QUESTION_SCORE_INVALID'))

  const badLimit = editableToValidated(
    Object.assign({}, editable, {
      questions: [Object.assign({}, editable.questions[0], { word_limit: 'abc' })]
    })
  )
  assert.equal(badLimit.ok, false)
})

test('没有解析出题目时不拦解析，编辑器可新增空白题并补全后通过', () => {
  const parsed = parsePaperDocument('# 只有标题和材料\n## 给定资料\n材料正文')
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors))
  assert.equal(parsed.questions.length, 0)
  assert.ok(validateForImport(parsed).errors.some((e) => e.code === 'NO_QUESTIONS'))
  const editable = parsedResultToEditable(parsed)
  assert.equal(editable.questions.length, 0)

  editable.questions.push(
    Object.assign(emptyEditableQuestion(0), {
      title: '归纳概括',
      total_score: '20',
      stem: '请根据给定资料概括主要做法。',
      requirements_text: '全面准确'
    })
  )
  const fixed = editableToValidated(editable)
  assert.equal(fixed.ok, true, JSON.stringify(fixed.errors))
  assert.equal(fixed.questions.length, 1)
  assert.equal(fixed.questions[0].question_no, 'Q1')
  assert.equal(fixed.questions[0].total_score, 20)
  assert.equal(validateForImport(fixed).ok, true)
})
