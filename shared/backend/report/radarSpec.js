'use strict'

/**
 * 能力雷达图纯数据规格（唯一来源）。
 *
 * - 输入：报告 summary.questionScores（[{ shortLabel, typeLabel, score, max, scoreRate }]）
 * - 输出：维度、得分率、顶点坐标、同心刻度环（0~100 视口，适配任意 SVG 尺寸）
 * - 仅纯函数，不依赖 React/DOM；前端图表组件与报告导出共用同一份规格。
 */

function clampRate(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  if (n < 0) return 0
  if (n > 100) return 100
  return Math.round(n * 10) / 10
}

function round2(value) {
  return Math.round(value * 100) / 100
}

/** 以 top 为第一轴、顺时针分布的角度（弧度）；n=1 时仍朝上 */
function axisAngles(count) {
  const angles = []
  const step = (Math.PI * 2) / Math.max(1, count)
  for (let i = 0; i < count; i += 1) angles.push(-Math.PI / 2 + step * i)
  return angles
}

function pointAt(center, radius, angle) {
  return {
    x: round2(center + Math.cos(angle) * radius),
    y: round2(center + Math.sin(angle) * radius)
  }
}

/**
 * 生成雷达图渲染规格。
 * @param {Array} questionScores 来自报告 summary.questionScores
 * @param {{ levels?: number[], radius?: number, center?: number, maxDimensions?: number }} [options]
 */
function buildRadarSpec(questionScores, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const list = (Array.isArray(questionScores) ? questionScores : []).filter(Boolean)
  const dimensions = []
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    const score = Number(item.score)
    const max = Number(item.max)
    const fallbackRate = Number.isFinite(score) && Number.isFinite(max) && max > 0 ? (score / max) * 100 : 0
    const rate = clampRate(item.scoreRate !== undefined && item.scoreRate !== null ? item.scoreRate : fallbackRate)
    const label = String(item.shortLabel || item.typeLabel || item.label || ('第 ' + (i + 1) + ' 题')).trim()
    const detailLabel = String(item.typeLabel || '').trim()
    dimensions.push({
      key: String(item.index !== undefined && item.index !== null ? item.index : i),
      label: label,
      detailLabel: detailLabel,
      score: Number.isFinite(score) ? score : 0,
      max: Number.isFinite(max) ? max : 0,
      rate: rate
    })
  }

  const count = dimensions.length
  const center = Number.isFinite(Number(opts.center)) ? Number(opts.center) : 50
  const maxRadius = Number.isFinite(Number(opts.radius)) ? Number(opts.radius) : 34
  const levels = (Array.isArray(opts.levels) && opts.levels.length ? opts.levels : [20, 40, 60, 80, 100])
    .map((value) => {
      const n = Number(value)
      return Number.isFinite(n) && n > 0 && n <= 100 ? n : null
    })
    .filter((value) => value !== null)

  if (!count) {
    return {
      empty: true,
      dimensions: [],
      axes: [],
      rings: [],
      valuePoints: [],
      polygon: '',
      levels: levels.slice()
    }
  }

  const angles = axisAngles(count)
  const axes = dimensions.map((dim, index) => {
    const angle = angles[index]
    const end = pointAt(center, maxRadius, angle)
    const anchor = Math.abs(Math.cos(angle)) < 0.01 ? 'middle' : Math.cos(angle) > 0 ? 'start' : 'end'
    const labelPoint = pointAt(center, maxRadius + 7, angle)
    return {
      key: dim.key,
      angle: round2(angle),
      x1: center,
      y1: center,
      x2: end.x,
      y2: end.y,
      labelX: labelPoint.x,
      labelY: labelPoint.y,
      textAnchor: anchor
    }
  })

  const rings = levels.map((level) => {
    const radius = (maxRadius * level) / 100
    const points = angles.map((angle) => pointAt(center, radius, angle))
    return {
      level: level,
      radius: round2(radius),
      points: points,
      polygon: points.map((pt) => pt.x + ',' + pt.y).join(' ')
    }
  })

  const valuePoints = dimensions.map((dim, index) => {
    const radius = (maxRadius * Math.min(100, Math.max(0, dim.rate))) / 100
    const pt = pointAt(center, radius, angles[index])
    return { key: dim.key, rate: dim.rate, x: pt.x, y: pt.y }
  })

  return {
    empty: false,
    dimensions: dimensions,
    axes: axes,
    rings: rings,
    valuePoints: valuePoints,
    polygon: valuePoints.map((pt) => pt.x + ',' + pt.y).join(' '),
    levels: levels.slice()
  }
}

/* ESM-BRIDGE:START */
module.exports = { buildRadarSpec, axisAngles, clampRate }
/* ESM-BRIDGE:END */
