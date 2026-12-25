import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { tree } from './_helpers/source.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

/**
 * 学员通道（H5 真实学员路径）的契约测试。
 *
 * 背景：平台 Event 云函数强制携带企业员工身份，未登录调用会被 Rego 拒绝
 * （SES_APP_FUNCTION_ERROR）。学员不在企业通讯录里，因此必须走
 * HTTP 云函数（公网端点 + 自建 token）。
 *
 * 这些断言锁住三件事：
 * 1. 学员走 HTTP 通道、员工走 Event 通道，两者不混用；
 * 2. HTTP 函数自己验 token，且严格按学员身份过滤数据；
 * 3. 学员不能越权（跨班、看他人提交、自己推进状态）。
 */

const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js')
const CLIENT = read('src/lib/api.js')
const APP = read('src/App.jsx')
const SERVER = read('functions/student-api/kernel.js') + '\n' + read('functions/student-api/actions.js') + '\n' + tree('functions/student-api/actions') + '\n' + read('functions/student-api/server.js')
const RC = JSON.parse(read('cloudbaserc.json'))

/* ========================================================================== */
/* 部署配置：HTTP 函数必须被正确声明                                             */
/* ========================================================================== */

test('cloudbaserc 声明了 HTTP 类型学员函数，且 path 与前端常量一致', () => {
  const fn = (RC.functions || []).find((item) => item.name === 'student-api')
  assert.ok(fn, '缺少 student-api 函数声明')
  assert.equal(fn.type, 'HTTP', 'student-api 必须是 HTTP 类型（Event 会要求员工身份）')
  assert.equal(fn.runtime, 'Nodejs20.19')
  assert.ok(fn.path, 'HTTP 函数必须声明 path')

  // 前端使用的路径必须与配置一致，否则线上 404
  assert.match(
    CLIENT,
    new RegExp("STUDENT_HTTP_PATH = '" + fn.path + "'"),
    '前端 STUDENT_HTTP_PATH 必须与 cloudbaserc 的 path 一致'
  )
})

test('Event 函数 api 仍然保留（老师/管理员通道不受影响）', () => {
  const fn = (RC.functions || []).find((item) => item.name === 'api')
  assert.ok(fn, '缺少 api 函数声明')
  assert.equal(fn.type, 'Event', 'api 必须是 Event 类型')
  assert.equal(fn.handler, 'index.main')
})

test('scf_bootstrap 只含 LF 且 exec node（CRLF 会导致容器启动失败）', () => {
  const raw = readFileSync(path.join(ROOT, 'functions/student-api/scf_bootstrap'))
  assert.ok(!raw.includes(13), 'scf_bootstrap 不能含 CR（必须是 LF 换行）')

  const text = raw.toString('utf8')
  assert.match(text, /^#!\/bin\/(sh|bash)\n/, '缺少 shebang')
  assert.match(text, /exec node server\.js/, '必须 exec node 启动服务')
})

test('HTTP 函数端口：优先平台注入的 PORT，缺失时回落 9000', () => {
  // 平台 HTTP 函数由容器注入 PORT；历史约定是 9000。
  // 两者都必须被支持：只写死 9000 时，若平台改成注入其他端口，服务会监听在无人转发的端口上，
  // 表现为「函数已部署但 /mcp 全部 502」，排查成本极高。
  assert.match(SERVER, /process\.env\.PORT/, '必须读取平台注入的 PORT')
  assert.match(SERVER, /\|\|\s*9000/, '缺少 PORT 时必须回落 9000（本地直跑与旧约定）')
  assert.match(SERVER, /listen\(PORT, '0\.0\.0\.0'/, '必须绑定 0.0.0.0，否则容器外部不可达')
})

test('HTTP 函数 package.json 不设 type:module（需 require 同目录逻辑）', () => {
  const pkg = JSON.parse(read('functions/student-api/package.json'))
  assert.notEqual(pkg.type, 'module', 'HTTP 函数使用 CommonJS 以便 require lib')
  assert.equal(pkg.dependencies['@cloudbase/node-sdk'], '4.2.1')
})

test('两份 studentAuth 必须逐字一致（避免逻辑漂移）', () => {
  const a = read('functions/api/lib/shared/backend/identity/studentAuth.js')
  const b = read('functions/student-api/lib/shared/backend/identity/studentAuth.js')
  assert.equal(
    a,
    b,
    'functions/student-api 与 functions/api 的 studentAuth 共享副本不一致：' +
      '改了其中一份必须同步另一份'
  )
})

/* ========================================================================== */
/* 前端：双通道路由                                                              */
/* ========================================================================== */

test('前端分两条通道：员工走 Event，学员走 HTTP', () => {
  assert.match(CLIENT, /async function callEvent\(/, '缺少 Event 通道')
  assert.match(CLIENT, /async function callHttp\(/, '缺少 HTTP 通道')

  // 员工已登录时优先 Event，且不受学员 token 干扰
  const i = CLIENT.indexOf('export async function callRaw')
  const body = CLIENT.slice(i, i + 1400)
  assert.match(body, /staffSignedIn/, '缺少员工登录判定')
  assert.match(body, /return callEvent\(action, payload, me(?:, timeoutMs)?\)/, '员工应走 Event')
  assert.match(body, /return callHttp\(action, payload(?:, timeoutMs)?\)/, '学员应走 HTTP')

  const staffIdx = body.indexOf('callEvent')
  const httpIdx = body.indexOf('callHttp')
  assert.ok(staffIdx > 0 && httpIdx > 0)
  assert.ok(staffIdx < httpIdx, '员工通道必须优先判断，避免与学员 token 混用')
})

test('学员 HTTP 调用自动附带 token，不依赖各页面手动传', () => {
  const i = CLIENT.indexOf('async function callHttp')
  const body = CLIENT.slice(i, i + 1200)
  assert.match(body, /readStudentToken\(\)/, 'HTTP 通道未读取学员 token')
  assert.match(body, /body\.payload\.student_token = token/, 'HTTP 通道未注入 token')
})

test('学员登录走匿名的 HTTP 通道（此时还没有 token）', () => {
  const i = CLIENT.indexOf('export const studentLogin')
  assert.ok(i > 0, '缺少 studentLogin')
  const body = CLIENT.slice(i, i + 400)
  assert.match(body, /allowAnonymous:\s*true/, 'studentLogin 必须标 allowAnonymous')
})

test('只有 studentLogin 使用 allowAnonymous，其余接口不得放开', () => {
  const count = (CLIENT.match(/allowAnonymous:\s*true/g) || []).length
  assert.equal(count, 1, '只允许 studentLogin 匿名，实际出现 ' + count + ' 次')
})

test('学员函数未部署时给出可诊断错误，不伪装成业务失败', () => {
  assert.match(CLIENT, /STUDENT_API_NOT_DEPLOYED/, '缺少未部署错误码')
  assert.match(CLIENT, /STUDENT_API_UNREACHABLE/, '缺少不可达错误码')
})

/* ========================================================================== */
/* HTTP 函数：安全边界                                                          */
/* ========================================================================== */

test('HTTP 函数匿名白名单显式列明：student.login + 内部签名处理通道 + 外部调度通道', () => {
  // 路由表全表扫描（不再只截前 900 字符）：只有下列 4 个 action 允许 anonymous: true，
  // 且每个都必须在 handler 内自带鉴权（学员 token / HMAC 签名 / 调度 token），
  // 新增匿名动作必须同时登记到这里，防止以后悄悄放开无鉴权入口。
  const i = SERVER.indexOf('const ACTIONS = {')
  const block = SERVER.slice(i, SERVER.indexOf('\n}', i))
  const anonActions = [...block.matchAll(/'([^']+)':\s*\{\s*handler:\s*[A-Za-z0-9_$]+,\s*anonymous:\s*true\s*\}/g)]
    .map((m) => m[1])
    .sort()
  assert.deepEqual(
    anonActions,
    ['paper.processing.cron', 'paper.processing.kick', 'paper.processing.queue', 'student.login'],
    '匿名 action 白名单外的 action 不得标 anonymous: true，实际：' + anonActions.join(',')
  )
  assert.match(block, /'student\.login':\s*\{\s*handler:\s*actionLogin,\s*anonymous:\s*true\s*\}/)
  // 内部处理通道：HMAC 签名校验（handler 内 verify）
  const internal = read('functions/student-api/actions/paper/internal.js')
  assert.match(internal, /paperInternalVerify\('queue', ts, sig\)/, 'processing.queue 在 handler 内校验 HMAC 签名')
  assert.match(internal, /paperInternalVerify\(parentId, ts, sig\)/, 'processing.kick 在 handler 内校验 HMAC 签名')
  // 外部调度通道：调度 token 哈希比对（handler 内 verify，不走学员 token）
  assert.match(internal, /async function actionPaperProcessingCron\(payload\)/, 'processing.cron 有独立 handler')
  assert.match(internal, /await verifyPaperCronToken\(data\)/, 'processing.cron 在 handler 内校验调度 token')
  assert.match(internal, /timingSafeStringEqual\(/, '调度 token 用常量时间比较')
})

test('非登录 action 一律调用 requireStudent 校验身份', () => {
  const guarded = [
    'actionMe',
    'actionLogout',
    'actionAssignmentList',
    'actionSubmissionCreate',
    'actionSubmissionList',
    'actionSubmissionGet',
    'actionTransition'
  ]

  for (const name of guarded) {
    const i = SERVER.indexOf('async function ' + name)
    assert.ok(i > 0, '缺少 ' + name)
    const body = SERVER.slice(i, i + 400)
    assert.match(body, /await requireStudent\(payload\)/, name + ' 必须校验学员身份')
  }
})

test('学员 uid 带命名空间前缀，与员工 uid 隔离', () => {
  assert.match(SERVER, /function studentOwnerKey\(studentId\)/, '缺少 owner 键构造')
  assert.match(SERVER, /return 'student:' \+ String/, '学员 owner 键必须带 student: 前缀')
})

test('学员班级取自自身记录，不接受请求参数指定（防跨班）', () => {
  const i = SERVER.indexOf('async function actionAssignmentList')
  const body = SERVER.slice(i, i + 900)
  assert.match(body, /ctx\.classId/, '应按学员记录的班级过滤')
  assert.ok(
    !/payload\.class_id/.test(body),
    '不得从 payload 读取 class_id，否则学员可跨班读取'
  )
})

test('学员只能看自己的提交（按 student_uid 过滤）', () => {
  const list = SERVER.slice(SERVER.indexOf('async function actionSubmissionList'), SERVER.indexOf('async function actionSubmissionGet'))
  assert.match(list, /eq\('data->>student_uid', ctx\.uid\)/, '提交列表必须按本人过滤')

  const get = SERVER.slice(SERVER.indexOf('async function actionSubmissionGet'), SERVER.indexOf('async function actionTransition'))
  assert.match(get, /data\.student_uid \|\| ''\) !== ctx\.uid/, '单条提交必须校验归属')
  assert.match(get, /FORBIDDEN/, '越权时应拒绝')
})

test('学员只能把提交从 draft 推进到 queued_initial', () => {
  const i = SERVER.indexOf('async function actionTransition')
  const body = SERVER.slice(i, i + 1600)

  assert.match(body, /if \(to !== 'queued_initial'\)/, '必须限制目标状态')
  assert.match(body, /FORBIDDEN/, '越权推进应拒绝')
  assert.match(body, /if \(from !== 'draft'\)/, '必须限制起始状态')
  assert.match(body, /ILLEGAL_TRANSITION/, '非法迁移应报明确错误码')
})

test('HTTP 函数不返回 token 哈希等内部字段', () => {
  // 筛查所有返回里是否把 session_token_hash 带出去
  assert.ok(
    !/session_token_hash:\s*(data|ctx|matched)/.test(SERVER),
    '不得把 token 哈希返回给客户端'
  )
  assert.ok(
    !/ok\(\s*\{\s*session_token_hash/.test(SERVER),
    '响应体不得包含 token 哈希'
  )
})

test('HTTP 函数限制请求体大小，避免被灌爆内存', () => {
  assert.match(SERVER, /MAX_BODY_BYTES/, '缺少请求体上限')
  assert.match(SERVER, /BODY_TOO_LARGE/, '超限应拒绝')
})

/* ========================================================================== */
/* 页面可达性                                                                   */
/* ========================================================================== */

test('学员页面标记 studentArea，且渲染分支早于未登录分支', () => {
  for (const route of ['#/student/assignments', '#/student/paper/:id', '#/student/submit', '#/student/reports']) {
    const re = new RegExp(
      "pattern:\\s*'" + route.replace(/[/#]/g, function (c) { return '\\' + c; }) + "'[^}]*studentArea:\\s*true"
    )
    assert.match(APP, re, route + ' 必须标记 studentArea: true')
  }

  const studentAreaIdx = APP.indexOf('matchedRoute.studentArea')
  const notSignedInIdx = APP.indexOf('if (!me.signedIn)')
  assert.ok(studentAreaIdx > 0, '缺少学员区渲染分支')
  assert.ok(studentAreaIdx < notSignedInIdx, '学员区分支必须先于未登录分支')
})

test('学员页面不再用员工 signedIn 单独拦截', () => {
  const pages = [
    'src/pages/student/StudentAssignments.jsx',
    'src/pages/student/StudentPaperDetail.jsx',
    'src/pages/student/StudentReports.jsx',
    'src/pages/student/StudentSubmit.jsx'
  ]

  for (const page of pages) {
    const source = read(page)
    assert.match(source, /readStudentToken/, page + ' 未引入 readStudentToken')
    assert.match(
      source,
      /signedIn = Boolean\(\(me && me\.signedIn\) \|\| readStudentToken\(\)\)/,
      page + ' 的 signedIn 必须兼顾学员 token'
    )
  }
})

test('学员提交必须携带作答文本（否则 AI 无法取证）', () => {
  const submit = read('src/pages/student/StudentSubmit.jsx')
  assert.match(submit, /createSubmission\(assignmentId, answerText\)/, '必须传 answerText')
  assert.match(submit, /NO_ANSWER_TEXT/, '缺少空作答拦截')
})

test('登录成功后跳转学员页', () => {
  const login = read('src/pages/student/StudentLogin.jsx')
  assert.match(login, /onNavigate\('#\/student\/assignments'\)/, '登录后应进入学员作业页')
})

test('学员登录页必须有返回入口（公开路由不带员工导航，否则出不去）', () => {
  const login = read('src/pages/student/StudentLogin.jsx')

  // 公开路由不走 AppShell，没有侧边导航；缺这条链接就等于把人困在页面里
  assert.match(login, /href="#\/"/, '缺少返回应用首页的入口')
})

test('已登录状态提供进入学员区的可点击链接（不依赖 JS 跳转）', () => {
  const login = read('src/pages/student/StudentLogin.jsx')

  // 用 <a href> 而非 onClick + navigate：链接在任何情况下都可用，
  // 自动跳转失效时用户仍有明确出路
  for (const target of ['#/student/assignments', '#/student/submit', '#/student/reports']) {
    const re = new RegExp('href="' + target.replace(/[/#]/g, function (c) { return '\\' + c; }) + '"')
    assert.match(login, re, '缺少指向 ' + target + ' 的链接')
  }
})

test('未登录首页提供学员入口（否则学员找不到登录页）', () => {
  // 未登录时首页是「员工登录」，学员必须能看到自己的入口
  assert.match(APP, /我是学员，用姓名和手机后四位登录/, '未登录首页缺少学员入口文案')
  assert.match(APP, /navigate\('#\/student\/login'\)|href="#\/student\/login"/, '学员入口未指向登录页')
})
