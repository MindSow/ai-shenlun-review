'use strict'

/**
 * 身份与可见范围策略纯内核（两个云函数共享同一份）：
 * - 角色合法化（只认白名单角色）
 * - 从 teacher_scopes / class_members 行中提取去重 class_id
 * - 可见班级范围判定（学员仅本人班级；老师按 teacher_scopes；管理员全局；未知角色不拦截）
 * 不读 DB（行数据由 handler 传入）、不碰网络/密钥；handler 只负责取数与返回。
 */

const ROLES = Object.freeze({
  STUDENT: 'student',
  TEACHER: 'teacher',
  ADMIN: 'admin'
})

const ROLE_WHITELIST = Object.freeze([ROLES.STUDENT, ROLES.TEACHER, ROLES.ADMIN])

function asString(value, fallback) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback === undefined ? '' : fallback
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 白名单以外的角色返回空串（调用方按「未登记」处理，不信任客户端传来的角色） */
function normalizeRole(role) {
  const value = asString(role, '').trim()
  return ROLE_WHITELIST.indexOf(value) === -1 ? '' : value
}

/** 从范围表行中提取去重后的 class_id 列表（保持出现顺序） */
function extractClassIds(rows) {
  const list = Array.isArray(rows) ? rows : []
  const ids = []
  const seen = {}
  for (let i = 0; i < list.length; i += 1) {
    const data = isPlainObject(list[i] && list[i].data) ? list[i].data : {}
    const cid = asString(data.class_id, '').trim()
    if (cid && !seen[cid]) {
      seen[cid] = true
      ids.push(cid)
    }
  }
  return ids
}

/** 学员身份（学员 token 或员工身份但角色为学员）：只能看到自己记录里的班级 */
function studentScope(classIds, options) {
  const list = Array.isArray(classIds) ? classIds.filter(Boolean) : []
  const opts = options || {}
  const fromMembership = opts.kind === 'staff_student'
  return {
    classIds: list.slice(),
    enforced: fromMembership ? list.length > 0 : true,
    note: list.length
      ? ''
      : fromMembership
        ? 'class_members 里未找到该学员的班级'
        : '学员记录缺少班级'
  }
}

/** 老师：按 teacher_scopes 过滤（为空时不拦截，保持既有行为并在 note 提示） */
function teacherScope(classIds) {
  const list = Array.isArray(classIds) ? classIds.filter(Boolean) : []
  return {
    classIds: list.slice(),
    enforced: list.length > 0,
    note: list.length ? '' : 'teacher_scopes 为空，未做班级过滤'
  }
}

/** 管理员：全局视角 */
function adminScope() {
  return { classIds: [], enforced: false, note: '管理员为全局视角' }
}

/** 角色未登记：不拦截（非安全拦截），保持既有行为 */
function unknownRoleScope() {
  return { classIds: [], enforced: false, note: '角色未登记，未做范围过滤（非安全拦截）' }
}

/**
 * 纯范围决策：不读库；需要查表的场景由 handler 先取好 loaded 再传入。
 * ctx: { kind: 'student'|'staff', role, classIds?: string[], loadedClassIds?: string[] }
 */
function visibleClassScope(ctx, loadedClassIds) {
  const actor = ctx || {}
  if (actor.kind === 'student') return studentScope(actor.classIds, { kind: 'student' })
  if (actor.role === ROLES.STUDENT) return studentScope(loadedClassIds, { kind: 'staff_student' })
  if (actor.role === ROLES.TEACHER) return teacherScope(loadedClassIds || actor.classIds)
  if (actor.role === ROLES.ADMIN) return adminScope()
  return unknownRoleScope()
}

/* ESM-BRIDGE:START */
module.exports = {
  ROLES,
  ROLE_WHITELIST,
  normalizeRole,
  extractClassIds,
  studentScope,
  teacherScope,
  adminScope,
  unknownRoleScope,
  visibleClassScope
}
/* ESM-BRIDGE:END */
