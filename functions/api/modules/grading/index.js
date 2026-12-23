'use strict'

/**
 * AI 初批领域模块门面：评分取证/定位/机械计分纯内核 + 领域提示词目录。
 */

const grading = require('../../lib/shared/backend/grading/engine.js')
const prompts = require('./prompts.js')

module.exports = Object.assign({}, grading, { prompts: prompts })
