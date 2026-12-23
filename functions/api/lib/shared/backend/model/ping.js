'use strict'

/**
 * 模型连通性测试传输（纯传输，无业务提示词、无密钥来源）。
 * 成功后返回 { status, model, reply, elapsed_ms }；失败抛带 code 的错误。
 */

const { contentText } = require('./chat')

/**
 * @param {{endpoint:string, model:string, apiKey:string, timeoutMs?:number}} input
 */
async function pingText(input) {
  const safe = input && typeof input === 'object' ? input : {}
  const endpoint = String(safe.endpoint || '').trim()
  const modelName = String(safe.model || '').trim()
  const apiKey = String(safe.apiKey || '').trim()
  if (!endpoint || !modelName || !apiKey) {
    const missing = new Error('模型配置不完整（接口地址 / 模型名 / 密钥缺失）')
    missing.code = 'MODEL_NOT_READY'
    throw missing
  }
  const timeoutMs =
    Number.isFinite(Number(safe.timeoutMs)) && Number(safe.timeoutMs) > 0
      ? Math.min(Math.floor(Number(safe.timeoutMs)), 45000)
      : 30000
  const controller = new AbortController()
  const timer = setTimeout(function () {
    controller.abort()
  }, timeoutMs)
  const startedAt = Date.now()
  let response
  let rawText = ''
  try {
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + apiKey
        },
        body: JSON.stringify({
          model: modelName,
          messages: [{ role: 'user', content: '连通性测试，请只回复 OK' }],
          max_tokens: 8,
          temperature: 0
        }),
        signal: controller.signal
      })
      rawText = await response.text()
    } catch (error) {
      const aborted = error && error.name === 'AbortError'
      const failure = new Error(aborted ? '模型连通性测试超时' : '无法连接到模型接口')
      failure.code = aborted ? 'MODEL_TEST_TIMEOUT' : 'MODEL_TEST_REQUEST_FAILED'
      failure.detail = { message: (error && error.message) || String(error) }
      throw failure
    }
  } finally {
    // 超时计时必须覆盖响应体读取完成
    clearTimeout(timer)
  }

  const elapsedMs = Date.now() - startedAt
  if (!response.ok) {
    const failure = new Error('模型接口返回非 2xx（HTTP ' + response.status + '）')
    failure.code = 'MODEL_HTTP_ERROR'
    failure.detail = { status: response.status, body: rawText.slice(0, 400), elapsed_ms: elapsedMs }
    throw failure
  }
  let parsed = null
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    const failure = new Error('模型接口返回体不是合法 JSON（请确认填写的是 chat/completions 接口地址）')
    failure.code = 'MODEL_BAD_RESPONSE'
    failure.detail = { body: rawText.slice(0, 400), elapsed_ms: elapsedMs }
    throw failure
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.choices)) {
    const failure = new Error('模型接口返回体缺少 choices（请确认填写的是 OpenAI 兼容 chat/completions 接口地址）')
    failure.code = 'MODEL_BAD_RESPONSE'
    failure.detail = { body: rawText.slice(0, 400), elapsed_ms: elapsedMs }
    throw failure
  }
  const member = parsed.choices[0] && parsed.choices[0].message ? parsed.choices[0].message : null
  return {
    status: response.status,
    model: parsed.model || modelName,
    reply: contentText(member ? member.content : '').slice(0, 80),
    elapsed_ms: elapsedMs
  }
}

/* ESM-BRIDGE:START */
module.exports = { pingText }
/* ESM-BRIDGE:END */
