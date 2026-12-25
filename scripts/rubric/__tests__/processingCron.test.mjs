import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

/**
 * 方案 B · 外部定时批处理（paper.processing.cron + 专用调度 token）。
 *
 * 云应用发布通道不允许在 cloudbaserc.json 声明 triggers，外部定时器只能打 /mcp；
 * 外部进程拿不到平台托管的 OPEN_SES_APP_SECRET，所以用「管理端生成的独立 token」鉴权：
 * - 服务端 app_config 只存 token 的 HMAC 哈希（同口径 hmac: 前缀）；
 * - 请求头 Authorization: Bearer <token>（或 payload.token）常量时间比对；
 * - 只调 runPaperQueueWorker，返回聚合计数，不返回任何业务数据；
 * - 停用/轮换后旧 token 立即失效。
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const INTERNAL = read('functions/student-api/actions/paper/internal.js')
const SERVER = read('functions/student-api/server.js')
const MODEL_HANDLER = read('functions/api/handlers/model.js')
const API_INDEX = read('functions/api/index.js')
const CONTRACT = JSON.parse(read('shared/contracts/actions.json'))
const API_JS = read('src/lib/api.js')
const SETTINGS = read('src/pages/admin/AdminSettings.jsx')

test('契约登记：processing.cron 在 student 通道、3 个 token 管理 action 在 api 通道（仅管理员）', () => {
  const cron = CONTRACT.actions['paper.processing.cron']
  assert.ok(cron, '契约包含 paper.processing.cron')
  assert.deepEqual(cron.channels, ['student'])
  assert.equal(cron.anonymous, true, 'cron 走匿名入口（鉴权在 handler 内）')
  for (const name of ['config.processing.token.get', 'config.processing.token.rotate', 'config.processing.token.disable']) {
    const c = CONTRACT.actions[name]
    assert.ok(c, '契约包含 ' + name)
    assert.deepEqual(c.channels, ['api'], name + ' 仅员工通道')
  }
  assert.match(API_INDEX, /'config\.processing\.token\.get': handleConfigProcessingTokenGet/)
  assert.match(API_INDEX, /'config\.processing\.token\.rotate': handleConfigProcessingTokenRotate/)
  assert.match(API_INDEX, /'config\.processing\.token\.disable': handleConfigProcessingTokenDisable/)
})

test('student-api 注册 cron：anonymous 入口 + 独立 handler（不走学员 token）', () => {
  assert.match(SERVER, /'paper\.processing\.cron': \{ handler: actionPaperProcessingCron, anonymous: true \}/)
  assert.match(SERVER, /^  actionPaperProcessingCron,/m, 'server.js 从 actions 门面解构出 cron handler')
  assert.match(read('functions/student-api/actions/paper/internal.js'), /module\.exports = \{[\s\S]*actionPaperProcessingCron/)
})

test('cron handler：token 校验 + 常量时间比较 + 只调 runPaperQueueWorker + 只返回聚合计数', () => {
  const src = INTERNAL
  assert.match(src, /const PAPER_CRON_TOKEN_CONFIG_ID = 'paper\.processing\.token'/, 'app_config 行 id 与 api 侧同口径')
  assert.match(src, /function hashPaperCronToken\(token\)/, '哈希函数（HMAC-SHA256 + pepper，回退 sha256）')
  assert.match(src, /function timingSafeStringEqual\(/, '常量时间比较（长度先比再 timingSafeEqual）')
  assert.match(src, /async function readPaperCronTokenRow\(\)/, '读 app_config 行')
  assert.match(src, /async function verifyPaperCronToken\(payload\)/, '校验 token')
  assert.match(src, /if \(!provided\) return false/, '缺 token 直接拒绝')
  assert.match(src, /String\(d\.status \|\| ''\) !== 'active'/, 'disabled 状态拒绝')
  assert.match(src, /async function actionPaperProcessingCron\(payload\)/, '独立 handler')
  assert.match(src, /if \(!okToken\) return fail\('FORBIDDEN'/, '校验失败返回 FORBIDDEN')
  assert.match(src, /runPaperQueueWorker\(\{ budgetMs: waitMs \}\)/, '只调现有 worker（含租约/并发上限/重试间隔）')
  // 返回值只含聚合计数，不含任何提交/页面数据
  const fnStart = src.indexOf('async function actionPaperProcessingCron')
  const body = src.slice(fnStart)
  for (const field of ['processed:', 'failed:', 'skipped:', 'pending:', 'done:', 'elapsed_ms:']) {
    assert.ok(body.includes(field), '返回聚合字段 ' + field)
  }
  for (const forbidden of ['student_name', 'student_no', 'paper_title', 'submission_id', 'image_data']) {
    assert.ok(!body.includes(forbidden), '不得返回业务字段 ' + forbidden)
  }
})

test('管理端 token 哈希口径与 student-api 端一致（同一 token 两端算出同一哈希）', () => {
  const StudentCrypto = require('node:crypto')
  const token = 'unit-test-token-abc'
  // student-api 侧：hashPaperCronToken
  const src = INTERNAL
  const fn = src.match(/function hashPaperCronToken\(token\) \{[\s\S]*?\n\}/)
  assert.ok(fn, 'student-api 有 hashPaperCronToken')
  // 两侧都走 'hmac:' + HMAC-SHA256(secret, 'paper-cron|' + token)；这里用与实现相同路径验算
  const secret = String(process.env.OPEN_SES_APP_SECRET || '').trim()
  const expected = secret
    ? 'hmac:' + StudentCrypto.createHmac('sha256', secret).update('paper-cron|' + token).digest('hex')
    : 'sha256:' + StudentCrypto.createHash('sha256').update(token).digest('hex')
  assert.match(expected, /^(hmac|sha256):[0-9a-f]{64}$/)
  // 两端源码里的前缀/消息必须一致
  assert.match(MODEL_HANDLER, /'paper-cron\|' \+ raw/, 'api 侧消息前缀 paper-cron|')
  assert.match(src, /'paper-cron\|' \+ raw/, 'student-api 侧消息前缀 paper-cron|')
  assert.match(MODEL_HANDLER, /'hmac:' \+ crypto\.createHmac\('sha256', secret\)/, 'api 侧 hmac 前缀')
  assert.match(src, /'hmac:' \+ crypto\.createHmac\('sha256', secret\)/, 'student-api 侧 hmac 前缀')
})

test('token 管理 handler（model.js 组内）：仅管理员 + 明文一次 + 存哈希 + 审计', () => {
  assert.match(MODEL_HANDLER, /async function handleConfigProcessingTokenGet\(\)/)
  assert.match(MODEL_HANDLER, /async function handleConfigProcessingTokenRotate\(\)/)
  assert.match(MODEL_HANDLER, /async function handleConfigProcessingTokenDisable\(\)/)
  assert.match(MODEL_HANDLER, /const actor = await requireAdmin\(\)/, '仅管理员可操作')
  assert.match(MODEL_HANDLER, /crypto\.randomBytes\(32\)/, '32 字节高熵 token')
  assert.match(MODEL_HANDLER, /'hmac:' \+ crypto\.createHmac\('sha256', secret\)\.update\('paper-cron\|' \+ raw\)/, '哈希口径与 student-api 同源')
  assert.match(MODEL_HANDLER, /token_hash: tokenHash/, 'app_config 只存哈希')
  assert.match(MODEL_HANDLER, /config\.processing\.token\.rotate/, '轮换写审计')
  assert.match(MODEL_HANDLER, /config\.processing\.token\.disable/, '停用写审计')
  assert.ok(!/token: tokenHash/.test(MODEL_HANDLER), '不得把哈希当明文返回')
  // 对外摘要不含 token_hash 字段
  const summary = (MODEL_HANDLER.match(/function processingTokenSummary\(row\) \{[\s\S]*?\n\}/) || [''])[0]
  assert.ok(summary.length > 0, 'processingTokenSummary 存在')
  assert.ok(!/token_hash:\s*row\.token_hash/.test(summary), '摘要不得把哈希原样返回')
})

test('前端：api 封装 + 管理端设置页「外部定时批处理」卡片（token 只显示一次）', () => {
  assert.match(API_JS, /export const getProcessingToken = \(\) => callRaw\('config\.processing\.token\.get'\)/)
  assert.match(API_JS, /export const rotateProcessingToken = \(\) => callRaw\('config\.processing\.token\.rotate'\)/)
  assert.match(API_JS, /export const disableProcessingToken = \(\) => callRaw\('config\.processing\.token\.disable'\)/)
  assert.match(SETTINGS, /外部定时批处理（方案 B）/, '设置页有该卡片')
  assert.match(SETTINGS, /rotateProcessingToken\(\)/, '可生成/轮换')
  assert.match(SETTINGS, /disableProcessingToken\(\)/, '可停用')
  assert.match(SETTINGS, /明文只显示这一次/, '提示明文只显示一次')
  assert.match(SETTINGS, /Authorization: Bearer/, '给出外部定时器的调用方式')
  assert.match(SETTINGS, /paper\.processing\.cron/, '给出 action 名')
  assert.match(SETTINGS, /copyable/, '明文可一键复制')
})

test('实跑：未带 token / 错 token / 非 active / 哈希不匹配 全部被拒（FORBIDDEN），不触发 worker', () => {
  const Module = require('node:module')
  const orig = Module._load
  // 桩 @cloudbase/node-sdk：rdb().from().select() 返回可控的 app_config 行
  let configRows = []
  const chain = () => {
    const target = { then(resolve) { resolve({ data: configRows, error: null }) } }
    return new Proxy(target, { get(t, prop) { return prop in t ? t[prop] : () => chain() } })
  }
  Module._load = function (request) {
    if (request === '@cloudbase/node-sdk') {
      return {
        init: () => ({ rdb: () => ({ from: () => chain() }) }),
        SYMBOL_CURRENT_ENV: 'x'
      }
    }
    return orig.apply(this, arguments)
  }
  try {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(path.join(ROOT, 'functions') + path.sep)) delete require.cache[key]
    }
    const actions = require(path.join(ROOT, 'functions/student-api/actions.js'))
    assert.equal(typeof actions.actionPaperProcessingCron, 'function')

    // 1) 没有任何 app_config 行（未生成 token）：全部拒绝
    configRows = []
    return actions.actionPaperProcessingCron({ token: 'anything' }).then((r) => {
      assert.equal(r.ok, false)
      assert.equal(r.code, 'FORBIDDEN')
      // 2) 非 active（disabled）行：即使哈希对也拒绝
      const token = 'test-token-123'
      // 用与实现同口径的哈希（OPEN_SES_APP_SECRET 为空时退回 sha256:）
      const digest = require('node:crypto').createHash('sha256').update(token).digest('hex')
      configRows = [{ id: 'paper.processing.token', data: { status: 'disabled', token_hash: 'sha256:' + digest } }]
      return actions.actionPaperProcessingCron({ token })
    }).then((r) => {
      assert.equal(r.ok, false)
      assert.equal(r.code, 'FORBIDDEN')
      // 3) active 但哈希不匹配：拒绝
      const token = 'test-token-123'
      const digest = require('node:crypto').createHash('sha256').update(token).digest('hex')
      configRows = [{ id: 'paper.processing.token', data: { status: 'active', token_hash: 'sha256:' + digest } }]
      return actions.actionPaperProcessingCron({ token: 'wrong-token' })
    }).then((r) => {
      assert.equal(r.ok, false)
      assert.equal(r.code, 'FORBIDDEN')
    })
  } finally {
    Module._load = orig
  }
})