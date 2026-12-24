'use strict'

/**
 * functions/student-api/actions/paper/internal.js
 *
 * 内部处理通道（HMAC 签名）：paper.processing.kick / paper.processing.queue（自 actions.js 拆出，只搬不改）。
 */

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
  const result = await runPaperBackgroundProcessing(parentId, {
    budgetMs: waitMs,
    resetAttempts: payload.reset_attempts === true,
    resplit: payload.resplit === true
  })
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
  const result = await runPaperQueueWorker({ budgetMs: waitMs })
  return ok(Object.assign({}, result))
}


module.exports = {
  actionPaperProcessingKick,
  actionPaperProcessingQueue,
  paperInternalSecret,
  paperInternalSign,
  paperInternalVerify
}
