/**
 * 唯一枚举来源：角色 / 提交状态机 / 题型 / 评分策略 / 差异归因 / 批注类型。
 *
 * 铁律：状态机的真值在后端（functions/api/index.js）。本文件里的 TRANSITIONS
 * 只用于前端展示与按钮禁用提示，绝不作为放行依据；任何跳步都必须由后端拒绝。
 */

/** 角色 */
export const ROLES = Object.freeze({
  STUDENT: 'student',
  TEACHER: 'teacher',
  ADMIN: 'admin'
})

export const ROLE_LABEL = Object.freeze({
  [ROLES.STUDENT]: '学员',
  [ROLES.TEACHER]: '老师',
  [ROLES.ADMIN]: '管理员'
})

/** 角色职责说明（用于身份页与帮助文案，避免多处各写一套） */
export const ROLE_HINT = Object.freeze({
  [ROLES.STUDENT]: '学员：提交作答、查看自己的报告',
  [ROLES.TEACHER]: '老师：审核队列、逐条校对 AI 初批',
  [ROLES.ADMIN]: '管理员：班级、采分点、统计与角色维护'
})

/** 各角色默认落地页（hash 路由） */
export const ROLE_HOME = Object.freeze({
  [ROLES.STUDENT]: '#/student/assignments',
  [ROLES.TEACHER]: '#/teacher/queue',
  [ROLES.ADMIN]: '#/admin/classes'
})

/**
 * 提交状态机（九态）
 * 草稿 → 待初批 → 已初批 → 待审核 → 已终审 → 批注合成 → 报告中 → 已读
 * 额外保留：待人工批改（AI 初批 schema 校验不通过时的降级态）
 */
export const SUBMISSION_STATE = Object.freeze({
  DRAFT: 'draft',
  QUEUED_INITIAL: 'queued_initial',
  INITIAL_DONE: 'initial_done',
  MANUAL_PENDING: 'manual_pending',
  PENDING_REVIEW: 'pending_review',
  FINAL_REVIEWED: 'final_reviewed',
  ANNOTATING: 'annotating',
  REPORTING: 'reporting',
  READ: 'read'
})

export const SUBMISSION_STATE_LABEL = Object.freeze({
  [SUBMISSION_STATE.DRAFT]: '草稿',
  [SUBMISSION_STATE.QUEUED_INITIAL]: '待初批',
  [SUBMISSION_STATE.INITIAL_DONE]: '已初批',
  [SUBMISSION_STATE.MANUAL_PENDING]: '待人工批改',
  [SUBMISSION_STATE.PENDING_REVIEW]: '待审核',
  [SUBMISSION_STATE.FINAL_REVIEWED]: '已终审',
  [SUBMISSION_STATE.ANNOTATING]: '批注合成',
  [SUBMISSION_STATE.REPORTING]: '报告中',
  [SUBMISSION_STATE.READ]: '已读'
})

/** 状态机展示序列（不含降级态） */
export const STATE_FLOW = Object.freeze([
  SUBMISSION_STATE.DRAFT,
  SUBMISSION_STATE.QUEUED_INITIAL,
  SUBMISSION_STATE.INITIAL_DONE,
  SUBMISSION_STATE.PENDING_REVIEW,
  SUBMISSION_STATE.FINAL_REVIEWED,
  SUBMISSION_STATE.ANNOTATING,
  SUBMISSION_STATE.REPORTING,
  SUBMISSION_STATE.READ
])

/**
 * 前端参考用迁移表。后端为唯一权威，二者不一致时以后端返回的
 * transition_rejected 为准，前端不得自行放宽。
 */
export const TRANSITIONS = Object.freeze({
  [SUBMISSION_STATE.DRAFT]: [SUBMISSION_STATE.QUEUED_INITIAL],
  [SUBMISSION_STATE.QUEUED_INITIAL]: [
    SUBMISSION_STATE.INITIAL_DONE,
    SUBMISSION_STATE.MANUAL_PENDING
  ],
  [SUBMISSION_STATE.INITIAL_DONE]: [SUBMISSION_STATE.PENDING_REVIEW],
  [SUBMISSION_STATE.MANUAL_PENDING]: [SUBMISSION_STATE.PENDING_REVIEW],
  [SUBMISSION_STATE.PENDING_REVIEW]: [SUBMISSION_STATE.FINAL_REVIEWED],
  [SUBMISSION_STATE.FINAL_REVIEWED]: [SUBMISSION_STATE.ANNOTATING],
  [SUBMISSION_STATE.ANNOTATING]: [SUBMISSION_STATE.REPORTING],
  [SUBMISSION_STATE.REPORTING]: [SUBMISSION_STATE.READ],
  [SUBMISSION_STATE.READ]: []
})

export function canTransition(from, to) {
  const allowed = TRANSITIONS[from]
  return Array.isArray(allowed) && allowed.includes(to)
}

/** 是否已有可展示的报告：老师终审确认后即有（单题报告只需本题确认；整卷报告需整卷确认） */
export function hasReport(state) {
  return (
    state === SUBMISSION_STATE.FINAL_REVIEWED ||
    state === SUBMISSION_STATE.ANNOTATING ||
    state === SUBMISSION_STATE.REPORTING ||
    state === SUBMISSION_STATE.READ
  )
}

/** 申论题型 */
export const QUESTION_TYPES = Object.freeze({
  SUMMARY: 'summary',
  ANALYSIS: 'analysis',
  MEASURE: 'measure',
  EXECUTION: 'execution',
  ESSAY: 'essay'
})

export const QUESTION_TYPE_LABEL = Object.freeze({
  [QUESTION_TYPES.SUMMARY]: '归纳概括',
  [QUESTION_TYPES.ANALYSIS]: '综合分析',
  [QUESTION_TYPES.MEASURE]: '提出对策',
  [QUESTION_TYPES.EXECUTION]: '贯彻执行',
  [QUESTION_TYPES.ESSAY]: '文章写作'
})

/** 评分策略：本版只实现 assign；deduct 仅预留端口，引擎不得硬编码 */
export const SCORING_STRATEGY = Object.freeze({
  ASSIGN: 'assign',
  DEDUCT: 'deduct'
})

export const IMPLEMENTED_STRATEGIES = Object.freeze([SCORING_STRATEGY.ASSIGN])

/** 单条规则的取证判定（模型只能输出这三种） */
export const FINDING_STATUS = Object.freeze({
  APPEARED: 'appeared',
  PARTIAL: 'partial',
  NOT_APPEARED: 'not_appeared',
  UNCERTAIN: 'uncertain'
})

export const FINDING_STATUS_LABEL = Object.freeze({
  [FINDING_STATUS.APPEARED]: '已命中',
  [FINDING_STATUS.PARTIAL]: '部分命中',
  [FINDING_STATUS.NOT_APPEARED]: '未命中',
  [FINDING_STATUS.UNCERTAIN]: '存疑'
})

/**
 * 差异五类归因（铁律 3）。只有 A / B 能进入规则候选池。
 */
export const DIFF_ATTRIBUTION = Object.freeze({
  A_RULE_MISSING: 'A_rule_missing',
  B_RULE_AMBIGUOUS: 'B_rule_ambiguous',
  C_EVIDENCE_ERROR: 'C_evidence_error',
  D_LOCATION_ERROR: 'D_location_error',
  E_CASE_EXCEPTION: 'E_case_exception'
})

export const DIFF_ATTRIBUTION_LABEL = Object.freeze({
  [DIFF_ATTRIBUTION.A_RULE_MISSING]: 'A 规则缺失',
  [DIFF_ATTRIBUTION.B_RULE_AMBIGUOUS]: 'B 规则歧义',
  [DIFF_ATTRIBUTION.C_EVIDENCE_ERROR]: 'C 取证错误',
  [DIFF_ATTRIBUTION.D_LOCATION_ERROR]: 'D 定位错误',
  [DIFF_ATTRIBUTION.E_CASE_EXCEPTION]: 'E 个案例外'
})

/** 允许进入规则候选池的归因 */
export const CANDIDATE_POOL_ATTRIBUTIONS = Object.freeze([
  DIFF_ATTRIBUTION.A_RULE_MISSING,
  DIFF_ATTRIBUTION.B_RULE_AMBIGUOUS
])

export function canEnterCandidatePool(attribution) {
  return CANDIDATE_POOL_ATTRIBUTIONS.includes(attribution)
}

/** 批注层的 overlay kind（坐标叠加，不重绘原图） */
export const ANNOTATION_KIND = Object.freeze({
  HIGHLIGHT: 'highlight',
  UNDERLINE: 'underline',
  STRIKE: 'strike',
  COMMENT: 'comment',
  SCORE: 'score'
})

export const ANNOTATION_COLOR = Object.freeze({
  HIT: '#16a34a',
  MISS: '#dc2626',
  UNCERTAIN: '#d97706',
  TEACHER: '#2563eb',
  SCORE: '#7c3aed'
})

/** 老师审核动作（五选一） */
export const REVIEW_ACTION = Object.freeze({
  ACCEPT: 'accept',
  CORRECT: 'correct',
  REASON_ONLY: 'reason_only',
  REMOVE: 'remove',
  ADD: 'add'
})

export const REVIEW_ACTION_LABEL = Object.freeze({
  [REVIEW_ACTION.ACCEPT]: '认可',
  [REVIEW_ACTION.CORRECT]: '修正',
  [REVIEW_ACTION.REASON_ONLY]: '改理由',
  [REVIEW_ACTION.REMOVE]: '移除',
  [REVIEW_ACTION.ADD]: '新增'
})

/** 审核 KPI：3 分钟/份 */
export const REVIEW_KPI_SECONDS = 180

/** 校验错误码（与 scripts/rubric 保持一致） */
export const VALIDATION_CODE = Object.freeze({
  SCORE_NOT_CLOSED: 'SCORE_NOT_CLOSED',
  CODE_DUPLICATED: 'CODE_DUPLICATED',
  CRITERION_EMPTY: 'CRITERION_EMPTY',
  TAG_CONFLICT: 'TAG_CONFLICT'
})
