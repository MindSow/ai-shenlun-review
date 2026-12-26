'use strict'

/**
 * functions/student-api/actions/paper/internal.js
 *
 * 内部处理通道（HMAC 签名）：paper.processing.kick / paper.processing.queue（自 actions.js 拆出，只搬不改）。
 */

const crypto = require('node:crypto')
const {
  MAX_LIMIT,
  MAX_PAGE_BYTES,
  MAX_PAPER_PAGES,
  MAX_SUBMISSION_PAGES,
  PAGE_MIME_ALLOWED,
  attachPaperMaterial,
  fail,
  getDb,
  imagingPrompts,
  insertEventBestEffort,
  loadPaperRow,
  logInternalError,
  mergeForStudent,
  ok,
  paperAnchorLib,
  paperAsyncUtil,
  paperAutoAssignLib,
  paperEnvelope,
  paperOrientationLib,
  paperProjection,
  paperQualityLib,
  paperSubmissionLib,
  projectRow,
  queryAllRows,
  queryRowsOrEmpty,
  requireStudent,
  sharedModelVision,
  sharedPageView,
  tableOf,
  tencentOcrLib
} = require('../../kernel')
const { PAPER_QUEUE_BUDGET_MS, runPaperBackgroundProcessing } = require('./background')
const { runPaperQueueWorker, triggerPaperQueueWorker } = require('./queue')

/* --------------------------- 内部处理通道（HMAC 签名） --------------------------- */

function paperInternalSecret() {
  return String(process.env.OPEN_SES_APP_SECRET || '').trim()
}

function paperInternalSign(message, ts) {
  const secret = paperInternalSecret()
  if (!secret) return ''
  return require('node:crypto')
    .createHmac('sha256', secret)
    .update(String(message) + '|' + String(ts))
    .digest('hex')
}

function paperInternalVerify(message, ts, sig) {
  const expected = paperInternalSign(message, ts)
  const expectedBuf = Buffer.from(expected || '')
  const sigBuf = Buffer.from(String(sig || ''))
  if (!expected || !ts || Math.abs(Date.now() - ts) > 10 * 60 * 1000) return false
  if (expectedBuf.length !== sigBuf.length) return false
  return require('node:crypto').timingSafeEqual(expectedBuf, sigBuf)
}

/**
 * 内部处理通道（平台员工侧 api 函数调用，非学员浏览器调用）：
 * 用 OPEN_SES_APP_SECRET 的 HMAC 签名校验，代替学员 token 触发指定整卷的后台处理。
 */
async function actionPaperProcessingKick(payload) {
  const parentId = String(payload.paper_submission_id || '').trim()
  const ts = Number(payload.ts) || 0
  const sig = String(payload.sig || '')
  if (!parentId) return fail('BAD_ARGUMENT', '缺少 paper_submission_id')
  if (!paperInternalVerify(parentId, ts, sig)) return fail('FORBIDDEN', '内部处理签名无效或已过期')
  const waitMs = Math.min(Math.max(Number(payload.wait_ms) || 20000, 5000), 28000)
  const kickOptions = {
    budgetMs: waitMs,
    resetAttempts: payload.reset_attempts === true,
    resplit: payload.resplit === true
  }
  // background：先回响应、处理在 student-api 进程内继续跑（HTTP 常驻服务，响应后进程仍在）。
  // api 侧「删除切片并重切 / 重试 / 整卷读取 / 心跳」等交互请求用它，避免请求同步等整批视觉识别
  // （一页 15~40s）被拖到 40s+，撞前端 48s 超时，页面看起来「没反应」。
  if (payload.background === true) {
    void (async function () {
      try {
        const bgResult = await runPaperBackgroundProcessing(parentId, kickOptions)
        if (bgResult && bgResult.ok === true && bgResult.done !== true && Number(bgResult.pending) > 0) {
          triggerPaperQueueWorker()
        }
      } catch (error) {
        logInternalError('paper kick background', error)
      }
    })()
    return ok({ submission_id: parentId, started: true, queued: true, background: true, done: false, pending: null })
  }
  const result = await runPaperBackgroundProcessing(parentId, kickOptions)
  // 到预算仍有待处理页：交给后台队列续跑（与提交后入队同一套队列 worker）
  if (result && result.ok === true && result.done !== true && Number(result.pending) > 0) {
    try {
      triggerPaperQueueWorker()
    } catch (error) {
      logInternalError('paper kick continuation trigger', error)
    }
  }
  return ok(Object.assign({ submission_id: parentId }, result))
}

/**
 * 后台队列内部推进通道（api 函数/内部调用）：按并发上限处理待处理整卷列表一段，
 * 签名消息为 'queue|' + ts；学员端不调用、不感知。
 */
async function actionPaperProcessingQueue(payload) {
  const ts = Number(payload.ts) || 0
  const sig = String(payload.sig || '')
  if (!paperInternalVerify('queue', ts, sig)) return fail('FORBIDDEN', '内部队列签名无效或已过期')
  const waitMs = Math.min(Math.max(Number(payload.wait_ms) || PAPER_QUEUE_BUDGET_MS, 5000), 28000)
  // background：同 kick，先回响应、队列 worker 在进程内继续跑，调用方（心跳/列表）不被拖住
  if (payload.background === true) {
    void (async function () {
      try {
        await runPaperQueueWorker({ budgetMs: waitMs })
      } catch (error) {
        logInternalError('paper queue background', error)
      }
    })()
    return ok({ started: true, queued: true, background: true, processed: 0, failed: 0, skipped: 0, pending: null, done: false })
  }
  const result = await runPaperQueueWorker({ budgetMs: waitMs })
  return ok(Object.assign({}, result))
}


/* --------------------------- 方案 B：外部定时批处理（专用调度 token） --------------------------- */

/** 与 api 侧 processingToken handler 同一行（app_config 系统 owner 行） */
const PAPER_CRON_TOKEN_CONFIG_ID = 'paper.processing.token'

/** 调度 token 哈希：与 api 侧 hashProcessingToken 同口径（HMAC-SHA256(OPEN_SES_APP_SECRET, 'paper-cron|' + token)） */
function hashPaperCronToken(token) {
  const raw = String(token || '')
  const secret = paperInternalSecret()
  if (secret) return 'hmac:' + crypto.createHmac('sha256', secret).update('paper-cron|' + raw).digest('hex')
  return 'sha256:' + crypto.createHash('sha256').update(raw).digest('hex')
}

/** 常量时间比较两个字符串（长度先比，避免 timingSafeEqual 抛错） */
function timingSafeStringEqual(a, b) {
  const left = Buffer.from(String(a || ''))
  const right = Buffer.from(String(b || ''))
  if (left.length !== right.length) return false
  try {
    return crypto.timingSafeEqual(left, right)
  } catch (error) {
    return false
  }
}

/** 读 app_config 的调度凭证行（只读；失败返回 null，调用方按空处理） */
async function readPaperCronTokenRow() {
  try {
    const { db } = await getDb()
    const appConfig = await tableOf('app_config')
    const res = await db.from(appConfig).select('*').eq('id', PAPER_CRON_TOKEN_CONFIG_ID).limit(1)
    if (res && res.error) return null
    return Array.isArray(res && res.data) && res.data.length ? res.data[0] : null
  } catch (error) {
    return null
  }
}

/** 校验请求头里的调度 token；只有 active 且哈希常量时间相等才通过 */
async function verifyPaperCronToken(payload) {
  const raw =
    String(payload.token || '') ||
    String(payload.authorization || '').replace(/^Bearer\s+/i, '').trim()
  const provided = raw.trim()
  if (!provided) return false
  const row = await readPaperCronTokenRow()
  if (!row) return false
  const d = row && row.data && typeof row.data === 'object' ? row.data : {}
  if (String(d.status || '') !== 'active') return false
  const expected = String(d.token_hash || '').trim()
  if (!expected) return false
  return timingSafeStringEqual(hashPaperCronToken(provided), expected)
}

/**
 * 方案 B · 外部定时批处理入口（student-api HTTP /mcp）。
 * - 请求头 Authorization: Bearer <token>（或 payload.token）；
 * - 校验调度 token 的哈希（app_config.paper.processing.token，由管理端「应用设置」生成）；
 * - 只调 runPaperQueueWorker，返回聚合计数（不读不写业务数据、不返回任何提交信息）；
 * - worker 自带数据库租约 + 并发上限 + 重试间隔，重复触发安全、幂等。
 *
 * 注意：入口是 anonymous（不走学员 token），鉴权完全在 handler 内（token 哈希比对）。
 */
async function actionPaperProcessingCron(payload) {
  const data = payload && typeof payload === 'object' ? payload : {}
  const okToken = await verifyPaperCronToken(data)
  if (!okToken) return fail('FORBIDDEN', '调度凭证无效或已停用')
  const waitMs = Math.min(Math.max(Number(data.wait_ms) || PAPER_QUEUE_BUDGET_MS, 5000), 28000)
  const startedAt = Date.now()
  const result = await runPaperQueueWorker({ budgetMs: waitMs })
  return ok({
    processed: Number(result && result.processed) || 0,
    failed: Number(result && result.failed) || 0,
    skipped: Number(result && result.skipped) || 0,
    pending: result && result.pending !== undefined ? result.pending : null,
    done: Boolean(result && result.done === true),
    elapsed_ms: Date.now() - startedAt
  })
}

module.exports = {
  actionPaperProcessingKick,
  actionPaperProcessingQueue,
  actionPaperProcessingCron,
  paperInternalSecret,
  paperInternalSign,
  paperInternalVerify,
  PAPER_CRON_TOKEN_CONFIG_ID
}
