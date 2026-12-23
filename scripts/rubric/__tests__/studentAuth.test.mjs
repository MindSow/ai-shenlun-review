import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const auth = require(path.join(HERE, '..', '..', '..', 'functions', 'api', 'lib', 'shared', 'backend', 'identity', 'studentAuth.js'))

const {
  normalizePhoneSuffix,
  normalizeName,
  normalizeInviteCode,
  validateLoginInput,
  matchStudentRecord,
  findMatchingStudents,
  buildSession,
  validateSession,
  hashSessionToken,
  generateInviteCode,
  INVITE_ALPHABET,
  SESSION_TTL_MS
} = auth

/* ========================================================================== */
/* 输入归一：容错但不能放宽安全边界                                              */
/* ========================================================================== */

test('手机号只保留后四位，输入容错', () => {
  assert.equal(normalizePhoneSuffix('13812345678'), '5678')
  assert.equal(normalizePhoneSuffix('后四位 5678'), '5678')
  assert.equal(normalizePhoneSuffix('5678'), '5678')
  assert.equal(normalizePhoneSuffix(''), '')
  assert.equal(normalizePhoneSuffix(null), '')
  // 短于 4 位时保留原样，由校验去拦截
  assert.equal(normalizePhoneSuffix('12'), '12')
})

test('姓名归一去掉所有空白', () => {
  assert.equal(normalizeName(' 张 三 '), '张三')
  assert.equal(normalizeName('张\u3000三'), '张三')
})

test('邀请码归一：去空白并转大写', () => {
  assert.equal(normalizeInviteCode(' ab12 cd '), 'AB12CD')
  assert.equal(normalizeInviteCode('abcd'), 'ABCD')
})

/* ========================================================================== */
/* 登录输入校验                                                                 */
/* ========================================================================== */

test('合法输入通过校验并返回归一结果', () => {
  const result = validateLoginInput({
    invite_code: ' ab12cd ',
    name: '张三',
    phone_suffix: '13812345678'
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.normalized, {
    invite_code: 'AB12CD',
    name: '张三',
    phone_suffix: '5678'
  })
})

test('邀请码可不填：仅姓名 + 手机后四位通过校验', () => {
  const result = validateLoginInput({ name: '张三', phone_suffix: '13812345678' })
  assert.equal(result.ok, true, '不填邀请码也应通过基本校验')
  assert.deepEqual(result.normalized, {
    invite_code: '',
    name: '张三',
    phone_suffix: '5678'
  })
  assert.equal(
    result.problems.some((p) => p.code === 'EMPTY_INVITE_CODE'),
    false,
    '不应再要求邀请码必填'
  )
})

test('姓名与手机后四位仍必须填写，缺任一项拦下', () => {
  const cases = [
    [{ phone_suffix: '5678' }, 'EMPTY_NAME'],
    [{ invite_code: 'AB12CD', phone_suffix: '5678' }, 'EMPTY_NAME'],
    [{ name: '张三' }, 'EMPTY_PHONE_SUFFIX'],
    [{ invite_code: 'AB12CD', name: '张三' }, 'EMPTY_PHONE_SUFFIX']
  ]

  for (const [input, expectedCode] of cases) {
    const result = validateLoginInput(input)
    assert.equal(result.ok, false, `${JSON.stringify(input)} 不应通过`)
    assert.ok(
      result.problems.some((p) => p.code === expectedCode),
      `应包含 ${expectedCode}，实际 ${result.problems.map((p) => p.code).join(',')}`
    )
  }
})

test('手机后四位不足 4 位被拦下', () => {
  const result = validateLoginInput({ invite_code: 'AB12CD', name: '张三', phone_suffix: '12' })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.code === 'PHONE_SUFFIX_INVALID'))
})

test('邀请码过短或过长被拦下', () => {
  const short = validateLoginInput({ invite_code: 'A', name: '张三', phone_suffix: '5678' })
  assert.ok(short.problems.some((p) => p.code === 'INVITE_CODE_LENGTH'))

  const long = validateLoginInput({ invite_code: 'A'.repeat(40), name: '张三', phone_suffix: '5678' })
  assert.ok(long.problems.some((p) => p.code === 'INVITE_CODE_LENGTH'))
})

/* ========================================================================== */
/* 学员记录匹配：三者都要对上                                                   */
/* ========================================================================== */

const RECORD = {
  id: 's1',
  data: {
    name: '张三',
    phone_suffix: '5678',
    class_id: 'c1',
    invite_code: 'AB12CD',
    status: 'active'
  }
}

test('邀请码 + 姓名 + 后四位全部匹配才通过', () => {
  const ok = matchStudentRecord(RECORD, { invite_code: 'AB12CD', name: '张三', phone_suffix: '5678' })
  assert.equal(ok, true)
})

test('不填邀请码时：姓名 + 手机后四位匹配即可通过', () => {
  const ok = matchStudentRecord(RECORD, { invite_code: '', name: '张三', phone_suffix: '5678' })
  assert.equal(ok, true, 'C 端登录当前不强制邀请码')
  assert.equal(
    matchStudentRecord(RECORD, { name: '张三', phone_suffix: '5678' }),
    true,
    '缺少 invite_code 字段也视为未填'
  )
  assert.equal(
    matchStudentRecord(RECORD, { invite_code: '', name: '张三', phone_suffix: '9999' }),
    false,
    '不填邀请码时手机后四位仍必须正确'
  )
})

test('填错邀请码仍不能登录（填了就要核对）', () => {
  const bad = matchStudentRecord(RECORD, { invite_code: 'ZZ99ZZ', name: '张三', phone_suffix: '5678' })
  assert.equal(bad, false)
})

test('存在多条匹配时 findMatchingStudents 全部返回，由调用方要求补充邀请码', () => {
  const records = [
    RECORD,
    { id: 's2', data: Object.assign({}, RECORD.data, { class_id: 'c2', invite_code: 'CD34EF' }) }
  ]
  const matches = findMatchingStudents(records, { invite_code: '', name: '张三', phone_suffix: '5678' })
  assert.equal(matches.length, 2, '不填邀请码且同名同手机后四位应发现多重匹配，避免擅自选一个')
  const narrowed = findMatchingStudents(records, {
    invite_code: 'CD34EF',
    name: '张三',
    phone_suffix: '5678'
  })
  assert.equal(narrowed.length, 1, '填写邀请码后可唯一定位')
  assert.equal(narrowed[0].id, 's2')
})

test('姓名不符时不能免密进入（同班同学不能互相冒充）', () => {
  const bad = matchStudentRecord(RECORD, { invite_code: 'AB12CD', name: '李四', phone_suffix: '5678' })
  assert.equal(bad, false)
  assert.equal(
    matchStudentRecord(RECORD, { invite_code: '', name: '李四', phone_suffix: '5678' }),
    false,
    '不填邀请码时姓名仍必须正确'
  )
})

test('手机后四位不符时不能进入', () => {
  const bad = matchStudentRecord(RECORD, { invite_code: 'AB12CD', name: '张三', phone_suffix: '9999' })
  assert.equal(bad, false)
})

test('邀请码不符时不能进入（跨班冒充）', () => {
  const bad = matchStudentRecord(RECORD, { invite_code: 'ZZZZZZ', name: '张三', phone_suffix: '5678' })
  assert.equal(bad, false)
})

test('停用的学员记录不能再登录', () => {
  const disabled = {
    id: 's2',
    data: Object.assign({}, RECORD.data, { status: 'disabled' })
  }
  const result = matchStudentRecord(disabled, {
    invite_code: 'AB12CD',
    name: '张三',
    phone_suffix: '5678'
  })
  assert.equal(result, false)
})

/* ========================================================================== */
/* session 生成与校验                                                          */
/* ========================================================================== */

test('session token 是随机高熵串，两次生成不同', () => {
  const a = buildSession({ now: Date.now() })
  const b = buildSession({ now: Date.now() })

  assert.ok(a.token.length >= 32)
  assert.notEqual(a.token, b.token, '两次生成的 token 不能相同')
  assert.notEqual(a.token_hash, a.token, '库里存的必须是哈希，不是明文')
  assert.equal(a.token_hash, hashSessionToken(a.token), '哈希必须可复算')
})

test('session 有效期正确计算', () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  const session = buildSession({ now: now })

  assert.equal(session.ttl_ms, SESSION_TTL_MS)
  const expectedExpiry = new Date(now + SESSION_TTL_MS).toISOString()
  assert.equal(session.expires_at, expectedExpiry)
})

test('有效 token 通过校验并返回剩余时间', () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  const session = buildSession({ ttlMs: 1000 * 60, now: now })

  const result = validateSession({
    stored: { token_hash: session.token_hash, expires_at: session.expires_at },
    presentedToken: session.token,
    now: now + 1000
  })

  assert.equal(result.valid, true)
  assert.ok(result.remaining_ms > 0)
})

test('过期 token 被拒绝，reason 明确为 expired', () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  const session = buildSession({ ttlMs: 1000, now: now })

  const result = validateSession({
    stored: { token_hash: session.token_hash, expires_at: session.expires_at },
    presentedToken: session.token,
    now: now + 5000
  })

  assert.equal(result.valid, false)
  assert.equal(result.reason, 'expired')
})

test('错误 token 被拒绝（哈希不匹配）', () => {
  const now = Date.now()
  const session = buildSession({ now: now })

  const result = validateSession({
    stored: { token_hash: session.token_hash, expires_at: session.expires_at },
    presentedToken: 'wrong-token',
    now: now
  })

  assert.equal(result.valid, false)
  assert.equal(result.reason, 'token_mismatch')
})

test('无 session 或无 token 时分别给出不同原因', () => {
  assert.equal(validateSession({ stored: null, presentedToken: 'x' }).reason, 'no_session')
  assert.equal(validateSession({ stored: {}, presentedToken: '' }).reason, 'no_token')
})

/* ========================================================================== */
/* 邀请码生成                                                                 */
/* ========================================================================== */

test('邀请码只含免混淆字符，便于手抄口述', () => {
  const code = generateInviteCode(6)
  assert.equal(code.length, 6)
  for (const ch of code) {
    assert.ok(INVITE_ALPHABET.includes(ch), `字符 ${ch} 不在允许集合内`)
  }
  // 明确排除易混淆字符
  for (const bad of ['0', 'O', '1', 'I', 'L']) {
    assert.ok(!INVITE_ALPHABET.includes(bad), `不应包含易混淆字符 ${bad}`)
  }
})

test('邀请码多次生成基本不重复', () => {
  const set = new Set()
  for (let i = 0; i < 200; i += 1) set.add(generateInviteCode(8))
  assert.ok(set.size > 195, `200 次生成的唯一数应接近 200，实际 ${set.size}`)
})
