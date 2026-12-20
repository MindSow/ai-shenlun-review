/**
 * 提交状态徽标：中文文案一律取自 constants 的 SUBMISSION_STATE_LABEL，
 * 不在页面里另写一套状态文案，避免与状态机真值漂移。
 *
 * 配色分组：草稿灰 / 队列蓝 / 待审核橙 / 已终审绿 / 降级红。
 */
import { Tag } from 'antd'
import { SUBMISSION_STATE, SUBMISSION_STATE_LABEL } from '../lib/constants.js'

const STATE_GROUP = Object.freeze({
  [SUBMISSION_STATE.DRAFT]: 'draft',
  [SUBMISSION_STATE.QUEUED_INITIAL]: 'queue',
  [SUBMISSION_STATE.INITIAL_DONE]: 'queue',
  [SUBMISSION_STATE.MANUAL_PENDING]: 'degraded',
  [SUBMISSION_STATE.PENDING_REVIEW]: 'pending',
  [SUBMISSION_STATE.FINAL_REVIEWED]: 'final',
  [SUBMISSION_STATE.ANNOTATING]: 'final',
  [SUBMISSION_STATE.REPORTING]: 'final',
  [SUBMISSION_STATE.READ]: 'final'
})

const GROUP_COLOR = Object.freeze({
  draft: 'default',
  queue: 'blue',
  pending: 'orange',
  final: 'green',
  degraded: 'red',
  unknown: 'default'
})

export default function StatusBadge({ state, label, className }) {
  const key = typeof state === 'string' ? state : ''
  const group = STATE_GROUP[key] || 'unknown'
  const text = label || SUBMISSION_STATE_LABEL[key] || key || '未知状态'
  const isUnknown = group === 'unknown' && key !== ''
  const title = isUnknown ? `后端返回了未登记的状态：${key}` : text

  return (
    <Tag
      className={className ? `status-badge ${className}` : 'status-badge'}
      color={GROUP_COLOR[group]}
      title={title}
      data-state={key}
      data-group={group}
      style={{ marginInlineEnd: 0 }}
    >
      {text}
      {isUnknown ? '（未登记）' : ''}
    </Tag>
  )
}
