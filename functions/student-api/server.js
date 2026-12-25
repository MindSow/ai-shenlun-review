'use strict'

/**
 * 学员端公网 API（HTTP 云函数）入口壳层。
 *
 * 为什么需要它：平台的 Event 云函数**强制携带企业员工身份**，未登录调用会被 Rego 拒绝（返回 SES_APP_FUNCTION_ERROR）。
 * 学员是 C 端学生不在企业通讯录，拿不到员工身份；HTTP 函数由本函数自行用学员 token 验证身份。
 *
 * 安全边界（必须严格遵守，因为 node-sdk 原生身份绕过了 RLS）：
 * 1. 除 student.login 外，每个 action 都必须携带有效 student_token；
 * 2. 学员只能读写「自己班级」与「自己的提交」，班级取自学员记录，不接受请求参数；
 * 3. 学员只能把提交从草稿推进到「待初批」，不能自己推进到审核/报告阶段；
 * 4. 不返回任何 token 哈希、过期时间之类内部字段。
 *
 * 基础设施/身份/投影在 ./kernel.js，action 实现在 ./actions.js；本文件只保留路由与 HTTP 服务。
 */

const http = require('node:http')
const kernel = require('./kernel')
const actions = require('./actions')
const {
  MAX_BODY_BYTES,
  PORT,
  actionLogin,
  actionLogout,
  actionMe,
  fail,
  loadConfig,
  ok,
  send
} = kernel
const {
  actionAssignmentGet,
  actionAssignmentList,
  actionPageImageGet,
  actionPaperProcessingKick,
  actionPaperProcessingCron,
  actionPaperProcessingQueue,
  actionPaperSubmissionAutoPage,
  actionPaperSubmissionCheckImage,
  actionPaperSubmissionCreate,
  actionPaperSubmissionFinalize,
  actionPaperSubmissionPageAdd,
  actionPaperSubmissionPageRemove,
  actionPaperSubmissionPageUpdate,
  actionPaperSubmissionProcessError,
  actionPaperSubmissionRemove,
  actionPaperSubmissionSplit,
  actionPaperSubmissionSubmit,
  actionPaperSubmissionView,
  actionReportPaperGet,
  actionReviewGet,
  actionSubmissionAnswerSave,
  actionSubmissionCreate,
  actionSubmissionGet,
  actionSubmissionList,
  actionSubmissionPageAdd,
  actionTransition
} = actions

const ACTIONS = {
  'student.login': { handler: actionLogin, anonymous: true },
  'student.me': { handler: actionMe, anonymous: false },
  'student.logout': { handler: actionLogout, anonymous: false },
  'assignment.list': { handler: actionAssignmentList, anonymous: false },
  'assignment.get': { handler: actionAssignmentGet, anonymous: false },
  'submission.create': { handler: actionSubmissionCreate, anonymous: false },
  'submission.answer.save': { handler: actionSubmissionAnswerSave, anonymous: false },
  'submission.page.add': { handler: actionSubmissionPageAdd, anonymous: false },
  'paper.submission.view': { handler: actionPaperSubmissionView, anonymous: false },
  'paper.submission.create': { handler: actionPaperSubmissionCreate, anonymous: false },
  'paper.submission.page.add': { handler: actionPaperSubmissionPageAdd, anonymous: false },
  'paper.submission.page.update': { handler: actionPaperSubmissionPageUpdate, anonymous: false },
  'paper.submission.page.remove': { handler: actionPaperSubmissionPageRemove, anonymous: false },
  'paper.submission.checkImage': { handler: actionPaperSubmissionCheckImage, anonymous: false },
  'paper.submission.autoPage': { handler: actionPaperSubmissionAutoPage, anonymous: false },
  'paper.submission.split': { handler: actionPaperSubmissionSplit, anonymous: false },
  'paper.submission.submit': { handler: actionPaperSubmissionSubmit, anonymous: false },
  'paper.submission.finalize': { handler: actionPaperSubmissionFinalize, anonymous: false },
  'paper.submission.processError': { handler: actionPaperSubmissionProcessError, anonymous: false },
  'paper.submission.remove': { handler: actionPaperSubmissionRemove, anonymous: false },
  'paper.processing.kick': { handler: actionPaperProcessingKick, anonymous: true },
  'paper.processing.queue': { handler: actionPaperProcessingQueue, anonymous: true },
  'paper.processing.cron': { handler: actionPaperProcessingCron, anonymous: true },
  'submission.list': { handler: actionSubmissionList, anonymous: false },
  'submission.get': { handler: actionSubmissionGet, anonymous: false },
  'page.image': { handler: actionPageImageGet, anonymous: false },
  'review.get': { handler: actionReviewGet, anonymous: false },
  'report.paper.get': { handler: actionReportPaperGet, anonymous: false },
  transition: { handler: actionTransition, anonymous: false }
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0
    const chunks = []

    req.on('data', function (chunk) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('BODY_TOO_LARGE'), { code: 'BODY_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', function () {
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', function (error) {
      reject(error)
    })
  })
}

const ALLOWED_PATHS = ['/', '/mcp', '/mcp/', '/api', '/api/']

async function handleRequest(req, res) {
  const urlPath = String(req.url || '/').split('?')[0]

  // 健康检查：便于部署后确认函数已挂上
  if (req.method === 'GET' && (urlPath === '/health' || urlPath === '/mcp/health')) {
    const cfg = await loadConfig()
    return send(res, 200, {
      ok: true,
      service: 'student-api',
      config_loaded: cfg.loaded,
      actions: Object.keys(ACTIONS),
      now: new Date().toISOString()
    })
  }

  if (req.method !== 'POST') {
    return send(res, 405, fail('METHOD_NOT_ALLOWED', '只接受 POST'))
  }

  if (ALLOWED_PATHS.indexOf(urlPath) === -1) {
    return send(res, 404, fail('NOT_FOUND', '路径不存在', { path: urlPath }))
  }

  let body
  try {
    const raw = await readBody(req)
    body = JSON.parse(raw || '{}')
  } catch (error) {
    if (error && error.code === 'BODY_TOO_LARGE') {
      return send(res, 413, fail('BODY_TOO_LARGE', '请求体过大'))
    }
    return send(res, 400, fail('BAD_REQUEST', '请求体不是合法 JSON'))
  }

  const action = String(body.action || '').trim()
  const payload = body.payload && typeof body.payload === 'object' ? body.payload : {}

  if (!action) return send(res, 400, fail('BAD_ARGUMENT', '缺少 action'))

  const entry = ACTIONS[action]
  if (!entry) {
    return send(res, 404, fail('UNKNOWN_ACTION', '未知 action：' + action, { action: action }))
  }

  try {
    const result = await entry.handler(payload)
    return send(res, 200, result)
  } catch (error) {
    if (error && error.code) {
      return send(res, 200, fail(error.code, error.message || '请求失败', error.detail))
    }
    console.error('[student-api] 未捕获异常 action=' + action, error && error.stack ? error.stack : error)
    return send(res, 500, fail('INTERNAL_ERROR', '服务端内部错误，请稍后重试'))
  }
}

const server = http.createServer(function (req, res) {
  handleRequest(req, res).catch(function (error) {
    console.error('[student-api] 顶层异常', error && error.stack ? error.stack : error)
    try {
      send(res, 500, fail('INTERNAL_ERROR', '服务端内部错误'))
    } catch (sendError) {
      /* 响应已发出，忽略 */
    }
  })
})

server.listen(PORT, '0.0.0.0', function () {
  console.log('[student-api] listening on ' + PORT)
})
