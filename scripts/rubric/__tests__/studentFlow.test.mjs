import test from 'node:test'
import assert from 'node:assert/strict'
import { read } from './_helpers/source.mjs'

/**
 * 学员主流程连贯性（2026-12-25, P3）：
 * 我的作业 → 试卷详情 → 上传作答 → 我的报告 四页共用一条步骤条，
 * 每页给出「在第几步」，并在页面头部给出上一步/下一步入口（不新增导航范式）。
 */
const STEPS = read('src/components/StudentFlowSteps.jsx')
const ASSIGNMENTS = read('src/pages/student/StudentAssignments.jsx')
const DETAIL = read('src/pages/student/StudentPaperDetail.jsx')
const SUBMIT = read('src/pages/student/StudentSubmit.jsx')
const REPORTS = read('src/pages/student/StudentReports.jsx')
const CSS = read('src/styles.css')

test('步骤条组件：四步固定顺序，只接收 current 索引', () => {
  assert.match(STEPS, /我的作业/, '第 1 步：我的作业')
  assert.match(STEPS, /试卷详情/, '第 2 步：试卷详情')
  assert.match(STEPS, /上传作答/, '第 3 步：上传作答')
  assert.match(STEPS, /我的报告/, '第 4 步：我的报告')
  assert.match(STEPS, /current=\{idx\}/, '由调用方传 current 决定高亮步骤')
  assert.ok(!/<(button|input|select)\b/.test(STEPS), '只用 antd 组件')
})

test('四页都接入步骤条，且各自位于正确步序', () => {
  const pages = [
    ['我的作业', ASSIGNMENTS, 'StudentFlowSteps current={0}'],
    ['试卷详情', DETAIL, 'StudentFlowSteps current={1}'],
    ['上传作答', SUBMIT, 'StudentFlowSteps current={2}'],
    ['我的报告', REPORTS, 'StudentFlowSteps current={3}']
  ]
  for (const [name, src, needle] of pages) {
    assert.ok(src.includes(needle), name + '页应渲染步骤条并标注当前步序')
    assert.match(src, /import StudentFlowSteps from '\.\.\/\.\.\/components\/StudentFlowSteps\.jsx'/, name + '页引入步骤条组件')
  }
})

test('页面头部给出上一步/下一步入口，不新增一对重复导航', () => {
  assert.match(ASSIGNMENTS, /onNavigate\('#\/student\/submit'\)/, '我的作业页「上传作答」入口')
  assert.match(DETAIL, /下一步：上传作答/, '试卷详情页给出「下一步：上传作答」')
  assert.match(DETAIL, /#\/student\/paper\/' \+ encodeURIComponent\(paperKey\) \+ '#submit'/, '下一步落到本卷提交面板（带 #submit 锚点）')
  assert.match(SUBMIT, /上一步：我的作业/, '上传作答页给出返回我的作业')
  assert.match(SUBMIT, /下一步：我的报告/, '上传作答页给出下一步：我的报告')
  assert.match(REPORTS, /onNavigate\('#\/student\/submit'\)/, '我的报告页保留「上传作答」入口')
})

test('步骤条样式有独立类名（不依赖 inline spacing）', () => {
  assert.match(CSS, /\.student-flow\b/, '步骤条容器样式类已定义')
  assert.match(CSS, /\.student-flow__steps\b/, '步骤条样式类已定义')
})
