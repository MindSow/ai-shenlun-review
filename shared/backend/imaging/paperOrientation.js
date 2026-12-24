'use strict'

/**
 * 整卷作答图片自动方向判断与旋转（纯逻辑 + 可选 jpeg 编解码）。
 *
 * 为什么需要：学员手机拍照可能侧着（需转 90°/270°）或倒着（180°）。
 * 旋转会影响按题切分：裁切区域 crop 是相对图片方向的归一化坐标，
 * 必须先把图片转正、再把切分坐标同步换算，否则本题裁切会错位。
 *
 * 判定口径（不再使用尺寸兜底）：
 * 1. 统一由 OCR 视觉模型（OCR 方案B）判断方向：模型只看文字朝向，输出顺时针应旋转角度 0/90/180/270；
 * 2. 未配置视觉模型或调用失败/置信度不足：直接报错，不做任何尺寸猜测，由学员重试或管理员配置模型；
 * 3. 判定结果写回归档页（orientation_checked=true），同页之后不再重复判定。
 */

const { normalizeCrop } = require('../submission/paperSubmission')

const ORIENTATION_ANGLES = Object.freeze([0, 90, 180, 270])
const ORIENTATION_CONFIDENCE_MIN = 0.55
const ORIENTATION_VISION_TIMEOUT_MS = 15000
/** 自动去除边缘留白的默认参数：默认关闭（0）——真实照片边缘常有浅色笔迹、答题框线与不均匀光照，
 * 自动裁边会连正文/边框一起裁掉（切多了）；留白改由模型 crop 排除，需要时显式传 maxTrimRatio 开启。 */
const TRIM_DEFAULTS = Object.freeze({
  maxTrimRatio: 0,
  minContentRatio: 0.55,
  tolerance: 42,
  backgroundAllowRatio: 0.05,
  blankPaperRatio: 0.94,
  inkAllowRatio: 0.03,
})

const ORIENTATION_PROMPT = [
  '你是图片方向检测器。只判断这张作答图片里的文字/试卷内容的正常阅读方向，不要识别或转写正文。',
  '注意：学员用手机拍的照片经常是倒着或侧着的，不要习惯性返回 0。',
  '请先观察纸上印刷文字（标题、题号、页眉、表格、答题框）和手写笔迹的朝向：文字左右正常但上下颠倒 → 需要旋转 180°；文字横向躺着 → 需要旋转 90° 或 270°；确实已经正立才返回 0。',
  '特别注意：手机照片默认朝上（0°）是最容易出错的情况。若手写汉字/印刷字的字头朝下，或答题框/表格的横线竖着、文字整体倒置，必须返回 180（或 90/270），不要因为照片构图“看起来正常”就返回 0。',
  '输出 JSON：{"rotate":0|90|180|270,"confidence":0~1,"reason":"简短原因"}',
  'rotate 表示为了让文字正立，需要把当前图片顺时针旋转多少度：',
  '0=文字已经正立；90=文字侧倒，需顺时针转 90°；180=文字倒置，需转 180°；270=文字侧倒，需顺时针转 270°（逆时针 90°）。',
  'confidence 必须真实反映你的把握（0~1）；看不清就降低 confidence。',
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

/**
 * 旋转方案只接受视觉模型判定：置信度足够才采用；没有视觉结果或置信度不足返回 null（不做尺寸猜测）。
 * @param {{vision?: {rotate:number, confidence?:number, reason?:string}|null}} input
 * @returns {{rotate:number, source:'vision', confidence:number, uncertain:false, reason:string}|null}
 */
function pickRotationDecision(input) {
  const safe = input && typeof input === 'object' ? input : {}
  const vision = safe.vision && typeof safe.vision === 'object' ? safe.vision : null
  if (!vision) return null
  const rotate = normalizeRotationAngle(vision.rotate)
  const conf = Number(vision.confidence)
  const confidence = Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0.8
  if (rotate === null || confidence < ORIENTATION_CONFIDENCE_MIN) return null
  return {
    rotate: rotate,
    source: 'vision',
    confidence: confidence,
    uncertain: false,
    reason: vision.reason || ''
  }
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

function lumaAt(rgba, idx) {
  return 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2]
}

function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

function medianOfSample(rgba, w, h, getIdx, count) {
  const rs = []
  const gs = []
  const bs = []
  const step = Math.max(1, Math.floor(count / 96))
  for (let i = 0; i < count; i += step) {
    const idx = getIdx(i)
    rs.push(rgba[idx])
    gs.push(rgba[idx + 1])
    bs.push(rgba[idx + 2])
  }
  const mid = Math.floor(rs.length / 2)
  rs.sort(function (a, b) { return a - b })
  gs.sort(function (a, b) { return a - b })
  bs.sort(function (a, b) { return a - b })
  return { r: rs[mid] || 0, g: gs[mid] || 0, b: bs[mid] || 0 }
}

/**
 * 自动识别并裁掉图片四周的「空白边 / 桌面背景」（可选功能，默认 maxTrimRatio=0 不裁）。
 *
 * 判定一行（或一列）属于可裁边缘的条件（二者满足其一）：
 * 1. 与最外沿背景色足够一致（差异像素 ≤ backgroundAllowRatio）——去掉桌面/黑边/白边；
 * 2. 几乎整行都是纸张亮色且几乎没有深色墨迹——去掉白纸留白、页边；
 * 一旦遇到正文墨迹（或无法判为边缘）立即停止，避免裁到作答内容。
 * 为避免误伤，每边最多裁 maxTrimRatio（默认 12%），且内容区至少保留 minContentRatio（默认 55%）。
 *
 * @param {Uint8Array|Buffer} rgba
 * @returns {{left:number, top:number, right:number, bottom:number}} 像素裁边量
 */
function computeContentTrim(rgba, width, height, options) {
  const none = { left: 0, top: 0, right: 0, bottom: 0 }
  const opts = Object.assign({}, TRIM_DEFAULTS, options && typeof options === 'object' ? options : {})
  const w = Math.round(Number(width) || 0)
  const h = Math.round(Number(height) || 0)
  if (!rgba || w < 8 || h < 8 || rgba.length < w * h * 4) return none
  const maxTrimX = Math.min(
    Math.floor(w * opts.maxTrimRatio),
    Math.floor(w * (1 - opts.minContentRatio))
  )
  const maxTrimY = Math.min(
    Math.floor(h * opts.maxTrimRatio),
    Math.floor(h * (1 - opts.minContentRatio))
  )
  if (maxTrimX <= 0 && maxTrimY <= 0) return none

  // 采样估计纸张亮度（90 分位），用于识别白纸空白边与深色墨迹
  const hist = new Uint32Array(256)
  const sampleStep = Math.max(1, Math.floor(Math.sqrt((w * h) / 40000)))
  let sampled = 0
  for (let y = 0; y < h; y += sampleStep) {
    for (let x = 0; x < w; x += sampleStep) {
      const idx = (y * w + x) * 4
      const l = Math.floor(lumaAt(rgba, idx))
      hist[l < 0 ? 0 : l > 255 ? 255 : l] += 1
      sampled += 1
    }
  }
  if (!sampled) return none
  let acc = 0
  let p90 = 235
  const target = sampled * 0.9
  for (let v = 0; v < 256; v += 1) {
    acc += hist[v]
    if (acc >= target) {
      p90 = v
      break
    }
  }
  const brightThreshold = p90 * 0.82
  const inkThreshold = p90 * 0.62
  const tol = Math.max(8, Number(opts.tolerance) || TRIM_DEFAULTS.tolerance)

  function lineIsMargin(getIdx, count, bg) {
    let nonBg = 0
    let bright = 0
    let ink = 0
    for (let i = 0; i < count; i += 1) {
      const idx = getIdx(i)
      const r = rgba[idx]
      const g = rgba[idx + 1]
      const b = rgba[idx + 2]
      if (
        Math.abs(r - bg.r) > tol ||
        Math.abs(g - bg.g) > tol ||
        Math.abs(b - bg.b) > tol
      ) {
        nonBg += 1
      }
      const l = 0.299 * r + 0.587 * g + 0.114 * b
      if (l >= brightThreshold) bright += 1
      else if (l <= inkThreshold) ink += 1
    }
    if (nonBg / count <= opts.backgroundAllowRatio) return true
    return bright / count >= opts.blankPaperRatio && ink / count <= opts.inkAllowRatio
  }

  function trimFromEdge(limit, outerBg, getIdxForLine, count) {
    let trimmed = 0
    while (trimmed < limit && lineIsMargin(getIdxForLine(trimmed), count, outerBg)) {
      trimmed += 1
    }
    return trimmed
  }

  const topBg = medianOfSample(rgba, w, h, function (i) { return i * 4 }, w)
  const bottomBg = medianOfSample(rgba, w, h, function (i) { return ((h - 1) * w + i) * 4 }, w)
  const leftBg = medianOfSample(rgba, w, h, function (i) { return i * w * 4 }, h)
  const rightBg = medianOfSample(rgba, w, h, function (i) { return (i * w + (w - 1)) * 4 }, h)

  const top = trimFromEdge(maxTrimY, topBg, function (line) {
    return function (i) { return (line * w + i) * 4 }
  }, w)
  const bottom = trimFromEdge(maxTrimY, bottomBg, function (line) {
    const y = h - 1 - line
    return function (i) { return (y * w + i) * 4 }
  }, w)
  const left = trimFromEdge(maxTrimX, leftBg, function (line) {
    return function (i) { return (i * w + line) * 4 }
  }, h)
  const right = trimFromEdge(maxTrimX, rightBg, function (line) {
    const x = w - 1 - line
    return function (i) { return (i * w + x) * 4 }
  }, h)

  const minW = Math.max(1, Math.floor(w * opts.minContentRatio))
  const minH = Math.max(1, Math.floor(h * opts.minContentRatio))
  let leftOut = left
  let rightOut = right
  let topOut = top
  let bottomOut = bottom
  if (leftOut + rightOut > w - minW) {
    const overflow = leftOut + rightOut - (w - minW)
    rightOut = Math.max(0, rightOut - overflow)
    if (leftOut + rightOut > w - minW) leftOut = Math.max(0, w - minW - rightOut)
  }
  if (topOut + bottomOut > h - minH) {
    const overflowY = topOut + bottomOut - (h - minH)
    bottomOut = Math.max(0, bottomOut - overflowY)
    if (topOut + bottomOut > h - minH) topOut = Math.max(0, h - minH - bottomOut)
  }
  return { left: leftOut, top: topOut, right: rightOut, bottom: bottomOut }
}

function cropRgbaRegion(rgba, width, height, left, top, right, bottom) {
  const newW = width - left - right
  const newH = height - top - bottom
  if (newW <= 0 || newH <= 0) return null
  if (!left && !top && !right && !bottom) return { data: rgba, width: width, height: height }
  const out = new Uint8Array(newW * newH * 4)
  for (let y = 0; y < newH; y += 1) {
    const srcStart = ((top + y) * width + left) * 4
    const dstStart = y * newW * 4
    out.set(rgba.subarray(srcStart, srcStart + newW * 4), dstStart)
  }
  return { data: out, width: newW, height: newH }
}

/**
 * 把「原图坐标系」的裁切区域换算到「旋转 + 自动去边后」的新图坐标系。
 * crop 以原图（模型看到的输入图）为基准；旋转后先做坐标换算，再扣掉自动裁边并归一化。
 * 非法/为空返回 null。
 */
function rebaseCropAfterTrimAndRotation(crop, rotate, rotatedWidth, rotatedHeight, trim) {
  if (crop === null || crop === undefined) return null
  const c1 = transformCropForRotation(crop, rotate)
  if (!c1) return null
  const rw = Number(rotatedWidth) || 0
  const rh = Number(rotatedHeight) || 0
  if (!(rw > 0) || !(rh > 0)) return c1
  const t = trim && typeof trim === 'object' ? trim : {}
  const left = clampNumber(Math.round(Number(t.left) || 0), 0, rw - 2)
  const top = clampNumber(Math.round(Number(t.top) || 0), 0, rh - 2)
  const right = clampNumber(Math.round(Number(t.right) || 0), 0, rw - left - 2)
  const bottom = clampNumber(Math.round(Number(t.bottom) || 0), 0, rh - top - 2)
  const newW = rw - left - right
  const newH = rh - top - bottom
  if (!(newW > 0) || !(newH > 0)) return c1
  let x0 = clampNumber(c1.x * rw - left, 0, newW)
  let x1 = clampNumber((c1.x + c1.width) * rw - left, 0, newW)
  let y0 = clampNumber(c1.y * rh - top, 0, newH)
  let y1 = clampNumber((c1.y + c1.height) * rh - top, 0, newH)
  const minPxW = Math.max(1, newW * 0.02)
  const minPxH = Math.max(1, newH * 0.02)
  if (x1 - x0 < minPxW) {
    x1 = Math.min(newW, x0 + minPxW)
    x0 = Math.max(0, x1 - minPxW)
  }
  if (y1 - y0 < minPxH) {
    y1 = Math.min(newH, y0 + minPxH)
    y0 = Math.max(0, y1 - minPxH)
  }
  const round5 = function (value) {
    return Math.round(value * 100000) / 100000
  }
  const width = round5(Math.max(0.02, (x1 - x0) / newW))
  const height = round5(Math.max(0.02, (y1 - y0) / newH))
  return {
    x: round5(Math.min(1 - width, Math.max(0, x0 / newW))),
    y: round5(Math.min(1 - height, Math.max(0, y0 / newH))),
    width: width,
    height: height
  }
}

/**
 * 旋转 +（可选）自动去除边缘留白/桌面 + 重新编码 JPEG（单次解码）。
 * 用于整卷提交自动处理：方向转正后顺带裁掉四边非作答区域，返回裁边像素量供裁切坐标换算。
 * 角度为 0 且无需裁边时原样返回 dataUrl（不重编码、不损失画质）。
 * @returns {{dataUrl:string,width:number,height:number,bytes:number,mime:string,quality:number,rotate:number,rotated:boolean,trimmed:boolean,rotatedWidth:number,rotatedHeight:number,trim:{left:number,top:number,right:number,bottom:number}}}
 */
function rotateAndTrimJpegDataUrl(dataUrl, rotate, options) {
  const angle = normalizeRotationAngle(rotate)
  if (angle === null) {
    throw providerError('AUTO_ROTATE_INVALID_ANGLE', '自动转正角度不合法（仅支持 0/90/180/270）')
  }
  const text = String(dataUrl || '').trim()
  const match = /^data:image\/(jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/i.exec(text)
  if (!match) {
    throw providerError(
      'AUTO_ROTATE_UNSUPPORTED_IMAGE',
      '自动转正/去边仅支持 JPEG 作答图片（当前图片不是 JPEG），请重新上传作答照片'
    )
  }
  let jpeg
  try {
    jpeg = require('jpeg-js')
  } catch (error) {
    throw providerError('AUTO_ROTATE_UNAVAILABLE', '服务端缺少图片处理依赖 jpeg-js，无法自动转正/去边')
  }
  const base64 = match[2].replace(/\s+/g, '')
  const buffer = Buffer.from(base64, 'base64')
  let decoded
  try {
    decoded = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 180 })
  } catch (error) {
    throw providerError('AUTO_ROTATE_DECODE_FAILED', '自动处理作答图片时解码失败，请重新上传该页')
  }
  if (!decoded || !decoded.width || !decoded.height) {
    throw providerError('AUTO_ROTATE_DECODE_FAILED', '自动处理作答图片时解码失败，请重新上传该页')
  }
  const rotated = rotatePixelsRgba(decoded.data, decoded.width, decoded.height, angle)
  const trimOpts = options && typeof options === 'object' && options.trim ? options.trim : {}
  const trim = computeContentTrim(rotated.data, rotated.width, rotated.height, trimOpts)
  const trimmed = Boolean(trim.left || trim.top || trim.right || trim.bottom)
  if (angle === 0 && !trimmed) {
    return {
      dataUrl: text,
      width: rotated.width,
      height: rotated.height,
      bytes: dataUrlByteLength(text),
      mime: 'image/jpeg',
      quality: 1,
      rotate: 0,
      rotated: false,
      trimmed: false,
      rotatedWidth: rotated.width,
      rotatedHeight: rotated.height,
      trim: trim
    }
  }
  const cropped = cropRgbaRegion(
    rotated.data,
    rotated.width,
    rotated.height,
    trim.left,
    trim.top,
    trim.right,
    trim.bottom
  )
  if (!cropped) {
    throw providerError('AUTO_ROTATE_DECODE_FAILED', '自动处理作答图片失败，请重新上传该页')
  }
  const qualities = [90, 82, 74, 66]
  let chosen = null
  for (let i = 0; i < qualities.length; i += 1) {
    const encoded = jpeg.encode(
      {
        data: Buffer.from(cropped.data.buffer, cropped.data.byteOffset, cropped.data.byteLength),
        width: cropped.width,
        height: cropped.height
      },
      qualities[i]
    )
    const outBase64 = Buffer.from(encoded.data).toString('base64')
    const outUrl = 'data:image/jpeg;base64,' + outBase64
    const bytes = dataUrlByteLength(outUrl)
    chosen = {
      dataUrl: outUrl,
      width: cropped.width,
      height: cropped.height,
      bytes: bytes,
      mime: 'image/jpeg',
      quality: qualities[i],
      rotate: angle,
      rotated: angle !== 0,
      trimmed: trimmed,
      rotatedWidth: rotated.width,
      rotatedHeight: rotated.height,
      trim: trim
    }
    if (bytes <= 2.8 * 1024 * 1024) break
  }
  if (!chosen || chosen.bytes > 2.9 * 1024 * 1024) {
    throw providerError('AUTO_ROTATE_TOO_LARGE', '自动处理后的图片仍超过大小上限，请重新拍摄该页')
  }
  return chosen
}

module.exports = {
  ORIENTATION_ANGLES,
  ORIENTATION_CONFIDENCE_MIN,
  ORIENTATION_VISION_TIMEOUT_MS,
  TRIM_DEFAULTS,
  ORIENTATION_PROMPT,
  normalizeRotationAngle,
  readVisionContentText,
  readVisionMessageText,
  parseOrientationModelText,
  pickRotationDecision,
  transformCropForRotation,
  rotatePixelsRgba,
  rotateJpegDataUrl,
  computeContentTrim,
  rebaseCropAfterTrimAndRotation,
  rotateAndTrimJpegDataUrl
}
