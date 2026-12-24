'use strict'

/**
 * 腾讯云 API 3.0 请求签名（TC3-HMAC-SHA256）纯函数。
 *
 * 为什么单独成文件：签名是确定性纯逻辑（输入相同 → 输出相同），可以脱离网络单测；
 * 真正的 HTTPS 调用在 functions/student-api/lib/tencentOcr.js。
 *
 * 约束：
 * - 密钥只在调用方内存中出现，不写日志、不上报、不落库；
 * - 不依赖任何第三方包，只用 node:crypto。
 */

const crypto = require('node:crypto')

const TC3_ALGORITHM = 'TC3-HMAC-SHA256'
const TC3_CONTENT_TYPE = 'application/json; charset=utf-8'
const TC3_SERVICE = 'ocr'
const TC3_VERSION = '2018-11-19'
const TC3_HOST = 'ocr.tencentcloudapi.com'
const TC3_DEFAULT_REGION = 'ap-guangzhou'

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex')
}

function hmacSha256(key, message) {
  return crypto.createHmac('sha256', key).update(message).digest()
}

/** UTC 日期（yyyy-mm-dd），按时间戳换算而不是本地时区 */
function utcDateOf(timestamp) {
  return new Date(Number(timestamp) * 1000).toISOString().slice(0, 10)
}

function tc3Error(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

/**
 * 生成腾讯云 OCR API 的请求头（含 Authorization）。
 *
 * @param {object} options
 * @param {string} options.secretId
 * @param {string} options.secretKey
 * @param {string} options.action    例如 GeneralHandwritingOCR
 * @param {object|string} options.payload 请求体（对象会被 JSON.stringify）
 * @param {number} [options.timestamp] 秒级时间戳；缺省取当前时间
 * @param {string} [options.region]   默认 ap-guangzhou
 * @param {string} [options.host]     默认 ocr.tencentcloudapi.com
 * @param {string} [options.version]  默认 2018-11-19
 * @returns {{headers:object,payloadText:string,timestamp:number,date:string,scope:string,signature:string}}
 */
function buildTc3Headers(options) {
  const o = options && typeof options === 'object' ? options : {}
  const secretId = String(o.secretId || '').trim()
  const secretKey = String(o.secretKey || '').trim()
  const action = String(o.action || '').trim()
  const host = String(o.host || TC3_HOST)
  const region = String(o.region || TC3_DEFAULT_REGION)
  const version = String(o.version || TC3_VERSION)
  const service = TC3_SERVICE
  if (!secretId || !secretKey) throw tc3Error('TC3_CREDENTIAL_MISSING', '缺少腾讯云 SecretId / SecretKey')
  if (!action) throw tc3Error('TC3_ACTION_MISSING', '缺少腾讯云 API Action')

  const timestamp = Number(o.timestamp) > 0 ? Math.floor(Number(o.timestamp)) : Math.floor(Date.now() / 1000)
  const date = utcDateOf(timestamp)
  const payloadText = typeof o.payload === 'string' ? o.payload : JSON.stringify(o.payload || {})

  // 1) 拼接规范请求串：POST / 固定，content-type/host 两个头部参与签名
  const canonicalHeaders = 'content-type:' + TC3_CONTENT_TYPE + '\n' + 'host:' + host + '\n'
  const signedHeaders = 'content-type;host'
  const canonicalRequest =
    'POST\n' +
    '/\n' +
    '\n' +
    canonicalHeaders +
    '\n' +
    signedHeaders +
    '\n' +
    sha256Hex(payloadText)

  // 2) 待签字符串
  const scope = date + '/' + service + '/tc3_request'
  const stringToSign =
    TC3_ALGORITHM + '\n' + timestamp + '\n' + scope + '\n' + sha256Hex(canonicalRequest)

  // 3) 逐级派生签名密钥：TC3 + SecretKey → date → service → tc3_request
  const secretDate = hmacSha256('TC3' + secretKey, date)
  const secretService = hmacSha256(secretDate, service)
  const secretSigning = hmacSha256(secretService, 'tc3_request')
  const signature = crypto.createHmac('sha256', secretSigning).update(stringToSign).digest('hex')

  const authorization =
    TC3_ALGORITHM +
    ' Credential=' + secretId + '/' + scope +
    ', SignedHeaders=' + signedHeaders +
    ', Signature=' + signature

  const headers = {
    Authorization: authorization,
    'Content-Type': TC3_CONTENT_TYPE,
    Host: host,
    'X-TC-Action': action,
    'X-TC-Version': version,
    'X-TC-Timestamp': String(timestamp),
    'X-TC-Region': region
  }

  return { headers: headers, payloadText: payloadText, timestamp: timestamp, date: date, scope: scope, signature: signature }
}

module.exports = {
  TC3_ALGORITHM: TC3_ALGORITHM,
  TC3_CONTENT_TYPE: TC3_CONTENT_TYPE,
  TC3_SERVICE: TC3_SERVICE,
  TC3_VERSION: TC3_VERSION,
  TC3_HOST: TC3_HOST,
  TC3_DEFAULT_REGION: TC3_DEFAULT_REGION,
  sha256Hex: sha256Hex,
  utcDateOf: utcDateOf,
  buildTc3Headers: buildTc3Headers
}
