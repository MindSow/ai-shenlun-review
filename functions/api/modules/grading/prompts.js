'use strict'

/**
 * AI 初批提示词目录（带 id/version）。提示词正文在 lib/grading.js。
 */

const grading = require('../../lib/shared/backend/grading/engine.js')

const PROMPTS = Object.freeze({
  initialGrade: Object.freeze({ id: 'grading.initial', version: 1, build: grading.buildGradingPrompt })
})

const MANIFEST = Object.freeze(
  Object.keys(PROMPTS).map(function (key) {
    return { key: key, id: PROMPTS[key].id, version: PROMPTS[key].version }
  })
)

module.exports = { PROMPTS: PROMPTS, MANIFEST: MANIFEST }
