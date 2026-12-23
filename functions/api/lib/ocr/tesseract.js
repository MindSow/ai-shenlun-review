'use strict'

/**
 * 方案A：云函数内运行的 tesseract.js（chi_sim 精简字库，随云函数依赖安装）。
 *
 * 运行文件位置：
 * - tesseract.js 与 tesseract.js-core 由 functions/api/package.json 声明、平台安装；
 * - 中文字库来自 @tesseract.js-data/chi_sim（4.0.0_best_int，约 1.7MB），
 *   通过 langPath 指向本地目录，完全离线、不访问 CDN、不需要密钥。
 *
 * 说明：tesseract.js 在 Node 下用 worker_threads 跑 WASM；若平台沙箱禁止线程，
 * 会抛出带 OCR_PROVIDER_FAILED 的明确错误，上层可回退方案B（auto 模式）。
 */

const fs = require('node:fs')
const path = require('node:path')

function providerError(code, message, detail) {
  const err = new Error(message)
  err.code = code
  err.detail = detail || null
  return err
}

let cachedLangDir = null
function resolveChiSimLangDir() {
  if (cachedLangDir) return cachedLangDir
  let pkgJsonPath
  try {
    pkgJsonPath = require.resolve('@tesseract.js-data/chi_sim/package.json')
  } catch (error) {
    throw providerError(
      'OCR_LANG_MISSING',
      '云函数缺少中文字库包 @tesseract.js-data/chi_sim，请确认 functions/api 依赖已安装',
      { message: (error && error.message) || String(error) }
    )
  }
  const candidates = [
    path.join(path.dirname(pkgJsonPath), '4.0.0_best_int'),
    path.join(path.dirname(pkgJsonPath), '4.0.0')
  ]
  for (let i = 0; i < candidates.length; i += 1) {
    const file = path.join(candidates[i], 'chi_sim.traineddata.gz')
    if (fs.existsSync(file)) {
      cachedLangDir = candidates[i]
      return cachedLangDir
    }
  }
  throw providerError('OCR_LANG_MISSING', '未找到 chi_sim.traineddata.gz 中文字库文件')
}

/**
 * 默认按「单块连续文本」切分：手写多行答案常被自动版面分析拆成碎片导致漏行。
 * 保留词间空格便于还原题号/英文缩写；300 DPI 避免小图被当作低分辨率跳过。
 */
const OCR_PRIMARY_PARAMS = Object.freeze({
  tessedit_pageseg_mode: '6',
  preserve_interword_spaces: '1',
  user_defined_dpi: '300'
})

/** 兜底重试：稀疏文本模式，尽量把密集手写块里漏掉的行也扫出来 */
const OCR_SPARSE_PARAMS = Object.freeze({
  tessedit_pageseg_mode: '11',
  preserve_interword_spaces: '1',
  user_defined_dpi: '300'
})

const RETRY_MIN_CHARS = 25
const RETRY_MIN_CONFIDENCE = 60

function meaningfulLength(text) {
  return String(text || '').replace(/\s+/g, '').length
}

/** 首轮结果很少或置信度低时，值得换切分模式再识别一次 */
function shouldRetryRecognize(text, confidence) {
  const chars = meaningfulLength(text)
  const conf = Number(confidence)
  return chars < RETRY_MIN_CHARS || (Number.isFinite(conf) && conf < RETRY_MIN_CONFIDENCE)
}

/**
 * 在两轮识别结果里选更可信的一份：
 * 按「有效字数 ×（置信度权重 + 基础权重）」打分，避免低置信度的长串乱码覆盖可靠文本。
 */
function scoreTesseractResult(text, confidence) {
  const chars = meaningfulLength(text)
  const conf = Number(confidence)
  const weight = (Number.isFinite(conf) && conf > 0 ? Math.min(conf, 100) / 100 : 0) + 0.2
  return chars * weight
}

function pickBetterRecognized(first, second) {
  const a = {
    text: String((first && first.text) || ''),
    confidence: Number(first && first.confidence) || 0
  }
  const b = {
    text: String((second && second.text) || ''),
    confidence: Number(second && second.confidence) || 0
  }
  return scoreTesseractResult(b.text, b.confidence) > scoreTesseractResult(a.text, a.confidence) ? b : a
}

function readRecognized(recognized) {
  const data = (recognized && recognized.data) || {}
  return {
    text: String(data.text || ''),
    confidence: Number(data.confidence)
  }
}

/**
 * 用方案A识别一张图片（Buffer）。
 * @param {{buffer:Buffer, mime:string}} parsed
 * @param {{purpose?:string}} [context]
 * @returns {Promise<{text:string, confidence:number}>}
 */
async function recognizeWithTesseract(parsed, context) {
  if (!parsed || !Buffer.isBuffer(parsed.buffer) || !parsed.buffer.length) {
    throw providerError('OCR_INVALID_IMAGE', '图片内容为空')
  }
  const ctx = context && typeof context === 'object' ? context : {}
  let Tesseract
  try {
    Tesseract = require('tesseract.js')
  } catch (error) {
    throw providerError('OCR_DEPENDENCY_MISSING', '云函数缺少 tesseract.js 依赖', {
      message: (error && error.message) || String(error)
    })
  }
  const langDir = resolveChiSimLangDir()
  const startedAt = Date.now()
  const budgetMs = Number(ctx.timeoutMs) > 0 ? Number(ctx.timeoutMs) : 40000
  let worker = null
  try {
    worker = await Tesseract.createWorker('chi_sim', Tesseract.OEM ? Tesseract.OEM.LSTM_ONLY : 1, {
      langPath: langDir,
      cacheMethod: 'none',
      gzip: true,
      logger: () => {}
    })
    await worker.setParameters(OCR_PRIMARY_PARAMS)
    const first = readRecognized(await worker.recognize(parsed.buffer))
    let best = first

    // 手写答案页/无明确用途时，首轮漏行或低置信度则用稀疏模式补识别一轮；印刷体 PDF 不重复耗时
    const allowRetry = ctx.purpose !== 'rubric_pdf'
    const needRetry =
      !first.text.trim() ||
      (allowRetry && shouldRetryRecognize(first.text, first.confidence))
    // 两轮识别必须落在单次请求预算内，首轮太慢就直接采用首轮结果，避免撞云函数超时
    const retryBudgetLeft = Date.now() - startedAt < Math.max(8000, budgetMs * 0.55)
    if (needRetry && retryBudgetLeft) {
      await worker.setParameters(OCR_SPARSE_PARAMS)
      const second = readRecognized(await worker.recognize(parsed.buffer))
      best = pickBetterRecognized(first, second)
    }

    return { text: best.text, confidence: best.confidence }
  } catch (error) {
    if (error && error.code) throw error
    throw providerError('OCR_PROVIDER_FAILED', '方案A（云函数 Tesseract）运行失败：' + ((error && error.message) || error))
  } finally {
    if (worker) {
      try {
        await worker.terminate()
      } catch (error) {
        /* 终止失败不影响主结果 */
      }
    }
  }
}

module.exports = {
  OCR_PRIMARY_PARAMS,
  OCR_SPARSE_PARAMS,
  RETRY_MIN_CHARS,
  RETRY_MIN_CONFIDENCE,
  shouldRetryRecognize,
  scoreTesseractResult,
  pickBetterRecognized,
  recognizeWithTesseract,
  resolveChiSimLangDir
}
