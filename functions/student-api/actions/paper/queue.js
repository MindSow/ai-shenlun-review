'use strict'

/**
 * functions/student-api/actions/paper/queue.js
 *
 * 整卷后台队列 worker（自 actions.js 拆出，只搬不改）。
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
const { PAPER_BG_PAGE_CONCURRENCY, PAPER_FAILED_RETRY_GAP_MS, PAPER_QUEUE_BUDGET_MS, PAPER_QUEUE_JOB_CONCURRENCY, PAPER_TRIGGER_THROTTLE_MS, paperBgAutoOf, paperBgEligible, paperBgState, runPaperBackgroundProcessing } = require('./background')

/**
 * 扫描后台队列待处理任务（只读 submissions，不区分学员/老师触发）。
 * 队列只装「在队列中」的整卷：提交/重切/重试/恢复时写 queue_active=true；切分完成或失败到上限时写 false。
 * 历史已完成记录不再留在待处理队列里（此前它们同为 state='queued_initial'，靠内存过滤，日积月累会挤占候选名额）。
 * 候选按 queue_active=true 过滤后仍按 id 游标分页、内存做租约/重试间隔等 eligibility 判断，再按 updated_at 升序取最旧。
 */
async function listPaperQueueCandidates(limit) {
  const max = Number(limit) > 0 ? Number(limit) : 40
  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const eligible = []
  let lastId = ''
  for (let page = 0; page < 50; page += 1) {
    let builder = db
      .from(submissions)
      .select('*')
      .eq('data->>state', 'queued_initial')
      .eq('data->>submission_mode', paperSubmissionLib.PAPER_SUBMISSION_MODE)
      .eq('data->>queue_active', 'true')
    if (lastId) builder = builder.gt('id', lastId)
    const res = await builder.order('id', { ascending: true }).limit(200)
    if (res && res.error) break
    const rows = Array.isArray(res.data) ? res.data : []
    if (!rows.length) break
    rows.forEach(function (row) {
      const d = row && row.data && typeof row.data === 'object' ? row.data : {}
      if (paperBgEligible({ id: row.id, data: d, updated_at: row.updated_at }, paperBgAutoOf(d))) {
        eligible.push({ id: row.id, updated_at: String(row.updated_at || '') })
      }
    })
    lastId = String(rows[rows.length - 1].id || '')
    if (rows.length < 200) break
  }
  eligible.sort(function (a, b) {
    if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? -1 : 1
    return String(a.id || '') < String(b.id || '') ? -1 : 1
  })
  return eligible.slice(0, max)
}

async function countPendingPaperQueue() {
  try {
    const list = await listPaperQueueCandidates(100)
    return list.length
  } catch (error) {
    logInternalError('paper queue count', error)
    return 0
  }
}

function schedulePaperQueueContinuation(delayMs) {
  if (paperBgState.continueTimer) return
  const delay = Number(delayMs) > 0 ? Number(delayMs) : 250
  paperBgState.continueTimer = setTimeout(function () {
    paperBgState.continueTimer = null
    void (async function () {
      try {
        await runPaperQueueWorker({ budgetMs: PAPER_QUEUE_BUDGET_MS })
      } catch (error) {
        logInternalError('paper queue continuation', error)
      }
    })()
  }, delay)
  // 后台定时器不阻止进程退出
  if (paperBgState.continueTimer && typeof paperBgState.continueTimer.unref === 'function') {
    paperBgState.continueTimer.unref()
  }
}

/**
 * 后台队列 worker：扫描待处理整卷列表，按并发上限领取任务并逐页识别、切分。
 * - 同时最多处理 PAPER_QUEUE_JOB_CONCURRENCY 份整卷（每份内部最多 2 页并发视觉调用）；
 * - 单次调用最多运行 budgetMs（默认 25s），到点让出并在仍有任务时安排续跑；
 * - 多实例并发安全：每份提交的租约保证同一提交只被一个处理者处理。
 */
async function runPaperQueueWorker(options) {
  if (paperBgState.workerRunning) {
    return { ok: true, skipped: true, reason: 'worker_busy', processed: 0, pending: null }
  }
  paperBgState.workerRunning = true
  const opts = options && typeof options === 'object' ? options : {}
  const budget = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : PAPER_QUEUE_BUDGET_MS
  const startedAt = Date.now()
  let processed = 0
  let failed = 0
  let skipped = 0
  let hadWork = false
  try {
    while (Date.now() - startedAt < budget) {
      const candidates = await listPaperQueueCandidates(20)
      const ids = candidates
        .map(function (row) {
          return row.id
        })
        .filter(function (id) {
          return !paperBgState.inFlight.has(id)
        })
        .slice(0, PAPER_QUEUE_JOB_CONCURRENCY)
      if (!ids.length) break
      hadWork = true
      const remaining = Math.max(4000, budget - (Date.now() - startedAt))
      const results = await Promise.all(
        ids.map(function (id) {
          return runPaperBackgroundProcessing(id, { budgetMs: remaining })
        })
      )
      results.forEach(function (result) {
        if (!result) return
        if (result.skipped) skipped += 1
        else if (result.ok === false) failed += 1
        else processed += 1
      })
      if (results.every(function (result) { return result && result.skipped })) break
    }
  } finally {
    paperBgState.workerRunning = false
  }
  const pending = await countPendingPaperQueue()
  if (pending > 0) schedulePaperQueueContinuation(250)
  else if (failed > 0) schedulePaperQueueContinuation(PAPER_FAILED_RETRY_GAP_MS + 1000)
  return {
    ok: true,
    processed: processed,
    failed: failed,
    skipped: skipped,
    pending: pending,
    done: pending === 0,
    budget_ms: budget,
    job_concurrency: PAPER_QUEUE_JOB_CONCURRENCY,
    page_concurrency: PAPER_BG_PAGE_CONCURRENCY
  }
}

/** 提交/内部触发：后台启动队列 worker（节流，避免每个请求都启动） */
function triggerPaperQueueWorker(options) {
  const now = Date.now()
  if (paperBgState.workerRunning) return false
  if (now - paperBgState.lastTriggerAt < PAPER_TRIGGER_THROTTLE_MS) return false
  paperBgState.lastTriggerAt = now
  setTimeout(function () {
    void (async function () {
      try {
        await runPaperQueueWorker(Object.assign({ budgetMs: PAPER_QUEUE_BUDGET_MS }, options || {}))
      } catch (error) {
        logInternalError('paper queue trigger', error)
      }
    })()
  }, 30)
  return true
}


module.exports = {
  countPendingPaperQueue,
  listPaperQueueCandidates,
  runPaperQueueWorker,
  schedulePaperQueueContinuation,
  triggerPaperQueueWorker
}
