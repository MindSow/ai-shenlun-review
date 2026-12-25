import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, readFileSync } from 'node:fs'
import { tree } from './_helpers/source.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

/**
 * 「题是一等对象」模型的契约测试。
 *
 * 为什么必须有这一层约束：
 * 早先把题干/材料/参考答案挂在 assignments（发布记录）上，
 * 同一道题发给两个班就要复制两份内容，改一个错别字要改 N 处。
 * 现在题目内容只存在 questions 里，assignments 只是指针 + 版本快照。
 *
 * 这些断言防的是「以后有人图省事又把内容塞回 assignments」。
 */

const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/rubric.js') + '\n' + read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
const SERVER = read('functions/student-api/kernel.js') + '\n' + read('functions/student-api/actions.js') + '\n' + tree('functions/student-api/actions') + '\n' + read('functions/student-api/server.js')
const ADMIN = read('src/pages/admin/AdminAssignments.jsx')
const DETAIL = read('src/pages/admin/AdminQuestionDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
const STUDENT = read('src/pages/student/StudentAssignments.jsx')
const STUDENT_PAPER = read('src/pages/student/StudentPaperDetail.jsx')

/* ========================================================================== */
/* questions：题目内容只存在这里                                                */
/* ========================================================================== */

test('question.create 落库包含题目全部内容字段', () => {
  const i = API.indexOf('async function handleQuestionCreate')
  assert.ok(i > 0, '缺少 question.create')

  const body = API.slice(i, i + 5000)
  for (const field of [
    'stem:',
    'requirements:',
    'word_limit:',
    'material_text:',
    'reference_answer:',
    'intent_note:',
    'rubric_id:',
    'rubric_version:'
  ]) {
    assert.ok(body.includes(field), 'question.create 落库缺少字段 ' + field)
  }
})

test('question.create 强制题干非空，并说明原因', () => {
  const i = API.indexOf('async function handleQuestionCreate')
  const body = API.slice(i, i + 2000)

  assert.match(body, /if \(!stem\)/, '缺少题干非空校验')
  assert.match(body, /学员需要看到题目才能作答/, '错误提示应说明后果')
})

test('question.create 采分点绑定改为附后导入：可先建题，绑定即校验满分配方', () => {
  const i = API.indexOf('async function handleQuestionCreate')
  const body = API.slice(i, i + 6000)
  // 新流程：试卷内先建题，再由试卷页面「导入采分点」把 rubric 绑到题上；
  // 建题时可不传 rubric，但一旦传入就必须存在且满分闭合。
  assert.match(body, /required: false/, '采分点绑定应为可选（附后导入）')
  assert.match(body, /payload\.rubric_id/, '仍应接收可选 rubric_id')

  const bIdx = API.indexOf('async function resolveRubricBind')
  assert.ok(bIdx > 0, '缺少 resolveRubricBind')
  const bindBody = API.slice(bIdx, bIdx + 1200)
  assert.match(bindBody, /RUBRIC_REQUIRED/, '缺少「必须绑定采分点」的错误码')
  assert.match(bindBody, /RUBRIC_NOT_FOUND/, '缺少「采分点不存在」的错误码')
})

test('题目满分必须与采分点合计一致（否则计分无法闭合）', () => {
  const i = API.indexOf('async function handleQuestionCreate')
  const body = API.slice(i, i + 5000)
  assert.match(body, /SCORE_NOT_CLOSED/, '缺少数值闭合校验')
  assert.match(body, /Math\.abs\(rubricScore - totalScore\)/, '缺少差值比较')
})

/* ========================================================================== */
/* assignments：只是指针，不复制内容                                            */
/* ========================================================================== */

test('assignment.create 要求 question_id 而不是题干', () => {
  const i = API.indexOf('async function handleAssignmentCreate')
  assert.ok(i > 0)

  const body = API.slice(i, i + 2500)
  assert.match(body, /const questionId = asString\(payload\.question_id/, '缺少 question_id 读取')
  assert.match(body, /if \(!questionId\)/, '缺少 question_id 必填校验')
  assert.match(body, /QUESTION_NOT_FOUND/, '缺少题目不存在的错误码')

  // 关键：发布记录不得再接收题目内容
  assert.ok(!/payload\.stem/.test(body), 'assignment.create 不应再接收题干')
  assert.ok(!/payload\.material_text/.test(body), 'assignment.create 不应再接收材料')
  assert.ok(!/payload\.reference_answer/.test(body), 'assignment.create 不应再接收参考答案')
})

test('发布记录写入采分点版本快照（历史依据不可被改题影响）', () => {
  const i = API.indexOf('async function handleAssignmentCreate')
  const body = API.slice(i, i + 5000)

  assert.match(body, /rubric_id: asString\(qData\.rubric_id, ''\)/, '缺少 rubric_id 快照')
  assert.match(body, /rubric_version:/, '缺少 rubric_version 快照')
  assert.match(body, /total_score: toScore\(qData\.total_score\)/, '缺少满分快照')
  assert.match(body, /published_at:/, '缺少发布时间')
})

test('同题同班重复发布会被拦下（避免学员看到两条相同作业）', () => {
  const i = API.indexOf('async function handleAssignmentCreate')
  const body = API.slice(i, i + 4000)
  assert.match(body, /ASSIGNMENT_ALREADY_PUBLISHED/, '缺少重复发布检查')
})

test('列表与详情都 join 题目内容（发布记录本身不含题干）', () => {
  assert.match(API, /function mergeAssignmentWithQuestion/, '缺少 join 函数')

  const listIdx = API.indexOf('async function handleAssignmentList')
  const listBody = API.slice(listIdx, listIdx + 3000)
  assert.match(listBody, /getManyByIds\('questions'/, '列表未批量取题目')
  assert.match(listBody, /mergeAssignmentWithQuestion\(row, questionRow, role\)/, '列表未合并题目')

  const getIdx = API.indexOf('async function handleAssignmentGet')
  const getBody = API.slice(getIdx, getIdx + 2000)
  assert.match(getBody, /getById\('questions', questionId\)/, '详情未取题目')
  assert.match(getBody, /mergeAssignmentWithQuestion\(row, questionRow, ctx\.role\)/, '详情未合并题目')
})

test('学员 HTTP 通道同样 join 题目', () => {
  assert.match(SERVER, /function mergeForStudent/, '学员端缺少 join 函数')

  const listIdx = SERVER.indexOf('async function actionAssignmentList')
  const listBody = SERVER.slice(listIdx, listIdx + 3500)
  assert.match(listBody, /tableOf\('questions'\)/, '学员列表未取题目表')
  assert.match(listBody, /mergeForStudent\(row, questionRow\)/, '学员列表未合并题目')

  const getIdx = SERVER.indexOf('async function actionAssignmentGet')
  const getBody = SERVER.slice(getIdx, getIdx + 2500)
  assert.match(getBody, /mergeForStudent\(row, questionRow\)/, '学员详情未合并题目')
})

/* ========================================================================== */
/* 权限：参考答案只给老师                                                       */
/* ========================================================================== */

test('teacher-only 字段清单覆盖参考答案与命题意图', () => {
  for (const source of [API, SERVER]) {
    assert.match(source, /TEACHER_ONLY_FIELDS = \[/, '缺少 teacher-only 字段清单')
    for (const field of ['reference_answer', 'intent_note', 'analysis', 'rubric_draft']) {
      assert.ok(source.includes(`'${field}'`), 'teacher-only 字段清单缺少 ' + field)
    }
  }
})

test('题库列表对学员剥离老师字段', () => {
  const i = API.indexOf('async function handleQuestionList')
  const body = API.slice(i, i + 1200)
  assert.match(
    body,
    /ctx\.role === ROLES\.STUDENT \? projectListForStudent\(rows\) : projectList\(rows\)/,
    '题库列表未按角色剥离'
  )
})

test('合并后的作业也要剥离（题目内容来自 questions，同样可能带答案）', () => {
  const i = API.indexOf('function mergeAssignmentWithQuestion')
  const body = API.slice(i, i + 1600)
  assert.match(
    body,
    /role === ROLES\.STUDENT \? stripTeacherOnlyFields\(merged\) : merged/,
    '合并后未剥离：这会绕过答案保护'
  )

  const sIdx = SERVER.indexOf('function mergeForStudent')
  const sBody = SERVER.slice(sIdx, sIdx + 1400)
  assert.match(sBody, /stripTeacherOnlyFields\(merged\)/, '学员端合并后未剥离')
})

test('学员页面不引用参考答案字段', () => {
  assert.ok(
    !/reference_answer/.test(STUDENT),
    '学员页面引用了 reference_answer：该字段根本不该到达前端'
  )
})

/* ========================================================================== */
/* 前端：录入与展示                                                             */
/* ========================================================================== */

test('管理端发题按试卷维度：试卷详情整套发布，题目详情保留单题补发', () => {
  const PAPER = read('src/pages/admin/AdminPaperDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
  assert.match(PAPER, /createQuestion/, '试卷详情应提供建题调用')
  // 试卷库列表仍是试卷列表，不内嵌发题表单；发题动作在试卷详情（整套）与题目详情（单题补发）
  assert.ok(!/createAssignment/.test(ADMIN), '试卷库列表不应内嵌发题表单')
  assert.match(PAPER, /createAssignment/, '试卷详情应提供整套发布调用')
  assert.match(PAPER, /paper_id: paperId/, '整套发布应传 paper_id')
  assert.match(PAPER, /发布整卷给班级/, '试卷详情缺少整套发布区块')
  assert.match(DETAIL, /createAssignment/, '题目详情页缺少单题补发调用')
  assert.match(DETAIL, /发布给班级/, '题目详情缺少发题区块')
  assert.match(DETAIL, /去试卷详情整套发布/, '题目详情应提示整套发布入口')
})

test('试卷内建题表单包含全部题目字段（给定资料在试卷上统一录入）', () => {
  const PAPER = read('src/pages/admin/AdminPaperDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
  for (const field of ['qForm.stem', 'qForm.requirements', 'qForm.wordLimit', 'qForm.referenceAnswer', 'qForm.intentNote']) {
    assert.ok(PAPER.includes(field), '建题表单缺少字段 ' + field)
  }
  // 给定资料属于整套试卷，不应在每题表单里重复
  assert.match(PAPER, /paperForm\.materialText/, '试卷表单应包含给定资料')
})

test('发题只提交题目与班级，不再重复提交题目内容', () => {
  const i = DETAIL.indexOf('await createAssignment(')
  assert.ok(i > 0, '缺少 createAssignment 调用')
  const body = DETAIL.slice(i, i + 500)

  assert.match(body, /question_id:/, '发题应传 question_id')
  assert.match(body, /class_id:/, '发题应传 class_id')
  assert.ok(!/stem:/.test(body), '发题不应再传题干')
  assert.ok(!/material_text:/.test(body), '发题不应再传材料')
})

test('学员端展示题干、要求、字数与材料入口', () => {
  assert.match(STUDENT_PAPER, /readText\(item, \['stem', 'question_stem', 'prompt'\]\)/, '未读取题干')
  assert.match(STUDENT_PAPER, /item\.requirements/, '未展示作答要求')
  assert.match(STUDENT_PAPER, /word_limit/, '未展示字数上限')
  assert.match(STUDENT_PAPER, /material_text/, '未展示材料原文')
})

test('缺题干与缺材料都有明确提示，不当成系统故障', () => {
  assert.match(STUDENT_PAPER, /这道题没有录入题干/, '缺题干无提示')
  assert.match(STUDENT_PAPER, /材料由老师线下提供/, '缺材料无说明')
})

/* ========================================================================== */
/* 内置题库已删除（做减法：题库只从录入/清洗标准包进入）                          */
/* ========================================================================== */

test('内置题库数据及其导入入口已删除，题库只保留录入/清洗入口', () => {
  assert.equal(existsSync(path.join(ROOT, 'src/data/questionLibrary.json')), false, '内置题库数据文件应已删除')
  assert.ok(!/questionLibrary|handleImportBuiltin|builtinImport|导入内置题库/.test(ADMIN), '题库页不应再引用内置题库或保留导入代码')
  assert.ok(!/questionLibrary/.test(API), '后端不应依赖内置题库')
  assert.ok(!/questionLibrary/.test(SERVER), '学员端不应依赖内置题库')
  for (const entry of ['AdminComposePanel', 'AdminCleanPanel']) {
    assert.match(ADMIN, new RegExp(entry), '题库页应保留录入入口 ' + entry)
  }
})
