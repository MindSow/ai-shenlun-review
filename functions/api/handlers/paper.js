'use strict'

/**
 * functions/api/handlers/paper.js
 *
 * 试卷/题目/作业/批阅数据包 handler 组 —— **聚合壳**：
 * 实现已拆到 ./paper/{crud,question,assignment,submission,internal,stats}.js（自本文件搬出，只搬不改）；
 * 本文件只按依赖顺序创建 6 个子工厂并聚合导出（createPaperHandlers(deps) 的 53 个导出不变，index.js 无需改动）。
 *
 * 领域纯逻辑（试卷规则/草稿校验/发布合并/整卷投影/报告排序/审计）在 shared/backend 与
 * modules 门面；本模块只编排鉴权、班级范围、读写、乐观锁、快照冻结与审计写入。
 * 依赖由入口在加载时注入（DB 原语、鉴权、审计、共享内核门面与模型调用），
 * 模块自身不持有连接或密钥。action 名、返回信封与错误码不变。
 */
const { createInternalHandlers } = require('./paper/internal')
const { createQuestionHandlers } = require('./paper/question')
const { createStatsHandlers } = require('./paper/stats')
const { createAssignmentHandlers } = require('./paper/assignment')
const { createCrudHandlers } = require('./paper/crud')
const { createSubmissionHandlers } = require('./paper/submission')

function createPaperHandlers(deps) {
  const siblings = {}
  Object.assign(siblings, createInternalHandlers(deps))
  Object.assign(siblings, createQuestionHandlers(deps, siblings))
  Object.assign(siblings, createStatsHandlers(deps, siblings))
  Object.assign(siblings, createAssignmentHandlers(deps, siblings))
  Object.assign(siblings, createCrudHandlers(deps, siblings))
  Object.assign(siblings, createSubmissionHandlers(deps, siblings))
  return siblings
}

module.exports = { createPaperHandlers }
