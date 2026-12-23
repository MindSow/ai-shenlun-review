'use strict'

/**
 * 提交领域模块门面（api 侧）：整卷提交纯逻辑、提交状态机（唯一真值）、页面投影、
 * 读侧投影（页面数据归一/已发布题目列表/材料补全/父提交切分重置/发布合并投影）、
 * 统一返回信封、并发工具。
 */

const paperSubmission = require('../../lib/shared/backend/submission/paperSubmission.js')
const state = require('../../lib/shared/backend/submission/state.js')
const pageView = require('../../lib/shared/backend/submission/pageView.js')
const paperProjection = require('../../lib/shared/backend/submission/paperProjection.js')
const assignmentMerge = require('../../lib/shared/backend/submission/assignmentMerge.js')
const envelope = require('../../lib/shared/backend/envelope.js')
const asyncUtil = require('../../lib/shared/backend/util/async.js')

module.exports = {
  paperSubmission: paperSubmission,
  state: state,
  pageView: pageView,
  paperProjection: paperProjection,
  assignmentMerge: assignmentMerge,
  envelope: envelope,
  asyncUtil: asyncUtil
}
