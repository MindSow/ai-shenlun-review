/**
 * 扫描版 PDF（无文字层）的 PDF 页面渲染 + 云端 OCR。
 *
 * 为什么这样拆：
 * - 浏览器端只做「PDF 页面 → 画布 → JPEG data URL」的本机渲染（pdfjs-dist 已内置）；
 * - 真正的文字识别统一走云端独立 OCR 模块（functions/api/lib/ocr/*，方案A 云函数
 *   Tesseract / 方案B 视觉模型），与应用内「学员作答图片」共用同一能力；
 * - 不再在浏览器下载本地 OCR 引擎、WASM 与中文字库，避免学员端/老师端本地环境差异。
 *
 * 边界（必须如实）：
 * - 只处理前 MAX_OCR_PAGES 页；MAX_OCR_PAGES=null 表示不设上限；
 * - 这是识别草稿，可能有误差：识别结果仍进入同一套解析/人工核对流程，不直接入库；
 * - 不访问外链/CDN、不含任何密钥。
 */

import { loadPdfJs, normalizeOcrText, parsePaperDocument } from '../paper/paperDocImport.js'
import { ocrRecognize } from '../../lib/api.js'

export const PDF_OCR_CODES = Object.freeze({
  OCR_UNSUPPORTED: 'OCR_UNSUPPORTED',
  OCR_FAILED: 'OCR_FAILED',
  OCR_EMPTY: 'OCR_EMPTY',
  OCR_NO_PAGES: 'OCR_NO_PAGES'
})

/**
 * 扫描版 PDF 的 OCR 页数上限：null 表示不设上限（解析阶段先不限制页数）。
 * 如确需限制可在 options.maxPages 显式传入正整数。
 */
export const MAX_OCR_PAGES = null
/** 渲染到 canvas 的目标宽度（像素）：过小影响中文识别，过大拖慢并占内存 */
export const TARGET_PDF_RASTER_WIDTH = 1500
/** 扫描页导出 JPEG 的质量（单页约 150–500KB，控制在云端 OCR 单图上限内） */
export const PDF_OCR_JPEG_QUALITY = 0.82

function ocrError(code, message, detail) {
  const err = new Error(message)
  err.code = code
  err.detail = detail || null
  return err
}

function assertBrowserPdfOcrSupported() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw ocrError(PDF_OCR_CODES.OCR_UNSUPPORTED, '当前环境不支持浏览器 PDF 渲染（缺少 window/document）')
  }
  if (typeof document.createElement !== 'function') {
    throw ocrError(PDF_OCR_CODES.OCR_UNSUPPORTED, '当前环境无法创建 Canvas，不能渲染扫描版 PDF')
  }
}

/**
 * 把扫描版 PDF 的页面渲染为 JPEG 后调用云端 OCR。
 *
 * @param {ArrayBuffer|Uint8Array} arrayBuffer PDF 原始字节
 * @param {object} [options]
 * @param {number} [options.maxPages] 可选的页数上限；不传则不限制
 * @param {(info:{page:number,total:number,status:string,text:string,progress?:number})=>void} [options.onProgress]
 * @returns {Promise<{ text:string, pageCount:number, totalPages:number, truncated:boolean, page_texts:string[], provider:string }>}
 */
export async function recognizeScannedPdfToText(arrayBuffer, options = {}) {
  assertBrowserPdfOcrSupported()
  const explicitMax = Number(options.maxPages)
  const maxPages = Number.isFinite(explicitMax) && explicitMax > 0 ? Math.floor(explicitMax) : null
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null

  if (!arrayBuffer || !arrayBuffer.byteLength) {
    throw ocrError(PDF_OCR_CODES.OCR_NO_PAGES, 'PDF 文件为空')
  }

  const pdfjs = await loadPdfJs()
  const data = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer)

  let doc = null
  try {
    const loadingTask = pdfjs.getDocument({
      data,
      useWorkerFetch: false,
      isEvalSupported: false,
      disableFontFace: true,
      verbosity: 0
    })
    doc = await loadingTask.promise
    const totalPages = doc.numPages
    if (!totalPages) throw ocrError(PDF_OCR_CODES.OCR_NO_PAGES, 'PDF 没有可识别的页面')

    const pageCount = maxPages === null ? totalPages : Math.min(totalPages, maxPages)
    const truncated = totalPages > pageCount

    const pageTexts = []
    let provider = ''
    for (let pageNo = 1; pageNo <= pageCount; pageNo += 1) {
      if (onProgress) {
        onProgress({
          page: pageNo,
          total: pageCount,
          status: 'rendering',
          text: `正在渲染扫描页 ${pageNo} / ${pageCount}…`
        })
      }
      const page = await doc.getPage(pageNo)
      const baseViewport = page.getViewport({ scale: 1 })
      const scale = Math.min(
        3,
        Math.max(1.6, TARGET_PDF_RASTER_WIDTH / Math.max(1, baseViewport.width))
      )
      const viewport = page.getViewport({ scale })

      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.floor(viewport.width))
      canvas.height = Math.max(1, Math.floor(viewport.height))
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) {
        throw ocrError(PDF_OCR_CODES.OCR_UNSUPPORTED, '当前浏览器无法创建 Canvas 2D 上下文，无法渲染扫描版 PDF')
      }
      // 白底：扫描 PDF 页面常是透明底，填白可提高对比度
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      await page.render({ canvasContext: ctx, viewport }).promise

      let dataUrl = ''
      try {
        dataUrl = canvas.toDataURL('image/jpeg', PDF_OCR_JPEG_QUALITY)
      } catch (error) {
        throw ocrError(
          PDF_OCR_CODES.OCR_FAILED,
          `第 ${pageNo} 页扫描图导出失败：` + ((error && error.message) || error)
        )
      }
      // 立刻释放画布内存，大页面不会累加
      canvas.width = 0
      canvas.height = 0
      try {
        page.cleanup()
      } catch (error) {
        /* 释放失败不影响已识别的结果 */
      }

      if (onProgress) {
        onProgress({
          page: pageNo,
          total: pageCount,
          status: 'recognizing',
          text: `正在云端识别扫描页 ${pageNo} / ${pageCount}…`
        })
      }
      let ocrResult = null
      try {
        ocrResult = await ocrRecognize([dataUrl], { purpose: 'rubric_pdf' })
      } catch (error) {
        const failure =
          error && error.code
            ? error
            : ocrError(PDF_OCR_CODES.OCR_FAILED, `第 ${pageNo} 页云端 OCR 失败：` + ((error && error.message) || error))
        throw ocrError(
          failure.code === PDF_OCR_CODES.OCR_UNSUPPORTED ? failure.code : PDF_OCR_CODES.OCR_FAILED,
          `第 ${pageNo} 页 OCR 识别失败：` + (failure.message || '未知错误'),
          failure.detail || null
        )
      }
      const pageRaw = String((ocrResult && ocrResult.text) || '').trim()
      if (ocrResult && ocrResult.provider) provider = String(ocrResult.provider)
      pageTexts.push(pageRaw ? normalizeOcrText(pageRaw) : '')
      if (onProgress) {
        onProgress({
          page: pageNo,
          total: pageCount,
          status: 'done',
          progress: 100,
          text: `已完成第 ${pageNo} / ${pageCount} 页识别`
        })
      }
    }

    const text = pageTexts.join('\n\n')
    if (text.replace(/\s+/g, '').length < 20) {
      throw ocrError(
        PDF_OCR_CODES.OCR_EMPTY,
        'OCR 没有识别出文字：PDF 可能是纯图片或空白页，请检查原件或改用 .docx / .md / .txt'
      )
    }

    return { text, pageCount, totalPages, truncated, page_texts: pageTexts, provider }
  } finally {
    if (doc) {
      try {
        await doc.destroy()
      } catch (error) {
        /* 销毁失败不覆盖主结果 */
      }
    }
  }
}

/**
 * 扫描版 PDF → 云端 OCR 文本 → 与文字版 PDF 相同的试卷解析结果（供上传预览使用）。
 *
 * 返回值结构与 readPaperDocumentFile 的失败/成功体一致，并额外带 ocr 审计字段；
 * 识别文字会经过 parsePaperDocument 的同一套校验（缺标题/题干/分值仍会拒绝）。
 */
export async function ocrScannedPdfToPaper(arrayBuffer, options = {}) {
  const ocr = await recognizeScannedPdfToText(arrayBuffer, options)
  // OCR 会在中文之间插空格；先归一（去相邻空格），再走同一套结构解析
  const normalizedText = normalizeOcrText(ocr.text)
  const parsed = parsePaperDocument(normalizedText)
  const ocrWarnings = [
    {
      line_no: 0,
      message:
        `PDF 无文字层，已用云端 OCR 识别 ${ocr.pageCount} 页` +
        (ocr.truncated ? `（原文共 ${ocr.totalPages} 页，本次设置了上限仅识别前 ${ocr.pageCount} 页）` : '') +
        '；识别文字可能有误差，请逐项核对题干与分值，不正确的改动可改用 .docx/.md 重新上传。'
    }
  ]
  return Object.assign({ format: '.pdf' }, parsed, {
    warnings: ocrWarnings.concat(parsed.warnings || []),
    ocr: {
      used: true,
      provider: ocr.provider || '',
      page_count: ocr.pageCount,
      total_pages: ocr.totalPages,
      truncated: ocr.truncated,
      // 仅用于预览诊断（未入库）：解析未通过时管理员可展开查看 OCR 实际识别出的文字
      text: normalizedText
    },
    // 兼容既有读取字段
    text: normalizedText
  })
}
