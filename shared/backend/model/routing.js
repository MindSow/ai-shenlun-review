'use strict'

/**
 * 模型运行时解析路由（纯决策，不读数据库/不读环境变量本身）。
 *
 * - 调用方传入已解析好的注册表与 env；
 * - 文本应用按绑定解析，未绑定回退环境变量；
 * - AI 个性化报告（ai_report）未单独绑定时回退到「整理/清洗」或「AI 初批」；
 * - OCR 运行时按 ocr_mode 与 ocr_vision 绑定 + OCR_VISION_* 环境变量解析。
 */

const modelRegistry = require('./modelRegistry.js')

/**
 * @param {object} registry 规范化注册表
 * @param {string} appId
 * @param {object} env
 * @returns {{ok:boolean, runtime?:object, code?:string, message?:string, detail?:object}}
 */
function pickAiRuntime(registry, appId, env) {
  const normalizedApp = modelRegistry.normalizeAppId(appId) || 'paper_authoring'
  let resolved = modelRegistry.resolveAiRuntime(registry, normalizedApp, env)
  if (!resolved.ok && normalizedApp === 'ai_report') {
    const fallbacks = ['paper_authoring', 'ai_grade']
    for (let i = 0; i < fallbacks.length; i += 1) {
      const fallback = modelRegistry.resolveAiRuntime(registry, fallbacks[i], env)
      if (fallback.ok) {
        return {
          ok: true,
          runtime: Object.assign({}, fallback.runtime, {
            app: 'ai_report',
            app_label: 'AI 个性化报告（老师终审后）',
            fallback_from: fallbacks[i]
          })
        }
      }
    }
  }
  return resolved
}

/** OCR 运行时解析（注册表 ocr_mode/ocr_vision 优先，环境变量兜底） */
function pickOcrRuntime(registry, env) {
  return modelRegistry.resolveOcrRuntime(registry, env)
}

/* ESM-BRIDGE:START */
module.exports = { pickAiRuntime, pickOcrRuntime }
/* ESM-BRIDGE:END */
