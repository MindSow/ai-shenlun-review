'use strict'

/**
 * 学员整卷作答图片的「提交前质量检查」纯逻辑（不读 DB/网络/密钥）。
 *
 * 目的：学员提交时只做清晰度、曝光、分辨率、内容可辨识度等质量检查；
 * 不符合的当场返回明确原因（哪一页、什么问题、如何重拍），不写库、不排队；
 * 符合的才写入数据库并进入后台队列，由后台逐页识别/切分，学员端不再参与处理过程。
 *
 * 指标全部在服务端由 JPEG 像素直接计算（jpeg-js 解码）：
 * - 分辨率：宽高及短边下限（手机压缩到最长边 1600 后通常远高于下限）；
 * - 亮度均值：过暗（曝光不足）或过曝（发白）；
 * - 对比度（灰度标准差）：空白/近乎纯色页面没有可识别内容；
 * - 清晰度（拉普拉斯方差）：对焦模糊/手抖会导致边缘梯度消失，方差显著偏低。
 *
 * 非 JPEG（PNG/WebP）不做像素级判断（前端已统一转 JPEG），只按尺寸/字节做兜底。
 */

const QUALITY_LIMITS = Object.freeze({
  minWidth: 480,
  minHeight: 480,
  minShortSide: 480,
  minBrightness: 35,
  maxBrightness: 250,
  minContrast: 8,
  minSharpness: 55
})

const QUALITY_CODES = Object.freeze({
  TOO_SMALL: 'IMAGE_TOO_SMALL',
  TOO_DARK: 'IMAGE_TOO_DARK',
  OVEREXPOSED: 'IMAGE_OVEREXPOSED',
  BLANK: 'IMAGE_BLANK',
  BLURRY: 'IMAGE_TOO_BLURRY'
})

const QUALITY_MESSAGES = Object.freeze({
  IMAGE_TOO_SMALL: '图片分辨率过低，请靠近作答区域重新拍摄（至少 480×480 像素）',
  IMAGE_TOO_DARK: '图片过暗（曝光不足），请在光线充足处重新拍摄',
  IMAGE_OVEREXPOSED: '图片过曝/发白，请避开强光或反光后重新拍摄',
  IMAGE_BLANK: '图片几乎没有可识别内容（空白或对比度过低），请确认拍到作答区域后重新拍摄',
  IMAGE_TOO_BLURRY: '图片不够清晰（疑似对焦模糊或手抖），请点击屏幕对焦后重新拍摄'
})

const CROP_PRIORITY = Object.freeze([
  QUALITY_CODES.TOO_SMALL,
  QUALITY_CODES.BLANK,
  QUALITY_CODES.TOO_DARK,
  QUALITY_CODES.OVEREXPOSED,
  QUALITY_CODES.BLURRY
])

function round2(value) {
  return Math.round(Number(value) * 100) / 100
}

function parseJpegDataUrl(dataUrl) {
  const text = String(dataUrl || '').trim()
  const match = /^data:image\/(jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/i.exec(text)
  if (!match) return null
  const base64 = match[2].replace(/\s+/g, '')
  if (!base64) return null
  return Buffer.from(base64, 'base64')
}

/** 计算灰度图的均值、标准差、拉普拉斯方差（采样步长 1，1600×1600 约 250 万像素，单页几百毫秒内） */
function computeLumaMetrics(rgba, width, height) {
  const w = Math.round(Number(width) || 0)
  const h = Math.round(Number(height) || 0)
  if (!rgba || w <= 0 || h <= 0) {
    return { mean: 0, contrast: 0, sharpness: 0 }
  }
  const luma = new Float32Array(w * h)
  let sum = 0
  for (let i = 0, j = 0; i < luma.length; i += 1, j += 4) {
    const value = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2]
    luma[i] = value
    sum += value
  }
  const mean = sum / luma.length
  let varianceSum = 0
  for (let i = 0; i < luma.length; i += 1) {
    const diff = luma[i] - mean
    varianceSum += diff * diff
  }
  const contrast = Math.sqrt(varianceSum / luma.length)

  let lapSum = 0
  let lapSquareSum = 0
  let count = 0
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const idx = y * w + x
      const lap = 4 * luma[idx] - luma[idx - 1] - luma[idx + 1] - luma[idx - w] - luma[idx + w]
      lapSum += lap
      lapSquareSum += lap * lap
      count += 1
    }
  }
  let sharpness = 0
  if (count > 0) {
    const lapMean = lapSum / count
    sharpness = lapSquareSum / count - lapMean * lapMean
    if (sharpness < 0) sharpness = 0
  }
  return { mean: mean, contrast: contrast, sharpness: sharpness }
}


/**
 * 纯判定：给指标（metrics）与阈值（limits）返回 { passed, code, message, reasons }。
 * 从 analyzeImageQuality 里抽出来，便于单独测试与复用（同阈值、同优先级）。
 */
function judgeQuality(metrics, limits) {
  const m = metrics && typeof metrics === 'object' ? metrics : {}
  const lim = Object.assign({}, QUALITY_LIMITS, limits && typeof limits === 'object' ? limits : {})
  const width = Number(m.width) || 0
  const height = Number(m.height) || 0
  const shortSide = Number.isFinite(Number(m.short_side)) ? Number(m.short_side) : Math.min(width, height)
  const brightness = m.brightness === null || m.brightness === undefined ? null : Number(m.brightness)
  const contrast = m.contrast === null || m.contrast === undefined ? null : Number(m.contrast)
  const sharpness = m.sharpness === null || m.sharpness === undefined ? null : Number(m.sharpness)
  const reasons = []
  if (width < lim.minWidth || height < lim.minHeight || shortSide < lim.minShortSide) {
    reasons.push({ code: QUALITY_CODES.TOO_SMALL, message: QUALITY_MESSAGES[QUALITY_CODES.TOO_SMALL] })
  }
  if (contrast !== null && contrast < lim.minContrast) {
    reasons.push({ code: QUALITY_CODES.BLANK, message: QUALITY_MESSAGES[QUALITY_CODES.BLANK] })
  } else if (brightness !== null && brightness < lim.minBrightness) {
    reasons.push({ code: QUALITY_CODES.TOO_DARK, message: QUALITY_MESSAGES[QUALITY_CODES.TOO_DARK] })
  } else if (brightness !== null && brightness > lim.maxBrightness) {
    reasons.push({ code: QUALITY_CODES.OVEREXPOSED, message: QUALITY_MESSAGES[QUALITY_CODES.OVEREXPOSED] })
  }
  if (sharpness !== null && sharpness < lim.minSharpness) {
    reasons.push({ code: QUALITY_CODES.BLURRY, message: QUALITY_MESSAGES[QUALITY_CODES.BLURRY] })
  }
  if (!reasons.length) return { passed: true, code: '', message: '', reasons: [] }
  const primary =
    CROP_PRIORITY.map(function (code) {
      return reasons.find(function (item) {
        return item.code === code
      })
    }).filter(Boolean)[0] || reasons[0]
  return { passed: false, code: primary.code, message: primary.message, reasons: reasons }
}

/**
 * 对一张作答图片做质量分析。返回：
 * { passed, code, message, metrics, reasons: [{code,message}] }
 * 解析失败（非 JPEG 或 JPEG 损坏）返回 passed:true 并标注 decode_error? 不：
 * 损坏图片应由上层 parseImageDataUrl/解码失败拒绝；这里对非 JPEG 仅做尺寸/字节兜底后放行。
 */
function analyzeImageQuality(dataUrl, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const limits = Object.assign({}, QUALITY_LIMITS, opts.limits && typeof opts.limits === 'object' ? opts.limits : {})
  const buffer = parseJpegDataUrl(dataUrl)
  const metrics = {
    width: 0,
    height: 0,
    short_side: 0,
    brightness: null,
    contrast: null,
    sharpness: null,
    bytes: 0
  }
  if (!buffer) {
    // 非 JPEG：只按声明尺寸做兜底检查（由调用方保证已校验 data URL 格式）
    const sizeMatch = /^data:image\/(png|webp);base64,/i.test(String(dataUrl || '').trim())
    if (!sizeMatch) {
      return {
        passed: false,
        code: 'INVALID_IMAGE',
        message: '图片格式不支持，请重新上传 JPG 作答照片',
        metrics: metrics,
        reasons: [{ code: 'INVALID_IMAGE', message: '图片格式不支持' }]
      }
    }
    return { passed: true, code: '', message: '', metrics: Object.assign(metrics, { skipped: 'non_jpeg' }), reasons: [] }
  }
  metrics.bytes = buffer.length
  let decoded
  try {
    const jpeg = require('jpeg-js')
    decoded = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 180 })
  } catch (error) {
    return {
      passed: false,
      code: 'IMAGE_DECODE_FAILED',
      message: '图片无法解码（文件可能损坏），请重新拍摄或重新选择图片',
      metrics: metrics,
      reasons: [{ code: 'IMAGE_DECODE_FAILED', message: '图片无法解码' }]
    }
  }
  if (!decoded || !decoded.width || !decoded.height) {
    return {
      passed: false,
      code: 'IMAGE_DECODE_FAILED',
      message: '图片无法解码（文件可能损坏），请重新拍摄或重新选择图片',
      metrics: metrics,
      reasons: [{ code: 'IMAGE_DECODE_FAILED', message: '图片无法解码' }]
    }
  }
  const width = decoded.width
  const height = decoded.height
  const shortSide = Math.min(width, height)
  const luma = computeLumaMetrics(decoded.data, width, height)
  metrics.width = width
  metrics.height = height
  metrics.short_side = shortSide
  metrics.brightness = round2(luma.mean)
  metrics.contrast = round2(luma.contrast)
  metrics.sharpness = round2(luma.sharpness)

  const verdict = judgeQuality(metrics, limits)
  return {
    passed: verdict.passed,
    code: verdict.code,
    message: verdict.message,
    metrics: metrics,
    reasons: verdict.reasons
  }
}

module.exports = {
  QUALITY_LIMITS,
  QUALITY_CODES,
  QUALITY_MESSAGES,
  CROP_PRIORITY,
  computeLumaMetrics,
  judgeQuality,
  analyzeImageQuality
}
