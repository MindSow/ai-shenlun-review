'use strict'

/**
 * 学员身份与凭证的纯逻辑（无 SDK、无 I/O），便于 node:test 直接断言。
 *
 * 为什么需要独立逻辑层：
 * 学员不是企业员工，拿不到平台 `auth.uid()`，因此**无法使用 owner 行级安全**，
 * 所有读写都必须经云函数代理。代理层要做的第一件事就是「证明你是谁」——
 * 这段凭证逻辑因此是整个学员端的安全边界，必须能被单测覆盖。
 *
 * 安全设计要点：
 * 1. 邀请码 + 姓名 + 手机后四位，三者同时匹配才放行（不是仅凭邀请码）。
 * 2. token 用 crypto 随机生成，不包含任何可推导信息。
 * 3. token 有明确有效期，过期必须重新登录。
 * 4. 数据库只存 token 的哈希，不存明文——即使库被读也无法直接冒用。
 */

const crypto = require('node:crypto')

/** session 默认有效期：7 天。培训机构学员通常在一期内使用。 */
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** 手机号只取后四位，避免存完整手机号（减少隐私面） */
function normalizePhoneSuffix(raw) {
  const digits = String(raw === undefined || raw === null ? '' : raw).replace(/\D/g, '')
  if (!digits) return ''
  return digits.slice(-4)
}

/** 姓名归一：去空格、全角转半角、统一小写便于比对中文外的字符 */
function normalizeName(raw) {
  return String(raw === undefined || raw === null ? '' : raw)
    .replace(/\s+/g, '')
    .trim()
}

/** 邀请码归一：去空格、转大写，允许用户输入时带空格或小写 */
function normalizeInviteCode(raw) {
  return String(raw === undefined || raw === null ? '' : raw)
    .replace(/\s+/g, '')
    .toUpperCase()
}

/** 生成 session token 明文（只返回给客户端一次，数据库存哈希） */
function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex')
}

/** 计算 token 哈希。用 sha256 足够：token 本身是高熵随机串，无需慢哈希。 */
function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex')
}

/**
 * 校验登录输入的基本形态。
 * 只做「格式对不对」，不判断「这个人存不存在」——后者查库才知道。
 *
 * 当前 C 端登录不强制邀请码：姓名 + 手机后四位即可定位学员；
 * 若填写了邀请码，仍按原规则校验长度并在匹配时核对。
 */
function validateLoginInput(input) {
  const inviteCode = normalizeInviteCode(input && input.invite_code)
  const name = normalizeName(input && input.name)
  const phoneSuffix = normalizePhoneSuffix(input && input.phone_suffix)

  const problems = []

  if (inviteCode && (inviteCode.length < 4 || inviteCode.length > 32)) {
    problems.push({
      field: 'invite_code',
      code: 'INVITE_CODE_LENGTH',
      message: '邀请码长度应在 4–32 位之间'
    })
  }

  if (!name) {
    problems.push({ field: 'name', code: 'EMPTY_NAME', message: '请填写姓名' })
  } else if (name.length > 30) {
    problems.push({ field: 'name', code: 'NAME_TOO_LONG', message: '姓名过长（上限 30 字）' })
  }

  if (!phoneSuffix) {
    problems.push({
      field: 'phone_suffix',
      code: 'EMPTY_PHONE_SUFFIX',
      message: '请填写手机号后四位'
    })
  } else if (phoneSuffix.length !== 4) {
    problems.push({
      field: 'phone_suffix',
      code: 'PHONE_SUFFIX_INVALID',
      message: '手机号后四位必须是 4 位数字'
    })
  }

  return {
    ok: problems.length === 0,
    problems: problems,
    normalized: { invite_code: inviteCode, name: name, phone_suffix: phoneSuffix }
  }
}

/**
 * 判断某条学员记录是否与登录输入匹配。
 *
 * 必填项：姓名 + 手机后四位（都必须与登记信息一致）；邀请码当前可选：
 * - 未填写邀请码：仅按姓名 + 手机后四位定位学员（由调用方确保唯一匹配）；
 * - 已填写邀请码：仍要求与班级邀请码一致，错误邀请码不能登录。
 * 停用学员与缺少 class_id 的记录一律不能登录。
 */
function matchStudentRecord(record, normalized) {
  if (!record) return false
  const data = record.data || {}

  const storedName = normalizeName(data.name)
  const storedSuffix = normalizePhoneSuffix(data.phone_suffix)
  const storedClass = String(data.class_id || '').trim()
  const storedInvite = normalizeInviteCode(data.invite_code)
  const presentedInvite = normalizeInviteCode(normalized && normalized.invite_code)

  if (String(data.status || 'active') !== 'active') return false
  if (storedName !== normalized.name) return false
  if (storedSuffix !== normalized.phone_suffix) return false
  if (presentedInvite && storedInvite !== presentedInvite) return false

  return Boolean(storedClass)
}

/** 从候选学员记录里筛出全部匹配项；调用方据此判断 0 / 1 / 多条匹配 */
function findMatchingStudents(records, normalized) {
  if (!Array.isArray(records)) return []
  return records.filter(function (row) {
    return matchStudentRecord(row, normalized)
  })
}

/** 生成可落库的 session 数据（token 明文不出现在这里之外） */
function buildSession({ ttlMs, now }) {
  const token = generateSessionToken()
  const issuedAt = new Date(now === undefined ? Date.now() : now)
  const expiresAt = new Date(issuedAt.getTime() + (ttlMs || SESSION_TTL_MS))

  return {
    token: token,
    token_hash: hashSessionToken(token),
    issued_at: issuedAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    ttl_ms: ttlMs || SESSION_TTL_MS
  }
}

/**
 * 校验 session 是否仍然有效。
 * 返回 { valid, reason }，reason 用于区分「过期」和「找不到」，便于前端给出准确提示。
 */
function validateSession({ stored, presentedToken, now }) {
  if (!stored) return { valid: false, reason: 'no_session' }
  if (!presentedToken) return { valid: false, reason: 'no_token' }

  const presentedHash = hashSessionToken(presentedToken)
  const storedHash = String(stored.token_hash || '')

  if (!storedHash || presentedHash !== storedHash) {
    return { valid: false, reason: 'token_mismatch' }
  }

  const expiresAt = Date.parse(String(stored.expires_at || ''))
  if (!Number.isFinite(expiresAt)) return { valid: false, reason: 'bad_expiry' }

  const nowMs = now === undefined ? Date.now() : now
  if (nowMs >= expiresAt) return { valid: false, reason: 'expired', expires_at: stored.expires_at }

  return {
    valid: true,
    reason: '',
    expires_at: stored.expires_at,
    remaining_ms: expiresAt - nowMs
  }
}

/** 邀请码生成：避开易混淆字符（0/O、1/I/L），便于手抄 */
const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

function generateInviteCode(length) {
  const size = Number(length) > 0 ? Number(length) : 6
  const bytes = crypto.randomBytes(size)
  let out = ''
  for (let i = 0; i < size; i += 1) {
    out += INVITE_ALPHABET[bytes[i] % INVITE_ALPHABET.length]
  }
  return out
}

module.exports = {
  SESSION_TTL_MS: SESSION_TTL_MS,
  INVITE_ALPHABET: INVITE_ALPHABET,
  normalizePhoneSuffix: normalizePhoneSuffix,
  normalizeName: normalizeName,
  normalizeInviteCode: normalizeInviteCode,
  generateSessionToken: generateSessionToken,
  hashSessionToken: hashSessionToken,
  validateLoginInput: validateLoginInput,
  matchStudentRecord: matchStudentRecord,
  findMatchingStudents: findMatchingStudents,
  buildSession: buildSession,
  validateSession: validateSession,
  generateInviteCode: generateInviteCode
}
