import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tree } from './_helpers/source.mjs'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

const auth = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'identity', 'studentAuth.js'))

/* ========================================================================== */
/* 学员登记与登录匹配的契约测试                                                  */
/*                                                                           */
/* 当前 C 端登录不强制邀请码：姓名 + 手机后四位必须匹配；填写邀请码时仍核对。     */
/* 任何一处放宽姓名/后四位校验，同班同学就可能互相冒充；这些断言锁定该边界。       */
/* ========================================================================== */

const CLASS_A = { invite_code: 'AB12CD', class_id: 'class-a', name: 'A 班' }

function makeStudent(overrides) {
  return {
    id: 'stu-1',
    data: Object.assign(
      {
        name: '张三',
        phone_suffix: '5678',
        class_id: 'class-a',
        class_name: 'A 班',
        invite_code: 'AB12CD',
        status: 'active'
      },
      overrides || {}
    )
  }
}

test('同班合法学员：三项全对放行', () => {
  const normalized = {
    invite_code: auth.normalizeInviteCode('ab12cd'),
    name: auth.normalizeName('张三'),
    phone_suffix: auth.normalizePhoneSuffix('13800135678')
  }
  assert.equal(auth.matchStudentRecord(makeStudent(), normalized), true)
})

test('大小写与空格差异不应阻止登录（容错但不放宽匹配）', () => {
  const normalized = {
    invite_code: auth.normalizeInviteCode(' ab12cd '),
    name: auth.normalizeName(' 张 三 '),
    phone_suffix: auth.normalizePhoneSuffix('5678')
  }
  assert.equal(auth.matchStudentRecord(makeStudent(), normalized), true)
})

test('只知邀请码不能登录：姓名必须匹配', () => {
  const normalized = {
    invite_code: 'AB12CD',
    name: '李四',
    phone_suffix: '5678'
  }
  assert.equal(auth.matchStudentRecord(makeStudent(), normalized), false)
})

test('只知邀请码+姓名不能登录：手机后四位必须匹配', () => {
  const normalized = {
    invite_code: 'AB12CD',
    name: '张三',
    phone_suffix: '0000'
  }
  assert.equal(auth.matchStudentRecord(makeStudent(), normalized), false)
})

test('跨班不能登录：邀请码属于别的班级', () => {
  const normalized = {
    invite_code: 'ZZ99ZZ',
    name: '张三',
    phone_suffix: '5678'
  }
  assert.equal(auth.matchStudentRecord(makeStudent(), normalized), false)
})

test('停用学员即使三项全对也不能登录', () => {
  const normalized = {
    invite_code: 'AB12CD',
    name: '张三',
    phone_suffix: '5678'
  }
  assert.equal(auth.matchStudentRecord(makeStudent({ status: 'disabled' }), normalized), false)
})

test('班级邀请码重置后，学员记录若未同步新码则无法用新码登录（暴露同步缺失）', () => {
  const rotated = makeStudent({ invite_code: 'NEW999' })
  const withOldCode = { invite_code: 'AB12CD', name: '张三', phone_suffix: '5678' }
  assert.equal(
    auth.matchStudentRecord(rotated, withOldCode),
    false,
    '重置后旧码必须失效，否则重置形同虚设'
  )

  const withNewCode = { invite_code: 'NEW999', name: '张三', phone_suffix: '5678' }
  assert.equal(auth.matchStudentRecord(rotated, withNewCode), true)
})

test('缺少 class_id 的记录不能用于登录（避免无班级学员产生孤儿数据）', () => {
  const normalized = { invite_code: 'AB12CD', name: '张三', phone_suffix: '5678' }
  assert.equal(auth.matchStudentRecord(makeStudent({ class_id: '' }), normalized), false)
})

test('C 端当前不强制邀请码：姓名 + 手机后四位匹配即可登录', () => {
  const normalized = auth.validateLoginInput({ name: ' 张 三 ', phone_suffix: '13800135678' })
  assert.equal(normalized.ok, true, '不填邀请码应通过输入校验')
  assert.equal(normalized.normalized.invite_code, '')
  assert.equal(auth.matchStudentRecord(makeStudent(), normalized.normalized), true)
})

test('不填邀请码时姓名或手机后四位不对仍不能登录', () => {
  const wrongName = { invite_code: '', name: '李四', phone_suffix: '5678' }
  const wrongPhone = { invite_code: '', name: '张三', phone_suffix: '0000' }
  assert.equal(auth.matchStudentRecord(makeStudent(), wrongName), false)
  assert.equal(auth.matchStudentRecord(makeStudent(), wrongPhone), false)
})

test('学员登录接口与页面：邀请码可选、不填时按手机后四位查候选、多重匹配要求补充邀请码', () => {
  const server = readFileSync(path.join(ROOT, 'functions', 'student-api', 'kernel.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'student-api', 'actions.js'), 'utf8') + '\n' + tree('functions/student-api/actions') + '\n' + readFileSync(path.join(ROOT, 'functions', 'student-api', 'server.js'), 'utf8')
  assert.match(server, /const hasInviteCode = Boolean\(normalized\.invite_code\)/, '按是否填写邀请码分流')
  assert.match(server, /hasInviteCode \? 'data->>invite_code' : 'data->>phone_suffix'/, '未填邀请码时按手机后四位查候选')
  assert.match(server, /const matches = studentAuth\.findMatchingStudents\(candidates, normalized\)/)
  assert.match(server, /STUDENT_AMBIGUOUS/, '同名同后四位多条匹配要求补充邀请码或联系老师')
  assert.match(server, /if \(matches\.length > 1\)/, '必须显式处理多重匹配，不能擅自取第一条')

  const login = readFileSync(path.join(ROOT, 'src', 'pages', 'student', 'StudentLogin.jsx'), 'utf8')
  assert.match(login, /if \(!name \|\| !phoneSuffix\)/, '登录页只要求姓名和手机后四位')
  assert.match(login, /label="班级邀请码（可选）"/, '邀请码在页面上标为可选')
  assert.doesNotMatch(login, /if \(!inviteCode \|\| !name \|\| !phoneSuffix\)/, '不再要求邀请码必填')
  assert.match(login, /姓名和手机号后四位进入/, '页面说明当前登录方式')
})

/* ========================================================================== */
/* 会话与登出                                                                  */
/* ========================================================================== */

test('学员 token 只存哈希：库里泄漏也无法直接冒用', () => {
  const session = auth.buildSession({})
  assert.notEqual(session.token_hash, session.token)
  assert.equal(session.token_hash.length, 64, 'sha256 十六进制应为 64 位')
  assert.equal(auth.hashSessionToken(session.token), session.token_hash)
})

test('登出后旧 token 失效（哈希被清空）', () => {
  const session = auth.buildSession({})
  const beforeLogout = auth.validateSession({
    stored: { token_hash: session.token_hash, expires_at: session.expires_at },
    presentedToken: session.token
  })
  assert.equal(beforeLogout.valid, true)

  // 登出即把 token_hash 置空
  const afterLogout = auth.validateSession({
    stored: { token_hash: '', expires_at: session.expires_at },
    presentedToken: session.token
  })
  assert.equal(afterLogout.valid, false)
  assert.equal(afterLogout.reason, 'token_mismatch')
})

test('凭证 7 天有效，与页面说明一致', () => {
  const day = 24 * 60 * 60 * 1000
  assert.equal(auth.SESSION_TTL_MS, 7 * day, '页面写 7 天，逻辑必须也是 7 天')
})

/* ========================================================================== */
/* 路由可达性（静态检查）                                                       */
/*                                                                           */
/* 学员登录路由必须是 public：否则会被「未登录 → 员工登录」分支挡死，            */
/* 而学员永远不可能有平台员工身份。这个 bug 只能在代码层拦住。                  */
/* ========================================================================== */

test('App 路由表中学员登录标记为 public', () => {
  const source = readFileSync(path.join(ROOT, 'src', 'App.jsx'), 'utf8')

  assert.match(source, /#\/student\/login/, '缺少学员登录路由')
  assert.match(
    source,
    /pattern:\s*'#\/student\/login'[^}]*public:\s*true/,
    '学员登录路由必须标记 public: true，否则未登录时无法进入'
  )

  // 公开分支必须排在「未登录」判定之前
  const publicIdx = source.indexOf('matchedRoute.public')
  const notSignedInIdx = source.indexOf('if (!me.signedIn)')
  assert.ok(publicIdx > 0, '缺少 public 路由渲染分支')
  assert.ok(notSignedInIdx > 0, '缺少未登录分支')
  assert.ok(
    publicIdx < notSignedInIdx,
    'public 分支必须先于未登录分支，否则学员进不到登录页'
  )
})

test('学员登录页不保存姓名与手机号到 storage', () => {
  const source = readFileSync(path.join(ROOT, 'src', 'pages', 'student', 'StudentLogin.jsx'), 'utf8')

  // 只允许存 token
  assert.match(source, /writeStudentToken/, '应使用 writeStudentToken 保存凭证')
  // 明确不应把表单字段写进 localStorage
  assert.ok(
    !/localStorage\.setItem\([^)]*name/i.test(source),
    '不应把姓名写入 localStorage'
  )
  assert.ok(
    !/localStorage\.setItem\([^)]*phone/i.test(source),
    '不应把手机号写入 localStorage'
  )
})

test('src/pages 下的相对导入层级正确（防止构建期 Could not resolve）', () => {
  // 这两个目录都位于 src/pages/ 的下一层，指向 src/ 下同级目录都必须是 ../../
  const files = [
    ['pages', 'student', 'StudentLogin.jsx'],
    ['pages', 'admin', 'AdminSettings.jsx'],
    ['pages', 'admin', 'AdminAssignments.jsx']
  ]

  for (const segments of files) {
    const filePath = path.join(ROOT, 'src', ...segments)
    const source = readFileSync(filePath, 'utf8')
    const importLines = source.split('\n').filter((line) => /^\s*import .* from '\.\.?\//.test(line))

    for (const line of importLines) {
      // 位于 src/pages/<dir>/ 的文件，跨目录必须走 ../../；
      // 只用 ../ 会解析到 src/pages/<x> 而非 src/<x>
      assert.ok(
        !/from '\.\.\/(components|lib|data)\//.test(line),
        `${segments.join('/')} 的相对导入层级错误（应 ../../）：${line.trim()}`
      )
    }
  }
})
