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
const studentAuth = require('./lib/studentAuth.js')

// CloudBase HTTP 函数由平台注入 PORT；历史约定为 9000，保留兜底以便本地直跑
const PORT = Number(process.env.PORT) || 9000
// 作答图片以 base64 data URL 逐页上传：压缩后的单页一般 150–600KB，请求体上限放到 6MB
const MAX_BODY_BYTES = 6 * 1024 * 1024
const MAX_LIMIT = 100
// 单页图片解码后上限、单次提交最多页数
const MAX_PAGE_BYTES = 3 * 1024 * 1024
const MAX_SUBMISSION_PAGES = 6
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
  return { ok: false, code: code, message: message, detail: detail === undefined ? null : detail }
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
  if (!item || typeof item !== 'object') return item
  const out = Object.assign({}, item)
  for (let i = 0; i < TEACHER_ONLY_FIELDS.length; i += 1) {
    delete out[TEACHER_ONLY_FIELDS[i]]
  }
  return out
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
  const aData = assignmentRow.data && typeof assignmentRow.data === 'object' ? assignmentRow.data : {}
  const qData =
    questionRow && questionRow.data && typeof questionRow.data === 'object' ? questionRow.data : {}

  const merged = Object.assign({}, qData, {
    // 草稿题（未入库）绝不向学员下发内容
    ...(qData.pending_import === true ? { stem: '', requirements: [], reference_answer: '', analysis: '', intent_note: '', question_pending: true } : {}),
    _id: assignmentRow.id,
    id: assignmentRow.id,
    assignment_id: assignmentRow.id,
    question_id: String(aData.question_id || ''),
    paper_id: String(aData.paper_id || qData.paper_id || ''),
    class_id: String(aData.class_id || ''),
    deadline: String(aData.deadline || ''),
    published_at: String(aData.published_at || ''),
    // 版本快照优先：题目日后改绑新版本，已发布的作业仍按当时版本
    rubric_id: String(aData.rubric_id || qData.rubric_id || ''),
    rubric_version:
      aData.rubric_version === undefined || aData.rubric_version === null
        ? qData.rubric_version
        : aData.rubric_version,
    total_score: Number(aData.total_score) || Number(qData.total_score) || null,
    title: String(qData.title || aData.title || ''),
    question_missing: !questionRow,
    created_at: assignmentRow.created_at,
    updated_at: assignmentRow.updated_at
  })

  return stripTeacherOnlyFields(merged)
}

/**
 * 试卷级给定资料：同一套试卷共享一份材料，存在 papers 上。
 * 历史题若自带 material_text（早期逐题存材料的兼容），优先用题级材料。
 */
function attachPaperMaterial(item, paperRow) {
  if (!item || !paperRow) return item
  const pd = paperRow.data && typeof paperRow.data === 'object' ? paperRow.data : {}
  if (!String(item.material_text || '').trim() && String(pd.material_text || '').trim()) {
    item.material_text = String(pd.material_text || '')
    item.material_source = 'paper'
  }
  if (!String(item.paper_title || '').trim()) item.paper_title = String(pd.title || '')
  return item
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

async function actionAssignmentList(payload) {
  const ctx = await requireStudent(payload)
  const limit = Math.min(Math.max(Number(payload.limit) || 50, 1), MAX_LIMIT)

  if (!ctx.classId) {
    return ok({
      items: [],
      total: 0,
      scope_enforced: true,
      scope_note: '学员记录缺少班级，请联系老师补登'
    })
  }

  const { db } = await getDb()
  const assignments = await tableOf('assignments')
  const questions = await tableOf('questions')
  const papers = await tableOf('papers')
  const submissions = await tableOf('submissions')

  const result = await db
    .from(assignments)
    .select('*')
    .eq('data->>class_id', ctx.classId)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (result.error) {
    logInternalError('assignment list', result.error)
    return fail('ASSIGNMENT_LIST_FAILED', '作业列表读取失败，请重试')
  }

  const rows = Array.isArray(result.data) ? result.data : []

  // join 题目内容：逐条取（学员端数据量小，N 次查询可接受）
  const items = []
  for (const row of rows) {
    const aData = row.data && typeof row.data === 'object' ? row.data : {}
    const qid = String(aData.question_id || '')

    let questionRow = null
    if (qid) {
      const qr = await db.from(questions).select('*').eq('id', qid).limit(1)
      const list = Array.isArray(qr.data) ? qr.data : []
      questionRow = list.length ? list[0] : null
    }

    const paperRow = await loadPaperRow(db, papers, questionRow)
    items.push(attachPaperMaterial(mergeForStudent(row, questionRow), paperRow))
  }

  // 附上「我的提交」摘要（状态 / 页数 / 提交时间），供学员卡片显示是否已提交、是否可继续上传
  // 注意：这里只是附加信息，读取失败不应挡住作业列表（也不能直接对查询构造器链 .catch）
  const mySubRows = await queryRowsOrEmpty(
    db
      .from(submissions)
      .select('*')
      .eq('data->>student_uid', ctx.uid)
      .order('updated_at', { ascending: false })
      .limit(200),
    'assignment list my submissions'
  )
  const latestByAssignment = {}
  for (const row of mySubRows) {
    const d = row.data && typeof row.data === 'object' ? row.data : {}
    const aid = String(d.assignment_id || '')
    if (!aid || latestByAssignment[aid]) continue
    latestByAssignment[aid] = {
      submission_id: row.id,
      state: String(d.state || ''),
      page_count: Number(d.page_count) || 0,
      answer_length: Number(d.answer_length) || 0,
      submitted_at: d.submitted_at || null,
      updated_at: row.updated_at || null
    }
  }
  for (const item of items) {
    const aid = String(item.assignment_id || item.id || '')
    if (aid && latestByAssignment[aid]) item.my_submission = latestByAssignment[aid]
  }

  return ok({
    items: items,
    total: items.length,
    scope_enforced: true,
    class_id: ctx.classId
  })
}

/** 取单道作业的完整题目（学员视角，不含参考答案） */
async function actionAssignmentGet(payload) {
  const ctx = await requireStudent(payload)
  const assignmentId = String(payload.assignment_id || '').trim()
  if (!assignmentId) return fail('BAD_ARGUMENT', '缺少 assignment_id')

  const { db } = await getDb()
  const assignments = await tableOf('assignments')
  const questions = await tableOf('questions')
  const papers = await tableOf('papers')

  const found = await db.from(assignments).select('*').eq('id', assignmentId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('ASSIGNMENT_NOT_FOUND', '作业不存在', { assignment_id: assignmentId })
  }

  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}

  // 学员只能看自己班级的作业
  if (!ctx.classId || String(data.class_id || '') !== ctx.classId) {
    return fail('FORBIDDEN', '该作业不属于你的班级', { assignment_id: assignmentId })
  }

  const qid = String(data.question_id || '')
  let questionRow = null
  if (qid) {
    const qr = await db.from(questions).select('*').eq('id', qid).limit(1)
    const list = Array.isArray(qr.data) ? qr.data : []
    questionRow = list.length ? list[0] : null
  }

  const paperRow = await loadPaperRow(db, papers, questionRow)

  return ok({
    item: attachPaperMaterial(mergeForStudent(row, questionRow), paperRow),
    can_see_reference: false
  })
}

async function actionSubmissionCreate(payload) {
  const ctx = await requireStudent(payload)

  const assignmentId = String(payload.assignment_id || '').trim()
  if (!assignmentId) return fail('BAD_ARGUMENT', '缺少 assignment_id')

  const { db } = await getDb()
  const assignments = await tableOf('assignments')
  const submissions = await tableOf('submissions')
  const events = await tableOf('submission_events')

  const found = await db.from(assignments).select('*').eq('id', assignmentId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('ASSIGNMENT_NOT_FOUND', '作业不存在', { assignment_id: assignmentId })
  }

  const assignmentData = rows[0].data && typeof rows[0].data === 'object' ? rows[0].data : {}
  const assignmentClassId = String(assignmentData.class_id || '')

  // 班级归属校验：学员只能提交自己班级的作业
  if (!ctx.classId || assignmentClassId !== ctx.classId) {
    return fail('FORBIDDEN', '该作业不属于你的班级', {
      assignment_id: assignmentId,
      assignment_class_id: assignmentClassId,
      your_class_id: ctx.classId || '(未登记班级)'
    })
  }

  const answerText = String(payload.answer_text || '').trim()
  const MAX_ANSWER_CHARS = 12000
  if (answerText.length > MAX_ANSWER_CHARS) {
    return fail('ANSWER_TOO_LONG', '作答文本超出单次批改上限', {
      length: answerText.length,
      max: MAX_ANSWER_CHARS
    })
  }

  // 同一学员同一作业只允许一份草稿提交，避免重复提交/统计混乱
  const existingDrafts = await db
    .from(submissions)
    .select('id')
    .eq('data->>assignment_id', assignmentId)
    .eq('data->>student_uid', ctx.uid)
    .eq('data->>state', 'draft')
    .limit(1)
  if (existingDrafts.error) {
    logInternalError('submission draft lookup', existingDrafts.error)
    return fail('SUBMISSION_CREATE_FAILED', '检查已有提交失败，请重试')
  }
  const draftRows = Array.isArray(existingDrafts.data) ? existingDrafts.data : []
  if (draftRows.length > 0) {
    return fail('SUBMISSION_DRAFT_EXISTS', '该作业已有待提交草稿，请继续使用原提交或先提交它', {
      submission_id: draftRows[0].id
    })
  }

  const at = new Date().toISOString()
  const submissionId = 'sub_' + require('node:crypto').randomBytes(12).toString('hex')

  const inserted = await db.from(submissions).insert({
    id: submissionId,
    owner_id: ctx.uid,
    data: {
      assignment_id: assignmentId,
      question_id: String(assignmentData.question_id || '') || null,
      student_uid: ctx.uid,
      student_name: ctx.name,
      student_no: ctx.studentNo,
      identity_kind: 'student',
      class_id: ctx.classId,
      // 评分依据快照：提交时冻结，后续改题不影响本次计分
      rubric_id: String(assignmentData.rubric_id || '') || null,
      rubric_version:
        assignmentData.rubric_version === undefined || assignmentData.rubric_version === null
          ? null
          : assignmentData.rubric_version,
      state: 'draft',
      max_score: Number(assignmentData.total_score) || null,
      final_score: null,
      answer_text: answerText || null,
      answer_length: answerText ? answerText.length : 0,
      page_count: 0,
      revision: 1,
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  if (inserted.error) {
    logInternalError('submission create', inserted.error)
    return fail('SUBMISSION_CREATE_FAILED', '创建提交失败，请重试')
  }

  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: submissionId,
      type: 'created',
      from: '',
      to: 'draft',
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: '',
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  return ok({
    _id: submissionId,
    id: submissionId,
    assignment_id: assignmentId,
    state: 'draft',
    answer_length: answerText ? answerText.length : 0
  })
}

async function actionSubmissionList(payload) {
  const ctx = await requireStudent(payload)
  const limit = Math.min(Math.max(Number(payload.limit) || 50, 1), MAX_LIMIT)

  const { db } = await getDb()
  const submissions = await tableOf('submissions')

  const result = await db
    .from(submissions)
    .select('*')
    .eq('data->>student_uid', ctx.uid)
    .order('updated_at', { ascending: false })
    .limit(limit)

  if (result.error) {
    logInternalError('submission list', result.error)
    return fail('SUBMISSION_LIST_FAILED', '提交列表读取失败，请重试')
  }

  const items = (Array.isArray(result.data) ? result.data : []).map(projectRow)
  // 附加题目/试卷标题：学员「我的报告」按题或按卷出报告时需要区分是哪道题（读取失败不阻断列表）
  const questions = await tableOf('questions')
  const papers = await tableOf('papers')
  for (const item of items) {
    const qid = String((item && item.question_id) || '').trim()
    if (!qid) continue
    const qRows = await queryRowsOrEmpty(
      db.from(questions).select('*').eq('id', qid).limit(1),
      'submission list question'
    )
    if (!qRows.length) continue
    const qData = qRows[0].data && typeof qRows[0].data === 'object' ? qRows[0].data : {}
    item.question_no = String(qData.question_no || '')
    item.question_title = String(qData.title || '')
    const paperId = String(qData.paper_id || '').trim()
    if (paperId) {
      item.paper_id = paperId
      const pRows = await queryRowsOrEmpty(
        db.from(papers).select('*').eq('id', paperId).limit(1),
        'submission list paper'
      )
      if (pRows.length) {
        const pData = pRows[0].data && typeof pRows[0].data === 'object' ? pRows[0].data : {}
        item.paper_title = String(pData.title || '')
      }
    }
    const parts = [item.paper_title, item.question_no, item.question_title].filter(Boolean)
    if (parts.length) item.assignment_title = parts.join(' · ')
  }
  return ok({
    items: items,
    total: items.length,
    scope: 'mine',
    scope_enforced: true
  })
}

async function actionSubmissionGet(payload) {
  const ctx = await requireStudent(payload)
  const submissionId = String(payload.submission_id || '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const reviews = await tableOf('reviews')

  const found = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}

  // 学员只能看自己的提交
  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权查看该提交', { submission_id: submissionId })
  }

  const pageRows = await queryRowsOrEmpty(
    db
      .from(pagesTable)
      .select('*')
      .eq('data->>submission_id', submissionId)
      .order('data->>page_no', { ascending: true })
      .limit(20),
    'submission get pages'
  )

  const reviewList = await queryRowsOrEmpty(
    db
      .from(reviews)
      .select('*')
      .eq('data->>submission_id', submissionId)
      .order('created_at', { ascending: false })
      .limit(5),
    'submission get reviews'
  )

  return ok({
    submission: projectRow(row),
    pages: pageRows.map(projectRow),
    reviews: reviewList.map(projectRow)
  })
}

/**
 * 标准化报告数据包（学员本人）：按套卷聚合各题最新非草稿提交与老师确认快照。
 * 仅做本人数据读取与聚合；报告文本/模板由前端固定模板生成，分数来自老师确认快照。
 */
async function actionReportPaperGet(payload) {
  const ctx = await requireStudent(payload)
  const anchorId = String(payload.submission_id || '').trim()
  if (!anchorId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  // 报告维度：paper=整卷（默认）；question=单题（只聚合当前提交对应的题目）
  const reportScope = String(payload.scope || '').trim() === 'question' ? 'question' : 'paper'

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const submissionPages = await tableOf('submission_pages')
  const reviews = await tableOf('reviews')
  const questions = await tableOf('questions')
  const papers = await tableOf('papers')
  const rubrics = await tableOf('rubrics')

  const anchorRows = await queryRowsOrEmpty(
    db.from(submissions).select('*').eq('id', anchorId).limit(1),
    'report anchor submission'
  )
  const anchorRow = anchorRows.length ? anchorRows[0] : null
  if (!anchorRow) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: anchorId })
  }
  const anchorData = anchorRow.data && typeof anchorRow.data === 'object' ? anchorRow.data : {}
  if (String(anchorData.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权查看该提交的报告', { submission_id: anchorId })
  }

  const anchorQid = String(anchorData.question_id || '').trim()
  const anchorQuestions = anchorQid
    ? await queryRowsOrEmpty(
        db.from(questions).select('*').eq('id', anchorQid).limit(1),
        'report anchor question'
      )
    : []
  const anchorQuestionRow = anchorQuestions.length ? anchorQuestions[0] : null
  if (!anchorQuestionRow) {
    return fail('QUESTION_NOT_FOUND', '提交未关联题目，无法生成试卷报告', { submission_id: anchorId })
  }
  const anchorQData =
    anchorQuestionRow.data && typeof anchorQuestionRow.data === 'object' ? anchorQuestionRow.data : {}
  const paperId = String(anchorQData.paper_id || '').trim()

  let questionRows = []
  if (reportScope === 'question') {
    questionRows = [anchorQuestionRow]
  } else if (paperId) {
    questionRows = await queryRowsOrEmpty(
      db.from(questions).select('*').eq('data->>paper_id', paperId).limit(MAX_LIMIT),
      'report paper questions'
    )
    questionRows = questionRows.filter(function (row) {
      if (!row || row.id === anchorQuestionRow.id) return true
      const d = row.data && typeof row.data === 'object' ? row.data : {}
      return d.is_deleted !== true
    })
  } else {
    questionRows = [anchorQuestionRow]
  }
  if (!questionRows.some(function (row) { return row && row.id === anchorQuestionRow.id })) {
    questionRows.push(anchorQuestionRow)
  }
  function qNum(row) {
    const d = row && row.data && typeof row.data === 'object' ? row.data : {}
    const m = String(d.question_no || '').match(/(\d+)/)
    if (m) return Number(m[1])
    return Number.MAX_SAFE_INTEGER
  }
  questionRows.sort(function (a, b) {
    const na = qNum(a)
    const nb = qNum(b)
    if (na !== nb) return na - nb
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''))
  })

  let paperRow = null
  if (paperId) {
    const paperRows = await queryRowsOrEmpty(
      db.from(papers).select('*').eq('id', paperId).limit(1),
      'report paper'
    )
    paperRow = paperRows.length ? paperRows[0] : null
  }

  const classId = String(anchorData.class_id || '').trim()
  const mySubmissions = await queryRowsOrEmpty(
    db
      .from(submissions)
      .select('*')
      .eq('data->>student_uid', ctx.uid)
      .order('updated_at', { ascending: false })
      .limit(MAX_LIMIT),
    'report my submissions'
  )

  const items = []
  const missing = []
  for (let i = 0; i < questionRows.length; i += 1) {
    const qRow = questionRows[i]
    const qData = qRow.data && typeof qRow.data === 'object' ? qRow.data : {}
    const qNo = String(qData.question_no || '').trim()
    const candidates = mySubmissions.filter(function (row) {
      const d = row.data && typeof row.data === 'object' ? row.data : {}
      if (String(d.question_id || '') !== String(qRow.id)) return false
      if (classId && String(d.class_id || '') && String(d.class_id || '') !== classId) return false
      return String(d.state || '') !== 'draft'
    })
    let chosen = candidates.length ? candidates[0] : null
    if (!chosen && String(qRow.id) === String(anchorQuestionRow.id)) chosen = anchorRow

    const questionObj = projectRow(qRow)
    const item = {
      question: questionObj,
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
      delete item.question.reference_answer
      items.push(item)
      continue
    }

    const chosenData = chosen.data && typeof chosen.data === 'object' ? chosen.data : {}
    item.submission = projectRow(chosen)
    const pageRows = await queryRowsOrEmpty(
      db
        .from(submissionPages)
        .select('*')
        .eq('data->>submission_id', chosen.id)
        .order('data->>page_no', { ascending: true })
        .limit(20),
      'report pages'
    )
    item.pages = pageRows.map(projectRow)

    const reviewRows = await queryRowsOrEmpty(
      db
        .from(reviews)
        .select('*')
        .eq('data->>submission_id', chosen.id)
        .order('created_at', { ascending: false })
        .limit(1),
      'report review'
    )
    const reviewRaw = reviewRows.length ? projectRow(reviewRows[0]) : null
    if (reviewRaw) {
      item.review = {
        _id: reviewRaw._id,
        id: reviewRaw.id,
        submission_id: chosen.id,
        ai_snapshot: reviewRaw.ai_snapshot || null,
        teacher_snapshot: reviewRaw.teacher_snapshot || null,
        final_score:
          reviewRaw.final_score !== undefined
            ? reviewRaw.final_score
            : reviewRaw.teacher_snapshot && reviewRaw.teacher_snapshot.final_score,
        max_score:
          reviewRaw.max_score !== undefined
            ? reviewRaw.max_score
            : reviewRaw.teacher_snapshot && reviewRaw.teacher_snapshot.max_score,
        saved_at: reviewRaw.saved_at || null
      }
    }

    const rubricId = String(chosenData.rubric_id || '').trim()
    const rubricVersionRaw = chosenData.rubric_version
    const rubricVersion =
      rubricVersionRaw === undefined || rubricVersionRaw === null || rubricVersionRaw === ''
        ? null
        : Number(rubricVersionRaw)
    if (rubricId && Number.isInteger(rubricVersion) && rubricVersion >= 1) {
      const rubricRows = await queryRowsOrEmpty(
        db.from(rubrics).select('*').eq('id', rubricId + '@v' + rubricVersion).limit(1),
        'report rubric'
      )
      const rubricRow = rubricRows.length ? rubricRows[0] : null
      if (rubricRow) item.rubric = projectRow(rubricRow)
    }

    const teacherSnap =
      item.review && item.review.teacher_snapshot && typeof item.review.teacher_snapshot === 'object'
        ? item.review.teacher_snapshot
        : null
    const confirmed = Boolean(
      teacherSnap && Array.isArray(teacherSnap.rules) && teacherSnap.rules.length > 0
    )
    if (!confirmed) {
      const entry = { question_id: qRow.id, question_no: qNo, reason: 'NOT_TEACHER_CONFIRMED' }
      missing.push(entry)
      item.missing_reason = entry.reason
      delete item.question.reference_answer
    }
    items.push(item)
  }

  const paperData = paperRow && paperRow.data && typeof paperRow.data === 'object' ? paperRow.data : {}
  return ok({
    bundle_version: 1,
    template_version: 1,
    anchor_submission_id: anchorId,
    scope: reportScope,
    anchor_question_id: anchorQid,
    anchor_question_no: String(anchorQData.question_no || ''),
    paper: {
      paper_id: paperId,
      title: String(paperData.title || ''),
      total_score: Number.isFinite(Number(paperData.total_score)) ? Number(paperData.total_score) : null
    },
    student: {
      name: String(anchorData.student_name || ''),
      student_no: String(anchorData.student_no || ''),
      class_id: classId,
      class_name: String(anchorData.class_name || '')
    },
    questions: items,
    missing: missing,
    ready: missing.length === 0
  })
}

/**
 * 学员读取本人提交的审核快照（AI 初批基线 + 老师终审确认）。
 * 只返回本人提交的 review；不返回 reviewer_uid 等内部字段；不提供任何写入。
 */
async function actionReviewGet(payload) {
  const ctx = await requireStudent(payload)
  const submissionId = String(payload.submission_id || '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const reviews = await tableOf('reviews')

  const found = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }
  const data = rows[0].data && typeof rows[0].data === 'object' ? rows[0].data : {}
  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权查看该提交的审核快照', { submission_id: submissionId })
  }

  const reviewRows = await queryRowsOrEmpty(
    db
      .from(reviews)
      .select('*')
      .eq('data->>submission_id', submissionId)
      .order('created_at', { ascending: false })
      .limit(1),
    'student review get'
  )
  if (!reviewRows.length) {
    return ok({
      exists: false,
      submission_id: submissionId,
      review: null,
      ai_snapshot: null,
      teacher_snapshot: null
    })
  }
  const raw = projectRow(reviewRows[0])
  const aiSnapshot = raw.ai_snapshot && typeof raw.ai_snapshot === 'object' ? raw.ai_snapshot : null
  const teacherSnapshot =
    raw.teacher_snapshot && typeof raw.teacher_snapshot === 'object' ? raw.teacher_snapshot : null
  const review = {
    _id: raw._id,
    id: raw.id,
    submission_id: submissionId,
    ai_snapshot: aiSnapshot,
    teacher_snapshot: teacherSnapshot,
    diff: Array.isArray(raw.diff) ? raw.diff : [],
    final_score: raw.final_score === undefined ? (teacherSnapshot && teacherSnapshot.final_score) : raw.final_score,
    max_score: raw.max_score === undefined ? (teacherSnapshot && teacherSnapshot.max_score) : raw.max_score,
    saved_at: raw.saved_at || (teacherSnapshot && teacherSnapshot.saved_at) || null
  }
  return ok({
    exists: true,
    submission_id: submissionId,
    review: review,
    ai_snapshot: aiSnapshot,
    teacher_snapshot: teacherSnapshot,
    final_score: review.final_score,
    max_score: review.max_score
  })
}

/** 识别图片 data URL 并校验魔数，避免把非图片数据写进作答页 */
function parseImageDataUrl(raw) {
  const text = String(raw || '').trim()
  const m = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(text)
  if (!m) return { ok: false, code: 'INVALID_IMAGE', message: '图片格式必须是 jpeg / png / webp 的 base64 data URL' }
  let mime = m[1].toLowerCase()
  if (mime === 'image/jpg') mime = 'image/jpeg'
  if (PAGE_MIME_ALLOWED.indexOf(mime) === -1) {
    return { ok: false, code: 'INVALID_IMAGE', message: '不支持的图片类型：' + mime }
  }
  const base64 = m[2].replace(/\s+/g, '')
  if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(base64)) {
    return { ok: false, code: 'INVALID_IMAGE', message: '图片 base64 内容不合法' }
  }
  const buffer = Buffer.from(base64, 'base64')
  if (!buffer.length) return { ok: false, code: 'INVALID_IMAGE', message: '图片内容为空' }
  if (buffer.length > MAX_PAGE_BYTES) {
    return {
      ok: false,
      code: 'IMAGE_TOO_LARGE',
      message: '单页图片过大（' + Math.round(buffer.length / 1024) + 'KB，上限 ' + Math.round(MAX_PAGE_BYTES / 1024) + 'KB）'
    }
  }
  const isJpeg = buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
  const isPng = buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
  const isWebp = buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP'
  const magicOk = (mime === 'image/jpeg' && isJpeg) || (mime === 'image/png' && isPng) || (mime === 'image/webp' && isWebp)
  if (!magicOk) return { ok: false, code: 'INVALID_IMAGE', message: '图片内容与声明格式不一致' }
  return { ok: true, mime: mime, dataUrl: 'data:' + mime + ';base64,' + base64, bytes: buffer.length }
}

/**
 * 上传一页作答图片到草稿提交。
 * 约束：只能上传到本人的草稿；提交后不可再改（更正走新版本）；
 * upload_id 作为幂等键，网络中断后前端可用同一 id 重试，不会重复插页。
 */
async function actionSubmissionPageAdd(payload) {
  const ctx = await requireStudent(payload)
  const submissionId = String(payload.submission_id || '').trim()
  const uploadId = String(payload.upload_id || '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(uploadId)) {
    return fail('BAD_ARGUMENT', '缺少合法的 upload_id（1–80 位字母、数字、下划线或短横线）')
  }

  const parsedImage = parseImageDataUrl(payload.image_data)
  if (!parsedImage.ok) {
    return fail(parsedImage.code, parsedImage.message)
  }

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const pagesTable = await tableOf('submission_pages')
  const events = await tableOf('submission_events')

  const found = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }
  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}
  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该提交', { submission_id: submissionId })
  }
  if (String(data.state || '') !== 'draft') {
    return fail('SUBMISSION_NOT_DRAFT', '提交已提交给初批，不能再修改作答图片', {
      submission_id: submissionId,
      state: data.state || ''
    })
  }

  // 幂等：同一 upload_id 已落库时直接返回已存在的页
  const existingResult = await db
    .from(pagesTable)
    .select('*')
    .eq('data->>submission_id', submissionId)
    .eq('data->>upload_id', uploadId)
    .limit(1)
  const existingRows = Array.isArray(existingResult.data) ? existingResult.data : []
  if (existingRows.length) {
    const existingData = existingRows[0].data && typeof existingRows[0].data === 'object' ? existingRows[0].data : {}
    return ok({
      page_id: existingRows[0].id,
      submission_id: submissionId,
      page_no: Number(existingData.page_no) || 1,
      upload_id: uploadId,
      already: true
    })
  }

  const pagesResult = await db
    .from(pagesTable)
    .select('*')
    .eq('data->>submission_id', submissionId)
    .order('data->>page_no', { ascending: true })
    .limit(MAX_SUBMISSION_PAGES + 1)
  if (pagesResult.error) {
    logInternalError('submission page list', pagesResult.error)
    return fail('PAGE_SAVE_FAILED', '读取已有作答页失败，请重试')
  }
  const existingPages = Array.isArray(pagesResult.data) ? pagesResult.data : []
  if (existingPages.length >= MAX_SUBMISSION_PAGES) {
    return fail('PAGE_LIMIT_EXCEEDED', '每次提交最多上传 ' + MAX_SUBMISSION_PAGES + ' 页作答图片', {
      max: MAX_SUBMISSION_PAGES,
      submission_id: submissionId
    })
  }
  const nextPageNo = existingPages.length + 1

  const at = new Date().toISOString()
  const pageId = 'sp_' + require('node:crypto').randomBytes(12).toString('hex')
  const rawName = String(payload.name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 120)
  const width = Math.max(0, Math.min(20000, Math.round(Number(payload.width) || 0)))
  const height = Math.max(0, Math.min(20000, Math.round(Number(payload.height) || 0)))
  // 学生端上传时附带的图片识别文字（浏览器 OCR）：只作为作答文本草稿，提交前可修改
  const ocrText = String(payload.ocr_text || '').trim().slice(0, 8000)

  const inserted = await db.from(pagesTable).insert({
    id: pageId,
    owner_id: ctx.uid,
    data: {
      submission_id: submissionId,
      assignment_id: String(data.assignment_id || ''),
      question_id: data.question_id || null,
      student_uid: ctx.uid,
      class_id: String(data.class_id || ''),
      page_no: nextPageNo,
      upload_id: uploadId,
      mime: parsedImage.mime,
      width: width,
      height: height,
      size: parsedImage.bytes,
      name: rawName,
      image_data: parsedImage.dataUrl,
      ocr_text: ocrText,
      source: 'student_photo',
      created_at: at
    },
    created_at: at,
    updated_at: at
  })
  if (inserted.error) {
    logInternalError('submission page insert', inserted.error)
    return fail('PAGE_SAVE_FAILED', '作答图片保存失败，请重试', { submission_id: submissionId })
  }

  // 更新提交上的页数（乐观锁重试，避免与并发上传冲突）
  let savedCount = nextPageNo
  let updated = false
  for (let attempt = 0; attempt < 3 && !updated; attempt += 1) {
    const fresh = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
    const freshRow = Array.isArray(fresh.data) && fresh.data.length ? fresh.data[0] : null
    if (!freshRow) break
    const freshData = freshRow.data && typeof freshRow.data === 'object' ? freshRow.data : {}
    const revRaw = Number(freshData.revision)
    const hasRev = Number.isInteger(revRaw) && revRaw > 0
    const rev = hasRev ? revRaw : 0
    const count = Math.max(Number(freshData.page_count) || 0, nextPageNo)
    savedCount = count
    let builder = db
      .from(submissions)
      .update({
        data: Object.assign({}, freshData, {
          page_count: count,
          revision: rev + 1
        }),
        updated_at: new Date().toISOString()
      })
      .eq('id', submissionId)
    if (hasRev) builder = builder.eq('data->>revision', String(rev))
    const res = await builder.select('id')
    if (!res.error && Array.isArray(res.data) && res.data.length > 0) updated = true
  }
  if (!updated) {
    logInternalError('submission page count update', 'page saved but submission updated_at not refreshed')
  }

  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: submissionId,
      type: 'page_added',
      from: 'draft',
      to: 'draft',
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: '上传作答图片第 ' + nextPageNo + ' 页',
      page_id: pageId,
      page_no: nextPageNo,
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  return ok({
    page_id: pageId,
    submission_id: submissionId,
    page_no: nextPageNo,
    upload_id: uploadId,
    mime: parsedImage.mime,
    width: width,
    height: height,
    size: parsedImage.bytes,
    ocr_text: ocrText,
    page_count: savedCount,
    already: false
  })
}

/**
 * 保存草稿提交的作答文本（学生端）。
 * 作答图片的 OCR 结果会写入这里，学生可在提交前修改；提交后不可再改。
 */
async function actionSubmissionAnswerSave(payload) {
  const ctx = await requireStudent(payload)
  const submissionId = String(payload.submission_id || '').trim()
  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  const answerText = String(payload.answer_text || '').trim()
  const MAX_ANSWER_CHARS = 12000
  if (answerText.length > MAX_ANSWER_CHARS) {
    return fail('ANSWER_TOO_LONG', '作答文本超出单次批改上限', {
      length: answerText.length,
      max: MAX_ANSWER_CHARS
    })
  }

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const found = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }
  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}
  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该提交', { submission_id: submissionId })
  }
  if (String(data.state || '') !== 'draft') {
    return fail('SUBMISSION_NOT_DRAFT', '提交已进入批改流程，不能再修改作答文本', {
      submission_id: submissionId,
      state: data.state || ''
    })
  }

  const at = new Date().toISOString()
  const updated = await db
    .from(submissions)
    .update({
      data: Object.assign({}, data, {
        answer_text: answerText,
        answer_length: answerText.length,
        answer_updated_at: at,
        revision: (Number(data.revision) || 1) + 1
      }),
      updated_at: at
    })
    .eq('id', submissionId)
    .select('id')
  if (updated.error || !Array.isArray(updated.data) || !updated.data.length) {
    logInternalError('submission answer save', updated.error || 'no rows updated')
    return fail('ANSWER_SAVE_FAILED', '作答文本保存失败，请重试', { submission_id: submissionId })
  }

  return ok({
    submission_id: submissionId,
    answer_length: answerText.length,
    saved_at: at
  })
}

/** 学员唯一允许的状态迁移：draft → queued_initial */
async function actionTransition(payload) {
  const ctx = await requireStudent(payload)
  const submissionId = String(payload.submission_id || '').trim()
  const to = String(payload.to || '').trim()

  if (!submissionId) return fail('BAD_ARGUMENT', '缺少 submission_id')
  if (!to) return fail('BAD_ARGUMENT', '缺少目标状态')

  // 状态机铁律的延伸：学员不能自己推进到审核/报告阶段
  if (to !== 'queued_initial') {
    return fail('FORBIDDEN', '学员只能提交待批改，不能推进到该状态', {
      to: to,
      allowed: ['queued_initial']
    })
  }

  const { db } = await getDb()
  const submissions = await tableOf('submissions')
  const events = await tableOf('submission_events')

  const found = await db.from(submissions).select('*').eq('id', submissionId).limit(1)
  const rows = Array.isArray(found.data) ? found.data : []
  if (!rows.length) {
    return fail('SUBMISSION_NOT_FOUND', '提交记录不存在', { submission_id: submissionId })
  }

  const row = rows[0]
  const data = row.data && typeof row.data === 'object' ? row.data : {}

  if (String(data.student_uid || '') !== ctx.uid) {
    return fail('FORBIDDEN', '无权操作该提交', { submission_id: submissionId })
  }

  const from = String(data.state || '')
  if (from !== 'draft') {
    return fail('ILLEGAL_TRANSITION', '不允许的状态迁移：' + (from || '(空)') + ' -> ' + to, {
      from: from,
      to: to,
      allowed: ['queued_initial']
    })
  }

  // 必须至少有一页作答图片或一段作答文本，避免把空提交推进到待初批
  const pagesTable = await tableOf('submission_pages')
  const pageRowsForSubmit = await queryRowsOrEmpty(
    db
      .from(pagesTable)
      .select('id')
      .eq('data->>submission_id', submissionId)
      .limit(MAX_SUBMISSION_PAGES + 1),
    'transition pages'
  )
  const pageCount = pageRowsForSubmit.length
  const hasAnswerText = String(data.answer_text || '').trim().length > 0
  if (pageCount === 0 && !hasAnswerText) {
    return fail('NO_ANSWER_PAGES', '还没有作答内容：请先拍照上传作答图片（或填写作答文本）再提交', {
      submission_id: submissionId
    })
  }

  const at = new Date().toISOString()
  const revRaw = Number(data.revision)
  const hasRev = Number.isInteger(revRaw) && revRaw > 0
  const baseRev = hasRev ? revRaw : 0
  let transitionBuilder = db
    .from(submissions)
    .update({
      data: Object.assign({}, data, {
        state: to,
        state_updated_by: ctx.uid,
        state_updated_at: at,
        submitted_at: at,
        revision: baseRev + 1
      }),
      updated_at: at
    })
    .eq('id', submissionId)
  if (hasRev) transitionBuilder = transitionBuilder.eq('data->>revision', String(revRaw))
  const updated = await transitionBuilder.select('id')

  const updatedRows = Array.isArray(updated.data) ? updated.data : []
  if (updated.error || updatedRows.length === 0) {
    logInternalError('transition update', updated.error || 'no rows updated')
    return fail('ILLEGAL_TRANSITION', '状态已被其它请求改变或写入失败，请刷新后重试', {
      from: from,
      to: to,
      reason: updated.error ? 'write_error' : 'state_changed_concurrently'
    })
  }

  await insertEventBestEffort(db, events, {
    id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
    owner_id: ctx.uid,
    data: {
      submission_id: submissionId,
      type: 'transition',
      from: from,
      to: to,
      actor_uid: ctx.uid,
      actor_name: ctx.name,
      actor_source: 'student_http',
      reason: String(payload.reason || '学员提交待初批'),
      created_at: at
    },
    created_at: at,
    updated_at: at
  })

  return ok({
    submission_id: submissionId,
    from: from,
    to: to,
    updated_at: at
  })
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

const ACTIONS = {
  'student.login': { handler: actionLogin, anonymous: true },
  'student.me': { handler: actionMe, anonymous: false },
  'student.logout': { handler: actionLogout, anonymous: false },
  'assignment.list': { handler: actionAssignmentList, anonymous: false },
  'assignment.get': { handler: actionAssignmentGet, anonymous: false },
  'submission.create': { handler: actionSubmissionCreate, anonymous: false },
  'submission.answer.save': { handler: actionSubmissionAnswerSave, anonymous: false },
  'submission.page.add': { handler: actionSubmissionPageAdd, anonymous: false },
  'submission.list': { handler: actionSubmissionList, anonymous: false },
  'submission.get': { handler: actionSubmissionGet, anonymous: false },
  'review.get': { handler: actionReviewGet, anonymous: false },
  'report.paper.get': { handler: actionReportPaperGet, anonymous: false },
  transition: { handler: actionTransition, anonymous: false }
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0
    const chunks = []

    req.on('data', function (chunk) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('BODY_TOO_LARGE'), { code: 'BODY_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', function () {
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', function (error) {
      reject(error)
    })
  })
}

const ALLOWED_PATHS = ['/', '/mcp', '/mcp/', '/api', '/api/']

async function handleRequest(req, res) {
  const urlPath = String(req.url || '/').split('?')[0]

  // 健康检查：便于部署后确认函数已挂上
  if (req.method === 'GET' && (urlPath === '/health' || urlPath === '/mcp/health')) {
    const cfg = await loadConfig()
    return send(res, 200, {
      ok: true,
      service: 'student-api',
      config_loaded: cfg.loaded,
      actions: Object.keys(ACTIONS),
      now: new Date().toISOString()
    })
  }

  if (req.method !== 'POST') {
    return send(res, 405, fail('METHOD_NOT_ALLOWED', '只接受 POST'))
  }

  if (ALLOWED_PATHS.indexOf(urlPath) === -1) {
    return send(res, 404, fail('NOT_FOUND', '路径不存在', { path: urlPath }))
  }

  let body
  try {
    const raw = await readBody(req)
    body = JSON.parse(raw || '{}')
  } catch (error) {
    if (error && error.code === 'BODY_TOO_LARGE') {
      return send(res, 413, fail('BODY_TOO_LARGE', '请求体过大'))
    }
    return send(res, 400, fail('BAD_REQUEST', '请求体不是合法 JSON'))
  }

  const action = String(body.action || '').trim()
  const payload = body.payload && typeof body.payload === 'object' ? body.payload : {}

  if (!action) return send(res, 400, fail('BAD_ARGUMENT', '缺少 action'))

  const entry = ACTIONS[action]
  if (!entry) {
    return send(res, 404, fail('UNKNOWN_ACTION', '未知 action：' + action, { action: action }))
  }

  try {
    const result = await entry.handler(payload)
    return send(res, 200, result)
  } catch (error) {
    if (error && error.code) {
      return send(res, 200, fail(error.code, error.message || '请求失败', error.detail))
    }
    console.error('[student-api] 未捕获异常 action=' + action, error && error.stack ? error.stack : error)
    return send(res, 500, fail('INTERNAL_ERROR', '服务端内部错误，请稍后重试'))
  }
}

const server = http.createServer(function (req, res) {
  handleRequest(req, res).catch(function (error) {
    console.error('[student-api] 顶层异常', error && error.stack ? error.stack : error)
    try {
      send(res, 500, fail('INTERNAL_ERROR', '服务端内部错误'))
    } catch (sendError) {
      /* 响应已发出，忽略 */
    }
  })
})

server.listen(PORT, '0.0.0.0', function () {
  console.log('[student-api] listening on ' + PORT)
})
