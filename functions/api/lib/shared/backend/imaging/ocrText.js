'use strict'

/**
 * OCR 常量与纯文本处理内核（无网络、无密钥、无数据库）。
 *
 * 被云函数 OCR provider 编排（functions/api/lib/ocr/index.js）引用，
 * 也是两个云函数共享的单一实现：图片 data URL 校验、OCR 文本归一、
 * 作答文本回排、方案选择链。
 */

const PROVIDER_TESSERACT = 'tesseract'
const PROVIDER_VISION = 'vision'
const OCR_PURPOSES = Object.freeze(['answer_image', 'rubric_pdf', 'general'])
const MAX_IMAGES_PER_REQUEST = 3
const MAX_IMAGE_BYTES = 3 * 1024 * 1024
const ALLOWED_MIME = Object.freeze(['image/jpeg', 'image/png', 'image/webp'])
/** 作答图片首轮识别字数明显偏少（可能漏行/漏页）时，允许用下一个方案复核 */
const OCR_ANSWER_LOW_YIELD_CHARS = 20
/** Tesseract 置信度低于该值（手写场景）时提示结果不可靠，建议视觉模型或手工核对 */
const OCR_TESSERACT_LOW_CONFIDENCE = 60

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

/** 分点/题号开头：识别到这些标记时另起一段（如「第二题」「2.」「3、」「(一)」「一、」） */
const OCR_PARAGRAPH_MARKER_RE =
  /^(?:第[一二三四五六七八九十百零\d]+题|问题?[一二三四五六七八九十\d]+|[一二三四五六七八九十]+[、.．]|[（(][一二三四五六七八九十\d]+[)）]|[一二三四五六七八九十]+[)）]|\d{1,2}[、.．)）](?!\d))/
/** 仅题号、没有正文的标题行（如「第二题」）单独成段，不与下一行标题/正文粘连 */
const OCR_STANDALONE_MARKER_RE = /^(?:第[一二三四五六七八九十百零\d]+题[：:、.．]?|问题?[一二三四五六七八九十\d]+[：:、.．]?)$/
/** 行内紧跟句末标点的分点/题号（如「…提升知名度。2.由国内市场变」）也要拆成新段 */
const OCR_INLINE_MARKER_RE =
  /([。；;！!？?])\s*(?=(?:[1-9]\d?[、.．)）](?!\d)|第[一二三四五六七八九十百零\d]+题|[（(][一二三四五六七八九十\d]+[)）]))/g

/**
 * 把 OCR 因图片宽度产生的句中断行接回去（作答文本用）。
 * - 空行仍作为段落分隔；
 * - 遇到题号/分点标记（第二题、2.、3、、(一)、一、）另起一段，行内紧跟句末标点的分点也拆段；
 * - 其余换行直接接续：两侧都是英文字母/数字时补一个空格，中文直接相连；
 * - 避免保留原图逐行折行导致作答文本「不连贯、全是回车」。
 */
function reflowAnswerOcrText(input) {
  const raw = typeof input === 'string' ? input : String(input || '')
  const paragraphs = []
  const joinPiece = function (prev, next) {
    if (!prev) return next
    if (!next) return prev
    const asciiBoundary = /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(next)
    return prev + (asciiBoundary ? ' ' : '') + next
  }
  const flush = function (current) {
    if (!current) return ''
    paragraphs.push(current)
    return ''
  }

  const rawLines = raw.replace(/\r\n?/g, '\n').split('\n')
  const lines = []
  for (let r = 0; r < rawLines.length; r += 1) {
    const trimmed = rawLines[r].replace(/\s+/g, ' ').trim()
    if (!trimmed) {
      lines.push('')
      continue
    }
    const pieces = trimmed.replace(OCR_INLINE_MARKER_RE, '$1\n').split('\n')
    for (let p = 0; p < pieces.length; p += 1) {
      const piece = pieces[p].trim()
      if (piece) lines.push(piece)
    }
  }

  let current = ''
  let pendingBlank = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line) {
      pendingBlank = true
      continue
    }
    const isMarker = OCR_PARAGRAPH_MARKER_RE.test(line)
    const prevEnded = /[。！？；.!?;：:」』）)]$/.test(current)
    // 空行只有在上段已收句、或下一行是题号/分点时才真正分段；句中折行造成的空行接回去
    if (current && (isMarker || (pendingBlank && prevEnded))) {
      current = flush(current)
    }
    if (current && pendingBlank && prevEnded) current = flush(current)
    current = joinPiece(current, line)
    pendingBlank = false
    if (OCR_STANDALONE_MARKER_RE.test(line)) {
      current = flush(current)
    }
  }
  flush(current)
  return paragraphs.join('\n').trim()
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

/* ESM-BRIDGE:START */
module.exports = {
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
}
/* ESM-BRIDGE:END */
