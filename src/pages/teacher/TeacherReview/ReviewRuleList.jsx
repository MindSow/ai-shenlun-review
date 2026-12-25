/**
 * 审核工作台「AI 规则列表」块（自 TeacherReview.jsx 的 aiRules.length===0 三元块抽出，渲染不变）。
 * 闭包状态（edits / setEdit / handleRuleAction / selectedCode / setSelectedCode）通过 props 传入。
 */
import { useEffect, useState } from 'react'
import { Button, Input, Select, Tag, Tooltip, Typography } from 'antd'
import { CheckOutlined, InfoCircleOutlined } from '@ant-design/icons'
import EmptyState from '../../../components/EmptyState.jsx'
import { FINDING_STATUS_LABEL, REVIEW_ACTION, DIFF_ATTRIBUTION, DIFF_ATTRIBUTION_LABEL, canEnterCandidatePool } from '../../../lib/constants.js'
import {
  reviseScoreHint,
  ruleActionFeedback,
  ruleActionView,
  ruleCriterionTooltip,
  rulePoints,
  ruleReasonTooltip
} from '../../../features/review/teacherReview.js'
import { isRuleChanged } from '../../../features/review/teacherReviewPresentation.js'
import { normalizeBbox } from '../../../components/AnnotationStage.jsx'

const ACTION_ORDER = [
  REVIEW_ACTION.ACCEPT,
  REVIEW_ACTION.CORRECT,
  REVIEW_ACTION.REASON_ONLY,
  REVIEW_ACTION.REMOVE
]
const ATTRIBUTION_ORDER = [
  DIFF_ATTRIBUTION.A_RULE_MISSING,
  DIFF_ATTRIBUTION.B_RULE_AMBIGUOUS,
  DIFF_ATTRIBUTION.C_EVIDENCE_ERROR,
  DIFF_ATTRIBUTION.D_LOCATION_ERROR,
  DIFF_ATTRIBUTION.E_CASE_EXCEPTION
]
const EMPTY_EDIT = Object.freeze({
  action: REVIEW_ACTION.ACCEPT,
  reason: '',
  score: '',
  attribution: '',
  confirmed: false
})
const NEEDS_REASON = [REVIEW_ACTION.CORRECT, REVIEW_ACTION.REASON_ONLY]
const NEEDS_SCORE = [REVIEW_ACTION.CORRECT]
const FIELD_STYLE = { display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 }

export default function ReviewRuleList({ aiRules, edits, setEdit, handleRuleAction, selectedCode, setSelectedCode }) {
  return (
    aiRules.length === 0 ? (
      <EmptyState message="AI 初批未返回任何规则" hint="无规则可操作；请先确认 AI 初批是否成功。" />
    ) : (
      <ul
        className="teacher-review__rules"
        style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 10 }}
      >
        {aiRules.map((rule, index) => {
          const code = rule && rule.code ? String(rule.code) : `rule-${index}`
          const edit = edits[code] || EMPTY_EDIT
          const action = edit.action || REVIEW_ACTION.ACCEPT
          const accepted = action === REVIEW_ACTION.ACCEPT
          // 认可为默认动作：只有老师点过「认可」（或已有老师快照）才显示为已认可，避免点了没反应
          const acceptedConfirmed = accepted && Boolean(edit.confirmed)
          const changed = isRuleChanged(rule, edits[code])
          const hasBbox = Boolean(normalizeBbox(rule && rule.bbox))
          const isSelected = selectedCode === code
          const points = rulePoints(rule)
          const ruleClass = isSelected
            ? 'teacher-review__rule teacher-review__rule--active'
            : 'teacher-review__rule'
          return (
            <li key={code} className={ruleClass}>
              <div className="teacher-review__rule-head row">
                <Button
                  type="text"
                  className="teacher-review__rule-select"
                  onClick={() => setSelectedCode(code)}
                  aria-pressed={isSelected}
                  style={{
                    height: 'auto',
                    padding: '2px 0',
                    whiteSpace: 'normal',
                    textAlign: 'left',
                    flex: 1,
                    minWidth: 0
                  }}
                >
                  <span className="teacher-review__rule-code">{code}</span>
                  <span className="teacher-review__rule-score">
                    AI {points.aiLabel} / {points.maxLabel}
                  </span>
                </Button>
                <Tooltip
                  title={
                    <span style={{ whiteSpace: 'pre-wrap' }}>
                      {ruleCriterionTooltip(rule)}
                    </span>
                  }
                  placement="left"
                >
                  <InfoCircleOutlined
                    className="teacher-review__criterion-icon"
                    tabIndex={0}
                    aria-label={`查看 ${code} 的评分标准判据`}
                  />
                </Tooltip>
              </div>

              <p className="teacher-review__rule-ai-reason">
                AI 批阅理由：{ruleReasonTooltip(rule)}
              </p>

              <div className="teacher-review__rule-meta row">
                <Tag color="processing">规则满分 {points.maxLabel} 分</Tag>
                <Tag>AI 得分 {points.aiLabel} 分</Tag>
                {hasBbox ? (
                  <Tag>有原文定位</Tag>
                ) : (
                  <Tag color="error">无原文定位</Tag>
                )}
                {rule && rule.status ? (
                  <Tag>
                    {FINDING_STATUS_LABEL[rule.status] || String(rule.status)}
                  </Tag>
                ) : null}
                {acceptedConfirmed ? (
                  <Tag color="success">
                    <CheckOutlined /> 已认可
                  </Tag>
                ) : null}
                {changed ? <Tag>已改动</Tag> : <span className="muted">未改动</span>}
              </div>

              <div className="teacher-review__actions row">
                {ACTION_ORDER.map((option) => {
                  const view = ruleActionView(option, action, edit.confirmed)
                  return (
                    <Button
                      key={option}
                      type={view.highlighted ? 'primary' : 'default'}
                      className="teacher-review__action"
                      aria-pressed={view.highlighted}
                      icon={view.acceptedConfirmed ? <CheckOutlined /> : undefined}
                      onClick={() => handleRuleAction(code, option)}
                    >
                      {view.label}
                    </Button>
                  )
                })}
              </div>

              {accepted ? (
                <p
                  className={
                    acceptedConfirmed
                      ? 'muted teacher-review__ack'
                      : 'muted teacher-review__ack teacher-review__ack--pending'
                  }
                  role={acceptedConfirmed ? 'status' : undefined}
                >
                  {ruleActionFeedback(rule, acceptedConfirmed)}
                </p>
              ) : null}

              {NEEDS_REASON.indexOf(action) >= 0 || action === REVIEW_ACTION.REMOVE ? (
                <div className="teacher-review__field" style={FIELD_STYLE}>
                  <span>
                    {action === REVIEW_ACTION.REMOVE
                      ? '移除理由（建议填写）'
                      : '理由（必填）'}
                  </span>
                  <Input.TextArea
                    rows={2}
                    value={edit.reason || ''}
                    onChange={(event) => setEdit(code, { reason: event.target.value })}
                  />
                </div>
              ) : null}

              {NEEDS_SCORE.indexOf(action) >= 0 ? (
                <div className="teacher-review__field" style={FIELD_STYLE}>
                  <span>{reviseScoreHint(rule)}</span>
                  <Input
                    type="number"
                    step="0.5"
                    min="0"
                    max={points.maxScore === null ? undefined : points.maxScore}
                    value={edit.score === undefined || edit.score === null ? '' : edit.score}
                    onChange={(event) => setEdit(code, { score: event.target.value })}
                  />
                </div>
              ) : null}

              {changed ? (
                <div className="teacher-review__attribution row">
                  <div className="teacher-review__field" style={FIELD_STYLE}>
                    <span>差异归因（必选，五类之一）</span>
                    <Select
                      style={{ width: '100%' }}
                      value={edit.attribution || ''}
                      onChange={(value) => setEdit(code, { attribution: value })}
                      options={[{ value: '', label: '请选择归因' }].concat(
                        ATTRIBUTION_ORDER.map((item) => ({
                          value: item,
                          label: DIFF_ATTRIBUTION_LABEL[item]
                        }))
                      )}
                    />
                  </div>
                  {edit.attribution ? (
                    <Tag
                      color={canEnterCandidatePool(edit.attribution) ? 'success' : undefined}
                      className="teacher-review__pool"
                    >
                      {canEnterCandidatePool(edit.attribution)
                        ? 'A/B：进入规则候选池'
                        : 'C/D/E：不进规则候选池'}
                    </Tag>
                  ) : (
                    <Tag color="error">未选归因，不允许提交</Tag>
                  )}
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
    )
  )
}
