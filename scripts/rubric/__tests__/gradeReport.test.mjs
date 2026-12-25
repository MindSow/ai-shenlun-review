import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { pageText } from './_helpers/source.mjs'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const reportLib = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'report', 'gradeReport.js'))

const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/report.js')
const CLIENT = read('src/lib/api.js')
const PANEL = read('src/components/GradeReportPanel.jsx') + '\n' + read('src/features/report/gradeReportView.js')
const GRADE_PAGE = pageText('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')

function makeBase() {
  return {
    submission: {
      id: 'sub_1',
      student_name: '魏和平',
      student_no: '2026001',
      class_name: '一班',
      paper_title: '公考摸底卷',
      question_no: 'Q1',
      question_title: '归纳概括非现场执法举措',
      state: 'final_reviewed',
      rubric_id: 'RQ-1',
      rubric_version: 2,
      answer_text: '1.打造监管平台。2.规范执法流程。3.其他。'
    },
    question: {
      id: 'q1',
      question_no: 'Q1',
      title: '归纳概括非现场执法举措',
      question_type: 'summary',
      total_score: 10,
      rubric_id: 'RQ-1',
      rubric_version: 2
    },
    rubric: {
      rubric_id: 'RQ-1',
      version: 2,
      title: 'Q1 归纳概括采分点',
      total_score: 10,
      rules: [
        { code: 'K1', criterion: '写出打造监管平台', max_score: 4, loss_type: '要点遗漏', key_node: '打造监管平台' },
        { code: 'K2', criterion: '写出规范执法流程', max_score: 3, loss_type: '语言表达', key_node: '规范执法流程' },
        { code: 'K3', criterion: '写出闭环处置', max_score: 3, loss_type: '要点遗漏', key_node: '闭环处置' }
      ]
    },
    pages: [{ page_no: 1, image_data: 'data:image/jpeg;base64,AAAA' }],
    review: {
      final_score: 7,
      max_score: 10,
      ai_snapshot: {
        model: 'deepseek-chat',
        ai_total_score: 6,
        max_score: 10,
        created_at: '2026-12-21T01:00:00.000Z',
        findings: [
          { code: 'K1', status: 'appeared', quote: '打造监管平台', reason: '命中' },
          { code: 'K2', status: 'partial', quote: '规范执法流程', reason: '部分命中' },
          { code: 'K3', status: 'not_appeared', quote: '', reason: '未提及闭环处置' }
        ],
        score_lines: [
          { code: 'K1', status: 'appeared', awarded: 4, max_score: 4 },
          { code: 'K2', status: 'partial', awarded: 2, max_score: 3 },
          { code: 'K3', status: 'not_appeared', awarded: 0, max_score: 3 }
        ]
      },
      teacher_snapshot: {
        total_score: 7,
        max_score: 10,
        reviewer_name: '李老师',
        reviewed_at: '2026-12-21T01:30:00.000Z',
        rules: [
          { code: 'K1', status: 'appeared', score: 4, max_score: 4, quote: '打造监管平台', reason: '命中', action: 'accept' },
          { code: 'K2', status: 'partial', score: 2, max_score: 3, quote: '规范执法流程', reason: '表达不完整', action: 'correct', attribution: 'C_evidence_error' },
          { code: 'K3', status: 'not_appeared', score: 0, max_score: 3, reason: '未提及', action: 'accept' }
        ]
      },
      diff: [
        { code: 'K2', fields: ['分值'], attribution: 'C_evidence_error' },
        { code: 'K3', fields: ['理由'], attribution: 'A_rule_missing' }
      ],
      saved_at: '2026-12-21T01:30:00.000Z'
    }
  }
}

test('批改结果报告（老师终审）：只读快照拼装、状态统计、失分清单与差异归因', () => {
  const input = makeBase()
  input.generatedAt = '2026-12-21T02:00:00.000Z'
  const report = reportLib.buildGradeReport(input)

  assert.equal(report.ok, true, JSON.stringify(report))
  assert.equal(report.template_version, 1)
  assert.equal(report.source_kind, 'teacher')
  assert.equal(report.source_label, '老师终审确认结果')
  assert.equal(report.meta.student_name, '魏和平')
  assert.equal(report.meta.question_type_label, '归纳概括')
  assert.equal(report.meta.rubric_key, 'RQ-1@v2')
  assert.equal(report.meta.final_total, 7, '最终得分取后端落库 final_score，不重新累加')
  assert.equal(report.meta.max_total, 10)
  assert.equal(report.summary.counts.appeared, 1)
  assert.equal(report.summary.counts.partial, 1)
  assert.equal(report.summary.counts.not_appeared, 1)
  assert.equal(report.summary.rule_count, 3)
  assert.equal(report.summary.loss_count, 2, '部分命中与未命中都算失分项')

  const k2 = report.rules.find((r) => r.code === 'K2')
  assert.equal(k2.score, 2)
  assert.equal(k2.score_text, '2')
  assert.equal(k2.criterion, '写出规范执法流程')
  assert.equal(k2.action_label, '修改')
  assert.equal(k2.attribution_label, 'C 取证错误')
  assert.equal(k2.in_candidate_pool, false, 'C 类不进候选池')
  assert.equal(k2.ai && k2.ai.status, 'partial', '同时保留 AI 初批对照')
  assert.equal(k2.teacher && k2.teacher.score, 2)

  const k3 = report.rules.find((r) => r.code === 'K3')
  assert.equal(k3.quote, '', '缺失摘句不编造')
  assert.equal(k3.loss_type, '要点遗漏')
  assert.ok(report.loss_rows.some((row) => row.code === 'K3' && /要点|材料/.test(row.suggestion)), '失分项带改进建议')

  assert.equal(report.diff_rows.length, 2)
  const dK3 = report.diff_rows.find((row) => row.code === 'K3')
  assert.equal(dK3.attribution_label, 'A 规则缺失')
  assert.equal(dK3.in_candidate_pool, true, 'A/B 进候选池')
  const dK2 = report.diff_rows.find((row) => row.code === 'K2')
  assert.equal(dK2.in_candidate_pool, false)

  assert.match(report.markdown, /# 公考摸底卷 · Q1 归纳概括非现场执法举措/)
  assert.match(report.markdown, /数据来源：老师终审确认结果/)
  assert.match(report.markdown, /## 二、得分概览/)
  assert.match(report.markdown, /最终得分：\*\*7 \/ 10\*\*/)
  assert.match(report.markdown, /## 三、逐条规则批改结果/)
  assert.match(report.markdown, /\| K2 \| 写出规范执法流程 \| 3 \| 部分命中 \| 2 \|/)
  assert.match(report.markdown, /## 四、失分要点与改进建议/)
  assert.match(report.markdown, /## 五、AI 初批与老师终审差异/)
  assert.match(report.markdown, /A 规则缺失/)
  assert.match(report.markdown, /不重新判分、不重新累加总分/)
  assert.match(report.markdown, /RQ-1@v2/)
})

test('批改结果报告（仅 AI 初批）：标注未经老师终审，分数取快照落库值，不改写快照', () => {
  const input = makeBase()
  delete input.review.teacher_snapshot
  delete input.review.diff
  delete input.review.final_score
  input.submission.state = 'initial_done'
  const report = reportLib.buildGradeReport(input)

  assert.equal(report.ok, true)
  assert.equal(report.source_kind, 'ai')
  assert.equal(report.source_label, 'AI 初批结果（未经老师终审）')
  assert.equal(report.meta.final_total, 6, 'AI 初批得分取 ai_snapshot.ai_total_score')
  assert.equal(report.meta.teacher_total, null)
  assert.equal(report.meta.state_label, '已初批')
  assert.equal(report.rules.find((r) => r.code === 'K2').score, 2, '得分来自 score_lines.awarded')
  assert.equal(report.rules.find((r) => r.code === 'K3').status_label, '未命中')
  assert.equal(report.diff_rows.length, 0)
  assert.match(report.markdown, /未经老师终审/)
  assert.match(report.markdown, /不构成最终成绩/)
  assert.equal(input.review.teacher_snapshot, undefined, '不会为快照补造字段')
})

test('老师终审后：AI 有但老师未保留的规则按「老师移除」计入失分；总分缺失显示 — 不估算', () => {
  const input = makeBase()
  input.review.teacher_snapshot.rules = input.review.teacher_snapshot.rules.filter((r) => r.code !== 'K3')
  delete input.review.final_score
  delete input.review.teacher_snapshot.total_score
  delete input.review.ai_snapshot.ai_total_score
  delete input.submission.final_score
  const report = reportLib.buildGradeReport(input)

  assert.equal(report.ok, true)
  const k3 = report.rules.find((r) => r.code === 'K3')
  assert.ok(k3, '被移除的规则仍列出以便追溯')
  assert.equal(k3.status, 'removed')
  assert.equal(k3.status_label, '老师移除')
  assert.equal(k3.loss_candidate, true)
  assert.equal(report.summary.counts.removed, 1)
  assert.equal(report.meta.final_total, null, '没有落库总分就留空')
  assert.match(report.markdown, /最终得分：\*\*— \/ 10\*\*/)
})

test('无老师 diff 时按 AI/老师快照自动比对差异字段；无批改结果明确报错', () => {
  const input = makeBase()
  delete input.review.diff
  input.review.teacher_snapshot.rules[1].score = 3
  input.review.teacher_snapshot.rules[1].reason = '命中'
  const report = reportLib.buildGradeReport(input)
  assert.equal(report.ok, true)
  const row = report.diff_rows.find((item) => item.code === 'K2')
  assert.ok(row, '应自动识别 K2 的差异')
  assert.ok(row.fields.includes('分值'))
  assert.ok(row.fields.includes('理由'))

  const empty = reportLib.buildGradeReport({ submission: input.submission, question: input.question, rubric: input.rubric, review: {} })
  assert.equal(empty.ok, false)
  assert.equal(empty.code, 'REPORT_NO_GRADE_RESULT')
  assert.match(empty.message, /尚无批改结果/)

  const noReview = reportLib.buildGradeReport({ submission: input.submission, rubric: input.rubric })
  assert.equal(noReview.code, 'REPORT_NO_GRADE_RESULT')
})

test('Markdown 表格转义：竖线与换行不破坏表格结构', () => {
  const input = makeBase()
  input.review.teacher_snapshot.rules[0].reason = '第一行\n第二行|带竖线'
  const report = reportLib.buildGradeReport(input)
  assert.match(report.markdown, /第一行<br>第二行\\\|带竖线/)
  assert.ok(!/\|\s*第一行\n/.test(report.markdown))
})

test('后端接线：report.grade.generate 仅老师/管理员、只读不写库、按冻结采分点版本读取', () => {
  assert.match(API, /'report\.grade\.generate': handleReportGradeGenerate/)
  const start = API.indexOf('async function handleReportGradeGenerate')
  assert.ok(start > 0)
  const end = API.indexOf('handleReportGradeGenerate', start + 10)
  const body = API.slice(start, start + 2600)
  assert.match(body, /requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/, '仅老师/管理员可生成报告')
  assert.match(body, /getById\('submissions', submissionId\)/)
  assert.match(body, /enrichSubmissionItems\(\[project\(submissionRow\)\]\)/, '补全学员/试卷/题号标签')
  assert.match(body, /query\('reviews'[\s\S]{0,160}submission_id/)
  assert.match(body, /query\('submission_pages'/)
  assert.match(body, /gradeReportLib\.buildGradeReport\(/)
  assert.match(body, /REPORT_GENERATE_FAILED|built\.code/)
  assert.ok(!/insertRow|patchData|writeAudit|updateRow|upsert|\.update\(/.test(body), '生成报告只读：不写库、不改快照')

  const loadStart = API.indexOf('async function loadRubricForReport')
  const loadBody = API.slice(loadStart, loadStart + 1500)
  assert.match(loadBody, /getById\('rubrics', rid \+ '@v' \+ rv\)/, '优先读取提交冻结的采分点版本')
  assert.match(loadBody, /isPurgedRubricRow/, '墓碑版本不可用')
  assert.match(loadBody, /rubric_version/, '回退题目绑定版本')

  const libSrc = read('functions/api/lib/shared/backend/report/gradeReport.js')
  assert.match(libSrc, /本模块不写数据库/, '纯逻辑模块声明无写库')
  assert.ok(!/require\(('|")(node:|@cloudbase|\.\.?\/)/.test(libSrc), '报告模块不依赖 SDK/其它模块，可直接单测')
  assert.match(libSrc, /不重新判分/, '报告模块不重新判分')
})

test('前端接线：API 封装、AI 初批页挂载报告面板、下载/复制 Markdown、仅 antd 组件', () => {
  assert.match(CLIENT, /export const generateGradeReport = \(submissionId\) =>/)
  assert.match(CLIENT, /callRaw\('report\.grade\.generate', \{ submission_id: submissionId \}, \{ timeoutMs: 30000 \}\)/)

  assert.match(GRADE_PAGE, /import GradeReportPanel from '\.\.\/components\/GradeReportPanel\.jsx'/)
  assert.match(GRADE_PAGE, /<GradeReportPanel[\s\S]{0,200}submissionId=\{submissionId\}/, 'AI 初批页挂载报告面板')
  assert.match(GRADE_PAGE, /autoGenerate=\{Boolean\(result\)\}/, 'AI 初批完成后自动生成报告')

  assert.match(PANEL, /import \{ generateAiReport, generateGradeReport \} from '\.\.\/lib\/api\.js'/)
  assert.match(PANEL, /根据批改结果生成报告/, '提供生成按钮')
  assert.match(PANEL, /下载 Markdown/)
  assert.match(PANEL, /复制 Markdown/)
  assert.match(PANEL, /ask|<InfoTip title="报告生成说明">|[<]InfoTip title="报告生成说明">/, '报告说明收进 InfoTip')
  assert.match(PANEL, /report\.source_kind === 'teacher'/)
  assert.match(PANEL, /未经老师终审/, '仅 AI 初批时明确提示')
  assert.match(PANEL, /不重新判分/, '说明不重新判分')
  assert.ok(!/<(button|input|select|textarea)\b/.test(PANEL), '报告面板仅用 antd 组件')
  assert.ok(!/window\.(confirm|alert|prompt)\(/.test(PANEL), '不使用原生弹窗')
  const panelNoCards = PANEL.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.ok(!/\.reduce\(\s*\([^)]*\)\s*=>[^)]*score/i.test(panelNoCards), '前端不重新累加分数')
})
