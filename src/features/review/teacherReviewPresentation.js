'use strict'

/** 审核工作台展示辅助：分数/时间/文本读取与规则改动判定（纯函数，页面仅编排与渲染）。 */
import { REVIEW_ACTION } from '../../lib/constants.js'

function displayScore(value) {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return String(value)
  return String(Math.round(n * 1000) / 1000)
}

function pickNumber(source, keys) {
  if (!source) return null
  for (let i = 0; i < keys.length; i += 1) {
    const value = source[keys[i]]
    if (typeof value === 'number') return value
    if (typeof value === 'string' && value !== '') return value
  }
  return null
}

function readText(source, keys) {
  if (!source) return ''
  for (let i = 0; i < keys.length; i += 1) {
    const value = source[keys[i]]
    if (typeof value === 'string' && value) return value
    if (typeof value === 'number') return String(value)
  }
  return ''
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

function pad2(value) {
  return String(value).padStart(2, '0')
}

function isRuleChanged(rule, edit) {
  if (!rule || !edit) return false
  const action = edit.action || REVIEW_ACTION.ACCEPT
  if (action !== REVIEW_ACTION.ACCEPT) return true
  if (edit.reason && edit.reason !== (rule.reason || '')) return true
  if (edit.score !== '' && edit.score !== undefined && edit.score !== null) {
    const aiScore = rule.score === undefined || rule.score === null ? '' : String(rule.score)
    if (String(edit.score) !== aiScore) return true
  }
  return false
}

export {
  displayScore,
  pickNumber,
  readText,
  rawTime,
  formatTime,
  pad2,
  isRuleChanged
}
