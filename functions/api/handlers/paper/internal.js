'use strict'

/**
 * functions/api/handlers/paper/internal.js
 *
 * 内部处理通道（HMAC 签名）：调用 student-api 的 paper.processing.kick / queue（自 handlers/paper.js 拆出，只搬不改）。
 */

function createInternalHandlers(deps) {
  const {
    AppError,
    applyPaperMaterial,
    asArray,
    assignmentMerge,
    asString,
    countRowsByQuestionIds,
    deleteRowsByIds,
    fail,
    getById,
    getManyByIds,
    insertRow,
    isPlainObject,
    isPurgedRubricRow,
    MAX_LIMIT,
    nextQuestionNo,
    normalizeRequirements,
    normalizeRuleCode,
    nowIso,
    ok,
    paperLayout,
    paperQuestionNumber,
    paperSubmissionLib,
    patchData,
    pickLimit,
    project,
    projectList,
    projectListForStudent,
    projectPaper,
    query,
    queryAll,
    requireIdentity,
    requireStaffRole,
    resolveActor,
    resolveRubricBind,
    REVIEW_QUEUE_STATES,
    reviewDiff,
    ROLES,
    rubricDraft,
    sortQuestionsByNo,
    STATES,
    storedRole,
    stripPageImage,
    stripTeacherOnlyFields,
    STUDENT_TODO_STATES,
    SUBMISSION_STATE,
    teacherClassScopeError,
    toScore,
    visibleClassIdsFor,
    writeAudit,
  } = deps || {}


/** 计算内部调用签名（HMAC-SHA256，WebCrypto，不直接 require） */
async function signStudentInternal(message, ts) {
  const secret = String(process.env.OPEN_SES_APP_SECRET || '').trim()
  if (!secret) return ''
  try {
    const subtle = globalThis.crypto && globalThis.crypto.subtle
    if (!subtle) return ''
    const encoder = new TextEncoder()
    const key = await subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const mac = await subtle.sign('HMAC', key, encoder.encode(String(message) + '|' + String(ts)))
    return Array.from(new Uint8Array(mac))
      .map(function (b) {
        return b.toString(16).padStart(2, '0')
      })
      .join('')
  } catch (error) {
    return ''
  }
}

/** 调用 student-api 内部处理通道（带签名；返回 null 表示调用失败或未配置） */
async function callStudentPaperInternal(action, payload, signMessage, waitMs) {
  const ts = Date.now()
  const sig = await signStudentInternal(signMessage, ts)
  if (!sig) return null
  const origins = []
  ;[process.env.OPEN_SES_DEV_ORIGIN, process.env.OPEN_SES_PROD_ORIGIN].forEach(function (origin) {
    const text = asString(origin, '').trim().replace(/\/+$/, '')
    if (text && /^https?:\/\//i.test(text) && origins.indexOf(text) === -1) origins.push(text)
  })
  const budget = Number(waitMs) > 0 ? Math.floor(Number(waitMs)) : 12000
  // 单次视觉调用最长 15s（方向）/12s（归属）+方向复核 5s，一页最坏约 32s；再留出网络与落库余量，
  // 但整体必须短于 api 函数 60s 时限，避免外层被平台掐断后前端只拿到网络错误。
  const clientBudget = Math.min(52000, budget + 33000)
  const startedAtCall = Date.now()
  for (let i = 0; i < origins.length; i += 1) {
    const remaining = clientBudget - (Date.now() - startedAtCall)
    if (remaining <= 1500) break
    const controller = new AbortController()
    const timer = setTimeout(function () { controller.abort() }, remaining)
    try {
      const response = await fetch(origins[i] + '/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: action,
          payload: Object.assign({ ts: ts, sig: sig, wait_ms: budget }, payload || {})
        }),
        signal: controller.signal
      })
      const text = await response.text()
      if (!response.ok) continue
      let body = null
      try {
        body = JSON.parse(text)
      } catch (error) {
        body = null
      }
      if (body && body.ok) return body.data || null
    } catch (error) {
      /* 尝试下一个来源地址 */
    } finally {
      clearTimeout(timer)
    }
  }
  return null
}

/** 教师侧触发指定整卷的后台处理：以 OPEN_SES_APP_SECRET 做 HMAC 签名调用 student-api 内部通道 */
async function kickStudentPaperProcessing(parentId, waitMs) {
  const id = asString(parentId, '').trim()
  if (!id) return null
  return callStudentPaperInternal('paper.processing.kick', { paper_submission_id: id }, id, waitMs)
}

/** 教师/管理员列表触发后台队列处理一批（受并发上限约束）：签名消息为 'queue' */
async function kickStudentPaperQueue(waitMs) {
  return callStudentPaperInternal('paper.processing.queue', {}, 'queue', waitMs)
}

/**
 * 后台推进「发出去就返回」：给内部调用带上 background:true，student-api 收到后立即回
 * { ok:true, started:true, queued:true }，实际识别/切分在 student-api 进程内继续。
 * api 侧最多等 graceMs；超时也返回「已启动」占位，不让 api 请求被整批视觉识别拖到 40s+
 * （前端 48s 超时、按钮看起来没反应）。调用方靠页面轮询 / 心跳 / 队列续跑看到结果。
 * 快速返回的真实结果（无法签名、被租约跳过、参数错误等）原样返回；无法签名或连接失败返回 null。
 */
async function fireStudentPaperInternal(action, payload, signMessage, graceMs) {
  const grace = Number(graceMs) > 0 ? Number(graceMs) : 2000
  let timer = null
  // background 模式下 student-api 会立即回执，这里传较大的 wait_ms（其后台处理单次预算按它计）：
  // 轮询/重试触发的整卷处理每次可连续跑更久（一页最坏约 40s），减少跨请求续跑的等待，页面更快出切片。
  const task = callStudentPaperInternal(action, Object.assign({ background: true }, payload || {}), signMessage, 28000)
    .then(function (value) {
      return { settled: true, value: value }
    })
    .catch(function () {
      return { settled: true, value: null }
    })
  const timerPromise = new Promise(function (resolve) {
    timer = setTimeout(function () {
      resolve({ settled: false, value: null })
    }, grace)
  })
  const first = await Promise.race([task, timerPromise])
  if (timer) clearTimeout(timer)
  if (first.settled) return first.value
  return { ok: true, started: true, queued: true, background: true, done: false, pending: null }
}

/** 教师侧快速触发指定整卷的后台处理（不等整批识别跑完，最多等 graceMs 拿回执） */
async function fireStudentPaperProcessing(parentId, graceMs) {
  const id = asString(parentId, '').trim()
  if (!id) return null
  return fireStudentPaperInternal('paper.processing.kick', { paper_submission_id: id }, id, graceMs)
}

/** 快速触发后台队列 worker（不等整批跑完，最多等 graceMs 拿回执） */
async function fireStudentPaperQueue(graceMs) {
  return fireStudentPaperInternal('paper.processing.queue', {}, 'queue', graceMs)
}

  return {
    signStudentInternal,
    callStudentPaperInternal,
    kickStudentPaperProcessing,
    kickStudentPaperQueue,
    fireStudentPaperInternal,
    fireStudentPaperProcessing,
    fireStudentPaperQueue
  }
}

module.exports = { createInternalHandlers }
