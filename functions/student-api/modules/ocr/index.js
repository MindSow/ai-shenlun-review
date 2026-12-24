'use strict'

/**
 * OCR 领域模块门面（student-api 侧）：腾讯云 OCR（TC3 签名 + 手写/高精度识别）客户端。
 * 视觉模型 ocr_vision 的传输在 modules/model/vision.js；签名纯逻辑在 shared/backend/imaging/tc3.js。
 */

const tencentOcr = require('./tencentOcr.js')

module.exports = {
  tencentOcr: tencentOcr
}
