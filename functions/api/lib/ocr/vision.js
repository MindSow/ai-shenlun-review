'use strict'

/**
 * 方案B：第三方 OCR / 视觉模型（OpenAI 兼容 chat/completions 多模态接口）。
 *
 * 配置来自服务端（应用设置页保存于 app_config 或环境变量）：
 *   vision.endpoint / vision.model / vision.apiKey
 * 图片以 data URL 形式随请求发送，密钥只在服务端请求头使用，不回传前端、不写日志。
 */

function providerError(code, message, detail) {
  const err = new Error(message)
  err.code = code
  err.detail = detail || null
  return err
}

const OCR_PROMPT = [
  '请逐字识别图片中的所有文字，按原始阅读顺序输出。',
  '只输出识别出的文字内容，不要解释、不要 JSON、不要 markdown 代码块。',
  '保持自然分段；无法辨认的字用 □ 表示，不要编造内容。'
].join('\n')

function stripCodeFence(text) {
  let out = String(text || '').trim()
  const fence = out.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/)
  if (fence) out = fence[1].trim()
  return out
}

function contentToText(content) {
  if (typeof content === 'string') return stripCodeFence(content)
  if (Array.isArray(content)) {
    const parts = content
      .map((item) => {
        if (typeof item === 'string') return item
        if (item && typeof item.text === 'string') return item.text
        return ''
      })
      .filter(Boolean)
    return stripCodeFence(parts.join('\n'))
  }
  return ''
}

/**
 * 调用视觉模型识别一张图片。
 * @param {{dataUrl:string, mime:string}} parsed
 * @param {{settings:object, timeoutMs?:number}} context
 * @returns {Promise<{text:string}>}
 */
async function recognizeWithVision(parsed, context) {
  const ctx = context && typeof context === 'object' ? context : {}
  const vision = ctx.settings && ctx.settings.vision ? ctx.settings.vision : {}
  const endpoint = String(vision.endpoint || '').trim()
  const model = String(vision.model || '').trim()
  const apiKey = String(vision.apiKey || '').trim()
  if (!endpoint || !model || !apiKey) {
    throw providerError(
      'OCR_VISION_NOT_CONFIGURED',
      '方案B尚未配置完整（接口地址 / 模型 / API Key），请管理员在「应用设置」填写或使用方案A'
    )
  }
  if (!/^https:\/\//i.test(endpoint)) {
    throw providerError('OCR_VISION_ENDPOINT_INVALID', '方案B接口地址必须以 https:// 开头')
  }

  const timeoutMs = Number(ctx.timeoutMs) > 0 ? Math.min(Number(ctx.timeoutMs), 50000) : 40000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let rawText = ''
  let response
  const startedAt = Date.now()
  try {
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + apiKey
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 4000,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: OCR_PROMPT },
                { type: 'image_url', image_url: { url: parsed.dataUrl } }
              ]
            }
          ]
        }),
        signal: controller.signal
      })
      rawText = await response.text()
    } catch (error) {
      const aborted = error && error.name === 'AbortError'
      throw providerError(
        aborted ? 'OCR_TIMEOUT' : 'OCR_REQUEST_FAILED',
        aborted ? '方案B识别超时' : '方案B请求失败',
        { message: (error && error.message) || String(error) }
      )
    }
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    throw providerError('OCR_HTTP_ERROR', '方案B返回非 2xx（HTTP ' + response.status + '）', {
      status: response.status,
      body: rawText.slice(0, 400),
      elapsed_ms: Date.now() - startedAt
    })
  }

  let payload
  try {
    payload = JSON.parse(rawText)
  } catch (error) {
    throw providerError('OCR_BAD_RESPONSE', '方案B返回体不是合法 JSON', { body: rawText.slice(0, 400) })
  }
  const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null
  const content = choice && choice.message ? choice.message.content : ''
  const text = contentToText(content)
  if (!text) {
    throw providerError('OCR_EMPTY', '方案B未返回可识别的文字', {
      finish_reason: choice ? choice.finish_reason : '',
      elapsed_ms: Date.now() - startedAt
    })
  }
  return { text, model: payload.model || model }
}

/**
 * 连通性测试：发一张 1x1 白底 PNG 与「只回复 OK」提示，验证接口地址/模型/密钥连通。
 * 不用于识别真实内容，只验证 2xx 与响应结构。
 */
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAFAAAAAoCAIAAADmAupWAAAAR0lEQVR4nO3PAQ0AIAzAsPs3DS5OMloF25zPzOuAbYbrDNcZrjNcZ7jOcJ3hOsN1husM1xmuM1xnuM5wneE6w3WG6wzXGa67T4NcrOV+4nwAAAAASUVORK5CYII='

async function pingVision(settings, options) {
  const vision = settings && settings.vision ? settings.vision : settings || {}
  const endpoint = String(vision.endpoint || '').trim()
  const model = String(vision.model || '').trim()
  const apiKey = String(vision.apiKey || '').trim()
  if (!endpoint || !model || !apiKey) {
    throw providerError('OCR_VISION_NOT_CONFIGURED', '方案B尚未配置完整（接口地址 / 模型 / API Key）')
  }
  const timeoutMs = options && Number(options.timeoutMs) > 0 ? Math.min(Number(options.timeoutMs), 45000) : 25000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const startedAt = Date.now()
  let response
  let rawText = ''
  try {
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 16,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: '这是连通性测试，请只回复 OK。' },
                { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }
              ]
            }
          ]
        }),
        signal: controller.signal
      })
      rawText = await response.text()
    } catch (error) {
      const aborted = error && error.name === 'AbortError'
      throw providerError(
        aborted ? 'OCR_TIMEOUT' : 'OCR_REQUEST_FAILED',
        aborted ? '方案B连通性测试超时' : '无法连接到方案B接口',
        { message: (error && error.message) || String(error) }
      )
    }
  } finally {
    clearTimeout(timer)
  }
  const elapsedMs = Date.now() - startedAt
  if (!response.ok) {
    throw providerError('OCR_HTTP_ERROR', '方案B返回非 2xx（HTTP ' + response.status + '）', {
      status: response.status,
      body: rawText.slice(0, 400),
      elapsed_ms: elapsedMs
    })
  }
  let parsed = null
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    throw providerError('OCR_BAD_RESPONSE', '方案B返回体不是合法 JSON', { body: rawText.slice(0, 400) })
  }
  const choice = parsed && Array.isArray(parsed.choices) ? parsed.choices[0] : null
  return {
    ok: true,
    status: response.status,
    model: (parsed && parsed.model) || model,
    elapsed_ms: elapsedMs,
    reply: contentToText(choice && choice.message ? choice.message.content : '').slice(0, 80)
  }
}

module.exports = {
  OCR_PROMPT,
  TINY_PNG_DATA_URL,
  contentToText,
  recognizeWithVision,
  pingVision
}
