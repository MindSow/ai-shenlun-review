/**
 * 审核工作台规则动作的纯逻辑（可单测，不依赖 React）。
 *
 * 背景：老师端「认可」是默认动作（accept），旧实现点「认可」只是把 action 再设回 accept，
 * 界面没有任何变化，老师会以为按钮坏了。这里显式记录 confirmed：
 * - 未点击时：默认仍按 AI 判定计分，但按钮不高亮，下方提示「点认可确认」；
 * - 点击「认可」后：action=accept 且 confirmed=true，按钮高亮为「已认可」并显示反馈；
 * - 切换为修正/改理由/移除时 confirmed=false，按原有必填校验走。
 * 认可只恢复与 AI 初批一致的基线（清空此前临时输入），不会产生差异归因。
 */
import { FINDING_STATUS_LABEL, REVIEW_ACTION, REVIEW_ACTION_LABEL } from '../../lib/constants.js'

/** 点击某个规则动作按钮后得到的新 edit 对象 */
export function applyRuleActionPatch(base, option) {
  const current = base && typeof base === 'object' ? base : {}
  const next = Object.assign({}, current, {
    action: option,
    confirmed: option === REVIEW_ACTION.ACCEPT
  })
  if (option === REVIEW_ACTION.ACCEPT) {
    // 认可 = 接受 AI 判定与分值，清掉之前试填的理由/分值/归因
    next.reason = ''
    next.score = ''
    next.attribution = ''
  } else if (option === REVIEW_ACTION.REMOVE || option === REVIEW_ACTION.REASON_ONLY) {
    next.score = ''
  }
  return next
}

/** 动作按钮的展示状态：只有显式确认过的「认可」才高亮成「已认可」 */
export function ruleActionView(option, action, confirmed) {
  const isAccept = option === REVIEW_ACTION.ACCEPT
  const acceptedConfirmed = isAccept && action === REVIEW_ACTION.ACCEPT && Boolean(confirmed)
  const highlighted = isAccept ? acceptedConfirmed : action === option
  return {
    isAccept: isAccept,
    acceptedConfirmed: acceptedConfirmed,
    highlighted: highlighted,
    label: acceptedConfirmed ? '已认可' : REVIEW_ACTION_LABEL[option] || String(option)
  }
}

function pointsText(value) {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return String(value)
  return String(Math.round(n * 1000) / 1000)
}

/** 规则参考分值：规则满分（批阅规则的赋分）与 AI 初批判定得分 */
export function rulePoints(rule) {
  const source = rule && typeof rule === 'object' ? rule : {}
  const hasMax = source.max_score !== undefined && source.max_score !== null && source.max_score !== ''
  const hasScore = source.score !== undefined && source.score !== null && source.score !== ''
  return {
    maxScore: hasMax && Number.isFinite(Number(source.max_score)) ? Number(source.max_score) : null,
    aiScore: hasScore && Number.isFinite(Number(source.score)) ? Number(source.score) : null,
    maxLabel: hasMax ? pointsText(source.max_score) : '—',
    aiLabel: hasScore ? pointsText(source.score) : '—',
    band: hasMax ? `满分 ${pointsText(source.max_score)} 分 · AI 得分 ${hasScore ? pointsText(source.score) : '—'} 分` : '满分未返回'
  }
}

/** 修正分值输入框的参考提示（方便老师按规则满分给分） */
export function reviseScoreHint(rule) {
  const points = rulePoints(rule)
  if (points.maxScore === null) return '修正分值（必填，写入终审快照）'
  return `修正分值（满分 ${points.maxLabel} 分，AI 初批 ${points.aiLabel} 分；必填）`
}

/** AI 批阅理由（规则卡片正文里直接展示） */
export function ruleReasonTooltip(rule) {
  const reason = rule && typeof rule.reason === 'string' ? rule.reason.trim() : ''
  return reason || 'AI 未返回批阅理由'
}

/** 规则评分标准（判据 + 负面示例）：收进图标悬浮提示，鼠标悬停/聚焦才显示 */
export function ruleCriterionTooltip(rule) {
  if (!rule || typeof rule !== 'object') return '未返回评分标准'
  const lines = []
  const criterion = typeof rule.criterion === 'string' ? rule.criterion.trim() : ''
  const negative = typeof rule.negative_example === 'string' ? rule.negative_example.trim() : ''
  if (criterion) lines.push('评分标准：' + criterion)
  if (negative) lines.push('不采分示例：' + negative)
  return lines.length ? lines.join('\n') : '未返回评分标准'
}

/** 规则行下方的反馈文案 */
export function ruleActionFeedback(rule, confirmed) {
  const statusRaw = rule && rule.status ? String(rule.status) : ''
  const statusText = statusRaw ? FINDING_STATUS_LABEL[statusRaw] || statusRaw : '未返回判定'
  const scoreText =
    rule && rule.score !== undefined && rule.score !== null ? `${rule.score} 分` : '分值未返回'
  if (confirmed) {
    return `已认可本条 AI 判定：${statusText}，按 ${scoreText}计入总分（点下方「保存终审并迁移状态」后生效）。`
  }
  return `默认按 AI 判定计分（${statusText}，${scoreText}）：点「认可」确认本条，或选择其它操作修改。`
}
