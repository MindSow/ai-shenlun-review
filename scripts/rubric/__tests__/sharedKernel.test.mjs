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

// 清单单一来源：与 scripts/sync-shared.mjs 共用同一份（不再各写一份，避免改一份忘一份）
import { LISTS } from '../../sync-shared.mjs'
import { tree, fnSource } from './_helpers/source.mjs'
const API_ONLY = LISTS.API_ONLY_PREFIXES
const STUDENT_ONLY = LISTS.STUDENT_ONLY_PREFIXES
const RUNTIME_SKIP_API = LISTS.RUNTIME_SKIP.api
const RUNTIME_SKIP_STUDENT = LISTS.RUNTIME_SKIP.student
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
    // 清掉 functions/ 下全部 require 缓存（拆分子文件后，子文件 require 的 kernel 也要清，否则会缓存旧 kernel）
    for (const rel of ['functions/api/kernel.js', 'functions/api/index.js', 'functions/student-api/kernel.js', 'functions/student-api/actions.js', 'functions/student-api/server.js']) {
      const full = require.resolve(path.join(ROOT, rel))
      delete require.cache[full]
    }
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(path.join(ROOT, 'functions') + path.sep)) delete require.cache[key]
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
  // src/lib 只放「通道/常量/纯逻辑」：允许新增，但必须带扩展名白名单（.js/.jsx），且不能出现 require('@cloudbase/node-sdk')
  // （原为固定 9 文件清单，会拦住合理的 hook/工具新增；改为「允许新增 + 禁止把 SDK 类依赖带进前端」）
  const libFiles = fs.readdirSync(path.join(ROOT, 'src/lib')).filter((f) => /\.(js|jsx)$/.test(f)).sort()
  assert.ok(libFiles.includes('api.js') && libFiles.includes('constants.js') && libFiles.includes('uiFeedback.js'), '核心通道文件必须仍在')
  for (const rel of libFiles) {
    const src = read('src/lib/' + rel)
    assert.ok(!/require\('@cloudbase\/node-sdk'\)|from '@cloudbase\/node-sdk'/.test(src), rel + ' 不得引入服务端 SDK')
  }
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
  // 批次 0 起：顶层可以是 x.js 或 x/ 目录（组名集合必须等于 8 组）；子目录内的 .js 属于该组
  const topEntries = fs.readdirSync(path.join(ROOT, 'functions/api/handlers'), { withFileTypes: true })
  const jsGroups = topEntries.filter((e) => e.isFile() && e.name.endsWith('.js')).map((e) => e.name.replace(/\.js$/, ''))
  const dirGroups = topEntries.filter((e) => e.isDirectory()).map((e) => e.name)
  const groupSet = new Set([...jsGroups, ...dirGroups])
  assert.deepEqual([...groupSet].sort(), [...order].sort(), 'handlers 顶层组名集合应等于 8 组（x.js 或 x/ 目录）')
  assert.equal(topEntries.filter((e) => e.isDirectory() && !order.includes(e.name)).length, 0, 'handlers 下不得出现非 8 组目录')
  for (const group of order) {
    const file = group + '.js'
    // 组文本 = 顶层文件 + 同组子目录（拆分后 handler 在子目录里）
    const mod = read('functions/api/handlers/' + file) + '\n' + tree('functions/api/handlers/' + group)
    // 允许的 require：函数内懒加载的重型 OCR 库（../lib/ocr）+ 同组子文件（./<group>/...）；
    // 子文件只允许 require 同组子文件（./x/*），不得 require 别的组、kernel 或 shared
    const reqs = [...mod.matchAll(/require\('([^']+)'\)/g)].map(function (m) { return m[1] })
    const allowedReq = (r) => r.startsWith('../lib/ocr') || r.startsWith('./' + group + '/') || r.startsWith('node:crypto')
    assert.deepEqual(reqs.filter((r) => !allowedReq(r)), [], file + ' handler 组不得直接 require（仅允许懒加载 OCR 库 + 同组子文件）')
    if (!exists('functions/api/handlers/' + group)) continue
    for (const sub of walk('functions/api/handlers/' + group)) {
      const subSrc = read('functions/api/handlers/' + group + '/' + sub)
      const subReqs = [...subSrc.matchAll(/require\('([^']+)'\)/g)].map(function (m) { return m[1] })
      for (const r of subReqs) {
        if (r.startsWith('./')) continue // 同组内相对引用
        assert.fail('handlers/' + group + '/' + sub + ' 不得 require 外部模块：' + r)
      }
    }
    for (const r of reqs) assert.ok(fs.existsSync(path.join(ROOT, 'functions/api/handlers', r)) || fs.existsSync(path.join(ROOT, 'functions/api/handlers', r + '.js')) || fs.existsSync(path.join(ROOT, 'functions/api/handlers', r, 'index.js')), file + ' 懒加载路径不存在：' + r)
    // rdb/tableOf 等由 kernel 注入（在 deps 清单中），这里只禁止直接 require SDK 或内部共享副本
    assert.ok(!/require\('@cloudbase|require\('cloudbase|require\('\.\.\/lib\/shared|require\('\.\/lib\/shared/.test(mod), file + ' 不得直接 require DB/SDK/共享副本')
    assert.ok(!/cloudbase\.init\(/.test(mod), file + ' 不得初始化 SDK')
    const factoryStart = mod.indexOf('function create')
    assert.ok(factoryStart > 0, file + ' 缺少 create 工厂')
    // 解构块可能出现在顶层文件或子目录文件里：在整组文本（mod）里找所有 `const {…} = deps || {}`，逐个校验依赖来源
    const depBlocks = []
    {
      const lines = mod.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        if (!/^  const \{$/.test(lines[i])) continue
        let j = i + 1
        const names = []
        let ok = false
        for (; j < lines.length && j < i + 200; j += 1) {
          if (/^  \} = deps \|\| \{\}$/.test(lines[j])) { ok = true; break }
          const mm = /^    ([A-Za-z0-9_$]+),?$/.exec(lines[j])
          if (mm) names.push(mm[1])
          else break
        }
        if (ok) { depBlocks.push(names.join(',')); i = j }
      }
    }
    assert.ok(depBlocks.length > 0, file + ' 组内至少应有一处 deps 解构（防止校验空跑）')
    const deps = new Set()
    for (const blk of depBlocks) {
      for (const m of blk.matchAll(/^\s{4}([A-Za-z0-9_$]+),?$/gm)) deps.add(m[1])
    }
    const missing = [...deps].filter((d) => !available.has(d))
    assert.deepEqual(missing, [], file + ' 依赖没有来源：' + missing.join(','))
    // 导出集合：顶层文件 + 子文件里所有 `return { … }` 的对象字段（拆分后 exporter 在子工厂里）
    const topMod = read('functions/api/handlers/' + file)
    const subMod = exists('functions/api/handlers/' + group) ? tree('functions/api/handlers/' + group) : ''
    for (const modText of [topMod, subMod]) {
      for (const m of modText.matchAll(/\n  return \{\n([\s\S]*?)\n  \}/g)) {
        for (const name of m[1].split('\n').map((x) => x.trim().replace(/,$/, '')).filter(Boolean)) {
          if (/^[A-Za-z0-9_$]+$/.test(name)) available.add(name)
        }
      }
    }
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

test('定时触发器（queue tick）：云应用发布通道不允许源码声明 triggers，入口保留 Timer 事件兼容', () => {
  // 云应用托管发布通道的 cloudbaserc.json 字段白名单不含 api.triggers（平台校验报
  // CLOUDBASE_OFFICIAL_MANIFEST_INVALID），因此源码不再声明定时触发器；
  // 但入口仍识别 CloudBase 定时事件，平台侧将来能定时触发时无需改代码。
  const rc = JSON.parse(read('cloudbaserc.json'))
  const api = rc.functions.find((f) => f.name === 'api')
  assert.ok(api, 'cloudbaserc 有 api 云函数')
  assert.ok(!('triggers' in api), 'api 不应声明 triggers（云应用发布通道不支持）')

  const idx = read('functions/api/index.js')
  assert.match(idx, /evt\.Type === 'Timer'/, '入口识别 CloudBase 定时事件')
  assert.match(idx, /handlePaperProcessingQueueTick/, '定时事件转给队列推进 handler')
  assert.ok(!/paper\.processing\.queue['"]?\s*:/.test(idx), 'HANDLERS 不新增对外 action（不破契约）')
  const paper = read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
  assert.match(paper, /async function handlePaperProcessingQueueTick\(payload\)/, '队列推进 handler')
  assert.match(paper, /kickStudentPaperQueue\(waitMs\)/, '复用内部签名调用 paper.processing.queue')
  assert.match(paper, /handlePaperProcessingQueueTick/, 'handler 从 createPaperHandlers（聚合壳）导出')
})

test('方案 A · 在线页面心跳（paper.processing.tick）：员工通道 + 无积压短路 + 20s 共享节流 + 复用同一 worker', () => {
  const idx = read('functions/api/index.js')
  assert.match(idx, /'paper\.processing\.tick': handlePaperProcessingTick/, 'HANDLERS 注册 tick（员工通道）')
  const paper = read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
  const tick = fnSource('handlePaperProcessingTick', ['functions/api/handlers/paper/submission.js'])
  assert.match(tick, /requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/, '仅教师/管理员可用')
  assert.match(tick, /countPendingPaperQueue/, '先数有没有待处理整卷')
  assert.match(tick, /if \(!pending\)[\s\S]{0,240}pending: 0[\s\S]{0,60}started: false/, '无积压直接返回，不碰 worker')
  assert.match(paper, /const PAPER_TICK_THROTTLE_MS = 20000/, '共享节流 20 秒')
  assert.match(paper, /const PAPER_TICK_THROTTLE_CONFIG_ID = 'paper\.processing\.tick\.throttle'/, '节流存 app_config 一行（跨实例共享）')
  assert.match(tick, /readPaperTickLastAt\(\)/, '读共享节流时间')
  assert.match(tick, /writePaperTickLastAt\(now\)/, '写共享节流时间')
  assert.match(tick, /fireStudentPaperQueue\(1500\)/, '复用现有内部签名通道与同一套 worker/租约（background 发完即返回，不等整批跑完）')

  // 交互请求不再同步等整批视觉识别（一页 15~40s）：api 侧统一走 fireStudentPaperInternal（带 background:true + grace 上限），
  // student-api 收到 background 后立即回执、在常驻 HTTP 进程内继续处理；避免 api 请求被拖 40s+ 撞前端 48s 超时「点了没反应」。
  const internalApi = read('functions/api/handlers/paper/internal.js')
  assert.match(internalApi, /async function fireStudentPaperInternal\(action, payload, signMessage, graceMs\)/, 'api 侧提供 background 快速触发封装')
  assert.match(internalApi, /Object\.assign\(\{ background: true \}, payload \|\| \{\}\)/, '快速触发带 background 标记')
  assert.match(internalApi, /if \(first\.settled\) return first\.value[\s\S]{0,160}return \{ ok: true, started: true, queued: true/, 'grace 内未返回则回「已启动」占位')
  assert.match(internalApi, /async function fireStudentPaperProcessing\(parentId, graceMs\)/, '快速触发单份处理封装')
  assert.match(internalApi, /async function fireStudentPaperQueue\(graceMs\)/, '快速触发队列 worker 封装')
  const internalStudent = read('functions/student-api/actions/paper/internal.js')
  assert.match(internalStudent, /if \(payload\.background === true\) \{/, 'student-api kick/queue 支持 background 模式')
  assert.match(internalStudent, /const bgResult = await runPaperBackgroundProcessing\(parentId, kickOptions\)/, 'background 模式下后台继续跑单份处理')
  assert.match(internalStudent, /await runPaperQueueWorker\(\{ budgetMs: waitMs \}\)/, 'background 模式下后台继续跑队列 worker')
  const submitHandlers = read('functions/api/handlers/paper/submission.js')
  assert.match(submitHandlers, /fireStudentPaperProcessing\(parentId, 1200\)/, '整卷读取只把推进请求发出去（背景处理，不阻塞读取/轮询）')
  assert.match(submitHandlers, /const retried = await fireStudentPaperInternal\(/, '重试/重新切分接口发完即返回')
  const apiList = read('functions/api/handlers/submission.js')
  assert.match(apiList, /payload: \{ ts: ts, sig: sig, wait_ms: budget, background: true \}/, '列表触发队列也走 background（不阻塞列表加载）')
  assert.match(tick, /waitMs = Math\.min\(Math\.max\(Number\(payload && payload\.wait_ms\) \|\| 12000, 5000\), 20000\)/, '单次推进 5–20 秒（默认 12 秒）')
  assert.match(paper, /handlePaperProcessingTick/, 'handler 从 createPaperHandlers（聚合壳）导出')

  // 前端：api 封装 + AppShell 可见心跳（仅教师/管理员，页面隐藏即停）
  assert.match(read('src/lib/api.js'), /export const tickPaperProcessingQueue = \(\) =>[\s\S]{0,120}paper\.processing\.tick/, '前端封装 tick')
  const shell = read('src/components/AppShell.jsx')
  assert.match(shell, /import \{ tickPaperProcessingQueue \} from '\.\.\/lib\/api\.js'/, 'AppShell 引入 tick')
  assert.match(shell, /role === ROLES\.ADMIN \|\| role === ROLES\.TEACHER/, '仅教师/管理员角色启用心跳')
  assert.match(shell, /document\.visibilityState !== 'visible'/, '页面不可见时不调用')
  assert.match(shell, /setInterval\(beat, 50000\)/, '每 50 秒一次心跳（45–60s 区间）')
  assert.match(shell, /visibilitychange/, '切回可见时立即补一次')

  // 契约：tick 在 actions.json 中登记为 api 通道（HANDLERS 与契约一一对应）
  const manifest = JSON.parse(read('shared/contracts/actions.json'))
  assert.ok(manifest.actions['paper.processing.tick'], '契约包含 paper.processing.tick')
  assert.deepEqual(manifest.actions['paper.processing.tick'].channels, ['api'], 'tick 仅员工通道')
})

test('check-shape：行数只报告不 fail（默认 exit 0），包体预算在限内；--strict 才 fail', () => {
  const { spawnSync } = require('node:child_process')
  const normal = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-shape.mjs')], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(normal.status, 0, 'check-shape 默认不应 fail：\n' + normal.stderr)
  assert.match(normal.stdout, /\[shape\] 运行时包：files=\d+\/500/, '输出包体预算')
  assert.match(normal.stdout, /bytes=\d+\.\d+\/\d+\.\d+ MiB/, '输出 bytes=…/… MiB')
  const strict = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-shape.mjs'), '--strict'], { cwd: ROOT, encoding: 'utf8' })
  assert.notEqual(strict.status, 0, '--strict 下超线文件应导致 fail（当前仓库确有超线文件）')
  // 运行时包必须包含 pkg-files.mjs（check-shape 与 sync-git 共用），但不含 check-shape 本身
  assert.match(normal.stdout, /max=\d+ KB/, '输出最大文件')
})
