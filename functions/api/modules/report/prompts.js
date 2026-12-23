'use strict'

/**
 * 报告领域提示词目录（带 id/version）。提示词正文在 lib/aiReport.js。
 */

const aiReport = require('../../lib/shared/backend/report/aiReport.js')

const PROMPTS = Object.freeze({
  aiReport: Object.freeze({ id: 'report.ai', version: 1, build: aiReport.buildAiReportPrompt })
})

const MANIFEST = Object.freeze(
  Object.keys(PROMPTS).map(function (key) {
    return { key: key, id: PROMPTS[key].id, version: PROMPTS[key].version }
  })
)

module.exports = { PROMPTS: PROMPTS, MANIFEST: MANIFEST }
