'use strict'

/**
 * 报告领域模块门面：导出结构化报告聚合（gradeReport）与叙述报告（aiReport）纯内核
 * 以及领域提示词目录；handler 只经本模块调用报告逻辑。
 */

const gradeReport = require('../../lib/shared/backend/report/gradeReport.js')
const aiReport = require('../../lib/shared/backend/report/aiReport.js')
const prompts = require('./prompts.js')

module.exports = {
  gradeReport: gradeReport,
  aiReport: aiReport,
  prompts: prompts
}
