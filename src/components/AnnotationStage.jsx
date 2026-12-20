/**
 * 批注舞台 —— 铁律 2：批注 = 坐标叠加，不重绘原图。
 *
 * 本组件只做两件事：
 *   1) 原样显示原图 <img src={page.image_url}>；
 *   2) 在其上叠一层绝对定位的框/线/点/角标，坐标来自后端 bbox（归一化 0~1）。
 *
 * 明令禁止：生成式重绘、滤镜改造、把批注画进图片、用前端猜的坐标补位。
 * 缺 bbox 的规则一律不渲染（由页面提示「该规则无原文定位」），
 * 因为伪造坐标比不画更危险 —— 老师会据此误判取证位置。
 */
import { useState } from 'react'
import { Tag, Typography } from 'antd'
import { ANNOTATION_COLOR, ANNOTATION_KIND, FINDING_STATUS } from '../lib/constants.js'

const KIND_VALUES = [ANNOTATION_KIND.HIGHLIGHT, ANNOTATION_KIND.UNDERLINE, ANNOTATION_KIND.STRIKE, ANNOTATION_KIND.COMMENT, ANNOTATION_KIND.SCORE]
const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i

/**
 * 归一化 bbox 校验：只接受真实坐标。
 * 支持 {x,y,w,h} 与 [x,y,w,h]；非数字、宽高非正一律返回 null（不猜、不补）。
 */
export function normalizeBbox(raw) {
  if (!raw) return null
  let x
  let y
  let w
  let h
  if (Array.isArray(raw)) {
    if (raw.length < 4) return null
    x = raw[0]
    y = raw[1]
    w = raw[2]
    h = raw[3]
  } else if (typeof raw === 'object') {
    x = raw.x !== undefined ? raw.x : raw.left
    y = raw.y !== undefined ? raw.y : raw.top
    w = raw.w !== undefined ? raw.w : raw.width
    h = raw.h !== undefined ? raw.h : raw.height
  } else {
    return null
  }
  const nx = Number(x)
  const ny = Number(y)
  const nw = Number(w)
  const nh = Number(h)
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nw) || !Number.isFinite(nh)) return null
  if (nw <= 0 || nh <= 0) return null
  return { x: nx, y: ny, w: nw, h: nh }
}

/** 规则 → 视觉种类；后端给了 annotation_kind 就用后端的，否则按取证状态给默认值。 */
export function annotationKindFor(rule) {
  const raw = rule && rule.annotation_kind
  if (typeof raw === 'string' && KIND_VALUES.indexOf(raw) >= 0) return raw
  const status = rule && rule.status
  if (status === FINDING_STATUS.NOT_APPEARED) return ANNOTATION_KIND.STRIKE
  if (status === FINDING_STATUS.UNCERTAIN) return ANNOTATION_KIND.UNDERLINE
  return ANNOTATION_KIND.HIGHLIGHT
}

/** 规则 → 颜色；annotation.color 优先，缺省按 constants 的 ANNOTATION_COLOR 取。 */
export function annotationColorFor(rule, kind) {
  if (rule && typeof rule.color === 'string' && rule.color) return rule.color
  if (kind === ANNOTATION_KIND.SCORE) return ANNOTATION_COLOR.SCORE
  const status = rule && rule.status
  if (status === FINDING_STATUS.NOT_APPEARED) return ANNOTATION_COLOR.MISS
  if (status === FINDING_STATUS.UNCERTAIN) return ANNOTATION_COLOR.UNCERTAIN
  if (rule && rule.teacher_action && rule.teacher_action !== 'accept') return ANNOTATION_COLOR.TEACHER
  return ANNOTATION_COLOR.HIT
}

/**
 * 把后端规则列表转成批注数组。只保留同时具备合法 bbox 与 page_no 的规则，
 * 不做任何坐标插值或推算。
 */
export function buildAnnotations(rules) {
  const list = Array.isArray(rules) ? rules : []
  const out = []
  list.forEach((rule) => {
    if (!rule) return
    const bbox = normalizeBbox(rule.bbox)
    if (!bbox) return
    const pageNo = Number(rule.page_no)
    if (!Number.isFinite(pageNo) || pageNo <= 0) return
    const kind = annotationKindFor(rule)
    out.push({
      kind,
      page_no: pageNo,
      bbox,
      anchor_char: rule.anchor_char || '',
      color: annotationColorFor(rule, kind),
      label: rule.label || rule.code || '',
      rule_code: rule.code || '',
      status: rule.status || ''
    })
  })
  return out
}

function percent(value) {
  return `${(Number(value) * 100).toFixed(4)}%`
}

/** 给高亮填充色加透明度；非 hex 颜色原样交给浏览器。 */
function withAlpha(color, alpha) {
  if (typeof color !== 'string' || !HEX_COLOR.test(color)) return color
  let hex = color.slice(1)
  if (hex.length === 3) {
    hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2]
  }
  const r = parseInt(hex.slice(0, 2), 16)
  const g = parseInt(hex.slice(2, 4), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

export default function AnnotationStage({
  page,
  annotations,
  activeRuleCode,
  onAnnotationClick
}) {
  const [failed, setFailed] = useState(false)
  const imageUrl = page && page.image_url ? page.image_url : ''
  const pageNo = page && page.page_no !== undefined && page.page_no !== null ? page.page_no : '?'
  const width = page && Number(page.width) > 0 ? Number(page.width) : 0
  const height = page && Number(page.height) > 0 ? Number(page.height) : 0
  const ratio = width > 0 && height > 0 ? width / height : 0
  const list = Array.isArray(annotations) ? annotations : []
  const clickable = typeof onAnnotationClick === 'function'
  const showCanvas = Boolean(imageUrl) && !failed

  function renderAnnotation(annotation, index) {
    const bbox = normalizeBbox(annotation && annotation.bbox)
    if (!bbox) return null
    const kind = annotation.kind || ANNOTATION_KIND.HIGHLIGHT
    const color = annotation.color || ANNOTATION_COLOR.HIT
    const isActive = Boolean(activeRuleCode) && annotation.rule_code === activeRuleCode
    const dimmed = Boolean(activeRuleCode) && !isActive
    const opacity = dimmed ? 0.25 : isActive ? 1 : 0.85
    const glow = isActive
      ? `0 0 0 2px ${withAlpha(color, 0.5)}, 0 0 12px ${withAlpha(color, 0.7)}`
      : 'none'

    const style = {
      position: 'absolute',
      left: percent(bbox.x),
      top: percent(bbox.y),
      width: percent(bbox.w),
      height: percent(bbox.h),
      opacity,
      boxShadow: glow,
      pointerEvents: 'auto',
      cursor: clickable ? 'pointer' : 'default',
      transition: 'opacity 120ms ease, box-shadow 120ms ease'
    }

    // 各 kind 只改「画什么」，不改「坐标从哪来」：坐标始终是后端 bbox。
    if (kind === ANNOTATION_KIND.UNDERLINE) {
      style.top = percent(bbox.y + bbox.h)
      style.height = 0
      style.borderBottom = `3px solid ${color}`
    } else if (kind === ANNOTATION_KIND.STRIKE) {
      style.top = percent(bbox.y + bbox.h / 2)
      style.height = 0
      style.borderTop = `2px solid ${color}`
    } else if (kind === ANNOTATION_KIND.COMMENT) {
      style.left = percent(bbox.x + bbox.w)
      style.top = percent(bbox.y)
      style.width = 12
      style.height = 12
      style.borderRadius = '50%'
      style.background = color
      style.border = '2px solid #ffffff'
    } else if (kind === ANNOTATION_KIND.SCORE) {
      style.left = percent(bbox.x + bbox.w)
      style.top = percent(bbox.y)
      style.width = 'auto'
      style.height = 'auto'
      style.transform = 'translate(-100%, -100%)'
      style.background = color
      style.color = '#ffffff'
      style.fontSize = 11
      style.lineHeight = '16px'
      style.padding = '0 6px'
      style.borderRadius = 999
      style.whiteSpace = 'nowrap'
    } else {
      style.background = withAlpha(color, isActive ? 0.4 : 0.22)
      style.border = `1px solid ${withAlpha(color, isActive ? 0.95 : 0.55)}`
    }

    const anchor = annotation.anchor_char ? ` · ${annotation.anchor_char}` : ''
    const title = `${annotation.label || annotation.rule_code || kind}${anchor}`
    const label = kind === ANNOTATION_KIND.SCORE
      ? annotation.label || annotation.rule_code || '分值'
      : null

    return (
      <div
        key={`${kind}-${annotation.rule_code || 'anonymous'}-${index}`}
        className={'annotation-stage__mark annotation-stage__mark--' + kind}
        data-kind={kind}
        data-rule-code={annotation.rule_code || ''}
        title={title}
        style={style}
        onClick={(event) => {
          event.stopPropagation()
          if (clickable) onAnnotationClick(annotation)
        }}
      >
        {label}
      </div>
    )
  }

  return (
    <div className="annotation-stage" data-page-no={pageNo}>
      <div className="annotation-stage__meta">
        <Tag>第 {pageNo} 页</Tag>
        {imageUrl ? <span className="annotation-stage__url muted">{imageUrl}</span> : null}
      </div>

      <div
        className="annotation-stage__canvas stage"
        style={{ position: 'relative', width: '100%', overflow: 'hidden' }}
      >
        {showCanvas ? (
          <img
            className="annotation-stage__image stage__img"
            src={imageUrl}
            alt={`第 ${pageNo} 页作答原图`}
            style={{ display: 'block', width: '100%', height: 'auto' }}
            onError={() => setFailed(true)}
          />
        ) : (
          <div
            className="annotation-stage__placeholder stage__placeholder"
            style={{
              aspectRatio: String(ratio > 0 ? ratio : 0.75),
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              padding: 16,
              background: '#f8fafc',
              border: '1px dashed #cbd5e1',
              textAlign: 'center'
            }}
          >
            <Typography.Paragraph type="secondary" className="muted">
              {failed
                ? '原图加载失败：批注不会渲染在未知画布上，以免坐标错位误导。'
                : '后端未返回 image_url，无法展示原文。'}
            </Typography.Paragraph>
            <code className="annotation-stage__placeholder-url">
              {imageUrl || 'image_url = （空）'}
            </code>
          </div>
        )}

        <div
          className="annotation-stage__overlay stage__overlay"
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: '100%',
            height: '100%',
            pointerEvents: 'none'
          }}
        >
          {showCanvas ? list.map(renderAnnotation) : null}
        </div>
      </div>

      <Typography.Paragraph type="secondary" className="muted annotation-stage__note">
        本层仅做坐标叠加与渲染（bbox 为 0~1 归一化坐标，按百分比定位），不重绘、不修改原图。
      </Typography.Paragraph>
    </div>
  )
}
