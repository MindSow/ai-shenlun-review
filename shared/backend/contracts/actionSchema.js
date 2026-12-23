'use strict'

/**
 * shared/backend/contracts/actionSchema.js
 *
 * 逐 action 请求契约的轻量校验器（前端、后端与测试共享同一份 shared/contracts/actions.json）。
 * 只校验入参：必填/互斥必填其一/字符串与数组上限/枚举/基本类型；不做业务规则判定。
 * 业务规则（状态迁移、评分闭合、角色范围等）仍由各自领域内核与 handler 负责，避免双重口径。
 */

const CONTRACTS = require('../../contracts/actions.json')
const ACTIONS = CONTRACTS && CONTRACTS.actions ? CONTRACTS.actions : {}

function getActionContract(action) {
  const key = String(action || '').trim()
  if (!key) return null
  return Object.prototype.hasOwnProperty.call(ACTIONS, key) ? ACTIONS[key] : null
}

function listActionContracts() {
  return Object.keys(ACTIONS).sort()
}

function isMissing(value) {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  return false
}

function fail(code, message, detail) {
  return { ok: false, code: code, message: message, detail: detail || null }
}

function validateActionRequest(action, payload) {
  const key = String(action || '').trim()
  const contract = getActionContract(key)
  if (!contract) return fail('UNKNOWN_ACTION', '未知 action：' + key, { action: key })
  const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  const req = contract.request || {}
  const required = Array.isArray(req.required) ? req.required : []
  const missing = required.filter(function (field) { return isMissing(source[field]) })
  if (missing.length) {
    return fail('BAD_ARGUMENT', '缺少必填字段：' + missing.join('、'), { missing: missing })
  }
  const anyOf = Array.isArray(req.any_of_required) ? req.any_of_required : []
  if (anyOf.length && !anyOf.some(function (field) { return !isMissing(source[field]) })) {
    return fail('BAD_ARGUMENT', '至少需要以下字段之一：' + anyOf.join('、'), { any_of_required: anyOf })
  }
  const limits = req.limits && typeof req.limits === 'object' ? req.limits : {}
  for (const field of Object.keys(limits)) {
    const max = Number(limits[field])
    if (!Number.isFinite(max) || max <= 0) continue
    const value = source[field]
    if (typeof value === 'string' && value.length > max) {
      return fail('BAD_ARGUMENT', field + ' 超过长度上限 ' + max, { field: field, limit: max })
    }
    if (Array.isArray(value) && value.length > max) {
      return fail('BAD_ARGUMENT', field + ' 超过数量上限 ' + max, { field: field, limit: max })
    }
  }
  const enums = req.enums && typeof req.enums === 'object' ? req.enums : {}
  for (const field of Object.keys(enums)) {
    const value = source[field]
    if (value === undefined || value === null || value === '') continue
    const allowed = Array.isArray(enums[field]) ? enums[field] : []
    if (!allowed.includes(value)) {
      return fail('BAD_ARGUMENT', field + ' 取值不合法', { field: field, allowed: allowed.slice() })
    }
  }
  const bodyKeys = Array.isArray(req.body_keys) ? req.body_keys : []
  for (const field of bodyKeys) {
    const value = source[field]
    if (value === undefined || value === null) continue
    if (typeof value !== 'object' || Array.isArray(value)) {
      return fail('BAD_ARGUMENT', field + ' 应为对象', { field: field })
    }
  }
  return { ok: true, action: key, domain: contract.domain }
}

module.exports = {
  CONTRACT_VERSION: CONTRACTS.version,
  ACTION_CONTRACTS: ACTIONS,
  getActionContract: getActionContract,
  listActionContracts: listActionContracts,
  validateActionRequest: validateActionRequest
}
