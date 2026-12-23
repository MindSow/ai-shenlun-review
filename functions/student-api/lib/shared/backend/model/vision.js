'use strict'

/**
 * 多模态（图片 + 文本）模型调用底座：纯传输，无业务提示词、无密钥来源。
 *
 * - 支持 OpenAI 兼容 chat/completions 的 content 数组（text + image_url）；
 * - 统一超时（覆盖响应体读取）、状态码/非法 JSON 归一化为带 code 的错误；
 * - 已知服务商（dashscope/qwen、deepseek）附带关闭思考参数；
 * - 返回 content / reasoning / usage / model；不打印图片、密钥或正文。
 */

const { contentText } = require('./chat')

/** 仅对已知服务商附带「关闭思考」参数；未知返回 null（不冒险加私有字段） */
function buildThinkingDisabledPatch(endpoint, model) {
  const haystack = String(endpoint || '').toLowerCase() + ' ' + String(model || '').toLowerCase()
  if (haystack.includes('dashscope') || haystack.includes('qwen')) return { enable_thinking: false }
  if (haystack.includes('deepseek')) return { thinking: { type: 'disabled' } }
  return null
}

/**
 * @param {{endpoint:string, apiKey:string, model:string, promptText:string, dataUrl:string, maxTokens?:number, timeoutMs?:number, codes?:{timeout?:string,requestFailed?:string,httpError?:string,badResponse?:string}}} input
 * @returns {Promise<{content:string, reasoning:string, usage:object|null, elapsed_ms:number, model:string, finish_reason:string}>}
 */
async function callVisionJson(input) {
  const safe = input && typeof input === 'object' ? input : {}
  const endpoint = String(safe.endpoint || '').trim()
  const apiKey = String(safe.apiKey || '').trim()
  const model = String(safe.model || '').trim()
  const codes = Object.assign(
    {
      timeout: 'VISION_TIMEOUT',
      requestFailed: 'VISION_REQUEST_FAILED',
      httpError: 'VISION_HTTP_ERROR',
      badResponse: 'VISION_BAD_RESPONSE'
    },
    safe.codes && typeof safe.codes === 'object' ? safe.codes : {}
  )
  if (!endpoint || !apiKey || !model) {
    const error = new Error('视觉模型接口/模型/密钥未配置')
    error.code = 'VISION_NOT_CONFIGURED'
    throw error
  }
  const timeoutMs =
    Number.isFinite(Number(safe.timeoutMs)) && Number(safe.timeoutMs) > 0 ? Math.floor(Number(safe.timeoutMs)) : 10000
  const maxTokens =
    Number.isFinite(Number(safe.maxTokens)) && Number(safe.maxTokens) > 0 ? Math.floor(Number(safe.maxTokens)) : 600
  const body = Object.assign(
    {
      model: model,
      temperature: 0,
      max_tokens: maxTokens,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: String(safe.promptText || '') },
            { type: 'image_url', image_url: { url: String(safe.dataUrl || '') } }
          ]
        }
      ]
    },
    buildThinkingDisabledPatch(endpoint, model) || {}
  )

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
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
        body: JSON.stringify(body),
        signal: controller.signal
      })
      rawText = await response.text()
    } catch (error) {
      const aborted = error && error.name === 'AbortError'
      const failure = new Error(aborted ? '视觉模型请求超时' : '视觉模型请求失败')
      failure.code = aborted ? codes.timeout : codes.requestFailed
      throw failure
    }
  } finally {
    // 超时计时必须覆盖响应体读取完成，避免上游发完响应头后卡住响应体导致函数悬挂
    clearTimeout(timer)
  }
  const elapsedMs = Date.now() - startedAt

  if (!response.ok) {
    const failure = new Error('视觉模型返回 HTTP ' + response.status)
    failure.code = codes.httpError
    failure.detail = { status: response.status }
    throw failure
  }
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    const failure = new Error('视觉模型返回体不是合法 JSON')
    failure.code = codes.badResponse
    throw failure
  }
  const choice = parsed && Array.isArray(parsed.choices) ? parsed.choices[0] : null
  const message = choice && choice.message && typeof choice.message === 'object' ? choice.message : {}
  const content = contentText(message.content)
  const reasoning = contentText(
    message.reasoning_content !== undefined ? message.reasoning_content : message.reasoning
  )
  return {
    content: content,
    reasoning: reasoning,
    usage: (parsed && parsed.usage) || null,
    elapsed_ms: elapsedMs,
    model: (parsed && parsed.model) || model,
    finish_reason: String((choice && choice.finish_reason) || '')
  }
}

/* ESM-BRIDGE:START */
module.exports = { buildThinkingDisabledPatch, callVisionJson }
/* ESM-BRIDGE:END */
