import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import {tree, pageText } from './_helpers/source.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

/**
 * 信息架构（布局）契约测试。
 *
 * 原则：菜单对应「名词」（对象），动作挂在对象上。
 * - 题库 = 对象（题目集合）
 * - 发题 = 动作，属于某道题 → 在题目详情页，不占菜单位
 * - 采分点 = 对象（可版本化的评分标准），独立成库
 *
 * 这些断言防的是「以后又把发题面板塞回题库列表」，那会让页面重新膨胀，
 * 也会重新出现「看不到题干却在发题」的问题。
 */

const APP = read('src/App.jsx')
const SHELL = read('src/components/AppShell.jsx')
const QUESTIONS = read('src/pages/admin/AdminAssignments.jsx')
const DETAIL = read('src/pages/admin/AdminQuestionDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
const RUBRICS = pageText('src/pages/admin/AdminRubrics.jsx')
const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/rubric.js') + '\n' + read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')

/* ========================================================================== */
/* 路由与菜单：按对象分菜单                                                     */
/* ========================================================================== */

test('题目详情独立成路由，且不占菜单位', () => {
  assert.match(
    APP,
    /pattern:\s*'#\/admin\/questions\/:id'[\s\S]{0,160}nav:\s*false/,
    '题目详情应有独立路由且 nav: false（动作挂在对象上，不单独列菜单）'
  )
})

test('管理端菜单：题库与采分点库都是「名词」，无「发题」独立项', () => {
  const m = SHELL.match(/\[ROLES\.ADMIN\]:\s*\[([\s\S]*?)\]/)
  assert.ok(m, '找不到管理员菜单定义')
  const block = m[1]

  assert.match(block, /label: '试卷库'/, '缺少题库菜单')
  assert.match(block, /label: '采分点库'/, '缺少采分点库菜单')
  assert.ok(!/发题/.test(block), '菜单不应出现「发题」：它是动作，应挂在题目上')
})

test('路由表登记「试卷库」栏目标题', () => {
  assert.match(APP, /\{ pattern: '#\/admin\/assignments'[^}]*title: '试卷库'/, '路由表应登记试卷库栏目标题')
  assert.ok(!/题库与发题/.test(QUESTIONS), '页面名称不应混入动作名（如「题库与发题」）')
})

/* ========================================================================== */
/* 题库列表：轻量，一行一题                                                     */
/* ========================================================================== */

test('题库列表按「一套试题（试卷）」组织，不再直接堆题目', () => {
  // 为什么：申论一套卷的给定资料共享；题目先成套建，再逐题附采分点
  assert.match(QUESTIONS, /listPapers\(/, '题库页应按试卷列表取数')
  assert.match(QUESTIONS, /createPaper\(/, '题库页应支持新建试卷')
  // 不再有「导入内置题库」按钮及内置题库数据：题目通过直接输入 / 上传文档 / 文档清洗 / 试卷内手工建题录入
  assert.ok(!/新建题目/.test(QUESTIONS), '题库列表不应再提供手工新建题目表单')
  assert.ok(!/导入内置题库|handleImportBuiltin|builtinImport|questionLibrary/.test(QUESTIONS), '题库页不应再保留内置题库导入入口及相关代码')
  assert.match(QUESTIONS, /AdminComposePanel/, '应保留「手动录入」中的题目与赋分要点入口')
  assert.match(QUESTIONS, /AdminCleanPanel/, '文档录入保留「文档清洗 → 标准包」唯一入口')
  assert.ok(!/AdminDocImportPanel/.test(QUESTIONS), '已移除与文档清洗重叠的「上传文档导入试卷」面板')
  for (const field of ['question_count', 'rubric_bound_count', 'published_class_count']) {
    assert.ok(QUESTIONS.includes(field), '试卷列表缺少统计字段 ' + field)
  }
})

test('题库列表提供进入试卷详情的入口', () => {
  assert.match(
    QUESTIONS,
    /onNavigate\('#\/admin\/papers\/' \+ \(paperId \|\| 'unfiled'\)\)/,
    '试卷列表缺少进入试卷详情入口'
  )
})

test('题库列表不再内嵌发题表单（发题已移到题目详情）', () => {
  assert.ok(
    !/createAssignment/.test(QUESTIONS),
    '题库列表不应再调用 createAssignment：发题属于题目详情'
  )
})

test('新建试卷成功后直接进入试卷详情', () => {
  assert.match(
    QUESTIONS,
    /onNavigate\('#\/admin\/papers\/' \+ newId\)/,
    '新建试卷后应进入试卷详情页'
  )
})

test('试卷详情页是「一套题」的管理台：资料、题目、采分点入口', () => {
  const PAPER = read('src/pages/admin/AdminPaperDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
  assert.match(PAPER, /getPaper\(/, '试卷详情应调用 paper.get')
  assert.match(PAPER, /updatePaper\(/, '试卷详情应支持编辑试卷 / 给定资料')
  assert.match(PAPER, /createQuestion\(/, '试卷详情应在试卷内添加题目')
  assert.match(PAPER, /material_text/, '试卷详情应展示给定资料原文')
  assert.match(PAPER, /导入采分点/, '每道题后面应有「导入采分点」入口')
  assert.match(PAPER, /#\/admin\/rubrics\/' \+ qid/, '导入采分点应带题目 id 跳采分点页')
  assert.match(PAPER, /#\/admin\/questions\/' \+ qid/, '应有进入题目详情发题的入口')
  assert.match(PAPER, /QUESTION_TYPE_LABEL/, '应展示题型')
  assert.match(PAPER, /const qid = idOf\(q\)/, '需要题目 id 用于跳转绑定')
})

test('试卷详情不接收材料在题目里：给定资料由试卷统一管理', () => {
  const PAPER = read('src/pages/admin/AdminPaperDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
  assert.ok(!/materialText: qForm|qForm\.materialText/.test(PAPER), '添加题目表单不应重复录入给定资料')
})

test('顺序是先录入题目，再提醒导入采分点（不在建题库前拦路）', () => {
  const PAPER = read('src/pages/admin/AdminPaperDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
  // 试卷页：有题目但未绑定采分点时，给出「下一步导入采分点」提醒与直达按钮
  assert.match(PAPER, /试卷库\/题目已就绪，下一步：导入本卷采分点/, '缺少录入题目后的采分点提醒')
  assert.match(PAPER, /unboundQuestions/, '应统计未绑定采分点的题目')

  // 题库页不再有内置题库导入入口；录入题目时不预绑采分点（入库后再提醒）
  assert.ok(
    !/handleImportBuiltin|导入内置题库|questionLibrary/.test(QUESTIONS),
    '题库页不应再有内置题库导入入口或数据引用'
  )
  assert.ok(
    !/importRubric/.test(QUESTIONS),
    '录入题目时不应顺带导入采分点：采分点是录完题目后再提醒、逐题附上'
  )
})

/* ========================================================================== */
/* 题目详情：一屏回答四个问题                                                   */
/* ========================================================================== */

test('详情页一次取回题目、采分点、发布明细', () => {
  assert.match(DETAIL, /getQuestion\(questionId\)/, '缺少 question.get 调用')
  assert.match(DETAIL, /data\.rubric/, '未使用返回的采分点')
  assert.match(DETAIL, /data\.publications/, '未使用返回的发布明细')
})

test('详情页四个区块齐全：内容 / 采分点 / 发布 / 已发布列表', () => {
  assert.match(DETAIL, /题干/, '缺少题干展示')
  assert.match(DETAIL, /绑定的采分点/, '缺少采分点区块')
  assert.match(DETAIL, /提交数/, '已发布列表缺少提交数')
})

test('详情页展示采分点规则全文，便于核对题与标准是否对得上', () => {
  assert.match(DETAIL, /rubric\.rules/, '未展示规则列表')
  assert.match(DETAIL, /rule\.criterion/, '未展示判据文本')
  assert.match(DETAIL, /与题目满分一致/, '未提示满分是否闭合')
})

test('已发布班级从下拉框排除（避免重复发布被后端拦下）', () => {
  assert.match(DETAIL, /publishedClassIds/, '未排除已发布班级')
  assert.match(DETAIL, /availableClasses/, '缺少可选班级计算')
})

/* ========================================================================== */
/* 采分点库：独立，但告知影响面                                                  */
/* ========================================================================== */

test('采分点列表显示被引用数（决定能不能改它）', () => {
  assert.match(RUBRICS, /道题/, '引用数缺少可读单位')
})

test('后端统计被引用数，而不是让前端聚合', () => {
  const i = API.indexOf('async function handleRubricList')
  const body = API.slice(i, i + 2500)
  assert.match(body, /referenced_question_count/, '后端未计算被引用数')
  assert.match(body, /query\('questions'/, '后端未查询题目表')
})

test('后端统计每题的发布班级数与提交数（草稿不计入）', () => {
  const i = API.indexOf('async function buildQuestionStats')
  assert.ok(i > 0, '缺少 buildQuestionStats')

  const body = API.slice(i, i + 2600)
  assert.match(body, /published_class_count/, '缺少发班数统计')
  assert.match(body, /submission_count/, '缺少提交数统计')
  assert.match(
    body,
    /SUBMISSION_STATE\.DRAFT\) continue/,
    '草稿必须排除：学员还没交，统计进去会虚高'
  )
})

test('question.get 返回发布明细时会带上班级名与提交数', () => {
  const i = API.indexOf('async function handleQuestionGet')
  const body = API.slice(i, i + 4000)
  assert.match(body, /class_name/, '发布明细缺少班级名')
  assert.match(body, /submission_count/, '发布明细缺少提交数')
  assert.match(body, /publications/, '未返回 publications')
})

test('学员调用 question.get 时不返回采分点规则与发布明细', () => {
  const i = API.indexOf('async function handleQuestionGet')
  const body = API.slice(i, i + 4000)
  assert.match(body, /rubric: isStudent \? null : rubric/, '学员不应拿到采分点规则全文')
  assert.match(body, /const isStudent = ctx\.role === ROLES\.STUDENT/, '缺少学员判定')
})

/* ========================================================================== */
/* 按一套试题管理：试卷 → 题目 → 逐题导入采分点                                  */
/* ========================================================================== */

test('后端注册 paper.list / get / create / update 四个试卷接口', () => {
  for (const action of ['paper.list', 'paper.get', 'paper.create', 'paper.update']) {
    assert.ok(API.includes(`'${action}'`), '缺少接口注册：' + action)
  }
  assert.match(API, /async function handlePaperList/, '缺少 paper.list 实现')
  assert.match(API, /async function handlePaperCreate/, '缺少 paper.create 实现')
  assert.match(API, /async function handlePaperGet/, '缺少 paper.get 实现')
  assert.match(API, /async function handlePaperUpdate/, '缺少 paper.update 实现')
})

test('question.create 必须归属一套试卷（先成套建题）', () => {
  const i = API.indexOf('async function handleQuestionCreate')
  const body = API.slice(i, i + 1200)
  assert.match(body, /payload\.paper_id/, '应读取 paper_id')
  assert.match(body, /PAPER_REQUIRED/, '缺少「必须归属试卷」校验')
  assert.match(body, /PAPER_NOT_FOUND/, '缺少试卷不存在校验')
  assert.match(body, /paper_id: paperId/, '落库应写入 paper_id 关联试卷')
  assert.match(API, /eq\('data->>paper_id'/, '应按 paper_id 查询题目')
})

test('assignment.create 发布前强制题目已绑定采分点', () => {
  const i = API.indexOf('async function handleAssignmentCreate')
  const body = API.slice(i, i + 4200)
  assert.match(body, /RUBRIC_NOT_BOUND/, '缺少「未绑定采分点不可发布」校验')
  assert.match(body, /RUBRIC_NOT_FOUND/, '缺少绑定版本存在性校验')
  assert.match(API, /async function handlePaperAssignmentCreate\(payload, actor, role, paperId\)/, '新增按试卷维度整套发布')
  assert.match(API, /PAPER_PENDING_QUESTIONS/, '整套发布前检查待修改草稿题')
  assert.match(API, /PAPER_NOT_READY/, '整套发布前整体校验题目采分点就绪')
})

test('采分点管理顶部页签切换（Ant Design Tabs）：可复用 / 不可复用 / 标准类目', () => {
  assert.match(RUBRICS, /import \{[^}]*\bTabs\b[^}]*\} from 'antd'/, '顶部页签应使用 antd Tabs（可与其他组件合并 import）')
  assert.match(RUBRICS, /<Tabs\s+className="page-tabs"\s+activeKey=\{tab\}\s+onChange=\{setTab\}/, '页签受控于 tab 状态')
  assert.match(RUBRICS, /title="可复用采分点（题型模板）"/, '可复用页签应带完整说明')
  assert.match(RUBRICS, />\s*可复用\s*</, '页签标题应为「可复用」')
  assert.match(RUBRICS, /title="不可复用采分点（逐题绑定题目）"/, '不可复用页签应带完整说明')
  assert.match(RUBRICS, />\s*不可复用\s*</, '页签标题应为「不可复用」')
  assert.match(RUBRICS, /title="标准类目（题目 × 评分标准）"/, '标准类目页签应带完整说明')
  assert.match(RUBRICS, />\s*标准类目\s*</, '页签标题应为「标准类目」')
  assert.ok(!/一、可复用采分点（题型模板）|二、不可复用采分点（逐题绑定题目）|三、标准类目（题目 × 评分标准）<\/button>/.test(RUBRICS), '旧的长按钮标题应已替换为页签')
  assert.match(RUBRICS, /tab === 'reusable'/, '应区分可复用层渲染')
  assert.match(RUBRICS, /tab === 'nonreusable'/, '应区分不可复用层渲染')
  assert.match(RUBRICS, /QUESTION_REQUIRED/, '不可复用采分点必须绑定到一道题')
  assert.match(RUBRICS, /updateQuestion\(targetQuestionId/, '生成后应绑定到选中的题目')
  assert.match(RUBRICS, /rubricTemplates/, '可复用层应来自题型模板数据')
})

test('学员通道返回作业时带上试卷的给定资料', () => {
  const SERVER = read('functions/student-api/kernel.js') + '\n' + read('functions/student-api/actions.js') + '\n' + tree('functions/student-api/actions') + '\n' + read('functions/student-api/server.js')
  assert.match(SERVER, /attachPaperMaterial/, '缺少试卷资料补全')
  assert.match(SERVER, /loadPaperRow/, '缺少试卷读取')
  assert.match(SERVER, /tableOf\('papers'\)/, '学员通道未查询试卷表')
})

test('路由按需加载：全部页面用 React.lazy 动态分包，Suspense 加载态 + 加载失败边界，不再静态引入进首包', () => {
  const app = read('src/App.jsx')
  assert.match(app, /import React, \{ Suspense, lazy, useCallback, useEffect, useMemo, useState \} from 'react'/, '引入 Suspense 与 lazy')
  assert.match(app, /function lazyPage\(loader\) \{/, '提供 lazyPage 包装函数')
  assert.match(app, /handleDynamicImportFailure\(error, typeof window !== 'undefined' \? window : undefined\)/, '懒加载失败走旧分包刷新兜底')
  const pageFiles = [
    'pages/student/StudentAssignments.jsx', 'pages/student/StudentPaperDetail.jsx', 'pages/student/StudentSubmit.jsx',
    'pages/student/StudentReports.jsx', 'pages/student/StudentLogin.jsx',
    'pages/teacher/TeacherQueue.jsx', 'pages/teacher/TeacherReview.jsx', 'pages/teacher/TeacherPaperReview.jsx',
    'pages/admin/AdminClasses.jsx', 'pages/admin/AdminAssignments.jsx', 'pages/admin/AdminPaperDetail.jsx',
    'pages/admin/AdminQuestionDetail.jsx', 'pages/admin/AdminRubrics.jsx', 'pages/admin/AdminStats.jsx',
    'pages/admin/AdminOps.jsx', 'pages/admin/AdminReports.jsx', 'pages/admin/AdminSettings.jsx',
    'pages/ReportView.jsx', 'pages/AccountPage.jsx', 'pages/AiGradePage.jsx'
  ]
  for (const rel of pageFiles) {
    assert.ok(app.includes("lazyPage(() => import('./" + rel + "'))"), '页面应按路由懒加载：' + rel)
  }
  assert.ok(!/^import .* from '\.\/pages\//m.test(app), '不再静态 import 任何页面（首包不含业务页代码）')
  assert.match(app, /class PageLoadBoundary extends React\.Component/, '页面分包加载失败时有错误边界')
  assert.match(app, /static getDerivedStateFromError\(error\)/, '错误边界捕获懒加载失败')
  assert.match(app, /页面加载失败/, '错误边界展示明确原因')
  assert.match(app, /刷新页面/, '错误边界提供手动刷新入口')
  assert.match(app, /function SuspendedPage\(\{ component: Component, \.\.\.props \}\)/, '统一页面包裹组件')
  assert.match(app, /<Suspense fallback=\{<div[^>]*><LoadingBlock message="正在加载页面…" \/><\/div>\}>/, 'Suspense 加载态使用 LoadingBlock')
  assert.match(app, /component=\{PublicPage\}/, '公开路由（学员登录）走懒加载包裹')
  assert.match(app, /component=\{StudentPage\}/, '学员区路由走懒加载包裹')
  const suspendedUsages = app.match(/<SuspendedPage/g) || []
  assert.ok(suspendedUsages.length >= 4, '公开/学员/任意角色/普通角色页面都走 Suspense 包裹（实际 ' + suspendedUsages.length + ' 处）')
  assert.match(read('src/main.jsx'), /vite:preloadError/, '部署更新旧分包失效时仍监听预加载错误自动刷新')
})
