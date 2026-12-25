/**
 * 唯一数据出口。
 *
 * 规则：
 * - 页面/组件只能经由本模块取数，不得直接 import @cloudbase/js-sdk 或读集合。
 * - 密钥零前端：AI/OCR 全部由云函数 functions/api 代理，本文件不含任何凭据。
 * - 函数名不硬编码：平台会按候选版本改名，必须经 ses.resources 解析
 *   （fallback 读 cloudbase-release.json 的 functions.api）。
 * - 写操作一律后端裁决；本层不缓存写结果，也不自动重试——
 *   未知结果必须由调用方向用户暴露并走人工核对。
 */

import cloudbase from '@cloudbase/js-sdk'
import { getIdentity } from './ses.js'

const FUNCTION_LOGICAL_NAME = 'api'
const CALL_TIMEOUT_MS = 25000

/**
 * 学员端 HTTP 函数路径。
 * 必须与 cloudbaserc.json 里 functions[].path 一致——不一致会得到 404，
 * 前端会明确报 STUDENT_API_NOT_DEPLOYED 而不是伪装成业务失败。
 */
const STUDENT_HTTP_PATH = '/mcp'

let sdkPatched = false
let resolvedFunctionName = ''

function ensureSdk() {
  if (sdkPatched || typeof window === 'undefined') return
  if (!window.cloudbase) window.cloudbase = cloudbase
  sdkPatched = true
}

export class ApiError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.detail = detail
  }
}

function getSes() {
  if (typeof window === 'undefined' || !window.ses) {
    throw new ApiError('SES_SDK_MISSING', '平台 SDK 未注入，请在平台内打开本应用')
  }
  return window.ses
}

/**
 * 解析本次发布的真实函数名。
 * 优先 ses.resources（平台推荐）；旧 SDK 缺失时退化为读发布清单。
 * 解析失败不猜名字，直接抛错让上层如实展示。
 */
async function resolveFunctionName() {
  if (resolvedFunctionName) return resolvedFunctionName

  const ses = getSes()

  if (ses.resources && typeof ses.resources.ready === 'function') {
    await ses.resources.ready()
    if (typeof ses.resources.functionName === 'function') {
      const name = ses.resources.functionName(FUNCTION_LOGICAL_NAME)
      if (typeof name === 'string' && name) {
        resolvedFunctionName = name
        return resolvedFunctionName
      }
    }
  }

  // 兜底：读平台注入的发布清单，取实际映射，不写死
  try {
    const response = await fetch('./cloudbase-release.json', { cache: 'no-store' })
    if (response.ok) {
      const release = await response.json()
      const mapped = release && release.functions && release.functions[FUNCTION_LOGICAL_NAME]
      if (typeof mapped === 'string' && mapped) {
        resolvedFunctionName = mapped
        return resolvedFunctionName
      }
    }
  } catch (error) {
    /* 落到下方统一报错 */
  }

  throw new ApiError(
    'FUNCTION_UNRESOLVED',
    '未能解析云函数名称：cloudbase-release.json 未映射 ' + FUNCTION_LOGICAL_NAME
  )
}

function withTimeout(promise, ms, action) {
  let timer = null
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ApiError('CLIENT_TIMEOUT', `调用 ${action} 超时，结果未知，请勿重复提交`))
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 统一调用。两条通道，按当前身份自动选择：
 *
 * 1. 员工通道 → Event 云函数 api（经平台网关，自动携带员工身份）
 * 2. 学员通道 → HTTP 云函数 student-api（挂在应用域名 /mcp，靠自建 token 验证）
 *
 * 为什么必须分两条：平台 Event 云函数强制要求企业员工身份，学员不在企业通讯录里，
 * 未登录调用会被 Rego 拒绝（SES_APP_FUNCTION_ERROR）。HTTP 函数是公网端点，
 * 不依赖 CloudBase 会话，这是让真实学员可用的唯一通道。
 *
 * 选择规则（顺序固定，避免歧义）：
 * - 员工已登录 → 一律走 Event，忽略学员 token（防止两者混用导致权限判断错位）
 * - 否则有学员 token 或显式 allowAnonymous → 走 HTTP
 * - 都没有 → 未登录
 */
export async function callRaw(action, payload = {}, options = {}) {
  ensureSdk()
  const me = await getIdentity()

  if (me && me.error) {
    throw new ApiError(me.error, me.login_error || '身份加载失败')
  }

  const staffSignedIn = Boolean(me && me.signedIn)

  const timeoutMs =
    Number.isFinite(Number(options && options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : CALL_TIMEOUT_MS

  if (staffSignedIn) {
    if (!me.app && !(getSes().resources && typeof getSes().resources.call === 'function')) {
      throw new ApiError('SES_APP_SDK_MISSING', '数据面 SDK 未就绪，请刷新重试')
    }
    return callEvent(action, payload, me, timeoutMs)
  }

  // 非员工：学员 token 或显式匿名（学员登录）
  if (readStudentToken() || options.allowAnonymous) {
    return callHttp(action, payload, timeoutMs)
  }

  throw new ApiError('NOT_SIGNED_IN', '当前未登录，请先登录')
}

/** 员工通道：Event 云函数，平台网关注入员工身份 */
async function callEvent(action, payload, me, timeoutMs) {
  const ses = getSes()
  const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : CALL_TIMEOUT_MS
  let result

  try {
    if (ses.resources && typeof ses.resources.call === 'function') {
      result = await withTimeout(
        ses.resources.call(FUNCTION_LOGICAL_NAME, { action, payload }),
        limit,
        action
      )
    } else {
      if (!me.app || typeof me.app.callFunction !== 'function') {
        throw new ApiError(
          'DATA_PLANE_UNAVAILABLE',
          '当前环境无法调用云函数：缺少 ses.resources.call，也没有数据面会话。'
        )
      }
      const name = await resolveFunctionName()
      const response = await withTimeout(
        me.app.callFunction({ name, data: { action, payload } }),
        limit,
        action
      )
      result = response && response.result
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    const code = (error && (error.code || error.name)) || 'CALL_FAILED'
    throw new ApiError(code, (error && error.message) || '云函数调用失败', error && error.detail)
  }

  return unwrap(action, result)
}

/** 学员通道：HTTP 云函数，公网端点，自带 token 验证 */
async function callHttp(action, payload, timeoutMs) {
  const body = { action: action, payload: Object.assign({}, payload) }
  const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : CALL_TIMEOUT_MS

  const token = readStudentToken()
  if (token && !body.payload.student_token) body.payload.student_token = token

  let response
  try {
    response = await withTimeout(
      fetch(STUDENT_HTTP_PATH, {
        method: 'POST',
        // 明确只接受 JSON：避免网关内容协商返回 406 Not Acceptable（非 JSON 无法解析）
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store'
      }),
      limit,
      action
    )
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(
      (error && error.code) || 'STUDENT_API_UNREACHABLE',
      '无法连接学员服务，请检查网络后重试',
      // 最常见原因：HTTP 函数未部署，或域名路径与 cloudbaserc 的 path 不一致
      { path: STUDENT_HTTP_PATH }
    )
  }

  // 405/404 通常是函数没挂上（例如 path 配置不一致），如实区分于业务错误
  if (response.status === 404 || response.status === 405) {
    throw new ApiError(
      'STUDENT_API_NOT_DEPLOYED',
      '学员服务未部署或路径不匹配（HTTP ' + response.status + '）',
      { path: STUDENT_HTTP_PATH, status: response.status }
    )
  }

  let parsed
  try {
    parsed = await response.json()
  } catch (error) {
    throw new ApiError('BAD_RESPONSE', `学员服务返回体不是合法 JSON（HTTP ${response.status}）`)
  }

  return unwrap(action, parsed)
}

/** 两条通道共用同一套 { ok, data } / { ok:false, code, message } 判读 */
function unwrap(action, result) {
  let parsed = result
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch (error) {
      throw new ApiError('BAD_RESPONSE', `调用 ${action} 返回体不是合法 JSON`)
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new ApiError('BAD_RESPONSE', `调用 ${action} 返回体异常`)
  }
  if (parsed.ok === false) {
    throw new ApiError(parsed.code || 'API_ERROR', parsed.message || '请求失败', parsed.detail)
  }

  return parsed.data
}

/* ------------------------------------------------------------------ */
/* 健康与身份                                                          */
/* ------------------------------------------------------------------ */

export const health = () => callRaw('health')
export const getUserMe = () => callRaw('user.me')
export const setUserRole = (uid, role, options) =>
  callRaw('user.setRole', {
    uid,
    role,
    confirm_self_demote: Boolean(options && options.confirmSelfDemote)
  })
export const stats = (payload) => callRaw('stats', payload)

/**
 * 管理员运行状态 / 运营自检（只读）：各表行数、最近写入审计、最近 AI 调用、一致性提醒。
 * 用于开发/运维时确认「某个写操作到底有没有落库」。
 */
export const opsStatus = () => callRaw('ops.status', {}, { timeoutMs: 40000 })

/* ------------------------------------------------------------------ */
/* 状态机（后端唯一权威）                                              */
/* ------------------------------------------------------------------ */

export function transition(submissionId, to, reason) {
  if (!submissionId) throw new ApiError('BAD_ARGUMENT', '缺少 submission_id')
  if (!to) throw new ApiError('BAD_ARGUMENT', '缺少目标状态')
  return callRaw('transition', {
    submission_id: submissionId,
    to,
    reason: reason || '',
    client_at: new Date().toISOString()
  })
}

/* ------------------------------------------------------------------ */
/* 列表与详情                                                          */
/* ------------------------------------------------------------------ */

export const listAssignments = (payload) => callRaw('assignment.list', payload)
export const createAssignment = (payload) => callRaw('assignment.create', payload)

/* ------------------------------------------------------------------ */
/* 试卷库：题是一等对象，作业只是「把题发给某个班」的发布记录            */
/* ------------------------------------------------------------------ */

/* 试卷（一套试题）：给定资料共享，题挂在试卷下，采分点附在题后导入 */
export const listPapers = (payload) => callRaw('paper.list', payload)
export const getPaper = (paperId, options) =>
  callRaw('paper.get', Object.assign({ paper_id: paperId || '' }, options || {}))
export const createPaper = (payload) => callRaw('paper.create', payload)
/** 删除一套试卷（移入回收站：软删除标记，列表/详情不再展示；已发布作业或已有提交的会拒绝） */
export const deletePaper = (paperId) => callRaw('paper.delete', { paper_id: paperId })
/** 回收站列表（仅管理员/老师） */
export const listRecyclePapers = () => callRaw('paper.recycleList', {})
/** 从回收站恢复试卷（连同一起删除的题目） */
export const restorePaper = (paperId) => callRaw('paper.restore', { paper_id: paperId })
/** 彻底删除（永久删除回收站内的试卷及其题目、采分点；不可恢复） */
export const purgePaper = (paperId) => callRaw('paper.purge', { paper_id: paperId })
export const updatePaper = (paperId, payload = {}) =>
  callRaw('paper.update', Object.assign({}, payload, { paper_id: paperId }))

/**
 * 直接输入「题目 + 赋分要点」→ 整理成试卷/题目/采分点结构（AI 整理，只读不写库）。
 * 结果回前端可编辑，由管理员核对修改后，才通过 createPaper / createQuestion / importRubric 入库。
 */
export const composePaperText = (text) =>
  callRaw('paper.compose', { text: String(text || '') }, { timeoutMs: 70000 })

/**
 * 清洗标准包里某道题缺采分点时，按题干/要求/参考答案/解析由 AI 归纳采分点。
 * 只读不写库；结果在前端标为「AI 归纳 · 待人工确认」，确认前不能入库。
 */
export const inferRubricForQuestion = (question) =>
  callRaw('paper.rubric', { question: question || {} }, { timeoutMs: 70000 })

/**
 * 多文档综合清洗：把一次选中的相关文档（题本/评分标准/答案/解析等）交给后台模型
 * 综合归类并按套清洗成标准试卷包（只读不写库）。结果由前端逐项核对/确认后才能入库。
 */
function normalizeDocsPayload(documents) {
  return (Array.isArray(documents) ? documents : []).map((d) => ({
    name: String((d && d.name) || '文档'),
    text: String((d && d.text) || '')
  }))
}

/** 阶段 1：归类文档用途 + 按套拆出 sets 规划（输出很小） */
export const planStandardizePaperDocs = (documents) =>
  callRaw(
    'paper.standardize',
    { mode: 'plan', documents: normalizeDocsPayload(documents) },
    { timeoutMs: 70000 }
  )

/** 阶段 2a：识别这一套试卷的题目骨架（题号/标题/题型/满分/字数/题干/要求） */
export const standardizePaperOutline = (documents, set, docRoles) =>
  callRaw(
    'paper.standardize',
    {
      mode: 'outline',
      documents: normalizeDocsPayload(documents),
      set: set && typeof set === 'object' ? set : {},
      doc_roles: Array.isArray(docRoles) ? docRoles : []
    },
    { timeoutMs: 70000 }
  )

/** 阶段 2b：抄录这一套试卷的给定资料原文（有字数上限，超出提示已在预览补全） */
export const standardizePaperMaterial = (documents, set) =>
  callRaw(
    'paper.standardize',
    {
      mode: 'material',
      documents: normalizeDocsPayload(documents),
      set: set && typeof set === 'object' ? set : {}
    },
    { timeoutMs: 70000 }
  )

/** 阶段 2c：为这一套的某一题整理参考答案/解析/命题意图/采分点 */
export const standardizePaperQuestion = (documents, set, docRoles, question) =>
  callRaw(
    'paper.standardize',
    {
      mode: 'question',
      documents: normalizeDocsPayload(documents),
      set: set && typeof set === 'object' ? set : {},
      doc_roles: Array.isArray(docRoles) ? docRoles : [],
      question: question && typeof question === 'object' ? question : {}
    },
    { timeoutMs: 70000 }
  )

export const listQuestions = (payload) => callRaw('question.list', payload)
export const getQuestion = (questionId) => callRaw('question.get', { question_id: questionId })
export const createQuestion = (payload) => callRaw('question.create', payload)
export const updateQuestion = (questionId, payload = {}) =>
  callRaw('question.update', Object.assign({}, payload, { question_id: questionId }))
/** 保存「待修改」草稿题（清洗导入未就绪的题）：允许缺题干/满分/采分点，返回最新未满足条件 */
export const saveQuestionDraft = (payload) => callRaw('question.draftSave', payload)
/** 把待修改草稿题正式写入试卷库：mode=strict 校验齐全；mode=reviewed 管理员审核后直接写入（需 confirm_reviewed） */
export const finalizeDraftQuestion = (questionId, payload = {}) =>
  callRaw('question.finalize', Object.assign({}, payload, { question_id: questionId }))
export const listSubmissions = (payload) => callRaw('submission.list', payload)
export const getSubmission = (submissionId) => callRaw('submission.get', { submission_id: submissionId })
/**
 * 读取单页作答图片（data URL）。作答列表接口只返回页面元数据与 has_image，
 * 不携带 base64 图片本体，避免整卷多页/切分重复页把响应撑超网关限制；前端按页懒加载。
 */
export const getPageImage = (pageId) =>
  callRaw('page.image', { page_id: pageId || '' }, { timeoutMs: 40000 })
export const createSubmission = (assignmentId, answerText) =>
  callRaw('submission.create', {
    assignment_id: assignmentId,
    answer_text: answerText || ''
  })
/** 学员上传一页作答图片到草稿提交（图片压缩后以 base64 data URL 提交；upload_id 幂等） */
export const addSubmissionPage = (submissionId, page = {}) =>
  callRaw(
    'submission.page.add',
    {
      submission_id: submissionId,
      upload_id: page.upload_id || '',
      name: page.name || '',
      image_data: page.image_data || '',
      width: page.width || 0,
      height: page.height || 0,
      ocr_text: page.ocr_text || ''
    },
    { timeoutMs: 40000 }
  )
/** 学员保存草稿提交的作答文本（图片 OCR 结果可改） */
export const saveSubmissionAnswer = (submissionId, answerText) =>
  callRaw('submission.answer.save', {
    submission_id: submissionId,
    answer_text: answerText || ''
  })
/** 老师/管理员在 AI 初批前修正提交的作答文本（仅 AI 快照生成前允许） */
export const setSubmissionAnswer = (submissionId, answerText) =>
  callRaw('submission.answer.set', {
    submission_id: submissionId,
    answer_text: answerText || ''
  })
/** 基于已有提交新建「更正版本」（克隆作答文本/图片，进入待初批；旧快照只读不覆盖） */
export const reviseSubmission = (submissionId, reason) =>
  callRaw('submission.revise', {
    submission_id: submissionId,
    reason: reason || ''
  })
/* ------------------------------------------------------------------ */
/* 整卷提交（整份上传 → 按题切分 → 逐题 OCR / 整卷批阅 → 整卷报告）        */
/* ------------------------------------------------------------------ */

/** 学员读取整卷提交视图（草稿父提交 + 已切分子提交 + 各题图片与状态） */
export const getPaperSubmissionView = (paperId, options) =>
  callRaw(
    'paper.submission.view',
    Object.assign(
      { paper_id: paperId || '' },
      options && options.paper_submission_id
        ? { paper_submission_id: options.paper_submission_id }
        : {}
    )
  )
/** 学员创建/复用整卷提交草稿（同一试卷已有草稿则直接返回原草稿） */
export const createPaperSubmission = (paperId) =>
  callRaw('paper.submission.create', { paper_id: paperId || '' })
/** 学员上传一页整卷作答图片（上传时尚未切分到题目） */
export const addPaperSubmissionPage = (paperSubmissionId, page = {}) =>
  callRaw(
    'paper.submission.page.add',
    {
      paper_submission_id: paperSubmissionId || '',
      upload_id: page.upload_id || '',
      name: page.name || '',
      image_data: page.image_data || '',
      width: page.width || 0,
      height: page.height || 0
    },
    { timeoutMs: 40000 }
  )
/** 学员修改整卷原图（旋转矫正 / 裁剪）；图片变化后旧切分会重置，需重新保存切分 */
export const updatePaperSubmissionPage = (pageId, page = {}) =>
  callRaw(
    'paper.submission.page.update',
    {
      page_id: pageId || '',
      image_data: page.image_data || '',
      width: page.width || 0,
      height: page.height || 0
    },
    { timeoutMs: 40000 }
  )
/** 学员删除一页整卷原图（仅草稿；删除后重置切分并重排剩余页序） */
export const removePaperSubmissionPage = (pageId) =>
  callRaw('paper.submission.page.remove', { page_id: pageId || '' }, { timeoutMs: 20000 })
/** 学员按题目切分整卷图片：一张图可归属多题（按题裁切），多张图可归属同一题（按上传顺序拼接） */
export const splitPaperSubmission = (paperSubmissionId, splits = []) =>
  callRaw(
    'paper.submission.split',
    {
      paper_submission_id: paperSubmissionId || '',
      splits: Array.isArray(splits) ? splits : []
    },
    // 切分前可能调用视觉模型判断图片方向并转正多页，留足时间
    { timeoutMs: 58000 }
  )
/**
 * 学员整卷逐页后台预处理（每次一页）：先由视觉模型判断方向并转正/去边，再识别该页所属题目与裁切区域。
 * 提交成功后由后台逐页调用；拆成逐页请求避免连续等待多次模型响应超过网关/函数超时（HTTP 524）。
 */
export const autoProcessPaperPage = (paperSubmissionId, pageId) =>
  callRaw(
    'paper.submission.autoPage',
    {
      paper_submission_id: paperSubmissionId || '',
      page_id: pageId || ''
    },
    { timeoutMs: 40000 }
  )
/** 学员提交整卷：只把图片与提交状态写入数据库并立即返回成功；方向判断/识别/切图由后台处理 */
export const submitPaperSubmission = (paperSubmissionId, reason) =>
  callRaw(
    'paper.submission.submit',
    {
      paper_submission_id: paperSubmissionId || '',
      reason: reason || ''
    },
    { timeoutMs: 30000 }
  )
/** 后台处理收尾：全部页面识别完成后按题切分并生成待初批逐题子提交（幂等，可重试） */
export const finalizePaperSubmission = (paperSubmissionId) =>
  callRaw(
    'paper.submission.finalize',
    { paper_submission_id: paperSubmissionId || '' },
    { timeoutMs: 40000 }
  )
/** 后台处理失败时记录原因到提交记录（不影响已成功入库的提交） */
export const reportPaperProcessingError = (paperSubmissionId, message) =>
  callRaw(
    'paper.submission.processError',
    { paper_submission_id: paperSubmissionId || '', message: message || '' },
    { timeoutMs: 15000 }
  )
/**
 * 提交前图片质量检查（清晰度/曝光/分辨率/空白）：由服务端解码像素判断，
 * 通过返回 { passed: true, metrics }；不符合抛出带 code/message 的错误（写明原因）。
 */
export const checkPaperImageQuality = (imageData) =>
  callRaw(
    'paper.submission.checkImage',
    { image_data: imageData || '' },
    { timeoutMs: 20000 }
  )
/** 学员删除自己的整卷提交记录（含逐题切片与原图页；已终审/报告阶段拒绝删除） */
export const removePaperSubmission = (paperSubmissionId) =>
  callRaw(
    'paper.submission.remove',
    { paper_submission_id: paperSubmissionId || '' },
    { timeoutMs: 30000 }
  )
/** 老师/管理员读取整卷批阅数据包（父提交 + 各题子提交/图片/审核快照） */
/** 管理端/老师端：整卷后台处理失败列表（仅员工；老师按班级范围过滤） */
export const getPaperProcessingIssues = () =>
  callRaw('paper.processing.issues', {}, { timeoutMs: 30000 })
/** 管理端/老师端：重试某条整卷的后台处理（重置失败次数并推进一段） */
export const retryPaperProcessingIssue = (submissionId) =>
  callRaw('paper.processing.retry', { submission_id: submissionId || '' }, { timeoutMs: 48000 })
/**
 * 管理端/老师端：在线页面心跳推进后台队列（方案 A）。
 * 教师/管理员页面处于可见状态时每 45~60 秒调一次；服务端有 20 秒共享节流，无积压时直接返回。
 * 不是业务数据接口，失败不影响页面；超时放宽到 45 秒（服务端最多推进 12 秒 + 网络）。
 */
export const tickPaperProcessingQueue = () =>
  callRaw('paper.processing.tick', {}, { timeoutMs: 45000 })
/** 管理端/老师端：整卷重新切分（作废旧切片，重新判方向/转正并识别题目与裁切；仅未开始批改时允许） */
export const resplitPaperSubmission = (submissionId) =>
  callRaw('paper.processing.retry', { submission_id: submissionId || '', resplit: true }, { timeoutMs: 48000 })
/** 老师/管理员：调整某道整卷切片题的切片展示顺序（page_ids 按新顺序） */
/** 管理员：删除整卷提交（软删除整卷、逐题切片、作答图片与审核记录；学员端不再显示） */
/** 管理员：恢复被旧版删除整卷提交误删的整卷提交（不传 id 恢复全部） */
export const restoreDeletedPaperSubmissions = (submissionId) =>
  callRaw(
    'paper.submission.restore',
    { submission_id: submissionId || '' },
    { timeoutMs: 50000 }
  )
export const deletePaperSubmission = (submissionId) =>
  callRaw(
    'paper.submission.delete',
    { submission_id: submissionId || '' },
    { timeoutMs: 48000 }
  )
export const reorderPaperSlices = (submissionId, pageIds) =>
  callRaw(
    'paper.slice.reorder',
    { submission_id: submissionId || '', page_ids: Array.isArray(pageIds) ? pageIds : [] },
    { timeoutMs: 30000 }
  )
export const getPaperSubmissionForTeacher = (submissionId) =>
  callRaw('paper.submission.get', { submission_id: submissionId || '' }, { timeoutMs: 48000 })

export const getReview = (submissionId) => callRaw('review.get', { submission_id: submissionId })
/** 标准化报告数据包（只读；报告模板在前端固定拼装，分数来自老师确认快照）
 * options.scope: 'paper'（默认，整卷）| 'question'（单题：仅聚合这道题） */
export const getPaperReport = (submissionId, options) =>
  callRaw(
    'report.paper.get',
    Object.assign(
      { submission_id: submissionId },
      options && options.scope ? { scope: options.scope } : {}
    )
  )
/** 根据批改结果生成报告（老师/管理员；只读快照拼装，不重算分数） */
export const generateGradeReport = (submissionId) =>
  callRaw('report.grade.generate', { submission_id: submissionId }, { timeoutMs: 30000 })
/** AI 个性化报告：基于老师终审最终结果 + 标准模板生成并落库（老师/管理员） */
export const generateAiReport = (submissionId) =>
  callRaw('report.ai.generate', { submission_id: submissionId }, { timeoutMs: 65000 })
/** AI 个性化报告列表（管理员报告管理页） */
export const listAiReports = (payload) => callRaw('report.ai.list', payload || {})
/** 读取单份 AI 个性化报告（管理员/老师） */
export const getAiReport = (payload) => callRaw('report.ai.get', payload || {})
/** 删除 AI 个性化报告（管理员，软删） */
export const removeAiReport = (reportId) =>
  callRaw('report.ai.remove', { report_id: reportId })
export const saveReview = (payload) => callRaw('review.save', payload)

export const listClasses = (payload) => callRaw('class.list', payload)
export const listClassMembers = (classId) => callRaw('class.members', { class_id: classId })
export const createClass = (payload) => callRaw('class.create', payload)

/* ------------------------------------------------------------------ */
/* Rubric（采分点知识库）                                              */
/* ------------------------------------------------------------------ */

export const listRubrics = (payload) => callRaw('rubric.list', payload)
export const getRubric = (rubricId, version) => callRaw('rubric.get', { rubric_id: rubricId, version })
export const importRubric = (payload) => callRaw('rubric.import', payload)

/* ------------------------------------------------------------------ */
/* AI 初批（取证 + 后端机械计分）                                      */
/* ------------------------------------------------------------------ */

export const aiGrade = (payload) => callRaw('ai.grade', payload, { timeoutMs: 58000 })

/* ------------------------------------------------------------------ */
/* OCR 云端能力（方案A 云函数 Tesseract + 方案B 视觉模型）                 */
/* 统一入口：清洗评分标准/试卷扫描版 PDF、学员作答图片识别                   */
/* ------------------------------------------------------------------ */

/** 云端识别一组图片（data URL，最多 3 张/次，单张约 3MB 上限）；返回 {text,pages,provider,...} */
export const ocrRecognize = (images, options) =>
  callRaw(
    'ocr.recognize',
    {
      images: Array.isArray(images) ? images : [],
      purpose: (options && options.purpose) || 'general'
    },
    { timeoutMs: 58000 }
  )

/* ------------------------------------------------------------------ */
/* 模型 API 管理 + 应用绑定（仅管理员）                                  */
/* 密钥只保存服务端、接口只返回掩码；绑定只能从服务已拉取的模型列表选择       */
/* ------------------------------------------------------------------ */

/** 读取模型 API 服务、已拉取模型、应用绑定与 OCR 模式（不含密钥原文） */
export const getModelConfig = () => callRaw('config.model.get')
/**
 * 新增/编辑模型 API 服务：{ id?, name, provider, endpoint, models_url?, api_key, note, assume_vision }
 * 服务端会先真实请求 /models 拉取可用模型；失败时返回 MODEL_DISCOVERY_* 错误
 */
export const saveModelConfig = (payload) =>
  callRaw('config.model.save', payload || {}, { timeoutMs: 40000 })
/** 刷新某个服务已拉取的模型列表（后端请求 /models，需 15 秒左右） */
export const refreshModelConfig = (serviceId) =>
  callRaw('config.model.refresh', { service_id: serviceId || '' }, { timeoutMs: 40000 })
/** 删除模型 API 服务（自动解除引用它的应用绑定） */
export const removeModelConfig = (serviceId) =>
  callRaw('config.model.remove', { service_id: serviceId || '' })
/** 保存应用绑定与 OCR 模式：{ bindings: { appId: { service_id, model_id } | null }, ocr_mode } */
export const bindModelConfig = (payload) => callRaw('config.model.bind', payload || {})
/** 测试某服务下具体模型的连通性（真实请求，最长约 35 秒） */
export const testModelConfig = (serviceId, modelId) =>
  callRaw(
    'config.model.test',
    { service_id: serviceId || '', model_id: modelId || '' },
    { timeoutMs: 40000 }
  )
/** 方案 B：外部定时批处理调度凭证状态（仅管理员；只返回摘要，无明文无哈希） */
export const getProcessingToken = () => callRaw('config.processing.token.get')
/** 生成 / 轮换调度凭证（仅管理员；明文只返回一次，旧凭证立即失效） */
export const rotateProcessingToken = () => callRaw('config.processing.token.rotate')
/** 停用调度凭证（仅管理员；external cron 立即被拒绝） */
export const disableProcessingToken = () => callRaw('config.processing.token.disable')
/** 腾讯云 OCR 题号锚点配置（仅管理员；密钥只返回掩码） */
export const getOcrAnchorConfig = () => callRaw('config.ocr.anchor.get')
/** 保存腾讯云 OCR 题号锚点配置（仅管理员；secret 留空表示沿用已保存值） */
export const saveOcrAnchorConfig = (payload) => callRaw('config.ocr.anchor.save', payload || {})

/* ------------------------------------------------------------------ */
/* 学员身份（自建，不使用平台员工身份）                                 */
/* 凭证存 localStorage，随每个请求带上；不存任何密钥                     */
/* ------------------------------------------------------------------ */

const STUDENT_TOKEN_KEY = 'ses_student_token'

export function readStudentToken() {
  try {
    return window.localStorage.getItem(STUDENT_TOKEN_KEY) || ''
  } catch (error) {
    return ''
  }
}

export function writeStudentToken(token) {
  try {
    if (token) window.localStorage.setItem(STUDENT_TOKEN_KEY, token)
    else window.localStorage.removeItem(STUDENT_TOKEN_KEY)
  } catch (error) {
    // 隐私模式禁用 storage 时忽略：本次会话仍可用内存中的值
  }
}

/**
 * 学员登录。
 *
 * 必须走 allowAnonymous：这一步的目的就是"取得凭证"，
 * 此时还没有 token，若按常规要求已登录，就会永远拿不到凭证（先有鸡还是先有蛋）。
 */
export const studentLogin = (inviteCode, name, phoneSuffix) =>
  callRaw(
    'student.login',
    {
      invite_code: inviteCode,
      name: name,
      phone_suffix: phoneSuffix
    },
    { allowAnonymous: true }
  )

export const studentMe = () => callRaw('student.me', { student_token: readStudentToken() })

export const studentLogout = () => callRaw('student.logout', { student_token: readStudentToken() })

/* 以下为老师/管理员管理学员名单 */
export const getClassInviteCode = (classId, regenerate) =>
  callRaw('class.inviteCode', { class_id: classId, regenerate: regenerate === true })

export const addStudent = (classId, name, phoneSuffix, studentNo) =>
  callRaw('class.addStudent', {
    class_id: classId,
    name: name,
    phone_suffix: phoneSuffix,
    student_no: studentNo || ''
  })

export const listStudents = (classId) => callRaw('student.list', { class_id: classId })

export const setStudentStatus = (studentId, status) =>
  callRaw('student.setStatus', { student_id: studentId, status })
