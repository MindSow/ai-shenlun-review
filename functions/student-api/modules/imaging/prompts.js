'use strict'

/**
 * 图像领域提示词目录（带 id / version 便于审计与回归）。
 *
 * 提示词正文仍维护在对应的领域实现文件（方向判定 ORIENTATION_PROMPT、
 * 自动归属 buildAutoAssignPrompt）；本模块只提供版本化的调用入口，
 * 模型路由/传输底座不持有任何业务提示词。
 */

const paperOrientationLib = require('../../lib/shared/backend/imaging/paperOrientation.js')
const paperAutoAssignLib = require('../../lib/shared/backend/imaging/paperAutoAssign.js')

const PROMPT_IDS = Object.freeze({
  ORIENTATION: 'imaging.orientation',
  AUTO_ASSIGN: 'imaging.autoAssign'
})

const PROMPT_VERSIONS = Object.freeze({
  'imaging.orientation': 1,
  'imaging.autoAssign': 1
})

const ORIENTATION_PROMPT = Object.freeze({
  id: PROMPT_IDS.ORIENTATION,
  version: PROMPT_VERSIONS['imaging.orientation'],
  build: function buildOrientationPrompt() {
    return paperOrientationLib.ORIENTATION_PROMPT
  }
})

const AUTO_ASSIGN_PROMPT = Object.freeze({
  id: PROMPT_IDS.AUTO_ASSIGN,
  version: PROMPT_VERSIONS['imaging.autoAssign'],
  build: function buildAutoAssignPrompt(questions) {
    return paperAutoAssignLib.buildAutoAssignPrompt(questions)
  }
})

module.exports = {
  PROMPT_IDS: PROMPT_IDS,
  PROMPT_VERSIONS: PROMPT_VERSIONS,
  ORIENTATION_PROMPT: ORIENTATION_PROMPT,
  AUTO_ASSIGN_PROMPT: AUTO_ASSIGN_PROMPT
}
