'use strict'

/**
 * 采分点领域模块门面：导出共享纯内核（结构 schema/校验/编号归一/草稿规则）。
 * handler 经本模块调用，不再直连内部 lib 路径。
 */

const ruleCode = require('../../lib/shared/backend/rubric/ruleCode.js')
const schema = require('../../lib/shared/backend/rubric/schema.js')
const draft = require('../../lib/shared/backend/rubric/draft.js')

module.exports = {
  normalizeRuleCode: ruleCode.normalizeRuleCode,
  validateRubricDocument: schema.validateRubricDocument,
  draft: draft
}
