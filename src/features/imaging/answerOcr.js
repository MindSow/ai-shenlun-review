/**
 * 作答图片 OCR —— 云端独立模块客户端封装（兼容原 recognizeAnswerImages 接口）。
 *
 * 学员端只负责拍照/选图上传（学员只传图）；识别在云端完成（方案A 云函数 Tesseract /
 * 方案B 视觉模型，模块见 functions/api/lib/ocr/*）。本文件只负责：
 * - 逐张把作答图片 data URL 调 `ocr.recognize`（purpose='answer_image'）；
 * - 汇报逐页进度，合并识别文字为可编辑草稿；
 * - 识别失败不编造文字，返回明确错误让调用方提示手填或改走老师端。
 *
 * 不再加载浏览器端本地 OCR 运行文件，也不访问外链/CDN、不含任何密钥。
 */

import { ocrRecognize } from '../../lib/api.js'

export const ANSWER_OCR_CODES = Object.freeze({
  OCR_UNSUPPORTED: 'OCR_UNSUPPORTED',
  OCR_FAILED: 'OCR_FAILED',
  OCR_NO_IMAGES: 'OCR_NO_IMAGES'
})

function ocrError(code, message, detail) {
  const error = new Error(message)
  error.code = code
  error.detail = detail || null
  return error
}

/**
 * 识别多张作答图片里的文字（云端）。
 * @param {string[]} dataUrls 图片 data URL 列表（按页顺序）
 * @param {{onProgress?:(info:{page?:number,total?:number,status:string,progress?:number})=>void, allowPartial?:boolean}} [options]
 *   allowPartial=true 时单页失败不会中断整题识别：成功页照常返回，失败页记录在 page_errors 并写入 warnings
 * @returns {Promise<{text:string,page_texts:string[],page_count:number,provider:string,warnings:string[],page_errors:Array}>}
 */
/** 单页识别字数低于该值（去空白后）时提示人工核对，避免漏页/漏行直接进入 AI 初批 */
export const ANSWER_OCR_LOW_CHARS = 20

export async function recognizeAnswerImages(dataUrls, options = {}) {
  const list = (Array.isArray(dataUrls) ? dataUrls : []).filter(
    (item) => typeof item === 'string' && item.trim()
  )
  if (!list.length) {
    throw ocrError(ANSWER_OCR_CODES.OCR_NO_IMAGES, '没有可识别的作答图片')
  }
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  if (onProgress) onProgress({ page: 0, total: list.length, status: 'loading', progress: 0 })

  const allowPartial = options.allowPartial === true
  const pageTexts = []
  const pageChars = []
  const pageProviders = []
  const pageErrors = []
  const warnings = []
  let provider = ''
  for (let i = 0; i < list.length; i += 1) {
    if (onProgress) {
      onProgress({ page: i + 1, total: list.length, status: 'recognizing', progress: 0 })
    }
    let result = null
    try {
      result = await ocrRecognize([list[i]], { purpose: 'answer_image' })
    } catch (error) {
      const code = (error && error.code) || ANSWER_OCR_CODES.OCR_FAILED
      const message = (error && error.message) || '云端 OCR 识别失败'
      const pagePrefix = `第 ${i + 1} 张图片`
      const friendly = message.startsWith(pagePrefix) ? message : `${pagePrefix}识别失败：${message}`
      if (!allowPartial) {
        throw ocrError(code, friendly, {
          page: i + 1,
          total: list.length,
          upstream: error && error.detail ? error.detail : null
        })
      }
      // 单页失败不丢弃其它页：记录该页为空与错误原因，由调用方明确提示老师核对/重试该页
      pageTexts.push('')
      pageChars.push(0)
      pageProviders.push('')
      pageErrors.push({ page: i + 1, code: code, message: friendly })
      warnings.push(`第 ${i + 1} 页识别失败：${message}（其它页已照常识别，请重试该页或对照原图补录）`)
      if (onProgress) {
        onProgress({ page: i + 1, total: list.length, status: 'failed', progress: 0 })
      }
      continue
    }
    const pageText = String((result && result.text) || '').trim()
    pageTexts.push(pageText)
    const meaningfulChars = pageText.replace(/\s+/g, '').length
    pageChars.push(meaningfulChars)
    const pageProvider = String((result && result.provider) || '')
    pageProviders.push(pageProvider)
    if (result && result.provider) provider = String(result.provider)
    if (result && Array.isArray(result.warnings) && result.warnings.length) {
      warnings.push(...result.warnings.map((item) => String(item)))
    }
    if (meaningfulChars < ANSWER_OCR_LOW_CHARS) {
      warnings.push(
        `第 ${i + 1} 页识别字数较少（${meaningfulChars} 字），可能漏行或漏页，请对照原图核对补充`
      )
    }
    if (onProgress) {
      onProgress({ page: i + 1, total: list.length, status: 'done', progress: 100 })
    }
  }

  const text = pageTexts.filter(Boolean).join('\n\n')
  return {
    text: text,
    page_texts: pageTexts,
    page_chars: pageChars,
    page_providers: pageProviders,
    page_count: list.length,
    provider: provider,
    warnings: warnings,
    page_errors: pageErrors
  }
}
