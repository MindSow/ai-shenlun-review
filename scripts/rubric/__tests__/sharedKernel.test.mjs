import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const exists = (rel) => fs.existsSync(path.join(ROOT, rel))

function walk(rel) {
  const out = []
  const base = path.join(ROOT, rel)
  const visit = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) visit(full)
      else out.push(path.relative(base, full).split(path.sep).join('/'))
    }
  }
  visit(base)
  return out
}

const API_ONLY = ['grading', 'report', 'review', 'rubric', 'paper', 'config.js', 'model/modelRegistry.js', 'model/routing.js', 'model/ping.js', 'imaging/ocrText.js']
const STUDENT_ONLY = ['model/vision.js', 'imaging/paperOrientation.js', 'imaging/paperAutoAssign.js', 'imaging/paperQuality.js']
/** 仅测试/契约校验使用、运行时不需要的内核文件：不复制进函数包（与 scripts/sync-shared.mjs 的 RUNTIME_SKIP 一致） */
const RUNTIME_SKIP_API = ['contracts/actionSchema.js', 'report/radarSpec.js']
const RUNTIME_SKIP_STUDENT = ['contracts/actionSchema.js', 'submission/state.js']
const matchPrefix = (rel, list) => list.some((p) => rel === p || rel.startsWith(p + '/'))

test('共享内核与契约单一来源：shared 同步两端副本与前端生成物，重复副本已清零', () => {
  for (const rel of walk('shared/backend')) {
    const canonical = read('shared/backend/' + rel)
    const inApi = matchPrefix(rel, API_ONLY)
    const inStudent = matchPrefix(rel, STUDENT_ONLY)
    const skipApi = matchPrefix(rel, RUNTIME_SKIP_API)
    const skipStudent = matchPrefix(rel, RUNTIME_SKIP_STUDENT)
    if (!inStudent && !skipApi) {
      assert.equal(read('functions/api/lib/shared/backend/' + rel), canonical, 'api 共享副本不一致：' + rel)
    } else {
      assert.ok(!exists('functions/api/lib/shared/backend/' + rel), 'api 不应打包 student-only/运行时不需要的内核：' + rel)
    }
    if (!inApi && !skipStudent) {
      assert.equal(read('functions/student-api/lib/shared/backend/' + rel), canonical, 'student-api 共享副本不一致：' + rel)
    } else {
      assert.ok(!exists('functions/student-api/lib/shared/backend/' + rel), 'student-api 不应打包 api-only/运行时不需要的内核：' + rel)
    }
  }
  // 运行时契约只保留 api 状态机所需的 submission.json；actions/errorCodes 等仅测试直接读 shared/ 源
  assert.equal(read('functions/api/lib/shared/contracts/submission.json'), read('shared/contracts/submission.json'), 'api 契约副本一致：submission.json')
  for (const name of ['errorCodes.json', 'actions.json']) {
    assert.ok(!exists('functions/api/lib/shared/contracts/' + name), 'api 不打包运行时用不到的契约：' + name)
  }
  for (const name of ['submission.json', 'errorCodes.json', 'actions.json']) {
    assert.ok(!exists('functions/student-api/lib/shared/contracts/' + name), 'student-api 不打包运行时用不到的契约：' + name)
  }
  // 前端只生成实际引用的共享产物（状态机 submission.js 与雷达规格 radarSpec.js）
  for (const rel of ['submission.js', 'report/radarSpec.js']) {
    const front = read('src/lib/shared/' + rel)
    assert.match(front, /AUTO-GENERATED from shared\//, rel + ' 应标注生成来源')
    assert.ok(!/module\.exports/.test(front), rel + ' 不得残留 CJS 导出')
  }
  for (const rel of ['actions.js', 'errorCodes.js', 'model/chat.js']) {
    assert.ok(!exists('src/lib/shared/' + rel), '前端不生成运行时用不到的共享产物：' + rel)
  }
  assert.match(read('src/lib/shared/submission.js'), /"queued_initial": "待初批"/)
  // 类目表/工具文档只保留唯一来源或本地归档，云端包不再带重复副本
  assert.ok(exists('shared/backend/paper/shenlunTaxonomy.json'))
  assert.ok(!exists('functions/api/lib/shenlunTaxonomy.json'), '旧类目表副本已清理')
  assert.ok(!exists('src/data/shenlunTaxonomy.json'), '前端类目表副本已清理')
  assert.match(read('src/features/rubric/taxonomy.js'), /shared\/backend\/paper\/shenlunTaxonomy\.json/, '前端直接引用唯一类目表')
  assert.ok(!exists('系统重构规划.md') && !exists('整卷提交切分方案-v2.md') && !exists('后端图像处理能力模块设计.md'), '规划/设计文档已归档到本地')
  // 共享副本与生成物按运行时白名单裁剪（sync-shared 幂等由副本比对保证，不在并行测试中重跑脚本）
  assert.match(read('scripts/sync-shared.mjs'), /const RUNTIME_SKIP = \{/, '同步脚本声明运行时跳过的内核文件')
  assert.match(read('scripts/sync-shared.mjs'), /const CONTRACT_FILES_FOR = \{ api: \['submission\.json'\], student: \[\] \}/, '同步脚本按函数只复制运行时需要的契约')
  assert.ok(!/writeGeneratedFrontendActions/.test(read('scripts/sync-shared.mjs')), '前端不再生成用不到的 actions.js')
})

test('逐 action 契约齐备：注册表与 actions.json 一一对应，字段/通道/域合法，校验器同口径', () => {
  const manifest = JSON.parse(read('shared/contracts/actions.json'))
  assert.equal(manifest.version, 1)
  const idx = read('functions/api/index.js')
  const start = idx.indexOf('const HANDLERS = Object.freeze({')
  const end = idx.indexOf('\n})', start)
  const apiActions = [...idx.slice(start, end).matchAll(/\n\s{2}(?:'([^']+)'|([A-Za-z0-9_]+)):\s*[A-Za-z0-9_]+/g)].map((m) => m[1] || m[2])
  const srv = read('functions/student-api/server.js')
  const sA = srv.indexOf('const ACTIONS = {')
  const sE = srv.indexOf('\n}', sA)
  const studentActions = [...srv.slice(sA, sE).matchAll(/'([^']+)':\s*\{\s*handler:/g)].map((m) => m[1])
  assert.ok(apiActions.length >= 60 && studentActions.length >= 20)
  const registered = new Set([...apiActions, ...studentActions])
  const contracted = new Set(Object.keys(manifest.actions))
  assert.deepEqual([...registered].filter((a) => !contracted.has(a)), [], '已注册但缺契约')
  assert.deepEqual([...contracted].filter((a) => !registered.has(a)), [], '契约多余 action')
  for (const action of registered) {
    const c = manifest.actions[action]
    assert.ok(manifest.error_domains[c.domain], action + ' domain 不在 error_domains')
    const expected = [apiActions.includes(action) ? 'api' : null, studentActions.includes(action) ? 'student' : null].filter(Boolean).sort()
    assert.deepEqual(c.channels.slice().sort(), expected, action + ' channels 与注册表不一致')
    const req = c.request || {}
    assert.ok(Array.isArray(req.required) && Array.isArray(req.optional))
    for (const field of Object.keys(req.limits || {})) {
      assert.ok(Number(req.limits[field]) > 0, action + ' limits.' + field)
      assert.ok(req.required.includes(field) || req.optional.includes(field), action + ' limits 字段未在入参中')
    }
    for (const field of Object.keys(req.enums || {})) assert.ok(Array.isArray(req.enums[field]) && req.enums[field].length > 0)
    assert.equal(c.response.envelope, 'ok|fail')
    assert.ok(c.error_domains.includes('common') && c.error_domains.includes(c.domain))
  }
  assert.deepEqual(manifest.actions.transition.request.required, ['submission_id', 'to'])
  assert.deepEqual(manifest.actions['question.get'].request.any_of_required, ['question_id', 'question_record_id'])
  assert.equal(manifest.actions['student.login'].anonymous, true)
  assert.equal(manifest.actions['submission.answer.set'].request.limits.answer_text, 60000)
  // 校验器（共享后端实现）与契约同口径
  const lib = require(path.join(ROOT, 'shared/backend/contracts/actionSchema.js'))
  assert.equal(lib.CONTRACT_VERSION, 1)
  assert.equal(lib.getActionContract('not.exists'), null)
  assert.equal(lib.validateActionRequest('transition', { submission_id: 's1', to: 'draft' }).ok, true)
  const missing = lib.validateActionRequest('transition', { submission_id: 's1' })
  assert.equal(missing.code, 'BAD_ARGUMENT')
  assert.deepEqual(missing.detail.missing, ['to'])
  assert.equal(lib.validateActionRequest('question.get', {}).ok, false)
  assert.equal(lib.validateActionRequest('submission.answer.set', { submission_id: 's1', answer_text: '字'.repeat(60001) }).code, 'BAD_ARGUMENT')
  assert.equal(lib.validateActionRequest('student.setStatus', { student_id: 's1', status: 'paused' }).detail.field, 'status')
  assert.equal(lib.validateActionRequest('nope.action', {}).code, 'UNKNOWN_ACTION')
})

test('两个云函数入口可加载并响应，入口 ≤300 行且只保留装配/路由/外壳', async () => {
  assert.ok(read('functions/api/index.js').split('\n').length <= 300)
  assert.ok(read('functions/student-api/server.js').split('\n').length <= 300)
  assert.ok(!/async function handle[A-Z]/.test(read('functions/api/index.js')), '入口不得内嵌 handler')
  assert.ok(!/async function action[A-Z]/.test(read('functions/student-api/server.js')), '入口不得内嵌 action')
  assert.match(read('functions/api/index.js'), /const runtime = require\('\.\/kernel'\)/)
  assert.match(read('functions/api/index.js'), /exports\.main = main/)
  assert.ok(!exists('functions/api/runtime.js'), 'runtime 命名被平台保留，内核文件为 kernel.js')
  // 进程内桩 SDK/http 真实加载两端入口并调用 action
  const Module = require('node:module')
  const orig = Module._load
  const fakeServer = { listen() { return this }, close() {}, on() { return this } }
  const chain = () => {
    const target = { then(resolve) { resolve({ data: [], error: null }) } }
    return new Proxy(target, { get(t, p) { return p in t ? t[p] : () => chain() } })
  }
  Module._load = function (request) {
    if (request === '@cloudbase/node-sdk') {
      return { init: () => ({ auth: () => ({ getUserInfo: () => ({ uid: 'u_admin' }) }), rdb: () => ({ from: () => chain() }) }), SYMBOL_CURRENT_ENV: 'x' }
    }
    if (request === 'node:http') return Object.assign({}, orig.apply(this, arguments), { createServer: () => fakeServer })
    return orig.apply(this, arguments)
  }
  try {
    for (const rel of ['functions/api/kernel.js', 'functions/api/index.js', 'functions/student-api/kernel.js', 'functions/student-api/actions.js', 'functions/student-api/server.js']) {
      const full = require.resolve(path.join(ROOT, rel))
      delete require.cache[full]
    }
    const api = require(path.join(ROOT, 'functions/api/index.js'))
    const unknown = await api.main({ action: 'not.exists' })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.code, 'UNKNOWN_ACTION')
    assert.equal((await api.main({ action: '' })).code, 'BAD_ARGUMENT')
    const health = await api.main({ action: 'health' })
    assert.equal(typeof health.ok, 'boolean')
    // 学员 HTTP 入口加载不抛错（服务监听被桩替换）
    require(path.join(ROOT, 'functions/student-api/server.js'))
  } finally {
    Module._load = orig
  }
  // 旧薄适配路径已移除，只保留重构后的直接引用
  assert.deepEqual(fs.readdirSync(path.join(ROOT, 'functions/api/lib')).filter((f) => f.endsWith('.js')), [])
  assert.deepEqual(fs.readdirSync(path.join(ROOT, 'functions/student-api/lib')).filter((f) => f.endsWith('.js')), [])
  assert.deepEqual(fs.readdirSync(path.join(ROOT, 'src/lib')).filter((f) => f.endsWith('.js')).sort(), ['api.js', 'constants.js', 'navOrder.js', 'ruleCode.js', 'saveAsImage.js', 'ses.js', 'staleChunk.js', 'studentPaperView.js', 'uiFeedback.js'])
})

test('后端装配：8 组 handler 按依赖顺序注入、模块依赖完整，kernel 不反向依赖', () => {
  const idx = read('functions/api/index.js')
  const order = [...idx.matchAll(/require\('\.\/handlers\/(\w+)'\)\.create\w+Handlers\(\{ \.\.\.runtimeDeps \}\)/g)].map((m) => m[1])
  assert.deepEqual(order, ['model', 'rubric', 'paper', 'admin', 'report', 'grading', 'ops', 'submission'])
  assert.match(idx, /const runtimeDeps = \{ \.\.\.runtime \}/)
  assert.equal((idx.match(/Object\.assign\(runtimeDeps, \w+Handlers\)/g) || []).length, 8)
  const rt = read('functions/api/kernel.js')
  const exportAt = rt.lastIndexOf('module.exports = {')
  const available = new Set(rt.slice(exportAt).split('{')[1].split('}')[0].split(',').map((x) => x.trim()).filter(Boolean))
  assert.ok(available.size >= 100, 'kernel 应导出核心依赖')
  assert.ok(!/require\('\.\/handlers|require\('\.\/index/.test(rt), 'kernel 不反向依赖入口或 handlers')
  for (const fn of ['query', 'queryAll', 'insertRow', 'patchData', 'writeAudit', 'requireStaffRole', 'requireStudent', 'resolveActor', 'visibleClassIdsFor', 'applyTransition']) {
    assert.ok(new RegExp('(?:async )?function ' + fn + '\\(').test(rt), 'kernel 缺少 ' + fn)
  }
  const files = fs.readdirSync(path.join(ROOT, 'functions/api/handlers')).filter((f) => f.endsWith('.js'))
  assert.equal(files.length, 8)
  for (const group of order) {
    const file = group + '.js'
    const mod = read('functions/api/handlers/' + file)
    // 允许的仅限函数内懒加载的重型 OCR 库（../lib/ocr），不得直连 DB/SDK/shared 内核
    const reqs = [...mod.matchAll(/require\('([^']+)'\)/g)].map(function (m) { return m[1] })
    assert.deepEqual(reqs.filter(function (r) { return !r.startsWith('../lib/ocr') }), [], file + ' handler 组不得直接 require（仅允许懒加载 OCR 库）')
    for (const r of reqs) assert.ok(fs.existsSync(path.join(ROOT, 'functions/api/handlers', r)) || fs.existsSync(path.join(ROOT, 'functions/api/handlers', r + '.js')) || fs.existsSync(path.join(ROOT, 'functions/api/handlers', r, 'index.js')), file + ' 懒加载路径不存在：' + r)
    // rdb/tableOf 等由 kernel 注入（在 deps 清单中），这里只禁止直接 require SDK 或内部共享副本
    assert.ok(!/require\('@cloudbase|require\('cloudbase|require\('\.\.\/lib\/shared|require\('\.\/lib\/shared/.test(mod), file + ' 不得直接 require DB/SDK/共享副本')
    assert.ok(!/cloudbase\.init\(/.test(mod), file + ' 不得初始化 SDK')
    const factoryStart = mod.indexOf('function create')
    assert.ok(factoryStart > 0)
    const body = mod.slice(factoryStart)
    const depBlock = body.slice(body.indexOf('const {'), body.indexOf('} = deps || {}'))
    const deps = new Set([...depBlock.matchAll(/^\s{4}([A-Za-z0-9_$]+),?$/gm)].map((m) => m[1]))
    const missing = [...deps].filter((d) => !available.has(d))
    assert.deepEqual(missing, [], file + ' 依赖没有来源：' + missing.join(','))
    const retAt = body.lastIndexOf('\n  return {\n')
    assert.ok(retAt > 0)
    const retEnd = body.lastIndexOf('\n  }\n}')
    assert.ok(retEnd > retAt)
    for (const name of body.slice(retAt + 12, retEnd).split('\n').map((x) => x.trim().replace(/,$/, '')).filter(Boolean)) available.add(name)
  }
})

test('共享内核关键行为：状态机/统一信封/雷达规格/类目一致（前后端同源）', () => {
  const state = require(path.join(ROOT, 'shared/backend/submission/state.js'))
  assert.equal(state.canTransition('draft', 'queued_initial'), true)
  assert.equal(state.canTransition('read', 'draft'), false)
  assert.equal(state.hasReport('reporting'), true)
  assert.equal(state.hasReport('draft'), false)
  assert.equal(state.SUBMISSION_STATE_LABEL.draft, '草稿')
  const env = require(path.join(ROOT, 'shared/backend/envelope.js'))
  assert.deepEqual(env.ok({ a: 1 }), { ok: true, data: { a: 1 } })
  const f = env.fail('BAD_ARGUMENT', '缺参数', { field: 'x' })
  assert.equal(f.ok, false)
  assert.equal(f.code, 'BAD_ARGUMENT')
  const fromErr = env.failFromError(Object.assign(new Error('非法迁移'), { code: 'ILLEGAL_TRANSITION' }), 'INTERNAL_ERROR', '兜底')
  assert.equal(fromErr.code, 'ILLEGAL_TRANSITION')
  const radar = require(path.join(ROOT, 'shared/backend/report/radarSpec.js'))
  assert.equal(typeof radar.buildRadarSpec, 'function')
  const schema = require(path.join(ROOT, 'shared/backend/rubric/schema.js'))
  assert.equal(typeof schema.validateRubricDocument, 'function')
  const tax = JSON.parse(read('shared/backend/paper/shenlunTaxonomy.json'))
  assert.ok(tax && typeof tax === 'object')
  // 后端共享模块不得依赖网络 SDK/云函数内部路径
  for (const rel of walk('shared/backend').filter((x) => x.endsWith('.js'))) {
    const src = read('shared/backend/' + rel)
    assert.ok(!/require\('@cloudbase|require\('node:http|require\('cloudbase|require\('\.\.\/\.\.\/functions/.test(src), '共享内核不得依赖 SDK/云函数：' + rel)
  }
})

test('前端 features 展示组件分层：展示模块不请求数据，页面从领域入口拼装（旧兼容出口已移除）', () => {
  const dirs = ['imaging', 'paper', 'report', 'review', 'rubric', 'submission', 'grading', 'admin']
  for (const d of dirs) {
    assert.ok(exists('src/features/' + d + '/index.js'), 'features/' + d + ' 应有入口')
  }
  const views = [
    'src/features/grading/gradingPresentation.jsx',
    'src/features/review/teacherReviewPresentation.js',
    'src/features/report/reportViewPresentation.js',
    'src/features/report/gradeReportView.js',
    'src/features/report/paperReportsView.jsx',
    'src/features/rubric/rubricBuilderView.js',
    'src/features/paper/paperCleanView.js',
    'src/features/admin/adminPaperView.js',
    'src/features/admin/adminReportsView.jsx',
    'src/features/admin/adminSettingsView.js'
  ]
  for (const rel of views) {
    assert.ok(exists(rel), rel + ' 应存在')
    const src = read(rel)
    assert.ok(!/from ['"][^'"]*lib\/api\.js|fetch\(|axios/.test(src), rel + ' 展示层不得直接请求数据')
    assert.match(src, /export \{/, rel + ' 应导出展示内容')
  }
  const pageMap = [
    ['src/pages/AiGradePage.jsx', '../features/grading/gradingPresentation.jsx'],
    ['src/pages/teacher/TeacherReview.jsx', '../../features/review/teacherReviewPresentation.js'],
    ['src/pages/ReportView.jsx', '../features/report/reportViewPresentation.js'],
    ['src/pages/admin/AdminCleanPanel.jsx', '../../features/paper/paperCleanView.js'],
    ['src/pages/admin/AdminReports.jsx', '../../features/admin/adminReportsView.jsx'],
    ['src/pages/admin/AdminSettings.jsx', '../../features/admin/adminSettingsView.js'],
    ['src/pages/admin/AdminPaperDetail.jsx', '../../features/admin/adminPaperView.js']
  ]
  for (const [page, imp] of pageMap) assert.ok(read(page).includes(imp), page + ' 应从 features 领域路径引入展示层')
  assert.ok(read('src/components/PaperReports.jsx').split('\n').length < 80, 'PaperReports 外壳保持薄化')
  for (const rel of ['report', 'taxonomy', 'paperSubmissionView', 'answerImage', 'pageImages', 'reportExport']) {
    assert.ok(!exists('src/lib/' + rel + '.js'), '旧兼容出口 src/lib/' + rel + '.js 已移除')
  }
})

test('文档与代码不漂移：坑账连续、契约表齐备、入口行数一致', () => {
  // HANDOFF.md 是本地交接文档（Git 仓库按需保留、不随云端包与公共克隆分发）；缺失时跳过文档断言
  if (!exists('HANDOFF.md')) return
  const h = read('HANDOFF.md')
  const rows = [...h.matchAll(/^\| (\d+) \| /gm)].map((m) => Number(m[1]))
  const max = Math.max(...rows)
  assert.ok(max >= 12)
  for (let i = 1; i <= max; i += 1) assert.ok(rows.includes(i), '坑账缺号 #' + i)
  assert.match(h, /RESERVED_PATH/)
  assert.match(h, /4\s?MiB/)
  for (const rel of ['shared/contracts/submission.json', 'shared/contracts/errorCodes.json', 'shared/contracts/actions.json', 'shared/backend/contracts/actionSchema.js']) {
    assert.ok(h.includes(rel), '契约表应列出 ' + rel)
  }
  const apiLines = read('functions/api/index.js').split('\n').length
  const studentLines = read('functions/student-api/server.js').split('\n').length
  assert.ok(h.includes('**' + apiLines + ' 行**') || h.includes(apiLines + ' 行'), 'HANDOFF 应记录 api 入口行数 ' + apiLines)
  assert.ok(h.includes('**' + studentLines + ' 行**') || h.includes(studentLines + ' 行'), 'HANDOFF 应记录学员入口行数 ' + studentLines)
})
