'use strict'

/** 身份领域模块门面（student-api 侧）：学员凭证纯逻辑 + 角色/可见范围策略 + 学员可见字段投影（同一份）。 */
const studentAuth = require('../../lib/shared/backend/identity/studentAuth.js')
const policy = require('../../lib/shared/backend/identity/policy.js')
const visibility = require('../../lib/shared/backend/identity/visibility.js')

module.exports = {
  studentAuth: studentAuth,
  policy: policy,
  visibility: visibility
}
