'use strict'

/**
 * 批改结果报告面板展示辅助（纯函数：状态色、分数文本；不请求数据、不计算分数、不持组件状态）。
 * 下载/复制交互统一复用 reportExport.js，面板不再内联浏览器导出实现。
 */

function statusColor(status) {
  if (status === 'appeared') return 'green'
  if (status === 'partial') return 'gold'
  if (status === 'not_appeared') return 'red'
  if (status === 'uncertain') return 'orange'
  if (status === 'removed') return 'default'
  return 'default'
}

function scoreText(value) {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return String(value)
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100)
}

export {
  statusColor,
  scoreText
}
