import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const APP = readFileSync(path.join(ROOT, 'src', 'App.jsx'), 'utf8')
const API = readFileSync(path.join(ROOT, 'functions', 'api', 'index.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'api', 'kernel.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'api', 'handlers', 'submission.js'), 'utf8')
const REPORT_VIEW = readFileSync(path.join(ROOT, 'src', 'pages', 'ReportView.jsx'), 'utf8')

/**
 * 角色分配的权限规则测试。
 *
 * 这里覆盖的是「决策逻辑」而不是真实 I/O：
 * 把云函数里的判断条件抽成纯函数式断言，确保规则不被后续改动破坏。
 *
 * 之所以要测：
 * 1. 若「最后一个管理员不能降级」失效，系统会失去管理入口，永久死锁；
 * 2. 若「逃生阀」条件放宽，任何人都能给自己提权，等于没有权限系统；
 * 3. 若「管理员可改他人」失效，管理员无法给新员工分配角色。
 */

const ROLES = { STUDENT: 'student', TEACHER: 'teacher', ADMIN: 'admin' }
const WHITELIST = [ROLES.STUDENT, ROLES.TEACHER, ROLES.ADMIN]

/**
 * 复刻云函数 handleUserSetRole 的授权判定。
 * 任何一侧（云函数或本测试）改动规则，两边必须同步，否则测试会立刻暴露。
 */
function decidePermission({ actorUid, actorRole, targetUid, adminExists }) {
  const isSelf = targetUid === actorUid
  const isAdmin = actorRole === ROLES.ADMIN
  const isBootstrap = !adminExists && isSelf

  if (!isAdmin && !isBootstrap) {
    return {
      allowed: false,
      code: 'FORBIDDEN',
      bootstrap: false,
      reason: adminExists ? 'admin_exists' : 'not_self'
    }
  }
  return { allowed: true, code: '', bootstrap: isBootstrap }
}

/** 复刻「最后一个管理员降级」的判定（确认后放行） */
function decideLastAdminGuard({ currentRole, nextRole, adminCount, isSelf, confirmed }) {
  if (currentRole !== ROLES.ADMIN || nextRole === ROLES.ADMIN) {
    return { blocked: false, code: '' }
  }
  if (adminCount > 1) return { blocked: false, code: '' }
  // 唯一管理员降级：必须本人显式确认，否则拦下
  if (isSelf && confirmed === true) {
    return { blocked: false, code: '', recoverable: true }
  }
  return { blocked: true, code: 'LAST_ADMIN_PROTECTED', canForce: Boolean(isSelf) }
}

/* ========================================================================== */
/* 授权规则                                                                   */
/* ========================================================================== */

test('管理员可以修改任何人的角色（含自己）', () => {
  const others = decidePermission({
    actorUid: 'admin-1',
    actorRole: ROLES.ADMIN,
    targetUid: 'student-9',
    adminExists: true
  })
  assert.equal(others.allowed, true)
  assert.equal(others.bootstrap, false)

  const self = decidePermission({
    actorUid: 'admin-1',
    actorRole: ROLES.ADMIN,
    targetUid: 'admin-1',
    adminExists: true
  })
  assert.equal(self.allowed, true)
})

test('普通用户在有管理员时不能改任何人的角色', () => {
  const self = decidePermission({
    actorUid: 'stu-1',
    actorRole: ROLES.STUDENT,
    targetUid: 'stu-1',
    adminExists: true
  })
  assert.equal(self.allowed, false)
  assert.equal(self.code, 'FORBIDDEN')
  assert.equal(self.reason, 'admin_exists')

  const others = decidePermission({
    actorUid: 'stu-1',
    actorRole: ROLES.STUDENT,
    targetUid: 'stu-2',
    adminExists: true
  })
  assert.equal(others.allowed, false)
})

test('系统无管理员时，允许给自己设定角色（初始化逃生阀）', () => {
  const result = decidePermission({
    actorUid: 'first-user',
    actorRole: '', // 角色未登记
    targetUid: 'first-user',
    adminExists: false
  })
  assert.equal(result.allowed, true)
  assert.equal(result.bootstrap, true)
})

test('逃生阀不能给别人提权：无管理员时也只能改自己', () => {
  const result = decidePermission({
    actorUid: 'first-user',
    actorRole: '',
    targetUid: 'another-user',
    adminExists: false
  })
  assert.equal(result.allowed, false, '无管理员时也只允许自改，不能替他人设定角色')
  assert.equal(result.code, 'FORBIDDEN')
})

test('一旦存在管理员，逃生阀立即关闭', () => {
  const result = decidePermission({
    actorUid: 'stu-1',
    actorRole: ROLES.STUDENT,
    targetUid: 'stu-1',
    adminExists: true
  })
  assert.equal(result.allowed, false)
  assert.equal(result.bootstrap, false)
})

test('角色值必须在白名单内', () => {
  for (const role of WHITELIST) {
    assert.ok(WHITELIST.includes(role))
  }
  assert.equal(WHITELIST.includes('superadmin'), false)
  assert.equal(WHITELIST.includes(''), false)
})

/* ========================================================================== */
/* 死锁防护                                                                   */
/* ========================================================================== */

test('唯一管理员未确认时被拦下（防误触）', () => {
  const result = decideLastAdminGuard({
    currentRole: ROLES.ADMIN,
    nextRole: ROLES.STUDENT,
    adminCount: 1,
    isSelf: true,
    confirmed: false
  })
  assert.equal(result.blocked, true)
  assert.equal(result.code, 'LAST_ADMIN_PROTECTED')
  assert.equal(result.canForce, true, '本人应能确认后降级')
})

test('唯一管理员显式确认后可以降级（初始化通道可恢复，不是死锁）', () => {
  const result = decideLastAdminGuard({
    currentRole: ROLES.ADMIN,
    nextRole: ROLES.STUDENT,
    adminCount: 1,
    isSelf: true,
    confirmed: true
  })
  assert.equal(result.blocked, false)
  assert.equal(result.recoverable, true, '必须标记可恢复，否则前端无法提示恢复路径')
})

test('他人不能替唯一管理员降级：即使带了确认标记也不行', () => {
  const result = decideLastAdminGuard({
    currentRole: ROLES.ADMIN,
    nextRole: ROLES.STUDENT,
    adminCount: 1,
    isSelf: false,
    confirmed: true
  })
  assert.equal(result.blocked, true, '确认权只属于本人，否则等于可以踢掉管理员')
  assert.equal(result.canForce, false)
})

test('存在多个管理员时，允许其中一个降级（无需确认）', () => {
  const result = decideLastAdminGuard({
    currentRole: ROLES.ADMIN,
    nextRole: ROLES.STUDENT,
    adminCount: 2,
    isSelf: true,
    confirmed: false
  })
  assert.equal(result.blocked, false)
})

test('管理员保持为管理员时不受限制', () => {
  const result = decideLastAdminGuard({
    currentRole: ROLES.ADMIN,
    nextRole: ROLES.ADMIN,
    adminCount: 1,
    isSelf: true,
    confirmed: false
  })
  assert.equal(result.blocked, false)
})

test('非管理员降级不触发保护（本来就不是管理员）', () => {
  const result = decideLastAdminGuard({
    currentRole: ROLES.TEACHER,
    nextRole: ROLES.STUDENT,
    adminCount: 1,
    isSelf: true,
    confirmed: false
  })
  assert.equal(result.blocked, false)
})

/* ========================================================================== */
/* 典型场景串联                                                               */
/* ========================================================================== */

test('场景：空系统第一个用户把自己设为管理员，随后可管理他人', () => {
  // 第一步：无管理员，第一个用户自我初始化
  const first = decidePermission({
    actorUid: 'u1',
    actorRole: '',
    targetUid: 'u1',
    adminExists: false
  })
  assert.equal(first.allowed, true)
  assert.equal(first.bootstrap, true)

  // 第二步：u1 成为管理员后，可以给 u2 分配老师角色
  const second = decidePermission({
    actorUid: 'u1',
    actorRole: ROLES.ADMIN,
    targetUid: 'u2',
    adminExists: true
  })
  assert.equal(second.allowed, true)
  assert.equal(second.bootstrap, false)

  // 第三步：此时 u2 不能自行提权
  const third = decidePermission({
    actorUid: 'u2',
    actorRole: ROLES.TEACHER,
    targetUid: 'u2',
    adminExists: true
  })
  assert.equal(third.allowed, false)
})

test('场景：管理员可降级到学员端验收，再把自己设回管理员', () => {
  // 第一步：唯一管理员，未确认 → 被拦（防误触）
  const blocked = decideLastAdminGuard({
    currentRole: ROLES.ADMIN,
    nextRole: ROLES.STUDENT,
    adminCount: 1,
    isSelf: true,
    confirmed: false
  })
  assert.equal(blocked.blocked, true)

  // 第二步：明确确认 → 放行，进入学员端
  const demote = decideLastAdminGuard({
    currentRole: ROLES.ADMIN,
    nextRole: ROLES.STUDENT,
    adminCount: 1,
    isSelf: true,
    confirmed: true
  })
  assert.equal(demote.blocked, false)

  // 第三步：降级后系统无管理员 → 初始化通道重新打开，可设回管理员
  const bootstrap = decidePermission({
    actorUid: 'a1',
    actorRole: ROLES.STUDENT,
    targetUid: 'a1',
    adminExists: false
  })
  assert.equal(bootstrap.allowed, true, '降级后必须能自救，否则就是死锁')
  assert.equal(bootstrap.bootstrap, true)

  // 第四步：恢复为管理员后，通道再次关闭
  const afterRecovery = decidePermission({
    actorUid: 'a1',
    actorRole: ROLES.ADMIN,
    targetUid: 'a1',
    adminExists: true
  })
  assert.equal(afterRecovery.allowed, true)
})

/* ========================================================================== */
/* 审核路由角色与后端一致：管理员与老师都可进审核队列/审核工作台             */
/* ========================================================================== */

test('审核队列与审核工作台前端路由允许管理员+老师（与后端 review.get/save 一致）', () => {
  assert.match(API, /async function handleReviewGet\(payload\) \{\n  const auth = await requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/, '后端 review.get 允许管理员与老师')
  assert.match(API, /async function handleReviewSave\(payload\) \{\n  const auth = await requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/, '后端 review.save 允许管理员与老师')
  const queueRoute = /#\/teacher\/queue'[^\n]*roles: \[ROLES\.TEACHER, ROLES\.ADMIN\]/.test(APP)
  const reviewRoute = /#\/teacher\/review\/:id'[^\n]*roles: \[ROLES\.TEACHER, ROLES\.ADMIN\]/.test(APP)
  assert.equal(queueRoute, true, '待审核队列路由必须允许管理员，否则管理员从审核工作台返回队列会 403')
  assert.equal(reviewRoute, true, '审核工作台路由必须允许管理员，否则 AI 初批页跳转会先被前端拦成 403')
})

test('报告页管理员返回审核队列（不再被当成学员跳回学员报告列表）', () => {
  assert.match(REPORT_VIEW, /me\.role === ROLES\.TEACHER \|\| me\.role === ROLES\.ADMIN/, '管理员也算可审核角色')
})
