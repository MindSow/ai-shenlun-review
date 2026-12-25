import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {tree, pageText } from './_helpers/source.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper') + '\n' + read('functions/api/handlers/submission.js')
const CLIENT = read('src/lib/api.js')
const GRADE_PAGE = pageText('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')
const TEACHER_QUEUE = read('src/pages/teacher/TeacherQueue.jsx')

test('后端 submission.list / submission.get 补全可读标签：学员（学号）/ 班级 / 试卷 / 题号 / 题目 / 采分点', () => {
  const start = API.indexOf('async function enrichSubmissionItems')
  assert.ok(start > 0, '缺少 enrichSubmissionItems')
  const end = API.indexOf('async function handleSubmissionList', start)
  const body = API.slice(start, end)

  assert.match(body, /getManyByIds\('questions', questionIds\)/, '按提交的 question_id 批量取题目')
  assert.match(body, /getManyByIds\('classes', classIds\)/, '按 class_id 批量取班级')
  assert.match(body, /getManyByIds\('papers', paperIds\)/, '按 paper_id 批量取试卷')
  assert.match(body, /getManyByIds\('rubrics', rubricKeys\)/, '按 rubric_id@version 批量取采分点')
  assert.match(body, /out\.student_name = /, '补全学员姓名')
  assert.match(body, /out\.student_no = /, '补全学号')
  assert.match(body, /out\.class_name = /, '补全班级名称')
  assert.match(body, /out\.question_no = /, '补全题号')
  assert.match(body, /out\.question_title = /, '补全题目标题')
  assert.match(body, /out\.paper_title = /, '补全试卷标题')
  assert.match(body, /out\.rubric_key = rubricKey/, '补全冻结采分点版本键')
  assert.match(body, /out\.rubric_title = /, '补全采分点标题')
  assert.match(body, /out\.assignment_title = parts\.join\(' · '\)/, '重组可读作业名（试卷 · 题号 题目）')

  const listStart = API.indexOf('async function handleSubmissionList')
  const listEnd = API.indexOf('async function handleSubmissionGet', listStart)
  const listBody = API.slice(listStart, listEnd)
  assert.match(listBody, /const items = await enrichSubmissionItems\(projectList\(filtered\)\)/, '列表返回前补全标签')
  assert.match(listBody, /const filterStudentUid = asString\(payload\.student_uid, ''\)\.trim\(\)/, '列表支持按 student_uid 过滤（学员维度）')
  assert.match(listBody, /return asString\(data\.student_uid, ''\) === filterStudentUid/, '按学员过滤提交')

  const getStart = API.indexOf('async function handleSubmissionGet')
  const getBody = API.slice(getStart, getStart + 2200)
  assert.match(getBody, /await enrichSubmissionItems\(\[project\(submission\)\]\)/, '单条提交同样补全标签')
})

test('AI 初批页：学员维度选择 + 提交记录可读标签 + 采分点版本按提交自动匹配并锁定', () => {
  assert.match(GRADE_PAGE, /function submissionOptionLabel\(item\)/, '提交记录下拉生成可读标签')
  assert.match(GRADE_PAGE, /item\.student_name \|\| '未知学员'/, '标签含学员姓名')
  assert.match(GRADE_PAGE, /item\.student_no \? `（\$\{item\.student_no\}）`/, '标签含学号')
  assert.match(GRADE_PAGE, /item\.paper_title/, '标签含试卷标题')
  assert.match(GRADE_PAGE, /\[item\.question_no, item\.question_title\]\.filter\(Boolean\)\.join\(' '\)/, '标签含题号与题目标题')
  assert.match(GRADE_PAGE, /SUBMISSION_STATE_LABEL\[item\.state\]/, '标签含中文状态')
  assert.match(GRADE_PAGE, /formatOptionTime\(item\.submitted_at \|\| item\.updated_at \|\| item\.created_at\)/, '标签含提交时间')
  assert.match(GRADE_PAGE, /id\.slice\(0, 10\)/, '标签保留 ID 前缀便于辨认')

  assert.match(GRADE_PAGE, /const \[studentUid, setStudentUid\] = useState\(''\)/, '有按学员筛选的状态')
  assert.match(GRADE_PAGE, />学员<\/label>/, '页面提供「学员」下拉')
  assert.match(GRADE_PAGE, /const studentMap = \{\}[\s\S]{0,400}studentMap\[uid\]\.count \+= 1/, '按 student_uid 聚合学员选项（含提交份数）')
  assert.match(GRADE_PAGE, /const visibleSubmissionItems = studentUid/, '按所选学员过滤提交下拉')
  assert.match(GRADE_PAGE, /showSearch[\s\S]{0,80}optionFilterProp="label"/, '下拉支持搜索（按姓名/学号/题名）')
  assert.match(GRADE_PAGE, /if \(picked && picked\.student_uid\) setStudentUid\(String\(picked\.student_uid\)\)/, '从提交反选学员')

  assert.match(GRADE_PAGE, /function frozenRubricKeyOf\(submission\)/, '读取提交冻结采分点版本键')
  assert.match(GRADE_PAGE, /const frozenKey = frozenRubricKeyOf\(sub\)[\s\S]{0,80}setRubricKey\(frozenKey\)/, '选中提交后自动回填冻结采分点版本')
  assert.match(GRADE_PAGE, /disabled=\{Boolean\(frozenKey\)\}/, '冻结采分点版本不可换用其它 rubric')
  assert.match(GRADE_PAGE, /采分点版本（按提交记录自动匹配）/, '标签注明自动匹配')
  assert.match(GRADE_PAGE, /提交冻结版本：\$\{frozenKey\.replace\('@', ' v'\)\}/, '冻结版本不在列表时仍展示')
  assert.match(GRADE_PAGE, /选择提交记录后自动带出该提交冻结的采分点版本/, '提示文案说明自动匹配口径')
  assert.ok(!/<(input|button|select|textarea)\b/.test(GRADE_PAGE), 'AI 初批页只用 antd 组件')

  assert.match(CLIENT, /export const listSubmissions = /, 'listSubmissions 保持封装')
  assert.match(TEACHER_QUEUE, /readText\(item, \['assignment_title', 'title', 'assignment_name'\]\)/, '审核队列提交列使用补全后的可读标题')
})
