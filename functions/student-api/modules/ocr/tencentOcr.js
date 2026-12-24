'use strict'

/**
 * 腾讯云 OCR 客户端（学员端 HTTP 函数侧）。
 *
 * 位置：student-api 的 modules/ocr（与 modules/model 的视觉传输同一层；lib/ 下只放 shared 副本）；
 * 整卷切分的 autoPage / 后台处理都在 student-api 内完成（与视觉模型 ocr_vision 同一路径）；
 * 腾讯云 OCR 走公网 HTTPS + TC3 签名，不依赖 CloudBase SDK，也不依赖 api 函数。
 *
 * 只做三件事：拼请求、发请求、把腾讯云的 Error 归一化成带 code 的错误。
 * 业务语义（题号锚点/切分/闸门）在 shared/backend/imaging/anchorLayout.js，签名在 shared/backend/imaging/tc3.js。
 * 密钥只在内存中使用，不写日志、不返回给前端。
 */

const tc3 = require('../../lib/shared/backend/imaging/tc3')

const TENCENT_OCR_ENDPOINT = 'https://' + tc3.TC3_HOST + '/'
const DEFAULT_TIMEOUT_MS = 12000
/** 腾讯云 OCR 单图 base64 上限（7MB）；超过直接拒绝，不浪费一次调用 */
const MAX_IMAGE_BASE64_CHARS = 7 * 1024 * 1024

const OCR_ACTIONS = Object.freeze({
  generalHandwriting: 'GeneralHandwritingOCR',
  generalAccurate: 'GeneralAccurateOCR',
  questionSplit: 'QuestionSplitOCR'
})

function ocrError(code, message, detail) {
  const err = new Error(message)
  err.code = code
  err.detail = detail || null
  return err
}

/** data URL 或纯 base64 → 纯 base64 */
function extractBase64(dataUrl) {
  const text = String(dataUrl === undefined || dataUrl === null ? '' : dataUrl).trim()
  if (!text) return ''
  const m = text.match(/^data:[^;]+;base64,([\s\S]+)$/)
  if (m) return m[1].replace(/\s+/g, '')
  return /^[A-Za-z0-9+/=]+$/.test(text) ? text : ''
}

/**
 * 调用腾讯云 OCR（TC3 签名 + POST JSON）。
 *
 * @param {object} options
 * @param {string} options.action         如 GeneralHandwritingOCR
 * @param {string} options.imageBase64    纯 base64（不含 data: 前缀）
 * @param {string} options.secretId
 * @param {string} options.secretKey
 * @param {string} [options.region]
 * @param {number} [options.timeoutMs]
 * @param {object} [options.payloadExtra] 附加请求字段（例如 WordsType: 0）
 * @returns {Promise<object>} 腾讯云 Response 对象（含 TextDetections / Angle / RequestId）
 */
async function callTencentOcr(options) {
  const o = options && typeof options === 'object' ? options : {}
  const action = String(o.action || '').trim()
  const imageBase64 = String(o.imageBase64 || '').trim()
  if (!o.secretId || !o.secretKey) {
    throw ocrError('OCR_TENCENT_NOT_CONFIGURED', '未配置腾讯云 OCR 密钥（SecretId / SecretKey）')
  }
  if (!action) throw ocrError('OCR_TENCENT_BAD_ARGUMENT', '缺少腾讯云 OCR Action')
  if (!imageBase64) throw ocrError('OCR_TENCENT_NO_IMAGE', '缺少待识别的图片')
  if (imageBase64.length > MAX_IMAGE_BASE64_CHARS) {
    throw ocrError('OCR_TENCENT_IMAGE_TOO_LARGE', '图片过大（base64 超过 7MB），已跳过腾讯云 OCR', { chars: imageBase64.length })
  }

  const payload = Object.assign({ ImageBase64: imageBase64 }, o.payloadExtra && typeof o.payloadExtra === 'object' ? o.payloadExtra : {})
  const signed = tc3.buildTc3Headers({
    secretId: o.secretId,
    secretKey: o.secretKey,
    action: action,
    payload: payload,
    region: o.region
  })

  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(function () { controller.abort() }, timeoutMs)
  let response
  try {
    response = await fetch(TENCENT_OCR_ENDPOINT, {
      method: 'POST',
      headers: signed.headers,
      body: signed.payloadText,
      signal: controller.signal
    })
  } catch (error) {
    clearTimeout(timer)
    if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
      throw ocrError('OCR_TENCENT_TIMEOUT', '腾讯云 OCR 请求超时（' + timeoutMs + 'ms）', { action: action })
    }
    throw ocrError('OCR_TENCENT_REQUEST_FAILED', '腾讯云 OCR 请求失败：' + ((error && error.message) || '网络错误'), { action: action })
  }
  clearTimeout(timer)

  let data
  try {
    data = await response.json()
  } catch (error) {
    throw ocrError('OCR_TENCENT_BAD_RESPONSE', '腾讯云 OCR 返回体不是合法 JSON', { status: response.status, action: action })
  }
  const body = data && data.Response && typeof data.Response === 'object' ? data.Response : data
  if (body && body.Error) {
    throw ocrError('OCR_TENCENT_API_ERROR', String(body.Error.Message || '腾讯云 OCR 返回错误'), {
      action: action,
      code: String(body.Error.Code || ''),
      request_id: body.RequestId ? String(body.RequestId) : ''
    })
  }
  if (!response.ok) {
    throw ocrError('OCR_TENCENT_HTTP_ERROR', '腾讯云 OCR HTTP ' + response.status, { action: action })
  }
  if (!body || typeof body !== 'object') {
    throw ocrError('OCR_TENCENT_BAD_RESPONSE', '腾讯云 OCR 返回体为空', { action: action })
  }
  return body
}

/** 通用手写识别：行坐标 + 题号锚点（主引擎） */
function recognizeHandwriting(options) {
  return callTencentOcr(Object.assign({}, options, { action: OCR_ACTIONS.generalHandwriting }))
}

/** 高精度版：行坐标 + 文本（副引擎，比较锚点坐标用；注意只用 WordsType=0，WordsType=1 会整页塌成 1 框） */
function recognizeAccurate(options) {
  const o = Object.assign({}, options)
  const extra = Object.assign({ WordsType: 0 }, o.payloadExtra && typeof o.payloadExtra === 'object' ? o.payloadExtra : {})
  return callTencentOcr(Object.assign({}, o, { action: OCR_ACTIONS.generalAccurate, payloadExtra: extra }))
}

module.exports = {
  OCR_ACTIONS: OCR_ACTIONS,
  MAX_IMAGE_BASE64_CHARS: MAX_IMAGE_BASE64_CHARS,
  extractBase64: extractBase64,
  callTencentOcr: callTencentOcr,
  recognizeHandwriting: recognizeHandwriting,
  recognizeAccurate: recognizeAccurate
}
