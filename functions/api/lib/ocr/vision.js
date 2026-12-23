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
  '请逐字识别图片中的所有文字（含手写内容），按原始阅读顺序完整输出，一行都不要漏，不要省略、总结或改写。',
  '这是阅卷转录：看到什么字就写什么字，不要按常识纠错、补写或润色，也不要把两页内容合并成一段。',
  '只输出识别出的文字内容，不要解释、不要 JSON、不要 markdown 代码块。',
  '保留原始换行与题号；仅对确实无法辨认的字用 □ 表示，不要编造内容。',
  '忽略图片中的水印、相机/应用水印、时间戳、页码装饰和边框文字（半透明叠字、角落 logo/水印一律不要转录），只转录作答正文。'
].join('\n')

function stripCodeFence(text) {
  let out = String(text || '').trim()
  const fence = out.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/)
  if (fence) out = fence[1].trim()
  return out
}

/** 去掉推理模型偶发混进正文的思考标签，避免把思考过程当识别结果 */
function stripReasoningTags(text) {
  return String(text || '')
    .replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '')
    .trim()
}

function contentToText(content) {
  if (typeof content === 'string') return stripCodeFence(stripReasoningTags(content))
  if (Array.isArray(content)) {
    const parts = content
      .map((item) => {
        if (typeof item === 'string') return item
        if (item && typeof item.text === 'string') return item.text
        if (item && typeof item.content === 'string') return item.content
        return ''
      })
      .filter(Boolean)
    return stripCodeFence(stripReasoningTags(parts.join('\n')))
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return stripCodeFence(stripReasoningTags(content.text))
    if (typeof content.content === 'string') return stripCodeFence(stripReasoningTags(content.content))
  }
  return ''
}

/** 读取 message 的最终正文与思考内容（思考内容不当作最终答案） */
function readVisionMessage(message) {
  const content = contentToText(message && message.content)
  const reasoningRaw =
    message && message.reasoning_content !== undefined
      ? message.reasoning_content
      : message && message.reasoning !== undefined
        ? message.reasoning
        : ''
  return { content, reasoning: contentToText(reasoningRaw) }
}

/**
 * 仅对已知服务商附带「关闭思考」参数；未知服务商不冒险加私有字段。
 * 返回 null 表示无需/无法关闭思考。
 */
function buildThinkingDisabledPatch(endpoint, model) {
  const haystack = String(endpoint || '').toLowerCase() + ' ' + String(model || '').toLowerCase()
  if (haystack.includes('dashscope') || haystack.includes('qwen')) {
    return { enable_thinking: false }
  }
  if (haystack.includes('deepseek')) {
    return { thinking: { type: 'disabled' } }
  }
  return null
}

/** 单次请求视觉接口；返回解析后的 message 信息 */
async function requestVision(endpoint, apiKey, body, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs))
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
      body: rawText.slice(0, 400)
    })
  }

  let payload
  try {
    payload = JSON.parse(rawText)
  } catch (error) {
    throw providerError('OCR_BAD_RESPONSE', '方案B返回体不是合法 JSON', { body: rawText.slice(0, 400) })
  }
  const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null
  const message = choice && choice.message ? choice.message : {}
  const read = readVisionMessage(message)
  return {
    payload,
    choice,
    content: read.content,
    reasoning: read.reasoning,
    refusal: String((message && message.refusal) || '').slice(0, 200),
    finishReason: choice ? String(choice.finish_reason || '') : ''
  }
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

  const timeoutMs = Number(ctx.timeoutMs) > 0 ? Math.min(Number(ctx.timeoutMs), 52000) : 45000
  const startedAt = Date.now()
  const baseMessages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: OCR_PROMPT },
        { type: 'image_url', image_url: { url: parsed.dataUrl } }
      ]
    }
  ]
  const requestBody = {
    model,
    temperature: 0,
    // 4096 是多数兼容视觉模型的通用输出上限；截断/空正文时再按剩余预算提高
    max_tokens: Number(ctx.maxTokens) > 0 ? Number(ctx.maxTokens) : 4096,
    messages: baseMessages
  }
  const remaining = function () {
    return timeoutMs - (Date.now() - startedAt)
  }
  const canRetry = function (minMs) {
    const left = remaining()
    return left > (minMs || 5000) && Date.now() - startedAt < timeoutMs * 0.6
  }
  const okResult = function (hit) {
    return {
      text: hit.content,
      model: hit.payload.model || model,
      truncated: hit.finishReason === 'length'
    }
  }

  let first
  try {
    first = await requestVision(endpoint, apiKey, requestBody, timeoutMs)
  } catch (error) {
    const detail = Object.assign({ elapsed_ms: Date.now() - startedAt }, error && error.detail ? error.detail : {})
    if (error && error.code) {
      error.detail = detail
    }
    throw error
  }

  const patch = buildThinkingDisabledPatch(endpoint, model) || {}
  const hasPatch = Object.keys(patch).length > 0
  const retryNotes = []

  if (first.content) {
    // 被长度截断：用关闭思考/提高输出上限重试一次，拿得到更完整正文就替换，失败则保留首轮结果
    if (first.finishReason === 'length' && canRetry(8000)) {
      try {
        const expanded = await requestVision(
          endpoint,
          apiKey,
          Object.assign({}, requestBody, patch, { max_tokens: 8192 }),
          remaining() - 500
        )
        if (expanded.content && expanded.content.length > first.content.length) {
          return okResult(expanded)
        }
        if (expanded.content) return okResult(expanded)
      } catch (error) {
        retryNotes.push({
          stage: 'expand_truncated',
          code: (error && error.code) || 'OCR_RETRY_FAILED',
          message: (error && error.message) || String(error)
        })
      }
    }
    return okResult(first)
  }

  // 正文为空：常见于推理模型把输出额度全耗在思考过程（reasoning_content），或服务商返回了 200 但正文为空。
  // 绝不用思考过程冒充 OCR 正文；首轮仍有预算时关闭已知服务商的思考开关后重试。
  if (canRetry(5000)) {
    const retryBody = Object.assign({}, requestBody, patch, {
      max_tokens: Math.max(Number(requestBody.max_tokens) || 4096, 4096)
    })
    try {
      const second = await requestVision(endpoint, apiKey, retryBody, Math.max(4000, remaining() - 500))
      if (second.content) {
        return okResult(second)
      }
      retryNotes.push({
        stage: 'disable_thinking',
        finish_reason: second.finishReason,
        content_length: 0,
        reasoning_length: second.reasoning.length,
        refusal: second.refusal || '',
        had_thinking_patch: hasPatch
      })
    } catch (error) {
      retryNotes.push({
        stage: 'disable_thinking',
        code: (error && error.code) || 'OCR_RETRY_FAILED',
        message: (error && error.message) || String(error),
        status: error && error.detail && error.detail.status,
        had_thinking_patch: hasPatch
      })
      // 个别兼容服务不认识关闭思考字段而直接 400：去掉私有字段、仅提高输出上限再试一次
      if (hasPatch && error && error.code === 'OCR_HTTP_ERROR' && canRetry(5000)) {
        try {
          const third = await requestVision(
            endpoint,
            apiKey,
            Object.assign({}, requestBody, { max_tokens: 8192 }),
            Math.max(4000, remaining() - 500)
          )
          if (third.content) {
            return okResult(third)
          }
          retryNotes.push({
            stage: 'expand_no_patch',
            finish_reason: third.finishReason,
            content_length: 0,
            reasoning_length: third.reasoning.length,
            had_thinking_patch: false
          })
        } catch (retryError) {
          retryNotes.push({
            stage: 'expand_no_patch',
            code: (retryError && retryError.code) || 'OCR_RETRY_FAILED',
            message: (retryError && retryError.message) || String(retryError)
          })
        }
      }
    }
  }

  const firstReason = first.reasoning
    ? `方案B视觉模型只输出了思考内容、正文为空（finish_reason=${first.finishReason || '未知'}，思考 ${first.reasoning.length} 字）`
    : first.refusal
      ? `方案B视觉模型拒答（${first.refusal.slice(0, 60)}）`
      : `方案B未返回可识别的文字（finish_reason=${first.finishReason || '未知'}）`
  const retryHint = retryNotes.length
    ? retryNotes.some((item) => item.code)
      ? `；重试失败：${retryNotes.map((item) => item.message || item.code).join(' / ')}`
      : `；关闭思考后仍无正文（finish_reason=${retryNotes[retryNotes.length - 1].finish_reason || '未知'}）`
    : ''
  throw providerError('OCR_EMPTY', firstReason + retryHint, {
    finish_reason: first.finishReason,
    content_length: 0,
    reasoning_length: first.reasoning.length,
    refusal: first.refusal || '',
    retries: retryNotes,
    had_thinking_patch: hasPatch,
    elapsed_ms: Date.now() - startedAt
  })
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
  readVisionMessage,
  buildThinkingDisabledPatch,
  recognizeWithVision,
  pingVision
}
