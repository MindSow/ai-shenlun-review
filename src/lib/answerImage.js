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
