'use strict'

/**
 * 通用模型调用底座（纯传输层，无业务提示词、无密钥来源）。
 *
 * - 只接收调用方解析好的 endpoint / apiKey / model / messages；
 * - 统一超时（覆盖响应体读取）、错误归一化、响应解析；
 * - 兼容 content 为字符串或分段数组、读取推理内容单列不冒充最终答案；
 * - 不写日志、不回显密钥。
 */

function contentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = content
      .map(function (item) {
        if (typeof item === 'string') return item
        if (item && typeof item.text === 'string') return item.text
        if (item && typeof item.content === 'string') return item.content
        return ''
      })
      .filter(Boolean)
    return parts.join('\n')
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text
    if (typeof content.content === 'string') return content.content
  }
  return ''
}

function chatError(code, message, detail) {
  const error = new Error(message)
  error.code = code
  error.detail = detail || null
  return error
}

/**
 * 调用 OpenAI 兼容 chat/completions（JSON 对象输出模式）。
 * @param {{endpoint:string, apiKey:string, model:string, messages:Array, maxTokens?:number, timeoutMs?:number, temperature?:number, responseFormat?:object, extraBody?:object}} input
 * @returns {Promise<{content:string, reasoning:string, usage:object|null, elapsed_ms:number, model:string, finish_reason:string}>}
 */
async function callChatCompletion(input) {
  const safe = input && typeof input === 'object' ? input : {}
  const endpoint = String(safe.endpoint || '').trim()
  const apiKey = String(safe.apiKey || '').trim()
  if (!endpoint || !apiKey) {
    throw chatError('AI_CONFIG_MISSING', '模型接口地址或密钥未配置')
  }
  const model = String(safe.model || '').trim()
  const timeoutMs =
    Number.isFinite(Number(safe.timeoutMs)) && Number(safe.timeoutMs) > 0
      ? Math.floor(Number(safe.timeoutMs))
      : 45000
  const maxTokens =
    Number.isFinite(Number(safe.maxTokens)) && Number(safe.maxTokens) > 0
      ? Math.floor(Number(safe.maxTokens))
      : 4000
  const body = Object.assign(
    {
      model: model,
      messages: safe.messages,
      temperature: Number.isFinite(Number(safe.temperature)) ? Number(safe.temperature) : 0,
      max_tokens: maxTokens
    },
    safe.responseFormat ? { response_format: safe.responseFormat } : {},
    safe.extraBody && typeof safe.extraBody === 'object' ? safe.extraBody : {}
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
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + apiKey
        },
        body: JSON.stringify(body),
        signal: controller.signal
      })
      rawText = await response.text()
    } catch (error) {
      const aborted = error && error.name === 'AbortError'
      throw chatError(
        aborted ? 'AI_TIMEOUT' : 'AI_REQUEST_FAILED',
        aborted ? 'AI 调用超时' : 'AI 调用失败',
        { message: (error && error.message) || String(error) }
      )
    }
  } finally {
    // 超时计时必须覆盖响应体读取完成，避免上游发完响应头后卡住响应体导致函数悬挂
    clearTimeout(timer)
  }

  const elapsedMs = Date.now() - startedAt

  if (!response.ok) {
    throw chatError('AI_HTTP_ERROR', 'AI 服务返回非 2xx', {
      status: response.status,
      body: rawText.slice(0, 600)
    })
  }

  let payload
  try {
    payload = JSON.parse(rawText)
  } catch (error) {
    throw chatError('AI_BAD_RESPONSE', 'AI 返回体不是合法 JSON', { body: rawText.slice(0, 600) })
  }

  const choice = payload && payload.choices && payload.choices[0] ? payload.choices[0] : {}
  const message = choice && choice.message && typeof choice.message === 'object' && !Array.isArray(choice.message)
    ? choice.message
    : {}
  const content = contentText(message.content)
  const reasoning = contentText(
    message.reasoning_content !== undefined ? message.reasoning_content : message.reasoning
  )
  return {
    content: content,
    reasoning: reasoning,
    usage: (payload && payload.usage) || null,
    elapsed_ms: elapsedMs,
    model: (payload && payload.model) || model,
    finish_reason: String((choice && choice.finish_reason) || '')
  }
}

/* ESM-BRIDGE:START */
module.exports = { contentText, chatError, callChatCompletion }
/* ESM-BRIDGE:END */
