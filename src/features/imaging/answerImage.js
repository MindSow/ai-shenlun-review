/**
 * 学员作答图片的前端读取与压缩（浏览器端，纯浏览器 API）。
 *
 * 为什么压缩：手机拍照原图常 3–8MB，student-api 单页上限 3MB、请求体上限 6MB；
 * 上传前按最长边缩到 1600px 并转 JPEG（白底，避免 PNG 透明区域变黑），
 * 既保留手写清晰度，又把单页控制到约 150–500KB。
 *
 * 注意：不改写原图内容语义；压缩失败/格式不支持时明确报错，绝不静默吞掉。
 */

export const ANSWER_IMAGE_MAX_SIDE = 1600
export const ANSWER_IMAGE_QUALITY = 0.82
/** 单页压缩后的目标字节软上限：超过则再降一档质量（最多让到 0.6） */
export const ANSWER_IMAGE_SOFT_BYTES = 1.4 * 1024 * 1024

export const ANSWER_IMAGE_CODES = Object.freeze({
  INVALID_IMAGE: 'INVALID_IMAGE',
  IMAGE_DECODE_FAILED: 'IMAGE_DECODE_FAILED',
  CANVAS_UNAVAILABLE: 'CANVAS_UNAVAILABLE',
  IMAGE_TOO_LARGE: 'IMAGE_TOO_LARGE'
})

function imageError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** 按最长边等比缩放（不放大），返回整数像素尺寸 */
export function targetAnswerImageSize(width, height, maxSide = ANSWER_IMAGE_MAX_SIDE) {
  const w = Number(width)
  const h = Number(height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return { width: 1, height: 1 }
  const limit = Number(maxSide) > 0 ? Number(maxSide) : ANSWER_IMAGE_MAX_SIDE
  const longest = Math.max(w, h)
  if (longest <= limit) return { width: Math.round(w), height: Math.round(h) }
  const ratio = limit / longest
  return {
    width: Math.max(1, Math.round(w * ratio)),
    height: Math.max(1, Math.round(h * ratio))
  }
}

export function isImageFileName(name) {
  return /\.(jpe?g|png|webp|bmp|gif|heic|heif)$/i.test(String(name || ''))
}

export function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    try {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result || ''))
      reader.onerror = () =>
        reject(imageError(ANSWER_IMAGE_CODES.IMAGE_DECODE_FAILED, '读取图片文件失败：' + ((file && file.name) || '')))
      reader.readAsDataURL(file)
    } catch (error) {
      reject(imageError(ANSWER_IMAGE_CODES.IMAGE_DECODE_FAILED, '浏览器无法读取该图片：' + ((error && error.message) || error)))
    }
  })
}

function loadImageElement(dataUrl) {
  return new Promise((resolve, reject) => {
    try {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () =>
        reject(
          imageError(
            ANSWER_IMAGE_CODES.IMAGE_DECODE_FAILED,
            '浏览器无法解码这张图片（可能是 HEIC 等格式）；请改拍 JPG/PNG 或从相册另存为 JPG 后重试'
          )
        )
      img.src = dataUrl
    } catch (error) {
      reject(imageError(ANSWER_IMAGE_CODES.IMAGE_DECODE_FAILED, (error && error.message) || '图片加载失败'))
    }
  })
}

function dataUrlByteLength(dataUrl) {
  const base64 = String(dataUrl || '').split(',').pop() || ''
  return Math.floor((base64.length * 3) / 4)
}

/**
 * 压缩一张作答图片为 JPEG data URL。
 * @param {File|Blob} file
 * @param {{maxSide?:number, quality?:number}} [options]
 * @returns {Promise<{dataUrl:string,width:number,height:number,mime:string,bytes:number,originalName:string,originalBytes:number,quality:number}>}
 */
export async function compressAnswerImage(file, options = {}) {
  if (!file || typeof file !== 'object') {
    throw imageError(ANSWER_IMAGE_CODES.INVALID_IMAGE, '没有选择图片文件')
  }
  const type = String(file.type || '')
  if (!type.startsWith('image/') && !isImageFileName(file.name)) {
    throw imageError(ANSWER_IMAGE_CODES.INVALID_IMAGE, '只支持上传图片文件（作答照片）')
  }
  const dataUrl = await readFileAsDataUrl(file)
  if (!dataUrl) {
    throw imageError(ANSWER_IMAGE_CODES.INVALID_IMAGE, '图片内容为空')
  }
  const img = await loadImageElement(dataUrl)
  const srcWidth = img.naturalWidth || img.width
  const srcHeight = img.naturalHeight || img.height
  if (!(srcWidth > 0) || !(srcHeight > 0)) {
    throw imageError(ANSWER_IMAGE_CODES.IMAGE_DECODE_FAILED, '图片尺寸无效，无法压缩')
  }
  const size = targetAnswerImageSize(srcWidth, srcHeight, options.maxSide)
  const canvas = document.createElement('canvas')
  canvas.width = size.width
  canvas.height = size.height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw imageError(ANSWER_IMAGE_CODES.CANVAS_UNAVAILABLE, '当前浏览器无法创建 Canvas，无法压缩作答图片')
  }
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)

  // 先按目标质量编码；仍超过软上限时降两档质量，控制上传体积
  const qualities = []
  const baseQuality = Number(options.quality) > 0 ? Number(options.quality) : ANSWER_IMAGE_QUALITY
  qualities.push(baseQuality)
  if (baseQuality > 0.7) qualities.push(0.7)
  if (baseQuality > 0.6) qualities.push(0.6)
  let compressed = ''
  let usedQuality = baseQuality
  for (let i = 0; i < qualities.length; i += 1) {
    usedQuality = qualities[i]
    compressed = canvas.toDataURL('image/jpeg', usedQuality)
    if (dataUrlByteLength(compressed) <= ANSWER_IMAGE_SOFT_BYTES) break
  }
  // 释放画布内存
  canvas.width = 0
  canvas.height = 0
  if (!compressed || !compressed.startsWith('data:image/jpeg')) {
    throw imageError(ANSWER_IMAGE_CODES.IMAGE_DECODE_FAILED, '图片压缩失败，请换一张照片重试')
  }
  const bytes = dataUrlByteLength(compressed)
  if (bytes > 2.8 * 1024 * 1024) {
    throw imageError(ANSWER_IMAGE_CODES.IMAGE_TOO_LARGE, '压缩后图片仍超过大小上限，请靠近拍摄或裁剪后重试')
  }
  return {
    dataUrl: compressed,
    width: size.width,
    height: size.height,
    mime: 'image/jpeg',
    bytes: bytes,
    originalName: String(file.name || '作答照片'),
    originalBytes: Number(file.size) || 0,
    quality: usedQuality
  }
}

/** 归一化裁切区域（相对整图 0..1 的 x/y/width/height）；非法/过小返回 null */
export function normalizeCropRect(crop) {
  if (!crop || typeof crop !== 'object') return null
  let x
  let y
  let width
  let height
  if (crop.width !== undefined || crop.height !== undefined || crop.x !== undefined || crop.y !== undefined) {
    x = Number(crop.x)
    y = Number(crop.y)
    width = Number(crop.width)
    height = Number(crop.height)
  } else if (
    crop.left !== undefined ||
    crop.top !== undefined ||
    crop.right !== undefined ||
    crop.bottom !== undefined
  ) {
    const left = Number(crop.left) || 0
    const top = Number(crop.top) || 0
    const right = Number(crop.right) || 0
    const bottom = Number(crop.bottom) || 0
    if (left < 0 || top < 0 || right < 0 || bottom < 0 || left + right >= 1 || top + bottom >= 1) return null
    x = left
    y = top
    width = 1 - left - right
    height = 1 - top - bottom
  } else {
    return null
  }
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    x < 0 ||
    y < 0 ||
    width < 0.02 ||
    height < 0.02 ||
    x + width > 1.0001 ||
    y + height > 1.0001
  ) {
    return null
  }
  return {
    x: Math.max(0, Math.min(1, x)),
    y: Math.max(0, Math.min(1, y)),
    width: Math.min(1 - Math.max(0, x), width),
    height: Math.min(1 - Math.max(0, y), height)
  }
}

/** 四边裁剪百分比（裁掉比例 0–100）→ 标准 crop 对象；把整页裁到只剩极小区域时返回 null */
export function cropFromTrimPercents(trim = {}, minSide = 0.15) {
  const left = Number(trim.left) || 0
  const top = Number(trim.top) || 0
  const right = Number(trim.right) || 0
  const bottom = Number(trim.bottom) || 0
  const widthPct = 100 - left - right
  const heightPct = 100 - top - bottom
  if (left < 0 || top < 0 || right < 0 || bottom < 0) return null
  if (widthPct < minSide * 100 || heightPct < minSide * 100) return null
  const crop = normalizeCropRect({
    x: left / 100,
    y: top / 100,
    width: widthPct / 100,
    height: heightPct / 100
  })
  return crop
}

function encodeCanvasJpeg(canvas, baseQuality) {
  const qualities = []
  const base = Number(baseQuality) > 0 ? Number(baseQuality) : ANSWER_IMAGE_QUALITY
  qualities.push(base)
  if (base > 0.7) qualities.push(0.7)
  if (base > 0.6) qualities.push(0.6)
  let compressed = ''
  let usedQuality = base
  for (let i = 0; i < qualities.length; i += 1) {
    usedQuality = qualities[i]
    compressed = canvas.toDataURL('image/jpeg', usedQuality)
    if (dataUrlByteLength(compressed) <= ANSWER_IMAGE_SOFT_BYTES) break
  }
  return { compressed, usedQuality }
}

/**
 * 旋转 / 裁切已有作答图片（data URL）并输出 JPEG data URL。
 * rotate 取 0 / 90 / 180 / 270（顺时针角度）；crop 为相对旋转后图片的归一化区域。
 * 用于：整卷上传图片转正、裁剪去水印/白边；老师端按题区域裁切后再 OCR。
 */
export async function transformAnswerImage(dataUrl, options = {}) {
  const source = String(dataUrl || '')
  if (!source.startsWith('data:image/')) {
    throw imageError(ANSWER_IMAGE_CODES.INVALID_IMAGE, '图片数据不是合法的 data URL')
  }
  const img = await loadImageElement(source)
  const srcWidth = img.naturalWidth || img.width
  const srcHeight = img.naturalHeight || img.height
  if (!(srcWidth > 0) || !(srcHeight > 0)) {
    throw imageError(ANSWER_IMAGE_CODES.IMAGE_DECODE_FAILED, '图片尺寸无效，无法旋转/裁剪')
  }
  const rawRotate = Number(options.rotate) || 0
  const rotate = ((Math.round(rawRotate / 90) * 90) % 360 + 360) % 360
  const rotW = rotate === 90 || rotate === 270 ? srcHeight : srcWidth
  const rotH = rotate === 90 || rotate === 270 ? srcWidth : srcHeight
  const cropInput = options.crop
  let crop = { x: 0, y: 0, width: 1, height: 1 }
  if (cropInput !== undefined && cropInput !== null) {
    const normalized = normalizeCropRect(cropInput)
    if (!normalized) {
      throw imageError(ANSWER_IMAGE_CODES.INVALID_IMAGE, '裁切区域不合法：裁切后区域至少保留原图的 2%')
    }
    crop = normalized
  }
  const cropPxX = Math.round(crop.x * rotW)
  const cropPxY = Math.round(crop.y * rotH)
  const cropPxW = Math.max(1, Math.round(crop.width * rotW))
  const cropPxH = Math.max(1, Math.round(crop.height * rotH))
  const size = targetAnswerImageSize(cropPxW, cropPxH, options.maxSide)
  const canvas = document.createElement('canvas')
  canvas.width = size.width
  canvas.height = size.height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw imageError(ANSWER_IMAGE_CODES.CANVAS_UNAVAILABLE, '当前浏览器无法创建 Canvas，无法处理作答图片')
  }
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const scaleX = size.width / cropPxW
  const scaleY = size.height / cropPxH
  ctx.save()
  ctx.scale(scaleX, scaleY)
  ctx.translate(-cropPxX, -cropPxY)
  ctx.translate(rotW / 2, rotH / 2)
  ctx.rotate((rotate * Math.PI) / 180)
  ctx.drawImage(img, -srcWidth / 2, -srcHeight / 2)
  ctx.restore()
  const { compressed, usedQuality } = encodeCanvasJpeg(canvas, options.quality)
  canvas.width = 0
  canvas.height = 0
  if (!compressed || !compressed.startsWith('data:image/jpeg')) {
    throw imageError(ANSWER_IMAGE_CODES.IMAGE_DECODE_FAILED, '图片旋转/裁剪处理失败，请重试')
  }
  const bytes = dataUrlByteLength(compressed)
  if (bytes > 2.8 * 1024 * 1024) {
    throw imageError(ANSWER_IMAGE_CODES.IMAGE_TOO_LARGE, '处理后图片仍超过大小上限，请缩小裁剪范围或重新拍摄')
  }
  return {
    dataUrl: compressed,
    width: size.width,
    height: size.height,
    mime: 'image/jpeg',
    bytes: bytes,
    quality: usedQuality,
    rotate: rotate,
    crop: crop
  }
}

/** 只做旋转（顺时针 90 / 180 / 270） */
export function rotateAnswerImage(dataUrl, rotate, options = {}) {
  return transformAnswerImage(dataUrl, Object.assign({}, options, { rotate: rotate }))
}

/** 按归一化区域裁切（用于老师端按题裁切后再 OCR；无裁切时原样返回） */
export async function cropAnswerImageRegion(dataUrl, crop, options = {}) {
  if (!crop) return String(dataUrl || '')
  const result = await transformAnswerImage(
    dataUrl,
    Object.assign({ quality: 0.85 }, options, { crop: crop })
  )
  return result.dataUrl
}
