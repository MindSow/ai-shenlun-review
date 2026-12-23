'use strict'

/**
 * 应用配置：密钥掩码 / 形态校验 / 系统 owner 常量（纯逻辑，无 SDK、无 I/O）。
 *
 * 注：本版起旧版「AI 密钥」「OCR 方案B」设置已移除，模型 API 密钥统一由
 * `lib/modelRegistry.js` 管理（存 app_config 的 model_registry_config 系统 owner 行）。
 *
 * 安全边界：
 * 1. 密钥只存在服务端，**永不回传前端**；查询接口只返回掩码。
 * 2. 密钥不写进源码、不写日志、不进 ai_usage / audit_logs 明细。
 * 3. 仅管理员可写；普通员工连读掩码都不给。
 */

/**
 * 密钥归属的 owner_id。
 *
 * 用固定系统标识而不是管理员 uid，原因：
 * - `app_config` 是 owner 模式，前端只能读到 owner_id = 自己 uid 的行；
 * - 用系统标识后，**任何员工的浏览器都读不到这一行**，包括设置它的管理员；
 * - 云函数走 node-sdk 原生身份，绕过 RLS，仍可正常读写。
 */
const SYSTEM_OWNER_ID = '__mcp_system__'

/**
 * 掩码：只暴露前缀与末 4 位，中间用固定长度省略号代替。
 * 不暴露真实长度，避免泄漏额外信息。
 */
function maskApiKey(raw) {
  const key = typeof raw === 'string' ? raw.trim() : ''
  if (!key) return ''
  if (key.length <= 8) return '****'
  const head = key.slice(0, 3)
  const tail = key.slice(-4)
  return head + '...' + tail
}

/**
 * 校验密钥形态。只做「像不像」，不验证真伪——
 * 真伪靠实际请求接口（拉取 /models 或测试连通性）来判断，绝不用格式猜测。
 */
function validateApiKeyShape(raw) {
  const key = typeof raw === 'string' ? raw.trim() : ''
  if (!key) {
    return { ok: false, code: 'EMPTY_KEY', message: '密钥不能为空' }
  }
  if (/\s/.test(key)) {
    return { ok: false, code: 'KEY_HAS_SPACE', message: '密钥中不能包含空格或换行' }
  }
  if (key.length < 20) {
    return { ok: false, code: 'KEY_TOO_SHORT', message: '密钥长度不足，疑似粘贴不完整' }
  }
  if (key.length > 400) {
    return { ok: false, code: 'KEY_TOO_LONG', message: '密钥过长，超出合理范围' }
  }
  const looksStandard = /^sk-[A-Za-z0-9_\-]+$/.test(key)
  return {
    ok: true,
    code: '',
    message: '',
    looks_standard: looksStandard,
    warning: looksStandard ? '' : '格式不像常见的 sk- 开头密钥，仅作提示，不影响保存'
  }
}

module.exports = {
  SYSTEM_OWNER_ID: SYSTEM_OWNER_ID,
  maskApiKey: maskApiKey,
  validateApiKeyShape: validateApiKeyShape
}
