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
 * 用方案A识别一张图片（Buffer）。
 * @param {{buffer:Buffer, mime:string}} parsed
 * @returns {Promise<{text:string}>}
 */
async function recognizeWithTesseract(parsed) {
  if (!parsed || !Buffer.isBuffer(parsed.buffer) || !parsed.buffer.length) {
    throw providerError('OCR_INVALID_IMAGE', '图片内容为空')
  }
  let Tesseract
  try {
    Tesseract = require('tesseract.js')
  } catch (error) {
    throw providerError('OCR_DEPENDENCY_MISSING', '云函数缺少 tesseract.js 依赖', {
      message: (error && error.message) || String(error)
    })
  }
  const langDir = resolveChiSimLangDir()
  let worker = null
  try {
    worker = await Tesseract.createWorker('chi_sim', Tesseract.OEM ? Tesseract.OEM.LSTM_ONLY : 1, {
      langPath: langDir,
      cacheMethod: 'none',
      gzip: true,
      logger: () => {}
    })
    const recognized = await worker.recognize(parsed.buffer)
    const text = String((recognized && recognized.data && recognized.data.text) || '')
    return { text }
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
  recognizeWithTesseract,
  resolveChiSimLangDir
}
