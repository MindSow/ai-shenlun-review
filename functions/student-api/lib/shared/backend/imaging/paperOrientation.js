'use strict'

/**
 * 整卷作答图片自动方向判断与旋转（纯逻辑 + 可选 jpeg 编解码）。
 *
 * 为什么需要：学员手机拍照可能侧着（需转 90°/270°）或倒着（180°）。
 * 旋转会影响按题切分：裁切区域 crop 是相对图片方向的归一化坐标，
 * 必须先把图片转正、再把切分坐标同步换算，否则本题裁切会错位。
 *
 * 判定顺序：
 * 1. 已配置 OCR 视觉模型（OCR 方案B）：让模型只看文字朝向，输出顺时针应旋转角度 0/90/180/270；
 * 2. 未配置或调用失败：按横竖尺寸兜底（明显横向 > 12% 判为侧拍，顺时针转 90°；否则不转），
 *    并在结果里标明 source=dimension_heuristic，页面提示人工核对；
 * 3. 判定结果写回收页（orientation_checked=true），同页之后不再重复判定。
 */

const { normalizeCrop } = require('../submission/paperSubmission')

const ORIENTATION_ANGLES = Object.freeze([0, 90, 180, 270])
const ORIENTATION_CONFIDENCE_MIN = 0.55
const ORIENTATION_VISION_TIMEOUT_MS = 8000
/** 超过该比例（横向明显大于纵向）时，无视觉模型可依据尺寸判断为侧拍 */
const LANDSCAPE_RATIO_THRESHOLD = 1.12

const ORIENTATION_PROMPT = [
  '你是图片方向检测器。只判断这张作答图片里的文字/试卷内容的正常阅读方向，不要识别或转写正文。',
  '输出 JSON：{"rotate":0|90|180|270,"confidence":0~1,"reason":"简短原因"}',
  'rotate 表示为了让文字正立，需要把当前图片顺时针旋转多少度：',
  '0=文字已经正立；90=文字侧倒，需顺时针转 90°；180=文字倒置，需转 180°；270=文字侧倒，需顺时针转 270°（逆时针 90°）。',
  '只输出这个 JSON，不要 markdown 代码块，不要额外解释。'
].join('\n')

function providerError(code, message, detail) {
  const err = new Error(message)
  err.code = code
  err.detail = detail || null
  return err
}

/** 归一化旋转角度：接受 0/90/180/270、'90°'、'-90'（等价 270）、360 的倍数；非法返回 null */
function normalizeRotationAngle(value) {
  if (value === undefined || value === null || value === '') return null
  let num
  if (typeof value === 'number') {
    num = value
  } else {
    const text = String(value).trim()
    const match = text.match(/^(-?\d+(?:\.\d+)?)\s*°?$/)
    if (!match) return null
    num = Number(match[1])
  }
  if (!Number.isFinite(num)) return null
  const rounded = Math.round(num / 90) * 90
  const angle = ((rounded % 360) + 360) % 360
  return ORIENTATION_ANGLES.indexOf(angle) !== -1 ? angle : null
}

function stripTextDecorations(text) {
  let out = String(text || '').trim()
  out = out.replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '').trim()
  const fence = out.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/)
  if (fence) out = fence[1].trim()
  return out
}

/** 读取视觉接口 message.content 的文字（字符串/分段数组/对象；思考内容不算答案） */
function readVisionContentText(content) {
  if (typeof content === 'string') return stripTextDecorations(content)
  if (Array.isArray(content)) {
    const parts = content
      .map(function (item) {
        if (typeof item === 'string') return item
        if (item && typeof item.text === 'string') return item.text
        if (item && typeof item.content === 'string') return item.content
        return ''
      })
      .filter(Boolean)
    return stripTextDecorations(parts.join('\n'))
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return stripTextDecorations(content.text)
    if (typeof content.content === 'string') return stripTextDecorations(content.content)
  }
  return ''
}

function readVisionMessageText(message) {
  if (!message || typeof message !== 'object') return ''
  const content = readVisionContentText(message.content)
  if (content) return content
  // 正文为空时不拿思考内容冒充结果；只用于诊断
  return ''
}

/**
 * 解析方向模型返回文本：
 * - 优先 JSON 对象（允许裸数字/带 markdown 代码块/夹带少量说明文字）；
 * - 解析失败返回 null（调用方走兜底）。
 * @returns {{rotate:number, confidence:number, reason:string}|null}
 */
function parseOrientationModelText(text) {
  const raw = stripTextDecorations(text)
  if (!raw) return null
  const tryParse = function (source) {
    try {
      return JSON.parse(source)
    } catch (error) {
      return null
    }
  }
  let parsed = tryParse(raw)
  if (!parsed) {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start !== -1 && end > start) parsed = tryParse(raw.slice(start, end + 1))
  }
  let rotate = null
  let confidence = 0.8
  let reason = ''
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const candidate =
      parsed.rotate !== undefined
        ? parsed.rotate
        : parsed.rotation !== undefined
          ? parsed.rotation
          : parsed.angle !== undefined
            ? parsed.angle
            : parsed.orientation
    rotate = normalizeRotationAngle(candidate)
    if (parsed.confidence !== undefined && parsed.confidence !== null && parsed.confidence !== '') {
      const conf = Number(parsed.confidence)
      if (Number.isFinite(conf)) confidence = Math.max(0, Math.min(1, conf))
    }
    if (typeof parsed.reason === 'string') reason = parsed.reason.slice(0, 120)
  } else {
    // 裸角度（如「90」）或「顺时针 90°」
    const bare = raw.match(/^(-?\d+(?:\.\d+)?)\s*°?$/)
    if (bare) {
      rotate = normalizeRotationAngle(bare[1])
      if (rotate !== null) confidence = 0.6
    }
  }
  if (rotate === null) return null
  return { rotate: rotate, confidence: confidence, reason: reason }
}

/** 尺寸兜底判定：横向明显大于纵向当作侧拍（顺时针转 90°），否则不转 */
function rotationFromDimensions(width, height) {
  const w = Number(width)
  const h = Number(height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return {
      rotate: 0,
      source: 'dimension_heuristic',
      confidence: 0,
      uncertain: true,
      reason: '图片尺寸缺失，无法判断方向，按原图处理'
    }
  }
  if (w > h * LANDSCAPE_RATIO_THRESHOLD) {
    return {
      rotate: 90,
      source: 'dimension_heuristic',
      confidence: 0.35,
      uncertain: true,
      reason: '图片为横向（宽 ' + w + ' > 高 ' + h + '），按侧拍顺时针转 90°（兜底判断，未使用视觉模型）'
    }
  }
  return {
    rotate: 0,
    source: 'dimension_heuristic',
    confidence: 0.3,
    uncertain: true,
    reason: '图片为竖向，按正向处理（兜底判断，未使用视觉模型）'
  }
}

/**
 * 综合选择旋转方案：视觉模型判定置信度足够则采用；否则用尺寸兜底。
 * @param {{vision?: {rotate:number, confidence:number, reason?:string}|null, width:number, height:number}} input
 */
function pickRotationDecision(input) {
  const safe = input && typeof input === 'object' ? input : {}
  const vision = safe.vision && typeof safe.vision === 'object' ? safe.vision : null
  if (vision) {
    const rotate = normalizeRotationAngle(vision.rotate)
    const conf = Number(vision.confidence)
    const confidence = Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0.8
    if (rotate !== null && confidence >= ORIENTATION_CONFIDENCE_MIN) {
      return {
        rotate: rotate,
        source: 'vision',
        confidence: confidence,
        uncertain: false,
        reason: vision.reason || ''
      }
    }
  }
  return rotationFromDimensions(safe.width, safe.height)
}

/**
 * 裁切区域随图片顺时针旋转后的坐标换算。
 * crop 是归一化 {x,y,width,height}（相对旧图），返回相对旋转后新图的归一化区域。
 * 非法 crop 返回 null；无 crop（null/undefined）返回 null 表示整图不裁切。
 */
function transformCropForRotation(crop, rotate) {
  if (crop === null || crop === undefined) return null
  const angle = normalizeRotationAngle(rotate)
  if (angle === null) return null
  const c = normalizeCrop(crop)
  if (!c) return null
  if (angle === 0) return c
  let out
  if (angle === 90) {
    // 顺时针 90°：旧 (x,y) 区域 → 新 (1-y-h, x)，宽高互换
    out = { x: 1 - (c.y + c.height), y: c.x, width: c.height, height: c.width }
  } else if (angle === 180) {
    out = { x: 1 - c.x - c.width, y: 1 - c.y - c.height, width: c.width, height: c.height }
  } else {
    // 顺时针 270°（逆时针 90°）：旧 (x,y) 区域 → 新 (y, 1-x-w)
    out = { x: c.y, y: 1 - c.x - c.width, width: c.height, height: c.width }
  }
  const round5 = function (value) {
    return Math.round(value * 100000) / 100000
  }
  const x = Math.max(0, Math.min(1, out.x))
  const y = Math.max(0, Math.min(1, out.y))
  const width = Math.max(0.02, Math.min(1 - x, out.width))
  const height = Math.max(0.02, Math.min(1 - y, out.height))
  return { x: round5(x), y: round5(y), width: round5(width), height: round5(height) }
}

/**
 * RGBA 像素缓冲顺时针旋转 0/90/180/270。
 * @param {Uint8Array|Buffer} rgba
 * @returns {{data:Uint8Array,width:number,height:number}}
 */
function rotatePixelsRgba(rgba, width, height, rotate) {
  const angle = normalizeRotationAngle(rotate)
  const w = Math.round(Number(width) || 0)
  const h = Math.round(Number(height) || 0)
  if (!rgba || w <= 0 || h <= 0 || !rgba.length) {
    return { data: new Uint8Array(0), width: 0, height: 0 }
  }
  if (angle === null || angle === 0) {
    return { data: rgba, width: w, height: h }
  }
  const out = new Uint8Array(rgba.length)
  const newWidth = angle === 180 ? w : h
  const newHeight = angle === 180 ? h : w
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const src = (y * w + x) * 4
      let nx
      let ny
      if (angle === 90) {
        nx = h - 1 - y
        ny = x
      } else if (angle === 180) {
        nx = w - 1 - x
        ny = h - 1 - y
      } else {
        nx = y
        ny = w - 1 - x
      }
      const dst = (ny * newWidth + nx) * 4
      out[dst] = rgba[src]
      out[dst + 1] = rgba[src + 1]
      out[dst + 2] = rgba[src + 2]
      out[dst + 3] = rgba[src + 3]
    }
  }
  return { data: out, width: newWidth, height: newHeight }
}

function dataUrlByteLength(dataUrl) {
  const base64 = String(dataUrl || '').split(',').pop() || ''
  return Math.floor((base64.length * 3) / 4)
}

/**
 * 旋转 JPEG data URL（浏览器上传前已统一压成 JPEG）。
 * 旋转后用多档质量重编码，控制单页不超过 2.8MB（student-api 单页上限 3MB）。
 * @returns {{dataUrl:string,width:number,height:number,bytes:number,mime:string,quality:number}}
 */
function rotateJpegDataUrl(dataUrl, rotate) {
  const angle = normalizeRotationAngle(rotate)
  if (angle === null || angle === 0) {
    return {
      dataUrl: String(dataUrl || ''),
      width: 0,
      height: 0,
      bytes: dataUrlByteLength(dataUrl),
      mime: 'image/jpeg',
      quality: 1
    }
  }
  const text = String(dataUrl || '').trim()
  const match = /^data:image\/(jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/i.exec(text)
  if (!match) {
    throw providerError(
      'AUTO_ROTATE_UNSUPPORTED_IMAGE',
      '自动转正仅支持 JPEG 作答图片（当前图片不是 JPEG），请重新上传作答照片'
    )
  }
  let jpeg
  try {
    jpeg = require('jpeg-js')
  } catch (error) {
    throw providerError('AUTO_ROTATE_UNAVAILABLE', '服务端缺少图片旋转依赖 jpeg-js，无法自动转正')
  }
  const base64 = match[2].replace(/\s+/g, '')
  const buffer = Buffer.from(base64, 'base64')
  let decoded
  try {
    decoded = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 180 })
  } catch (error) {
    throw providerError('AUTO_ROTATE_DECODE_FAILED', '自动转正时解码图片失败，请重新上传该页')
  }
  if (!decoded || !decoded.width || !decoded.height) {
    throw providerError('AUTO_ROTATE_DECODE_FAILED', '自动转正时解码图片失败，请重新上传该页')
  }
  const rotated = rotatePixelsRgba(decoded.data, decoded.width, decoded.height, angle)
  const qualities = [90, 82, 74, 66]
  let chosen = null
  for (let i = 0; i < qualities.length; i += 1) {
    const encoded = jpeg.encode(
      { data: Buffer.from(rotated.data.buffer, rotated.data.byteOffset, rotated.data.byteLength), width: rotated.width, height: rotated.height },
      qualities[i]
    )
    const outBase64 = Buffer.from(encoded.data).toString('base64')
    const outUrl = 'data:image/jpeg;base64,' + outBase64
    const bytes = dataUrlByteLength(outUrl)
    chosen = { dataUrl: outUrl, width: rotated.width, height: rotated.height, bytes: bytes, mime: 'image/jpeg', quality: qualities[i] }
    if (bytes <= 2.8 * 1024 * 1024) break
  }
  if (!chosen || chosen.bytes > 2.9 * 1024 * 1024) {
    throw providerError('AUTO_ROTATE_TOO_LARGE', '自动转正后图片仍超过大小上限，请重新拍摄该页')
  }
  return chosen
}

module.exports = {
  ORIENTATION_ANGLES,
  ORIENTATION_CONFIDENCE_MIN,
  ORIENTATION_VISION_TIMEOUT_MS,
  LANDSCAPE_RATIO_THRESHOLD,
  ORIENTATION_PROMPT,
  normalizeRotationAngle,
  readVisionContentText,
  readVisionMessageText,
  parseOrientationModelText,
  rotationFromDimensions,
  pickRotationDecision,
  transformCropForRotation,
  rotatePixelsRgba,
  rotateJpegDataUrl
}
