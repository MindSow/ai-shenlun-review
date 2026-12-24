import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const API_INDEX = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js')
const OPS_SRC = read('functions/api/handlers/ops.js')
const CLIENT_API = read('src/lib/api.js')
const OPS_PAGE = read('src/pages/admin/AdminOps.jsx')
const APP = read('src/App.jsx')
const SHELL = read('src/components/AppShell.jsx')

function opsHandlerBody() {
  const start = OPS_SRC.indexOf('async function handleOpsStatus')
  const end = OPS_SRC.indexOf('async function countAdmins', start)
  assert.ok(start > 0 && end > start, '找不到 handleOpsStatus 或其后边界')
  return OPS_SRC.slice(start, end)
}

test('ops.status 端点：已注册、仅管理员、只读（不写库、不重放写操作）', () => {
  assert.match(API_INDEX, /'ops\.status':\s*handleOpsStatus/, 'HANDLERS 缺少 ops.status')
  const body = opsHandlerBody()
  assert.match(body, /await requireAdmin\(\)/, '运行状态接口必须仅管理员可用')
  assert.ok(!/insertRow|updateRow|patchData|writeAudit|writeAudit\s*\(/.test(body), '运行状态接口不得写库')
  assert.ok(!/resolveAiApiKey|process\.env\./.test(body), '运行状态接口不得读取或返回密钥')
  assert.match(body, /OPS_TABLES/, '应逐表统计行数')
  assert.match(body, /query\('audit_logs'/, '应读取最近写入审计')
  assert.match(body, /order\('created_at', \{ ascending: false \}\)\.limit\(30\)/, '审计取最新 30 条')
  assert.match(body, /query\('ai_usage'/, '应读取最近 AI 调用')
  assert.match(body, /QUESTION_RUBRIC_UNBOUND/, '应提示未绑定采分点的题')
  assert.match(body, /QUESTION_PAPER_NOT_FOUND/, '应提示孤题')
  assert.match(body, /PAPER_NO_QUESTIONS/, '应提示空试卷')
  assert.match(body, /table_errors/, '单表读取失败应单独列出而不是掩盖')
})

test('ops.status 覆盖关键表：试卷/题目/采分点/提交/审计/AI/班级/学员', () => {
  const start = OPS_SRC.indexOf('const OPS_TABLES')
  assert.ok(start > 0, '缺少 OPS_TABLES 定义')
  const end = OPS_SRC.indexOf('])', start)
  const list = OPS_SRC.slice(start, end)
  for (const table of ['papers', 'questions', 'rubrics', 'assignments', 'submissions', 'reviews', 'classes', 'students', 'users', 'audit_logs', 'ai_usage']) {
    assert.ok(list.includes("'" + table + "'"), 'OPS_TABLES 缺少 ' + table)
  }
})

test('前端接入：api.opsStatus + 运行状态页路由 + 管理员菜单入口', () => {
  assert.match(CLIENT_API, /export const opsStatus = \(\) => callRaw\('ops\.status'/)
  assert.match(CLIENT_API, /timeoutMs: 40000/)

  assert.match(APP, /const AdminOps = lazyPage\(\(\) => import\('\.\/pages\/admin\/AdminOps\.jsx'\)\)/, '运行状态页按路由懒加载')
  assert.match(
    APP,
    /pattern: '#\/admin\/ops', name: 'admin\.ops', component: AdminOps, roles: \[ROLES\.ADMIN\], nav: true/
  )
  const m = SHELL.match(/\[ROLES\.ADMIN\]:\s*\[([\s\S]*?)\]/)
  assert.ok(m, '找不到管理员菜单定义')
  assert.match(m[1], /hash: '#\/admin\/ops', label: '运行状态'/, '管理员菜单缺少「运行状态」入口')
})

test('运行状态页：只读展示，包含服务/行数/审计/AI/一致性提醒与自动刷新', () => {
  assert.match(OPS_PAGE, /opsStatus\(\)/, '页面必须调用 ops\.status')
  assert.match(OPS_PAGE, /一、服务与数据库/)
  assert.match(OPS_PAGE, /二、最近写入审计（audit_logs 最新 30 条）/)
  assert.match(OPS_PAGE, /三、最近 AI 调用（ai_usage 最新 15 条）/)
  assert.match(OPS_PAGE, /四、数据一致性提醒/)
  assert.match(OPS_PAGE, /自动刷新（10 秒）/)
  assert.match(OPS_PAGE, /TABLE_LABELS/, '应展示各表中文标签')
  assert.match(OPS_PAGE, /AUDIT_LABELS/, '审计操作应显示中文名')
  assert.match(OPS_PAGE, /本次|刚点完|没有新记录/, '应给开发者「没看到新记录=没落库」的判断提示')
  // 只读：页面不得直接调用任何写 API
  assert.ok(
    !/createPaper|createQuestion|updateQuestion|createAssignment|importRubric|reviewSave|setUserRole/.test(OPS_PAGE),
    '运行状态页不得发起写操作'
  )
  assert.ok(!/insertRow|updateRow|patchData/.test(OPS_PAGE))
})
