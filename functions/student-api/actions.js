'use strict'

/**
 * functions/student-api/actions.js
 *
 * 学员端 HTTP 全部 action handler —— **薄门面**：
 * 实现已拆到 ./actions/{submission,report,paper}/*.js（自本文件搬出，只搬不改）；
 * 本文件只把 45 个导出重新聚合，server.js 的 require('./actions') 与测试读取无需改动。
 */
module.exports = Object.assign(
  {},
  require('./actions/submission/actions'),
  require('./actions/report/actions'),
  require('./actions/paper/context'),
  require('./actions/paper/orientation'),
  require('./actions/paper/anchorProbe'),
  require('./actions/paper/autoAnalyze'),
  require('./actions/paper/split'),
  require('./actions/paper/view'),
  require('./actions/paper/actionsView'),
  require('./actions/paper/actionsPages'),
  require('./actions/paper/actionsFlow'),
  require('./actions/paper/background'),
  require('./actions/paper/queue'),
  require('./actions/paper/internal')
)
