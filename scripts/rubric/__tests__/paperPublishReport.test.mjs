import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPaperReports } from '../../../src/features/report/reportTemplate.js'
import { hasReport, SUBMISSION_STATE } from '../../../src/lib/constants.js'
import {tree, pageText } from './_helpers/source.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/report.js') + '\n' + read('functions/api/handlers/submission.js') + '\n' + read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
const STUDENT_SERVER = read('functions/student-api/kernel.js') + '\n' + read('functions/student-api/actions.js') + '\n' + tree('functions/student-api/actions') + '\n' + read('functions/student-api/server.js')
const CLIENT = read('src/lib/api.js')
const PAPER_DETAIL = read('src/pages/admin/AdminPaperDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
const QUESTION_DETAIL = read('src/pages/admin/AdminQuestionDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
const REPORT_VIEW = read('src/pages/ReportView.jsx')
const PAPER_REPORTS = read('src/components/PaperReports.jsx') + '\n' + read('src/features/report/paperReportsView.jsx')
const STUDENT_REPORTS = read('src/pages/student/StudentReports.jsx')
const TEACHER_REVIEW = pageText('src/pages/teacher/TeacherReview.jsx')

test('发题按试卷维度：后端 assignment.create 支持 paper_id 整套发布', () => {
  const start = API.indexOf('async function handlePaperAssignmentCreate')
  assert.ok(start > 0, '缺少整套发布处理函数 handlePaperAssignmentCreate')
  const end = API.indexOf('async function handleAssignmentList', start)
  assert.ok(end > start, '找不到整套发布函数结束位置')
  const body = API.slice(start, end)

  assert.match(API, /const publishPaperId = asString\(payload\.paper_id, ''\)\.trim\(\)/, 'handleAssignmentCreate 应读取 paper_id')
  assert.match(API, /return handlePaperAssignmentCreate\(payload, actor, role, publishPaperId\)/, '传入 paper_id 时走整套发布')
  assert.match(body, /teacherClassScopeError\(actor, role, classId\)/, '整套发布也要校验班级范围')
  assert.match(body, /PAPER_NOT_FOUND/, '试卷不存在/已删除校验')
  assert.match(body, /eq\('data->>paper_id', paperId\)/, '按 paper_id 取本卷全部题目')
  assert.match(body, /PAPER_PENDING_QUESTIONS/, '存在待修改草稿题时整套不可发布')
  assert.match(body, /PAPER_EMPTY/, '本卷没有正式题目时不可发布')
  assert.match(body, /PAPER_NOT_READY/, '整套发布前整体校验采分点就绪')
  assert.match(body, /problems: rubricProblems/, '返回未就绪题目清单')
  assert.match(body, /sortQuestionsByNo\(formalQuestions\)/, '按题号顺序发布')
  assert.match(body, /ASSIGNMENT_ALREADY_PUBLISHED/, '全部题目已发该班时报重复发布')
  assert.match(body, /toCreate = ordered\.filter\(/, '已发布题目跳过，只补发未发题目')
  assert.match(body, /paper_id: paperId/, '每条发布记录写入 paper_id')
  assert.match(body, /rubric_id: asString\(d\.rubric_id, ''\) \|\| null/, '每题发布记录冻结采分点版本')
  assert.match(body, /rubric_version: d\.rubric_version === undefined \? null : d\.rubric_version/, '冻结 rubric_version 快照')
  assert.match(body, /writeAudit\(actor, 'assignment\.paper\.publish'/, '整套发布记审计日志')
  assert.match(body, /created_count: created\.length/, '返回新建数量')
  assert.match(body, /skipped_count: skipped\.length/, '返回跳过数量')
})

test('试卷详情页提供「发布整卷给班级」：选班级 + 截止时间，整套发布', () => {
  assert.match(PAPER_DETAIL, /import \{ createAssignment, createQuestion, getPaper, getRubric, listClasses, listRecyclePapers, updatePaper \} from '\.\.\/\.\.\/lib\/api\.js'/, '试卷详情引入 listClasses/createAssignment')
  assert.match(PAPER_DETAIL, /发布整卷给班级/, '页面提供整套发布区块')
  assert.match(PAPER_DETAIL, /createAssignment\(\{[\s\S]{0,120}paper_id: paperId,[\s\S]{0,120}class_id: publishForm\.classId,[\s\S]{0,120}deadline: publishForm\.deadline\.trim\(\)/, '整套发布提交 paper_id/class_id/deadline')
  assert.match(PAPER_DETAIL, /整卷尚未就绪，暂不能整套发布/, '未就绪时明确提示')
  assert.match(PAPER_DETAIL, /待修改草稿题尚未入库/, '提示待修改草稿题')
  assert.match(PAPER_DETAIL, /道题未绑定采分点/, '提示未绑定采分点题目')
  assert.match(PAPER_DETAIL, /已发布整卷：新建/, '发布成功反馈')
  assert.match(PAPER_DETAIL, /跳过 \$\{publishState\.result\.skipped_count\} 道已发布题目/, '提示跳过已发布题目')
  assert.ok(!/<(button|input|select|textarea)\b/.test(PAPER_DETAIL), '试卷详情只用 antd 组件')
  assert.doesNotMatch(PAPER_DETAIL, /window\.confirm/, '不使用原生 confirm')
})

test('题目详情保留单题补发，并引导回试卷详情整套发布', () => {
  assert.match(QUESTION_DETAIL, /发布给班级（单题补发）/, '单题发布标注为补发')
  assert.match(QUESTION_DETAIL, /去试卷详情整套发布/, '提供整套发布跳转按钮')
  assert.match(QUESTION_DETAIL, /onNavigate\('#\/admin\/papers\/' \+ item\.paper_id\)/, '跳转到所属试卷详情')
  assert.match(QUESTION_DETAIL, /createAssignment\(\{[\s\S]{0,120}question_id: questionId/, '单题补发仍传 question_id')
})

test('学员作业/报告列表：发布记录带 paper_id 与题目/试卷标题', () => {
  assert.match(read('shared/backend/submission/assignmentMerge.js'), /paper_id: String\(aData\.paper_id \|\| qData\.paper_id \|\| ''\)/, 'mergeForStudent 补 paper_id（共享合并投影内核）')
  assert.match(STUDENT_SERVER, /const merged = assignmentMerge\.mergeForStudent\(assignmentRow, questionRow\)/, '学员端合并委托共享内核')
  const listStart = STUDENT_SERVER.indexOf('async function actionSubmissionList')
  const listEnd = STUDENT_SERVER.indexOf('async function actionSubmissionGet', listStart)
  const listBody = STUDENT_SERVER.slice(listStart, listEnd)
  assert.match(listBody, /item\.question_no = String\(qData\.question_no \|\| ''\)/, '提交列表补题号')
  assert.match(listBody, /item\.paper_title = String\(pData\.title \|\| ''\)/, '提交列表补试卷标题')
  assert.match(listBody, /item\.assignment_title = parts\.join\(' · '\)/, '提交列表组装可读标题')
  assert.match(STUDENT_REPORTS, /readText\(item, \['assignment_title', 'title', 'assignment_name'\]\)/, '报告列表优先使用组装标题')
})

test('出报告支持整卷/单题两种维度：教师终审后学员即可点开报告', () => {
  // 后端 Event
  const eventStart = API.indexOf('async function handleReportPaperGet')
  const eventEnd = API.indexOf('async function handleReviewGet', eventStart)
  const eventBody = API.slice(eventStart, eventEnd)
  assert.match(eventBody, /const reportScope = asString\(payload\.scope, ''\)\.trim\(\) === 'question' \? 'question' : 'paper'/, 'Event 报告接口读取 scope')
  assert.match(eventBody, /if \(reportScope === 'question'\) \{\s*\/\/ 单题报告[\s\S]{0,120}questionRows = \[anchorQuestion\]/, '单题报告只聚合当前题目')
  assert.match(eventBody, /scope: reportScope,/, '返回报告维度')
  assert.match(eventBody, /anchor_question_id: anchorQid,/, '返回锚点题目 ID')

  // 后端学员 HTTP
  const stuStart = STUDENT_SERVER.indexOf('async function actionReportPaperGet')
  const stuEnd = STUDENT_SERVER.indexOf('async function actionReviewGet', stuStart)
  const stuBody = STUDENT_SERVER.slice(stuStart, stuEnd)
  assert.match(stuBody, /const reportScope = String\(payload\.scope \|\| ''\)\.trim\(\) === 'question' \? 'question' : 'paper'/, '学员报告接口读取 scope')
  assert.match(stuBody, /if \(reportScope === 'question'\) \{\s*questionRows = \[anchorQuestionRow\]/, '学员单题报告只聚合当前题目')
  assert.match(stuBody, /scope: reportScope,/, '学员报告返回报告维度')
  assert.match(stuBody, /anchor_question_no: String\(anchorQData\.question_no \|\| ''\)/, '学员报告返回题号')

  // 前端封装
  assert.match(CLIENT, /export const getPaperReport = \(submissionId, options\)/, 'getPaperReport 支持 options.scope')
  assert.match(CLIENT, /options && options\.scope \? \{ scope: options\.scope \} : \{\}/, '按 scope 透传')

  // 报告页：双维度加载 + 默认选择
  assert.match(REPORT_VIEW, /getPaperReport\(submissionId\)/, '加载整卷报告')
  assert.match(REPORT_VIEW, /getPaperReport\(submissionId, \{ scope: 'question' \}\)/, '加载单题报告')
  assert.match(REPORT_VIEW, /paperBuilt && paperBuilt\.ready\) setReportScope\('paper'\)/, '整卷已确认优先展示整卷')
  assert.match(REPORT_VIEW, /else if \(questionBuilt\) setReportScope\('question'\)/, '整卷未就绪优先展示本题报告')
  assert.match(REPORT_VIEW, /<Segmented/, '提供整卷/单题切换')
  assert.match(REPORT_VIEW, /整卷报告/, '切换项含整卷报告')
  assert.match(REPORT_VIEW, /报告\$\{questionReport && questionReport\.ready \? '' : '（待本题确认）'\}/, '本题报告标签带确认状态')
  assert.match(REPORT_VIEW, /scope=\{reportScope\}/, '向 PaperReports 传入维度')

  assert.match(PAPER_REPORTS, /报告尚未生成：需要老师确认本题结果/, '单题未确认有对应提示')
  assert.match(TEACHER_REVIEW, /onNavigate\(`#\/report\/\$\{submissionId\}\?scope=question`\)/, '审核工作台可直达本题报告')

  // 老师终审后学员即可查看报告（hasReport 包含 final_reviewed）
  assert.equal(hasReport(SUBMISSION_STATE.FINAL_REVIEWED), true, '终审完成即有报告可看')
  assert.equal(hasReport(SUBMISSION_STATE.PENDING_REVIEW), false, '待审核阶段不显示报告入口')
  assert.equal(hasReport(SUBMISSION_STATE.READ), true)
})

test('buildPaperReports 支持单题数据包：scope=question、ready 只取决于本题确认', () => {
  const singleBundle = {
    bundle_version: 1,
    template_version: 1,
    scope: 'question',
    anchor_submission_id: 's1',
    paper: { paper_id: 'p1', title: '公考摸底卷（卷五）申论' },
    student: { name: '夏欣' },
    questions: [
      {
        question: {
          id: 'q1',
          question_no: '题目一',
          question_type: 'summary',
          total_score: 10,
          stem: '请概括材料。',
          reference_answer: '参考答案'
        },
        rubric: { rules: [{ code: 'K1', key_node: '要点一', loss_type: '要点遗漏', max_score: 10 }] },
        submission: { id: 's1', answer_text: '作答内容。', max_score: 10, state: 'final_reviewed' },
        pages: [],
        review: {
          final_score: 6,
          max_score: 10,
          teacher_snapshot: {
            rules: [{ code: 'K1', key_node: '要点一', status: 'appeared', score: 6, max_score: 10, reason: '命中' }]
          }
        }
      }
    ],
    missing: [],
    ready: true
  }
  const report = buildPaperReports(singleBundle)
  assert.equal(report.scope, 'question')
  assert.equal(report.ready, true)
  assert.equal(report.ability.questions.length, 1)
  assert.equal(report.summary.totalScore, 6)
  assert.equal(report.summary.totalMax, 10)
  assert.match(report.markdown.ability, /题目一：归纳概括/)
  assert.match(report.markdown.analysis, /【本卷得分】/)

  const paperReport = buildPaperReports({ ...singleBundle, scope: 'paper' })
  assert.equal(paperReport.scope, 'paper', '未传 scope 默认整卷')
})
