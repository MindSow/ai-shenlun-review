'use strict'

/**
 * 模型领域模块门面（student-api 侧）：多模态视觉传输、文本传输、图像纯逻辑与提示词目录。
 * 注册表/路由只由 api 使用，不在 student-api 打包。
 */

const modelVision = require('../../lib/shared/backend/model/vision.js')
const modelChat = require('../../lib/shared/backend/model/chat.js')
const pageView = require('../../lib/shared/backend/submission/pageView.js')
const paperSubmission = require('../../lib/shared/backend/submission/paperSubmission.js')
const paperOrientation = require('../../lib/shared/backend/imaging/paperOrientation.js')
const paperAutoAssign = require('../../lib/shared/backend/imaging/paperAutoAssign.js')
const paperQuality = require('../../lib/shared/backend/imaging/paperQuality.js')
const paperAnchor = require('../../lib/shared/backend/imaging/anchorLayout.js')

module.exports = {
  vision: modelVision,
  chat: modelChat,
  pageView: pageView,
  paperSubmission: paperSubmission,
  paperOrientation: paperOrientation,
  paperAutoAssign: paperAutoAssign,
  paperQuality: paperQuality,
  paperAnchor: paperAnchor
}
