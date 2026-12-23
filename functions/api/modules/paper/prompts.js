'use strict'

/**
 * 试卷领域提示词目录（评分标准/试卷整理/标准化）。
 *
 * 提示词正文与构造逻辑位于 lib/paperLayout.js；本模块提供带 id/version 的
 * 领域入口，供审计与回归定位（模型路由不持有任何业务提示词）。
 */

const paperLayout = require('../../lib/shared/backend/paper/docStandardize.js')

const PROMPTS = Object.freeze({
  compose: Object.freeze({ id: 'paper.compose', version: 1, build: paperLayout.buildComposePrompt }),
  rubricInfer: Object.freeze({ id: 'paper.rubricInfer', version: 1, build: paperLayout.buildRubricInferPrompt }),
  standardize: Object.freeze({ id: 'paper.standardize', version: 1, build: paperLayout.buildStandardizePrompt }),
  standardizePlan: Object.freeze({ id: 'paper.standardize.plan', version: 1, build: paperLayout.buildStandardizePlanPrompt }),
  standardizeOutline: Object.freeze({ id: 'paper.standardize.outline', version: 1, build: paperLayout.buildStandardizeOutlinePrompt }),
  standardizeMaterial: Object.freeze({ id: 'paper.standardize.material', version: 1, build: paperLayout.buildStandardizeMaterialPrompt }),
  standardizeQuestion: Object.freeze({ id: 'paper.standardize.question', version: 1, build: paperLayout.buildStandardizeQuestionPrompt })
})

const MANIFEST = Object.freeze(
  Object.keys(PROMPTS).map(function (key) {
    return { key: key, id: PROMPTS[key].id, version: PROMPTS[key].version }
  })
)

module.exports = { PROMPTS: PROMPTS, MANIFEST: MANIFEST }
