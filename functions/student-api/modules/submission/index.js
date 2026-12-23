'use strict'

/**
 * 整卷提交领域模块门面（student-api 侧）：
 * 读取投影（页面投影/页面数据归一/已发布题目列表/材料补全/父提交切分重置/发布合并投影）、
 * 整卷提交纯逻辑、返回信封、并发工具。
 */

const pageView = require('../../lib/shared/backend/submission/pageView.js')
const paperProjection = require('../../lib/shared/backend/submission/paperProjection.js')
const paperSubmission = require('../../lib/shared/backend/submission/paperSubmission.js')
const assignmentMerge = require('../../lib/shared/backend/submission/assignmentMerge.js')
const envelope = require('../../lib/shared/backend/envelope.js')
const asyncUtil = require('../../lib/shared/backend/util/async.js')

module.exports = {
  pageView: pageView,
  paperProjection: paperProjection,
  paperSubmission: paperSubmission,
  assignmentMerge: assignmentMerge,
  envelope: envelope,
  asyncUtil: asyncUtil
}
