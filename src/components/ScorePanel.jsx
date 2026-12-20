/**
 * 分数面板。
 *
 * 铁律 1：模型不算分。规则命中后，分值由后端按 assign 策略机械累加；
 * 本组件只显示后端给的值，绝不在这里做任何加减分、加权、四舍五入后的二次计算。
 */
import { Button, Card, Typography } from 'antd'
import {
  FINDING_STATUS_LABEL,
  SCORING_STRATEGY
} from '../lib/constants.js'

function displayValue(value) {
  if (value === null || value === undefined || value === '') return '—'
  return String(value)
}

function formatConfidence(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  if (n >= 0 && n <= 1) return `${Math.round(n * 100)}%`
  return String(n)
}

export default function ScorePanel({
  finalScore,
  maxScore,
  rules,
  onFocusRule,
  activeRuleCode,
  note
}) {
  const list = Array.isArray(rules) ? rules : []
  const focusable = typeof onFocusRule === 'function'

  return (
    <Card className="score-panel">
      <header className="score-panel__head">
        <div className="score-panel__score">
          <span className="score-panel__value">{displayValue(finalScore)}</span>
          <span className="score-panel__max">/ {displayValue(maxScore)}</span>
        </div>
        <Typography.Paragraph type="secondary" className="muted score-panel__note">
          分数值由后端按 {SCORING_STRATEGY.ASSIGN} 策略机械累加；前端只展示，不做任何加减分计算。
        </Typography.Paragraph>
      </header>

      {note ? (
        <Typography.Paragraph type="secondary" className="muted score-panel__extra">
          {note}
        </Typography.Paragraph>
      ) : null}

      {list.length === 0 ? (
        <Typography.Paragraph type="secondary" className="muted score-panel__empty">
          暂无可展示的规则结果。
        </Typography.Paragraph>
      ) : (
        <ul className="score-panel__list list">
          {list.map((rule, index) => {
            const code = rule && rule.code ? String(rule.code) : `rule-${index}`
            const isActive = Boolean(activeRuleCode) && code === activeRuleCode
            const statusKey = rule && typeof rule.status === 'string' ? rule.status : ''
            const statusText = FINDING_STATUS_LABEL[statusKey] || statusKey || '未返回'
            const rowClass = isActive
              ? 'score-panel__row list__item list__item--active'
              : 'score-panel__row list__item'
            const content = (
              <>
                <span className="score-panel__code">{code}</span>
                <span className="score-panel__criterion">
                  {rule && rule.criterion ? rule.criterion : '（后端未返回 criterion）'}
                </span>
                <span className="score-panel__status">{statusText}</span>
                <span className="score-panel__score-value">
                  {displayValue(rule && rule.score)} 分
                </span>
                <span className="score-panel__confidence muted">
                  置信度 {formatConfidence(rule && rule.confidence)}
                </span>
              </>
            )
            return (
              <li key={code} className={rowClass}>
                {focusable ? (
                  <Button
                    type="text"
                    className="score-panel__row-btn"
                    onClick={() => onFocusRule(code)}
                    aria-pressed={isActive}
                  >
                    {content}
                  </Button>
                ) : (
                  <div className="score-panel__row-static">{content}</div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}
