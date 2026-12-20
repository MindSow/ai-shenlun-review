'use strict'

/**
 * 云端 OCR 独立模块（方案A + 方案B）。
 *
 * 所有需要 OCR 的业务统一走这里：
 * - 清洗评分标准/试卷时的图片版 PDF（前端渲染页面为 data URL 后调 ocr.recognize，purpose='rubric_pdf'）
 * - 学员上传的答题图片（老师在 AI 初批页触发，purpose='answer_image'）
 *
 * 方案：
 * - A: tesseract.js + chi_sim 字库，随云函数运行（免密钥）；
 * - B: OpenAI 兼容视觉模型 / 第三方 OCR 接口（服务端配置 endpoint/model/key）。
 *
 * 本模块不直接读写数据库、不含密钥：配置由调用方解析后传入 settings；
 * 只做图片校验、方案选择/兜底、文字归一与结果聚合，便于单独测试。
 */

const PROVIDER_TESSERACT = 'tesseract'
const PROVIDER_VISION = 'vision'
const OCR_PURPOSES = Object.freeze(['answer_image', 'rubric_pdf', 'general'])
const MAX_IMAGES_PER_REQUEST = 3
const MAX_IMAGE_BYTES = 3 * 1024 * 1024
const ALLOWED_MIME = Object.freeze(['image/jpeg', 'image/png', 'image/webp'])

function ocrError(code, message, detail) {
  const err = new Error(message)
  err.code = code
  err.detail = detail || null
  return err
}

/** 校验并解析图片 data URL（只接受 png/jpeg/webp，限量 3MB base64 解码后大小） */
function parseImageDataUrl(dataUrl) {
  const raw = typeof dataUrl === 'string' ? dataUrl.trim() : ''
  const match = raw.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i)
  if (!match) {
    throw ocrError('OCR_INVALID_IMAGE', '图片必须是 data:image/(jpeg|png|webp);base64,... 格式')
  }
  const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase()
  if (ALLOWED_MIME.indexOf(mime) === -1) {
    throw ocrError('OCR_INVALID_IMAGE', '仅支持 JPEG / PNG / WebP 图片', { mime })
  }
  const base64 = match[2].replace(/\s+/g, '')
  if (!base64) throw ocrError('OCR_INVALID_IMAGE', '图片内容为空')
  const estimatedBytes = Math.floor((base64.length * 3) / 4)
  if (estimatedBytes > MAX_IMAGE_BYTES) {
    throw ocrError('OCR_IMAGE_TOO_LARGE', '单张图片过大（上限约 3MB），请压缩后重试', {
      bytes: estimatedBytes,
      max: MAX_IMAGE_BYTES
    })
  }
  return {
    dataUrl: 'data:' + mime + ';base64,' + base64,
    mime,
    buffer: Buffer.from(base64, 'base64')
  }
}

/** 归一 OCR 文本：去掉中文字符之间的空格、压缩多余空行、去除行尾空格（保留段落换行） */
function normalizeOcrText(input) {
  const raw = typeof input === 'string' ? input : String(input || '')
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      let text = line.replace(/[\t ]+/g, ' ').trim()
      // 反复去掉中文/中文标点之间的单空格（Tesseract 常见现象），保留英文单词间空格
      for (let i = 0; i < 4; i += 1) {
        const next = text.replace(/([\u4e00-\u9fff\uff00-\uffef\u3000-\u303f])\s+([\u4e00-\u9fff\uff00-\uffef\u3000-\u303f])/g, '$1$2')
        if (next === text) break
        text = next
      }
      return text
    })
  const compacted = []
  let previousBlank = false
  lines.forEach((line) => {
    if (!line) {
      // 连续空行折叠为一个空行（最多保留一个段落间隔）
      if (!previousBlank) compacted.push('')
      previousBlank = true
    } else {
      previousBlank = false
      compacted.push(line)
    }
  })
  return compacted.join('\n').trim()
}

/**
 * 方案选择顺序：
 * - 明确指定 tesseract / vision → 只用指定方案；
 * - auto：答题图片（常见手写）若方案B可用则先B后A兜底；印刷体/PDF 先A后B兜底。
 */
function chooseOcrProviderChain(purpose, settings) {
  const safe = settings && typeof settings === 'object' ? settings : {}
  const mode = safe.mode === 'tesseract' || safe.mode === 'vision' ? safe.mode : 'auto'
  const visionReady = Boolean(
    safe.vision && safe.vision.endpoint && safe.vision.model && safe.vision.apiKey
  )
  if (mode === 'tesseract') return [PROVIDER_TESSERACT]
  if (mode === 'vision') {
    if (!visionReady) {
      throw ocrError(
        'OCR_VISION_NOT_CONFIGURED',
        '当前 OCR 方案设置为方案B，但尚未配置视觉模型接口/模型/密钥，请管理员在「应用设置」配置，或切换为自动/方案A'
      )
    }
    return [PROVIDER_VISION]
  }
  const wantsVisionFirst = purpose === 'answer_image'
  if (visionReady) {
    return wantsVisionFirst
      ? [PROVIDER_VISION, PROVIDER_TESSERACT]
      : [PROVIDER_TESSERACT, PROVIDER_VISION]
  }
  return [PROVIDER_TESSERACT]
}

function providerLabel(name) {
  return name === PROVIDER_VISION ? '方案B（视觉模型）' : '方案A（云函数 Tesseract）'
}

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
        const text = normalizeOcrText(result && result.text)
        if (text) {
          pageText = text
          pageProvider = name
          break
        }
        lastError = ocrError('OCR_EMPTY', providerLabel(name) + '未识别出文字')
        warnings.push(`第 ${i + 1} 张：${lastError.message}`)
      } catch (error) {
        lastError =
          error && error.code
            ? error
            : ocrError('OCR_PROVIDER_FAILED', providerLabel(name) + '识别失败：' + ((error && error.message) || error))
        warnings.push(`第 ${i + 1} 张：${providerLabel(name)}失败（${lastError.code || 'OCR_FAILED'}）`)
      }
    }

    if (!pageText) {
      const detail = {
        page: i + 1,
        chain: chain.slice(),
        warnings: warnings.slice(),
        last_error: lastError ? { code: lastError.code, message: lastError.message } : null
      }
      throw ocrError(
        'OCR_FAILED',
        `第 ${i + 1} 张图片 OCR 识别失败` +
          (lastError && lastError.message ? '：' + lastError.message : '（未识别出文字）'),
        detail
      )
    }

    if (usedProviders.indexOf(pageProvider) === -1) usedProviders.push(pageProvider)
    pages.push({ page_no: i + 1, text: pageText, provider: pageProvider })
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
  MAX_IMAGES_PER_REQUEST,
  MAX_IMAGE_BYTES,
  ALLOWED_MIME,
  parseImageDataUrl,
  normalizeOcrText,
  chooseOcrProviderChain,
  recognizeImages
}
