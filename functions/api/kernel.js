'use strict'

/**
 * functions/api/kernel.js
 *
 * 入口运行时内核（自 functions/api/index.js 抽出，行为与文本语义保持不变）：
 * 平台配置/SDK、统一返回与异常、基础工具、数据访问原语（PostgREST）、状态机执行、
 * 身份与可见范围、整卷/页面投影、审计与学员凭证校验。
 *
 * 所有共享纯逻辑只经 ./modules/* 领域门面引用；本模块不持有密钥、不写死 envId。
 * index.js 通过 require('./kernel') 获取这些能力并注入各 handlers 组。
 */

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const cloudbase = require('@cloudbase/node-sdk')
const { normalizeRuleCode } = require('./modules/rubric')
const submissionModule = require('./modules/submission')
const assignmentMerge = submissionModule.assignmentMerge
const paperSubmissionLib = submissionModule.paperSubmission
const paperRules = require('./modules/paper').rules
const rubricDraft = require('./modules/rubric').draft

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

/** 提交状态机唯一真值：shared/contracts/submission.json（经 lib/shared 同源同步） */
const {
  SUBMISSION_STATE,
  STATES,
  TRANSITIONS,
  STATE_TIMESTAMP_FIELD,
  REVIEW_QUEUE_STATES: SHARED_REVIEW_QUEUE_STATES,
  STUDENT_TODO_STATES: SHARED_STUDENT_TODO_STATES
} = submissionModule.state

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

const REVIEW_QUEUE_STATES = SHARED_REVIEW_QUEUE_STATES
const STUDENT_TODO_STATES = SHARED_STUDENT_TODO_STATES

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
  return submissionModule.envelope.ok(data)
}

function fail(code, message, detail) {
  return submissionModule.envelope.fail(code, message, detail)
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
  return baseUtil.asString(value, fallback)
}

function asArray(value) {
  return baseUtil.asArray(value)
}

function toScore(value) {
  return baseUtil.toScore(value)
}

function isPlainObject(value) {
  return baseUtil.isPlainObject(value)
}

function pickLimit(value, fallback) {
  return baseUtil.pickLimit(value, fallback, MAX_LIMIT)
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
  return identityPolicy.normalizeRole(data.role)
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

/** 读取 teacher_scopes 里的班级 id（去重由身份策略纯内核统一实现） */
async function loadScopedClassIds(logicalName, uid) {
  if (!uid) return []
  const rows = await query(logicalName, function (q) {
    return q.eq('data->>teacher_uid', uid).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  return identityPolicy.extractClassIds(rows)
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

/** 读取 class_members 里的班级 id（去重由身份策略纯内核统一实现） */
async function loadStudentClassIds(uid) {
  if (!uid) return []
  const rows = await query('class_members', function (q) {
    return q.eq('data->>user_uid', uid).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  return identityPolicy.extractClassIds(rows)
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
 * 返回给前端前去掉作答图片本体（image_data data URL 每页可达 1MB+，整卷多页/同一页被多题
 * 派生引用时响应体容易超过网关限制被拒），保留 has_image 标记；图片按页走 page.image 单独读取。
 */
/** 页面投影（剥离 image_data / 派生页回退来源页 / 软删除过滤）唯一实现在共享内核 */
function stripPageImage(page) {
  return sharedPageView.stripPageImage(page)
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
  return identityVisibility.stripTeacherOnlyFields(item)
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

/* ========================================================================== */
/* transition                                                                 */
/* ========================================================================== */


/* ========================================================================== */
/* submission.create                                                          */
/* ========================================================================== */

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
/** 规范化作答要求：兼容数组与多行文本（纯内核 shared/backend/paper/rules.js） */
function normalizeRequirements(raw) {
  return paperRules.normalizeRequirements(raw)
}

/** 校验并解析绑定的采分点版本；未指定时取该 rubric 的最高版本 */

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
  return paperRules.paperQuestionNumber(questionNo)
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
/** 把试卷的给定资料作为学员可见材料补到作业上（纯内核 shared/backend/paper/rules.js） */
/** 把试卷的给定资料作为学员可见材料补到作业上（纯内核 shared/backend/submission/paperProjection.js） */
function applyPaperMaterial(item, paperRow) {
  return submissionModule.paperProjection.attachPaperMaterial(item, paperRow)
}

function projectPaper(row) {
  return paperRules.projectPaper(row)
}

async function nextQuestionNo(paperId) {
  const rows = await query('questions', function (q) {
    return q.eq('data->>paper_id', paperId).limit(MAX_LIMIT)
  }).catch(function () {
    return []
  })
  return paperRules.pickNextQuestionNo(rows)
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

/**
 * paper.recycleList —— 回收站列表（仅管理员/老师）。
 *
 * 返回所有 is_deleted=true 的试卷（附带题目数、已删题数、是否已关联作业/提交，
 * 便于前端提示「有发布/提交的记录不能彻底删除」）。
 */

/**
 * paper.restore —— 从回收站恢复试卷（连同被一起删除的题目）。
 * 清除 is_deleted / deleted_at / deleted_by，写审计 paper.restore。
 */

/**
 * paper.purge —— 回收站里「彻底删除」：物理删除试卷、本卷题目及配套采分点。
 *
 * 保护：
 * - 只能对 is_deleted=true（已在回收站）的试卷执行，题库中的试卷必须先删除移入回收站；
 * - 本卷题目仍有作业（assignments）或提交（submissions）时拒绝（保留历史成绩）；
 * - 审计 paper.purge 保留在 audit_logs；数据库物理行真正删除。
 */

/* ========================================================================== */
/* 清洗导入未就绪题（草稿）：先以试卷维度记录，进入试卷修改，审核后可强制写入   */
/*                                                                           */
/* 为什么需要：清洗面板点「并入题库」时，未满足入库条件的题（题干/满分缺失、   */
/* 采分点待确认、分值未闭合等）以前会被静默跳过；现在全部以 pending_import 草稿 */
/* 存进 questions 表并归属同一份试卷：已就绪的照常入库，未就绪的进入试卷页修改， */
/* 管理员审核后也可「直接写入」（强制确认并记录审计，底线是题干/判据/分值仍在）。 */
/* 草稿题不是正式题目：question.list / 学员端 / 发布作业都不应把它当可用题目。   */
/* ========================================================================== */






/**
 * 草稿题的未满足条件清单。
 * hard=true：连「审核后直接写入」都不能缺的底线（题干、采分点判据、每题分值）；
 * hard=false：可通过正常修改解决，管理员审核后也可放宽（待确认、缺负面示例、分值未闭合、满分缺失等）。
 */
/** 草稿题未满足条件清单：判定规则唯一实现在 shared/backend/rubric/draft.js */





/**
 * question.draftSave —— 新建/修改一道「待修改」草稿题（清洗导入未就绪的题）。
 * 允许题干/满分/采分点缺失（先记录），返回最新未满足条件清单。
 */

/**
 * question.finalize —— 把「待修改」草稿题正式写入题库：
 * - mode=strict（默认）：必须全部条件满足（规则全确认、分值闭合、判据/负面示例齐全），否则返回问题清单；
 * - mode=reviewed（管理员审核后直接写入）：需 confirm_reviewed=true，自动把规则标为人工确认，
 *   放宽待确认/缺负面示例/分值未闭合/满分缺失等条件，但题干、采分点判据与每条分值仍是底线；
 *   放过的条件写入 rubric.override_issues 与审计，绝不静默。
 * - mode=question_only（只导入题目、不建采分点）：题面齐全（题干 + 满分）即可转正，
 *   采分点稍后在试卷详情逐题导入；记录 import_mode='question_only' 与审计。
 */

/**
 * question.create —— 在某一套试卷下新建一道题。
 *
 * 新模型：题库按「一套试题」管理 —— 题目归属 paper_id，先建题，
 * 采分点稍后由「导入采分点」挂到题上（rubric_id / rubric_version 可暂时为空）。
 * 发布给班级前由 assignment.create 强制检查采分点已绑定。
 */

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

/** question.list —— 题库列表；学员看不到参考答案与命题意图 */

/**
 * 汇总每题的发班数与提交数。
 *
 * 为什么在服务端算：前端若自己拉全部 submissions 再聚合，
 * 数据量一大就会卡；而且学员端也不该拿到全量提交。
 */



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

/**
 * 按「试卷」维度整套发布：把本卷全部正式题目一次发给同一个班级。
 *
 * 约束：
 * - 待修改草稿题（pending_import）尚未入库：整套不可发布，先提示补全；
 * - 任一题未绑定采分点或绑定版本缺失：整套不可发布（先整体校验，避免只发一半）；
 * - 已发给该班的题目跳过；全部已发则报 ASSIGNMENT_ALREADY_PUBLISHED。
 * 每道题仍各写一条 assignments（保持「题是一等对象」与既有提交/批改链路不变）。
 */

/* ========================================================================== */
/* assignment.list                                                            */
/* ========================================================================== */

/**
 * 把「发布记录」与「题」合并成前端可直接渲染的一条作业。
 *
 * 因为 assignment 只是指针，不含题干，所以列表必须 join questions，
 * 否则学员端拿到的作业只有标题、没有题目内容。
 */


/* ========================================================================== */
/* submission.list / submission.get                                           */
/* ========================================================================== */

/**
 * 给提交记录补全可读信息（学员 / 班级 / 试卷 / 题号 / 题目标题 / 采分点）：
 * 数据量变大后只显示「未命名作业 + sub_xxx」无法分辨是谁、哪道题，列表按此生成标签。
 * 只做关联读取，不修改任何提交字段。
 */



/**
 * 读取单页作答图片（老师/管理员）：按 page_id 单独返回一页 image_data，避免整卷批阅/报告
 * 一次下发多页 base64 导致响应超限；仍受教师班级范围约束。
 */

/**
 * 老师/管理员修正学员提交的作答文本（AI 初批前）。
 *
 * 为什么需要：学员拍照上传手写作答，浏览器 OCR 识别可能有误差；
 * 老师应在 AI 初批前对照作答图片核对并按需修正转录文字。
 * 限制：已有 AI 初批快照（ai_snapshot）时不可再改，避免评分依据与存档不一致。
 */

/**
 * 基于旧提交新建「更正版本」并重新进入待初批。
 *
 * 为什么需要：AI 初批快照只读（铁律：历史基线不可覆盖，保证审计与老师确认可追溯）。
 * 需要重跑 AI 初批时，不覆盖旧快照，而是克隆一份新的提交（同一学员、题目、采分点快照
 * 与作答文字/作答图片），走状态机 draft → queued_initial，之后在 AI 初批页对新提交运行。
 *
 * 权限：管理员/老师可操作；学员只能更正自己的提交。
 */

/* ========================================================================== */
/* report.paper.get —— 标准化报告原始数据包（只读，不在服务端算分）             */
/* ========================================================================== */


/**
 * 取一份「套卷报告」所需的原始数据：锚点提交 -> 所属题目 -> 同卷全部题目 ->
 * 该学员每道题最新非草稿提交 -> 该提交的复核快照/作答页/采分点快照。
 *
 * 报告文本与分数由前端/纯逻辑层按固定模板从「老师确认快照」拼装：
 * 这里只负责按权限取数，绝不把未确认的题目伪装成已确认，也不偷偷算分。
 */

/* ========================================================================== */
/* review.get / review.save                                                   */
/* ========================================================================== */


const reviewDiff = require('./modules/review')


/**
 * 整卷提交（整份上传 → 按题切分）：把各题子提交的老师终审结果汇总到父提交。
 * 只汇总后端已落库的 final_score 与老师确认快照数量，不重新计算分数。
 */

/**
 * 整卷提交批阅数据包（老师/管理员）：父提交 + 各题切分子提交 + 图片 + 已有审核快照。
 * submission_id 可传父提交 id 或任一子提交 id。
 */


/* ========================================================================== */
/* class.list / class.members                                                 */
/* ========================================================================== */




/* ========================================================================== */
/* stats                                                                      */
/* ========================================================================== */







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


/** 把审计 detail 压成一行可读摘要（只取前几个标量字段，不泄露长文本） */

/**
 * ops.status（仅管理员）—— 运行状态 / 运营自检：
 * 1. 数据库连通性与各表行数（失败的表单独列在 table_errors，不掩盖）；
 * 2. 最近审计写入（audit_logs 最新 30 条：谁在何时做了什么 action、对象是谁）；
 * 3. 最近 AI 调用（ai_usage 最新 15 条：模型 / 耗时 / 结果 / token）；
 * 4. 数据一致性提醒：未绑定采分点的题、找不到试卷的题、空试卷等。
 * 只读、不写库、不返回任何密钥。
 */
/* rubric.*                                                                   */
/* ========================================================================== */

/** 校验 rubric 文档结构；四项校验已在导入器做过，这里只做入库前的结构兜底 */
/** 采分点文档校验（四项校验唯一实现在 shared/backend/rubric/schema.js，经领域模块门面引用） */
function validateRubricDocument(rubric) {
  return require('./modules/rubric').validateRubricDocument(rubric)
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

const grading = require('./modules/grading')
const paperLayout = require('./modules/paper')
const modelModule = require('./modules/model')
const sharedModelChat = modelModule.chat
const sharedModelPing = modelModule.ping
const sharedModelRouting = modelModule.routing
const sharedPageView = submissionModule.pageView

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

/** 调用模型（评分取证）。密钥来自应用配置或环境变量，绝不进前端或源码 */

/** 评分取证的可调预算调用（仅在输出被截断/为空时用于放大输出上限重试） */

/**
 * AI 初批主流程。
 *
 * 输入：submission_id + rubric_id (+ version)；答案文本从 submission.data.answer_text 取，
 *      或由 payload.answer_text 显式提供（OCR 通路尚未接入，见 HANDOFF）。
 * 输出：取证结果 + 后端机械计分 + 证据定位；结果落库为 reviews.ai_snapshot（只读基线）。
 */



/**
 * 清洗标准包缺采分点时：按题目信息归纳采分点（AI 归纳，只读不写库）。
 * 结果由前端标为「AI 归纳 · 待人工确认」；管理员确认并补全后才可入库。
 */

/**
 * 多文档综合清洗：一次提交一批相关文档（题本 / 评分标准 / 答案 / 解析…），
 * 由模型综合归类并按「一套试卷＝一份标准包」清洗成 shenlun.paper/1 结构（只读不写库）。
 * 返回的采分点规则一律 review_status=pending，必须在页面上人工核对/确认后才能入库。
 */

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

const appConfigLib = require('./modules/admin/config')
const modelRegistryLib = require('./modules/model').registry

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



/**
 * 清空旧版配置行（ai_provider_key / ocr_provider_config）。
 * 只在管理员操作时执行并写审计；返回清理结果，失败不抛错（由调用方如实标注）。
 */

/** 读取模型注册表（管理员操作入口会顺带清空旧版配置行、并把旧版扁平结构改写为新格式） */


/**
 * 文本模型运行时解析（服务端内部）：注册表绑定 > 环境变量 DEEPSEEK_API_KEY 兜底。
 * 无可用模型时抛 AI_KEY_MISSING，由上层返回明确错误。
 */

/**
 * OCR 运行时设置（服务端内部）：注册表 ocr_mode 与 ocr_vision 绑定为准；
 * 未绑定回退环境变量 OCR_VISION_ENDPOINT / OCR_VISION_MODEL / OCR_VISION_API_KEY。
 */

/**
 * 拉取一个服务的可用模型列表（GET models_url，默认由 chat/completions 地址推导 /models）。
 * 非 2xx / 非法 JSON / 缺 data 数组 / 空列表均返回带码错误，不静默降级。
 */

function failFromError(error, fallbackCode, fallbackMessage) {
  return submissionModule.envelope.failFromError(error, fallbackCode, fallbackMessage)
}

/** 轻量文本模型连通性测试：真打一次 chat/completions 极短对话 */

/** 查询模型 API 服务、已拉取模型列表与应用绑定（管理员；密钥只回掩码） */

/**
 * 新增/编辑模型 API 服务（管理员）。
 * 保存前服务端真实请求 /models 拉取可用模型列表；拉取失败默认不保存（payload.skip_discovery=true 可跳过，但无可绑定的模型）。
 * API Key 编辑时留空表示沿用已保存密钥。
 */

/** 刷新某个服务已拉取的模型列表（管理员） */

/** 删除模型 API 服务（管理员）：引用它的应用绑定一并解除 */

/** 保存应用绑定与 OCR 模式（管理员）；只能绑定服务已拉取到的模型 */

/** 测试某个服务的具体模型连通性（管理员）：真打接口（视觉模型带小图，文本模型发极短对话） */

/* ========================================================================== */
/* OCR 云端识别入口（方案A 云函数 Tesseract；方案B 由模型 API 绑定的视觉模型）  */
/* ========================================================================== */

/**
 * 云端 OCR 识别（老师 / 管理员）。
 * 应用内所有 OCR 入口统一走这里：清洗评分标准/试卷的扫描版 PDF、学员上传的作答图片。
 * 不修改任何业务数据；调用方核对文字后再保存到对应字段。
 */

/* ========================================================================== */
/* 批改结果报告（只读生成，不重算分数）                                       */
/*                                                                           */
/* - 数据来源：AI 初批快照（findings + score_lines）与老师终审快照（rules）；   */
/*   有老师终审以终审为最终结果，同时保留 AI 初批对照与差异归因；               */
/* - 纯逻辑在 lib/gradeReport.js；本 handler 只读库/只拼装，不写库、不改快照； */
/* - 仅老师/管理员可生成。                                                     */
/* ========================================================================== */

const gradeReportLib = require('./modules/report').gradeReport

/** 按提交冻结的采分点版本读取（回退题目绑定 → 最新版本），只读 */

/**
 * 根据批改结果生成报告（老师/管理员，只读）。
 * 读取提交 + 冻结采分点 + 最新审核记录（AI 初批快照 / 老师终审快照），
 * 拼装结构化「批改结果报告」与 Markdown；不重新判分、不写库、不覆盖快照。
 */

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

const aiReportLib = require('./modules/report').aiReport
const AI_REPORTS_TABLE = 'ai_reports'
const AI_REPORT_ID_PREFIX = 'report_'

/** 读取生成报告所需上下文（提交/题目/冻结采分点/最新审核记录/作答页），只读 */

/**
 * 根据老师终审后的最终结果 + 标准模板，由 AI 生成贴合考生本次考试情况的个性化报告。
 * 仅管理员/老师；必须已有老师终审确认；AI 只产出文字点评，分数/判定取后端冻结结果。
 */

/** 管理员：报告列表（不含已软删；最多最近 200 份，可按关键字过滤） */

/** 管理员或老师：读取单份 AI 个性化报告（完整内容含 Markdown） */

/** 管理员：删除报告（软删，保留行便于追溯；可重新生成恢复） */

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
/** 可见班级范围：角色/学员身份决策统一走 shared/backend/identity/policy.js（此处只负责取数） */
async function visibleClassIdsFor(ctx) {
  if (ctx.kind === 'student') return identityPolicy.visibleClassScope(ctx)
  if (ctx.role === ROLES.STUDENT) {
    const loaded = await loadStudentClassIds(ctx.actor.uid)
    return identityPolicy.visibleClassScope(ctx, loaded)
  }
  if (ctx.role === ROLES.TEACHER) {
    const loaded = await loadScopedClassIds('teacher_scopes', ctx.actor.uid)
    return identityPolicy.visibleClassScope(ctx, loaded)
  }
  return identityPolicy.visibleClassScope(ctx)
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

/** 老师登记一名学员（管理员/老师） */

/** 列出班级内已登记学员（管理员/老师） */

/** 停用/启用学员（管理员/老师）；停用会同时清空登录凭证 */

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

const studentAuth = require('./modules/identity').studentAuth
const identityPolicy = require('./modules/identity').policy
const identityVisibility = require('./modules/identity').visibility
const baseUtil = require('./modules/base')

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

/** 校验当前学员凭证是否仍有效 */

/** 学员退出：清空 session 哈希，使旧 token 立即失效 */

/* ========================================================================== */


/* ========================================================================== */

/* 分发表与入口                                                               */
/* ========================================================================== */

module.exports = {
  AI_ENDPOINT,
  AI_MAX_ANSWER_CHARS,
  AI_MODEL,
  AI_REPORT_ID_PREFIX,
  AI_REPORTS_TABLE,
  AI_TIMEOUT_MS,
  aiReportLib,
  allowedTransitions,
  APP_VERSION,
  appConfigLib,
  AppError,
  applyPaperMaterial,
  applyTransition,
  asArray,
  assignmentMerge,
  asString,
  ATTRIBUTIONS,
  baseUtil,
  BUCKET,
  cachedApp,
  CANDIDATE_POOL_ATTRIBUTIONS,
  canTransition,
  cloudbase,
  COLLECTIONS,
  COLLECTIONS_EXPECTED,
  countRows,
  countRowsByQuestionIds,
  crypto,
  currentIdentity,
  dbError,
  deleteRowsByIds,
  DIFF_ATTRIBUTION,
  ensureClassInviteCode,
  fail,
  failFromError,
  FINDING_STATUS,
  fs,
  getApp,
  getById,
  getManyByIds,
  gradeReportLib,
  grading,
  hasAnyAdmin,
  identityPolicy,
  identityVisibility,
  insertRow,
  isPlainObject,
  isPurgedRubricRow,
  loadPlatformConfig,
  loadScopedClassIds,
  loadStudentClassIds,
  MAX_LIMIT,
  modelModule,
  modelRegistryLib,
  newId,
  nextQuestionNo,
  normalizeRequirements,
  normalizeRuleCode,
  nowIso,
  ok,
  paperLayout,
  paperQuestionNumber,
  paperRules,
  paperSubmissionLib,
  patchData,
  path,
  pickLimit,
  PLATFORM_CONFIG,
  presentedStudentToken,
  project,
  projectList,
  projectListForStudent,
  projectPaper,
  query,
  queryAll,
  rdb,
  readJsonIfExists,
  requireAdmin,
  requireIdentity,
  requireStaffRole,
  requireStudent,
  resolveActor,
  REVIEW_QUEUE_STATES,
  reviewDiff,
  ROLE_WHITELIST,
  ROLES,
  rubricDraft,
  SHARED_REVIEW_QUEUE_STATES,
  SHARED_STUDENT_TODO_STATES,
  sharedModelChat,
  sharedModelPing,
  sharedModelRouting,
  sharedPageView,
  sortQuestionsByNo,
  STATE_TIMESTAMP_FIELD,
  stateOf,
  STATES,
  storedRole,
  stripPageImage,
  stripTeacherOnlyFields,
  STUDENT_TODO_STATES,
  STUDENT_UID_PREFIX,
  studentAuth,
  studentOwnerKey,
  SUBMISSION_STATE,
  submissionModule,
  tableOf,
  TEACHER_ONLY_FIELDS,
  teacherClassScopeError,
  toScore,
  TRANSITIONS,
  validateRubricDocument,
  visibleClassIdsFor,
  writeAudit
}
