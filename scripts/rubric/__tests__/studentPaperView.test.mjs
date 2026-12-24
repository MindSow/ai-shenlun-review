import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  UNFILED_KEY,
  compareStudentQuestions,
  findStudentPaperGroup,
  groupStudentAssignments,
  questionNoNumber,
  submissionStateOf
} from '../../../src/lib/studentPaperView.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const APP = read('src/App.jsx')
const ASSIGNMENTS = read('src/pages/student/StudentAssignments.jsx')
const DETAIL = read('src/pages/student/StudentPaperDetail.jsx')

function item(overrides) {
  return Object.assign(
    {
      _id: 'asg-1',
      assignment_id: 'asg-1',
      paper_id: 'paper-1',
      paper_title: '公考摸底卷（五）',
      question_id: 'q1',
      question_no: '题目一',
      title: '归纳概括',
      stem: '请概括材料。',
      total_score: 10,
      question_type: 'summary',
      material_text: '给定资料一：……'
    },
    overrides
  )
}

test('组卷纯逻辑：按 paper_id 分组、题号排序、统计进度', () => {
  assert.equal(questionNoNumber('题目三'), 3)
  assert.equal(questionNoNumber('Q2'), 2)
  assert.equal(questionNoNumber(''), Number.MAX_SAFE_INTEGER)
  assert.ok(compareStudentQuestions({ question_no: '题目二' }, { question_no: '题目十' }) < 0)

  const groups = groupStudentAssignments([
    item({ question_no: '题目三', question_id: 'q3', assignment_id: 'a3', my_submission: { state: 'initial_done' } }),
    item({ question_no: '题目一', question_id: 'q1', assignment_id: 'a1', my_submission: { state: 'draft' } }),
    item({ question_no: '题目二', question_id: 'q2', assignment_id: 'a2' }),
    item({
      paper_id: 'paper-2',
      paper_title: '冲刺卷',
      question_no: '题目一',
      assignment_id: 'b1',
      material_text: '另一份资料'
    })
  ])

  assert.equal(groups.length, 2, '两套试卷分成两组')
  assert.equal(groups[0].key, 'paper-1')
  assert.equal(groups[0].paperTitle, '公考摸底卷（五）')
  assert.deepEqual(groups[0].items.map((x) => x.question_no), ['题目一', '题目二', '题目三'], '组内按题号排序')
  assert.equal(groups[0].materialText, '给定资料一：……', '材料来自作业补全的试卷给定资料')
  assert.equal(groups[0].submitted, 1, '已提交数')
  assert.equal(groups[0].draft, 1, '草稿数')
  assert.equal(groups[0].notStarted, 1, '未开始数')
  assert.deepEqual(groups[0].questionLabels, ['题目一', '题目二', '题目三'])

  assert.equal(groups[1].key, 'paper-2')
  assert.equal(groups[1].paperTitle, '冲刺卷')
  assert.equal(groups[1].materialText, '另一份资料')
})

test('无 paper_id 的历史作业归入「未归入试卷」，且可按地址键找回分组', () => {
  const items = [
    item({ paper_id: '', paper_title: '', assignment_id: 'u1', question_no: '题目一' }),
    item({ assignment_id: 'p1', question_no: '题目二' })
  ]
  const groups = groupStudentAssignments(items)
  const unfiled = groups.find((g) => g.key === UNFILED_KEY)
  assert.ok(unfiled, '无 paper_id 归入 unfiled')
  assert.equal(unfiled.paperTitle, '未归入试卷')
  assert.equal(findStudentPaperGroup(items, 'paper-1').items.length, 1)
  assert.equal(findStudentPaperGroup(items, UNFILED_KEY).items.length, 1)
  assert.equal(findStudentPaperGroup(items, 'not-exist'), null)

  assert.equal(submissionStateOf({ my_submission: { state: 'final_reviewed' } }), 'final_reviewed')
  assert.equal(submissionStateOf({}), '')
})

test('学员「我的作业」按试卷维度列表，点击进入试卷详情路由', () => {
  assert.match(APP, /const StudentPaperDetail = lazyPage\(\(\) => import\('\.\/pages\/student\/StudentPaperDetail\.jsx'\)\)/, '注册学员试卷详情页面（按路由懒加载）')
  assert.match(
    APP,
    /pattern:\s*'#\/student\/paper\/:id'[\s\S]{0,160}studentArea:\s*true/,
    '试卷详情路由标记 studentArea: true（学员持 token 可进入）'
  )
  assert.match(APP, /title:\s*'试卷详情'/, '路由标题为试卷详情')

  assert.match(ASSIGNMENTS, /import \{ groupStudentAssignments \} from '\.\.\/\.\.\/lib\/studentPaperView\.js'/, '作业页使用组卷纯逻辑')
  assert.match(ASSIGNMENTS, /const papers = groupStudentAssignments\(state\.items\)/, '作业页按试卷分组渲染')
  assert.match(ASSIGNMENTS, /#\/student\/paper\/' \+ encodeURIComponent\(paper\.key\)/, '点击进入对应试卷详情')
  assert.match(ASSIGNMENTS, /进入试卷/, '卡片提供进入试卷按钮')
  assert.match(ASSIGNMENTS, /paper\.paperTitle/, '卡片展示试卷标题')
  assert.match(ASSIGNMENTS, /paper\.total/, '卡片展示题目数量')
  assert.match(ASSIGNMENTS, /含给定资料/, '卡片标明是否含给定资料')
  assert.ok(!/<(input|button|select|textarea|table)\b/.test(ASSIGNMENTS), '只用 antd 组件')
})

test('学员试卷详情：先展示给定资料与题目，仅查看题目和提交记录（不显示逐题作答）', () => {
  assert.match(DETAIL, /import MaterialTabs from '\.\.\/\.\.\/components\/MaterialTabs\.jsx'/, '试卷详情引入材料标签组件')
  assert.match(DETAIL, /import StudentPaperSubmit from '\.\/StudentPaperSubmit\.jsx'/, '试卷详情引入整份提交面板')
  assert.ok(!/StudentAnswerBox|StudentPaperSlice/.test(DETAIL), '不再引入/渲染逐题作答与切片组件')
  assert.match(DETAIL, /findStudentPaperGroup\(state\.items, paperKey\)/, '按地址键取本卷作业')
  const materialIdx = DETAIL.indexOf('className="student-paper__material"')
  const submitIdx = DETAIL.indexOf('<StudentPaperSubmit')
  const recordsIdx = DETAIL.indexOf('className="student-paper__records"')
  const questionIdx = DETAIL.indexOf('className="student-paper__question"')
  assert.ok(materialIdx > 0, '包含给定资料区块')
  assert.ok(questionIdx > materialIdx, '给定资料区块在各题之前（先材料后题目）')
  assert.ok(submitIdx > questionIdx, '题目在各题之后是提交面板（先材料后题目再提交）')
  assert.ok(recordsIdx > submitIdx, '提交记录在提交面板之后')
  assert.ok(questionIdx < submitIdx && submitIdx < recordsIdx, '页面顺序：材料 → 题目 → 提交 → 提交记录')
  assert.match(DETAIL, /<MaterialTabs text=\{materialText\} \/>/, '给定资料用 MaterialTabs 展示')
  assert.match(DETAIL, /questions\.map\(\(item, index\) =>/, '按排序后的题序渲染各题')
  assert.match(DETAIL, /questionNo \|\| `第 \$\{index \+ 1\} 题`/, '每题展示题号')
  assert.match(DETAIL, /提交记录/, '展示提交记录区块')
  assert.match(DETAIL, /removePaperSubmission\(submissionId\)/, '提交记录支持删除')
  assert.match(DETAIL, /返回我的作业/, '提供返回作业列表入口')
  assert.ok(!/<(input|button|select|textarea|table)\b/.test(DETAIL), '只用 antd 组件')
  assert.ok(!/reference_answer/.test(DETAIL), '学员端不得引用参考答案字段')
  assert.ok(!/reference_answer/.test(ASSIGNMENTS), '学员端不得引用参考答案字段')
})
