'use strict'

/** 报告页展示辅助：文本/时间/置信度格式化（纯函数，页面仅编排与渲染）。 */

function readText(source, keys) {
  if (!source) return ''
  for (let i = 0; i < keys.length; i += 1) {
    const value = source[keys[i]]
    if (typeof value === 'string' && value) return value
    if (typeof value === 'number') return String(value)
  }
  return ''
}

function firstDefined(values) {
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]
    if (value !== null && value !== undefined && value !== '') return value
  }
  return null
}

function display(value) {
  if (value === null || value === undefined || value === '') return '—'
  return String(value)
}

function rawTime(value) {
  if (value && typeof value === 'object') {
    if (value.$date) return value.$date
    if (value.seconds) return value.seconds * 1000
    if (value.time) return value.time
  }
  return value
}

function formatTime(value) {
  const raw = rawTime(value)
  if (!raw) return '—'
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return String(raw)
  return date.toLocaleString('zh-CN', { hour12: false })
}

function formatConfidence(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  if (n >= 0 && n <= 1) return `${Math.round(n * 100)}%`
  return String(n)
}

export {
  readText,
  firstDefined,
  display,
  rawTime,
  formatTime,
  formatConfidence
}
