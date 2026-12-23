'use strict'

/**
 * 试卷领域模块门面：文档/文本 → 试卷结构清洗（docStandardize）+ 通用提示词目录
 * + 试卷规则纯内核（题号解析/资料补齐/投影/新题号与重复检测）。
 */

const docStandardize = require('../../lib/shared/backend/paper/docStandardize.js')
const rules = require('../../lib/shared/backend/paper/rules.js')
const prompts = require('./prompts.js')

module.exports = Object.assign({}, docStandardize, {
  docStandardize: docStandardize,
  rules: rules,
  prompts: prompts
})
