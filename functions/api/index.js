'use strict'

/**
 * functions/api/index.js
 *
 * 唯一后端入口（CloudBase Event 云函数，Nodejs20.19，CommonJS）。
 *
 * 数据面：本环境是 PostgreSQL（runtime_backends.nosql=false），每张业务表都是
 *   { id text PK, owner_id text, data jsonb, created_at, updated_at }
 * 因此必须用 app.rdb()（PostgREST 语义），**不能用 app.database()（NoSQL 集合）**。
 * 业务字段一律放在 data 里，查询用 data->>field 路径。
 *
 * 铁律落点：
 * 1. 状态机后端裁决：submissions.data.state 只能经 transition 变更；handler 一律重新
 *    读库取当前 state 作为真值，绝不信任客户端传来的 from。
 * 2. 分数不由模型产生：本文件不实现任何打分逻辑，只做读写与状态迁移；AI 初批结果仅作为
 *    只读快照落库（reviews.data.ai_snapshot），老师终审另存 teacher_snapshot。
 * 3. 差异五类归因：review.save 的每个 diff 项必须带 attribution 且属闭集；
 *    只有 A_rule_missing / B_rule_ambiguous 记入 candidate_pool。
 * 4. 默认不物理删除：普通删除只做软删除（标记 is_deleted）；仅回收站「彻底删除」
 *    （paper.purge）在确认无作业/提交引用后物理删除该试卷、本卷题目与配套采分点，并写审计。
 * 5. 密钥零落地：不写死 envId、不读任何密钥，环境由平台注入。
 *
 * 返回体统一：{ ok:true, data } / { ok:false, code, message, detail }。
 */

'use strict'

const runtime = require('./kernel')
const { AppError, fail, isPlainObject } = runtime
/** 累积依赖：入口运行时内核 + 已创建的 handler 组导出，供后续组注入（跨组辅助函数如 callAiJson/statsForAdmin 等） */
const runtimeDeps = { ...runtime }

/* ========================================================================== */
/* 分发表与入口：各 handler 组依赖由 runtime 注入，实现位于 handlers/<组>.js       */
/* ========================================================================== */
const modelHandlers = require('./handlers/model').createModelHandlers({ ...runtimeDeps })
const { readConfigRow, readModelRegistryRow, saveModelRegistryRow, purgeLegacyConfigRows, loadModelRegistry, modelPublicState, resolveAiRuntime, readOcrRuntimeSettings, discoverServiceModels, pingTextModel, callAiJson, callGradingModel, callGradingModelWithBudget, handleConfigModelGet, handleConfigModelSave, handleConfigModelRefresh, handleConfigModelRemove, handleConfigModelBind, handleConfigModelTest, handleOcrRecognize, handleConfigProcessingTokenGet, handleConfigProcessingTokenRotate, handleConfigProcessingTokenDisable, handleConfigOcrAnchorGet, handleConfigOcrAnchorSave } = modelHandlers
Object.assign(runtimeDeps, modelHandlers)
const rubricHandlers = require('./handlers/rubric').createRubricHandlers({ ...runtimeDeps })
const { handleRubricImport, handleRubricList, handleRubricGet, resolveRubricBind } = rubricHandlers
Object.assign(runtimeDeps, rubricHandlers)
const paperHandlers = require('./handlers/paper').createPaperHandlers({ ...runtimeDeps })
const { handlePaperList, handlePaperGet, handlePaperCreate, handlePaperUpdate, handlePaperDelete, handlePaperRecycleList, handlePaperRestore, handlePaperPurge, draftRound3, draftRuleFromRaw, sanitizeDraftRubric, draftIsPending, draftIssueReport, draftRuleGroups, draftRubricIdFor, nextRubricVersionForId, draftQuestionNoDuplicated, handleQuestionDraftSave, handleQuestionFinalize, handleQuestionCreate, handleQuestionUpdate, handleQuestionList, buildQuestionStats, handleQuestionGet, handleAssignmentGet, handleAssignmentCreate, handlePaperAssignmentCreate, mergeAssignmentWithQuestion, handleAssignmentList, enrichSubmissionItems, reportQuestionSortKey, computeDiff, syncPaperParentRollup, handlePaperSubmissionGet, handlePaperProcessingIssues, handlePaperProcessingRetry, handlePaperProcessingTick, handlePaperProcessingQueueTick, handlePaperSubmissionDelete, handlePaperSubmissionRestore, handlePaperSliceReorder, countSubmissionsByState, averageReviewSeconds, statsForStudent, statsForTeacher, statsForAdmin } = paperHandlers
Object.assign(runtimeDeps, paperHandlers)
const adminHandlers = require('./handlers/admin').createAdminHandlers({ ...runtimeDeps })
const { handleHealth, handleUserMe, handleTransition, handleSubmissionCreate, handleClassList, handleClassCreate, handleClassMembers, handleStats, handleClassInviteCode, handleClassAddStudent, handleStudentList, handleStudentSetStatus, handleStudentLogin, handleStudentMe, handleStudentLogout } = adminHandlers
Object.assign(runtimeDeps, adminHandlers)
const reportHandlers = require('./handlers/report').createReportHandlers({ ...runtimeDeps })
const { handleReportPaperGet, loadRubricForReport, handleReportGradeGenerate, loadGradeReportInputs, handleReportAiGenerate, handleReportAiList, handleReportAiGet, handleReportAiRemove } = reportHandlers
Object.assign(runtimeDeps, reportHandlers)
const gradingHandlers = require('./handlers/grading').createGradingHandlers({ ...runtimeDeps })
const { handleAiGrade, handlePaperStandardize, handlePaperCompose, handlePaperRubric } = gradingHandlers
Object.assign(runtimeDeps, gradingHandlers)
const opsHandlers = require('./handlers/ops').createOpsHandlers({ ...runtimeDeps })
const { summarizeAuditDetail, handleOpsStatus, countAdmins, handleUserSetRole, OPS_TABLES } = opsHandlers
Object.assign(runtimeDeps, opsHandlers)
const submissionHandlers = require('./handlers/submission').createSubmissionHandlers({ ...runtimeDeps })
const { handleSubmissionList, handleSubmissionGet, handlePageImageGet, handleSubmissionAnswerSet, handleSubmissionRevise, handleReviewGet, handleReviewSave } = submissionHandlers
Object.assign(runtimeDeps, submissionHandlers)

const HANDLERS = Object.freeze({
  health: handleHealth,
  'student.login': handleStudentLogin,
  'student.me': handleStudentMe,
  'student.logout': handleStudentLogout,
  'student.list': handleStudentList,
  'student.setStatus': handleStudentSetStatus,
  'class.inviteCode': handleClassInviteCode,
  'class.addStudent': handleClassAddStudent,
  'user.me': handleUserMe,
  'user.setRole': handleUserSetRole,
  stats: handleStats,
  transition: handleTransition,
  'submission.create': handleSubmissionCreate,
  'assignment.list': handleAssignmentList,
  'assignment.get': handleAssignmentGet,
  'assignment.create': handleAssignmentCreate,
  'paper.list': handlePaperList,
  'paper.get': handlePaperGet,
  'paper.create': handlePaperCreate,
  'paper.update': handlePaperUpdate,
  'paper.delete': handlePaperDelete,
  'paper.recycleList': handlePaperRecycleList,
  'paper.restore': handlePaperRestore,
  'paper.purge': handlePaperPurge,
  'paper.compose': handlePaperCompose,
  'paper.rubric': handlePaperRubric,
  'paper.standardize': handlePaperStandardize,
  'question.list': handleQuestionList,
  'question.get': handleQuestionGet,
  'question.create': handleQuestionCreate,
  'question.update': handleQuestionUpdate,
  'question.draftSave': handleQuestionDraftSave,
  'question.finalize': handleQuestionFinalize,
  'submission.list': handleSubmissionList,
  'submission.get': handleSubmissionGet,
  'submission.answer.set': handleSubmissionAnswerSet,
  'submission.revise': handleSubmissionRevise,
  'paper.submission.get': handlePaperSubmissionGet,
  'paper.processing.issues': handlePaperProcessingIssues,
  'paper.processing.retry': handlePaperProcessingRetry,
  'paper.processing.tick': handlePaperProcessingTick,
  'paper.submission.delete': handlePaperSubmissionDelete,
  'paper.submission.restore': handlePaperSubmissionRestore,
  'paper.slice.reorder': handlePaperSliceReorder,
  'page.image': handlePageImageGet,
  'report.paper.get': handleReportPaperGet,
  'report.grade.generate': handleReportGradeGenerate,
  'report.ai.generate': handleReportAiGenerate,
  'report.ai.list': handleReportAiList,
  'report.ai.get': handleReportAiGet,
  'report.ai.remove': handleReportAiRemove,
  'review.get': handleReviewGet,
  'review.save': handleReviewSave,
  'class.list': handleClassList,
  'class.create': handleClassCreate,
  'class.members': handleClassMembers,
  'ai.grade': handleAiGrade,
  'ops.status': handleOpsStatus,
  'config.model.get': handleConfigModelGet,
  'config.processing.token.get': handleConfigProcessingTokenGet,
  'config.processing.token.rotate': handleConfigProcessingTokenRotate,
  'config.processing.token.disable': handleConfigProcessingTokenDisable,
  'config.ocr.anchor.get': handleConfigOcrAnchorGet,
  'config.ocr.anchor.save': handleConfigOcrAnchorSave,
  'config.model.save': handleConfigModelSave,
  'config.model.remove': handleConfigModelRemove,
  'config.model.bind': handleConfigModelBind,
  'config.model.test': handleConfigModelTest,
  'config.model.refresh': handleConfigModelRefresh,
  'ocr.recognize': handleOcrRecognize,
  'rubric.import': handleRubricImport,
  'rubric.get': handleRubricGet,
  'rubric.list': handleRubricList
})

/**
 * 云函数入口（Event 型，CommonJS）。
 * 顶层兜底：任何异常都转结构化错误码，堆栈只进服务端日志。
 */
async function main(event, context) {
  const evt = event || {}
  let action = ''

  try {
    // 定时触发器（cloudbaserc.json 的 api.triggers，type=timer）：事件里没有 action，
    // 这里直接转给队列推进 handler；不进入 HANDLERS 表（不新增对外 action，不破契约）。
    const isTimer = evt.Type === 'Timer' || typeof evt.TriggerName === 'string' || typeof evt.TriggerTime === 'string'
    if (isTimer && !evt.action) {
      action = '(timer)'
      return await handlePaperProcessingQueueTick(isPlainObject(evt.payload) ? evt.payload : {})
    }

    action = typeof evt.action === 'string' ? evt.action.trim() : ''
    const payload = isPlainObject(evt.payload) ? evt.payload : {}

    if (!action) return fail('BAD_ARGUMENT', '缺少 action')

    const handler = HANDLERS[action]
    if (typeof handler !== 'function') {
      return fail('UNKNOWN_ACTION', '未知 action：' + action, { action: action })
    }

    return await handler(payload, context)
  } catch (error) {
    if (error instanceof AppError) {
      return fail(error.code, error.message, error.detail)
    }
    console.error(
      '[api] 未捕获异常，action=' + (action || '(empty)'),
      error && error.stack ? error.stack : error
    )
    return fail('INTERNAL_ERROR', '服务端内部错误，请稍后重试')
  }
}

exports.main = main
