'use strict'

/**
 * 题号锚点几何切分纯逻辑（腾讯云 OCR 行坐标 → 题号锚点 → 切分边界）。
 *
 * 设计依据：《路线1_归一化管线_技术方案》§5（坐标体系 / 切前校验 / 坐标零配置）。
 * - 不依赖网络、不依赖数据库、不依赖视觉模型；输入是 OCR 的 TextDetections（或已归一化 lines）；
 * - 输出 anchors / cuts / items / gates / verdict；
 * - 坐标一律 0..1 归一化（y_ratio = y_px / 页高），不保存任何绝对坐标：
 *   切分是锚点的函数，换答题卡不需要改任何坐标常量。
 *
 * 关键常数只有三个卷无关量：padRatio(0.006)、headerRatio(0.06)、footerRatio(0.85)（均为兜底）。
 */

const ANCHOR_ALGO_VERSION = 'anchor-v1'

const ANCHOR_DEFAULTS = Object.freeze({
  /** 题号文本最低置信度（腾讯云 Confidence 0-100） */
  minConfidence: 60,
  /** 页眉带：y 低于该比例（或低于 minAnchorYRatio）的题号不作为锚点 */
  headerRatio: 0.06,
  /** 页脚带：y 高于该比例的题号不作为锚点 */
  footerRatio: 0.85,
  minAnchorYRatio: 0.02,
  /** 题号行 x 起点不超过页宽 35%（靠左/居中），超过视为正文里的引述 */
  maxAnchorX0Ratio: 0.35,
  /** 题号行宽度不超过页宽 30% */
  maxAnchorWidthRatio: 0.3,
  /** 题号行高度不超过页高 9%（≈120px / 1386） */
  maxAnchorHeightRatio: 0.09,
  /** 切分边界上提量（下一个题号上沿 - pad） */
  padRatio: 0.006,
  /** 两个切段之间的最小高度（低于此值判 REVIEW） */
  minAnchorGapRatio: 0.05,
  /** 页脚「第N页」行的最小 y 比例 */
  footerLineMinYRatio: 0.8,
  /** 末题下界 = 页脚行上沿 - footerPadPx */
  footerPadPx: 8
})

const ANCHOR_GATES = Object.freeze({
  ANCHOR_FOUND: 'G5',
  MONOTONIC: 'G6',
  GEOMETRY: 'G7',
  CUTS_VALID: 'G7-CUT'
})

const CN_DIGITS = Object.freeze({ 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 })

function round6(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 1000000) / 1000000
}

function clamp01(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.min(1, Math.max(0, n))
}

function optionsOf(extra) {
  const base = Object.assign({}, ANCHOR_DEFAULTS, extra && typeof extra === 'object' ? extra : {})
  // 兜底：非法数字回落到默认值，避免配置错把切分打崩
  Object.keys(ANCHOR_DEFAULTS).forEach(function (key) {
    base[key] = Number.isFinite(Number(base[key])) ? Number(base[key]) : ANCHOR_DEFAULTS[key]
  })
  return base
}

/* ------------------------------------------------------------------ */
/* 题号文本解析                                                         */
/* ------------------------------------------------------------------ */

function chineseToNumber(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).replace(/\s+/g, '')
  if (!s) return null
  if (/^\d{1,2}$/.test(s)) return Number(s)
  if (s === '十') return 10
  if (s.length === 1) {
    const d = CN_DIGITS[s]
    return d === undefined || d === 0 ? null : d
  }
  const tenIdx = s.indexOf('十')
  if (tenIdx === -1) return null
  if (tenIdx > 1 || s.length - tenIdx - 1 > 1) return null
  const head = s.slice(0, tenIdx) || '一'
  const tail = s.slice(tenIdx + 1) || ''
  const tens = CN_DIGITS[head]
  const ones = tail ? CN_DIGITS[tail] : 0
  if (tens === undefined || ones === undefined) return null
  return tens * 10 + ones
}

function numberToChinese(value) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1 || n > 99) return String(value)
  const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九']
  if (n < 10) return digits[n]
  const tens = Math.floor(n / 10)
  const ones = n % 10
  const tensText = tens === 1 ? '十' : digits[tens] + '十'
  return ones ? tensText + digits[ones] : tensText
}

/** 「第一题」「第1题」「第一题：」→ 去掉空白与首尾标点后的严格匹配 */
const ANCHOR_TEXT_RE = /^第?([一二三四五六七八九十]{1,3}|\d{1,2})题$/

function normalizeLabelText(text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/[\s\u3000]/g, '')
    .replace(/^[（(【\[]+/, '')
    .replace(/[）)】\]]+$/, '')
    .replace(/[.。、,:：;；]+$/, '')
}

/**
 * 解析题号文本 → 序号（1 起）。不是题号返回 null。
 * 注意：只认「第N题」形态（实测卷面印刷/手写题号均为该形态）；「一、」「1.」等列表序号不当作锚点，
 * 避免把题干里的分点标号当成题目分隔。
 */
function parseAnchorOrdinal(text) {
  const norm = normalizeLabelText(text)
  const m = norm.match(ANCHOR_TEXT_RE)
  if (!m) return null
  const n = chineseToNumber(m[1])
  if (n === null || n < 1 || n > 99) return null
  return n
}

/** 规范题号标签：第N题（中文数字） */
function anchorLabelOf(ordinal) {
  return '第' + numberToChinese(ordinal) + '题'
}

/* ------------------------------------------------------------------ */
/* 检测框 → 归一化行                                                    */
/* ------------------------------------------------------------------ */

function bboxOfPolygon(points) {
  if (!Array.isArray(points) || !points.length) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i]
    if (!p) continue
    const x = Number(p.X !== undefined ? p.X : p.x)
    const y = Number(p.Y !== undefined ? p.Y : p.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null
  return { x0: minX, y0: minY, x1: maxX, y1: maxY }
}

/**
 * 腾讯云 OCR 的 TextDetections（或 {text,confidence,Polygon/ItemPolygon}）→ 归一化 lines。
 * 每一行都带像素 bbox 与 0..1 比例（pageWidth/pageHeight 缺省时比例为 null）。
 */
function detectionsToLines(detections, pageWidth, pageHeight) {
  const list = Array.isArray(detections) ? detections : []
  const w = Number(pageWidth) || 0
  const h = Number(pageHeight) || 0
  const lines = []
  for (let i = 0; i < list.length; i += 1) {
    const d = list[i]
    if (!d || typeof d !== 'object') continue
    const text = String(d.DetectedText !== undefined ? d.DetectedText : (d.text !== undefined ? d.text : (d.Text || '')))
    if (!text.trim()) continue
    let box = null
    if (Array.isArray(d.Polygon) && d.Polygon.length) box = bboxOfPolygon(d.Polygon)
    else if (Array.isArray(d.polygon) && d.polygon.length) box = bboxOfPolygon(d.polygon)
    else if (d.ItemPolygon && typeof d.ItemPolygon === 'object') {
      const ip = d.ItemPolygon
      const x0 = Number(ip.X)
      const y0 = Number(ip.Y)
      const iw = Number(ip.Width)
      const ih = Number(ip.Height)
      if ([x0, y0, iw, ih].every(function (v) { return Number.isFinite(v) })) box = { x0: x0, y0: y0, x1: x0 + iw, y1: y0 + ih }
    }
    if (!box) continue
    const line = {
      text: text.trim(),
      confidence: Number(d.Confidence !== undefined ? d.Confidence : d.confidence) || 0,
      x0: box.x0,
      y0: box.y0,
      x1: box.x1,
      y1: box.y1,
      width: box.x1 - box.x0,
      height: box.y1 - box.y0,
      yRatio: null,
      x0Ratio: null,
      wRatio: null,
      hRatio: null
    }
    if (w > 0 && h > 0) {
      line.yRatio = box.y0 / h
      line.x0Ratio = box.x0 / w
      line.wRatio = line.width / w
      line.hRatio = line.height / h
    }
    lines.push(line)
  }
  return lines
}

/* ------------------------------------------------------------------ */
/* 锚点提取                                                             */
/* ------------------------------------------------------------------ */

function extractAnchors(lines, extraOptions) {
  const o = optionsOf(extraOptions)
  const list = Array.isArray(lines) ? lines : []
  const accepted = []
  const dropped = []

  for (let i = 0; i < list.length; i += 1) {
    const line = list[i]
    if (!line) continue
    const ordinal = parseAnchorOrdinal(line.text)
    if (ordinal === null) continue
    const reasons = []
    if (!(Number(line.confidence) >= o.minConfidence)) reasons.push('LOW_CONFIDENCE')
    const yRatio = Number(line.yRatio)
    if (line.yRatio === null || !Number.isFinite(yRatio)) reasons.push('NO_GEOMETRY')
    else {
      if (yRatio > o.footerRatio) reasons.push('IN_FOOTER')
      else if (yRatio < o.headerRatio) reasons.push('IN_HEADER')
    }
    const x0Ratio = Number(line.x0Ratio)
    if (Number.isFinite(x0Ratio) && x0Ratio > o.maxAnchorX0Ratio) reasons.push('X_TOO_RIGHT')
    const wRatio = Number(line.wRatio)
    if (Number.isFinite(wRatio) && wRatio > o.maxAnchorWidthRatio) reasons.push('TOO_WIDE')
    const hRatio = Number(line.hRatio)
    if (Number.isFinite(hRatio) && hRatio > o.maxAnchorHeightRatio) reasons.push('TOO_TALL')

    const record = {
      ordinal: ordinal,
      question_no: anchorLabelOf(ordinal),
      text: String(line.text || ''),
      y_ratio: round6(yRatio),
      y_px: Math.round(Number(line.y0) || 0),
      x0_ratio: round6(x0Ratio),
      h_ratio: round6(hRatio),
      confidence: Math.round(Number(line.confidence) || 0)
    }
    if (reasons.length) dropped.push(Object.assign({}, record, { reasons: reasons }))
    else accepted.push(record)
  }

  // 同一题号在一页出现多次：保留最靠上的一条（页眉已在 headerRatio 过滤；剩余重复多来自题干引述），
  // 其余记入 dropped 供审计，不做静默丢弃。
  accepted.sort(function (a, b) {
    return a.y_ratio - b.y_ratio || b.confidence - a.confidence
  })
  const seen = {}
  const anchors = []
  for (let i = 0; i < accepted.length; i += 1) {
    const item = accepted[i]
    if (seen[item.ordinal]) {
      dropped.push(Object.assign({}, item, { reasons: ['DUPLICATE_ORDINAL'] }))
      continue
    }
    seen[item.ordinal] = true
    anchors.push(item)
  }
  return { anchors: anchors, dropped: dropped }
}

const FOOTER_INFO_RE = /第\s*(\d+)\s*页|共\s*(\d+)\s*页/

/** 页脚「第N页」行：取最靠上的页脚行作为内容下界基准 */
function findFooter(lines, extraOptions) {
  const o = optionsOf(extraOptions)
  const list = Array.isArray(lines) ? lines : []
  let best = null
  for (let i = 0; i < list.length; i += 1) {
    const line = list[i]
    if (!line) continue
    const text = String(line.text || '').replace(/\s+/g, '')
    const m = text.match(FOOTER_INFO_RE)
    if (!m) continue
    const yRatio = Number(line.yRatio)
    if (line.yRatio === null || !Number.isFinite(yRatio) || yRatio < o.footerLineMinYRatio) continue
    const entry = {
      text: String(line.text || ''),
      page_no: Number(m[1] || 0) || null,
      total_pages: Number(m[2] || 0) || null,
      y_ratio: round6(yRatio),
      y_px: Math.round(Number(line.y0) || 0)
    }
    if (!best || entry.y_ratio < best.y_ratio) best = entry
  }
  return best
}

/* ------------------------------------------------------------------ */
/* 切分几何                                                             */
/* ------------------------------------------------------------------ */

/**
 * 由锚点算切段：第 i 段 = [anchor[i].y - pad, anchor[i+1].y - pad)；
 * 末题下界 = 页脚行上沿 - footerPadPx（无页脚行时为 1）。
 * 首题上沿以上的区域记为 head（卷头/页眉/可能的前题残余），原样留给上游判断。
 */
function computeCuts(anchors, context) {
  const ctx = context && typeof context === 'object' ? context : {}
  const o = optionsOf(ctx)
  const list = Array.isArray(anchors) ? anchors : []
  const footer = ctx.footer && typeof ctx.footer === 'object' ? ctx.footer : null
  const pageHeight = Number(ctx.pageHeight) || 0
  const problems = []

  let contentBottom = 1
  if (footer && footer.y_ratio !== null && Number.isFinite(Number(footer.y_ratio))) {
    const footerPadRatio = pageHeight > 0 ? o.footerPadPx / pageHeight : 0.006
    contentBottom = round6(Math.max(0.5, Number(footer.y_ratio) - footerPadRatio))
  }

  const cuts = []
  let head = null
  if (list.length) {
    const firstTop = round6(Math.max(0, Number(list[0].y_ratio) - o.padRatio))
    if (firstTop > o.headerRatio) head = { y0_ratio: 0, y1_ratio: firstTop }
  }

  for (let i = 0; i < list.length; i += 1) {
    const anchor = list[i]
    const y0 = round6(Math.max(o.headerRatio, Number(anchor.y_ratio) - o.padRatio))
    let y1
    if (i + 1 < list.length) y1 = round6(Number(list[i + 1].y_ratio) - o.padRatio)
    else y1 = contentBottom
    y1 = round6(Math.min(1, Math.max(y0, y1)))
    if (i + 1 < list.length && y1 - y0 < o.minAnchorGapRatio) {
      problems.push({ code: 'CUT_TOO_SHORT', ordinal: anchor.ordinal, y0_ratio: y0, y1_ratio: y1 })
    }
    cuts.push({
      ordinal: anchor.ordinal,
      question_no: anchor.question_no,
      y0_ratio: y0,
      y1_ratio: y1,
      kind: 'start'
    })
  }

  return { cuts: cuts, head: head, content_bottom_ratio: contentBottom, problems: problems }
}

/** 切段 → 与 auto_question_map 同形状的 items（label = 题号文本，crop = 整宽归一化矩形） */
function cutsToItems(cuts) {
  const list = Array.isArray(cuts) ? cuts : []
  return list.map(function (cut) {
    const y0 = clamp01(cut.y0_ratio)
    const y1 = clamp01(cut.y1_ratio)
    return {
      label: cut.question_no,
      question_no: cut.question_no,
      crop: { x: 0, y: round6(y0), width: 1, height: round6(Math.max(0, y1 - y0)) }
    }
  })
}

/* ------------------------------------------------------------------ */
/* 闸门与判定                                                           */
/* ------------------------------------------------------------------ */

function evaluateGates(anchors, problems, extraOptions) {
  const o = optionsOf(extraOptions)
  const list = Array.isArray(anchors) ? anchors : []
  const items = []

  items.push({
    id: ANCHOR_GATES.ANCHOR_FOUND,
    ok: list.length > 0,
    level: list.length ? 'PASS' : 'REJECT',
    detail: list.length ? '检出 ' + list.length + ' 个题号锚点' : '本页未检出任何「第N题」题号'
  })

  let monotonic = true
  for (let i = 1; i < list.length; i += 1) {
    if (!(Number(list[i].ordinal) > Number(list[i - 1].ordinal))) monotonic = false
  }
  items.push({
    id: ANCHOR_GATES.MONOTONIC,
    ok: monotonic,
    level: monotonic ? 'PASS' : 'REVIEW',
    detail: monotonic ? '题号随 y 严格递增' : '题号顺序与 y 不单调，锚点可能被引述/水印干扰'
  })

  const bad = []
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i]
    if (a.x0_ratio > o.maxAnchorX0Ratio) bad.push(a.question_no + ':X')
    if (a.y_ratio > o.footerRatio) bad.push(a.question_no + ':Y')
    if (i + 1 < list.length) {
      const gap = Number(list[i + 1].y_ratio) - Number(a.y_ratio)
      if (!(gap >= o.minAnchorGapRatio)) bad.push(a.question_no + ':GAP')
    }
  }
  const geometry = bad.length === 0
  items.push({
    id: ANCHOR_GATES.GEOMETRY,
    ok: geometry,
    level: geometry ? 'PASS' : 'REVIEW',
    detail: geometry ? '锚点位置/间距在合理范围' : '锚点几何异常：' + bad.join(',')
  })

  const cutsOk = !(Array.isArray(problems) && problems.length)
  items.push({
    id: ANCHOR_GATES.CUTS_VALID,
    ok: cutsOk,
    level: cutsOk ? 'PASS' : 'REVIEW',
    detail: cutsOk ? '切段高度满足最小间距' : '切段过短：' + problems.map(function (p) { return p.code + ':' + p.ordinal }).join(',')
  })

  return items
}

function verdictOf(gates) {
  const list = Array.isArray(gates) ? gates : []
  if (list.some(function (g) { return g && g.level === 'REJECT' })) return 'REJECT'
  if (list.some(function (g) { return g && !g.ok })) return 'REVIEW'
  return 'PASS'
}

/* ------------------------------------------------------------------ */
/* 页面级探针                                                           */
/* ------------------------------------------------------------------ */

/**
 * 单页探针：OCR 检测框 → lines → anchors → cuts → items → gates → verdict。
 * 不落库、不发请求；调用方（student-api 的 actions.js）负责把结果写进 page.data.ocr_anchor。
 *
 * @param {{detections?:Array, lines?:Array, pageWidth:number, pageHeight:number, angle?:number, options?:object}} input
 */
function probePage(input) {
  const safe = input && typeof input === 'object' ? input : {}
  const o = optionsOf(safe.options)
  const pageWidth = Number(safe.pageWidth) || 0
  const pageHeight = Number(safe.pageHeight) || 0
  const lines = Array.isArray(safe.lines)
    ? safe.lines
    : detectionsToLines(safe.detections || [], pageWidth, pageHeight)
  const extracted = extractAnchors(lines, o)
  const footer = findFooter(lines, o)
  const geometry = computeCuts(extracted.anchors, Object.assign({}, o, { footer: footer, pageHeight: pageHeight }))
  const items = cutsToItems(geometry.cuts)
  const gates = evaluateGates(extracted.anchors, geometry.problems, o)
  const verdict = verdictOf(gates)
  return {
    algo_version: ANCHOR_ALGO_VERSION,
    page_w: pageWidth,
    page_h: pageHeight,
    angle: Number.isFinite(Number(safe.angle)) ? Number(safe.angle) : null,
    line_count: lines.length,
    anchors: extracted.anchors,
    dropped: extracted.dropped,
    footer: footer,
    head: geometry.head,
    content_bottom_ratio: geometry.content_bottom_ratio,
    cuts: geometry.cuts,
    cuts_problems: geometry.problems,
    items: items,
    gates: gates,
    verdict: verdict
  }
}

/* ------------------------------------------------------------------ */
/* 与视觉 crop 的偏差（影子模式审计用）                                  */
/* ------------------------------------------------------------------ */

function cropOf(item) {
  const c = item && item.crop && typeof item.crop === 'object' ? item.crop : null
  if (!c) return null
  const x = Number(c.x)
  const y = Number(c.y)
  const width = Number(c.width)
  const height = Number(c.height)
  if (![x, y, width, height].every(function (v) { return Number.isFinite(v) })) return null
  return { x: x, y: y, width: width, height: height }
}

/**
 * 锚点切分（已映射为 question_id）与视觉 crop 的偏差：
 * 比较每道题的 y0 与 y1（底边）偏差；超出容差记为 mismatch。
 * 任一方独有的题目进 anchor_only / vision_only，供影子期统计「谁切到了谁没切到」。
 */
function diffVsVision(anchorItems, visionItems, extraOptions) {
  const o = Object.assign({ tolRatio: 0.02 }, extraOptions && typeof extraOptions === 'object' ? extraOptions : {})
  const tol = Number.isFinite(Number(o.tolRatio)) ? Number(o.tolRatio) : 0.02
  const anchors = (Array.isArray(anchorItems) ? anchorItems : []).filter(function (it) { return it && it.label && cropOf(it) })
  const visions = (Array.isArray(visionItems) ? visionItems : []).filter(function (it) { return it && it.label && cropOf(it) })
  const visionBy = {}
  visions.forEach(function (it) { if (!visionBy[it.label]) visionBy[it.label] = cropOf(it) })

  const rows = []
  const anchorOnly = []
  const seen = {}
  let maxAbsY0 = 0
  let maxAbsY1 = 0
  let within = 0
  let matched = 0

  anchors.forEach(function (it) {
    const a = cropOf(it)
    const v = visionBy[it.label]
    seen[it.label] = true
    if (!v) {
      anchorOnly.push(it.label)
      return
    }
    matched += 1
    const y0Delta = round6(a.y - v.y)
    const y1Delta = round6((a.y + a.height) - (v.y + v.height))
    const abs0 = Math.abs(y0Delta)
    const abs1 = Math.abs(y1Delta)
    if (abs0 > maxAbsY0) maxAbsY0 = abs0
    if (abs1 > maxAbsY1) maxAbsY1 = abs1
    const ok = abs0 <= tol && abs1 <= tol
    if (ok) within += 1
    rows.push({
      label: it.label,
      y0_delta: y0Delta,
      y1_delta: y1Delta,
      abs_y0_delta: round6(abs0),
      abs_y1_delta: round6(abs1),
      within_tol: ok
    })
  })

  const visionOnly = []
  visions.forEach(function (it) {
    if (!seen[it.label]) visionOnly.push(it.label)
  })

  return {
    tol_ratio: tol,
    anchor_count: anchors.length,
    vision_count: visions.length,
    matched: matched,
    within_tol: within,
    max_abs_y0_delta: round6(maxAbsY0),
    max_abs_y1_delta: round6(maxAbsY1),
    anchor_only: anchorOnly,
    vision_only: visionOnly,
    rows: rows
  }
}

module.exports = {
  ANCHOR_ALGO_VERSION: ANCHOR_ALGO_VERSION,
  ANCHOR_DEFAULTS: ANCHOR_DEFAULTS,
  ANCHOR_GATES: ANCHOR_GATES,
  chineseToNumber: chineseToNumber,
  numberToChinese: numberToChinese,
  normalizeLabelText: normalizeLabelText,
  parseAnchorOrdinal: parseAnchorOrdinal,
  anchorLabelOf: anchorLabelOf,
  detectionsToLines: detectionsToLines,
  extractAnchors: extractAnchors,
  findFooter: findFooter,
  computeCuts: computeCuts,
  cutsToItems: cutsToItems,
  evaluateGates: evaluateGates,
  verdictOf: verdictOf,
  probePage: probePage,
  diffVsVision: diffVsVision
}
