'use strict'

/**
 * 提交状态机（唯一真值）。
 *
 * 状态枚举、中文标签、迁移表来自 shared/contracts/submission.json；
 * 后端据此裁决，前端只用于展示与按钮禁用，不得作为放行依据。
 */

const contract = require('../../contracts/submission.json')

const SUBMISSION_STATE = Object.freeze(Object.assign({}, contract.states))
const SUBMISSION_STATE_LABEL = Object.freeze(Object.assign({}, contract.labels))
const STATE_FLOW = Object.freeze(contract.flow.slice())
const STATES = Object.freeze(Object.keys(SUBMISSION_STATE).map(function (key) {
  return SUBMISSION_STATE[key]
}))

const TRANSITIONS = Object.freeze(
  Object.keys(contract.transitions).reduce(function (out, from) {
    out[from] = Object.freeze(contract.transitions[from].slice())
    return out
  }, {})
)

const STATE_TIMESTAMP_FIELD = Object.freeze(Object.assign({}, contract.timestamp_fields))
const REVIEW_QUEUE_STATES = Object.freeze(contract.review_queue_states.slice())
const STUDENT_TODO_STATES = Object.freeze(contract.student_todo_states.slice())
const REPORT_STATES = Object.freeze(contract.report_states.slice())

function allowedTransitions(from) {
  const list = TRANSITIONS[from]
  return Array.isArray(list) ? list : []
}

function canTransition(from, to) {
  return allowedTransitions(from).indexOf(to) !== -1
}

function hasReport(state) {
  return REPORT_STATES.indexOf(state) !== -1
}

/** 非法迁移统一错误码/文案，供 handler 直接 fail 使用 */
function illegalTransitionError(from, to) {
  return {
    code: 'ILLEGAL_TRANSITION',
    message: '不允许从「' + (SUBMISSION_STATE_LABEL[from] || from || '未知') + '」变为「' +
      (SUBMISSION_STATE_LABEL[to] || to || '未知') + '」',
    detail: { from: from || '', to: to || '', allowed: allowedTransitions(from).slice() }
  }
}

module.exports = {
  SUBMISSION_STATE,
  SUBMISSION_STATE_LABEL,
  STATE_FLOW,
  STATES,
  TRANSITIONS,
  STATE_TIMESTAMP_FIELD,
  REVIEW_QUEUE_STATES,
  STUDENT_TODO_STATES,
  REPORT_STATES,
  allowedTransitions,
  canTransition,
  hasReport,
  illegalTransitionError
}
