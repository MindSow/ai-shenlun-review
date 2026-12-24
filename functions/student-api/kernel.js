'use strict'

/**
 * 学员端公网 API（HTTP 云函数）。
 *
 * 为什么需要它：
 * 平台的 Event 云函数**强制携带企业员工身份**，未登录调用会被 Rego 拒绝
 * （返回 SES_APP_FUNCTION_ERROR）。而培训机构的学员是 C 端学生，不在企业通讯录里，
 * 永远拿不到员工身份。HTTP 函数挂在应用域名的公网路径上，不依赖 CloudBase 会话，
 * 由本函数自己用学员 token 验证身份——这是让真实学员可用 H5 的唯一可行通道。
 *
 * 安全边界（必须严格遵守，因为 node-sdk 原生身份绕过了 RLS）：
 * 1. 除 student.login 外，每个 action 都必须携带有效 student_token；
 * 2. 学员只能读写「自己班级」与「自己的提交」，班级取自学员记录，不接受请求参数；
 * 3. 学员只能把提交从草稿推进到「待初批」，不能自己推进到审核/报告阶段；
 * 4. 不返回任何 token 哈希、过期时间之类内部字段。
 */

const http = require('node:http')
const { readFile } = require('node:fs/promises')
const path = require('node:path')
const cloudbase = require('@cloudbase/node-sdk')
const studentAuth = require('./modules/identity').studentAuth
const studentModelModule = require('./modules/model')
const studentVisibility = require('./modules/identity').visibility
const submissionModule = require('./modules/submission')
const paperEnvelope = submissionModule.envelope
const paperProjection = submissionModule.paperProjection
const assignmentMerge = submissionModule.assignmentMerge
const paperAsyncUtil = submissionModule.asyncUtil
const paperSubmissionShared = studentModelModule.paperSubmission
const paperSubmissionLib = studentModelModule.paperSubmission
const paperOrientationLib = studentModelModule.paperOrientation
const paperAutoAssignLib = studentModelModule.paperAutoAssign
const paperQualityLib = studentModelModule.paperQuality
const paperAnchorLib = studentModelModule.paperAnchor
const ocrModule = require('./modules/ocr')
const tencentOcrLib = ocrModule.tencentOcr
const sharedModelVision = studentModelModule.vision
const sharedPageView = studentModelModule.pageView
const imagingPrompts = require('./modules/imaging/prompts.js')

// CloudBase HTTP 函数由平台注入 PORT；历史约定为 9000，保留兜底以便本地直跑
const PORT = Number(process.env.PORT) || 9000
// 作答图片以 base64 data URL 逐页上传：压缩后的单页一般 150–600KB，请求体上限放到 6MB
const MAX_BODY_BYTES = 6 * 1024 * 1024
const MAX_LIMIT = 100
// 单页图片解码后上限、单次提交最多页数
const MAX_PAGE_BYTES = 3 * 1024 * 1024
const MAX_SUBMISSION_PAGES = 6
/** 整卷提交一次上传整套作答图片：页数上限放宽到 12（切分到各题后每题仍受常规限制约束） */
const MAX_PAPER_PAGES = paperSubmissionLib.MAX_PAPER_PAGES
const PAGE_MIME_ALLOWED = ['image/jpeg', 'image/png', 'image/webp']

/* ------------------------------------------------------------------ */
/* 平台配置与数据表解析                                                 */
/* ------------------------------------------------------------------ */

let configPromise = null

async function loadConfig() {
  if (!configPromise) {
    configPromise = (async () => {
      const dir = __dirname
      try {
        const raw = await readFile(path.join(dir, 'cloudbase-config.json'), 'utf8')
        const cfg = JSON.parse(raw)
        return {
          envId: cfg.env_id || '',
          collections: cfg.collections || {},
          loaded: true
        }
      } catch (error) {
        // 本地或无注入时退化为逻辑表名（PG 物理表名与逻辑名一致）
        return { envId: '', collections: {}, loaded: false }
      }
    })()
  }
  return configPromise
}

let dbPromise = null

async function getDb() {
  if (!dbPromise) {
    dbPromise = (async () => {
      const cfg = await loadConfig()
      const app = cloudbase.init(
        cfg.envId ? { env: cfg.envId } : { env: cloudbase.SYMBOL_CURRENT_ENV }
      )
      return { db: app.rdb(), cfg }
    })()
  }
  return dbPromise
}

async function tableOf(logicalName) {
  const { cfg } = await getDb()
  const mapped = cfg.collections && cfg.collections[logicalName]
  return typeof mapped === 'string' && mapped ? mapped : logicalName
}

/**
 * 查询构造器兼容注意：
 * `@cloudbase/node-sdk` 的 `rdb().from(...)` 返回的是自定义 thenable（只定义了 then，没有 .catch）。
 * 直接链式 `.catch(...)` 会抛 `TypeError: ...catch is not a function`，顶层变成 INTERNAL_ERROR。
 * 所以「失败可忽略」的查询一律经下面的 async 封装 try/catch await。
 */
async function queryRowsOrEmpty(builder, scope) {
  try {
    const result = await builder
    if (result && result.error) {
      logInternalError(scope || 'queryRowsOrEmpty', result.error)
      return []
    }
    return result && Array.isArray(result.data) ? result.data : []
  } catch (error) {
    logInternalError(scope || 'queryRowsOrEmpty', error)
    return []
  }
}

/**
 * 按 id 游标分页读取全部匹配行（单页上限 200）。
 * 严禁「固定 limit + 内存过滤」：软删除/历史记录与有效记录同表时，历史累积会把有效记录挤出前 N 行。
 * @param {object} db 数据库客户端
 * @param {string} tableName 物理表名（tableOf 解析后的值）
 * @param {(q:any)=>any} [apply] 附加查询条件（不要加 order/limit）
 */
async function queryAllRows(db, tableName, apply, maxPages) {
  const pageSize = 200
  const pageLimit = Number.isInteger(maxPages) && maxPages > 0 ? maxPages : 50
  const out = []
  let lastId = ''
  for (let page = 0; page < pageLimit; page += 1) {
    let builder = db.from(tableName).select('*')
    if (typeof apply === 'function') builder = apply(builder)
    builder = builder.order('id', { ascending: true }).limit(pageSize)
    if (lastId) builder = builder.gt('id', lastId)
    const result = await builder
    if (result && result.error) {
      logInternalError('queryAllRows ' + tableName, result.error)
      break
    }
    const rows = result && Array.isArray(result.data) ? result.data : []
    if (!rows.length) break
    for (let i = 0; i < rows.length; i += 1) out.push(rows[i])
    lastId = String(rows[rows.length - 1].id || '')
    if (rows.length < pageSize) break
  }
  return out
}

/** 写入事件的「尽力而为」封装：失败只记日志，不影响主流程（返回 null） */
async function insertEventBestEffort(db, eventsTable, row) {
  try {
    const result = await db.from(eventsTable).insert(row)
    if (result && result.error) {
      logInternalError('event insert', result.error)
      return null
    }
    return result || null
  } catch (error) {
    logInternalError('event insert', error)
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 统一响应                                                            */
/* ------------------------------------------------------------------ */

function send(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text)
  })
  res.end(text)
}

function ok(data) {
  return { ok: true, data: data === undefined ? null : data }
}

function fail(code, message, detail) {
  return paperEnvelope.fail(code, message, detail)
}

/* ------------------------------------------------------------------ */
/* 学员身份                                                            */
/* ------------------------------------------------------------------ */

/** 学员业务 owner 键：与员工 uid 做命名空间隔离，避免串号 */
function studentOwnerKey(studentId) {
  return 'student:' + String(studentId || '')
}

async function findStudentByToken(token) {
  if (!token) return null

  const { db } = await getDb()
  const students = await tableOf('students')
  const tokenHash = studentAuth.hashSessionToken(token)

  const result = await db
    .from(students)
    .select('*')
    .eq('data->>session_token_hash', tokenHash)
    .limit(1)

  if (result.error) {
    throw Object.assign(new Error('STUDENT_LOOKUP_FAILED'), { code: 'STUDENT_LOOKUP_FAILED' })
  }

  const rows = Array.isArray(result.data) ? result.data : []
  if (!rows.length) return null

  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}

  const check = studentAuth.validateSession({
    stored: {
      token_hash: String(data.session_token_hash || ''),
      expires_at: String(data.session_expires_at || '')
    },
    presentedToken: token
  })

  if (!check.valid) return { invalid: true, reason: check.reason }
  if (String(data.status || 'active') !== 'active') return { disabled: true }

  return { row: row, data: data }
}

/** 校验调用者并要求必须是学员；返回统一的 ctx */
async function requireStudent(payload) {
  const token = String((payload && payload.student_token) || '').trim()
  if (!token) {
    throw Object.assign(new Error('缺少学员登录凭证，请重新登录'), {
      code: 'STUDENT_TOKEN_MISSING'
    })
  }

  const found = await findStudentByToken(token)
  if (!found) {
    throw Object.assign(new Error('登录已失效，请重新登录'), { code: 'STUDENT_SESSION_INVALID' })
  }
  if (found.invalid) {
    throw Object.assign(new Error('登录已失效，请重新登录'), {
      code: 'STUDENT_SESSION_INVALID',
      detail: { reason: found.reason }
    })
  }
  if (found.disabled) {
    throw Object.assign(new Error('该学员账号已停用，请联系老师'), { code: 'STUDENT_DISABLED' })
  }

  const data = found.data
  const classId = String(data.class_id || '')

  return {
    id: found.row.id,
    uid: studentOwnerKey(found.row.id),
    name: String(data.name || ''),
    classId: classId,
    className: String(data.class_name || ''),
    studentNo: String(data.student_no || ''),
    data: data
  }
}

/* ------------------------------------------------------------------ */
/* action：登录 / 会话                                                 */
/* ------------------------------------------------------------------ */

async function actionLogin(payload) {
  const checked = studentAuth.validateLoginInput(payload)
  if (!checked.ok) {
    return fail('BAD_ARGUMENT', '登录信息不完整', { problems: checked.problems })
  }

  const normalized = checked.normalized
  const { db } = await getDb()
  const students = await tableOf('students')

  // 分页取候选：填了邀请码按邀请码查；未填则按手机后四位查（再按姓名+后四位筛选）
  // 当前 C 端登录不强制邀请码，但姓名/手机后四位仍必须与老师登记信息一致。
  const hasInviteCode = Boolean(normalized.invite_code)
  const candidates = []
  let cursor = ''
  for (let page = 0; page < 100; page += 1) {
    let builder = db
      .from(students)
      .select('*')
      .eq(
        hasInviteCode ? 'data->>invite_code' : 'data->>phone_suffix',
        hasInviteCode ? normalized.invite_code : normalized.phone_suffix
      )
      .order('id', { ascending: true })
      .limit(MAX_LIMIT)
    if (cursor) builder = builder.gt('id', cursor)
    const result = await builder
    if (result.error) {
      logInternalError('login lookup', result.error)
      return fail('STUDENT_LOOKUP_FAILED', '查询学员名单失败，请稍后重试')
    }
    const rows = Array.isArray(result.data) ? result.data : []
    if (!rows.length) break
    for (let i = 0; i < rows.length; i += 1) candidates.push(rows[i])
    cursor = String(rows[rows.length - 1].id || '')
    if (rows.length < MAX_LIMIT || !cursor) break
  }
  if (hasInviteCode && !candidates.length) {
    return fail('INVITE_CODE_NOT_FOUND', '邀请码无效，请向老师确认', {
      invite_code: normalized.invite_code
    })
  }

  const matches = studentAuth.findMatchingStudents(candidates, normalized)

  if (!matches.length) {
    // 不区分「邀请码错」还是「姓名/手机错」，避免被用来枚举同学信息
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
    // 未填邀请码时若存在同名且同手机后四位的多名学员，不擅自选一个，要求补充邀请码或联系老师
    return fail('STUDENT_AMBIGUOUS', '存在多名姓名与手机后四位相同的学员，请填写班级邀请码或联系老师', {
      hint: '邀请码可留空；若知道所在班级的邀请码，填上即可直接登录。'
    })
  }

  const matched = matches[0]
  const matchedData = matched.data && typeof matched.data === 'object' ? matched.data : {}
  const matchedStatus = String(matchedData.status || 'active').trim()
  if (matchedStatus && matchedStatus !== 'active') {
    return fail('STUDENT_DISABLED', '该学员账号已被停用，请联系老师', { student_id: matched.id })
  }
  const session = studentAuth.buildSession({})
  const at = new Date().toISOString()

  const updated = await db
    .from(students)
    .update({
      data: Object.assign({}, matchedData, {
        session_token_hash: session.token_hash,
        session_issued_at: session.issued_at,
        session_expires_at: session.expires_at,
        last_login_at: at,
        revision: (Number(matchedData.revision) || 1) + 1
      }),
      updated_at: at
    })
    .eq('id', matched.id)
    .select('id')

  const updatedRows = Array.isArray(updated.data) ? updated.data : []
  if (updated.error || updatedRows.length === 0) {
    logInternalError('login write', updated.error || 'no rows updated')
    return fail('STUDENT_LOGIN_WRITE_FAILED', '登录凭证写入失败，请重试')
  }

  return ok({
    student_token: session.token,
    expires_at: session.expires_at,
    student: {
      id: matched.id,
      name: String(matchedData.name || ''),
      class_id: String(matchedData.class_id || ''),
      class_name: String(matchedData.class_name || ''),
      student_no: String(matchedData.student_no || '')
    },
    note: '凭证 7 天内有效，换设备需重新登录。'
  })
}

async function actionMe(payload) {
  const ctx = await requireStudent(payload)
  const expiresAt = String(ctx.data.session_expires_at || '')
  const remaining = Date.parse(expiresAt) - Date.now()

  return ok({
    signed_in: true,
    student: {
      id: ctx.id,
      name: ctx.name,
      class_id: ctx.classId,
      class_name: ctx.className,
      student_no: ctx.studentNo
    },
    expires_at: expiresAt,
    remaining_ms: Number.isFinite(remaining) ? remaining : null
  })
}

async function actionLogout(payload) {
  const ctx = await requireStudent(payload)
  const { db } = await getDb()
  const students = await tableOf('students')

  const updated = await db
    .from(students)
    .update({
      data: Object.assign({}, ctx.data, {
        session_token_hash: '',
        session_expires_at: '',
        logged_out_at: new Date().toISOString(),
        revision: (Number(ctx.data.revision) || 1) + 1
      }),
      updated_at: new Date().toISOString()
    })
    .eq('id', ctx.id)
    .select('id')

  const updatedRows = Array.isArray(updated.data) ? updated.data : []
  if (updated.error || updatedRows.length === 0) {
    logInternalError('logout write', updated.error || 'no rows updated')
    return fail('STUDENT_LOGOUT_FAILED', '服务端凭证清除失败，请重试', {
      local_action: '可先清除本地凭证'
    })
  }
  return ok({
    logged_out: true,
    note: '已退出，凭证立即失效。'
  })
}

/* ------------------------------------------------------------------ */
/* action：作业与提交                                                  */
/* ------------------------------------------------------------------ */

function projectRow(row) {
  if (!row) return null
  const data = row.data && typeof row.data === 'object' ? row.data : {}
  return Object.assign({}, data, {
    _id: row.id,
    id: row.id,
    created_at: row.created_at,
    updated_at: row.updated_at
  })
}

/**
 * 学员可见的作业字段。
 *
 * 参考答案与命题意图绝不能下发：学员按 F12 就能看到，整套批改失去意义。
 * 必须在返回前删字段，不能只靠前端隐藏。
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

// 对客户端只返回稳定错误码与通用提示；底层数据库错误只写服务端日志
function logInternalError(scope, error) {
  console.error('[student-api] ' + scope, error && error.message ? error.message : String(error))
}

function stripTeacherOnlyFields(item) {
  return studentVisibility.stripTeacherOnlyFields(item)
}

function projectForStudent(row) {
  return stripTeacherOnlyFields(projectRow(row))
}

/**
 * 把发布记录与题目合并成学员可直接渲染的一条作业。
 *
 * assignment 只是「发给哪个班」的指针，题干/材料/要求在 questions 里。
 * 不 join 的话学员只会看到标题，看不到题目问什么。
 */
function mergeForStudent(assignmentRow, questionRow) {
  const merged = assignmentMerge.mergeForStudent(assignmentRow, questionRow)
  return stripTeacherOnlyFields(merged)
}

/**
 * 试卷级给定资料：同一套试卷共享一份材料，存在 papers 上。
 * 历史题若自带 material_text（早期逐题存材料的兼容），优先用题级材料。
 */
function attachPaperMaterial(item, paperRow) {
  return paperProjection.attachPaperMaterial(item, paperRow)
}

async function loadPaperRow(db, papers, questionRow) {
  const qd = questionRow && questionRow.data && typeof questionRow.data === 'object' ? questionRow.data : {}
  const pid = String(qd.paper_id || '').trim()
  if (!pid) return null
  try {
    const found = await db.from(papers).select('*').eq('id', pid).limit(1)
    const rows = Array.isArray(found.data) ? found.data : []
    return rows.length ? rows[0] : null
  } catch (error) {
    return null
  }
}

module.exports = {
  MAX_BODY_BYTES,
  MAX_LIMIT,
  MAX_PAGE_BYTES,
  MAX_PAPER_PAGES,
  MAX_SUBMISSION_PAGES,
  PAGE_MIME_ALLOWED,
  PORT,
  TEACHER_ONLY_FIELDS,
  actionLogin,
  actionLogout,
  actionMe,
  assignmentMerge,
  attachPaperMaterial,
  cloudbase,
  fail,
  findStudentByToken,
  getDb,
  http,
  imagingPrompts,
  insertEventBestEffort,
  loadConfig,
  loadPaperRow,
  logInternalError,
  mergeForStudent,
  ok,
  paperAnchorLib,
  paperAsyncUtil,
  paperAutoAssignLib,
  paperEnvelope,
  paperOrientationLib,
  paperProjection,
  paperQualityLib,
  paperSubmissionLib,
  paperSubmissionShared,
  path,
  projectForStudent,
  projectRow,
  queryAllRows,
  queryRowsOrEmpty,
  requireStudent,
  send,
  sharedModelVision,
  sharedPageView,
  stripTeacherOnlyFields,
  studentAuth,
  studentModelModule,
  studentOwnerKey,
  studentVisibility,
  submissionModule,
  tableOf,
  tencentOcrLib
}
