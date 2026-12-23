'use strict'

/**
 * 基础纯工具（两端共享，不读 DB、不碰网络/密钥）：
 * 类型归一（asString/asArray/toScore/round3）、plain object 判定、分页 limit 夹取。
 */

function asString(value, fallback) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback === undefined ? '' : fallback
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function toScore(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** limit 夹取：非正/非数字用兜底值，超过 maxLimit 截到 maxLimit */
function pickLimit(value, fallback, maxLimit) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  const floored = Math.floor(n)
  const cap = Number.isFinite(maxLimit) && maxLimit > 0 ? maxLimit : 200
  return floored > cap ? cap : floored
}

/** 三位小数舍入（分值与统计展示统一精度） */
function round3(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000
}

/** 首段文件名/标题归一为空串：去首尾空白，非字符串按 asString */
function cleanText(value) {
  return asString(value, '').trim()
}

/* ESM-BRIDGE:START */
module.exports = {
  asString,
  asArray,
  toScore,
  isPlainObject,
  pickLimit,
  round3,
  cleanText
}
/* ESM-BRIDGE:END */
