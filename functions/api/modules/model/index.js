'use strict'

/**
 * 模型领域模块门面：注册表/运行时解析/路由决策/文本传输/连通性测试。
 * 多模态视觉传输（model/vision.js）由学员端使用（student-only 同步），不在 api 打包。
 * 提示词不在此处（见各领域 prompts.js），密钥只在调用时注入。
 */

const modelRegistry = require('../../lib/shared/backend/model/modelRegistry.js')
const modelChat = require('../../lib/shared/backend/model/chat.js')
const modelRouting = require('../../lib/shared/backend/model/routing.js')
const modelPing = require('../../lib/shared/backend/model/ping.js')

module.exports = {
  registry: modelRegistry,
  chat: modelChat,
  routing: modelRouting,
  ping: modelPing
}
