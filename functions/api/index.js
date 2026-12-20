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

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const cloudbase = require('@cloudbase/node-sdk')
const { normalizeRuleCode } = require('./lib/ruleCode')

const APP_VERSION = '0.2.0'

/* ========================================================================== */
/* 常量：状态 / 角色 / 归因 —— 值必须与 src/lib/constants.js 逐字一致          */
/* ========================================================================== */

const ROLES = Object.freeze({
  STUDENT: 'student',
  TEACHER: 'teacher',
  ADMIN: 'admin'
})

const ROLE_WHITELIST = Object.freeze([ROLES.STUDENT, ROLES.TEACHER, ROLES.ADMIN])

/** 九态：与 SUBMISSION_STATE 完全一致 */
const SUBMISSION_STATE = Object.freeze({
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

const STATES = Object.freeze([
  SUBMISSION_STATE.DRAFT,
  SUBMISSION_STATE.QUEUED_INITIAL,
  SUBMISSION_STATE.INITIAL_DONE,
  SUBMISSION_STATE.MANUAL_PENDING,
  SUBMISSION_STATE.PENDING_REVIEW,
  SUBMISSION_STATE.FINAL_REVIEWED,
  SUBMISSION_STATE.ANNOTATING,
  SUBMISSION_STATE.REPORTING,
  SUBMISSION_STATE.READ
])

/** 迁移表：与 constants.js 的 TRANSITIONS 逐字一致；后端是唯一放行依据 */
const TRANSITIONS = Object.freeze({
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

/** 每进入一个状态写入的落地时间字段，便于统计与追溯 */
const STATE_TIMESTAMP_FIELD = Object.freeze({
  [SUBMISSION_STATE.QUEUED_INITIAL]: 'queued_initial_at',
  [SUBMISSION_STATE.INITIAL_DONE]: 'initial_done_at',
  [SUBMISSION_STATE.MANUAL_PENDING]: 'manual_pending_at',
  [SUBMISSION_STATE.PENDING_REVIEW]: 'pending_review_at',
  [SUBMISSION_STATE.FINAL_REVIEWED]: 'final_reviewed_at',
  [SUBMISSION_STATE.ANNOTATING]: 'annotating_at',
  [SUBMISSION_STATE.REPORTING]: 'reporting_at',
  [SUBMISSION_STATE.READ]: 'read_at'
})

const DIFF_ATTRIBUTION = Object.freeze({
  A_RULE_MISSING: 'A_rule_missing',
  B_RULE_AMBIGUOUS: 'B_rule_ambiguous',
  C_EVIDENCE_ERROR: 'C_evidence_error',
  D_LOCATION_ERROR: 'D_location_error',
  E_CASE_EXCEPTION: 'E_case_exception'
})

const ATTRIBUTIONS = Object.freeze([
  DIFF_ATTRIBUTION.A_RULE_MISSING,
  DIFF_ATTRIBUTION.B_RULE_AMBIGUOUS,
  DIFF_ATTRIBUTION.C_EVIDENCE_ERROR,
  DIFF_ATTRIBUTION.D_LOCATION_ERROR,
  DIFF_ATTRIBUTION.E_CASE_EXCEPTION
])

/** 只有这两类允许进入规则候选池 */
const CANDIDATE_POOL_ATTRIBUTIONS = Object.freeze([
  DIFF_ATTRIBUTION.A_RULE_MISSING,
  DIFF_ATTRIBUTION.B_RULE_AMBIGUOUS
])

/** 集合逻辑名严格取自 cloudbase.app.json，不得自创 */
const COLLECTIONS = Object.freeze([
  'users',
  'classes',
  'class_members',
  'teacher_scopes',
  'assignments',
  'questions',
  'submissions',
  'submission_pages',
  'submission_events',
  'reviews',
  'audit_logs',
  'ai_usage',
  'rubrics'
])

const BUCKET = 'submission_images'
const COLLECTIONS_EXPECTED = Object.freeze(COLLECTIONS.concat([BUCKET]))

const REVIEW_QUEUE_STATES = Object.freeze([
  SUBMISSION_STATE.PENDING_REVIEW,
  SUBMISSION_STATE.MANUAL_PENDING
])

const STUDENT_TODO_STATES = Object.freeze([
  SUBMISSION_STATE.DRAFT,
  SUBMISSION_STATE.REPORTING
])

const MAX_LIMIT = 200

/* ========================================================================== */
/* 平台注入配置：逻辑集合名 -> 物理表名                                        */
/* ========================================================================== */

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    return null
  }
}

function loadPlatformConfig() {
  const candidates = [
    path.join(__dirname, 'cloudbase-config.json'),
    path.join(__dirname, '..', '..', 'cloudbase-config.json')
  ]
  for (let i = 0; i < candidates.length; i += 1) {
    const cfg = readJsonIfExists(candidates[i])
    if (cfg) return cfg
  }
  return null
}

const PLATFORM_CONFIG = loadPlatformConfig()

/**
 * 逻辑名 -> 物理表名。
 * 平台会按候选版本改名（表名可能带前缀），必须走 collections 映射；
 * 映射缺失时退回逻辑名，而不是猜测。
 */
function tableOf(logicalName) {
  const map = PLATFORM_CONFIG && PLATFORM_CONFIG.collections
  const physical = map && map[logicalName]
  return typeof physical === 'string' && physical ? physical : logicalName
}

/* ========================================================================== */
/* SDK 初始化（惰性；env 由平台注入，不写死）                                  */
/* ========================================================================== */

let cachedApp = null

function getApp() {
  if (!cachedApp) {
    cachedApp = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV })
  }
  return cachedApp
}

/** PostgreSQL 数据面：app.rdb()，不是 app.database() */
function rdb() {
  return getApp().rdb()
}

/* ========================================================================== */
/* 统一返回体与基础工具                                                        */
/* ========================================================================== */

function ok(data) {
  return { ok: true, data: data }
}

function fail(code, message, detail) {
  return {
    ok: false,
    code: code,
    message: message,
    detail: detail === undefined ? null : detail
  }
}

/** 业务异常：带上稳定错误码，顶层统一转 fail */
class AppError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.detail = detail === undefined ? null : detail
  }
}

function nowIso() {
  return new Date().toISOString()
}

function newId() {
  return crypto.randomUUID()
}

function asString(value, fallback) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback === undefined ? '' : fallback
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function toScore(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function pickLimit(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  const floored = Math.floor(n)
  return floored > MAX_LIMIT ? MAX_LIMIT : floored
}

/* ========================================================================== */
/* 数据访问原语（PostgREST 语义）                                              */
/* ========================================================================== */

function dbError(logicalName, error, action) {
  console.error('[api] 数据访问失败', {
    table: tableOf(logicalName),
    action: action,
    message: error && error.message ? error.message : String(error)
  })
  return new AppError('DB_ERROR', '数据访问失败，请稍后重试', {
    table: logicalName,
    action: action
  })
}

/** 通用查询：apply 接收 PostgREST builder，返回修改后的 builder */
async function query(logicalName, apply) {
  let builder = rdb().from(tableOf(logicalName)).select('*')
  if (typeof apply === 'function') builder = apply(builder)
  const result = await builder
  if (result.error) throw dbError(logicalName, result.error, 'select')
  return asArray(result.data)
}

/** 按 id 游标分页取全量（避免 limit 200 截断导致引用保护/保护性检查漏判） */
async function queryAll(logicalName, apply, maxPages) {
  const out = []
  const pageLimit = Number.isInteger(maxPages) && maxPages > 0 ? maxPages : 50
  let lastId = ''
  for (let page = 0; page < pageLimit; page += 1) {
    let builder = rdb().from(tableOf(logicalName)).select('*')
    if (typeof apply === 'function') builder = apply(builder)
    builder = builder.order('id', { ascending: true }).limit(MAX_LIMIT)
    if (lastId) builder = builder.gt('id', lastId)
    const result = await builder
    if (result.error) throw dbError(logicalName, result.error, 'select')
    const rows = asArray(result.data)
    if (!rows.length) break
    for (let i = 0; i < rows.length; i += 1) out.push(rows[i])
    lastId = asString(rows[rows.length - 1].id, '')
    if (rows.length < MAX_LIMIT) break
  }
  return out
}

/** 统计若干题目 id 在目标表中的引用条数（数据库侧按 question_id 过滤，不依赖 limit 样本） */
async function countRowsByQuestionIds(logicalName, questionIds) {
  let total = 0
  for (let i = 0; i < questionIds.length; i += 1) {
    const rows = await queryAll(logicalName, function (q) {
      return q.eq('data->>question_id', questionIds[i])
    }, 20)
    total += rows.length
  }
  return total
}

async function getById(logicalName, id) {
  if (!id) return null
  const rows = await query(logicalName, function (q) {
    return q.eq('id', id).limit(1)
  })
  return rows.length ? rows[0] : null
}

/** 新增：显式写 owner_id（RLS 要求），created_at/updated_at 由数据库默认值兜底 */
async function insertRow(logicalName, ownerId, data, explicitId) {
  const recordData = isPlainObject(data) ? Object.assign({}, data) : {}
  if (recordData.revision === undefined) recordData.revision = 1
  const record = {
    id: explicitId || newId(),
    owner_id: ownerId,
    data: recordData,
    created_at: nowIso(),
    updated_at: nowIso()
  }
  const result = await rdb().from(tableOf(logicalName)).insert(record).select()
  if (result.error) throw dbError(logicalName, result.error, 'insert')
  const inserted = asArray(result.data)
  return inserted.length ? inserted[0] : record
}

/**
 * 读-改-写 data。
 *
 * 关于并发锁：**不用 `updated_at` 做 where 条件**。
 * PostgREST 返回的 timestamptz 字符串精度可能被截断（丢微秒），
 * 用它做 `.eq('updated_at', ...)` 会匹配不到任何行，表现为「update 没报错但返回空」，
 * 极易被上层误判成 RLS 拒绝。这里改用 data.revision 显式比较，
 * 需要并发保护时由调用方传 options.expectedRevision。
 *
 * 返回 { ok, reason, row }：
 * - reason='not_found' 记录不存在
 * - reason='conflict'  where 条件没命中（并发修改或权限拦截），不是"成功"
 */
async function patchData(logicalName, id, mutator, options) {
  const opts = options || {}

  const row = await getById(logicalName, id)
  if (!row) return { ok: false, reason: 'not_found', row: null }

  const base = isPlainObject(row.data) ? row.data : {}
  const baseRevision = Number(base.revision)
  const hasRevision = Number.isInteger(baseRevision) && baseRevision > 0
  // 未显式传 expectedRevision 时，默认用刚读到的行版本做并发保护；历史无 revision 的行首次写入后补齐
  const useRevision = Number.isInteger(opts.expectedRevision)
    ? opts.expectedRevision
    : hasRevision
      ? baseRevision
      : null
  const nextData = mutator(Object.assign({}, base))
  if (!isPlainObject(nextData)) {
    throw new AppError('INTERNAL_ERROR', '数据更新回调返回值无效')
  }
  nextData.revision = (useRevision === null ? (hasRevision ? baseRevision : 0) : useRevision) + 1
  const at = nowIso()

  let builder = rdb()
    .from(tableOf(logicalName))
    .update({ data: nextData, updated_at: at })
    .eq('id', id)

  if (useRevision !== null) {
    builder = builder.eq('data->>revision', String(useRevision))
  }

  const result = await builder.select()
  if (result.error) throw dbError(logicalName, result.error, 'update')

  const updated = asArray(result.data)
  if (!updated.length) {
    return { ok: false, reason: 'conflict', row: null }
  }
  return { ok: true, reason: '', row: updated[0] }
}

/**
 * 物理删除若干行（仅用于回收站「彻底删除」；普通删除为软删除）。
 * PostgREST 语义：delete().in('id', ids).select('id') 返回真正被删除的行；
 * RLS 拒绝或无权限时会返回 error 或 0 行，由调用方判断。
 */
async function deleteRowsByIds(logicalName, ids) {
  const unique = []
  const seen = {}
  for (let i = 0; i < (Array.isArray(ids) ? ids.length : 0); i += 1) {
    const id = asString(ids[i], '').trim()
    if (!id || seen[id]) continue
    seen[id] = true
    unique.push(id)
  }
  if (!unique.length) return 0
  const result = await rdb().from(tableOf(logicalName)).delete().in('id', unique).select('id')
  if (result.error) throw dbError(logicalName, result.error, 'delete')
  return asArray(result.data).length
}

/** 计数：只取 id 列，避免拉全字段 */
async function countRows(logicalName, apply) {
  let builder = rdb().from(tableOf(logicalName)).select('id')
  if (typeof apply === 'function') builder = apply(builder)
  const result = await builder
  if (result.error) throw dbError(logicalName, result.error, 'count')
  return asArray(result.data).length
}

/* ========================================================================== */
/* 身份（事件网关自动携带当前登录员工，无需自建鉴权）                          */
/* ========================================================================== */

function currentIdentity() {
  try {
    const info = getApp().auth().getUserInfo()
    if (!info) return null
    // 注意：getUserInfo() 实测不含 loginType，只有 openId/appId/uid/customUserId/isAnonymous
    if (info.isAnonymous === true) return null
    const uid = asString(info.uid || info.customUserId, '').trim()
    if (!uid) return null
    return {
      uid: uid,
      open_id: asString(info.openId, ''),
      app_id: asString(info.appId, ''),
      anonymous: false,
      source: 'gateway'
    }
  } catch (error) {
    return null
  }
}

function requireIdentity() {
  const identity = currentIdentity()
  if (!identity) {
    throw new AppError('UNAUTHENTICATED', '未登录或匿名身份，拒绝访问业务数据')
  }
  return identity
}

/** 读 users 表里的角色（真值来源），取不到返回空串 */
async function storedRole(uid) {
  if (!uid) return ''
  const row = await getById('users', uid)
  if (!row) return ''
  const data = isPlainObject(row.data) ? row.data : {}
  const role = asString(data.role, '').trim()
  return ROLE_WHITELIST.indexOf(role) === -1 ? '' : role
}

/** 要求调用者具备指定角色之一，返回 { actor, role }；否则抛 FORBIDDEN */
async function requireStaffRole(allowedRoles) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if ((allowedRoles || []).indexOf(role) === -1) {
    throw new AppError('FORBIDDEN', '无权访问该功能', {
      caller_role: role || '(未登记)',
      allowed_roles: (allowedRoles || []).slice()
    })
  }
  return { actor: actor, role: role }
}

/* ========================================================================== */
/* 班级范围（尽力而为，命中不了会如实标注 scope_enforced=false）               */
/* ========================================================================== */

async function loadScopedClassIds(logicalName, uid) {
  if (!uid) return []
  const rows = await query(logicalName, function (q) {
    return q.eq('data->>teacher_uid', uid).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  const ids = []
  const seen = {}
  for (let i = 0; i < rows.length; i += 1) {
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    const cid = asString(data.class_id, '').trim()
    if (cid && !seen[cid]) {
      seen[cid] = true
      ids.push(cid)
    }
  }
  return ids
}

/**
 * 教师班级范围校验：configured 了 teacher_scopes 时，教师只能操作范围内的班级；
 * 未配置任何范围时保持既定行为（不拦截）并如实说明 scope_enforced=false。
 * 返回 null 表示允许；否则返回 { code, message, detail } 供直接 fail。
 */
async function teacherClassScopeError(actor, role, classId) {
  if (role !== ROLES.TEACHER) return null
  const classIds = await loadScopedClassIds('teacher_scopes', actor.uid)
  if (!classIds.length) return null
  if (classIds.indexOf(asString(classId, '').trim()) !== -1) return null
  return {
    code: 'FORBIDDEN',
    message: '该班级不在你的教师班级范围内，无权操作',
    detail: { class_id: classId, scope_enforced: true }
  }
}

async function loadStudentClassIds(uid) {
  if (!uid) return []
  const rows = await query('class_members', function (q) {
    return q.eq('data->>user_uid', uid).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  const ids = []
  const seen = {}
  for (let i = 0; i < rows.length; i += 1) {
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    const cid = asString(data.class_id, '').trim()
    if (cid && !seen[cid]) {
      seen[cid] = true
      ids.push(cid)
    }
  }
  return ids
}

/* ========================================================================== */
/* 记录投影：把 {id, owner_id, data} 打平成前端友好的对象                      */
/* ========================================================================== */

function isPurgedRubricRow(row) {
  return Boolean(row && isPlainObject(row.data) && row.data.purged === true)
}

function project(row) {
  if (!row) return null
  const data = isPlainObject(row.data) ? row.data : {}
  return Object.assign({}, data, {
    _id: row.id,
    id: row.id,
    owner_id: row.owner_id,
    created_at: row.created_at,
    updated_at: row.updated_at
  })
}

function projectList(rows) {
  return asArray(rows).map(project).filter(Boolean)
}

/**
 * 剥离「只给老师看」的字段。
 *
 * 为什么必须在服务端剥：参考答案和命题意图如果下发到前端，
 * 学员按 F12 就能看到答案，整套批改失去意义。
 * 前端隐藏只是障眼法，真正的边界必须在返回前删掉字段。
 *
 * 学员可见：题干、要求、字数上限、材料原文（材料本来就要给学员看）。
 * 学员不可见：参考答案、命题意图。
 */
const TEACHER_ONLY_FIELDS = [
  'reference_answer',
  'intent_note',
  'analysis',
  'rubric_draft',
  'rubric_notes',
  'reviewed_override',
  'override_issues',
  'pending_import',
  'pending_issues',
  'pending_can_force',
  'pending_note'
]

function stripTeacherOnlyFields(item) {
  if (!item || typeof item !== 'object') return item
  const out = Object.assign({}, item)
  for (let i = 0; i < TEACHER_ONLY_FIELDS.length; i += 1) {
    delete out[TEACHER_ONLY_FIELDS[i]]
  }
  return out
}

function projectListForStudent(rows) {
  return projectList(rows).map(stripTeacherOnlyFields)
}

/* ========================================================================== */
/* 状态机核心（唯一裁决点）                                                    */
/* ========================================================================== */

function allowedTransitions(from) {
  const list = TRANSITIONS[from]
  return Array.isArray(list) ? list : []
}

function canTransition(from, to) {
  return allowedTransitions(from).indexOf(to) !== -1
}

function stateOf(row) {
  const data = isPlainObject(row && row.data) ? row.data : {}
  return asString(data.state, '').trim()
}

/**
 * 执行一次状态迁移。
 * - from 取自数据库里的 submissions.data.state（真值），不使用任何客户端输入；
 * - data 用乐观锁写入，并发下只有一个请求能成功；
 * - 迁移成功才写 submission_events，迁移被拒时不写任何东西。
 */
async function applyTransition(submissionRow, to, reason, actor) {
  if (!submissionRow || !submissionRow.id) {
    throw new AppError('SUBMISSION_NOT_FOUND', '提交记录不存在')
  }

  const from = stateOf(submissionRow)
  const allowed = allowedTransitions(from)

  if (!canTransition(from, to)) {
    throw new AppError(
      'ILLEGAL_TRANSITION',
      '不允许的状态迁移：' + (from || '(空)') + ' -> ' + to,
      { from: from, to: to, allowed: allowed.slice() }
    )
  }

  const at = nowIso()
  const tsField = STATE_TIMESTAMP_FIELD[to]

  const patched = await patchData('submissions', submissionRow.id, function (data) {
    data.state = to
    data.state_updated_by = actor.uid
    data.state_updated_at = at
    if (tsField) data[tsField] = at
    if (to === SUBMISSION_STATE.FINAL_REVIEWED) {
      data.approved_at = at
      data.approved_by = actor.uid
    }
    return data
  })

  if (!patched.ok) {
    throw new AppError('ILLEGAL_TRANSITION', '状态已被其它请求改变，请刷新后重试', {
      from: from,
      to: to,
      allowed: allowed.slice(),
      note: patched.reason === 'not_found' ? 'submission_missing' : 'state_changed_concurrently'
    })
  }
  const updated = patched.row

  const event = await insertRow('submission_events', actor.uid, {
    submission_id: submissionRow.id,
    type: 'transition',
    from: from,
    to: to,
    actor_uid: actor.uid,
    actor_name: actor.name || '',
    actor_source: actor.source || 'gateway',
    reason: reason || '',
    created_at: at
  }).catch(function (error) {
    // 事件留痕失败不应回滚状态，但必须让调用方知道留痕没写成
    console.error('[api] submission_events 写入失败', error && error.message)
    return null
  })

  return {
    submission_id: submissionRow.id,
    from: from,
    to: to,
    event_id: event ? event.id : '',
    event_recorded: Boolean(event),
    updated_at: updated.updated_at
  }
}

/* ========================================================================== */
/* health                                                                     */
/* ========================================================================== */

async function handleHealth() {
  return ok({
    ok: true,
    version: APP_VERSION,
    now: nowIso(),
    database_mode: (PLATFORM_CONFIG && PLATFORM_CONFIG.database_mode) || 'unknown',
    data_api: 'rdb',
    identity_available: Boolean(currentIdentity()),
    states: STATES.slice(),
    transitions: TRANSITIONS,
    collections_expected: COLLECTIONS_EXPECTED.slice(),
    tables_resolved: COLLECTIONS.reduce(function (acc, name) {
      acc[name] = tableOf(name)
      return acc
    }, {})
  })
}

/* ========================================================================== */
/* user.* —— 角色真值与管理                                                    */
/* ========================================================================== */

/**
 * 系统里是否已有管理员。
 *
 * 用「全表取回后在 JS 里过滤」而不是 data->>role 路径查询：
 * users 表规模有限（一个企业几百人），全表取回代价可接受；
 * 更重要的是这个判断决定「逃生阀是否打开」，一旦误判成「没有管理员」，
 * 就等于给所有人留了一个自我提权通道。宁可慢一点，不要冒这个风险。
 */
async function countAdmins() {
  // 在数据库侧按角色过滤，避免「只取前 200 行」把管理员截在样本之外
  const rows = await query('users', function (q) {
    return q.eq('data->>role', ROLES.ADMIN).limit(MAX_LIMIT)
  })
  return rows.filter(function (row) {
    const data = isPlainObject(row.data) ? row.data : {}
    return asString(data.role, '').trim() === ROLES.ADMIN
  }).length
}

async function hasAnyAdmin() {
  const rows = await query('users', function (q) {
    return q.eq('data->>role', ROLES.ADMIN).limit(1)
  })
  for (let i = 0; i < rows.length; i += 1) {
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    if (asString(data.role, '').trim() === ROLES.ADMIN) return true
  }
  return false
}

async function handleUserMe() {
  const identity = requireIdentity()
  const row = await getById('users', identity.uid)
  const data = isPlainObject(row && row.data) ? row.data : {}

  let role = asString(data.role, '').trim()
  let roleSource = 'users'
  if (ROLE_WHITELIST.indexOf(role) === -1) {
    role = ''
    roleSource = row ? 'users.role_missing' : 'users.row_missing'
  }

  // 把「系统里有没有管理员」一并告诉前端：
  // 用户在角色不对时能立刻知道自己是「有管理员可求助」还是「系统还没初始化」。
  const adminExists = await hasAnyAdmin()

  return ok({
    uid: identity.uid,
    open_id: identity.open_id,
    signed_in: true,
    name: asString(data.name || data.nickname || data.real_name, ''),
    picture: asString(data.picture || data.avatar_url, ''),
    role: role,
    role_source: roleSource,
    user_record_exists: Boolean(row),
    admin_exists: adminExists,
    can_self_assign: !adminExists,
    can_manage_roles: role === ROLES.ADMIN,
    generated_at: nowIso()
  })
}

/**
 * 分配角色（正式的权限管理接口，不是开发期后门）。
 *
 * 授权规则：
 * 1. 调用者是管理员 → 可以修改任何人的角色（含自己）
 * 2. 系统里**一个管理员都没有** → 允许当前用户把自己设为任意角色。
 *    这是防止死锁的逃生阀：如果第一批记录不是管理员，就再没有人能改，
 *    整个系统的角色配置会永久卡死。
 * 3. 其它情况一律拒绝，且只能改自己这件事也写清楚。
 *
 * 安全边界：
 * - 只允许改 `target_uid` 指定的那一行，不能批量
 * - 每次修改都写 audit_logs，带 operator / target / from / to
 * - 不允许把最后一个管理员降级（否则又回到死锁）
 */
async function handleUserSetRole(payload) {
  const actor = requireIdentity()
  const targetUid = asString(payload.uid, '').trim() || actor.uid
  const role = asString(payload.role, '').trim()

  if (ROLE_WHITELIST.indexOf(role) === -1) {
    return fail('BAD_ARGUMENT', '角色不合法', { role: role, allowed: ROLE_WHITELIST.slice() })
  }

  const actorRole = await storedRole(actor.uid)
  const adminExists = await hasAnyAdmin()

  const isSelf = targetUid === actor.uid
  const isAdmin = actorRole === ROLES.ADMIN
  const isBootstrap = !adminExists && isSelf

  if (!isAdmin && !isBootstrap) {
    return fail('FORBIDDEN', '无权修改角色', {
      caller_role: actorRole || '(未登记)',
      target_uid: targetUid,
      caller_uid: actor.uid,
      admin_exists: adminExists,
      hint: adminExists
        ? '系统里已有管理员，请联系管理员调整你的角色。'
        : '系统里没有管理员时，只允许给自己设定角色。'
    })
  }

  const existing = await getById('users', targetUid)
  const existingData = isPlainObject(existing && existing.data) ? existing.data : {}
  const fromRole = asString(existingData.role, '').trim()

  // 最后一个管理员降级：需要显式确认，但**允许**。
  //
  // 为什么改（原先一律拒绝）：这条保护过度保守，实际把「管理员切到学员端做验收」
  // 这条唯一可行的自测路径堵死了。而系统本来就有初始化通道——
  // 降级后 adminExists 变为 false，isBootstrap 条件重新成立，
  // 该用户可以立刻把自己设回管理员，因此**不是死锁**。
  //
  // 仍然拦默认操作：必须是本人明确点「确认降级」，
  // 避免误触后系统短暂处于「无管理员」状态（那段时间人人都能自我初始化）。
  if (fromRole === ROLES.ADMIN && role !== ROLES.ADMIN) {
    const adminCount = await countAdmins()

    const isLastAdmin = adminCount <= 1
    const confirmed = payload.confirm_self_demote === true

    if (isLastAdmin && !(isSelf && confirmed)) {
      return fail('LAST_ADMIN_PROTECTED', '这是最后一个管理员，降级需要确认', {
        target_uid: targetUid,
        current_role: fromRole,
        admin_count: adminCount,
        can_force: isSelf,
        recoverable: isSelf,
        hint: isSelf
          ? '降级后系统将暂时没有管理员，但「初始化通道」会重新打开：你可以在本页把自己设回管理员。确认请带上 confirm_self_demote。'
          : '请先把另一个人设为管理员，再降级当前管理员。'
      })
    }
  }

  const at = nowIso()
  const attempts = []
  let saved = null

  // 优先 upsert：既能建新行，也能改已有行，且不受 RLS SELECT 可见性的影响
  try {
    const result = await rdb()
      .from(tableOf('users'))
      .upsert(
        {
          id: targetUid,
          owner_id: targetUid,
          data: Object.assign({}, existingData, {
            role: role,
            role_assigned_by: actor.uid,
            role_assigned_at: at,
            revision: (Number(existingData.revision) || 1) + 1
          }),
          created_at: existing ? existing.created_at : at,
          updated_at: at
        },
        { onConflict: 'id' }
      )
      .select()

    const rows = asArray(result.data)
    attempts.push({
      strategy: 'upsert',
      error: result.error ? String(result.error.message || result.error) : null,
      rows: rows.length
    })
    if (!result.error && rows.length) saved = rows[0]
  } catch (error) {
    attempts.push({ strategy: 'upsert', thrown: (error && error.message) || String(error) })
  }

  // 兜底：upsert 未返回行时退化为 insert（仅当记录确实不存在才可能成功）
  if (!saved) {
    try {
      const result = await rdb()
        .from(tableOf('users'))
        .insert({
          id: targetUid,
          owner_id: targetUid,
          data: {
            role: role,
            role_assigned_by: actor.uid,
            role_assigned_at: at,
            revision: 1
          },
          created_at: at,
          updated_at: at
        })
        .select()

      const rows = asArray(result.data)
      attempts.push({
        strategy: 'insert',
        error: result.error ? String(result.error.message || result.error) : null,
        rows: rows.length
      })
      if (!result.error && rows.length) saved = rows[0]
    } catch (error) {
      attempts.push({ strategy: 'insert', thrown: (error && error.message) || String(error) })
    }
  }

  if (!saved) {
    return fail('ROLE_WRITE_FAILED', '角色写入失败', {
      target_uid: targetUid,
      attempts: attempts,
      hint: '两种写入都没返回行。请把 attempts 原文发给开发者，通常是行级安全策略拦截。'
    })
  }

  // 回读确认，以数据库真实值为准
  const verified = await getById('users', targetUid)
  const verifiedRole = verified && isPlainObject(verified.data) ? asString(verified.data.role, '') : ''

  const audit = await writeAudit(actor, 'user.setRole', {
    target_uid: targetUid,
    from_role: fromRole || '(无)',
    to_role: role,
    operator_uid: actor.uid,
    operator_role: actorRole || '(无)',
    bootstrap: isBootstrap,
    // 记录「最后一个管理员自我降级」这一高风险动作，便于事后追溯
    self_demote_last_admin:
      fromRole === ROLES.ADMIN && role !== ROLES.ADMIN && targetUid === actor.uid,
    verified_role: verifiedRole
  })

  return ok({
    target_uid: targetUid,
    from_role: fromRole,
    role: role,
    verified_role: verifiedRole,
    readback_ok: verifiedRole === role,
    bootstrap: isBootstrap,
    audit_recorded: Boolean(audit),
    assigned_at: at,
    note:
      fromRole === ROLES.ADMIN && role !== ROLES.ADMIN && targetUid === actor.uid
        ? '已自降级。系统此刻没有管理员，但你可以随时回到本页把自己设回管理员（初始化通道已重新打开）。'
        : isBootstrap
          ? '系统此前没有管理员，已按初始化规则为你设定角色。'
          : '角色已更新并回读确认。'
  })
}

/* ========================================================================== */
/* transition                                                                 */
/* ========================================================================== */

async function handleTransition(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor
  const submissionId = asString(payload.submission_id, '').trim()
  const to = asString(payload.to, '').trim()

  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  if (!to) return fail('BAD_ARGUMENT', '缺少目标状态')
  if (STATES.indexOf(to) === -1) {
    return fail('BAD_ARGUMENT', '目标状态不合法', { to: to, states: STATES.slice() })
  }

  const submission = await getById('submissions', submissionId)
  if (!submission) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const ownerId = asString(submission.owner_id, '')
  const role = ctx.role
  if (ownerId && ownerId !== actor.uid && role === ROLES.STUDENT) {
    return fail('FORBIDDEN', '学员不能操作他人的提交', {
      submission_id: submissionId,
      identity_kind: ctx.kind
    })
  }

  // 学员只能把提交推进到「待初批」，不能自己往后推（审核、报告由老师驱动）。
  // 这条是状态机铁律的延伸：前端不能跳步，学员更不行。
  if (role === ROLES.STUDENT && to !== SUBMISSION_STATE.QUEUED_INITIAL) {
    return fail('FORBIDDEN', '学员只能提交待批改，不能推进到该状态', {
      to: to,
      allowed: [SUBMISSION_STATE.QUEUED_INITIAL]
    })
  }

  const result = await applyTransition(submission, to, asString(payload.reason, ''), actor)
  return ok(result)
}

/* ========================================================================== */
/* submission.create                                                          */
/* ========================================================================== */

async function handleSubmissionCreate(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor

  const assignmentId = asString(payload.assignment_id, '').trim()
  if (!assignmentId) return fail('BAD_ARGUMENT', '缺少 assignment_id')

  const assignment = await getById('assignments', assignmentId)
  if (!assignment) {
    return fail('ASSIGNMENT_NOT_FOUND', '作业不存在', { assignment_id: assignmentId })
  }

  const assignmentData = isPlainObject(assignment.data) ? assignment.data : {}

  // 满分以发布快照为准；快照缺失时回落到题目当前值。
  // 为什么优先快照：题目日后可能改采分点版本或改分值，
  // 但这次提交必须按发布当时的标准计分，否则历史分数会被悄悄改掉。
  const questionId = asString(assignmentData.question_id, '')
  const questionRow = questionId ? await getById('questions', questionId) : null
  const questionData = isPlainObject(questionRow && questionRow.data) ? questionRow.data : {}

  let maxScore = toScore(assignmentData.total_score)
  if (maxScore === null) maxScore = toScore(questionData.total_score)

  // 采分点版本快照：作业发布时记下的版本，用于 AI 初批
  const rubricId = asString(assignmentData.rubric_id, '') || asString(questionData.rubric_id, '')
  const rubricVersion =
    assignmentData.rubric_version === undefined || assignmentData.rubric_version === null
      ? questionData.rubric_version === undefined ? null : questionData.rubric_version
      : assignmentData.rubric_version

  // 学员只能提交自己班级的作业：班级来自学员记录，不接受参数指定
  if (ctx.kind === 'student') {
    const assignmentClassId = asString(assignmentData.class_id, '')
    if (!ctx.student.class_id || assignmentClassId !== ctx.student.class_id) {
      return fail('FORBIDDEN', '该作业不属于你的班级', {
        assignment_id: assignmentId,
        assignment_class_id: assignmentClassId,
        your_class_id: ctx.student.class_id || '(未登记班级)'
      })
    }
  }

  // 可选：随提交一起写入作答文本。
  // 为什么需要：AI 初批必须拿到 answer_text，而 OCR 通路尚未接入；
  // 允许在创建提交时带上文本，避免"提交存在但无法批改"的空转。
  const answerText = asString(payload.answer_text, '').trim()
  if (answerText.length > AI_MAX_ANSWER_CHARS) {
    return fail('ANSWER_TOO_LONG', '作答文本超出单次批改上限', {
      length: answerText.length,
      max: AI_MAX_ANSWER_CHARS
    })
  }

  // 同一学员同一作业不允许重复创建草稿提交（避免列表/统计混乱与重复计分）
  const existingDrafts = await query('submissions', function (q) {
    return q
      .eq('data->>assignment_id', assignmentId)
      .eq('data->>student_uid', actor.uid)
      .eq('data->>state', SUBMISSION_STATE.DRAFT)
      .limit(1)
  })
  if (existingDrafts.length) {
    return fail('SUBMISSION_DRAFT_EXISTS', '该作业已有待提交草稿，请继续使用原提交或先提交它', {
      submission_id: existingDrafts[0].id
    })
  }

  const record = await insertRow('submissions', actor.uid, {
    assignment_id: assignmentId,
    question_id: questionId || null,
    student_uid: actor.uid,
    student_name: ctx.kind === 'student' ? ctx.student.name : '',
    student_no: ctx.kind === 'student' ? ctx.student.student_no : '',
    identity_kind: ctx.kind,
    class_id: ctx.kind === 'student'
      ? ctx.student.class_id
      : asString(assignmentData.class_id, ''),
    // 评分依据快照：提交时即冻结，后续改题不影响本次计分
    rubric_id: rubricId || null,
    rubric_version: rubricVersion === undefined ? null : rubricVersion,
    // 新建即草稿；状态迁移必须走 transition，这里不做任何跳步
    state: SUBMISSION_STATE.DRAFT,
    max_score: maxScore,
    final_score: null,
    answer_text: answerText || null,
    answer_length: answerText ? answerText.length : 0,
    created_at: nowIso()
  })

  await insertRow('submission_events', actor.uid, {
    submission_id: record.id,
    type: 'created',
    from: '',
    to: SUBMISSION_STATE.DRAFT,
    actor_uid: actor.uid,
    actor_source: 'gateway',
    reason: '',
    created_at: nowIso()
  }).catch(function (error) {
    console.error('[api] submission_events(created) 写入失败', error && error.message)
    return null
  })

  return ok(project(record))
}
/* ========================================================================== */
/* question.* —— 题库（「题」是一等对象）                                       */
/*                                                                           */
/* 为什么需要这一层：题干、材料、参考答案属于「题」本身，不属于「发给某个班」的    */
/* 那条发布记录。此前把题目内容放在 assignments 里，导致同一道题发给两个班就要    */
/* 复制两份内容，改一个错别字要改 N 处，漏一处两个班看到的题就不一样。           */
/*                                                                           */
/* 模型：                                                                     */
/*   questions  = 题干 + 材料 + 参考答案 + 绑定采分点版本（可复用的题）          */
/*   rubrics    = 采分点（版本冻结、四项校验）                                  */
/*   assignments = 发布记录（question_id + class_id + 版本快照），只是指针       */
/* ========================================================================== */

/** 规范化作答要求：兼容数组与多行文本 */
function normalizeRequirements(raw) {
  let list = []
  if (Array.isArray(raw)) {
    list = raw.map(function (item) {
      return asString(item, '').trim()
    })
  } else {
    list = asString(raw, '')
      .split(/\r?\n/)
      .map(function (line) {
        return line.trim()
      })
  }
  return list.filter(Boolean).slice(0, 20)
}

/** 校验并解析绑定的采分点版本；未指定时取该 rubric 的最高版本 */
async function resolveRubricBind(rawId, rawVersion, options) {
  const opts = options || {}
  const rubricId = asString(rawId, '').trim()
  if (!rubricId) {
    if (opts.required) {
      return { ok: false, code: 'RUBRIC_REQUIRED', message: '必须绑定采分点版本，否则无法计分' }
    }
    return { ok: true, rubric_id: '', version: null, row: null }
  }

  if (rawVersion !== undefined && rawVersion !== null && rawVersion !== '') {
    const version = Number(rawVersion)
    if (!Number.isFinite(version) || version <= 0) {
      return { ok: false, code: 'BAD_ARGUMENT', message: '采分点版本号不合法', detail: { rubric_version: rawVersion } }
    }
    const row = await getById('rubrics', rubricId + '@v' + version)
    if (!row || isPurgedRubricRow(row)) {
      return {
        ok: false,
        code: 'RUBRIC_NOT_FOUND',
        message: '指定的采分点版本不存在',
        detail: { rubric_id: rubricId, version: version }
      }
    }
    return { ok: true, rubric_id: rubricId, version: version, row: row }
  }

  const rows = await queryAll('rubrics', function (q) {
    return q.eq('data->>rubric_id', rubricId)
  })
  const sorted = rows.filter(function (row) { return !isPurgedRubricRow(row) }).sort(function (a, b) {
    return (Number((b.data || {}).version) || 0) - (Number((a.data || {}).version) || 0)
  })
  if (!sorted.length) {
    return { ok: false, code: 'RUBRIC_NOT_FOUND', message: '采分点不存在', detail: { rubric_id: rubricId } }
  }
  const top = sorted[0]
  return { ok: true, rubric_id: rubricId, version: Number((top.data || {}).version) || null, row: top }
}

/** 批量取记录（PostgREST in 查询），失败时退化为逐条取 */
async function getManyByIds(logicalName, ids) {
  const unique = []
  const seen = {}
  for (let i = 0; i < ids.length; i += 1) {
    const id = asString(ids[i], '').trim()
    if (!id || seen[id]) continue
    seen[id] = true
    unique.push(id)
  }
  if (!unique.length) return {}

  const map = {}
  try {
    const rows = await query(logicalName, function (q) {
      return q.in('id', unique)
    })
    for (let i = 0; i < rows.length; i += 1) {
      map[rows[i].id] = rows[i]
    }
    return map
  } catch (error) {
    // in 查询不可用时逐条取，慢但不至于整页失败
    for (let i = 0; i < unique.length; i += 1) {
      const row = await getById(logicalName, unique[i]).catch(function () {
        return null
      })
      if (row) map[row.id] = row
    }
    return map
  }
}

/* ------------------------------------------------------------------ */
/* paper.* —— 一套试题（试卷）                                          */
/*                                                                     */
/* 为什么引入试卷：                                                      */
/* - 申论一套卷的「给定资料」是共享的，不是每题各有一份材料；              */
/* - 管理员按「一套试题 → 若干题（Q1..Q4）」管理题库，采分点附在题后导入； */
/* - 题干/答案仍留在 question 上（题仍是一等对象），试卷只做容器与共享材料。*/
/* ------------------------------------------------------------------ */

function paperQuestionNumber(questionNo) {
  const match = String(questionNo || '').match(/(\d+)/)
  return match ? Number(match[1]) : 999
}

function sortQuestionsByNo(rows) {
  return rows.slice().sort(function (a, b) {
    const ad = isPlainObject(a.data) ? a.data : {}
    const bd = isPlainObject(b.data) ? b.data : {}
    return (
      paperQuestionNumber(ad.question_no) - paperQuestionNumber(bd.question_no) ||
      String(ad.question_no || '').localeCompare(String(bd.question_no || '')) ||
      String(a.created_at || '').localeCompare(String(b.created_at || ''))
    )
  })
}

/** 把试卷的给定资料作为学员可见材料补到作业上（题级 material_text 优先，兼容历史数据） */
function applyPaperMaterial(item, paperRow) {
  if (!item || !paperRow) return item
  const pd = isPlainObject(paperRow.data) ? paperRow.data : {}
  if (!asString(item.material_text, '').trim() && asString(pd.material_text, '').trim()) {
    item.material_text = asString(pd.material_text, '')
    item.material_source = 'paper'
  }
  if (!asString(item.paper_title, '').trim()) item.paper_title = asString(pd.title, '')
  return item
}

function projectPaper(row) {
  if (!row) return null
  const data = isPlainObject(row.data) ? row.data : {}
  return Object.assign({}, data, {
    _id: row.id,
    id: row.id,
    created_at: row.created_at,
    updated_at: row.updated_at
  })
}

async function nextQuestionNo(paperId) {
  const rows = await query('questions', function (q) {
    return q.eq('data->>paper_id', paperId).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  let max = 0
  for (let i = 0; i < rows.length; i += 1) {
    const n = paperQuestionNumber((rows[i].data || {}).question_no)
    if (Number.isFinite(n) && n > max && n < 999) max = n
  }
  return 'Q' + (max + 1)
}

async function handlePaperList(payload) {
  await requireIdentity()
  const allRows = await query('papers', function (q) {
    return q.order('created_at', { ascending: false }).limit(MAX_LIMIT)
  })
  // 软删除的试卷不再出现在题库列表（数据行保留，历史可审计）
  const rows = allRows.filter(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return d.is_deleted !== true
  })

  const questionRows = await query('questions', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  const stats = await buildQuestionStats()

  const byPaper = {}
  let unfiledCount = 0
  let unfiledBound = 0
  for (let i = 0; i < questionRows.length; i += 1) {
    const d = isPlainObject(questionRows[i].data) ? questionRows[i].data : {}
    if (d.is_deleted === true) continue
    const pid = asString(d.paper_id, '').trim()
    const pending = draftIsPending(d)
    // 草稿题（清洗导入未就绪）不计入正式题目数/已绑定数，单独统计为 pending_question_count
    const bound =
      !pending && Boolean(asString(d.rubric_id, '').trim()) && d.rubric_version !== undefined && d.rubric_version !== null
    // buildQuestionStats 按题目 id 汇总；试卷维度要把本卷各题的「已发班级数」合并
    const qStats = stats[questionRows[i].id] || { published_class_count: 0 }
    if (!pid) {
      unfiledCount += 1
      if (bound) unfiledBound += 1
      continue
    }
    if (!byPaper[pid]) {
      byPaper[pid] = { question_count: 0, pending_question_count: 0, rubric_bound_count: 0, published_class_count: 0 }
    }
    if (pending) {
      byPaper[pid].pending_question_count += 1
      continue
    }
    byPaper[pid].question_count += 1
    if (bound) byPaper[pid].rubric_bound_count += 1
    byPaper[pid].published_class_count += qStats.published_class_count || 0
  }

  const items = rows.map(function (row) {
    const p = projectPaper(row)
    const counts = byPaper[row.id] || {
      question_count: 0,
      pending_question_count: 0,
      rubric_bound_count: 0,
      published_class_count: 0
    }
    return Object.assign({}, p, {
      question_count: counts.question_count,
      pending_question_count: counts.pending_question_count,
      rubric_bound_count: counts.rubric_bound_count,
      published_class_count: counts.published_class_count
    })
  })

  // 历史遗留：早期建的题没有 paper_id，用虚拟试卷露出，避免数据不可见
  if (unfiledCount > 0) {
    items.push({
      _id: '',
      id: '',
      paper_id: '',
      title: '未归入试卷的题目',
      virtual: true,
      question_count: unfiledCount,
      rubric_bound_count: unfiledBound,
      published_class_count: 0
    })
  }

  return ok({ items: items, total: items.length })
}

async function handlePaperGet(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  // 草稿题（清洗导入未就绪）只给管理员/老师看；学员不能看到未入库题目
  const canSeePending = role === ROLES.ADMIN || role === ROLES.TEACHER
  const paperId = asString(payload.paper_id, '').trim()
  const paperRow = paperId ? await getById('papers', paperId) : null
  if (paperId && !paperRow) {
    return fail('PAPER_NOT_FOUND', '试卷不存在', { paper_id: paperId })
  }
  if (paperRow && isPlainObject(paperRow.data) && paperRow.data.is_deleted === true) {
    return fail('PAPER_NOT_FOUND', '试卷已删除', { paper_id: paperId })
  }

  let questionRows = []
  if (paperId) {
    questionRows = await query('questions', function (q) {
      return q.eq('data->>paper_id', paperId).limit(MAX_LIMIT)
    }).catch(function () {
      return []
    })
    questionRows = questionRows.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return d.is_deleted !== true
    })
  } else if (payload.unfiled === true) {
    const all = await query('questions', function (q) {
      return q.limit(MAX_LIMIT)
    }).catch(function () {
      return []
    })
    questionRows = all.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return !asString(d.paper_id, '').trim()
    })
  } else {
    return fail('BAD_ARGUMENT', '缺少 paper_id')
  }
  if (!canSeePending) {
    questionRows = questionRows.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return !draftIsPending(d)
    })
  }

  const ordered = sortQuestionsByNo(questionRows)
  const stats = await buildQuestionStats()
  const rubricIds = []
  for (let i = 0; i < ordered.length; i += 1) {
    const d = isPlainObject(ordered[i].data) ? ordered[i].data : {}
    const rid = asString(d.rubric_id, '').trim()
    if (rid && d.rubric_version !== undefined && d.rubric_version !== null) {
      rubricIds.push(rid + '@v' + d.rubric_version)
    }
  }
  const rubricMapRaw = await getManyByIds('rubrics', rubricIds)
  const rubricMap = {}
  Object.keys(rubricMapRaw || {}).forEach(function (key) {
    if (!isPurgedRubricRow(rubricMapRaw[key])) rubricMap[key] = rubricMapRaw[key]
  })

  const questions = ordered.map(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    const pending = draftIsPending(d)
    const rid = pending ? '' : asString(d.rubric_id, '').trim()
    const rv = pending ? null : d.rubric_version
    const key = rid + '@v' + rv
    const rubricRow = rid ? rubricMap[key] : null
    const s = stats[row.id] || { published_class_count: 0, submission_count: 0, pending_review_count: 0 }
    const draftReport = pending ? draftIssueReport(d) : null
    return Object.assign({}, d, {
      _id: row.id,
      id: row.id,
      created_at: row.created_at,
      updated_at: row.updated_at,
      pending_import: pending,
      pending_issues: draftReport ? draftReport.issues : [],
      pending_can_force: draftReport ? draftReport.canForce : false,
      pending_saved_at: pending ? asString(d.pending_saved_at, '') : '',
      published_class_count: s.published_class_count,
      submission_count: s.submission_count,
      pending_review_count: s.pending_review_count,
      rubric_bound: Boolean(rid) && rv !== undefined && rv !== null && rv !== '',
      rubric_exists: Boolean(rubricRow),
      rubric_total_score: rubricRow ? toScore((rubricRow.data || {}).total_score) : null
    })
  })
  if (!canSeePending) {
    for (let i = 0; i < questions.length; i += 1) {
      questions[i] = stripTeacherOnlyFields(questions[i])
    }
  }
  const liveQuestions = questions.filter(function (q) { return !q.pending_import })

  return ok({
    item: paperRow ? projectPaper(paperRow) : null,
    questions: questions,
    pending_count: questions.length - liveQuestions.length,
    total_score: liveQuestions.reduce(function (sum, q) {
      return sum + (toScore(q.total_score) || 0)
    }, 0)
  })
}

async function handlePaperCreate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可新建试卷', { caller_role: role || '(未登记)' })
  }

  const title = asString(payload.title, '').trim()
  if (!title) return fail('BAD_ARGUMENT', '试卷名称不能为空', { field: 'title' })
  if (title.length > 1000) return fail('BAD_ARGUMENT', '试卷名称过长（上限 1000 字）')

  const materialText = asString(payload.material_text, '').trim()
  if (materialText.length > 2000000) {
    return fail('BAD_ARGUMENT', '给定资料过长（上限 2000000 字）', { length: materialText.length })
  }

  const at = nowIso()
  const record = await insertRow('papers', actor.uid, {
    title: title,
    year: asString(payload.year, '').trim(),
    province: asString(payload.province, '').trim(),
    exam_type: asString(payload.exam_type, '').trim(),
    source: asString(payload.source, '').trim(),
    material_text: materialText,
    created_by: actor.uid,
    revision: 1,
    created_at: at
  })

  await writeAudit(actor, 'paper.create', { paper_id: record.id, title: title })

  return ok(projectPaper(record))
}

async function handlePaperUpdate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可修改试卷', { caller_role: role || '(未登记)' })
  }

  const paperId = asString(payload.paper_id, '').trim()
  if (!paperId) return fail('BAD_ARGUMENT', '缺少 paper_id')
  const existing = await getById('papers', paperId)
  if (!existing) return fail('PAPER_NOT_FOUND', '试卷不存在', { paper_id: paperId })
  const prev = isPlainObject(existing.data) ? existing.data : {}

  const title = payload.title === undefined ? asString(prev.title, '') : asString(payload.title, '').trim()
  if (!title) return fail('BAD_ARGUMENT', '试卷名称不能为空', { field: 'title' })
  if (title.length > 1000) return fail('BAD_ARGUMENT', '试卷名称过长（上限 1000 字）')

  const materialText =
    payload.material_text === undefined ? asString(prev.material_text, '') : asString(payload.material_text, '').trim()
  if (materialText.length > 2000000) {
    return fail('BAD_ARGUMENT', '给定资料过长（上限 2000000 字）', { length: materialText.length })
  }

  const at = nowIso()
  const patched = await patchData('papers', paperId, function (data) {
    data.title = title
    data.year = payload.year === undefined ? asString(prev.year, '') : asString(payload.year, '').trim()
    data.province =
      payload.province === undefined ? asString(prev.province, '') : asString(payload.province, '').trim()
    data.exam_type =
      payload.exam_type === undefined ? asString(prev.exam_type, '') : asString(payload.exam_type, '').trim()
    data.source = payload.source === undefined ? asString(prev.source, '') : asString(payload.source, '').trim()
    data.material_text = materialText
    data.updated_by = actor.uid
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })

  if (!patched.ok) {
    return fail(
      patched.reason === 'conflict' ? 'PAPER_UPDATE_CONFLICT' : 'PAPER_NOT_FOUND',
      patched.reason === 'conflict' ? '试卷已被其他操作修改，请刷新后重试' : '试卷不存在',
      { paper_id: paperId, reason: patched.reason }
    )
  }

  await writeAudit(actor, 'paper.update', {
    paper_id: paperId,
    title: title,
    material_changed: materialText !== asString(prev.material_text, '')
  })

  return ok(projectPaper(patched.row))
}

/**
 * paper.delete —— 删除一套试卷（软删除：标记 is_deleted/deleted_at，不物理删行）。
 *
 * 为什么软删除：已有提交、作业、评分依据可能引用题目；物理删除会让历史断链。
 * 规则：
 * - 仅管理员/老师；
 * - 若本卷题目已发布给班级（存在 assignments）或已有提交（submissions），拒绝删除，
 *   提示先处理作业/保留历史；避免删掉仍被学员使用的题；
 * - 未发布的试卷：试卷与卷内题目一起标记删除，题库列表/题目列表/试卷详情均不再展示；
 * - 每次删除写 audit_logs（paper.delete）。
 */
async function handlePaperDelete(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可删除试卷', { caller_role: role || '(未登记)' })
  }

  const paperId = asString(payload && payload.paper_id, '').trim()
  if (!paperId) return fail('BAD_ARGUMENT', '缺少 paper_id')

  const existing = await getById('papers', paperId)
  if (!existing) return fail('PAPER_NOT_FOUND', '试卷不存在', { paper_id: paperId })
  const prev = isPlainObject(existing.data) ? existing.data : {}
  if (prev.is_deleted === true) {
    return fail('PAPER_ALREADY_DELETED', '试卷已删除，无需重复删除', { paper_id: paperId })
  }

  let questionRows = []
  try {
    questionRows = await queryAll('questions', function (q) {
      return q.eq('data->>paper_id', paperId)
    })
  } catch (error) {
    return fail('DB_ERROR', (error && error.message) || '无法读取题目，已取消删除', { paper_id: paperId })
  }
  const liveQuestions = questionRows.filter(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return d.is_deleted !== true
  })
  const questionIds = liveQuestions.map(function (row) { return row.id })

  // 保护历史：已发布作业/已提交作答的题不能被软删除
  if (questionIds.length) {
    let blockedAssignments = 0
    try {
      blockedAssignments = await countRowsByQuestionIds('assignments', questionIds)
    } catch (error) {
      return fail('DB_ERROR', (error && error.message) || '无法检查作业引用，已取消删除', { paper_id: paperId })
    }
    if (blockedAssignments > 0) {
      return fail(
        'PAPER_HAS_ASSIGNMENTS',
        `这套试卷下有 ${blockedAssignments} 条已发布给班级的作业记录，不能删除（需保留历史提交与评分依据）`,
        { paper_id: paperId, assignments: blockedAssignments }
      )
    }

    let blockedSubmissions = 0
    try {
      blockedSubmissions = await countRowsByQuestionIds('submissions', questionIds)
    } catch (error) {
      return fail('DB_ERROR', (error && error.message) || '无法检查提交记录引用，已取消删除', { paper_id: paperId })
    }
    if (blockedSubmissions > 0) {
      return fail(
        'PAPER_HAS_SUBMISSIONS',
        `这套试卷下有 ${blockedSubmissions} 份学员提交记录，不能删除（需保留历史成绩）`,
        { paper_id: paperId, submissions: blockedSubmissions }
      )
    }
  }

  const at = nowIso()
  const paperPatched = await patchData('papers', paperId, function (data) {
    data.is_deleted = true
    data.deleted_at = at
    data.deleted_by = actor.uid
    data.updated_by = actor.uid
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })
  if (!paperPatched.ok) {
    return fail(
      paperPatched.reason === 'conflict' ? 'PAPER_DELETE_CONFLICT' : 'PAPER_NOT_FOUND',
      paperPatched.reason === 'conflict' ? '试卷已被其他操作修改，请刷新后重试' : '试卷不存在',
      { paper_id: paperId, reason: paperPatched.reason }
    )
  }

  let deletedQuestions = 0
  const failedQuestions = []
  for (let i = 0; i < liveQuestions.length; i += 1) {
    const row = liveQuestions[i]
    try {
      const res = await patchData('questions', row.id, function (data) {
        data.is_deleted = true
        data.deleted_at = at
        data.deleted_by = actor.uid
        data.updated_by = actor.uid
        data.revision = (Number(data.revision) || 1) + 1
        return data
      })
      if (res && res.ok) deletedQuestions += 1
      else failedQuestions.push(row.id)
    } catch (error) {
      failedQuestions.push(row.id)
    }
  }

  const title = asString(prev.title, '')
  await writeAudit(actor, 'paper.delete', {
    paper_id: paperId,
    title: title,
    deleted_questions: deletedQuestions,
    failed_questions: failedQuestions.length
  })

  return ok({
    paper_id: paperId,
    title: title,
    deleted: true,
    deleted_questions: deletedQuestions,
    failed_questions: failedQuestions,
    deleted_at: at
  })
}

/**
 * paper.recycleList —— 回收站列表（仅管理员/老师）。
 *
 * 返回所有 is_deleted=true 的试卷（附带题目数、已删题数、是否已关联作业/提交，
 * 便于前端提示「有发布/提交的记录不能彻底删除」）。
 */
async function handlePaperRecycleList(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可查看回收站', { caller_role: role || '(未登记)' })
  }

  const paperRows = await query('papers', function (q) {
    return q.order('created_at', { ascending: false }).limit(MAX_LIMIT)
  })
  const deletedRows = paperRows.filter(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return d.is_deleted === true
  })
  if (!deletedRows.length) return ok({ items: [], total: 0 })

  const questionRows = await query('questions', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  const counts = {}
  const qidToPaper = {}
  deletedRows.forEach(function (row) {
    counts[row.id] = { question_count: 0, deleted_questions: 0, rubric_bound_count: 0 }
  })
  questionRows.forEach(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    const pid = asString(d.paper_id, '').trim()
    if (!counts[pid]) return
    counts[pid].question_count += 1
    if (d.is_deleted === true) counts[pid].deleted_questions += 1
    if (
      asString(d.rubric_id, '').trim() &&
      d.rubric_version !== undefined &&
      d.rubric_version !== null
    ) {
      counts[pid].rubric_bound_count += 1
    }
    qidToPaper[row.id] = pid
  })

  const assignmentCounts = {}
  const submissionCounts = {}
  deletedRows.forEach(function (row) {
    assignmentCounts[row.id] = 0
    submissionCounts[row.id] = 0
  })
  const assignmentRows = await query('assignments', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  assignmentRows.forEach(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    const pid = qidToPaper[asString(d.question_id, '').trim()]
    if (pid) assignmentCounts[pid] += 1
  })
  const submissionRows = await query('submissions', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  submissionRows.forEach(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    const pid = qidToPaper[asString(d.question_id, '').trim()]
    if (pid) submissionCounts[pid] += 1
  })

  const items = deletedRows
    .map(function (row) {
      const p = projectPaper(row)
      const data = isPlainObject(row.data) ? row.data : {}
      const c = counts[row.id] || { question_count: 0, deleted_questions: 0, rubric_bound_count: 0 }
      return Object.assign({}, p, {
        is_deleted: true,
        deleted_at: asString(data.deleted_at, ''),
        deleted_by: asString(data.deleted_by, ''),
        question_count: c.question_count,
        deleted_questions: c.deleted_questions,
        rubric_bound_count: c.rubric_bound_count,
        assignment_count: assignmentCounts[row.id] || 0,
        submission_count: submissionCounts[row.id] || 0
      })
    })
    .sort(function (a, b) {
      return String(b.deleted_at || '').localeCompare(String(a.deleted_at || ''))
    })

  return ok({ items: items, total: items.length })
}

/**
 * paper.restore —— 从回收站恢复试卷（连同被一起删除的题目）。
 * 清除 is_deleted / deleted_at / deleted_by，写审计 paper.restore。
 */
async function handlePaperRestore(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可恢复试卷', { caller_role: role || '(未登记)' })
  }

  const paperId = asString(payload && payload.paper_id, '').trim()
  if (!paperId) return fail('BAD_ARGUMENT', '缺少 paper_id')

  const existing = await getById('papers', paperId)
  if (!existing) return fail('PAPER_NOT_FOUND', '试卷不存在', { paper_id: paperId })
  const prev = isPlainObject(existing.data) ? existing.data : {}
  if (prev.is_deleted !== true) {
    return fail('PAPER_NOT_DELETED', '试卷不在回收站，无需恢复', { paper_id: paperId })
  }

  const questionRows = await query('questions', function (q) {
    return q.eq('data->>paper_id', paperId).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  const deletedQuestions = questionRows.filter(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return d.is_deleted === true
  })

  const at = nowIso()
  const patched = await patchData('papers', paperId, function (data) {
    delete data.is_deleted
    delete data.deleted_at
    delete data.deleted_by
    data.restored_at = at
    data.restored_by = actor.uid
    data.updated_by = actor.uid
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })
  if (!patched.ok) {
    return fail(
      patched.reason === 'conflict' ? 'PAPER_RESTORE_CONFLICT' : 'PAPER_NOT_FOUND',
      patched.reason === 'conflict' ? '试卷已被其他操作修改，请刷新回收站后重试' : '试卷不存在',
      { paper_id: paperId, reason: patched.reason }
    )
  }

  let restoredQuestions = 0
  const failedQuestions = []
  for (let i = 0; i < deletedQuestions.length; i += 1) {
    const row = deletedQuestions[i]
    try {
      const res = await patchData('questions', row.id, function (data) {
        delete data.is_deleted
        delete data.deleted_at
        delete data.deleted_by
        data.updated_by = actor.uid
        data.revision = (Number(data.revision) || 1) + 1
        return data
      })
      if (res && res.ok) restoredQuestions += 1
      else failedQuestions.push(row.id)
    } catch (error) {
      failedQuestions.push(row.id)
    }
  }

  const title = asString(prev.title, '')
  await writeAudit(actor, 'paper.restore', {
    paper_id: paperId,
    title: title,
    restored_questions: restoredQuestions,
    failed_questions: failedQuestions.length
  })

  return ok({
    paper_id: paperId,
    title: title,
    restored: true,
    restored_questions: restoredQuestions,
    failed_questions: failedQuestions,
    restored_at: at
  })
}

/**
 * paper.purge —— 回收站里「彻底删除」：物理删除试卷、本卷题目及配套采分点。
 *
 * 保护：
 * - 只能对 is_deleted=true（已在回收站）的试卷执行，题库中的试卷必须先删除移入回收站；
 * - 本卷题目仍有作业（assignments）或提交（submissions）时拒绝（保留历史成绩）；
 * - 审计 paper.purge 保留在 audit_logs；数据库物理行真正删除。
 */
async function handlePaperPurge(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可彻底删除试卷', { caller_role: role || '(未登记)' })
  }

  const paperId = asString(payload && payload.paper_id, '').trim()
  if (!paperId) return fail('BAD_ARGUMENT', '缺少 paper_id')

  const existing = await getById('papers', paperId)
  if (!existing) return fail('PAPER_NOT_FOUND', '试卷不存在', { paper_id: paperId })
  const prev = isPlainObject(existing.data) ? existing.data : {}
  if (prev.is_deleted !== true) {
    return fail('PAPER_NOT_IN_RECYCLE', '只能彻底删除回收站里的试卷；请先删除移入回收站', { paper_id: paperId })
  }

  let questionRows = []
  try {
    questionRows = await queryAll('questions', function (q) {
      return q.eq('data->>paper_id', paperId)
    })
  } catch (error) {
    return fail('DB_ERROR', (error && error.message) || '无法读取题目，已取消彻底删除', { paper_id: paperId })
  }
  const questionIds = questionRows.map(function (row) { return row.id })
  const questionIdSet = {}
  questionIds.forEach(function (id) { questionIdSet[id] = true })

  if (questionIds.length) {
    let blockedAssignments = 0
    try {
      blockedAssignments = await countRowsByQuestionIds('assignments', questionIds)
    } catch (error) {
      return fail('DB_ERROR', (error && error.message) || '无法检查作业引用，已取消彻底删除', { paper_id: paperId })
    }
    if (blockedAssignments > 0) {
      return fail(
        'PAPER_HAS_ASSIGNMENTS',
        `这套试卷下有 ${blockedAssignments} 条已发布给班级的作业记录，不能彻底删除（需保留历史提交与评分依据）`,
        { paper_id: paperId, assignments: blockedAssignments }
      )
    }

    let blockedSubmissions = 0
    try {
      blockedSubmissions = await countRowsByQuestionIds('submissions', questionIds)
    } catch (error) {
      return fail('DB_ERROR', (error && error.message) || '无法检查提交记录引用，已取消彻底删除', { paper_id: paperId })
    }
    if (blockedSubmissions > 0) {
      return fail(
        'PAPER_HAS_SUBMISSIONS',
        `这套试卷下有 ${blockedSubmissions} 份学员提交记录，不能彻底删除（需保留历史成绩）`,
        { paper_id: paperId, submissions: blockedSubmissions }
      )
    }
  }

  // 关联采分点：本卷题目绑定的 rubric_id + 以本卷 ID 派生的 RQ-xxxx-（未被其他题目引用的）记录
  const boundRubricIds = {}
  questionRows.forEach(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    const rid = asString(d.rubric_id, '').trim()
    if (rid) boundRubricIds[rid] = true
  })
  const referencedByOthers = {}
  try {
    const allQuestions = await queryAll('questions')
    allQuestions.forEach(function (row) {
      if (questionIdSet[row.id]) return
      const d = isPlainObject(row.data) ? row.data : {}
      const rid = asString(d.rubric_id, '').trim()
      if (rid) referencedByOthers[rid] = true
    })
  } catch (error) {
    return fail('DB_ERROR', (error && error.message) || '无法检查采分点引用，已取消彻底删除', { paper_id: paperId })
  }
  const rubricPrefix = 'RQ-' + String(paperId).slice(0, 8) + '-'
  let rubricRows = []
  try {
    // 只读取与本卷题目绑定 / 本卷前缀的采分点，避免全表 limit 漏掉目标行
    const candidate = {}
    Object.keys(boundRubricIds).forEach(function (rid) { candidate[rid] = true })
    const allRubrics = await queryAll('rubrics')
    rubricRows = allRubrics.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      const rid = asString(d.rubric_id, '').trim()
      if (!rid || d.purged === true) return false
      return (candidate[rid] || rid.indexOf(rubricPrefix) === 0) && !referencedByOthers[rid]
    })
  } catch (error) {
    return fail('DB_ERROR', (error && error.message) || '无法读取采分点，已取消彻底删除', { paper_id: paperId })
  }

  const purgedAt = nowIso()
  let deletedQuestions = 0
  let deletedRubrics = 0
  try {
    // 1) 采分点先打不可逆墓碑（保留版本账本，禁止同版本重新导入），不物理删除
    for (let i = 0; i < rubricRows.length; i += 1) {
      const res = await patchData('rubrics', rubricRows[i].id, function (data) {
        data.purged = true
        data.purged_at = purgedAt
        data.purged_by = actor.uid
        return data
      })
      if (!res.ok) throw new AppError('PAPER_PURGE_FAILED', '采分点墓碑写入冲突，请刷新后重试')
      deletedRubrics += 1
    }
    // 2) 删除题目并核对数量（缺失则中止，不删试卷，便于重试）
    deletedQuestions = await deleteRowsByIds('questions', questionIds)
    if (deletedQuestions !== questionIds.length) {
      throw new AppError('PAPER_PURGE_FAILED', '题目删除数量不一致，已保留试卷记录，请刷新回收站后重试', {
        paper_id: paperId,
        expected_questions: questionIds.length,
        deleted_questions: deletedQuestions
      })
    }
    // 3) 最后删除试卷记录；前面失败时试卷仍在回收站，可幂等重试
    const deletedPapers = await deleteRowsByIds('papers', [paperId])
    if (deletedPapers < 1) {
      throw new AppError('PAPER_PURGE_FAILED', '未能彻底删除试卷（可能权限不足或记录已变化），请刷新回收站后重试', {
        paper_id: paperId,
        deleted_questions: deletedQuestions,
        deleted_rubrics: deletedRubrics
      })
    }
  } catch (error) {
    const code = error && error.code === 'PAPER_PURGE_FAILED' ? error.code : 'PAPER_PURGE_FAILED'
    return fail(
      code,
      (error && error.message) || '彻底删除失败，请稍后重试',
      Object.assign({ paper_id: paperId }, (error && error.detail) || {})
    )
  }
  const title = asString(prev.title, '')
  await writeAudit(actor, 'paper.purge', {
    paper_id: paperId,
    title: title,
    deleted_questions: deletedQuestions,
    deleted_rubrics: deletedRubrics
  })
  return ok({
    paper_id: paperId,
    title: title,
    purged: true,
    deleted_questions: deletedQuestions,
    deleted_rubrics: deletedRubrics
  })
}

/* ========================================================================== */
/* 清洗导入未就绪题（草稿）：先以试卷维度记录，进入试卷修改，审核后可强制写入   */
/*                                                                           */
/* 为什么需要：清洗面板点「并入题库」时，未满足入库条件的题（题干/满分缺失、   */
/* 采分点待确认、分值未闭合等）以前会被静默跳过；现在全部以 pending_import 草稿 */
/* 存进 questions 表并归属同一份试卷：已就绪的照常入库，未就绪的进入试卷页修改， */
/* 管理员审核后也可「直接写入」（强制确认并记录审计，底线是题干/判据/分值仍在）。 */
/* 草稿题不是正式题目：question.list / 学员端 / 发布作业都不应把它当可用题目。   */
/* ========================================================================== */

const DRAFT_RULE_LIMIT = 80

function draftRound3(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000
}

function draftRuleFromRaw(raw) {
  const r = isPlainObject(raw) ? raw : {}
  const score = toScore(r.max_score)
  return {
    code: asString(r.code, '').trim(),
    group: asString(r.group, '').trim() || '内容要点',
    point_no: asString(r.point_no, '').trim(),
    max_score: score === null ? null : draftRound3(score),
    criterion: asString(r.criterion, '').trim(),
    negative_example: asString(r.negative_example, '').trim(),
    tags: Array.isArray(r.tags) ? r.tags.map(function (t) { return asString(t, '').trim() }).filter(Boolean).slice(0, 6) : [],
    note: asString(r.note, '').trim(),
    origin: asString(r.origin, '').trim() || 'source_text',
    review_status: asString(r.review_status, '').trim() === 'confirmed' ? 'confirmed' : 'pending'
  }
}

function sanitizeDraftRubric(raw) {
  const r = isPlainObject(raw) ? raw : {}
  const rules = Array.isArray(r.rules) ? r.rules.slice(0, DRAFT_RULE_LIMIT).map(draftRuleFromRaw) : []
  return {
    title: asString(r.title, '').trim(),
    source: asString(r.source, '').trim() || 'source_text',
    notes: (Array.isArray(r.notes) ? r.notes : [])
      .map(function (n) { return asString(n, '').trim() })
      .filter(Boolean)
      .slice(0, 20),
    rules: rules
  }
}

function draftIsPending(data) {
  return Boolean(data && data.pending_import === true)
}

/**
 * 草稿题的未满足条件清单。
 * hard=true：连「审核后直接写入」都不能缺的底线（题干、采分点判据、每题分值）；
 * hard=false：可通过正常修改解决，管理员审核后也可放宽（待确认、缺负面示例、分值未闭合、满分缺失等）。
 */
function draftIssueReport(data, extraIssues) {
  const d = isPlainObject(data) ? data : {}
  const qNo = asString(d.question_no, '').trim() || '未编号题'
  const issues = []
  const push = function (code, message, hard) {
    issues.push({ code: code, message: message, hard: Boolean(hard) })
  }

  if (!asString(d.stem, '').trim()) {
    push('QUESTION_STEM_MISSING', qNo + ' 缺少题干（请补填题目正文）', true)
  }
  const total = toScore(d.total_score)
  if (total === null || total <= 0) {
    push('QUESTION_SCORE_MISSING', qNo + ' 缺少明确分值（题目满分）', false)
  }

  const rubric = sanitizeDraftRubric(d.rubric_draft)
  const rules = rubric.rules
  if (!rules.length) {
    push('RUBRIC_MISSING', qNo + ' 还没有采分点，请添加采分点', true)
  } else {
    let sum = 0
    let allScoreValid = true
    let pendingCount = 0
    const seen = {}
    rules.forEach(function (rule, index) {
      const code = rule.code || 'K' + (index + 1)
      if (!rule.code) {
        push('RUBRIC_RULE_CODE_DUPLICATED', qNo + ' 第 ' + (index + 1) + ' 条采分点缺少编号', false)
      } else if (seen[rule.code]) {
        push('RUBRIC_RULE_CODE_DUPLICATED', qNo + ' 采分点编号重复：' + code, false)
      }
      if (rule.code) seen[rule.code] = true
      const score = toScore(rule.max_score)
      if (score === null || score <= 0) {
        allScoreValid = false
        push('RUBRIC_RULE_SCORE_INVALID', qNo + ' ' + code + ' 分值无效（必须大于 0）', true)
      } else {
        sum += score
      }
      if (!rule.criterion) {
        push('RUBRIC_CRITERION_MISSING', qNo + ' ' + code + ' 判据为空（写明出现什么即得分）', true)
      }
      if (!rule.negative_example) {
        push('RUBRIC_NEGATIVE_EXAMPLE_MISSING', qNo + ' ' + code + ' 缺少负面示例（写明什么情况不给分）', false)
      }
      if (rule.review_status !== 'confirmed') pendingCount += 1
    })
    if (pendingCount > 0) {
      push('RUBRIC_PENDING_CONFIRM', qNo + ' 还有 ' + pendingCount + ' 条采分点「待确认」', false)
    }
    if (allScoreValid && total !== null && total > 0 && Math.abs(draftRound3(sum) - draftRound3(total)) > 1e-6) {
      push(
        'RUBRIC_SCORE_NOT_CLOSED',
        qNo + ' 采分点合计 ' + draftRound3(sum) + ' 分，与题目满分 ' + draftRound3(total) + ' 分不一致',
        false
      )
    }
  }

  if (Array.isArray(extraIssues)) {
    extraIssues.forEach(function (item) {
      if (item) issues.push(item)
    })
  }
  const canForce = issues.every(function (item) { return !item.hard })
  return { issues: issues, canForce: canForce }
}

function draftRuleGroups(rules) {
  const map = new Map()
  asArray(rules).forEach(function (rule) {
    const name = asString(rule && rule.group, '').trim() || '未分组'
    const cur = map.get(name) || { name: name, max_score: 0, rule_count: 0 }
    cur.max_score = draftRound3(cur.max_score + (Number(rule && rule.max_score) || 0))
    cur.rule_count += 1
    map.set(name, cur)
  })
  return Array.from(map.values())
}

function draftRubricIdFor(paperId, questionNo) {
  const raw = 'RQ-' + String(paperId || '').slice(0, 8) + '-' + String(questionNo || 'Q').trim()
  const cleaned = raw.replace(/[^\w-]/g, '').replace(/-+$/g, '')
  return cleaned || 'RQ-' + Date.now()
}

async function nextRubricVersionForId(rubricId) {
  const rows = await query('rubrics', function (q) {
    return q.eq('data->>rubric_id', rubricId).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  let max = 0
  for (let i = 0; i < rows.length; i += 1) {
    const v = Number((rows[i].data || {}).version)
    if (Number.isFinite(v) && v > max) max = v
  }
  return max + 1
}

async function draftQuestionNoDuplicated(paperId, questionNo, selfId) {
  const key = asString(questionNo, '').trim().toUpperCase()
  if (!key) return false
  const rows = await query('questions', function (q) {
    return q.eq('data->>paper_id', paperId).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  return rows.some(function (row) {
    if (selfId && row.id === selfId) return false
    const d = isPlainObject(row.data) ? row.data : {}
    if (d.is_deleted === true) return false
    return asString(d.question_no, '').trim().toUpperCase() === key
  })
}

/**
 * question.draftSave —— 新建/修改一道「待修改」草稿题（清洗导入未就绪的题）。
 * 允许题干/满分/采分点缺失（先记录），返回最新未满足条件清单。
 */
async function handleQuestionDraftSave(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可保存待修改题目', { caller_role: role || '(未登记)' })
  }

  const questionId = asString(payload && payload.question_id, '').trim()
  let existing = null
  let existingData = {}
  if (questionId) {
    existing = await getById('questions', questionId)
    if (!existing) return fail('QUESTION_NOT_FOUND', '题目不存在', { question_id: questionId })
    existingData = isPlainObject(existing.data) ? existing.data : {}
    if (existingData.is_deleted === true) {
      return fail('QUESTION_NOT_FOUND', '题目已删除，无法修改', { question_id: questionId })
    }
    if (!draftIsPending(existingData)) {
      return fail('NOT_A_DRAFT', '只有「待修改」的草稿题可用此入口保存；已入库题目请用题目详情修改', {
        question_id: questionId
      })
    }
  }

  const paperId = asString(
    payload && payload.paper_id !== undefined ? payload.paper_id : existingData.paper_id,
    ''
  ).trim()
  if (!paperId) return fail('PAPER_REQUIRED', '保存待修改题必须指定所属试卷 paper_id')
  const paperRow = await getById('papers', paperId)
  if (!paperRow) return fail('PAPER_NOT_FOUND', '试卷不存在，无法保存待修改题', { paper_id: paperId })
  const paperData = isPlainObject(paperRow.data) ? paperRow.data : {}
  if (paperData.is_deleted === true) {
    return fail('PAPER_NOT_FOUND', '试卷已删除，无法保存待修改题', { paper_id: paperId })
  }

  const pick = function (key, fallback) {
    return payload && payload[key] !== undefined ? payload[key] : fallback
  }
  let questionNo = asString(pick('question_no', existingData.question_no), '').trim()
  if (!questionNo) questionNo = await nextQuestionNo(paperId)

  const stem = asString(pick('stem', existingData.stem), '').trim()
  if (stem.length > 50000) return fail('BAD_ARGUMENT', '题干过长（上限 50000 字）', { length: stem.length })
  const title = asString(pick('title', existingData.title), '').trim() || (stem ? stem.slice(0, 40) : '待修改题目')
  if (title.length > 1000) return fail('BAD_ARGUMENT', '题目标题过长（上限 1000 字）')

  let totalScore = toScore(pick('total_score', existingData.total_score))
  if (totalScore !== null && totalScore <= 0) totalScore = null

  let wordLimit = existingData.word_limit === undefined ? null : existingData.word_limit
  if (payload && payload.word_limit !== undefined) {
    const wordLimitRaw = payload.word_limit
    if (wordLimitRaw === null || wordLimitRaw === '') {
      wordLimit = null
    } else {
      const n = Number(wordLimitRaw)
      if (!Number.isFinite(n) || n <= 0 || n > 50000) {
        return fail('BAD_ARGUMENT', '字数上限必须是 1–50000 之间的数字', { word_limit: wordLimitRaw })
      }
      wordLimit = Math.floor(n)
    }
  }

  const requirements =
    payload && payload.requirements !== undefined
      ? normalizeRequirements(payload.requirements)
      : normalizeRequirements(existingData.requirements)
  const profile = paperLayout.sanitizeTaxonomyProfile(
    {
      question_type: pick('question_type', existingData.question_type),
      subtype: pick('subtype', existingData.subtype),
      elements: pick('elements', existingData.elements),
      material_scope: pick('material_scope', existingData.material_scope),
      context: pick('context', existingData.context)
    },
    existingData.question_type || 'summary'
  )
  const materialText =
    payload && payload.material_text !== undefined
      ? asString(payload.material_text, '').trim()
      : asString(existingData.material_text, '').trim()
  if (materialText.length > 500000) return fail('BAD_ARGUMENT', '材料原文过长（上限 500000 字）')

  const rubricDraft =
    payload && payload.rubric_draft !== undefined
      ? sanitizeDraftRubric(payload.rubric_draft)
      : sanitizeDraftRubric(existingData.rubric_draft)

  const extra = []
  if (await draftQuestionNoDuplicated(paperId, questionNo, existing ? existing.id : '')) {
    extra.push({
      code: 'QUESTION_NO_DUPLICATED',
      message: questionNo + ' 在本卷已存在相同题号',
      hard: false
    })
  }
  const report = draftIssueReport(
    {
      question_no: questionNo,
      stem: stem,
      total_score: totalScore,
      rubric_draft: rubricDraft
    },
    extra
  )

  const at = nowIso()
  const savedFields = {
    paper_id: paperId,
    paper: asString(paperData.title, '') || asString(pick('paper', existingData.paper), '').trim(),
    question_no: questionNo,
    title: title,
    question_type: profile.question_type || 'summary',
    subtype: profile.subtype || '',
    elements: profile.elements || [],
    material_scope: profile.material_scope || '',
    context: profile.context || {},
    total_score: totalScore,
    word_limit: wordLimit,
    stem: stem,
    requirements: requirements,
    material_text: materialText,
    reference_answer: asString(pick('reference_answer', existingData.reference_answer), '').trim(),
    analysis: asString(pick('analysis', existingData.analysis), '').trim(),
    intent_note: asString(pick('intent_note', existingData.intent_note), '').trim(),
    source: asString(pick('source', existingData.source), '').trim(),
    pending_import: true,
    pending_source: asString(pick('pending_source', existingData.pending_source), '').trim() || 'pack_clean',
    pending_note: asString(pick('pending_note', existingData.pending_note), '').trim().slice(0, 500),
    pending_saved_at: at,
    pending_issues: report.issues,
    pending_can_force: report.canForce,
    rubric_draft: rubricDraft
  }

  let row = null
  if (existing) {
    const patched = await patchData('questions', existing.id, function (data) {
      Object.assign(data, savedFields)
      data.created_at = existingData.created_at || data.created_at || at
      data.created_by = existingData.created_by || actor.uid
      data.rubric_id = asString(data.rubric_id, '')
      data.rubric_version = data.rubric_version === undefined ? null : data.rubric_version
      data.updated_by = actor.uid
      data.revision = (Number(existingData.revision) || 1) + 1
      return data
    })
    if (!patched.ok) {
      return fail(
        patched.reason === 'conflict' ? 'QUESTION_UPDATE_CONFLICT' : 'QUESTION_NOT_FOUND',
        patched.reason === 'conflict' ? '题目已被其他操作修改，请刷新后重试' : '题目不存在',
        { question_id: questionId, reason: patched.reason }
      )
    }
    row = patched.row
  } else {
    row = await insertRow(
      'questions',
      actor.uid,
      Object.assign({}, savedFields, {
        rubric_id: '',
        rubric_version: null,
        created_by: actor.uid,
        revision: 1,
        created_at: at
      })
    )
  }

  await writeAudit(actor, 'question.draftSave', {
    question_id: row.id,
    paper_id: paperId,
    question_no: questionNo,
    issue_count: report.issues.length,
    can_force: report.canForce
  })

  return ok(
    Object.assign(project(row), {
      pending_issues: report.issues,
      pending_can_force: report.canForce
    })
  )
}

/**
 * question.finalize —— 把「待修改」草稿题正式写入题库：
 * - mode=strict（默认）：必须全部条件满足（规则全确认、分值闭合、判据/负面示例齐全），否则返回问题清单；
 * - mode=reviewed（管理员审核后直接写入）：需 confirm_reviewed=true，自动把规则标为人工确认，
 *   放宽待确认/缺负面示例/分值未闭合/满分缺失等条件，但题干、采分点判据与每条分值仍是底线；
 *   放过的条件写入 rubric.override_issues 与审计，绝不静默。
 * - mode=question_only（只导入题目、不建采分点）：题面齐全（题干 + 满分）即可转正，
 *   采分点稍后在试卷详情逐题导入；记录 import_mode='question_only' 与审计。
 */
async function handleQuestionFinalize(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可确认入库题目', { caller_role: role || '(未登记)' })
  }
  const questionId = asString(payload && payload.question_id, '').trim()
  if (!questionId) return fail('BAD_ARGUMENT', '缺少 question_id')

  const row = await getById('questions', questionId)
  if (!row) return fail('QUESTION_NOT_FOUND', '题目不存在', { question_id: questionId })
  const data = isPlainObject(row.data) ? row.data : {}
  if (data.is_deleted === true) return fail('QUESTION_NOT_FOUND', '题目已删除，无法入库', { question_id: questionId })
  if (!draftIsPending(data)) {
    return fail('NOT_A_DRAFT', '该题目不是待修改草稿（可能已经入库），无需再次写入', { question_id: questionId })
  }

  const paperId = asString(data.paper_id, '').trim()
  if (!paperId) return fail('PAPER_NOT_FOUND', '草稿题缺少所属试卷，无法入库', { question_id: questionId })
  const paperRow = await getById('papers', paperId)
  if (!paperRow) return fail('PAPER_NOT_FOUND', '试卷不存在，无法入库', { paper_id: paperId })
  const paperData = isPlainObject(paperRow.data) ? paperRow.data : {}
  if (paperData.is_deleted === true) {
    return fail('PAPER_NOT_FOUND', '试卷已删除，无法入库', { paper_id: paperId })
  }

  // 只导入题目（不建采分点）：题面齐全（题干 + 满分）即可转正为正式题目，
  // 采分点稍后在试卷详情逐题「导入采分点」；发布作业前仍会被「未绑定采分点」拦住。
  if (payload && payload.mode === 'question_only') {
    const stemText = asString(data.stem, '').trim()
    const totalScoreOnly = toScore(data.total_score)
    if (!stemText) {
      return fail('DRAFT_FORCE_BLOCKED', '仍缺少题干，无法只导入题目', { question_id: questionId })
    }
    if (totalScoreOnly === null || totalScoreOnly <= 0) {
      return fail('DRAFT_FORCE_BLOCKED', '仍缺少题目满分，无法只导入题目', { question_id: questionId })
    }
    const onlyAt = nowIso()
    const onlyNo = asString(data.question_no, '').trim() || 'Q1'
    const onlyPatched = await patchData('questions', questionId, function (d) {
      d.title = asString(d.title, '').trim() || (stemText ? stemText.slice(0, 40) : onlyNo)
      d.total_score = totalScoreOnly
      d.rubric_id = ''
      d.rubric_version = null
      d.rubric_bound_at = null
      d.pending_import = false
      d.pending_issues = []
      d.pending_can_force = false
      d.imported_at = onlyAt
      d.imported_by = actor.uid
      d.import_mode = 'question_only'
      d.updated_by = actor.uid
      d.revision = (Number(d.revision) || 1) + 1
      return d
    })
    if (!onlyPatched.ok) {
      return fail(
        onlyPatched.reason === 'conflict' ? 'QUESTION_UPDATE_CONFLICT' : 'QUESTION_NOT_FOUND',
        onlyPatched.reason === 'conflict' ? '题目已被其他操作修改，请刷新后重试' : '题目不存在',
        { question_id: questionId, reason: onlyPatched.reason }
      )
    }
    await writeAudit(actor, 'question.questionOnlyImport', {
      question_id: questionId,
      paper_id: paperId,
      question_no: onlyNo,
      note: '只导入题目，未建采分点'
    })
    return ok(
      Object.assign(project(onlyPatched.row), {
        rubric_id: '',
        rubric_version: null,
        rubric_bound: false,
        question_only: true
      })
    )
  }

  const mode = payload && payload.mode === 'reviewed' ? 'reviewed' : 'strict'
  const force = mode === 'reviewed'
  if (force) {
    if (role !== ROLES.ADMIN) {
      return fail('FORBIDDEN', '只有管理员可以「审核后直接写入」', { caller_role: role || '(未登记)' })
    }
    if (payload.confirm_reviewed !== true) {
      return fail('REVIEW_CONFIRM_REQUIRED', '请确认已人工审核本题内容与采分点，再执行审核后直接写入', {
        question_id: questionId
      })
    }
  }

  const extra = []
  if (await draftQuestionNoDuplicated(paperId, data.question_no, questionId)) {
    extra.push({
      code: 'QUESTION_NO_DUPLICATED',
      message: asString(data.question_no, '') + ' 在本卷已存在相同题号',
      hard: false
    })
  }
  const report = draftIssueReport(data, extra)
  if (!force && report.issues.length) {
    return fail(
      'DRAFT_NOT_READY',
      '还有 ' + report.issues.length + ' 项未满足入库条件，请先按提示修改；或由管理员「审核后直接写入」',
      { issues: report.issues }
    )
  }
  if (force) {
    const hard = report.issues.filter(function (item) { return item.hard })
    if (hard.length) {
      return fail(
        'DRAFT_FORCE_BLOCKED',
        '仍缺少必要内容，无法直接写入：' + hard.map(function (i) { return i.message }).join('；'),
        { issues: report.issues, hard_issues: hard }
      )
    }
  }

  const rubricDraft = sanitizeDraftRubric(data.rubric_draft)
  const rawRules = rubricDraft.rules
  const seen = {}
  const rules = rawRules.map(function (rule, index) {
    let code = rule.code
    if (!code || seen[normalizeRuleCode(code)]) {
      if (force) {
        let n = index + 1
        let candidate = 'K' + n
        while (seen[normalizeRuleCode(candidate)]) {
          n += 1
          candidate = 'K' + n
        }
        code = candidate
      }
    }
    if (code) seen[normalizeRuleCode(code)] = true
    const maxScore = toScore(rule.max_score)
    return {
      code: code,
      group: rule.group || '内容要点',
      point_no: rule.point_no || String(index + 1),
      layer: 'content',
      max_score: draftRound3(maxScore),
      criterion: rule.criterion,
      negative_example: rule.negative_example,
      tags: Array.isArray(rule.tags) ? rule.tags : [],
      note: rule.note || '',
      // 保留规则来源与确认状态，供审计与「哪些是 AI 归纳」追溯
      origin: asString(rule.origin, '').trim() || 'source_text',
      review_status: asString(rule.review_status, '').trim() === 'confirmed' ? 'confirmed' : 'pending'
    }
  })

  const totalInput = toScore(data.total_score)
  const sum = draftRound3(rules.reduce(function (acc, r) { return acc + (Number(r.max_score) || 0) }, 0))
  const totalInferred = force && (totalInput === null || !(totalInput > 0))
  const totalScore = totalInput !== null && totalInput > 0 ? totalInput : force ? sum : totalInput
  if (!(totalScore > 0)) {
    return fail('SCORE_NOT_CLOSED', '无法确定本题满分：请先填写题目满分或补全采分点分值', {
      issues: report.issues
    })
  }
  const scoreMismatch = Math.abs(draftRound3(sum) - draftRound3(totalScore)) > 1e-6

  const questionNo = asString(data.question_no, '').trim() || 'Q1'
  const rubricId = draftRubricIdFor(paperId, questionNo)
  const version = await nextRubricVersionForId(rubricId)
  const recordId = rubricId + '@v' + version
  if (await getById('rubrics', recordId)) {
    return fail('RUBRIC_VERSION_FROZEN', '采分点版本已存在，请刷新后重试', { rubric_id: rubricId, version: version })
  }

  const at = nowIso()
  const issueCodes = force ? report.issues.map(function (i) { return i.code }) : []
  const rubricTitle =
    rubricDraft.title ||
    (asString(data.title, '').trim() ? asString(data.title, '').trim() + '采分点' : questionNo + '采分点')
  const rubricRow = await insertRow(
    'rubrics',
    actor.uid,
    {
      rubric_id: rubricId,
      version: version,
      title: rubricTitle,
      question_type: asString(data.question_type, '').trim() || 'summary',
      total_score: totalScore,
      scoring_strategy: 'assign',
      rule_count: rules.length,
      rules: rules,
      groups: draftRuleGroups(rules),
      checksum: '',
      template_ref: null,
      layer_summary: { reusable_rule_count: 0, non_reusable_rule_count: rules.length },
      version_policy: 'append_only',
      source: {
        file: asString(data.source, ''),
        kind: asString(data.pending_source, '').trim() || 'pack_clean',
        total_score_inferred: totalInferred,
        rules_sum: draftRound3(sum),
        score_mismatch: scoreMismatch
      },
      reviewed_override: force,
      override_issues: force ? issueCodes : [],
      imported_by: actor.uid,
      imported_at: at
    },
    recordId
  )

  const patched = await patchData('questions', questionId, function (d) {
    d.title = asString(d.title, '').trim() || (asString(d.stem, '').trim() ? asString(d.stem, '').trim().slice(0, 40) : questionNo)
    d.total_score = totalScore
    d.rubric_id = rubricId
    d.rubric_version = version
    d.rubric_bound_at = at
    d.reviewed_override = force ? true : Boolean(d.reviewed_override)
    d.override_issues = force ? issueCodes : []
    d.pending_import = false
    d.pending_issues = []
    d.pending_can_force = false
    d.imported_at = at
    d.imported_by = actor.uid
    d.updated_by = actor.uid
    d.revision = (Number(d.revision) || 1) + 1
    return d
  })
  if (!patched.ok) {
    // 题目写入失败：把刚插入的采分点标记为作废墓碑，避免留下孤儿有效版本
    try {
      await patchData('rubrics', rubricRow.id, function (r) {
        r.purged = true
        r.purged_at = nowIso()
        r.purged_by = actor.uid
        r.purge_reason = 'question_finalize_failed'
        return r
      })
    } catch (error) {
      console.error('[api] 回滚孤儿采分点失败', error && error.message)
    }
    return fail('QUESTION_UPDATE_CONFLICT', '题目在写入过程中被修改，请刷新后重试', { question_id: questionId })
  }

  await writeAudit(actor, 'rubric.import', {
    rubric_id: rubricId,
    version: version,
    record_id: rubricRow.id,
    rule_count: rules.length,
    source: force ? 'draft_reviewed_override' : 'pack_clean',
    question_id: questionId,
    paper_id: paperId,
    force: force,
    bypassed_issues: issueCodes
  })
  await writeAudit(actor, force ? 'question.reviewedForceImport' : 'question.finalizeImport', {
    question_id: questionId,
    paper_id: paperId,
    rubric_id: rubricId,
    rubric_version: version,
    rule_count: rules.length,
    bypassed_issues: issueCodes
  })

  return ok(
    Object.assign(project(patched.row), {
      rubric_id: rubricId,
      rubric_version: version,
      rubric_bound: true,
      reviewed_override: force,
      override_issues: issueCodes
    })
  )
}

/**
 * question.create —— 在某一套试卷下新建一道题。
 *
 * 新模型：题库按「一套试题」管理 —— 题目归属 paper_id，先建题，
 * 采分点稍后由「导入采分点」挂到题上（rubric_id / rubric_version 可暂时为空）。
 * 发布给班级前由 assignment.create 强制检查采分点已绑定。
 */
async function handleQuestionCreate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可新建题目', { caller_role: role || '(未登记)' })
  }

  const paperId = asString(payload.paper_id, '').trim()
  if (!paperId) {
    return fail('PAPER_REQUIRED', '新建题目必须归属一套试卷', {
      field: 'paper_id',
      hint: '先在「试卷库」新建或进入一套试题，再在试卷内添加题目。'
    })
  }
  const paperRow = await getById('papers', paperId)
  if (!paperRow) {
    return fail('PAPER_NOT_FOUND', '试卷不存在，无法添加题目', { paper_id: paperId })
  }
  const paperData = isPlainObject(paperRow.data) ? paperRow.data : {}
  if (paperData.is_deleted === true) {
    return fail('PAPER_NOT_FOUND', '试卷已删除，无法添加题目', { paper_id: paperId })
  }

  const stem = asString(payload.stem, '').trim()
  if (!stem) {
    return fail('BAD_ARGUMENT', '题干不能为空：学员需要看到题目才能作答', {
      field: 'stem',
      hint: '至少填写题目正文，例如「请根据给定资料 1，概括 F 市如何实现……」。'
    })
  }
  if (stem.length > 50000) {
    return fail('BAD_ARGUMENT', '题干过长（上限 50000 字）', { length: stem.length })
  }

  const title = asString(payload.title, '').trim() || stem.slice(0, 40)
  if (title.length > 1000) return fail('BAD_ARGUMENT', '题目标题过长（上限 1000 字）')

  const totalScore = toScore(payload.total_score)
  if (totalScore === null || totalScore <= 0) {
    return fail('BAD_ARGUMENT', '满分必须是正数', { total_score: payload.total_score })
  }

  const requirements = normalizeRequirements(payload.requirements)

  const wordLimitRaw = payload.word_limit
  let wordLimit = null
  if (wordLimitRaw !== undefined && wordLimitRaw !== null && wordLimitRaw !== '') {
    const n = Number(wordLimitRaw)
    if (!Number.isFinite(n) || n <= 0 || n > 50000) {
      return fail('BAD_ARGUMENT', '字数上限必须是 1–50000 之间的数字', { word_limit: wordLimitRaw })
    }
    wordLimit = Math.floor(n)
  }

  const materialText = asString(payload.material_text, '').trim()
  if (materialText.length > 500000) {
    return fail('BAD_ARGUMENT', '材料原文过长（上限 500000 字）', { length: materialText.length })
  }

  let questionNo = asString(payload.question_no, '').trim()
  if (!questionNo) questionNo = await nextQuestionNo(paperId)

  // 采分点在这里允许暂不绑定（附后导入）；传了就必须合法且满分闭合
  const bind = await resolveRubricBind(payload.rubric_id, payload.rubric_version, { required: false })
  if (!bind.ok) {
    return fail(bind.code, bind.message, bind.detail)
  }
  if (bind.rubric_id) {
    const rubricScore = toScore((bind.row.data || {}).total_score)
    if (rubricScore !== null && Math.abs(rubricScore - totalScore) > 0.001) {
      return fail('SCORE_NOT_CLOSED', '题目满分与采分点合计不一致，无法计分', {
        total_score: totalScore,
        rubric_total_score: rubricScore,
        hint: '请调整题目满分，或改用与满分一致的采分点版本。'
      })
    }
  }

  const taxonomyProfile = paperLayout.sanitizeTaxonomyProfile({
    question_type: payload.question_type,
    subtype: payload.subtype,
    elements: payload.elements,
    material_scope: payload.material_scope,
    context: payload.context
  }, 'summary')
  const questionType = taxonomyProfile.question_type || 'summary'

  const at = nowIso()
  const record = await insertRow('questions', actor.uid, {
    paper_id: paperId,
    paper: asString(paperData.title, '') || asString(payload.paper, '').trim(),
    question_no: questionNo,
    title: title,
    question_type: questionType,
    subtype: taxonomyProfile.subtype || '',
    elements: taxonomyProfile.elements || [],
    material_scope: taxonomyProfile.material_scope || '',
    context: taxonomyProfile.context || {},
    total_score: totalScore,
    word_limit: wordLimit,
    stem: stem,
    requirements: requirements,
    material_text: materialText,
    reference_answer: asString(payload.reference_answer, '').trim(),
    intent_note: asString(payload.intent_note, '').trim(),
    source: asString(payload.source, '').trim(),
    // 采分点绑定：题与采分点是一对一，版本号随题保存；可先在试卷内建题，之后再导入绑定
    rubric_id: bind.rubric_id || '',
    rubric_version: bind.version === undefined ? null : bind.version,
    rubric_bound_at: bind.rubric_id ? at : null,
    created_by: actor.uid,
    revision: 1,
    created_at: at
  })

  await writeAudit(actor, 'question.create', {
    question_record_id: record.id,
    paper_id: paperId,
    question_no: questionNo,
    title: title,
    rubric_id: bind.rubric_id || '',
    rubric_version: bind.version === undefined ? null : bind.version
  })

  return ok(project(record))
}

/**
 * question.update —— 修改题目内容（例如补录缺失的材料原文）。
 *
 * 为什么必须提供：材料原文等字段建题时可能缺失，教研拿到后需要补录；
 * 没有更新入口就只能重建一道题，已发布作业的 question_id 会断链。
 *
 * 约束：
 * - 仅管理员/老师；标题、题干、满分与采分点闭合规则与 create 一致；
 * - 允许改绑采分点版本，但满分必须与所选版本闭合；已发布作业/历史提交的版本快照不回写；
 * - 不提供删除（提交后禁止物理删除）；每次修改写 audit_logs 并 revision + 1。
 */
async function handleQuestionUpdate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可修改题目', { caller_role: role || '(未登记)' })
  }

  const questionId = asString(payload.question_id, '').trim()
  if (!questionId) return fail('BAD_ARGUMENT', '缺少 question_id')

  const existing = await getById('questions', questionId)
  if (!existing) return fail('QUESTION_NOT_FOUND', '题目不存在', { question_id: questionId })
  const existingData = isPlainObject(existing.data) ? existing.data : {}
  if (existingData.is_deleted === true) {
    return fail('QUESTION_NOT_FOUND', '题目已删除，无法修改', { question_id: questionId })
  }

  // 未传字段沿用原值：便于只补录材料原文或参考答案，不会误清空其它内容
  const title =
    payload.title === undefined ? asString(existingData.title, '') : asString(payload.title, '').trim()
  if (!title) return fail('BAD_ARGUMENT', '题目标题不能为空')
  if (title.length > 1000) return fail('BAD_ARGUMENT', '题目标题过长（上限 1000 字）')

  const stem =
    payload.stem === undefined ? asString(existingData.stem, '') : asString(payload.stem, '').trim()
  if (!stem) {
    return fail('BAD_ARGUMENT', '题干不能为空：学员需要看到题目才能作答', {
      field: 'stem',
      hint: '至少填写题目正文，例如「请根据给定资料 1，概括 F 市如何实现……」。'
    })
  }
  if (stem.length > 50000) {
    return fail('BAD_ARGUMENT', '题干过长（上限 50000 字）', { length: stem.length })
  }

  const totalScore =
    payload.total_score === undefined ? toScore(existingData.total_score) : toScore(payload.total_score)
  if (totalScore === null || totalScore <= 0) {
    return fail('BAD_ARGUMENT', '满分必须是正数', { total_score: payload.total_score })
  }

  const requirements =
    payload.requirements === undefined
      ? normalizeRequirements(existingData.requirements)
      : normalizeRequirements(payload.requirements)

  let wordLimit = existingData.word_limit === undefined ? null : existingData.word_limit
  if (payload.word_limit !== undefined) {
    const wordLimitRaw = payload.word_limit
    if (wordLimitRaw === null || wordLimitRaw === '') {
      wordLimit = null
    } else {
      const n = Number(wordLimitRaw)
      if (!Number.isFinite(n) || n <= 0 || n > 5000) {
        return fail('BAD_ARGUMENT', '字数上限必须是 1–5000 之间的数字', { word_limit: wordLimitRaw })
      }
      wordLimit = Math.floor(n)
    }
  }

  const materialText =
    payload.material_text === undefined
      ? asString(existingData.material_text, '')
      : asString(payload.material_text, '').trim()
  if (materialText.length > 500000) {
    return fail('BAD_ARGUMENT', '材料原文过长（上限 500000 字）', { length: materialText.length })
  }

  // 采分点绑定可为空（试卷内先建题、后导入采分点）；一旦绑定则满分必须闭合
  const rubricIdRaw = payload.rubric_id === undefined ? existingData.rubric_id : payload.rubric_id
  const rubricVersionRaw =
    payload.rubric_version === undefined ? existingData.rubric_version : payload.rubric_version
  const bind = await resolveRubricBind(rubricIdRaw, rubricVersionRaw, { required: false })
  if (!bind.ok) return fail(bind.code, bind.message, bind.detail)

  if (bind.rubric_id) {
    const rubricScore = toScore((bind.row.data || {}).total_score)
    if (rubricScore !== null && Math.abs(rubricScore - totalScore) > 0.001) {
      return fail('SCORE_NOT_CLOSED', '题目满分与采分点合计不一致，无法计分', {
        total_score: totalScore,
        rubric_total_score: rubricScore,
        hint: '请调整题目满分，或改用与满分一致的采分点版本。'
      })
    }
  }

  const taxonomyProfile = paperLayout.sanitizeTaxonomyProfile({
    question_type:
      payload.question_type === undefined ? existingData.question_type : payload.question_type,
    subtype: payload.subtype === undefined ? existingData.subtype : payload.subtype,
    elements: payload.elements === undefined ? existingData.elements : payload.elements,
    material_scope:
      payload.material_scope === undefined ? existingData.material_scope : payload.material_scope,
    context: payload.context === undefined ? existingData.context : payload.context
  }, existingData.question_type || 'summary')
  const questionType =
    taxonomyProfile.question_type || asString(existingData.question_type, 'summary') || 'summary'
  const questionSubtype = taxonomyProfile.subtype || ''
  const questionElements = taxonomyProfile.elements || []
  const questionMaterialScope = taxonomyProfile.material_scope || ''
  const questionContext = taxonomyProfile.context || {}

  const rubricChanged =
    asString(existingData.rubric_id, '') !== asString(bind.rubric_id, '') ||
    Number(existingData.rubric_version) !== Number(bind.version)
  const at = nowIso()

  const patched = await patchData('questions', questionId, function (data) {
    data.paper = payload.paper === undefined ? asString(existingData.paper, '') : asString(payload.paper, '').trim()
    data.question_no =
      payload.question_no === undefined ? asString(existingData.question_no, '') : asString(payload.question_no, '').trim()
    data.title = title
    data.question_type = questionType
    data.subtype = questionSubtype
    data.elements = questionElements
    data.material_scope = questionMaterialScope
    data.context = questionContext
    data.total_score = totalScore
    data.word_limit = wordLimit
    data.stem = stem
    data.requirements = requirements
    data.material_text = materialText
    data.reference_answer =
      payload.reference_answer === undefined
        ? asString(existingData.reference_answer, '')
        : asString(payload.reference_answer, '').trim()
    data.intent_note =
      payload.intent_note === undefined
        ? asString(existingData.intent_note, '')
        : asString(payload.intent_note, '').trim()
    data.rubric_id = bind.rubric_id || ''
    data.rubric_version = bind.version === undefined ? null : bind.version
    if (rubricChanged) data.rubric_bound_at = bind.rubric_id ? at : null
    data.updated_by = actor.uid
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })

  if (!patched.ok) {
    return fail(
      patched.reason === 'conflict' ? 'QUESTION_UPDATE_CONFLICT' : 'QUESTION_NOT_FOUND',
      patched.reason === 'conflict' ? '题目已被其他操作修改，请刷新后重试' : '题目不存在',
      { question_id: questionId, reason: patched.reason }
    )
  }

  await writeAudit(actor, 'question.update', {
    question_id: questionId,
    title: title,
    rubric_id: bind.rubric_id,
    rubric_version: bind.version,
    material_changed: materialText !== asString(existingData.material_text, ''),
    revision: Number(patched.row && patched.row.data && patched.row.data.revision) || null
  })

  return ok(project(patched.row))
}

/** question.list —— 题库列表；学员看不到参考答案与命题意图 */
async function handleQuestionList(payload) {
  const ctx = await resolveActor(payload)
  const limit = pickLimit(payload.limit, 100)
  const paperFilter = asString(payload.paper_id, '').trim()

  const rawRows = await query('questions', function (q) {
    if (paperFilter) {
      return q.eq('data->>paper_id', paperFilter).order('created_at', { ascending: false }).limit(limit)
    }
    return q.order('created_at', { ascending: false }).limit(limit)
  })
  // 软删除的题目不再出现在列表；清洗导入未就绪的草稿题只在「进入试卷」里展示修改
  const rows = rawRows.filter(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return d.is_deleted !== true && !draftIsPending(d)
  })

  // 统计需要「这道题发给了几个班、收到几份提交」，
  // 这些是列表页做取舍的依据（没发过的题 vs 已收 20 份的题，优先级完全不同）
  const stats = await buildQuestionStats()

  const items = (
    ctx.role === ROLES.STUDENT ? projectListForStudent(rows) : projectList(rows)
  ).map(function (item) {
    const key = asString(item._id, '')
    const s = stats[key] || { published_class_count: 0, submission_count: 0, pending_review_count: 0 }
    return Object.assign({}, item, s)
  })

  return ok({
    items: items,
    total: items.length,
    identity_kind: ctx.kind,
    can_see_reference: ctx.role !== ROLES.STUDENT
  })
}

/**
 * 汇总每题的发班数与提交数。
 *
 * 为什么在服务端算：前端若自己拉全部 submissions 再聚合，
 * 数据量一大就会卡；而且学员端也不该拿到全量提交。
 */
async function buildQuestionStats() {
  const stats = {}

  function bump(questionId, field, delta) {
    const key = asString(questionId, '')
    if (!key) return
    if (!stats[key]) {
      stats[key] = { published_class_count: 0, submission_count: 0, pending_review_count: 0 }
    }
    stats[key][field] += delta
  }

  const assignmentRows = await query('assignments', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  for (let i = 0; i < assignmentRows.length; i += 1) {
    const d = isPlainObject(assignmentRows[i].data) ? assignmentRows[i].data : {}
    bump(d.question_id, 'published_class_count', 1)
  }

  const submissionRows = await query('submissions', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  for (let i = 0; i < submissionRows.length; i += 1) {
    const d = isPlainObject(submissionRows[i].data) ? submissionRows[i].data : {}
    // 草稿不算「已提交」：学员还没交，统计进去会虚高
    if (asString(d.state, '') === SUBMISSION_STATE.DRAFT) continue
    bump(d.question_id, 'submission_count', 1)
    if (REVIEW_QUEUE_STATES.indexOf(asString(d.state, '')) !== -1) {
      bump(d.question_id, 'pending_review_count', 1)
    }
  }

  return stats
}

async function handleQuestionGet(payload) {
  const ctx = await resolveActor(payload)
  const questionId =
    asString(payload.question_id, '').trim() || asString(payload.question_record_id, '').trim()
  if (!questionId) return fail('BAD_ARGUMENT', '缺少 question_id')

  const row = await getById('questions', questionId)
  if (!row) return fail('QUESTION_NOT_FOUND', '题目不存在', { question_id: questionId })
  {
    const d = isPlainObject(row.data) ? row.data : {}
    if (d.is_deleted === true) return fail('QUESTION_NOT_FOUND', '题目已删除', { question_id: questionId })
  }

  const raw = project(row)
  const data = isPlainObject(row.data) ? row.data : {}
  const isStudent = ctx.role === ROLES.STUDENT
  if (isStudent && draftIsPending(data)) {
    return fail('QUESTION_NOT_FOUND', '题目不存在', { question_id: questionId })
  }

  // 绑定的采分点：老师需要看到规则全文，以便判断「题目与评分标准是否对得上」
  let rubric = null
  const rubricId = asString(data.rubric_id, '')
  const rubricVersion = data.rubric_version
  if (rubricId && rubricVersion !== undefined && rubricVersion !== null) {
    const rubricRow = await getById('rubrics', rubricId + '@v' + rubricVersion)
    if (rubricRow && !isPurgedRubricRow(rubricRow)) rubric = project(rubricRow)
  }

  // 所属试卷：给定资料在试卷上共享，题目详情展示试卷信息与给定资料入口
  let paper = null
  const paperId = asString(data.paper_id, '').trim()
  if (paperId) {
    const paperRow = await getById('papers', paperId)
    if (paperRow) paper = projectPaper(paperRow)
  }

  // 发布明细：这道题发给了哪些班、各收到几份提交
  let publications = []
  if (!isStudent) {
    const assignmentRows = await query('assignments', function (q) {
      return q.eq('data->>question_id', questionId).limit(MAX_LIMIT)
    }).catch(function () {
      return []
    })

    const classMap = await getManyByIds(
      'classes',
      assignmentRows.map(function (a) {
        const d = isPlainObject(a.data) ? a.data : {}
        return asString(d.class_id, '')
      })
    )

    const submissionRows = await query('submissions', function (q) {
      return q.eq('data->>question_id', questionId).limit(MAX_LIMIT)
    }).catch(function () {
      return []
    })

    const countByClass = {}
    for (let i = 0; i < submissionRows.length; i += 1) {
      const d = isPlainObject(submissionRows[i].data) ? submissionRows[i].data : {}
      if (asString(d.state, '') === SUBMISSION_STATE.DRAFT) continue
      const cid = asString(d.class_id, '')
      countByClass[cid] = (countByClass[cid] || 0) + 1
    }

    publications = assignmentRows.map(function (a) {
      const d = isPlainObject(a.data) ? a.data : {}
      const cid = asString(d.class_id, '')
      const classRow = classMap[cid] || null
      const cd = classRow && isPlainObject(classRow.data) ? classRow.data : {}
      return {
        assignment_id: a.id,
        class_id: cid,
        class_name: asString(cd.name, '') || cid.slice(0, 8),
        deadline: asString(d.deadline, ''),
        published_at: asString(d.published_at, '') || asString(a.created_at, ''),
        submission_count: countByClass[cid] || 0,
        rubric_version: d.rubric_version === undefined ? null : d.rubric_version
      }
    })
  }

  return ok({
    item: isStudent ? stripTeacherOnlyFields(raw) : raw,
    paper: paper,
    rubric: isStudent ? null : rubric,
    publications: publications,
    identity_kind: ctx.kind,
    can_see_reference: !isStudent
  })
}

async function handleAssignmentGet(payload) {
  const ctx = await resolveActor(payload)
  const assignmentId = asString(payload.assignment_id, '').trim()
  if (!assignmentId) return fail('BAD_ARGUMENT', '缺少 assignment_id')

  const row = await getById('assignments', assignmentId)
  if (!row) return fail('ASSIGNMENT_NOT_FOUND', '作业不存在', { assignment_id: assignmentId })

  const data = isPlainObject(row.data) ? row.data : {}
  const assignmentClassId = asString(data.class_id, '')

  // 学员只能看自己班级的作业
  if (ctx.role === ROLES.STUDENT) {
    const visible = await visibleClassIdsFor(ctx)
    if (!visible.classIds.length || visible.classIds.indexOf(assignmentClassId) === -1) {
      return fail('FORBIDDEN', '该作业不属于你的班级', {
        assignment_id: assignmentId,
        assignment_class_id: assignmentClassId,
        your_class_ids: visible.classIds
      })
    }
  }

  const questionId = asString(data.question_id, '')
  const questionRow = questionId ? await getById('questions', questionId) : null
  const qData = questionRow && isPlainObject(questionRow.data) ? questionRow.data : {}
  const paperId = asString(qData.paper_id, '').trim()
  const paperRow = paperId ? await getById('papers', paperId) : null

  const merged = mergeAssignmentWithQuestion(row, questionRow, ctx.role)
  applyPaperMaterial(merged, paperRow)

  return ok({
    item: merged,
    identity_kind: ctx.kind,
    can_see_reference: ctx.role !== ROLES.STUDENT
  })
}

/**
 * assignment.create —— 把一道题发布给一个班级。
 *
 * 这里只是「发布记录」，不存任何题目内容：题目内容在 questions 里。
 * 同一道题发给 N 个班 = 1 条 question + N 条 assignment，内容只存一份。
 *
 * 为什么要在发布时再存一份采分点版本快照（rubric_id / rubric_version / total_score）：
 * 题目上的采分点版本以后可能升级（v1 → v2），但已经发出去的作业必须继续按 v1 计分，
 * 否则历史提交的评分依据会被悄悄改掉。快照就是这条「不可变」的保险。
 */
async function handleAssignmentCreate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可发布作业', { caller_role: role || '(未登记)' })
  }

  // 按「试卷」维度整套发布：payload 传 paper_id（不传 question_id）→ 本卷全部正式题目一次发给该班
  const publishPaperId = asString(payload.paper_id, '').trim()
  if (publishPaperId && !asString(payload.question_id, '').trim() && !asString(payload.question_record_id, '').trim()) {
    return handlePaperAssignmentCreate(payload, actor, role, publishPaperId)
  }

  const questionId = asString(payload.question_id, '').trim() || asString(payload.question_record_id, '').trim()
  if (!questionId) {
    return fail('BAD_ARGUMENT', '缺少 question_id：作业是「把题发给班」，必须指定题目', {
      hint: '先在试卷库里建题，再发布给班级。'
    })
  }

  const questionRow = await getById('questions', questionId)
  if (!questionRow) {
    return fail('QUESTION_NOT_FOUND', '题目不存在，无法发布', { question_id: questionId })
  }
  if (isPlainObject(questionRow.data) && questionRow.data.is_deleted === true) {
    return fail('QUESTION_NOT_FOUND', '题目已删除（试卷在回收站），无法发布', { question_id: questionId })
  }

  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id（作业必须归属班级）')

  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)

  const classRow = await getById('classes', classId)
  if (!classRow) return fail('CLASS_NOT_FOUND', '班级不存在', { class_id: classId })

  const qData = isPlainObject(questionRow.data) ? questionRow.data : {}

  // 清洗导入未就绪的草稿题不能发布：必须先进入试卷修改并正式入库
  if (draftIsPending(qData)) {
    return fail('QUESTION_PENDING_IMPORT', '这道题还是清洗导入的待修改草稿，尚未正式入库，不能发布', {
      question_id: questionId,
      hint: '请先进入所属试卷，在「待修改题目」里补全并「保存并入库」，或由管理员「审核后直接写入」。'
    })
  }

  // 发布前必须已导入并绑定采分点：没有评分标准的题无法计分，不能发给学员
  const boundRubricId = asString(qData.rubric_id, '').trim()
  const boundRubricVersion = qData.rubric_version
  if (
    !boundRubricId ||
    boundRubricVersion === undefined ||
    boundRubricVersion === null ||
    boundRubricVersion === ''
  ) {
    return fail('RUBRIC_NOT_BOUND', '这道题还没有导入并绑定采分点，无法发布（否则无法计分）', {
      question_id: questionId,
      hint: '请先回到试卷详情，在该题后面「导入采分点」后再发布。'
    })
  }
  const boundRubricRow = await getById('rubrics', boundRubricId + '@v' + boundRubricVersion)
  if (!boundRubricRow || isPurgedRubricRow(boundRubricRow)) {
    return fail('RUBRIC_NOT_FOUND', '题目绑定的采分点版本不存在，无法发布', {
      question_id: questionId,
      rubric_id: boundRubricId,
      rubric_version: boundRubricVersion
    })
  }

  // 重复发布检查：同一道题发给同一个班只应有一条有效记录，否则学员会看到两条一样的作业
  const existing = await query('assignments', function (q) {
    return q.eq('data->>class_id', classId).limit(MAX_LIMIT)
  })
  const duplicated = existing.find(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return asString(d.question_id, '') === questionId
  })
  if (duplicated) {
    return fail('ASSIGNMENT_ALREADY_PUBLISHED', '这道题已经发布给该班级', {
      assignment_id: duplicated.id,
      question_id: questionId,
      class_id: classId,
      hint: '如需重新发布，请先在下方的发布记录里撤销，或等旧记录删除后再发。'
    })
  }

  const deadlineRaw = asString(payload.deadline, '').trim()
  let deadline = ''
  if (deadlineRaw) {
    const parsed = Date.parse(deadlineRaw)
    if (!Number.isFinite(parsed)) {
      return fail('BAD_ARGUMENT', '截止时间格式不合法', { deadline: deadlineRaw })
    }
    deadline = new Date(parsed).toISOString()
  }

  const at = nowIso()
  const record = await insertRow('assignments', actor.uid, {
    question_id: questionId,
    paper_id: asString(qData.paper_id, '') || null,
    class_id: classId,
    teacher_uid: actor.uid,
    // 版本快照：日后题目改绑新版本，已发布的作业仍按当时版本计分
    rubric_id: asString(qData.rubric_id, '') || null,
    rubric_version: qData.rubric_version === undefined ? null : qData.rubric_version,
    total_score: toScore(qData.total_score),
    question_type: asString(qData.question_type, '') || 'summary',
    title: asString(qData.title, ''),
    deadline: deadline,
    published_at: at,
    state: 'published',
    created_at: at
  })

  await writeAudit(actor, 'assignment.create', {
    assignment_id: record.id,
    question_id: questionId,
    paper_id: asString(qData.paper_id, '') || null,
    class_id: classId,
    rubric_id: asString(qData.rubric_id, ''),
    rubric_version: qData.rubric_version === undefined ? null : qData.rubric_version
  })

  return ok(project(record))
}

/**
 * 按「试卷」维度整套发布：把本卷全部正式题目一次发给同一个班级。
 *
 * 约束：
 * - 待修改草稿题（pending_import）尚未入库：整套不可发布，先提示补全；
 * - 任一题未绑定采分点或绑定版本缺失：整套不可发布（先整体校验，避免只发一半）；
 * - 已发给该班的题目跳过；全部已发则报 ASSIGNMENT_ALREADY_PUBLISHED。
 * 每道题仍各写一条 assignments（保持「题是一等对象」与既有提交/批改链路不变）。
 */
async function handlePaperAssignmentCreate(payload, actor, role, paperId) {
  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id（作业必须归属班级）')

  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)

  const classRow = await getById('classes', classId)
  if (!classRow) return fail('CLASS_NOT_FOUND', '班级不存在', { class_id: classId })
  const classData = isPlainObject(classRow.data) ? classRow.data : {}

  const paperRow = await getById('papers', paperId)
  if (!paperRow || (isPlainObject(paperRow.data) && paperRow.data.is_deleted === true)) {
    return fail('PAPER_NOT_FOUND', '试卷不存在或已删除，无法发布', { paper_id: paperId })
  }
  const paperData = isPlainObject(paperRow.data) ? paperRow.data : {}

  const rawQuestions = await query('questions', function (q) {
    return q.eq('data->>paper_id', paperId).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  const liveQuestions = rawQuestions.filter(function (row) {
    const d = isPlainObject(row && row.data) ? row.data : {}
    return d.is_deleted !== true
  })
  const pendingQuestions = liveQuestions.filter(function (row) {
    return draftIsPending(row.data)
  })
  if (pendingQuestions.length > 0) {
    return fail(
      'PAPER_PENDING_QUESTIONS',
      '本卷还有 ' + pendingQuestions.length + ' 道待修改草稿题尚未入库，补全后才能整套发布',
      {
        paper_id: paperId,
        pending_count: pendingQuestions.length,
        pending_question_ids: pendingQuestions.map(function (row) { return row.id }),
        pending_question_nos: pendingQuestions.map(function (row) {
          return asString(row.data && row.data.question_no, '')
        }),
        hint: '请先进入试卷详情，在「待修改题目」里补全并「保存并入库」后再整套发布。'
      }
    )
  }
  const formalQuestions = liveQuestions
  if (formalQuestions.length === 0) {
    return fail('PAPER_EMPTY', '本卷还没有正式入库的题目，无法发布', { paper_id: paperId })
  }

  // 整套发布前一次性校验所有题的采分点绑定与版本存在性
  const rubricProblems = []
  for (let i = 0; i < formalQuestions.length; i += 1) {
    const row = formalQuestions[i]
    const d = isPlainObject(row.data) ? row.data : {}
    const rid = asString(d.rubric_id, '').trim()
    const rv = d.rubric_version
    if (!rid || rv === undefined || rv === null || rv === '') {
      rubricProblems.push({
        question_id: row.id,
        question_no: asString(d.question_no, ''),
        reason: 'RUBRIC_NOT_BOUND'
      })
      continue
    }
    const rubricRow = await getById('rubrics', rid + '@v' + rv)
    if (!rubricRow || isPurgedRubricRow(rubricRow)) {
      rubricProblems.push({
        question_id: row.id,
        question_no: asString(d.question_no, ''),
        reason: 'RUBRIC_NOT_FOUND',
        rubric_id: rid,
        rubric_version: rv
      })
    }
  }
  if (rubricProblems.length > 0) {
    return fail(
      'PAPER_NOT_READY',
      '本卷还有 ' + rubricProblems.length + ' 道题未就绪（未绑定或缺失采分点），无法整套发布',
      {
        paper_id: paperId,
        problems: rubricProblems,
        hint: '请先回到试卷详情，为这些题目导入采分点后再整套发布。'
      }
    )
  }

  let deadline = ''
  const deadlineRaw = asString(payload.deadline, '').trim()
  if (deadlineRaw) {
    const parsed = Date.parse(deadlineRaw)
    if (!Number.isFinite(parsed)) {
      return fail('BAD_ARGUMENT', '截止时间格式不合法', { deadline: deadlineRaw })
    }
    deadline = new Date(parsed).toISOString()
  }

  const ordered = sortQuestionsByNo(formalQuestions)
  const existing = await query('assignments', function (q) {
    return q.eq('data->>class_id', classId).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  const existingByQid = {}
  existing.forEach(function (row) {
    const d = isPlainObject(row && row.data) ? row.data : {}
    const qid = asString(d.question_id, '')
    if (qid && !existingByQid[qid]) existingByQid[qid] = row
  })

  const toCreate = ordered.filter(function (row) { return !existingByQid[row.id] })
  const skipped = ordered
    .filter(function (row) { return Boolean(existingByQid[row.id]) })
    .map(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return {
        question_id: row.id,
        question_no: asString(d.question_no, ''),
        assignment_id: existingByQid[row.id].id
      }
    })
  if (toCreate.length === 0) {
    return fail('ASSIGNMENT_ALREADY_PUBLISHED', '本卷所有题目都已经发布给该班级', {
      paper_id: paperId,
      class_id: classId,
      assignment_ids: skipped.map(function (item) { return item.assignment_id })
    })
  }

  const at = nowIso()
  const created = []
  for (let i = 0; i < toCreate.length; i += 1) {
    const row = toCreate[i]
    const d = isPlainObject(row.data) ? row.data : {}
    try {
      const record = await insertRow('assignments', actor.uid, {
        question_id: row.id,
        paper_id: paperId,
        class_id: classId,
        teacher_uid: actor.uid,
        rubric_id: asString(d.rubric_id, '') || null,
        rubric_version: d.rubric_version === undefined ? null : d.rubric_version,
        total_score: toScore(d.total_score),
        question_type: asString(d.question_type, '') || 'summary',
        title: asString(d.title, ''),
        deadline: deadline,
        published_at: at,
        state: 'published',
        created_at: at
      })
      created.push(project(record))
    } catch (error) {
      return fail(
        'ASSIGNMENT_CREATE_FAILED',
        '整套发布中途失败：已发布 ' + created.length + ' 题，其余未发布，请核对后重试（已发布题目会自动跳过）',
        {
          paper_id: paperId,
          class_id: classId,
          created_count: created.length,
          created_assignment_ids: created.map(function (item) { return item.id }),
          failed_question_id: row.id,
          reason: (error && error.message) || String(error)
        }
      )
    }
  }

  await writeAudit(actor, 'assignment.paper.publish', {
    paper_id: paperId,
    paper_title: asString(paperData.title, ''),
    class_id: classId,
    created_count: created.length,
    created_assignment_ids: created.map(function (item) { return item.id }),
    skipped_count: skipped.length,
    skipped_question_ids: skipped.map(function (item) { return item.question_id }),
    deadline: deadline
  })

  return ok({
    paper_id: paperId,
    paper_title: asString(paperData.title, ''),
    class_id: classId,
    class_name: asString(classData.name || classData.title, ''),
    created_count: created.length,
    skipped_count: skipped.length,
    assignments: created,
    skipped: skipped
  })
}

/* ========================================================================== */
/* assignment.list                                                            */
/* ========================================================================== */

/**
 * 把「发布记录」与「题」合并成前端可直接渲染的一条作业。
 *
 * 因为 assignment 只是指针，不含题干，所以列表必须 join questions，
 * 否则学员端拿到的作业只有标题、没有题目内容。
 */
function mergeAssignmentWithQuestion(assignmentRow, questionRow, role) {
  const aData = isPlainObject(assignmentRow.data) ? assignmentRow.data : {}
  const qData = questionRow && isPlainObject(questionRow.data) ? questionRow.data : {}

  const merged = Object.assign({}, qData, {
    // 题目层字段在前，发布层字段覆盖同名字段
    _id: assignmentRow.id,
    id: assignmentRow.id,
    assignment_id: assignmentRow.id,
    question_record_id: questionRow ? questionRow.id : '',
    question_id: asString(aData.question_id, ''),
    paper_id: asString(aData.paper_id, '') || asString(qData.paper_id, ''),
    class_id: asString(aData.class_id, ''),
    deadline: asString(aData.deadline, ''),
    published_at: asString(aData.published_at, ''),
    assignment_state: asString(aData.state, 'published'),
    // 版本快照优先于题目当前值：历史依据不可被后续改题影响
    rubric_id: asString(aData.rubric_id, '') || asString(qData.rubric_id, ''),
    rubric_version:
      aData.rubric_version === undefined || aData.rubric_version === null
        ? qData.rubric_version
        : aData.rubric_version,
    total_score: toScore(aData.total_score) === null ? toScore(qData.total_score) : toScore(aData.total_score),
    // 题目标题优先；发布时若记了标题则用它兜底
    title: asString(qData.title, '') || asString(aData.title, ''),
    question_missing: !questionRow,
    created_at: assignmentRow.created_at,
    updated_at: assignmentRow.updated_at
  })

  return role === ROLES.STUDENT ? stripTeacherOnlyFields(merged) : merged
}

async function handleAssignmentList(payload) {
  // 双身份：学员用自建 token，员工用平台身份
  const ctx = await resolveActor(payload)
  const role = ctx.role
  const limit = pickLimit(payload.limit, 50)

  const visible = await visibleClassIdsFor(ctx)
  const classIds = visible.classIds
  const scopeEnforced = visible.enforced
  const scopeNote = visible.note

  if (role === ROLES.STUDENT && !scopeEnforced) {
    return ok({
      items: [],
      total: 0,
      scope_enforced: true,
      scope_note: scopeNote,
      role: role,
      identity_kind: ctx.kind
    })
  }

  const rows = await query('assignments', function (q) {
    return q.order('created_at', { ascending: false }).limit(limit)
  })

  const filtered = classIds.length
    ? rows.filter(function (row) {
        const data = isPlainObject(row.data) ? row.data : {}
        return classIds.indexOf(asString(data.class_id, '')) !== -1
      })
    : rows

  // join 题目：assignment 只是指针，题干在 questions 里
  const questionIds = filtered.map(function (row) {
    const data = isPlainObject(row.data) ? row.data : {}
    return asString(data.question_id, '')
  })
  const questionMap = await getManyByIds('questions', questionIds)

  // 题目归属试卷时，给定资料在试卷上（共享），这里批量取回补到作业上
  const paperIds = []
  for (const qid of Object.keys(questionMap)) {
    const qd = isPlainObject(questionMap[qid].data) ? questionMap[qid].data : {}
    const pid = asString(qd.paper_id, '').trim()
    if (pid && paperIds.indexOf(pid) === -1) paperIds.push(pid)
  }
  const paperMap = paperIds.length ? await getManyByIds('papers', paperIds) : {}

  const items = filtered.map(function (row) {
    const data = isPlainObject(row.data) ? row.data : {}
    const questionRow = questionMap[asString(data.question_id, '')] || null
    const merged = mergeAssignmentWithQuestion(row, questionRow, role)
    const qd = questionRow && isPlainObject(questionRow.data) ? questionRow.data : {}
    return applyPaperMaterial(merged, paperMap[asString(qd.paper_id, '')] || null)
  })

  return ok({
    items: items,
    total: items.length,
    scope_enforced: scopeEnforced,
    scope_note: scopeNote,
    role: role,
    identity_kind: ctx.kind
  })
}

/* ========================================================================== */
/* submission.list / submission.get                                           */
/* ========================================================================== */

/**
 * 给提交记录补全可读信息（学员 / 班级 / 试卷 / 题号 / 题目标题 / 采分点）：
 * 数据量变大后只显示「未命名作业 + sub_xxx」无法分辨是谁、哪道题，列表按此生成标签。
 * 只做关联读取，不修改任何提交字段。
 */
async function enrichSubmissionItems(items) {
  const list = asArray(items).filter(function (item) { return isPlainObject(item) })
  if (!list.length) return list

  const questionIds = []
  const classIds = []
  list.forEach(function (item) {
    const qid = asString(item.question_id, '').trim()
    if (qid) questionIds.push(qid)
    const cid = asString(item.class_id, '').trim()
    if (cid) classIds.push(cid)
  })
  const questionMap = await getManyByIds('questions', questionIds)
  const classMap = await getManyByIds('classes', classIds)

  const paperIds = []
  Object.keys(questionMap).forEach(function (qid) {
    const qRow = questionMap[qid]
    const qd = isPlainObject(qRow && qRow.data) ? qRow.data : {}
    const pid = asString(qd.paper_id, '').trim()
    if (pid) paperIds.push(pid)
  })
  list.forEach(function (item) {
    const pid = asString(item.paper_id, '').trim()
    if (pid) paperIds.push(pid)
  })
  const paperMap = await getManyByIds('papers', paperIds)
  const rubricKeys = []
  list.forEach(function (item) {
    const rid = asString(item.rubric_id, '').trim()
    const rv = item.rubric_version
    if (rid && rv !== undefined && rv !== null && rv !== '') rubricKeys.push(rid + '@v' + rv)
  })
  const rubricMap = await getManyByIds('rubrics', rubricKeys)

  return list.map(function (item) {
    const out = Object.assign({}, item)
    const qid = asString(out.question_id, '').trim()
    const qRow = qid ? questionMap[qid] : null
    const qd = isPlainObject(qRow && qRow.data) ? qRow.data : {}
    const cid = asString(out.class_id, '').trim()
    const cRow = cid ? classMap[cid] : null
    const cd = isPlainObject(cRow && cRow.data) ? cRow.data : {}
    const pid = asString(out.paper_id, '').trim() || asString(qd.paper_id, '').trim()
    const pRow = pid ? paperMap[pid] : null
    const pd = isPlainObject(pRow && pRow.data) ? pRow.data : {}
    const rid = asString(out.rubric_id, '').trim()
    const rv = out.rubric_version
    const rubricKey = rid && rv !== undefined && rv !== null && rv !== '' ? rid + '@v' + rv : ''
    const rubricRow = rubricKey ? rubricMap[rubricKey] : null
    const rd = isPlainObject(rubricRow && rubricRow.data) ? rubricRow.data : {}

    out.student_name = asString(out.student_name, '').trim() || '未知学员'
    out.student_no = asString(out.student_no, '').trim()
    out.class_name = asString(cd.name || cd.title, '') || asString(out.class_name, '').trim()
    out.question_no = asString(qd.question_no, '').trim()
    out.question_title = asString(qd.title, '').trim()
    out.question_type = asString(qd.question_type, '').trim() || asString(out.question_type, '').trim()
    out.paper_id = pid
    out.paper_title = asString(pd.title, '').trim()
    out.rubric_key = rubricKey
    out.rubric_title = asString(rd.title, '').trim()
    out.rubric_total_score = toScore(rd.total_score)
    out.rubric_rule_count = Array.isArray(rd.rules) ? rd.rules.length : null
    const parts = []
    if (out.paper_title) parts.push(out.paper_title)
    if (out.question_no) parts.push(out.question_no)
    if (out.question_title) parts.push(out.question_title)
    out.assignment_title = parts.join(' · ') || asString(out.assignment_title, '') || '未命名作业'
    return out
  })
}

async function handleSubmissionList(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor
  const role = ctx.role
  const scope = asString(payload.scope, '').trim()
  const limit = pickLimit(payload.limit, 50)

  const rawState = payload.state
  const requested = Array.isArray(rawState)
    ? rawState.map(function (item) {
        return asString(item, '').trim()
      })
    : rawState
      ? [asString(rawState, '').trim()]
      : []

  for (let i = 0; i < requested.length; i += 1) {
    if (requested[i] && STATES.indexOf(requested[i]) === -1) {
      return fail('BAD_ARGUMENT', '状态筛选值不合法', {
        state: requested[i],
        states: STATES.slice()
      })
    }
  }

  let states = requested.filter(Boolean)
  if (scope === 'review_queue' && states.length === 0) {
    states = REVIEW_QUEUE_STATES.slice()
  }

  let scopeEnforced = false
  let scopeNote = ''

  if (scope === 'mine') {
    scopeEnforced = true
    scopeNote = '按当前登录身份过滤'
  } else if (scope === 'review_queue') {
    if (role === ROLES.STUDENT) {
      return fail('FORBIDDEN', '学员不能访问审核队列')
    }
    scopeNote = '审核队列：待审核 + 待人工批改'
  } else if (role === ROLES.STUDENT) {
    // 学员未显式指定 scope 时也必须收敛到本人数据，不能返回全量
    scopeEnforced = true
    scopeNote = '学员按当前登录身份过滤（默认）'
  } else {
    scopeNote = '未指定 scope，按角色全量返回（非安全拦截）'
  }

  if (scope === 'review_queue' && role === ROLES.TEACHER) {
    const classIds = await loadScopedClassIds('teacher_scopes', actor.uid)
    if (classIds.length > 0) {
      scopeEnforced = true
      scopeNote = '按 teacher_scopes 内的班级过滤'
    }
  }

  const rows = await query('submissions', function (q) {
    return q.order('updated_at', { ascending: false }).limit(limit)
  })

  let filtered = rows
  if (scope === 'mine' || (role === ROLES.STUDENT && scope !== 'review_queue')) {
    filtered = filtered.filter(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      return asString(data.student_uid, '') === actor.uid
    })
  } else if (role === ROLES.TEACHER && scopeEnforced) {
    // 老师配置了 teacher_scopes：实际按范围班级过滤，而不是只在返回里声称已过滤
    const scoped = await loadScopedClassIds('teacher_scopes', actor.uid)
    filtered = filtered.filter(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      return scoped.indexOf(asString(data.class_id, '').trim()) !== -1
    })
  }
  if (states.length) {
    filtered = filtered.filter(function (row) {
      return states.indexOf(stateOf(row)) !== -1
    })
  }
  // 可选按学员筛选（AI 初批工作台支持按学生维度选提交；不传则保持原有行为）
  const filterStudentUid = asString(payload.student_uid, '').trim()
  if (filterStudentUid) {
    filtered = filtered.filter(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      return asString(data.student_uid, '') === filterStudentUid
    })
  }

  const items = await enrichSubmissionItems(projectList(filtered))

  return ok({
    items: items,
    total: items.length,
    states: states,
    scope: scope || 'all',
    role: role,
    scope_enforced: scopeEnforced,
    scope_note: scopeNote
  })
}

async function handleSubmissionGet(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor
  const submissionId = asString(payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const submission = await getById('submissions', submissionId)
  if (!submission) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const data = isPlainObject(submission.data) ? submission.data : {}
  const studentUid = asString(data.student_uid, '')
  const role = ctx.role

  // 学员只能看自己的；老师/管理员可看（班级范围由列表接口收敛）
  if (role === ROLES.STUDENT && studentUid && studentUid !== actor.uid) {
    return fail('FORBIDDEN', '无权查看该提交', {
      submission_id: submissionId,
      identity_kind: ctx.kind
    })
  }

  const pages = await query('submission_pages', function (q) {
    return q.eq('data->>submission_id', submissionId).order('data->>page_no', { ascending: true })
  }).catch(function () {
    return []
  })

  const reviews = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  }).catch(function () {
    return []
  })

  const decorated = await enrichSubmissionItems([project(submission)])

  return ok({
    submission: decorated[0] || project(submission),
    pages: projectList(pages),
    review: reviews.length ? project(reviews[0]) : null
  })
}

/**
 * 老师/管理员修正学员提交的作答文本（AI 初批前）。
 *
 * 为什么需要：学员拍照上传手写作答，浏览器 OCR 识别可能有误差；
 * 老师应在 AI 初批前对照作答图片核对并按需修正转录文字。
 * 限制：已有 AI 初批快照（ai_snapshot）时不可再改，避免评分依据与存档不一致。
 */
async function handleSubmissionAnswerSet(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const submissionId = asString(payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  const answerText = asString(payload.answer_text, '').trim()
  if (answerText.length > AI_MAX_ANSWER_CHARS) {
    return fail('ANSWER_TOO_LONG', '作答文本超出单次批改上限', {
      length: answerText.length,
      max: AI_MAX_ANSWER_CHARS
    })
  }

  const submission = await getById('submissions', submissionId)
  if (!submission) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }
  const existingReviews = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  }).catch(function () {
    return []
  })
  const existingReview = existingReviews.length ? existingReviews[0] : null
  const reviewData = isPlainObject(existingReview && existingReview.data) ? existingReview.data : {}
  if (isPlainObject(reviewData.ai_snapshot) && reviewData.ai_snapshot.created_at) {
    return fail('AI_SNAPSHOT_FROZEN', '该提交已有 AI 初批快照，不能再改用作答文本', {
      submission_id: submissionId,
      existing_created_at: reviewData.ai_snapshot.created_at
    })
  }

  const at = nowIso()
  const patched = await patchData('submissions', submissionId, function (data) {
    data.answer_text = answerText
    data.answer_length = answerText.length
    data.answer_source = 'teacher_edit'
    data.answer_updated_at = at
    data.answer_updated_by = actor.uid
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })
  if (!patched.ok) {
    return fail('ANSWER_SAVE_FAILED', '作答文本保存失败，请重试', {
      submission_id: submissionId,
      reason: patched.reason
    })
  }

  await writeAudit(actor, 'submission.answer.set', {
    submission_id: submissionId,
    answer_length: answerText.length
  })

  return ok({
    submission_id: submissionId,
    answer_text: answerText,
    answer_length: answerText.length,
    saved_at: at
  })
}

/**
 * 基于旧提交新建「更正版本」并重新进入待初批。
 *
 * 为什么需要：AI 初批快照只读（铁律：历史基线不可覆盖，保证审计与老师确认可追溯）。
 * 需要重跑 AI 初批时，不覆盖旧快照，而是克隆一份新的提交（同一学员、题目、采分点快照
 * 与作答文字/作答图片），走状态机 draft → queued_initial，之后在 AI 初批页对新提交运行。
 *
 * 权限：管理员/老师可操作；学员只能更正自己的提交。
 */
async function handleSubmissionRevise(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor
  const oldId = asString(payload.submission_id, '').trim()
  if (!oldId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const old = await getById('submissions', oldId)
  if (!old) return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: oldId })
  const oldData = isPlainObject(old.data) ? old.data : {}
  const ownerStudentUid = asString(oldData.student_uid, '')
  if (ctx.kind === 'student' && ownerStudentUid !== actor.uid) {
    return fail('FORBIDDEN', '只能更正自己的提交', { submission_id: oldId })
  }

  const newSubmissionId = 'sub_' + crypto.randomBytes(12).toString('hex')
  const at = nowIso()

  // 统计旧提交版本号：同一学员同一作业已有版本 +1
  const siblings = await query('submissions', function (q) {
    const base = q.eq('data->>assignment_id', asString(oldData.assignment_id, ''))
    return base.eq('data->>student_uid', ownerStudentUid).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  let maxVersion = 1
  siblings.forEach(function (row) {
    const d = isPlainObject(row && row.data) ? row.data : {}
    const num = Number(d.version_no)
    if (Number.isFinite(num) && num > maxVersion) maxVersion = num
  })

  const clonedData = {
    assignment_id: asString(oldData.assignment_id, '') || null,
    question_id: asString(oldData.question_id, '') || null,
    student_uid: ownerStudentUid,
    student_name: asString(oldData.student_name, ''),
    student_no: asString(oldData.student_no, ''),
    identity_kind: asString(oldData.identity_kind, 'student') || 'student',
    class_id: asString(oldData.class_id, ''),
    rubric_id: asString(oldData.rubric_id, '') || null,
    rubric_version:
      oldData.rubric_version === undefined || oldData.rubric_version === null
        ? null
        : oldData.rubric_version,
    state: SUBMISSION_STATE.DRAFT,
    max_score: toScore(oldData.max_score),
    final_score: null,
    answer_text: asString(oldData.answer_text, ''),
    answer_length: asString(oldData.answer_text, '').length,
    answer_source: 'revised_copy',
    parent_submission_id: oldId,
    version_no: maxVersion + 1,
    page_count: 0
  }

  const created = await insertRow('submissions', ownerStudentUid || actor.uid, clonedData, newSubmissionId)
  if (!created) {
    return fail('SUBMISSION_REVISE_FAILED', '新建更正版本失败，请重试', { submission_id: oldId })
  }

  // 克隆作答图片页（保留原图与 OCR 文本；新页归属于新提交）
  const oldPages = await query('submission_pages', function (q) {
    return q.eq('data->>submission_id', oldId).order('data->>page_no', { ascending: true }).limit(20)
  }).catch(function () {
    return []
  })
  let copiedPages = 0
  for (let i = 0; i < oldPages.length; i += 1) {
    const row = oldPages[i]
    const pd = isPlainObject(row && row.data) ? row.data : {}
    if (!pd.image_data) continue
    const pageId = 'sp_' + crypto.randomBytes(12).toString('hex')
    try {
      await insertRow(
        'submission_pages',
        ownerStudentUid || actor.uid,
        Object.assign({}, pd, {
          submission_id: newSubmissionId,
          cloned_from_page_id: row.id
        }),
        pageId
      )
      copiedPages += 1
    } catch (error) {
      return fail('SUBMISSION_REVISE_FAILED', '复制作答图片失败，请重试', {
        submission_id: oldId,
        page_id: row.id
      })
    }
  }
  if (copiedPages > 0) {
    await patchData('submissions', newSubmissionId, function (data) {
      data.page_count = copiedPages
      return data
    }).catch(function () {
      return null
    })
  }

  await insertRow('submission_events', actor.uid, {
    submission_id: newSubmissionId,
    type: 'created',
    from: '',
    to: SUBMISSION_STATE.DRAFT,
    actor_uid: actor.uid,
    actor_source: 'gateway',
    reason: '基于提交 ' + oldId + ' 新建更正版本',
    parent_submission_id: oldId,
    created_at: at
  }).catch(function () {
    return null
  })

  // 走同一状态机进入待初批（不跳步），之后由 AI 初批页运行
  const fresh = await getById('submissions', newSubmissionId)
  const transitionResult = await applyTransition(
    fresh,
    SUBMISSION_STATE.QUEUED_INITIAL,
    '更正版本提交，等待 AI 初批',
    actor
  )

  await writeAudit(actor, 'submission.revise', {
    parent_submission_id: oldId,
    submission_id: newSubmissionId,
    version_no: maxVersion + 1,
    copied_pages: copiedPages
  })

  return ok({
    submission_id: newSubmissionId,
    parent_submission_id: oldId,
    version_no: maxVersion + 1,
    copied_pages: copiedPages,
    transition: transitionResult,
    note: '已新建更正版本并进入待初批；旧提交的 AI 快照保持只读。'
  })
}

/* ========================================================================== */
/* report.paper.get —— 标准化报告原始数据包（只读，不在服务端算分）             */
/* ========================================================================== */

function reportQuestionSortKey(row) {
  const data = isPlainObject(row && row.data) ? row.data : {}
  return paperQuestionNumber(data.question_no)
}

/**
 * 取一份「套卷报告」所需的原始数据：锚点提交 -> 所属题目 -> 同卷全部题目 ->
 * 该学员每道题最新非草稿提交 -> 该提交的复核快照/作答页/采分点快照。
 *
 * 报告文本与分数由前端/纯逻辑层按固定模板从「老师确认快照」拼装：
 * 这里只负责按权限取数，绝不把未确认的题目伪装成已确认，也不偷偷算分。
 */
async function handleReportPaperGet(payload) {
  const ctx = await resolveActor(payload)
  const actor = ctx.actor
  const role = ctx.role
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER && role !== ROLES.STUDENT) {
    return fail('FORBIDDEN', '当前角色无权查看报告', { caller_role: role || '(未登记)' })
  }

  const anchorId = asString(payload.submission_id, '').trim()
  if (!anchorId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  // 报告维度：paper=整卷（默认，需整卷各题均已确认）；question=单题（仅需本题老师确认）
  const reportScope = asString(payload.scope, '').trim() === 'question' ? 'question' : 'paper'
  const anchor = await getById('submissions', anchorId)
  if (!anchor) return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: anchorId })
  const anchorData = isPlainObject(anchor.data) ? anchor.data : {}
  const isStudentView = ctx.kind === 'student' || role === ROLES.STUDENT
  if (isStudentView && asString(anchorData.student_uid, '') !== actor.uid) {
    return fail('FORBIDDEN', '无权查看该提交的报告', { submission_id: anchorId })
  }

  const anchorQid = asString(anchorData.question_id, '').trim()
  const anchorQuestion = anchorQid ? await getById('questions', anchorQid) : null
  if (!anchorQuestion) {
    return fail('QUESTION_NOT_FOUND', '提交未关联题目，无法生成试卷报告', { submission_id: anchorId })
  }
  const anchorQuestionData = isPlainObject(anchorQuestion.data) ? anchorQuestion.data : {}
  const paperId = asString(anchorQuestionData.paper_id, '').trim()

  let questionRows = []
  if (reportScope === 'question') {
    // 单题报告：只聚合当前提交对应的这道题（不要求整卷其它题已提交/已确认）
    questionRows = [anchorQuestion]
  } else if (paperId) {
    questionRows = await query('questions', function (q) {
      return q.eq('data->>paper_id', paperId).limit(MAX_LIMIT)
    }).catch(function () {
      return []
    })
    questionRows = questionRows.filter(function (row) {
      if (!row || row.id === anchorQuestion.id) return true
      const d = isPlainObject(row.data) ? row.data : {}
      return d.is_deleted !== true
    })
  } else {
    questionRows = [anchorQuestion]
  }
  if (!questionRows.some(function (row) { return row && row.id === anchorQuestion.id })) {
    questionRows.push(anchorQuestion)
  }
  questionRows.sort(function (a, b) {
    const na = reportQuestionSortKey(a)
    const nb = reportQuestionSortKey(b)
    if (na !== nb) return na - nb
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''))
  })

  let paperRow = null
  if (paperId) {
    paperRow = await getById('papers', paperId).catch(function () {
      return null
    })
  }

  const studentUid = asString(anchorData.student_uid, '').trim()
  const classId = asString(anchorData.class_id, '').trim()
  const mySubmissions = studentUid
    ? await query('submissions', function (q) {
        return q.eq('data->>student_uid', studentUid).order('updated_at', { ascending: false }).limit(MAX_LIMIT)
      }).catch(function () {
        return []
      })
    : []

  const items = []
  const missing = []
  for (let i = 0; i < questionRows.length; i += 1) {
    const qRow = questionRows[i]
    const qData = isPlainObject(qRow.data) ? qRow.data : {}
    const qNo = asString(qData.question_no, '').trim()
    const candidates = mySubmissions.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      if (asString(d.question_id, '') !== String(qRow.id)) return false
      if (classId && asString(d.class_id, '') && asString(d.class_id, '') !== classId) return false
      return asString(d.state, '') !== SUBMISSION_STATE.DRAFT
    })
    let chosen = candidates.length ? candidates[0] : null
    if (!chosen && String(qRow.id) === String(anchorQuestion.id)) chosen = anchor

    const item = {
      question: project(qRow),
      question_no: qNo,
      submission: null,
      pages: [],
      review: null,
      rubric: null
    }

    if (!chosen) {
      const entry = { question_id: qRow.id, question_no: qNo, reason: 'NO_SUBMISSION' }
      missing.push(entry)
      item.missing_reason = entry.reason
      if (isStudentView) delete item.question.reference_answer
      items.push(item)
      continue
    }

    const chosenData = isPlainObject(chosen.data) ? chosen.data : {}
    item.submission = project(chosen)
    const pageRows = await query('submission_pages', function (q) {
      return q.eq('data->>submission_id', chosen.id).order('data->>page_no', { ascending: true }).limit(20)
    }).catch(function () {
      return []
    })
    item.pages = projectList(pageRows)

    const reviewRows = await query('reviews', function (q) {
      return q.eq('data->>submission_id', chosen.id).order('created_at', { ascending: false }).limit(1)
    }).catch(function () {
      return []
    })
    const reviewRaw = reviewRows.length ? project(reviewRows[0]) : null
    if (reviewRaw) {
      const teacherSnap = isPlainObject(reviewRaw.teacher_snapshot) ? reviewRaw.teacher_snapshot : null
      if (isStudentView) {
        item.review = {
          _id: reviewRaw._id,
          id: reviewRaw.id,
          submission_id: chosen.id,
          ai_snapshot: reviewRaw.ai_snapshot || null,
          teacher_snapshot: teacherSnap,
          final_score: reviewRaw.final_score !== undefined ? reviewRaw.final_score : (teacherSnap && teacherSnap.final_score),
          max_score: reviewRaw.max_score !== undefined ? reviewRaw.max_score : (teacherSnap && teacherSnap.max_score),
          saved_at: reviewRaw.saved_at || null
        }
      } else {
        item.review = reviewRaw
      }
    }

    const rubricId = asString(chosenData.rubric_id, '').trim()
    const rubricVersionRaw = chosenData.rubric_version
    const rubricVersion =
      rubricVersionRaw === undefined || rubricVersionRaw === null || rubricVersionRaw === ''
        ? null
        : Number(rubricVersionRaw)
    if (rubricId && Number.isInteger(rubricVersion) && rubricVersion >= 1) {
      const rubricRow = await getById('rubrics', rubricId + '@v' + rubricVersion).catch(function () {
        return null
      })
      if (rubricRow && !isPurgedRubricRow(rubricRow)) item.rubric = project(rubricRow)
    }

    const teacherSnap = isPlainObject(item.review && item.review.teacher_snapshot)
      ? item.review.teacher_snapshot
      : null
    const confirmed = Boolean(teacherSnap && Array.isArray(teacherSnap.rules) && teacherSnap.rules.length > 0)
    if (!confirmed) {
      const entry = { question_id: qRow.id, question_no: qNo, reason: 'NOT_TEACHER_CONFIRMED' }
      missing.push(entry)
      item.missing_reason = entry.reason
    }

    // 学员视图：未确认提交不下发参考答案；确认后报告需要参考答案
    if (isStudentView && !confirmed) {
      delete item.question.reference_answer
    }
    items.push(item)
  }

  return ok({
    bundle_version: 1,
    template_version: 1,
    anchor_submission_id: anchorId,
    scope: reportScope,
    anchor_question_id: anchorQid,
    anchor_question_no: asString(anchorQuestionData.question_no, ''),
    paper: {
      paper_id: paperId,
      title: paperRow && isPlainObject(paperRow.data) ? asString(paperRow.data.title, '') : '',
      total_score: paperRow && isPlainObject(paperRow.data) ? toScore(paperRow.data.total_score) : null
    },
    student: {
      name: asString(anchorData.student_name, ''),
      student_no: asString(anchorData.student_no, ''),
      class_id: classId,
      class_name: asString(anchorData.class_name, '')
    },
    questions: items,
    missing: missing,
    ready: missing.length === 0,
    requested_by: actor.uid
  })
}

/* ========================================================================== */
/* review.get / review.save                                                   */
/* ========================================================================== */

async function handleReviewGet(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const submissionId = asString(payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const reviews = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  }).catch(function () {
    return []
  })

  if (!reviews.length) {
    return ok({
      exists: false,
      submission_id: submissionId,
      review: null,
      ai_snapshot: null,
      teacher_snapshot: null,
      requested_by: actor.uid
    })
  }

  const reviewDoc = project(reviews[0])
  // 同时返回顶层快照字段与 review 包装：审核工作台/报告页直接读顶层，旧调用方仍可用 review
  return ok({
    exists: true,
    submission_id: submissionId,
    review: reviewDoc,
    ai_snapshot: isPlainObject(reviewDoc.ai_snapshot) ? reviewDoc.ai_snapshot : null,
    teacher_snapshot: isPlainObject(reviewDoc.teacher_snapshot) ? reviewDoc.teacher_snapshot : null,
    diff: asArray(reviewDoc.diff),
    candidate_pool: asArray(reviewDoc.candidate_pool),
    final_score: reviewDoc.final_score === undefined ? null : reviewDoc.final_score,
    max_score: reviewDoc.max_score === undefined ? null : reviewDoc.max_score,
    saved_at: reviewDoc.saved_at || null,
    requested_by: actor.uid
  })
}

const reviewDiff = require('./lib/reviewDiff')

function computeDiff(aiSnapshot, teacherSnapshot) {
  return reviewDiff.computeDiff(aiSnapshot, teacherSnapshot)
}

async function handleReviewSave(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const submissionId = asString(payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const submission = await getById('submissions', submissionId)
  if (!submission) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const currentState = stateOf(submission)
  const targetState = asString(payload.to, '').trim()

  if (targetState) {
    if (STATES.indexOf(targetState) === -1) {
      return fail('BAD_ARGUMENT', '目标状态不合法', { to: targetState, states: STATES.slice() })
    }
    if (!canTransition(currentState, targetState)) {
      return fail('ILLEGAL_TRANSITION', '不允许的状态迁移：' + (currentState || '(空)') + ' -> ' + targetState, {
        from: currentState,
        to: targetState,
        allowed: allowedTransitions(currentState).slice()
      })
    }
  }

  const existingRows = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  })
  const existing = existingRows.length ? existingRows[0] : null
  const existingData = isPlainObject(existing && existing.data) ? existing.data : {}

  // ai_snapshot 只读：已存档的优先，新请求不得覆盖 AI 初批原始判定
  const storedAi = isPlainObject(existingData.ai_snapshot) ? existingData.ai_snapshot : null
  const incomingAi = isPlainObject(payload.ai_snapshot) ? payload.ai_snapshot : null
  const aiSnapshot = storedAi || incomingAi || {}

  let teacherSnapshot = null
  if (isPlainObject(payload.teacher_snapshot)) teacherSnapshot = payload.teacher_snapshot
  else if (isPlainObject(payload.review)) teacherSnapshot = payload.review
  if (!teacherSnapshot) {
    return fail('BAD_ARGUMENT', '缺少 teacher_snapshot（老师终审快照）')
  }

  const rawDiff = Array.isArray(payload.diff) ? payload.diff : computeDiff(aiSnapshot, teacherSnapshot)

  const validatedDiff = []
  const candidatePool = []
  const at = nowIso()

  for (let i = 0; i < rawDiff.length; i += 1) {
    const item = rawDiff[i]
    if (!isPlainObject(item)) return fail('BAD_ARGUMENT', 'diff 项必须是对象', { index: i })

    const attribution = asString(item.attribution, '').trim()
    if (!attribution) {
      return fail('ATTRIBUTION_REQUIRED', '每个差异项必须标注五类归因之一', {
        index: i,
        allowed: ATTRIBUTIONS.slice()
      })
    }
    if (ATTRIBUTIONS.indexOf(attribution) === -1) {
      return fail('BAD_ATTRIBUTION', '差异归因不在允许的闭集内', {
        index: i,
        attribution: attribution,
        allowed: ATTRIBUTIONS.slice()
      })
    }

    const inPool = CANDIDATE_POOL_ATTRIBUTIONS.indexOf(attribution) !== -1
    const entry = Object.assign({}, item, {
      code: asString(item.code || item.rule_code, '').trim(),
      attribution: attribution,
      in_candidate_pool: inPool
    })
    validatedDiff.push(entry)

    // 铁律 3：只有 A/B 归因进入规则候选池；其它归因不记
    if (inPool) {
      candidatePool.push({
        submission_id: submissionId,
        code: entry.code,
        attribution: attribution,
        note: asString(item.note || item.reason, ''),
        created_at: at
      })
    }
  }

  // 最终分数由后端按老师确认后的逐条分值机械累加（不采信前端/模型总分）
  const submissionDataForScore = isPlainObject(submission.data) ? submission.data : {}
  const aiMax = aiSnapshot && toScore(aiSnapshot.max_score)
  const maxScoreForReview =
    toScore(submissionDataForScore.max_score) !== null
      ? toScore(submissionDataForScore.max_score)
      : aiMax
  const confirmedScore = grading.computeConfirmedScore(teacherSnapshot.rules, maxScoreForReview)
  const storedTeacherSnapshot = Object.assign({}, teacherSnapshot, {
    final_score: confirmedScore.total,
    raw_final_score: confirmedScore.raw_total,
    score_capped: confirmedScore.capped,
    max_score: maxScoreForReview
  })

  let reviewRow = null
  const nextData = {
    submission_id: submissionId,
    ai_snapshot: aiSnapshot,
    teacher_snapshot: storedTeacherSnapshot,
    final_score: confirmedScore.total,
    max_score: maxScoreForReview,
    diff: validatedDiff,
    candidate_pool: candidatePool,
    state_at_save: currentState,
    reviewer_uid: actor.uid,
    saved_at: at
  }

  if (existing) {
    const patched = await patchData('reviews', existing.id, function (data) {
      // 刻意不更新 ai_snapshot，保持 AI 初批原始判定只读
      data.teacher_snapshot = nextData.teacher_snapshot
      data.diff = nextData.diff
      data.candidate_pool = nextData.candidate_pool
      data.state_at_save = nextData.state_at_save
      data.reviewer_uid = nextData.reviewer_uid
      data.saved_at = nextData.saved_at
      data.revision = (Number(data.revision) || 1) + 1
      return data
    })
    reviewRow = patched.ok ? patched.row : null
  } else {
    reviewRow = await insertRow('reviews', actor.uid, Object.assign({ revision: 1 }, nextData))
  }

  if (!reviewRow) {
    return fail('CONCURRENT_UPDATE', '审核已被其它请求修改，请刷新后重试', {
      submission_id: submissionId
    })
  }

  // 把后端结算的最终分数写回提交记录，供学员报告与统计直接读取（不信任前端总分）
  {
    const scorePatch = await patchData('submissions', submissionId, function (data) {
      data.final_score = confirmedScore.total
      data.final_max_score = maxScoreForReview
      data.final_score_updated_at = at
      data.final_score_updated_by = actor.uid
      return data
    })
    if (!scorePatch.ok && scorePatch.reason !== 'not_found') {
      console.error('[api] 终审分数写回提交失败', scorePatch.reason)
    }
  }

  await insertRow('submission_events', actor.uid, {
    submission_id: submissionId,
    type: 'review_saved',
    from: currentState,
    to: currentState,
    actor_uid: actor.uid,
    actor_source: 'gateway',
    reason: '',
    diff_count: validatedDiff.length,
    candidate_pool_count: candidatePool.length,
    created_at: at
  }).catch(function (error) {
    console.error('[api] submission_events(review_saved) 写入失败', error && error.message)
    return null
  })

  // 状态迁移必须走同一状态机，不在这里直接改 state
  let transitionResult = null
  if (targetState) {
    const fresh = await getById('submissions', submissionId)
    transitionResult = await applyTransition(fresh, targetState, asString(payload.reason, ''), actor)
  }

  return ok({
    review_id: reviewRow.id,
    submission_id: submissionId,
    final_score: confirmedScore.total,
    max_score: maxScoreForReview,
    ai_total_score: aiSnapshot && aiSnapshot.ai_total_score,
    diff: validatedDiff,
    candidate_pool: candidatePool,
    transition: transitionResult,
    saved_at: at
  })
}

/* ========================================================================== */
/* class.list / class.members                                                 */
/* ========================================================================== */

async function handleClassList(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  const limit = pickLimit(payload.limit, 50)
  let scopeEnforced = false
  let scopeNote = ''

  if (role === ROLES.STUDENT) {
    const classIds = await loadStudentClassIds(actor.uid)
    if (!classIds.length) {
      return ok({
        items: [],
        total: 0,
        role: role,
        scope_enforced: true,
        scope_note: 'class_members 里未找到该学员的班级'
      })
    }
    const rows = await query('classes', function (q) {
      return q.order('created_at', { ascending: false }).limit(limit)
    })
    const filtered = rows.filter(function (row) {
      return classIds.indexOf(row.id) !== -1
    })
    return ok({ items: projectList(filtered), total: filtered.length, role: role, scope_enforced: true })
  }

  if (role === ROLES.TEACHER) {
    const classIds = await loadScopedClassIds('teacher_scopes', actor.uid)
    scopeEnforced = classIds.length > 0
    if (!scopeEnforced) scopeNote = 'teacher_scopes 为空，未做班级过滤'
    const rows = await query('classes', function (q) {
      return q.order('created_at', { ascending: false }).limit(limit)
    })
    const filtered = classIds.length
      ? rows.filter(function (row) {
          return classIds.indexOf(row.id) !== -1
        })
      : rows
    return ok({
      items: projectList(filtered),
      total: filtered.length,
      role: role,
      scope_enforced: scopeEnforced,
      scope_note: scopeNote
    })
  }

  const rows = await query('classes', function (q) {
    return q.order('created_at', { ascending: false }).limit(limit)
  })

  return ok({
    items: projectList(rows),
    total: rows.length,
    role: role || 'unspecified',
    scope_enforced: false,
    scope_note: '管理员为全局视角，按设计不做班级过滤'
  })
}

async function handleClassCreate(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN) {
    return fail('FORBIDDEN', '仅管理员可新建班级', { caller_role: role || '(未登记)' })
  }

  const name = asString(payload.name, '').trim()
  if (!name) return fail('BAD_ARGUMENT', '班级名称不能为空')
  if (name.length > 100) return fail('BAD_ARGUMENT', '班级名称过长（上限 100 字）')

  const at = nowIso()
  const record = await insertRow('classes', actor.uid, {
    name: name,
    note: asString(payload.note, '').trim(),
    teacher_uid: asString(payload.teacher_uid, '').trim() || actor.uid,
    // 建班即发邀请码：学员靠它登录，省掉一次单独操作
    invite_code: studentAuth.generateInviteCode(6),
    invite_code_created_at: at,
    created_at: at
  })

  await writeAudit(actor, 'class.create', { class_id: record.id, name: name })

  const created = asString((record.data || {}).invite_code, '')

  return ok(
    Object.assign(project(record), {
      invite_code: created,
      note: '班级已创建。把邀请码发给学员，配合姓名与手机后四位即可登录学员端。'
    })
  )
}

async function handleClassMembers(payload) {
  const actor = requireIdentity()
  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id')

  const role = await storedRole(actor.uid)
  let scopeEnforced = false
  let allowed = true

  if (role === ROLES.TEACHER) {
    const classIds = await loadScopedClassIds('teacher_scopes', actor.uid)
    if (classIds.length > 0) {
      scopeEnforced = true
      allowed = classIds.indexOf(classId) !== -1
    }
  } else if (role === ROLES.STUDENT) {
    scopeEnforced = true
    const classIds = await loadStudentClassIds(actor.uid)
    allowed = classIds.indexOf(classId) !== -1
  }

  if (!allowed) {
    return fail('FORBIDDEN', '无权查看该班级成员', {
      class_id: classId,
      scope_enforced: scopeEnforced
    })
  }

  const rows = await query('class_members', function (q) {
    return q.eq('data->>class_id', classId).order('created_at', { ascending: true }).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  return ok({
    class_id: classId,
    items: projectList(rows),
    total: rows.length,
    scope_enforced: scopeEnforced
  })
}

/* ========================================================================== */
/* stats                                                                      */
/* ========================================================================== */

async function countSubmissionsByState(baseFilter) {
  const rows = await query('submissions', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  const out = {}
  for (let i = 0; i < STATES.length; i += 1) out[STATES[i]] = 0

  for (let i = 0; i < rows.length; i += 1) {
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    if (baseFilter && asString(data.student_uid, '') !== baseFilter.student_uid) continue
    const state = asString(data.state, '')
    if (out[state] !== undefined) out[state] += 1
  }

  return { by_state: out, sampled: rows.length >= MAX_LIMIT, sample_size: rows.length }
}

async function averageReviewSeconds() {
  const rows = await query('submission_events', function (q) {
    return q.order('created_at', { ascending: true }).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  const buckets = {}
  for (let i = 0; i < rows.length; i += 1) {
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    if (asString(data.type, '') === 'review_saved') continue
    const sid = asString(data.submission_id, '')
    if (!sid) continue
    const ts = Date.parse(asString(data.created_at || rows[i].created_at, ''))
    if (!Number.isFinite(ts)) continue
    const bucket = buckets[sid] || { pending: null, final: null }
    if (data.to === SUBMISSION_STATE.PENDING_REVIEW) {
      if (bucket.pending === null || ts < bucket.pending) bucket.pending = ts
    } else if (data.to === SUBMISSION_STATE.FINAL_REVIEWED) {
      if (bucket.final === null || ts < bucket.final) bucket.final = ts
    }
    buckets[sid] = bucket
  }

  let sum = 0
  let samples = 0
  Object.keys(buckets).forEach(function (sid) {
    const bucket = buckets[sid]
    if (bucket.pending !== null && bucket.final !== null && bucket.final >= bucket.pending) {
      sum += bucket.final - bucket.pending
      samples += 1
    }
  })

  if (samples === 0) return { seconds: null, samples: 0 }
  return { seconds: Math.round(sum / samples / 1000), samples: samples }
}

async function statsForStudent(uid) {
  const result = await countSubmissionsByState({ student_uid: uid })
  const byState = result.by_state

  let total = 0
  for (let i = 0; i < STATES.length; i += 1) total += byState[STATES[i]] || 0

  let todoCount = 0
  const todo = {}
  for (let i = 0; i < STUDENT_TODO_STATES.length; i += 1) {
    const state = STUDENT_TODO_STATES[i]
    const n = byState[state] || 0
    todo[state] = n
    todoCount += n
  }

  return ok({
    role: ROLES.STUDENT,
    scope: 'self',
    scope_enforced: true,
    student_uid: uid,
    by_state: byState,
    total: total,
    todo: {
      by_state: todo,
      continue_draft: byState[SUBMISSION_STATE.DRAFT] || 0,
      unread_report: byState[SUBMISSION_STATE.REPORTING] || 0,
      count: todoCount
    },
    sampled: result.sampled,
    sample_size: result.sample_size,
    generated_at: nowIso()
  })
}

async function statsForTeacher(uid) {
  const byState = await countSubmissionsByState(null)
  const pendingReview = byState.by_state[SUBMISSION_STATE.PENDING_REVIEW] || 0
  const manualPending = byState.by_state[SUBMISSION_STATE.MANUAL_PENDING] || 0
  const duration = await averageReviewSeconds()

  return ok({
    role: ROLES.TEACHER,
    scope: 'global',
    scope_enforced: false,
    scope_note: '老师统计为全局口径，班级范围由列表接口收敛',
    teacher_uid: uid,
    pending_review: pendingReview,
    manual_pending: manualPending,
    pending_total: pendingReview + manualPending,
    by_state: byState.by_state,
    avg_review_seconds: duration.seconds,
    avg_review_samples: duration.samples,
    sampled: byState.sampled,
    sample_size: byState.sample_size,
    generated_at: nowIso()
  })
}

async function statsForAdmin() {
  const byState = await countSubmissionsByState(null)

  let total = 0
  for (let i = 0; i < STATES.length; i += 1) total += byState.by_state[STATES[i]] || 0

  const rows = await query('submissions', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  const classMap = {}
  for (let i = 0; i < rows.length; i += 1) {
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    const cid = asString(data.class_id, '').trim() || '(未分班)'
    if (!classMap[cid]) classMap[cid] = { class_id: cid, total: 0, by_state: {} }
    classMap[cid].total += 1
    const st = asString(data.state, '').trim() || 'unknown'
    classMap[cid].by_state[st] = (classMap[cid].by_state[st] || 0) + 1
  }

  const byClass = Object.keys(classMap).map(function (key) {
    return classMap[key]
  })
  byClass.sort(function (a, b) {
    return b.total - a.total
  })

  return ok({
    role: ROLES.ADMIN,
    scope: 'global',
    scope_enforced: false,
    scope_note: '管理员为全局视角，按设计不做班级过滤',
    by_state: byState.by_state,
    total: total,
    by_class: byClass,
    by_class_sampled: rows.length >= MAX_LIMIT,
    by_class_sample_size: rows.length,
    generated_at: nowIso()
  })
}

async function handleStats(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)

  const claimed = asString(payload.role, '').trim()
  if (claimed && ROLE_WHITELIST.indexOf(claimed) === -1) {
    return fail('ROLE_NOT_ALLOWED', '角色不在允许的白名单内', {
      role: claimed,
      allowed: ROLE_WHITELIST.slice()
    })
  }
  if (claimed && role && claimed !== role) {
    return fail('ROLE_MISMATCH', '请求角色与服务端登记角色不一致，已拒绝', {
      claimed: claimed,
      stored_role_available: true
    })
  }

  if (role === ROLES.STUDENT) return statsForStudent(actor.uid)
  if (role === ROLES.TEACHER) return statsForTeacher(actor.uid)
  if (role === ROLES.ADMIN) return statsForAdmin()

  return fail('ROLE_REQUIRED', '当前身份未登记角色，无法返回统计口径', {
    allowed: ROLE_WHITELIST.slice()
  })
}

/* ========================================================================== */
/* 审计留痕                                                                   */
/* ========================================================================== */

/**
 * 写一条 audit_logs。
 * 审计失败不阻断主流程，但必须让调用方知道留痕没写成（返回 null）。
 */
async function writeAudit(actor, action, detail) {
  return insertRow('audit_logs', actor.uid, {
    action: action,
    actor_uid: actor.uid,
    detail: detail || {},
    created_at: nowIso()
  }).catch(function (error) {
    console.error('[api] audit_logs 写入失败', error && error.message)
    return null
  })
}

/* ========================================================================== */
/* ops.status —— 管理员运行状态 / 运营自检（只读）                              */
/* ========================================================================== */

const OPS_TABLES = Object.freeze([
  'papers',
  'questions',
  'rubrics',
  'assignments',
  'submissions',
  'reviews',
  'classes',
  'students',
  'users',
  'submission_pages',
  'submission_events',
  'class_members',
  'audit_logs',
  'ai_usage',
  'ai_reports'
])

/** 把审计 detail 压成一行可读摘要（只取前几个标量字段，不泄露长文本） */
function summarizeAuditDetail(detail) {
  if (!isPlainObject(detail)) return ''
  const keys = Object.keys(detail).slice(0, 8)
  return keys
    .map(function (key) {
      const value = detail[key]
      if (value === null || value === undefined) return ''
      if (typeof value === 'object') return key + '=…'
      const text = asString(value, '').replace(/\s+/g, ' ').trim()
      return text ? key + '=' + text.slice(0, 40) : ''
    })
    .filter(Boolean)
    .join(' ')
    .slice(0, 240)
}

/**
 * ops.status（仅管理员）—— 运行状态 / 运营自检：
 * 1. 数据库连通性与各表行数（失败的表单独列在 table_errors，不掩盖）；
 * 2. 最近审计写入（audit_logs 最新 30 条：谁在何时做了什么 action、对象是谁）；
 * 3. 最近 AI 调用（ai_usage 最新 15 条：模型 / 耗时 / 结果 / token）；
 * 4. 数据一致性提醒：未绑定采分点的题、找不到试卷的题、空试卷等。
 * 只读、不写库、不返回任何密钥。
 */
async function handleOpsStatus() {
  await requireAdmin()

  // 1. 各表行数（逐表 catch：单表失败不影响其它表，也说明连通性）
  const tables = {}
  const tableErrors = []
  for (let i = 0; i < OPS_TABLES.length; i += 1) {
    const name = OPS_TABLES[i]
    try {
      tables[name] = await countRows(name)
    } catch (error) {
      tables[name] = null
      tableErrors.push({
        table: name,
        code: (error && error.code) || 'DB_ERROR',
        message: (error && error.message) || String(error)
      })
    }
  }

  // 2. 最近写操作审计
  let recentAudits = []
  try {
    const rows = await query('audit_logs', function (q) {
      return q.order('created_at', { ascending: false }).limit(30)
    })
    recentAudits = rows.map(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      return {
        id: row.id,
        action: asString(data.action, ''),
        actor_uid: asString(data.actor_uid, ''),
        at: asString(data.created_at, '') || asString(row.created_at, ''),
        summary: summarizeAuditDetail(data.detail)
      }
    })
  } catch (error) {
    tableErrors.push({
      table: 'audit_logs',
      code: (error && error.code) || 'DB_ERROR',
      message: (error && error.message) || String(error)
    })
  }

  // 3. 最近 AI 调用
  let recentAi = []
  try {
    const rows = await query('ai_usage', function (q) {
      return q.order('created_at', { ascending: false }).limit(15)
    })
    recentAi = rows.map(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      const usage = isPlainObject(data.usage) ? data.usage : {}
      return {
        id: row.id,
        at: asString(data.created_at, '') || asString(row.created_at, ''),
        submission_id: asString(data.submission_id, ''),
        rubric_id: asString(data.rubric_id, ''),
        outcome: asString(data.outcome, ''),
        model: asString(data.model, ''),
        elapsed_ms: data.elapsed_ms === undefined || data.elapsed_ms === null ? null : Number(data.elapsed_ms),
        total_tokens: usage.total_tokens === undefined ? null : Number(usage.total_tokens)
      }
    })
  } catch (error) {
    tableErrors.push({
      table: 'ai_usage',
      code: (error && error.code) || 'DB_ERROR',
      message: (error && error.message) || String(error)
    })
  }

  // 4. 数据一致性提醒（最多各取 200 行样本，超出标注 truncated）
  const issues = []
  let questionRows = []
  let paperRows = []
  let questionSampled = false
  let paperSampled = false
  try {
    questionRows = await query('questions', function (q) {
      return q.limit(MAX_LIMIT)
    })
    questionSampled = (tables.questions || 0) > questionRows.length
    paperRows = await query('papers', function (q) {
      return q.limit(MAX_LIMIT)
    })
    paperSampled = (tables.papers || 0) > paperRows.length

    const unbound = []
    const orphan = []
    const countByPaper = {}
    questionRows = questionRows.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return d.is_deleted !== true
    })
    paperRows = paperRows.filter(function (row) {
      const d = isPlainObject(row.data) ? row.data : {}
      return d.is_deleted !== true
    })
    const paperIds = {}
    paperRows.forEach(function (row) {
      paperIds[row.id] = true
    })
    // 采分点记录存在性：核对「有 rubric_id 但版本缺失 / 对应版本不存在」的残缺绑定
    const rubricRecordIds = {}
    let rubricCheckAvailable = true
    try {
      const rubricRows = await queryAll('rubrics')
      rubricRows.forEach(function (row) {
        if (!isPurgedRubricRow(row)) rubricRecordIds[row.id] = true
      })
    } catch (error) {
      rubricCheckAvailable = false
      tableErrors.push({
        table: 'rubrics',
        code: (error && error.code) || 'DB_ERROR',
        message: (error && error.message) || String(error)
      })
    }
    questionRows.forEach(function (row) {
      const data = isPlainObject(row.data) ? row.data : {}
      const pid = asString(data.paper_id, '').trim()
      if (pid && countByPaper[pid] !== undefined) countByPaper[pid] += 1
      else if (pid) countByPaper[pid] = 1
      // 清洗导入未就绪的「待修改」草稿题不是正式未绑定题：不进 unbound/orphan 提醒
      if (draftIsPending(data)) return
      const rid = asString(data.rubric_id, '').trim()
      const rv = data.rubric_version
      const versionValid =
        rv !== undefined && rv !== null && rv !== '' && Number.isInteger(Number(rv)) && Number(rv) >= 1
      const bindingIncomplete =
        !rid ||
        !versionValid ||
        (rubricCheckAvailable && !rubricRecordIds[rid + '@v' + Number(rv)])
      if (bindingIncomplete) {
        unbound.push({
          id: row.id,
          paper_id: pid,
          question_no: asString(data.question_no, ''),
          title: asString(data.title, '').slice(0, 40),
          reason: !rid
            ? 'missing_rubric_id'
            : !versionValid
              ? 'missing_or_invalid_rubric_version'
              : 'rubric_version_not_found'
        })
      }
      if (pid && !paperIds[pid]) {
        orphan.push({ id: row.id, paper_id: pid, question_no: asString(data.question_no, '') })
      }
    })
    if (unbound.length) {
      issues.push({
        code: 'QUESTION_RUBRIC_UNBOUND',
        message: `有 ${unbound.length} 道题还没有绑定采分点（发布前必须绑定；样本${questionSampled ? '前 200 行' : ''}）`,
        samples: unbound.slice(0, 8)
      })
    }
    if (orphan.length) {
      issues.push({
        code: 'QUESTION_PAPER_NOT_FOUND',
        message: `有 ${orphan.length} 道题的 paper_id 在试卷表里找不到（孤题）`,
        samples: orphan.slice(0, 8)
      })
    }
    const emptyPapers = paperRows
      .filter(function (row) {
        const n = countByPaper[row.id] || 0
        return n === 0
      })
      .map(function (row) {
        const data = isPlainObject(row.data) ? row.data : {}
        return { id: row.id, title: asString(data.title, '').slice(0, 60) }
      })
    if (emptyPapers.length) {
      issues.push({
        code: 'PAPER_NO_QUESTIONS',
        message: `有 ${emptyPapers.length} 套试卷还没有题目`,
        samples: emptyPapers.slice(0, 8)
      })
    }
  } catch (error) {
    tableErrors.push({
      table: 'questions/papers',
      code: (error && error.code) || 'DB_ERROR',
      message: (error && error.message) || String(error)
    })
  }

  return ok({
    server_time: nowIso(),
    api_version: APP_VERSION,
    node_version: process.version,
    database: {
      ok: tableErrors.length === 0,
      tables: tables,
      table_errors: tableErrors
    },
    recent_audits: recentAudits,
    recent_ai: recentAi,
    integrity: {
      sampled: questionSampled || paperSampled,
      sample_size: { questions: questionRows.length, papers: paperRows.length },
      issues: issues
    }
  })
}
/* rubric.*                                                                   */
/* ========================================================================== */

/** 校验 rubric 文档结构；四项校验已在导入器做过，这里只做入库前的结构兜底 */
function validateRubricDocument(rubric) {
  const problems = []
  if (!isPlainObject(rubric)) {
    return [{ code: 'BAD_ARGUMENT', message: 'rubric 必须是对象' }]
  }
  const rubricId = asString(rubric.rubric_id, '').trim()
  if (!rubricId) problems.push({ code: 'BAD_ARGUMENT', message: '缺少 rubric_id' })

  const version = Number(rubric.version)
  if (!Number.isInteger(version) || version < 1) {
    problems.push({ code: 'BAD_ARGUMENT', message: 'version 必须是 >= 1 的整数' })
  }

  const totalScore = toScore(rubric.total_score)
  if (totalScore === null || totalScore <= 0 || totalScore > 150) {
    problems.push({ code: 'SCORE_NOT_CLOSED', message: 'total_score 必须是 0–150 之间的正数' })
  }

  const qType = asString(rubric.question_type, '').trim()
  if (['summary', 'analysis', 'measure', 'execution', 'essay'].indexOf(qType) === -1) {
    problems.push({ code: 'BAD_ARGUMENT', message: 'question_type 不在允许集合内：' + (qType || '(空)') })
  }
  const strategy = asString(rubric.scoring_strategy, 'assign').trim() || 'assign'
  if (strategy !== 'assign') {
    problems.push({ code: 'BAD_ARGUMENT', message: 'scoring_strategy 只支持 assign：' + strategy })
  }

  // 两层模型审计字段：有就要结构合法，没有则视为历史单层 rubric（兼容已入库数据）
  if (rubric.template_ref !== undefined && rubric.template_ref !== null) {
    const ref = rubric.template_ref
    if (
      !isPlainObject(ref) ||
      !asString(ref.template_id, '').trim() ||
      !Number.isInteger(Number(ref.template_version)) ||
      Number(ref.template_version) < 1
    ) {
      problems.push({
        code: 'BAD_ARGUMENT',
        message: 'template_ref 必须是 { template_id, template_version >= 1 } 对象'
      })
    }
  }

  const rules = asArray(rubric.rules)
  if (!rules.length) {
    problems.push({ code: 'SCORE_NOT_CLOSED', message: 'rules 为空，无法闭合分值' })
  } else {
    let sum = 0
    const seen = {}
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i] || {}
      const score = toScore(rule.max_score)
      if (score === null || score <= 0 || score > 150) {
        problems.push({ code: 'SCORE_NOT_CLOSED', message: '第 ' + (i + 1) + ' 条分值无效（必须是大于 0 的数字）' })
      } else {
        sum += score
      }
      const code = asString(rule.code, '').trim()
      const codeKey = normalizeRuleCode(code)
      if (!code) problems.push({ code: 'CODE_DUPLICATED', message: '第 ' + (i + 1) + ' 条缺少编号' })
      else if (seen[codeKey]) problems.push({ code: 'CODE_DUPLICATED', message: '编号重复：' + code })
      else seen[codeKey] = true

      if (!asString(rule.criterion, '').trim()) {
        problems.push({ code: 'CRITERION_EMPTY', message: '采分点 ' + (code || i + 1) + ' 判据为空' })
      }
      if (!asString(rule.negative_example, '').trim()) {
        problems.push({
          code: 'CRITERION_EMPTY',
          message: '采分点 ' + (code || i + 1) + ' 缺少负面示例'
        })
      }

      // 层级字段只做一致性检查：generic 必须能回溯到模板规则，content 不得冒充 generic
      const layer = asString(rule.layer, '').trim()
      if (layer && layer !== 'content' && layer !== 'generic') {
        problems.push({
          code: 'BAD_ARGUMENT',
          message: '采分点 ' + (code || i + 1) + ' 的 layer 只能是 content / generic'
        })
      } else if (layer === 'generic' && !asString(rule.template_rule_id, '').trim()) {
        problems.push({
          code: 'BAD_ARGUMENT',
          message: '采分点 ' + (code || i + 1) + ' 是 generic 规则但缺少 template_rule_id'
        })
      }
    }
    if (totalScore !== null && Math.abs(sum - totalScore) > 1e-6) {
      problems.push({
        code: 'SCORE_NOT_CLOSED',
        message: '分值不闭合：合计 ' + sum + '，声明 ' + totalScore
      })
    }
  }

  return problems
}

async function handleRubricImport(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可导入采分点')
  }

  const rubric = payload.rubric
  const problems = validateRubricDocument(rubric)
  if (problems.length) {
    return fail('VALIDATION_FAILED', '采分点校验未通过，拒绝入库', { errors: problems })
  }

  const importSource = asString(payload && payload.source, '').trim().slice(0, 100)
  const humanConfirmed = Boolean(payload && payload.confirmed === true)
  // 直接输入 / AI 整理（direct-input）的采分点必须先由管理员逐条核对并勾选确认，才允许入库
  if (importSource === 'direct-input' && !humanConfirmed) {
    return fail('HUMAN_CONFIRM_REQUIRED', 'AI 整理或直接录入的采分点必须先逐条核对并确认后才能入库', {
      source: importSource
    })
  }

  const rubricId = asString(rubric.rubric_id, '').trim()
  const version = Number(rubric.version)
  const recordId = rubricId + '@v' + version

  // 版本冻结：同一 rubric_id + version 不允许覆盖
  const existing = await getById('rubrics', recordId)
  if (existing) {
    const existingData = isPlainObject(existing.data) ? existing.data : {}
    const sameChecksum =
      asString(existingData.checksum, '') === asString(rubric.checksum, '') &&
      asString(rubric.checksum, '') !== ''

    return fail('RUBRIC_VERSION_FROZEN', '该版本已存在且不可覆盖，请升 version 后重新导入', {
      rubric_id: rubricId,
      version: version,
      record_id: recordId,
      same_checksum: sameChecksum
    })
  }

  let record = null
  try {
    record = await insertRow(
    'rubrics',
    actor.uid,
    {
      rubric_id: rubricId,
      version: version,
      title: asString(rubric.title, ''),
      question_type: asString(rubric.question_type, ''),
      total_score: toScore(rubric.total_score),
      scoring_strategy: asString(rubric.scoring_strategy, 'assign'),
      rule_count: asArray(rubric.rules).length,
      rules: asArray(rubric.rules),
      groups: asArray(rubric.groups),
      checksum: asString(rubric.checksum, ''),
      // 两层模型审计：模板引用只是「这份实例从哪套骨架展开」的凭证，
      // 评分时只读本记录内的 rules，不会回查模板文件。
      template_ref: isPlainObject(rubric.template_ref)
        ? {
            template_id: asString(rubric.template_ref.template_id, ''),
            template_version: Number(rubric.template_ref.template_version),
            template_checksum: asString(rubric.template_ref.template_checksum, '')
          }
        : null,
      layer_summary: isPlainObject(rubric.layer_summary)
        ? {
            reusable_rule_count: Number(rubric.layer_summary.reusable_rule_count) || 0,
            non_reusable_rule_count: Number(rubric.layer_summary.non_reusable_rule_count) || 0
          }
        : null,
      version_policy: 'append_only',
      source: importSource,
      human_confirmed: humanConfirmed,
      confirmed_by: humanConfirmed ? actor.uid : null,
      confirmed_at: humanConfirmed ? nowIso() : null,
      imported_by: actor.uid,
      imported_at: nowIso()
    },
    recordId
    )
  } catch (error) {
    // 并发导入同版本：主键冲突也按版本冻结返回，而不是未分类 DB_ERROR
    const raced = await getById('rubrics', recordId).catch(function () { return null })
    if (raced) {
      return fail('RUBRIC_VERSION_FROZEN', '该版本已存在且不可覆盖，请升 version 后重新导入', {
        rubric_id: rubricId,
        version: version,
        record_id: recordId,
        same_checksum: asString((raced.data || {}).checksum, '') === asString(rubric.checksum, '')
      })
    }
    throw error
  }

  await writeAudit(actor, 'rubric.import', {
    rubric_id: rubricId,
    version: version,
    record_id: record.id,
    rule_count: asArray(rubric.rules).length,
    source: importSource,
    human_confirmed: humanConfirmed,
    confirmed_by: humanConfirmed ? actor.uid : null
  })

  return ok({
    rubric_id: rubricId,
    version: version,
    record_id: record.id,
    checksum: asString(rubric.checksum, ''),
    rule_count: asArray(rubric.rules).length
  })
}

async function handleRubricList(payload) {
  await requireIdentity()
  const limit = pickLimit(payload.limit, 50)

  const allRows = await queryAll('rubrics')
  const rows = allRows
    .filter(function (row) { return !isPurgedRubricRow(row) })
    .sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')) })
    .slice(0, limit)

  // 「被哪些题引用」是决定能不能改它的前提：
  // 一套采分点被 3 道题引用，重导或改判据会同时影响 3 道题的历史评分依据。
  const questionRows = await query('questions', function (q) {
    return q.limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })

  const refCount = {}
  for (let i = 0; i < questionRows.length; i += 1) {
    const d = isPlainObject(questionRows[i].data) ? questionRows[i].data : {}
    const rid = asString(d.rubric_id, '')
    const rv = d.rubric_version
    if (!rid) continue
    const key = rid + '@v' + (rv === undefined || rv === null ? '' : rv)
    refCount[key] = (refCount[key] || 0) + 1
  }

  const items = projectList(rows).map(function (item) {
    const key = asString(item.rubric_id, '') + '@v' + (item.version === undefined ? '' : item.version)
    return {
      rubric_id: item.rubric_id,
      version: item.version,
      title: item.title,
      question_type: item.question_type,
      total_score: item.total_score,
      scoring_strategy: item.scoring_strategy,
      rule_count: item.rule_count,
      source: asString(item.source, ''),
      checksum: item.checksum,
      imported_at: item.imported_at,
      referenced_question_count: refCount[key] || 0,
      _id: item._id
    }
  })

  return ok({ items: items, total: items.length })
}
async function handleRubricGet(payload) {
  await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const rubricId = asString(payload.rubric_id, '').trim()
  if (!rubricId) return fail('BAD_ARGUMENT', '缺少 rubric_id')

  const versionRaw = payload.version
  if (versionRaw === undefined || versionRaw === null || versionRaw === '') {
    // 未指定版本时取最新版本（版本号最大者）；已 purge 的墓碑版本不可用
    const rows = (
      await queryAll('rubrics', function (q) {
        return q.eq('data->>rubric_id', rubricId)
      })
    ).filter(function (row) { return !isPurgedRubricRow(row) })
    if (!rows.length) {
      return fail('RUBRIC_NOT_FOUND', '采分点版本不存在', { rubric_id: rubricId })
    }
    const sorted = rows.slice().sort(function (a, b) {
      const av = Number((a.data || {}).version) || 0
      const bv = Number((b.data || {}).version) || 0
      return bv - av
    })
    return ok(project(sorted[0]))
  }

  const version = Number(versionRaw)
  if (!Number.isInteger(version) || version < 1) {
    return fail('BAD_ARGUMENT', 'version 必须是 >= 1 的整数', { version: versionRaw })
  }

  const row = await getById('rubrics', rubricId + '@v' + version)
  if (!row || isPurgedRubricRow(row)) {
    return fail('RUBRIC_NOT_FOUND', '采分点版本不存在', {
      rubric_id: rubricId,
      version: version
    })
  }
  return ok(project(row))
}

/* ========================================================================== */
/* AI 初批（取证阶段）—— 铁律 1 的落点                                        */
/*                                                                           */
/* 分工是硬性的：                                                             */
/* - 模型只回答「每条规则在作答里有没有出现」并给出原文摘句，**不产出任何分数**。 */
/* - 字符区间由后端用 indexOf 在原文里定位，**不采信模型报的坐标**。            */
/* - 分数由后端按策略机械累加（本版只有 assign），引擎可插拔，不硬编码。        */
/* - 取证结果 schema 不过 → 不入库、不出分，直接把提交降级为「待人工批改」。     */
/*                                                                           */
/* 纯逻辑（定位、schema、计分、prompt）全部在 lib/grading.js，可被 node:test 直接断言。 */
/* ========================================================================== */

const grading = require('./lib/grading')
const paperLayout = require('./lib/paperLayout')

const FINDING_STATUS = grading.FINDING_STATUS

const AI_ENDPOINT = 'https://api.deepseek.com/chat/completions'
const AI_MODEL = 'deepseek-chat'
const AI_TIMEOUT_MS = 60000
/** 单次送入的作答题面上限，避免超长文本顶满上下文 */
const AI_MAX_ANSWER_CHARS = 12000

/**
 * 调用模型（OpenAI 兼容 Chat Completions，强制 JSON 对象输出）。
 * 密钥来自应用配置或环境变量，绝不进前端或源码。
 * @param {{system:string,user:string}} prompt
 * @param {{maxTokens?:number,timeoutMs?:number,model?:string}} [options]
 */
async function callAiJson(prompt, options) {
  const opts = options || {}
  // 应用绑定：AI 初批显式传 app='ai_grade'；试卷整理/清洗（compose/rubric/standardize）默认 paper_authoring
  const appId = modelRegistryLib.normalizeAppId(opts.app) || 'paper_authoring'
  const runtime = await resolveAiRuntime(appId)
  const apiKey = runtime.apiKey
  const model = asString(opts.model, '').trim() || runtime.model || AI_MODEL
  const maxTokens =
    Number.isFinite(Number(opts.maxTokens)) && Number(opts.maxTokens) > 0
      ? Math.floor(Number(opts.maxTokens))
      : 4000
  const timeoutMs =
    Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
      ? Math.floor(Number(opts.timeoutMs))
      : AI_TIMEOUT_MS

  const controller = new AbortController()
  const timer = setTimeout(function () {
    controller.abort()
  }, timeoutMs)

  const startedAt = Date.now()
  let response
  let rawText = ''
  try {
    try {
      response = await fetch(runtime.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + apiKey
        },
        body: JSON.stringify({
          model: model,
          messages: [
            { role: 'system', content: prompt.system },
            { role: 'user', content: prompt.user }
          ],
          // 结构化输出：要求返回 JSON 对象，降低解析失败率
          response_format: { type: 'json_object' },
          temperature: 0,
          max_tokens: maxTokens
        }),
        signal: controller.signal
      })
      rawText = await response.text()
    } catch (error) {
      const aborted = error && error.name === 'AbortError'
      throw new AppError(
        aborted ? 'AI_TIMEOUT' : 'AI_REQUEST_FAILED',
        aborted ? 'AI 调用超时' : 'AI 调用失败',
        {
          app: appId,
          app_label: runtime.app_label || appId,
          model: model,
          message: (error && error.message) || String(error)
        }
      )
    }
  } finally {
    // 超时计时必须覆盖响应体读取完成，避免上游发完响应头后卡住响应体导致函数悬挂
    clearTimeout(timer)
  }

  const elapsedMs = Date.now() - startedAt

  if (!response.ok) {
    throw new AppError('AI_HTTP_ERROR', 'AI 服务返回非 2xx', {
      app: appId,
      app_label: runtime.app_label || appId,
      model: model,
      status: response.status,
      body: rawText.slice(0, 600)
    })
  }

  let payload
  try {
    payload = JSON.parse(rawText)
  } catch (error) {
    throw new AppError('AI_BAD_RESPONSE', 'AI 返回体不是合法 JSON', { body: rawText.slice(0, 600) })
  }

  const content =
    payload && payload.choices && payload.choices[0] && payload.choices[0].message
      ? asString(payload.choices[0].message.content, '')
      : ''

  const choice = payload && payload.choices && payload.choices[0] ? payload.choices[0] : {}
  return {
    content: content,
    usage: (payload && payload.usage) || null,
    elapsed_ms: elapsedMs,
    model: (payload && payload.model) || model,
    finish_reason: asString(choice.finish_reason, '')
  }
}

/** 调用模型（评分取证）。密钥来自应用配置或环境变量，绝不进前端或源码 */
async function callGradingModel(prompt) {
  return callAiJson(prompt, { maxTokens: 4000, timeoutMs: AI_TIMEOUT_MS, app: 'ai_grade' })
}

/**
 * AI 初批主流程。
 *
 * 输入：submission_id + rubric_id (+ version)；答案文本从 submission.data.answer_text 取，
 *      或由 payload.answer_text 显式提供（OCR 通路尚未接入，见 HANDOFF）。
 * 输出：取证结果 + 后端机械计分 + 证据定位；结果落库为 reviews.ai_snapshot（只读基线）。
 */
async function handleAiGrade(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可触发 AI 初批', {
      caller_role: role || '(未登记)'
    })
  }

  const submissionId = asString(payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const submission = await getById('submissions', submissionId)
  if (!submission) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const submissionData = isPlainObject(submission.data) ? submission.data : {}
  const storedAnswer = asString(submissionData.answer_text, '').trim()
  const payloadAnswer = asString(payload.answer_text, '').trim()
  if (storedAnswer && payloadAnswer && payloadAnswer !== storedAnswer) {
    return fail('ANSWER_SNAPSHOT_MISMATCH', '评分依据必须使用提交时冻结的作答文本，不能用请求中的其他文本', {
      submission_id: submissionId,
      stored_length: storedAnswer.length,
      payload_length: payloadAnswer.length
    })
  }
  const answerText = storedAnswer || payloadAnswer

  if (!answerText) {
    return fail('ANSWER_TEXT_MISSING', '没有可批改的作答题文本', {
      submission_id: submissionId,
      hint: '当前 OCR 通路尚未接入。请通过 payload.answer_text 传入文本，或先在 submission.data.answer_text 落库。'
    })
  }

  if (answerText.length > AI_MAX_ANSWER_CHARS) {
    return fail('ANSWER_TOO_LONG', '作答文本超出单次批改上限', {
      length: answerText.length,
      max: AI_MAX_ANSWER_CHARS
    })
  }

  // 评分依据必须来自提交时冻结的 rubric 快照；请求参数只能为空或与快照一致
  const frozenRubricId = asString(submissionData.rubric_id, '').trim()
  const frozenVersionRaw = submissionData.rubric_version
  const frozenVersion =
    frozenVersionRaw === undefined || frozenVersionRaw === null || frozenVersionRaw === ''
      ? null
      : Number(frozenVersionRaw)
  if (!frozenRubricId || frozenVersion === null || !Number.isInteger(frozenVersion) || frozenVersion < 1) {
    return fail('RUBRIC_NOT_BOUND', '该提交未冻结采分点版本，无法进行 AI 初批', {
      submission_id: submissionId,
      hint: '请重新发布作业并提交，让提交记录带上 rubric_id / rubric_version 快照'
    })
  }
  const payloadRubricId = asString(payload.rubric_id, '').trim()
  const versionRaw = payload.version
  if (payloadRubricId && payloadRubricId !== frozenRubricId) {
    return fail('RUBRIC_SNAPSHOT_MISMATCH', '评分依据必须使用提交时冻结的采分点版本，不能换用其它 rubric', {
      submission_id: submissionId,
      frozen_rubric_id: frozenRubricId,
      payload_rubric_id: payloadRubricId
    })
  }
  if (
    versionRaw !== undefined &&
    versionRaw !== null &&
    versionRaw !== '' &&
    Number(versionRaw) !== frozenVersion
  ) {
    return fail('RUBRIC_SNAPSHOT_MISMATCH', '评分依据必须使用提交时冻结的采分点版本，不能换用其它版本', {
      submission_id: submissionId,
      frozen_version: frozenVersion,
      payload_version: versionRaw
    })
  }
  const rubricId = frozenRubricId

  let rubricRow = null
  let engine
  try {
    rubricRow = await getById('rubrics', rubricId + '@v' + frozenVersion)

    if (!rubricRow || isPurgedRubricRow(rubricRow)) {
      return fail('RUBRIC_NOT_FOUND', '采分点版本不存在', {
        rubric_id: rubricId,
        version: frozenVersion
      })
    }

    const rubricDataPre = isPlainObject(rubricRow.data) ? rubricRow.data : {}
    engine = grading.getScoringEngine(rubricDataPre.scoring_strategy)
  } catch (error) {
    if (error instanceof AppError) return fail(error.code, error.message, error.detail)
    if (error && error.code) return fail(error.code, error.message, error.detail)
    throw error
  }

  const rubricData = isPlainObject(rubricRow.data) ? rubricRow.data : {}

  // 1) 取证
  const prompt = grading.buildGradingPrompt(rubricData, answerText)
  const aiResult = await callGradingModel(prompt)

  // 2) 解析 + schema 校验；不过就降级，绝不拿半截数据算分
  const parsed = grading.extractJsonObject(aiResult.content)
  const problems = grading.validateFindings(parsed, asArray(rubricData.rules))

  if (problems.length) {
    const at = nowIso()
    let transitionResult = null
    try {
      const fresh = await getById('submissions', submissionId)
      const currentState = stateOf(fresh)
      if (canTransition(currentState, SUBMISSION_STATE.MANUAL_PENDING)) {
        transitionResult = await applyTransition(
          fresh,
          SUBMISSION_STATE.MANUAL_PENDING,
          'AI 初批 schema 校验未通过，降级人工',
          actor
        )
      }
    } catch (error) {
      transitionResult = { error: (error && error.message) || String(error) }
    }

    await insertRow('ai_usage', actor.uid, {
      submission_id: submissionId,
      rubric_id: rubricId,
      rubric_version: rubricData.version,
      outcome: 'schema_failed',
      problems: problems,
      usage: aiResult.usage,
      elapsed_ms: aiResult.elapsed_ms,
      model: aiResult.model,
      raw_content: aiResult.content.slice(0, 2000),
      created_at: at
    }).catch(function () {
      return null
    })

    return fail('AI_SCHEMA_INVALID', 'AI 取证结果未通过 schema 校验，已降级为待人工批改', {
      problems: problems,
      degraded_to: SUBMISSION_STATE.MANUAL_PENDING,
      transition: transitionResult,
      raw_content: aiResult.content.slice(0, 1200),
      note: '未生成任何分数。schema 不过一律不入库，避免半截数据被当成有效初批。'
    })
  }

  // 3) 证据定位 + 4) 机械计分（都在纯逻辑层完成，可被单测覆盖）
  const findings = grading.resolveFindings(parsed.findings, asArray(rubricData.rules), answerText)
  const scored = engine.compute(findings)
  const maxScore = toScore(rubricData.total_score)
  // 分值未闭合/人工放宽的规则合计可能超过声明满分：对外总分封顶并记录原始分，避免超过题目满分
  const rawTotal = scored.total
  const capped = maxScore !== null && rawTotal > maxScore + 1e-6
  const finalTotal = capped ? maxScore : rawTotal

  // 5) 落库：ai_snapshot 只读，老师终审另存
  const at = nowIso()
  const aiSnapshot = {
    model: aiResult.model,
    rubric_id: rubricId,
    rubric_version: rubricData.version,
    rubric_checksum: asString(rubricData.checksum, ''),
    scoring_strategy: engine.id,
    findings: findings,
    score_lines: scored.lines,
    ai_total_score: finalTotal,
    raw_total_score: rawTotal,
    capped: capped,
    max_score: maxScore,
    answer_length: answerText.length,
    created_at: at,
    created_by: actor.uid,
    usage: aiResult.usage,
    elapsed_ms: aiResult.elapsed_ms
  }

  const existingRows = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  })
  const existing = existingRows.length ? existingRows[0] : null
  const existingData = isPlainObject(existing && existing.data) ? existing.data : {}

  if (isPlainObject(existingData.ai_snapshot) && existingData.ai_snapshot.created_at) {
    // ai_snapshot 只读：已存档的不覆盖，避免掩盖老师已确认过的初批基线
    return fail('AI_SNAPSHOT_FROZEN', '该提交已有 AI 初批快照，不能覆盖', {
      submission_id: submissionId,
      existing_created_at: existingData.ai_snapshot.created_at,
      hint: 'AI 初批基线只读。如需重跑，请新建更正版本的提交。'
    })
  }

  if (existing) {
    let snapshotConflict = false
    const patched = await patchData('reviews', existing.id, function (data) {
      if (isPlainObject(data.ai_snapshot) && data.ai_snapshot.created_at) {
        snapshotConflict = true
        return data
      }
      data.ai_snapshot = aiSnapshot
      data.submission_id = submissionId
      return data
    })
    if (snapshotConflict) {
      return fail('AI_SNAPSHOT_FROZEN', '该提交已有 AI 初批快照，不能覆盖', {
        submission_id: submissionId
      })
    }
    if (!patched.ok) {
      return fail('REVIEW_WRITE_FAILED', 'AI 初批结果写库失败（可能被并发请求抢先写入）', {
        reason: patched.reason
      })
    }
  } else {
    try {
      // 以 submission_id 派生的固定主键防止并发插入两条 review
      await insertRow(
        'reviews',
        actor.uid,
        {
          submission_id: submissionId,
          ai_snapshot: aiSnapshot,
          teacher_snapshot: null,
          diff: [],
          candidate_pool: [],
          revision: 1
        },
        'review_' + submissionId
      )
    } catch (error) {
      return fail('REVIEW_WRITE_FAILED', 'AI 初批结果写库失败（可能被并发请求抢先写入）', {
        reason: (error && error.message) || String(error)
      })
    }
  }

  // 6) 状态推进：待初批 → 已初批（走同一状态机，不跳步）
  let transitionResult = null
  const fresh = await getById('submissions', submissionId)
  const currentState = stateOf(fresh)
  if (canTransition(currentState, SUBMISSION_STATE.INITIAL_DONE)) {
    transitionResult = await applyTransition(
      fresh,
      SUBMISSION_STATE.INITIAL_DONE,
      'AI 初批完成',
      actor
    )
  }

  let appeared = 0
  let uncertain = 0
  for (let i = 0; i < findings.length; i += 1) {
    if (findings[i].status === FINDING_STATUS.APPEARED) appeared += 1
    else if (findings[i].status === FINDING_STATUS.UNCERTAIN) uncertain += 1
  }

  await insertRow('ai_usage', actor.uid, {
    submission_id: submissionId,
    rubric_id: rubricId,
    rubric_version: rubricData.version,
    outcome: 'ok',
    finding_count: findings.length,
    appeared: appeared,
    uncertain: uncertain,
    ai_total_score: finalTotal,
    raw_total_score: rawTotal,
    capped: capped,
    usage: aiResult.usage,
    elapsed_ms: aiResult.elapsed_ms,
    model: aiResult.model,
    created_at: at
  }).catch(function () {
    return null
  })

  return ok({
    submission_id: submissionId,
    rubric_id: rubricId,
    rubric_version: rubricData.version,
    scoring_strategy: engine.id,
    ai_total_score: finalTotal,
    raw_total_score: rawTotal,
    capped: capped,
    max_score: maxScore,
    score_lines: scored.lines,
    findings: findings,
    transition: transitionResult,
    model: aiResult.model,
    elapsed_ms: aiResult.elapsed_ms,
    usage: aiResult.usage,
    note: '分数由后端按策略机械累加；uncertain 不计分，留给老师裁决。字符区间由后端定位，非模型输出。'
  })
}


async function handlePaperCompose(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可整理题目与赋分要点', { caller_role: role || '(未登记)' })
  }

  const text = asString(payload.text, '').trim()
  if (!text) return fail('BAD_ARGUMENT', '缺少要整理的题目与赋分要点（请先粘贴或输入）')
  if (text.length > paperLayout.MAX_SOURCE_CHARS) {
    return fail(
      'BAD_ARGUMENT',
      `输入过长（${text.length} 字，上限 ${paperLayout.MAX_SOURCE_CHARS} 字）；请分批整理或只保留本次要导入的题目`
    )
  }

  const prompt = paperLayout.buildComposePrompt(text)
  const aiResult = await callAiJson(prompt, { maxTokens: 8000, timeoutMs: 55000 })
  const parsed = grading.extractJsonObject(aiResult.content)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('AI_BAD_RESPONSE', 'AI 没有返回可解析的题目结构，请重试或直接手动录入', {
      sample: asString(aiResult.content, '').slice(0, 400)
    })
  }
  const structured = paperLayout.sanitizeComposedResult(parsed)
  return ok({
    structured: structured,
    model: aiResult.model,
    usage: aiResult.usage,
    elapsed_ms: aiResult.elapsed_ms
  })
}

/**
 * 清洗标准包缺采分点时：按题目信息归纳采分点（AI 归纳，只读不写库）。
 * 结果由前端标为「AI 归纳 · 待人工确认」；管理员确认并补全后才可入库。
 */
async function handlePaperRubric(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可归纳采分点', { caller_role: role || '(未登记)' })
  }

  const question = payload && payload.question && typeof payload.question === 'object' ? payload.question : null
  if (!question) return fail('BAD_ARGUMENT', '缺少题目信息（question）')
  const stem = asString(question.stem, '').trim()
  const answer = asString(question.reference_answer, '').trim()
  const analysis = asString(question.analysis, '').trim()
  if (!stem) return fail('BAD_ARGUMENT', '缺少题干，无法归纳采分点')
  if (!answer && !analysis) {
    return fail('BAD_ARGUMENT', '参考答案与解析都为空，不能凭空归纳采分点；请先补录参考答案或手工填写采分点')
  }
  if (asString(question.stem, '').length > 20000) {
    return fail('BAD_ARGUMENT', '题干过长（上限 20000 字），请只提交本题')
  }

  const prompt = paperLayout.buildRubricInferPrompt(question)
  const aiResult = await callAiJson(prompt, { maxTokens: 3000, timeoutMs: 55000 })
  const parsed = grading.extractJsonObject(aiResult.content)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('AI_BAD_RESPONSE', 'AI 没有返回可解析的采分点结构，请重试或手工填写采分点', {
      sample: asString(aiResult.content, '').slice(0, 400)
    })
  }
  const inferred = paperLayout.sanitizeInferredRubric(parsed, question.question_type)
  return ok({
    rules: inferred.rules,
    notes: inferred.notes,
    model: aiResult.model,
    usage: aiResult.usage,
    elapsed_ms: aiResult.elapsed_ms
  })
}

/**
 * 多文档综合清洗：一次提交一批相关文档（题本 / 评分标准 / 答案 / 解析…），
 * 由模型综合归类并按「一套试卷＝一份标准包」清洗成 shenlun.paper/1 结构（只读不写库）。
 * 返回的采分点规则一律 review_status=pending，必须在页面上人工核对/确认后才能入库。
 */
async function handlePaperStandardize(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可综合清洗文档', { caller_role: role || '(未登记)' })
  }

  const rawDocs = payload && Array.isArray(payload.documents) ? payload.documents : null
  if (!rawDocs || !rawDocs.length) return fail('BAD_ARGUMENT', '缺少要清洗的文档列表（documents）')
  if (rawDocs.length > paperLayout.MAX_STANDARDIZE_DOCS) {
    return fail('BAD_ARGUMENT', `一次最多提交 ${paperLayout.MAX_STANDARDIZE_DOCS} 份文档，请分批综合清洗`)
  }
  const documents = []
  let totalChars = 0
  for (let i = 0; i < rawDocs.length; i += 1) {
    const item = rawDocs[i] && typeof rawDocs[i] === 'object' ? rawDocs[i] : {}
    const name = asString(item.name, '').trim() || '文档 ' + (i + 1)
    const text = asString(item.text, '').trim()
    if (!text) {
      return fail('BAD_ARGUMENT', `文档「${name}」没有可清洗的文字（扫描版请先走 OCR）`)
    }
    totalChars += text.length
    documents.push({ name: name, text: text })
  }
  if (totalChars > paperLayout.MAX_SOURCE_CHARS) {
    return fail(
      'BAD_ARGUMENT',
      `文档合计过长（${totalChars} 字，上限 ${paperLayout.MAX_SOURCE_CHARS} 字）；请分批综合清洗`
    )
  }

  // 多步小输出：plan（归类+拆套）→ 每套 outline（题目骨架）→ material（给定资料）→ 逐题 question（答案/解析/采分点）
  // 每一步只输出很小的一段，避免单次响应达到 max_tokens 被截断。
  const mode = asString(payload && payload.mode, '').trim()
  if (mode === 'outline' || mode === 'material' || mode === 'question') {
    const set = payload && payload.set && typeof payload.set === 'object' ? payload.set : {}
    const setLabel = asString(set.set_label, '').trim() || '这一套试卷'
    const docRoles = payload && Array.isArray(payload.doc_roles) ? payload.doc_roles : []
    let prompt
    let budget
    if (mode === 'outline') {
      prompt = paperLayout.buildStandardizeOutlinePrompt(documents, set, docRoles)
      budget = { maxTokens: 4000, timeoutMs: 55000 }
    } else if (mode === 'material') {
      prompt = paperLayout.buildStandardizeMaterialPrompt(documents, set)
      // 给定资料可能到 8000 字，预算放宽避免中途截断导致整段作废
      budget = { maxTokens: 8000, timeoutMs: 55000 }
    } else {
      const question = payload && payload.question && typeof payload.question === 'object' ? payload.question : {}
      if (!asString(question.question_no, '').trim()) {
        return fail('BAD_ARGUMENT', '缺少题目编号（question.question_no）')
      }
      prompt = paperLayout.buildStandardizeQuestionPrompt(documents, set, docRoles, question)
      // 单题要逐条输出原文全部采分点/关键词节点（可到 60 条），预算放宽避免中途截断
      budget = { maxTokens: 8000, timeoutMs: 55000 }
    }
    const aiResult = await callAiJson(prompt, budget)
    const parsed = grading.extractJsonObject(aiResult.content)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const truncated = aiResult.finish_reason === 'length'
      const what = mode === 'outline' ? '题目骨架' : mode === 'material' ? '给定资料' : `「${asString(payload && payload.question && payload.question.question_no, 'Q')}」题`
      return fail(
        'AI_BAD_RESPONSE',
        truncated
          ? `AI 整理「${setLabel}」的${what}时输出达到长度上限被截断，请减少文档数量/拆分文档后重试，或按单文件清洗/手工录入`
          : `AI 整理「${setLabel}」的${what}时没有返回可解析的结构，请重试或按单文件清洗/手工录入`,
        { sample: asString(aiResult.content, '').slice(0, 400), finish_reason: aiResult.finish_reason, mode: mode }
      )
    }
    if (mode === 'outline') {
      // 标题回退顺序：模型给的正式卷名 → 规划套别 → 提交文档的文件名（去扩展名）
      const fallbackTitles = [setLabel]
        .concat(
          documents.map(function (d) {
            return paperLayout.deriveTitleFromFile(d.name)
          })
        )
        .filter(Boolean)
      const standardized = paperLayout.sanitizeStandardizeOutline(parsed, fallbackTitles)
      if (!standardized.outline || !standardized.outline.questions.length) {
        return fail('AI_EMPTY_PACK', `AI 没有从文档里识别出「${setLabel}」的题目骨架，请查看说明或按单文件清洗/手工录入`, {
          notes: standardized.notes
        })
      }
      return ok({
        outline: standardized.outline,
        notes: standardized.notes,
        set_label: setLabel,
        model: aiResult.model,
        usage: aiResult.usage,
        elapsed_ms: aiResult.elapsed_ms
      })
    }
    if (mode === 'material') {
      const standardized = paperLayout.sanitizeStandardizeMaterial(parsed)
      return ok({
        material_text: standardized.material_text,
        notes: standardized.notes,
        set_label: setLabel,
        model: aiResult.model,
        usage: aiResult.usage,
        elapsed_ms: aiResult.elapsed_ms
      })
    }
    const detail = paperLayout.sanitizeStandardizeQuestionDetail(
      parsed,
      payload && payload.question && payload.question.question_type,
      payload && payload.question && payload.question.question_no
    )
    if (!detail.detail) {
      return fail('AI_EMPTY_PACK', `AI 没有为「${setLabel}」的这道题返回可解析的答案/采分点结构，请重试或按单文件清洗/手工录入`, {
        notes: detail.notes
      })
    }
    return ok({
      question: detail.detail,
      notes: detail.notes,
      set_label: setLabel,
      model: aiResult.model,
      usage: aiResult.usage,
      elapsed_ms: aiResult.elapsed_ms
    })
  }

  const prompt = paperLayout.buildStandardizePlanPrompt(documents)
  const aiResult = await callAiJson(prompt, { maxTokens: 2500, timeoutMs: 45000 })
  const parsed = grading.extractJsonObject(aiResult.content)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const truncated = aiResult.finish_reason === 'length'
    return fail(
      'AI_BAD_RESPONSE',
      truncated
        ? 'AI 归类规划输出被截断，请减少一次提交的文档数量后重试'
        : 'AI 没有返回可解析的归类规划，请重试或按单文件清洗/手工录入',
      { sample: asString(aiResult.content, '').slice(0, 400), finish_reason: aiResult.finish_reason }
    )
  }
  const plan = paperLayout.sanitizeStandardizePlan(parsed)
  if (!plan.sets.length) {
    return fail('AI_EMPTY_PLAN', 'AI 没有从这些文档里识别出任何试卷套别，请查看说明或按单文件清洗/手工录入', {
      doc_roles: plan.doc_roles,
      notes: plan.notes
    })
  }
  return ok({
    doc_roles: plan.doc_roles,
    sets: plan.sets,
    notes: plan.notes,
    model: aiResult.model,
    usage: aiResult.usage,
    elapsed_ms: aiResult.elapsed_ms
  })
}

/* ========================================================================== */
/* 应用设置：模型 API 管理 + 应用绑定 + 云端 OCR 运行时设置                    */
/*                                                                           */
/* - 每个「模型 API 服务」= 一个 OpenAI 兼容接口（接口地址 / 模型列表地址 /     */
/*   API Key），保存前由服务端真实请求 /models 拉取可用模型，绑定只能从已拉取   */
/*   列表中选择（限制选模型）；                                                */
/* - 应用绑定：ai_grade（AI 初批）/ paper_authoring（整理清洗）/ ocr_vision     */
/*   （OCR 方案B，须模型支持图片输入）；                                       */
/* - 密钥只存服务端（app_config 系统 owner 行，secret:true），对外只回掩码；    */
/* - 旧版「AI 密钥」「OCR 方案B」配置行在管理员打开设置/首次解析时清空并写审计。 */
/* ========================================================================== */

const appConfigLib = require('./lib/config')
const modelRegistryLib = require('./lib/modelRegistry')

/** 仅管理员可进入这些接口 */
async function requireAdmin() {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN) {
    throw new AppError('FORBIDDEN', '仅管理员可操作应用配置', {
      caller_role: role || '(未登记)'
    })
  }
  return actor
}

/** 读取配置行（可能为 null）。走原生身份，绕过 RLS */
async function readConfigRow(configId) {
  const rows = await query('app_config', function (q) {
    return q.eq('id', configId).limit(1)
  })
  return rows.length ? rows[0] : null
}

async function readModelRegistryRow() {
  return readConfigRow(modelRegistryLib.MODEL_REGISTRY_CONFIG_ID)
}

async function saveModelRegistryRow(registry, actor, at) {
  const record = {
    kind: modelRegistryLib.MODEL_REGISTRY_KIND,
    services: registry.services,
    bindings: registry.bindings,
    ocr_mode: registry.ocr_mode,
    updated_by: actor.uid,
    updated_at: at,
    secret: true
  }
  let saved = false
  let errorMessage = ''
  try {
    const result = await rdb()
      .from(tableOf('app_config'))
      .upsert(
        {
          id: modelRegistryLib.MODEL_REGISTRY_CONFIG_ID,
          owner_id: appConfigLib.SYSTEM_OWNER_ID,
          data: record,
          created_at: at,
          updated_at: at
        },
        { onConflict: 'id' }
      )
      .select()
    const rows = asArray(result.data)
    if (result.error) errorMessage = String(result.error.message || result.error)
    else if (rows.length > 0) saved = true
  } catch (error) {
    errorMessage = (error && error.message) || String(error)
  }
  if (!saved) return { ok: false, error: errorMessage, record: record }
  return { ok: true, error: '', record: record }
}

/**
 * 清空旧版配置行（ai_provider_key / ocr_provider_config）。
 * 只在管理员操作时执行并写审计；返回清理结果，失败不抛错（由调用方如实标注）。
 */
async function purgeLegacyConfigRows(actor) {
  const ids = modelRegistryLib.LEGACY_CONFIG_IDS.slice()
  let rows = []
  try {
    rows = await query('app_config', function (q) {
      return q.in('id', ids)
    })
  } catch (error) {
    return { cleaned: false, ids: [], error: (error && error.message) || String(error) }
  }
  if (!rows.length) return { cleaned: false, ids: [], deleted: 0 }
  const existingIds = rows.map(function (row) { return row.id }).filter(Boolean)
  let deleted = 0
  try {
    deleted = await deleteRowsByIds('app_config', existingIds)
  } catch (error) {
    return { cleaned: false, ids: existingIds, deleted: 0, error: (error && error.message) || String(error) }
  }
  if (deleted > 0) {
    await writeAudit(actor, 'config.legacy.purge', {
      ids: existingIds,
      deleted: deleted,
      kinds: rows.map(function (row) {
        return isPlainObject(row.data) ? asString(row.data.kind, '') : ''
      })
    })
  }
  return { cleaned: deleted > 0, ids: existingIds, deleted: deleted }
}

/** 读取模型注册表（管理员操作入口会顺带清空旧版配置行、并把旧版扁平结构改写为新格式） */
async function loadModelRegistry(actor, options) {
  const opts = options && typeof options === 'object' ? options : {}
  let legacy = { cleaned: false, ids: [], deleted: 0 }
  if (opts.cleanupLegacy !== false && actor) {
    legacy = await purgeLegacyConfigRows(actor)
  }
  const row = await readModelRegistryRow().catch(function () {
    return null
  })
  let registry = modelRegistryLib.newEmptyRegistry()
  let converted = false
  if (row) {
    const read = modelRegistryLib.readRegistry(row)
    registry = read.registry
    converted = read.converted
    if (converted && actor) {
      const at = nowIso()
      registry.updated_at = registry.updated_at || at
      const saved = await saveModelRegistryRow(registry, actor, at)
      if (saved.ok) {
        await writeAudit(actor, 'config.model.convert', {
          from: 'legacy_flat_models',
          service_count: registry.services.length
        })
      }
    }
  }
  return { registry: registry, converted: converted, legacy: legacy }
}

function modelPublicState(registry, extras) {
  return modelRegistryLib.toPublicState(registry || modelRegistryLib.newEmptyRegistry(), Object.assign(
    { env: process.env },
    extras || {}
  ))
}

/**
 * 文本模型运行时解析（服务端内部）：注册表绑定 > 环境变量 DEEPSEEK_API_KEY 兜底。
 * 无可用模型时抛 AI_KEY_MISSING，由上层返回明确错误。
 */
async function resolveAiRuntime(appId) {
  let registry = modelRegistryLib.newEmptyRegistry()
  const row = await readModelRegistryRow().catch(function () {
    return null
  })
  if (row) {
    registry = modelRegistryLib.readRegistry(row).registry
  }
  let resolved = modelRegistryLib.resolveAiRuntime(registry, appId, process.env)
  // AI 个性化报告应用（ai_report）是新增的独立绑定：管理员未单独为它绑定模型、也无环境变量兜底时，
  // 自动回退到已绑定的「AI 整理/清洗」或「AI 初批」模型（只借用模型接口生成文字点评，不改分数/判定）。
  if (!resolved.ok && modelRegistryLib.normalizeAppId(appId) === 'ai_report') {
    const fallbacks = ['paper_authoring', 'ai_grade']
    for (let i = 0; i < fallbacks.length; i += 1) {
      const fallback = modelRegistryLib.resolveAiRuntime(registry, fallbacks[i], process.env)
      if (fallback.ok) {
        resolved = {
          ok: true,
          runtime: Object.assign({}, fallback.runtime, {
            app: 'ai_report',
            app_label: 'AI 个性化报告（老师终审后）',
            fallback_from: fallbacks[i]
          })
        }
        break
      }
    }
  }
  if (!resolved.ok) {
    throw new AppError(resolved.code, resolved.message, resolved.detail)
  }
  return resolved.runtime
}

/**
 * OCR 运行时设置（服务端内部）：注册表 ocr_mode 与 ocr_vision 绑定为准；
 * 未绑定回退环境变量 OCR_VISION_ENDPOINT / OCR_VISION_MODEL / OCR_VISION_API_KEY。
 */
async function readOcrRuntimeSettings() {
  let registry = modelRegistryLib.newEmptyRegistry()
  const row = await readModelRegistryRow().catch(function () {
    return null
  })
  if (row) {
    registry = modelRegistryLib.readRegistry(row).registry
  }
  return modelRegistryLib.resolveOcrRuntime(registry, process.env)
}

/**
 * 拉取一个服务的可用模型列表（GET models_url，默认由 chat/completions 地址推导 /models）。
 * 非 2xx / 非法 JSON / 缺 data 数组 / 空列表均返回带码错误，不静默降级。
 */
async function discoverServiceModels(service, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const url = asString(service && service.models_url, '').trim() ||
    modelRegistryLib.deriveModelsUrl(asString(service && service.endpoint, ''))
  const apiKey = asString(service && service.api_key, '').trim()
  if (!url) {
    const error = new Error('缺少模型列表地址（模型列表地址留空时需能从接口地址推导出 /models）')
    error.code = 'MODEL_LIST_URL_INVALID'
    throw error
  }
  if (!apiKey) {
    const error = new Error('缺少 API Key，无法拉取模型列表')
    error.code = 'MODEL_KEY_REQUIRED'
    throw error
  }
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Math.min(Math.floor(Number(opts.timeoutMs)), 30000) : 15000
  const controller = new AbortController()
  const timer = setTimeout(function () {
    controller.abort()
  }, timeoutMs)
  const startedAt = Date.now()
  let response
  let rawText = ''
  try {
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          authorization: 'Bearer ' + apiKey,
          accept: 'application/json'
        },
        signal: controller.signal
      })
      rawText = await response.text()
    } catch (error) {
      const aborted = error && error.name === 'AbortError'
      const failure = new Error(aborted ? '拉取模型列表超时' : '无法连接到模型列表接口')
      failure.code = aborted ? 'MODEL_DISCOVERY_TIMEOUT' : 'MODEL_DISCOVERY_REQUEST_FAILED'
      failure.detail = { url: url, message: (error && error.message) || String(error) }
      throw failure
    }
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    const failure = new Error('模型列表接口返回非 2xx（HTTP ' + response.status + '）')
    failure.code = 'MODEL_DISCOVERY_HTTP_ERROR'
    failure.detail = { url: url, status: response.status, body: rawText.slice(0, 400), elapsed_ms: Date.now() - startedAt }
    throw failure
  }
  let parsed = null
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    const failure = new Error('模型列表接口返回体不是合法 JSON（请确认模型列表地址是 OpenAI 兼容的 /models 接口）')
    failure.code = 'MODEL_DISCOVERY_BAD_RESPONSE'
    failure.detail = { url: url, body: rawText.slice(0, 400) }
    throw failure
  }
  const normalized = modelRegistryLib.normalizeDiscoveredModels(parsed, {
    assume_vision: service && service.assume_vision === true
  })
  if (!normalized.ok) {
    const failure = new Error(normalized.message)
    failure.code = normalized.code
    failure.detail = { url: url, keys: parsed && typeof parsed === 'object' ? Object.keys(parsed).slice(0, 12) : [] }
    throw failure
  }
  if (!normalized.models.length) {
    const failure = new Error('模型列表为空：接口没有返回任何可用模型，请核对 API Key 权限或模型列表地址')
    failure.code = 'MODEL_DISCOVERY_EMPTY'
    failure.detail = { url: url }
    throw failure
  }
  return { models: normalized.models, models_url: url, elapsed_ms: Date.now() - startedAt }
}

function failFromError(error, fallbackCode, fallbackMessage) {
  if (error && error.code) {
    return fail(error.code, error.message || fallbackMessage || String(error), error.detail || undefined)
  }
  return fail(fallbackCode || 'MODEL_REQUEST_FAILED', (error && error.message) || fallbackMessage || '模型请求失败')
}

/** 轻量文本模型连通性测试：真打一次 chat/completions 极短对话 */
async function pingTextModel(target, options) {
  const endpoint = asString(target && target.endpoint, '').trim()
  const modelName = asString(target && target.model, '').trim()
  const apiKey = asString(target && target.api_key, '').trim()
  if (!endpoint || !modelName || !apiKey) {
    const missing = new Error('模型配置不完整（接口地址 / 模型名 / 密钥缺失）')
    missing.code = 'MODEL_NOT_READY'
    throw missing
  }
  const opts = options && typeof options === 'object' ? options : {}
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Math.min(Math.floor(Number(opts.timeoutMs)), 45000) : 30000
  const controller = new AbortController()
  const timer = setTimeout(function () {
    controller.abort()
  }, timeoutMs)
  const startedAt = Date.now()
  let response
  let rawText = ''
  try {
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + apiKey
        },
        body: JSON.stringify({
          model: modelName,
          messages: [{ role: 'user', content: '连通性测试，请只回复 OK' }],
          max_tokens: 8,
          temperature: 0
        }),
        signal: controller.signal
      })
      rawText = await response.text()
    } catch (error) {
      const aborted = error && error.name === 'AbortError'
      const failure = new Error(aborted ? '模型连通性测试超时' : '无法连接到模型接口')
      failure.code = aborted ? 'MODEL_TEST_TIMEOUT' : 'MODEL_TEST_REQUEST_FAILED'
      failure.detail = { message: (error && error.message) || String(error) }
      throw failure
    }
  } finally {
    clearTimeout(timer)
  }

  const elapsedMs = Date.now() - startedAt
  if (!response.ok) {
    const failure = new Error('模型接口返回非 2xx（HTTP ' + response.status + '）')
    failure.code = 'MODEL_HTTP_ERROR'
    failure.detail = { status: response.status, body: rawText.slice(0, 400), elapsed_ms: elapsedMs }
    throw failure
  }
  let parsed = null
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    const failure = new Error('模型接口返回体不是合法 JSON（请确认填写的是 chat/completions 接口地址）')
    failure.code = 'MODEL_BAD_RESPONSE'
    failure.detail = { body: rawText.slice(0, 400), elapsed_ms: elapsedMs }
    throw failure
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.choices)) {
    const failure = new Error('模型接口返回体缺少 choices（请确认填写的是 OpenAI 兼容 chat/completions 接口地址）')
    failure.code = 'MODEL_BAD_RESPONSE'
    failure.detail = { body: rawText.slice(0, 400), elapsed_ms: elapsedMs }
    throw failure
  }
  const { contentToText } = require('./lib/ocr/vision')
  const member = parsed.choices[0] && parsed.choices[0].message ? parsed.choices[0].message : null
  return {
    status: response.status,
    model: parsed.model || modelName,
    reply: contentToText(member ? member.content : '').slice(0, 80),
    elapsed_ms: elapsedMs
  }
}

/** 查询模型 API 服务、已拉取模型列表与应用绑定（管理员；密钥只回掩码） */
async function handleConfigModelGet() {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  return ok(
    modelPublicState(loaded.registry, {
      converted: loaded.converted,
      legacy_cleaned: loaded.legacy.cleaned,
      note:
        loaded.legacy.cleaned || loaded.converted
          ? '旧版 AI 密钥 / OCR 设置已清空' +
            (loaded.converted ? '，旧模型配置已转换为「服务 + 模型列表」结构' : '') +
            '；请在下方重新录入模型 API 并绑定应用。'
          : undefined
    })
  )
}

/**
 * 新增/编辑模型 API 服务（管理员）。
 * 保存前服务端真实请求 /models 拉取可用模型列表；拉取失败默认不保存（payload.skip_discovery=true 可跳过，但无可绑定的模型）。
 * API Key 编辑时留空表示沿用已保存密钥。
 */
async function handleConfigModelSave(payload) {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  const id = asString(payload && payload.id, '').trim()
  const existing = id ? modelRegistryLib.findService(loaded.registry, id) : null
  if (id && !existing) {
    return fail('MODEL_SERVICE_NOT_FOUND', '要编辑的模型 API 服务不存在，请刷新后重试', { service_id: id })
  }

  const input = {
    name: asString(payload && payload.name, ''),
    provider: asString(payload && payload.provider, ''),
    endpoint: asString(payload && payload.endpoint, ''),
    models_url: asString(payload && payload.models_url, ''),
    api_key: asString(payload && payload.api_key, ''),
    note: asString(payload && payload.note, ''),
    assume_vision: Boolean(payload && payload.assume_vision === true),
    provider_preset: asString(payload && payload.provider_preset, ''),
    // 先选模型再保存：只保留勾选的模型（未勾选的不落库、不能绑定）；自定义服务留空=保留全部
    selected_model_ids: payload && payload.selected_model_ids
  }
  const checked = modelRegistryLib.validateServiceInput(input, existing)
  if (!checked.ok) return fail(checked.code, checked.message)

  const probe = {
    endpoint: checked.value.endpoint,
    models_url: checked.value.models_url,
    api_key: checked.value.api_key,
    assume_vision: checked.value.assume_vision
  }
  const skipDiscovery = Boolean(payload && payload.skip_discovery === true)
  let discovered = null
  let discoveryError = null
  try {
    discovered = await discoverServiceModels(probe, { timeoutMs: 15000 })
  } catch (error) {
    discoveryError = error
  }
  if (!discovered && !skipDiscovery) {
    const message = (discoveryError && discoveryError.message) || '未能拉取模型列表'
    return fail((discoveryError && discoveryError.code) || 'MODEL_DISCOVERY_FAILED', message, Object.assign(
      { models_url: probe.models_url },
      discoveryError && discoveryError.detail ? discoveryError.detail : {}
    ))
  }

  const at = nowIso()
  const result = modelRegistryLib.upsertService(loaded.registry, input, {
    id: id,
    models: discovered ? discovered.models : existing ? existing.models : [],
    modelsSource: discovered ? 'discovered' : 'skipped',
    discoveredAt: discovered ? at : existing ? existing.models_discovered_at : '',
    adminUid: actor.uid,
    at: at
  })
  if (!result.ok) return fail(result.code, result.message, result.detail)

  const saved = await saveModelRegistryRow(result.registry, actor, at)
  if (!saved.ok) {
    return fail('CONFIG_WRITE_FAILED', '模型 API 服务保存失败', {
      reason: saved.error,
      hint: '写入未返回行，通常是行级安全策略拦截或数据库不可用，请重试并查看服务端日志。'
    })
  }

  await writeAudit(actor, 'config.model.service.save', {
    service_id: result.service.id,
    created: result.created,
    name: result.service.name,
    provider: result.service.provider,
    endpoint: result.service.endpoint,
    models_url: result.service.models_url,
    provider_preset: result.service.provider_preset,
    selected_model_ids: result.service.selected_model_ids.slice(),
    discovered_model_count: discovered && Array.isArray(discovered.models) ? discovered.models.length : null,
    model_count: result.service.models.length,
    masked: result.service.masked,
    key_provided: Boolean(asString(payload && payload.api_key, '').trim()),
    skipped_discovery: !discovered,
    cleared_apps: result.cleared_apps.slice()
  })

  return ok(
    Object.assign(
      modelPublicState(result.registry, {
        legacy_cleaned: loaded.legacy.cleaned,
        note:
          (discovered
            ? '模型 API 服务已保存：接口共返回 ' +
              discovered.models.length +
              ' 个模型，已按勾选保留 ' +
              result.service.models.length +
              ' 个（' +
              result.service.models.map(function (model) { return model.id }).join('、') +
              '）；未勾选的模型不保存、不能在应用中绑定。密钥仅保存服务端，页面只显示掩码。'
            : '模型 API 服务已保存，但未拉取模型列表（' + ((discoveryError && discoveryError.message) || '已跳过') + '），绑定前请点「刷新模型」。') +
          (result.cleared_apps.length ? ' 因保留模型变化已解除绑定：' + result.cleared_apps.join('、') + '。' : '')
      }),
      {
        saved_service_id: result.service.id,
        created: result.created,
        model_count: result.service.models.length,
        cleared_apps: result.cleared_apps.slice(),
        warning: checked.warning || ''
      }
    )
  )
}

/** 刷新某个服务已拉取的模型列表（管理员） */
async function handleConfigModelRefresh(payload) {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  const serviceId = asString(payload && payload.service_id, '').trim()
  const service = modelRegistryLib.findService(loaded.registry, serviceId)
  if (!service) {
    return fail('MODEL_SERVICE_NOT_FOUND', '模型 API 服务不存在，请刷新后重试', { service_id: serviceId })
  }
  let discovered = null
  try {
    discovered = await discoverServiceModels(service, { timeoutMs: 15000 })
  } catch (error) {
    await writeAudit(actor, 'config.model.refresh', {
      service_id: serviceId,
      ok: false,
      code: (error && error.code) || 'MODEL_DISCOVERY_FAILED'
    })
    return failFromError(error, 'MODEL_DISCOVERY_FAILED', '刷新模型列表失败')
  }
  const at = nowIso()
  const result = modelRegistryLib.refreshServiceModels(loaded.registry, serviceId, {
    models: discovered.models,
    discoveredAt: at,
    adminUid: actor.uid,
    at: at
  })
  if (!result.ok) return fail(result.code, result.message, result.detail)
  const saved = await saveModelRegistryRow(result.registry, actor, at)
  if (!saved.ok) {
    return fail('CONFIG_WRITE_FAILED', '刷新模型列表保存失败', { reason: saved.error })
  }
  await writeAudit(actor, 'config.model.refresh', {
    service_id: serviceId,
    ok: true,
    discovered_model_count: discovered.models.length,
    model_count: result.service.models.length,
    selected_model_ids: result.service.selected_model_ids.slice(),
    cleared_apps: result.cleared_apps.slice()
  })
  return ok(
    Object.assign(modelPublicState(result.registry, {}), {
      service_id: serviceId,
      model_count: result.service.models.length,
      cleared_apps: result.cleared_apps.slice(),
      missing_selected: (result.missing_selected || []).slice(),
      note:
        '已刷新模型列表：接口共返回 ' +
        discovered.models.length +
        ' 个模型，按勾选保留 ' +
        result.service.models.length +
        ' 个（' +
        result.service.models.map(function (model) { return model.id }).join('、') +
        '）' +
        (result.missing_selected && result.missing_selected.length
          ? '；勾选的模型已不在接口返回中：' + result.missing_selected.join('、')
          : '') +
        (result.cleared_apps.length ? '；已解除失效绑定：' + result.cleared_apps.join('、') : '') + '。'
    })
  )
}

/** 删除模型 API 服务（管理员）：引用它的应用绑定一并解除 */
async function handleConfigModelRemove(payload) {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  const serviceId = asString(payload && payload.service_id, '').trim()
  if (!serviceId) return fail('BAD_ARGUMENT', '缺少要删除的服务 id（service_id）')
  const at = nowIso()
  const result = modelRegistryLib.removeService(loaded.registry, serviceId, { adminUid: actor.uid, at: at })
  if (!result.ok) return fail(result.code, result.message, result.detail)
  const saved = await saveModelRegistryRow(result.registry, actor, at)
  if (!saved.ok) {
    return fail('CONFIG_WRITE_FAILED', '删除模型 API 服务失败', { reason: saved.error })
  }
  await writeAudit(actor, 'config.model.remove', {
    service_id: serviceId,
    name: result.removed.name,
    masked: result.removed.masked,
    cleared_apps: result.cleared_apps.slice()
  })
  return ok(
    Object.assign(modelPublicState(result.registry, {}), {
      removed_service_id: serviceId,
      cleared_apps: result.cleared_apps.slice(),
      note:
        '模型 API 服务已删除' +
        (result.cleared_apps.length ? '；已解除绑定：' + result.cleared_apps.join('、') : '') + '。'
    })
  )
}

/** 保存应用绑定与 OCR 模式（管理员）；只能绑定服务已拉取到的模型 */
async function handleConfigModelBind(payload) {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  const patch = payload && isPlainObject(payload.bindings) ? payload.bindings : {}
  const hasOcrMode = Boolean(payload && payload.ocr_mode !== undefined && payload.ocr_mode !== null)
  const at = nowIso()
  const result = modelRegistryLib.setBindings(loaded.registry, patch, {
    ocrMode: hasOcrMode ? payload.ocr_mode : undefined,
    adminUid: actor.uid,
    at: at
  })
  if (!result.ok) return fail(result.code, result.message, result.detail)
  const saved = await saveModelRegistryRow(result.registry, actor, at)
  if (!saved.ok) {
    return fail('CONFIG_WRITE_FAILED', '应用绑定保存失败', { reason: saved.error })
  }
  await writeAudit(actor, 'config.model.bind', {
    bindings: Object.assign({}, result.registry.bindings),
    ocr_mode: result.registry.ocr_mode,
    changed_apps: result.changed.slice()
  })
  return ok(
    Object.assign(modelPublicState(result.registry, {}), {
      changed_apps: result.changed.slice(),
      note: '应用绑定已保存；下一次调用对应应用即按所选服务与模型执行。'
    })
  )
}

/** 测试某个服务的具体模型连通性（管理员）：真打接口（视觉模型带小图，文本模型发极短对话） */
async function handleConfigModelTest(payload) {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  const serviceId = asString(payload && payload.service_id, '').trim()
  const modelId = asString(payload && payload.model_id, '').trim()
  if (!serviceId || !modelId) return fail('BAD_ARGUMENT', '缺少 service_id 或 model_id')
  const service = modelRegistryLib.findService(loaded.registry, serviceId)
  if (!service) {
    return fail('MODEL_SERVICE_NOT_FOUND', '模型 API 服务不存在，请刷新后重试', { service_id: serviceId })
  }
  const model = modelRegistryLib.findServiceModel(service, modelId)
  if (!model) {
    return fail('MODEL_NOT_IN_SERVICE', '该模型不在服务已拉取的模型列表中，请先刷新模型列表', {
      service_id: serviceId,
      model_id: modelId
    })
  }

  const startedAt = Date.now()
  let outcome = null
  try {
    if (model.supports_vision) {
      const { pingVision } = require('./lib/ocr/vision')
      outcome = await pingVision(
        { endpoint: service.endpoint, model: model.id, apiKey: service.api_key },
        { timeoutMs: 30000 }
      )
    } else {
      outcome = await pingTextModel(
        { endpoint: service.endpoint, model: model.id, api_key: service.api_key },
        { timeoutMs: 30000 }
      )
    }
  } catch (error) {
    const elapsedMs = Date.now() - startedAt
    const code = (error && error.code) || 'MODEL_TEST_FAILED'
    await writeAudit(actor, 'config.model.test', {
      service_id: serviceId,
      model_id: modelId,
      ok: false,
      code: code,
      elapsed_ms: elapsedMs
    })
    return fail(code, (error && error.message) || '模型连通性测试失败', error && error.detail ? error.detail : {
      service_id: serviceId,
      model_id: modelId,
      endpoint: service.endpoint,
      elapsed_ms: elapsedMs
    })
  }

  const elapsedMs = Date.now() - startedAt
  await writeAudit(actor, 'config.model.test', {
    service_id: serviceId,
    model_id: modelId,
    ok: true,
    status: (outcome && outcome.status) || 0,
    elapsed_ms: elapsedMs
  })
  return ok({
    ok: true,
    service_id: serviceId,
    service_name: service.name,
    model_id: modelId,
    model_name: model.name,
    masked: service.masked,
    endpoint: service.endpoint,
    supports_vision: Boolean(model.supports_vision),
    status: (outcome && outcome.status) || 0,
    elapsed_ms: elapsedMs,
    reply: asString(outcome && outcome.reply, '').slice(0, 80),
    note:
      '已实际请求模型接口（' +
      (model.supports_vision ? '携带测试图片，验证图片输入' : '极短文本对话，不消耗推理额度') +
      '）。'
  })
}

/* ========================================================================== */
/* OCR 云端识别入口（方案A 云函数 Tesseract；方案B 由模型 API 绑定的视觉模型）  */
/* ========================================================================== */

/**
 * 云端 OCR 识别（老师 / 管理员）。
 * 应用内所有 OCR 入口统一走这里：清洗评分标准/试卷的扫描版 PDF、学员上传的作答图片。
 * 不修改任何业务数据；调用方核对文字后再保存到对应字段。
 */
async function handleOcrRecognize(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const ocrLib = require('./lib/ocr')

  const images = asArray(payload.images).filter(function (item) {
    return typeof item === 'string' && item.trim()
  })
  if (!images.length) return fail('BAD_ARGUMENT', '缺少 images（图片 data URL 列表）')
  const purposeRaw = asString(payload.purpose, '').trim()
  const purpose = ocrLib.OCR_PURPOSES.indexOf(purposeRaw) >= 0 ? purposeRaw : 'general'

  const settings = await readOcrRuntimeSettings()

  try {
    const result = await ocrLib.recognizeImages(images, {
      purpose: purpose,
      settings: settings,
      timeoutMs: 42000
    })
    return ok({
      purpose: purpose,
      text: result.text,
      pages: result.pages,
      provider: result.provider,
      warnings: result.warnings,
      elapsed_ms: result.elapsed_ms,
      requested_by: actor.uid
    })
  } catch (error) {
    if (error && error.code) {
      return fail(error.code, error.message || '云端 OCR 识别失败', error.detail || undefined)
    }
    throw error
  }
}

/* ========================================================================== */
/* 批改结果报告（只读生成，不重算分数）                                       */
/*                                                                           */
/* - 数据来源：AI 初批快照（findings + score_lines）与老师终审快照（rules）；   */
/*   有老师终审以终审为最终结果，同时保留 AI 初批对照与差异归因；               */
/* - 纯逻辑在 lib/gradeReport.js；本 handler 只读库/只拼装，不写库、不改快照； */
/* - 仅老师/管理员可生成。                                                     */
/* ========================================================================== */

const gradeReportLib = require('./lib/gradeReport')

/** 按提交冻结的采分点版本读取（回退题目绑定 → 最新版本），只读 */
async function loadRubricForReport(submissionData, questionData) {
  const rid =
    asString(submissionData && submissionData.rubric_id, '').trim() ||
    asString(questionData && questionData.rubric_id, '').trim()
  if (!rid) return null
  const rvRaw =
    submissionData && submissionData.rubric_version !== undefined && submissionData.rubric_version !== null
      ? submissionData.rubric_version
      : questionData && questionData.rubric_version !== undefined && questionData.rubric_version !== null
        ? questionData.rubric_version
        : ''
  const rv = Number(rvRaw)
  if (rvRaw !== '' && Number.isInteger(rv) && rv >= 1) {
    const row = await getById('rubrics', rid + '@v' + rv).catch(function () { return null })
    if (row && !isPurgedRubricRow(row)) return project(row)
  }
  const rows = (
    await queryAll('rubrics', function (q) {
      return q.eq('data->>rubric_id', rid)
    }).catch(function () {
      return []
    })
  ).filter(function (row) {
    return !isPurgedRubricRow(row)
  })
  rows.sort(function (a, b) {
    return (Number((b.data || {}).version) || 0) - (Number((a.data || {}).version) || 0)
  })
  return rows.length ? project(rows[0]) : null
}

/**
 * 根据批改结果生成报告（老师/管理员，只读）。
 * 读取提交 + 冻结采分点 + 最新审核记录（AI 初批快照 / 老师终审快照），
 * 拼装结构化「批改结果报告」与 Markdown；不重新判分、不写库、不覆盖快照。
 */
async function handleReportGradeGenerate(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const submissionId = asString(payload && payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const submissionRow = await getById('submissions', submissionId)
  if (!submissionRow) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }
  const submissionData = isPlainObject(submissionRow.data) ? submissionRow.data : {}
  const questionId = asString(submissionData.question_id, '').trim()
  const questionRow = questionId
    ? await getById('questions', questionId).catch(function () {
        return null
      })
    : null
  const question = questionRow ? project(questionRow) : {}
  const decoratedList = await enrichSubmissionItems([project(submissionRow)])
  const pages = await query('submission_pages', function (q) {
    return q.eq('data->>submission_id', submissionId).order('data->>page_no', { ascending: true })
  }).catch(function () {
    return []
  })
  const reviews = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  }).catch(function () {
    return []
  })
  const review = reviews.length ? project(reviews[0]) : {}
  const rubric = await loadRubricForReport(submissionData, isPlainObject(questionRow && questionRow.data) ? questionRow.data : {})
  const generatedAt = nowIso()

  const built = gradeReportLib.buildGradeReport({
    submission: Object.assign({}, decoratedList[0] || project(submissionRow), {
      state: stateOf(submissionRow)
    }),
    question: question,
    rubric: rubric || {},
    review: review,
    pages: projectList(pages),
    generatedAt: generatedAt
  })
  if (!built.ok) {
    return fail(built.code || 'REPORT_GENERATE_FAILED', built.message || '生成批改结果报告失败', built.detail || {
      submission_id: submissionId,
      has_ai_snapshot: isPlainObject(review.ai_snapshot),
      has_teacher_snapshot: isPlainObject(review.teacher_snapshot)
    })
  }
  return ok(
    Object.assign({}, built, {
      submission_id: submissionId,
      generated_at: generatedAt,
      requested_by: actor.uid
    })
  )
}

/* ========================================================================== */
/* AI 个性化批改报告（老师终审后生成；管理员报告管理页）                         */
/*                                                                           */
/* - 数据前提：必须已有老师终审快照（teacher_snapshot.rules），否则拒绝；       */
/* - 事实依据：gradeReport.buildGradeReport 生成的标准报告（source_kind=teacher）； */
/* - AI 只生成个性化文字点评（lib/aiReport.js 的 prompt 与 schema 校验），      */
/*   分数/判定/证据全部来自后端老师终审冻结结果；                               */
/* - 存储：ai_reports 表（id = report_<submission_id>，每份提交一份当前报告，   */
/*   重新生成覆盖同一行并递增 generation_count；删除为软删）；                    */
/* - 接口：generate（管理员/老师）、list（管理员）、get（管理员/老师）、        */
/*   remove（管理员，软删）。所有写操作留审计。                                  */
/* ========================================================================== */

const aiReportLib = require('./lib/aiReport')
const AI_REPORTS_TABLE = 'ai_reports'
const AI_REPORT_ID_PREFIX = 'report_'

/** 读取生成报告所需上下文（提交/题目/冻结采分点/最新审核记录/作答页），只读 */
async function loadGradeReportInputs(submissionId) {
  const submissionRow = await getById('submissions', submissionId)
  if (!submissionRow) {
    return {
      error: {
        code: 'SUBMISSION_NOT_FOUND',
        message: '提交记录不存在',
        detail: { submission_id: submissionId }
      }
    }
  }
  const submissionData = isPlainObject(submissionRow.data) ? submissionRow.data : {}
  const questionId = asString(submissionData.question_id, '').trim()
  const questionRow = questionId
    ? await getById('questions', questionId).catch(function () {
        return null
      })
    : null
  const question = questionRow ? project(questionRow) : {}
  const decoratedList = await enrichSubmissionItems([project(submissionRow)])
  const pages = await query('submission_pages', function (q) {
    return q.eq('data->>submission_id', submissionId).order('data->>page_no', { ascending: true })
  }).catch(function () {
    return []
  })
  const reviews = await query('reviews', function (q) {
    return q.eq('data->>submission_id', submissionId).order('created_at', { ascending: false }).limit(1)
  }).catch(function () {
    return []
  })
  const review = reviews.length ? project(reviews[0]) : {}
  const rubric = await loadRubricForReport(
    submissionData,
    isPlainObject(questionRow && questionRow.data) ? questionRow.data : {}
  )
  return {
    submissionRow: submissionRow,
    submissionData: submissionData,
    submission: Object.assign({}, decoratedList[0] || project(submissionRow), {
      state: stateOf(submissionRow)
    }),
    question: question,
    rubric: rubric || {},
    review: review,
    pages: projectList(pages)
  }
}

/**
 * 根据老师终审后的最终结果 + 标准模板，由 AI 生成贴合考生本次考试情况的个性化报告。
 * 仅管理员/老师；必须已有老师终审确认；AI 只产出文字点评，分数/判定取后端冻结结果。
 */
async function handleReportAiGenerate(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const submissionId = asString(payload && payload.submission_id, '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const inputs = await loadGradeReportInputs(submissionId)
  if (inputs.error) return fail(inputs.error.code, inputs.error.message, inputs.error.detail)

  const teacherSnapshot = isPlainObject(inputs.review.teacher_snapshot) ? inputs.review.teacher_snapshot : null
  const teacherRules = teacherSnapshot && Array.isArray(teacherSnapshot.rules) ? teacherSnapshot.rules : []
  if (!teacherSnapshot || !teacherRules.length) {
    return fail('TEACHER_REVIEW_REQUIRED', '该提交尚无老师终审确认结果，不能生成个性化报告', {
      submission_id: submissionId,
      has_ai_snapshot: isPlainObject(inputs.review.ai_snapshot),
      hint: '请先由老师在审核工作台完成终审确认，再回到报告管理生成 AI 个性化报告。'
    })
  }

  const generatedAt = nowIso()
  const baseReport = gradeReportLib.buildGradeReport({
    submission: inputs.submission,
    question: inputs.question,
    rubric: inputs.rubric,
    review: inputs.review,
    pages: inputs.pages,
    generatedAt: generatedAt
  })
  if (!baseReport.ok) {
    return fail(baseReport.code || 'REPORT_GENERATE_FAILED', baseReport.message || '无法基于老师终审结果生成标准报告', baseReport.detail || {})
  }
  if (baseReport.source_kind !== 'teacher') {
    return fail('TEACHER_REVIEW_REQUIRED', '该提交尚无老师终审确认结果，不能生成个性化报告', {
      submission_id: submissionId
    })
  }

  const prompt = aiReportLib.buildAiReportPrompt({
    baseReport: baseReport,
    answerText: asString(inputs.submissionData.answer_text, ''),
    generatedAt: generatedAt
  })

  let aiResult
  try {
    aiResult = await callAiJson(prompt, {
      maxTokens: 3000,
      timeoutMs: 50000,
      app: aiReportLib.AI_REPORT_APP_ID
    })
  } catch (error) {
    if (error instanceof AppError) {
      return fail(error.code || 'AI_REQUEST_FAILED', error.message || 'AI 生成个性化报告失败', error.detail || undefined)
    }
    throw error
  }

  const parsed = grading.extractJsonObject(aiResult.content)
  const sanitized = aiReportLib.sanitizeAiReportOutput(parsed, baseReport)
  if (!sanitized.ok) {
    return fail(
      sanitized.code || 'AI_REPORT_BAD_SCHEMA',
      sanitized.message || 'AI 返回的个性化报告结构不完整，请重试',
      Object.assign({ sample: asString(aiResult.content, '').slice(0, 400) }, sanitized.detail || {})
    )
  }
  const narrative = sanitized.narrative
  const markdown = aiReportLib.renderAiReportMarkdown({
    baseReport: baseReport,
    narrative: narrative,
    info: { model: aiResult.model, generatedAt: generatedAt, generatedBy: actor.uid }
  })

  const reportId = AI_REPORT_ID_PREFIX + submissionId
  const meta = baseReport.meta || {}
  const summary = baseReport.summary || {}
  const record = {
    kind: 'ai_report',
    submission_id: submissionId,
    student_name: meta.student_name || '',
    student_no: meta.student_no || '',
    class_name: meta.class_name || '',
    paper_title: meta.paper_title || '',
    question_no: meta.question_no || '',
    question_title: meta.question_title || '',
    question_type_label: meta.question_type_label || '',
    rubric_key: meta.rubric_key || '',
    rubric_title: meta.rubric_title || '',
    teacher_name: meta.teacher_name || '',
    teacher_time: meta.teacher_time || '',
    final_total: meta.final_total,
    max_total: meta.max_total,
    status: 'ready',
    deleted: false,
    template_version: aiReportLib.AI_REPORT_TEMPLATE_VERSION,
    template_name: aiReportLib.AI_REPORT_TEMPLATE_NAME,
    model: aiResult.model || '',
    usage: aiResult.usage || null,
    elapsed_ms: Number(aiResult.elapsed_ms) || 0,
    generated_at: generatedAt,
    generated_by: actor.uid,
    headline: narrative.headline,
    narrative: narrative,
    base: {
      meta: meta,
      summary: summary,
      rules: baseReport.rules || [],
      loss_rows: baseReport.loss_rows || [],
      diff_rows: baseReport.diff_rows || []
    },
    markdown: markdown,
    generation_count: 1,
    updated_at: generatedAt
  }

  const existing = await getById(AI_REPORTS_TABLE, reportId).catch(function () {
    return null
  })
  let savedRow = null
  let regenerated = false
  if (existing) {
    const prevCount = Number(existing.data && existing.data.generation_count) || 0
    const patched = await patchData(AI_REPORTS_TABLE, reportId, function (data) {
      return Object.assign({}, data, record, {
        generation_count: prevCount + 1,
        first_generated_at: data.first_generated_at || data.generated_at || generatedAt,
        deleted: false,
        deleted_at: null,
        deleted_by: null
      })
    }).catch(function (error) {
      return { ok: false, reason: 'error', error: error }
    })
    if (!patched.ok) {
      return fail('REPORT_WRITE_FAILED', '保存个性化报告失败', {
        submission_id: submissionId,
        reason: patched.reason || (patched.error && patched.error.message) || 'unknown'
      })
    }
    savedRow = patched.row
    regenerated = true
  } else {
    try {
      savedRow = await insertRow(
        AI_REPORTS_TABLE,
        actor.uid,
        Object.assign({}, record, { first_generated_at: generatedAt }),
        reportId
      )
    } catch (error) {
      return fail('REPORT_WRITE_FAILED', '保存个性化报告失败', {
        submission_id: submissionId,
        reason: (error && error.message) || String(error)
      })
    }
  }

  await writeAudit(actor, 'report.ai.generate', {
    submission_id: submissionId,
    report_id: reportId,
    student_name: record.student_name,
    paper_title: record.paper_title,
    question_no: record.question_no,
    model: record.model,
    final_total: record.final_total,
    max_total: record.max_total,
    template_version: record.template_version,
    regenerated: regenerated
  })

  return ok(
    Object.assign({}, project(savedRow), {
      report_id: reportId,
      regenerated: regenerated
    })
  )
}

/** 管理员：报告列表（不含已软删；最多最近 200 份，可按关键字过滤） */
async function handleReportAiList(payload) {
  await requireAdmin()
  const keyword = asString(payload && payload.keyword, '').trim().toLowerCase()
  const rows = await query(AI_REPORTS_TABLE, function (q) {
    return q.order('updated_at', { ascending: false }).limit(MAX_LIMIT)
  })
  const items = []
  for (let i = 0; i < rows.length; i += 1) {
    const data = isPlainObject(rows[i].data) ? rows[i].data : {}
    if (data.deleted === true) continue
    if (keyword) {
      const hay = [
        data.student_name,
        data.student_no,
        data.paper_title,
        data.question_no,
        data.question_title,
        data.teacher_name
      ]
        .map(function (item) {
          return asString(item, '').toLowerCase()
        })
        .join(' ')
      if (hay.indexOf(keyword) === -1) continue
    }
    items.push(
      aiReportLib.toReportListItem(
        Object.assign({}, data, {
          id: rows[i].id,
          report_id: rows[i].id,
          created_at: rows[i].created_at,
          updated_at: rows[i].updated_at
        })
      )
    )
  }
  return ok({ items: items, total: items.length, keyword: keyword })
}

/** 管理员或老师：读取单份 AI 个性化报告（完整内容含 Markdown） */
async function handleReportAiGet(payload) {
  await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const reportId = asString(payload && payload.report_id, '').trim()
  const submissionId = asString(payload && payload.submission_id, '').trim()
  let row = null
  if (reportId) row = await getById(AI_REPORTS_TABLE, reportId)
  else if (submissionId) row = await getById(AI_REPORTS_TABLE, AI_REPORT_ID_PREFIX + submissionId)
  else return fail('BAD_ARGUMENT', '缺少 report_id 或 submission_id')
  if (!row || (isPlainObject(row.data) && row.data.deleted === true)) {
    return fail('REPORT_NOT_FOUND', '报告不存在或已删除', {
      report_id: reportId,
      submission_id: submissionId
    })
  }
  const projected = project(row)
  return ok(Object.assign({}, projected, { report_id: projected.id }))
}

/** 管理员：删除报告（软删，保留行便于追溯；可重新生成恢复） */
async function handleReportAiRemove(payload) {
  const actor = await requireAdmin()
  const reportId = asString(payload && payload.report_id, '').trim()
  if (!reportId) return fail('BAD_ARGUMENT', '缺少 report_id')
  const row = await getById(AI_REPORTS_TABLE, reportId)
  if (!row || (isPlainObject(row.data) && row.data.deleted === true)) {
    return fail('REPORT_NOT_FOUND', '报告不存在或已删除', { report_id: reportId })
  }
  const at = nowIso()
  const patched = await patchData(AI_REPORTS_TABLE, reportId, function (data) {
    return Object.assign({}, data, {
      deleted: true,
      status: 'deleted',
      deleted_at: at,
      deleted_by: actor.uid
    })
  })
  if (!patched.ok) {
    return fail('REPORT_REMOVE_FAILED', '删除报告失败', {
      report_id: reportId,
      reason: patched.reason || 'unknown'
    })
  }
  const rowData = isPlainObject(patched.row && patched.row.data) ? patched.row.data : {}
  await writeAudit(actor, 'report.ai.remove', {
    report_id: reportId,
    submission_id: asString(rowData.submission_id, ''),
    student_name: asString(rowData.student_name, '')
  })
  return ok({ removed: true, report_id: reportId })
}

/* ========================================================================== */
/* 调用者身份解析（员工 或 学员）                                              */
/*                                                                           */
/* 为什么需要这一层：学员端页面（作业、提交、报告）原本只认平台员工身份，         */
/* 而真实学员没有员工身份。于是登录成功了却看不到任何功能——                   */
/* 这不是样式问题，是数据通道缺失。                                            */
/*                                                                           */
/* 设计要点：                                                                 */
/* 1. 学员 uid 用 "student:" 前缀，与员工 uid 做命名空间隔离。                  */
/*    这样同一个 submissions.student_uid 字段不会把员工和学员混在一起，         */
/*    也避免某个员工 uid 恰好等于某个学员记录 id 时串号。                       */
/* 2. 学员角色固定为 student，不受 users 表影响。                              */
/* 3. 学员的班级**只来自**自己的学员记录，不接受请求参数指定，防止跨班读取。      */
/* ========================================================================== */

/** 学员在业务数据中的 owner 键前缀 */
const STUDENT_UID_PREFIX = 'student:'

function studentOwnerKey(studentId) {
  return STUDENT_UID_PREFIX + String(studentId || '')
}

/**
 * 解析调用者。
 * 返回 { kind, actor, role, classIds, student }
 * - kind='student'：走了学员 token 通道
 * - kind='staff'：平台员工身份
 *
 * 优先看学员 token：学员没有员工身份，但同时带了 token 时以学员为准，
 * 避免有人用员工会话 + 学员 token 混用导致权限判断歧义。
 */
async function resolveActor(payload) {
  const token = presentedStudentToken(payload)

  if (token) {
    const ctx = await requireStudent(payload)
    const data = ctx.data
    const classId = asString(data.class_id, '')

    return {
      kind: 'student',
      actor: { uid: studentOwnerKey(ctx.student._id), name: asString(data.name, '') },
      role: ROLES.STUDENT,
      // 学员的班级只能来自自己的记录
      classIds: classId ? [classId] : [],
      classIdsKnown: Boolean(classId),
      student: {
        id: ctx.student._id,
        name: asString(data.name, ''),
        class_id: classId,
        class_name: asString(data.class_name, ''),
        student_no: asString(data.student_no, '')
      }
    }
  }

  const identity = requireIdentity()
  const role = await storedRole(identity.uid)
  return {
    kind: 'staff',
    actor: identity,
    role: role,
    classIds: null,
    classIdsKnown: false,
    student: null
  }
}

/** 取调用者可见的班级 ID 列表（学员 / 老师 / 管理员语义不同） */
async function visibleClassIdsFor(ctx) {
  if (ctx.kind === 'student') {
    return { classIds: ctx.classIds.slice(), enforced: true, note: ctx.classIds.length ? '' : '学员记录缺少班级' }
  }

  if (ctx.role === ROLES.STUDENT) {
    // 员工身份但角色是学员（管理员降级自测等场景）
    const classIds = await loadStudentClassIds(ctx.actor.uid)
    return {
      classIds: classIds,
      enforced: classIds.length > 0,
      note: classIds.length ? '' : 'class_members 里未找到该学员的班级'
    }
  }

  if (ctx.role === ROLES.TEACHER) {
    const classIds = await loadScopedClassIds('teacher_scopes', ctx.actor.uid)
    return { classIds: classIds, enforced: classIds.length > 0, note: classIds.length ? '' : 'teacher_scopes 为空，未做班级过滤' }
  }

  if (ctx.role === ROLES.ADMIN) {
    return { classIds: [], enforced: false, note: '管理员为全局视角' }
  }

  return { classIds: [], enforced: false, note: '角色未登记，未做范围过滤（非安全拦截）' }
}

/* ========================================================================== */

/* ========================================================================== */
/* 班级邀请码与学员登记                                                        */
/*                                                                           */
/* 为什么需要：学员不是企业员工，无法被平台自动识别，必须由老师登记名单；       */
/* 登记后学员用「邀请码 + 姓名 + 手机后四位」自助登录，老师不必逐个发密码。      */
/* ========================================================================== */

/** 确保班级有邀请码；没有则生成并写回。返回 { invite_code, created, class_row } */
async function ensureClassInviteCode(classId, actor, options) {
  const opts = options || {}
  const row = await getById('classes', classId)
  if (!row) return { ok: false, reason: 'class_not_found' }

  const data = isPlainObject(row.data) ? row.data : {}
  const existing = asString(data.invite_code, '').trim()

  if (existing && !opts.regenerate) {
    return { ok: true, invite_code: existing, created: false, row: row }
  }

  // 生成后用唯一性检查避免撞码（撞码概率极低，但重复会导致跨班登录歧义）
  let code = ''
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = studentAuth.generateInviteCode(6)
    const clash = await query('classes', function (q) {
      return q.eq('data->>invite_code', candidate).limit(1)
    })
    if (!clash.length) {
      code = candidate
      break
    }
  }

  if (!code) return { ok: false, reason: 'invite_code_generation_failed' }

  const patched = await patchData('classes', classId, function (d) {
    d.invite_code = code
    d.invite_code_updated_at = nowIso()
    d.invite_code_updated_by = actor.uid
    d.revision = (Number(d.revision) || 1) + 1
    return d
  })

  if (!patched.ok) return { ok: false, reason: patched.reason }

  // 已登记的学员要同步新邀请码，否则老学员用旧码登录会失败（分页取全量，不截断 200 人之后）
  if (existing && existing !== code) {
    const students = await queryAll('students', function (q) {
      return q.eq('data->>class_id', classId)
    })
    let syncFailures = 0
    for (const student of students) {
      const res = await patchData('students', student.id, function (d) {
        d.invite_code = code
        return d
      }).catch(function () {
        return { ok: false }
      })
      if (!res || !res.ok) syncFailures += 1
    }
    if (syncFailures > 0) {
      console.error('[api] 邀请码轮换同步学员失败数量', syncFailures)
    }
  }

  return { ok: true, invite_code: code, created: !existing, rotated: Boolean(existing), row: patched.row }
}

/** 查看或重置班级邀请码（管理员/老师） */
async function handleClassInviteCode(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可查看邀请码', { caller_role: role || '(未登记)' })
  }

  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id')

  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)

  const result = await ensureClassInviteCode(classId, actor, {
    regenerate: payload.regenerate === true
  })

  if (!result.ok) {
    return fail(
      result.reason === 'class_not_found' ? 'CLASS_NOT_FOUND' : 'INVITE_CODE_FAILED',
      result.reason === 'class_not_found' ? '班级不存在' : '邀请码处理失败',
      { class_id: classId, reason: result.reason }
    )
  }

  if (result.rotated) {
    await writeAudit(actor, 'class.inviteCode.rotate', { class_id: classId })
  }

  return ok({
    class_id: classId,
    invite_code: result.invite_code,
    created: result.created,
    rotated: result.rotated,
    note: result.rotated
      ? '已重置邀请码，旧码立即失效，已登记学员的邀请码也已同步更新。'
      : '把邀请码发给学员，配合姓名与手机后四位即可登录。'
  })
}

/** 老师登记一名学员（管理员/老师） */
async function handleClassAddStudent(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可登记学员', { caller_role: role || '(未登记)' })
  }

  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id')

  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)

  const checked = studentAuth.validateLoginInput({
    invite_code: 'PLACEHOLDER', // 邀请码来自班级，不由调用方提供
    name: payload.name,
    phone_suffix: payload.phone_suffix
  })

  if (!checked.ok) {
    const problems = checked.problems.filter(function (item) {
      return item.field !== 'invite_code'
    })
    return fail('BAD_ARGUMENT', '学员信息不完整', { problems: problems })
  }

  const normalized = checked.normalized
  const codeResult = await ensureClassInviteCode(classId, actor)
  if (!codeResult.ok) {
    return fail(
      codeResult.reason === 'class_not_found' ? 'CLASS_NOT_FOUND' : 'INVITE_CODE_FAILED',
      codeResult.reason === 'class_not_found' ? '班级不存在' : '无法为该班级生成邀请码',
      { class_id: classId, reason: codeResult.reason }
    )
  }

  const classData = isPlainObject(codeResult.row && codeResult.row.data) ? codeResult.row.data : {}

  // 同班同姓名同后四位视为重复登记
  const existing = await query('students', function (q) {
    return q.eq('data->>class_id', classId).limit(MAX_LIMIT)
  })

  const duplicate = existing.find(function (row) {
    const d = isPlainObject(row.data) ? row.data : {}
    return (
      studentAuth.normalizeName(d.name) === normalized.name &&
      studentAuth.normalizePhoneSuffix(d.phone_suffix) === normalized.phone_suffix
    )
  })

  if (duplicate) {
    return fail('STUDENT_DUPLICATE', '该学员已在此班级登记', {
      student_id: duplicate.id,
      name: normalized.name,
      hint: '如需修改信息请先停用原记录。'
    })
  }

  const at = nowIso()
  const record = await insertRow('students', actor.uid, {
    name: normalized.name,
    phone_suffix: normalized.phone_suffix,
    class_id: classId,
    class_name: asString(classData.name, ''),
    invite_code: codeResult.invite_code,
    student_no: asString(payload.student_no, '').trim(),
    status: 'active',
    created_by: actor.uid,
    created_at: at
  })

  await writeAudit(actor, 'class.addStudent', {
    class_id: classId,
    student_id: record.id,
    name: normalized.name
  })

  return ok({
    student: project(record),
    invite_code: codeResult.invite_code,
    note: '已登记。请把班级邀请码告知学员，配合姓名与手机后四位登录。'
  })
}

/** 列出班级内已登记学员（管理员/老师） */
async function handleStudentList(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可查看学员名单', { caller_role: role || '(未登记)' })
  }

  const classId = asString(payload.class_id, '').trim()
  if (!classId) return fail('BAD_ARGUMENT', '缺少 class_id')

  const scopeErr = await teacherClassScopeError(actor, role, classId)
  if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)

  const rows = await queryAll('students', function (q) {
    return q.eq('data->>class_id', classId)
  })
  rows.sort(function (a, b) { return String(a.created_at || '').localeCompare(String(b.created_at || '')) })

  // 输出时**不含**任何凭证字段（token 哈希、过期时间都不下发）
  const items = rows.map(function (row) {
    const data = isPlainObject(row.data) ? row.data : {}
    return {
      _id: row.id,
      id: row.id,
      name: asString(data.name, ''),
      phone_suffix: asString(data.phone_suffix, ''),
      student_no: asString(data.student_no, ''),
      status: asString(data.status, 'active'),
      created_at: row.created_at,
      last_login_at: asString(data.last_login_at, ''),
      has_session: Boolean(asString(data.session_token_hash, ''))
    }
  })

  return ok({ class_id: classId, items: items, total: items.length })
}

/** 停用/启用学员（管理员/老师）；停用会同时清空登录凭证 */
async function handleStudentSetStatus(payload) {
  const actor = requireIdentity()
  const role = await storedRole(actor.uid)
  if (role !== ROLES.ADMIN && role !== ROLES.TEACHER) {
    return fail('FORBIDDEN', '仅管理员或老师可操作学员状态', { caller_role: role || '(未登记)' })
  }

  const studentId = asString(payload.student_id, '').trim()
  if (!studentId) return fail('BAD_ARGUMENT', '缺少 student_id')

  if (role === ROLES.TEACHER) {
    const studentRow = await getById('students', studentId)
    if (!studentRow) return fail('STUDENT_NOT_FOUND', '学员不存在', { student_id: studentId })
    const sData = isPlainObject(studentRow.data) ? studentRow.data : {}
    const scopeErr = await teacherClassScopeError(actor, role, asString(sData.class_id, ''))
    if (scopeErr) return fail(scopeErr.code, scopeErr.message, scopeErr.detail)
  }

  const status = asString(payload.status, '').trim()
  if (status !== 'active' && status !== 'disabled') {
    return fail('BAD_ARGUMENT', 'status 只能是 active 或 disabled', { status: status })
  }

  const patched = await patchData('students', studentId, function (data) {
    data.status = status
    data.status_updated_at = nowIso()
    data.status_updated_by = actor.uid
    if (status === 'disabled') {
      // 停用即踢下线：清空 session，旧 token 立刻失效
      data.session_token_hash = ''
      data.session_expires_at = ''
    }
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })

  if (!patched.ok) {
    return fail('STUDENT_NOT_FOUND', '学员不存在或更新失败', { student_id: studentId, reason: patched.reason })
  }

  await writeAudit(actor, 'student.setStatus', { student_id: studentId, status: status })

  return ok({
    student_id: studentId,
    status: status,
    note: status === 'disabled' ? '已停用，该学员的登录凭证已失效。' : '已恢复启用。'
  })
}

/* ========================================================================== */

/* ========================================================================== */
/* 学员身份（自建，不依赖企业员工体系）                                        */
/*                                                                           */
/* 为什么必须自建：学员是培训机构的 C 端学员，不在企业通讯录里，               */
/* 拿不到平台 auth.uid()。而 owner 行级安全完全依赖 auth.uid()，              */
/* 因此学员的所有读写只能经云函数代理，用服务端原生身份写入。                  */
/*                                                                           */
/* 认证模型：班级邀请码 + 姓名 + 手机后四位，三者同时匹配才放行。              */
/* 凭证：云函数签发高熵 token，库里只存哈希，前端持有明文。                    */
/* ========================================================================== */

const studentAuth = require('./lib/studentAuth')

/** 从 payload 里取学员 token（前端存 localStorage 后随请求带上） */
function presentedStudentToken(payload) {
  return asString(payload && payload.student_token, '').trim()
}

/**
 * 校验学员身份。成功返回 { student, data }，失败抛 AppError。
 *
 * 注意：这里**不**调用 requireIdentity()，因为学员没有平台身份。
 * 但这也意味着凡是走学员通道的接口都必须显式调用本函数，
 * 不能靠平台网关注入身份——漏调就等于没鉴权。
 */
async function requireStudent(payload) {
  const token = presentedStudentToken(payload)
  if (!token) {
    throw new AppError('STUDENT_TOKEN_MISSING', '缺少学员登录凭证，请重新登录')
  }

  const tokenHash = studentAuth.hashSessionToken(token)

  // 按 token 哈希反查学员记录（data->>field 路径查询已在自检中验证可用）
  const rows = await query('students', function (q) {
    return q.eq('data->>session_token_hash', tokenHash).limit(1)
  })

  if (!rows.length) {
    throw new AppError('STUDENT_SESSION_INVALID', '登录已失效，请重新登录')
  }

  const record = rows[0]
  const data = isPlainObject(record.data) ? record.data : {}

  const check = studentAuth.validateSession({
    stored: {
      token_hash: asString(data.session_token_hash, ''),
      expires_at: asString(data.session_expires_at, '')
    },
    presentedToken: token
  })

  if (!check.valid) {
    throw new AppError('STUDENT_SESSION_INVALID', '登录已失效，请重新登录', {
      reason: check.reason,
      expires_at: check.expires_at || null
    })
  }

  if (asString(data.status, 'active') !== 'active') {
    throw new AppError('STUDENT_DISABLED', '该学员账号已停用，请联系老师')
  }

  return { student: project(record), data: data }
}

/**
 * 学员登录：姓名 + 手机后四位（班级邀请码可选，填了仍核对）。
 * Event 通道同 HTTP 通道规则一致；C 端默认走 student-api HTTP 函数。
 */
async function handleStudentLogin(payload) {
  const checked = studentAuth.validateLoginInput(payload)
  if (!checked.ok) {
    return fail('BAD_ARGUMENT', '登录信息不完整', { problems: checked.problems })
  }

  const normalized = checked.normalized
  const hasInviteCode = Boolean(normalized.invite_code)

  // 填了邀请码按邀请码查；未填按手机后四位查（再按姓名+后四位筛选）
  const candidates = await queryAll('students', function (q) {
    return hasInviteCode
      ? q.eq('data->>invite_code', normalized.invite_code)
      : q.eq('data->>phone_suffix', normalized.phone_suffix)
  })

  if (hasInviteCode && !candidates.length) {
    return fail('INVITE_CODE_NOT_FOUND', '邀请码无效，请向老师确认', {
      invite_code: normalized.invite_code
    })
  }

  const matches = studentAuth.findMatchingStudents(candidates, normalized)
  if (!matches.length) {
    // 不透露「邀请码对但姓名/手机不对」，避免被用来枚举同学信息
    return fail(
      'STUDENT_NOT_MATCHED',
      hasInviteCode
        ? '邀请码、姓名或手机后四位不匹配，请核对后重试'
        : '姓名或手机后四位不匹配，请核对后重试',
      {
        hint: '请确认姓名与手机后四位和老师登记的信息完全一致。若确认无误仍无法登录，请联系老师核对登记信息。'
      }
    )
  }
  if (matches.length > 1) {
    // 未填邀请码且同名同手机后四位有多名学员时，不擅自选一个
    return fail('STUDENT_AMBIGUOUS', '存在多名姓名与手机后四位相同的学员，请填写班级邀请码或联系老师', {
      hint: '邀请码可留空；若知道所在班级的邀请码，填上即可直接登录。'
    })
  }

  const matched = matches[0]
  const matchedData = isPlainObject(matched.data) ? matched.data : {}
  const matchedStatus = asString(matchedData.status, 'active').trim()
  if (matchedStatus && matchedStatus !== 'active') {
    return fail('STUDENT_DISABLED', '该学员已被停用，无法登录', { student_id: matched.id })
  }
  const session = studentAuth.buildSession({})
  const at = nowIso()

  // 写入 session 哈希。token 明文只返回给客户端，不落库。
  const patched = await patchData('students', matched.id, function (data) {
    data.session_token_hash = session.token_hash
    data.session_issued_at = session.issued_at
    data.session_expires_at = session.expires_at
    data.last_login_at = at
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })

  if (!patched.ok) {
    return fail('STUDENT_LOGIN_WRITE_FAILED', '登录凭证写入失败，请重试', {
      reason: patched.reason
    })
  }

  await writeAudit(
    { uid: 'student:' + matched.id, name: normalized.name },
    'student.login',
    {
      student_id: matched.id,
      class_id: asString(matchedData.class_id, ''),
      name: normalized.name
    }
  )

  return ok({
    student_token: session.token,
    expires_at: session.expires_at,
    student: {
      id: matched.id,
      name: asString(matchedData.name, ''),
      class_id: asString(matchedData.class_id, ''),
      class_name: asString(matchedData.class_name, ''),
      student_no: asString(matchedData.student_no, '')
    },
    note: '凭证 7 天内有效，换设备需重新登录。'
  })
}

/** 校验当前学员凭证是否仍有效 */
async function handleStudentMe(payload) {
  const ctx = await requireStudent(payload)
  const data = ctx.data

  const expiresAt = asString(data.session_expires_at, '')
  const remaining = Date.parse(expiresAt) - Date.now()

  return ok({
    signed_in: true,
    student: {
      id: ctx.student._id,
      name: asString(data.name, ''),
      class_id: asString(data.class_id, ''),
      class_name: asString(data.class_name, ''),
      student_no: asString(data.student_no, '')
    },
    expires_at: expiresAt,
    remaining_ms: Number.isFinite(remaining) ? remaining : null
  })
}

/** 学员退出：清空 session 哈希，使旧 token 立即失效 */
async function handleStudentLogout(payload) {
  const ctx = await requireStudent(payload)

  const patched = await patchData('students', ctx.student._id, function (data) {
    data.session_token_hash = ''
    data.session_expires_at = ''
    data.logged_out_at = nowIso()
    data.revision = (Number(data.revision) || 1) + 1
    return data
  })

  return ok({
    logged_out: patched.ok,
    note: patched.ok ? '已退出，凭证立即失效。' : '退出时写入失败，但本地凭证应已清除。'
  })
}

/* ========================================================================== */


/* ========================================================================== */

/* 分发表与入口                                                               */
/* ========================================================================== */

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
