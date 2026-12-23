'use strict'

/**
 * 云端 OCR 独立模块（方案A 本地 Tesseract + 方案B 视觉模型）的 provider 编排。
 *
 * 纯逻辑（data URL 校验、文本归一、作答回排、方案选择链、常量）在共享内核
 * shared/backend/imaging/ocrText.js（经 lib/shared 同步，单一实现）；
 * 本文件只保留：默认 provider 装配与 recognizeImages 的识别/兜底/低质量护栏编排。
 */

const sharedOcrText = require('../shared/backend/imaging/ocrText')

const {
  PROVIDER_TESSERACT,
  PROVIDER_VISION,
  OCR_PURPOSES,
  MAX_IMAGES_PER_REQUEST,
  MAX_IMAGE_BYTES,
  ALLOWED_MIME,
  OCR_ANSWER_LOW_YIELD_CHARS,
  OCR_TESSERACT_LOW_CONFIDENCE,
  OCR_PARAGRAPH_MARKER_RE,
  ocrError,
  parseImageDataUrl,
  normalizeOcrText,
  reflowAnswerOcrText,
  chooseOcrProviderChain,
  providerLabel
} = sharedOcrText

function defaultProviders() {
  return {
    tesseract: require('./tesseract').recognizeWithTesseract,
    vision: require('./vision').recognizeWithVision
  }
}

/**
 * 识别一组图片（每张最多 3MB；单次最多 3 张，前端可逐页调用）。
 *
 * @param {string[]} dataUrls 图片 data URL 列表
 * @param {{purpose?:string, settings?:object, providers?:object, timeoutMs?:number}} [options]
 * @returns {Promise<{provider:string, text:string, pages:Array, warnings:string[], elapsed_ms:number}>}
 */
async function recognizeImages(dataUrls, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const list = Array.isArray(dataUrls) ? dataUrls : []
  if (!list.length) throw ocrError('OCR_NO_IMAGES', '没有可识别的图片')
  if (list.length > MAX_IMAGES_PER_REQUEST) {
    throw ocrError('OCR_TOO_MANY_IMAGES', '单次最多识别 ' + MAX_IMAGES_PER_REQUEST + ' 张图片，请分批调用', {
      count: list.length,
      max: MAX_IMAGES_PER_REQUEST
    })
  }
  const purpose = OCR_PURPOSES.indexOf(opts.purpose) >= 0 ? opts.purpose : 'general'
  const settings = opts.settings && typeof opts.settings === 'object' ? opts.settings : { mode: 'auto' }
  const chain = chooseOcrProviderChain(purpose, settings)
  const providers = opts.providers && typeof opts.providers === 'object' ? opts.providers : defaultProviders()
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 40000

  const parsedImages = list.map((url) => parseImageDataUrl(url))
  const startedAt = Date.now()
  const warnings = []
  const pages = []
  const usedProviders = []

  for (let i = 0; i < parsedImages.length; i += 1) {
    const parsed = parsedImages[i]
    let pageText = ''
    let pageProvider = ''
    let pageConfidence = null
    let pageTruncated = false
    let lastError = null
    for (let c = 0; c < chain.length; c += 1) {
      const name = chain[c]
      const fn = providers[name]
      if (typeof fn !== 'function') {
        lastError = ocrError('OCR_PROVIDER_UNAVAILABLE', 'OCR 方案未实现：' + name)
        warnings.push(`第 ${i + 1} 张：${lastError.message}`)
        continue
      }
      try {
        const result = await fn(parsed, { settings, purpose, timeoutMs })
        const normalized = normalizeOcrText(result && result.text)
        const text = purpose === 'answer_image' ? reflowAnswerOcrText(normalized) : normalized
        if (text) {
          const meaningful = text.replace(/\s+/g, '').length
          const truncated = Boolean(result && result.truncated)
          const confidenceRaw = Number(result && result.confidence)
          const confidence = Number.isFinite(confidenceRaw) ? confidenceRaw : null

          if (name === PROVIDER_VISION) {
            // 视觉模型识别质量远高于手写 Tesseract：有结果就采用，不让另一方案更长但更差的结果覆盖
            pageText = text
            pageProvider = name
            pageConfidence = null
            pageTruncated = truncated
            if (truncated) {
              warnings.push(`第 ${i + 1} 张：方案B输出被长度上限截断，可能漏行，请对照原图核对`)
            }
            break
          }

          // Tesseract 结果：若字数过少/被截断且还有视觉模型可试，则继续用下一方案复核（视觉成功会直接替换）
          const lowYield =
            purpose === 'answer_image' &&
            (meaningful < OCR_ANSWER_LOW_YIELD_CHARS || truncated) &&
            c + 1 < chain.length &&
            Date.now() - startedAt < 24000
          if (!pageText || (pageProvider === PROVIDER_TESSERACT && text.length > pageText.length)) {
            pageText = text
            pageProvider = name
            pageConfidence = confidence
            pageTruncated = truncated
          }
          if (!lowYield) break
          warnings.push(
            truncated
              ? `第 ${i + 1} 张：${providerLabel(name)}输出被长度上限截断，已用另一方案复核`
              : `第 ${i + 1} 张：${providerLabel(name)}识别字数较少（${meaningful} 字），已用另一方案复核`
          )
          continue
        }
        lastError = ocrError('OCR_EMPTY', providerLabel(name) + '未识别出文字')
        warnings.push(
          `第 ${i + 1} 张：${providerLabel(name)}未识别出文字（OCR_EMPTY）`
        )
      } catch (error) {
        lastError =
          error && error.code
            ? error
            : ocrError('OCR_PROVIDER_FAILED', providerLabel(name) + '识别失败：' + ((error && error.message) || error))
        warnings.push(
          `第 ${i + 1} 张：${providerLabel(name)}失败（${lastError.code || 'OCR_FAILED'}` +
            (lastError.code === 'OCR_EMPTY' && lastError.message ? '：' + lastError.message : '') +
            '）'
        )
        // 已耗时接近函数预算时不再尝试下一方案，避免整个 OCR 请求超时无返回
        if (Date.now() - startedAt > 45000) break
      }
    }

    if (!pageText) {
      const detail = {
        page: i + 1,
        chain: chain.slice(),
        warnings: warnings.slice(),
        last_error: lastError
          ? { code: lastError.code, message: lastError.message, detail: lastError.detail || null }
          : null
      }
      throw ocrError(
        'OCR_FAILED',
        `第 ${i + 1} 张图片 OCR 识别失败` +
          (lastError && lastError.message ? '：' + lastError.message : '（未识别出文字）'),
        detail
      )
    }

    // 作答图片落到 Tesseract 且置信度不足：手写内容会被识别成乱字，宁可明确报错让老师手工录入/修配置，
    // 也不把垃圾文本写进作答文本（会用错误文字去 AI 初批）。置信度未知（如供应方未上报）时保留兜底文本并警告。
    if (
      pageProvider === PROVIDER_TESSERACT &&
      purpose === 'answer_image' &&
      pageConfidence !== null &&
      pageConfidence < OCR_TESSERACT_LOW_CONFIDENCE
    ) {
      throw ocrError(
        'OCR_LOW_QUALITY',
        `第 ${i + 1} 张图片手写识别置信度过低（${Math.round(pageConfidence)}%），结果不可靠：` +
          '请在「应用设置」绑定可用的视觉模型（方案B）后重试，或由老师对照原图手工录入作答文本',
        {
          page: i + 1,
          provider: pageProvider,
          confidence: pageConfidence,
          threshold: OCR_TESSERACT_LOW_CONFIDENCE,
          warnings: warnings.slice(),
          preview: pageText.slice(0, 120)
        }
      )
    }
    if (
      pageProvider === PROVIDER_TESSERACT &&
      purpose === 'answer_image' &&
      pageConfidence === null
    ) {
      warnings.push(
        `第 ${i + 1} 张：已退回方案A（云函数 Tesseract）识别手写且置信度未知，结果可能失真，请对照原图核对`
      )
    }
    if (usedProviders.indexOf(pageProvider) === -1) usedProviders.push(pageProvider)
    pages.push({
      page_no: i + 1,
      text: pageText,
      provider: pageProvider,
      confidence: pageConfidence,
      truncated: pageTruncated
    })
  }

  return {
    provider: usedProviders.join('+') || PROVIDER_TESSERACT,
    text: pages.map((p) => p.text).join('\n\n'),
    pages,
    warnings,
    elapsed_ms: Date.now() - startedAt
  }
}

module.exports = {
  PROVIDER_TESSERACT,
  PROVIDER_VISION,
  OCR_PURPOSES,
  OCR_PARAGRAPH_MARKER_RE,
  OCR_ANSWER_LOW_YIELD_CHARS,
  OCR_TESSERACT_LOW_CONFIDENCE,
  MAX_IMAGES_PER_REQUEST,
  MAX_IMAGE_BYTES,
  ALLOWED_MIME,
  parseImageDataUrl,
  normalizeOcrText,
  reflowAnswerOcrText,
  chooseOcrProviderChain,
  recognizeImages
}
