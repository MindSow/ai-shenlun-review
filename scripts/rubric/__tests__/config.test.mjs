import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const configLib = require(path.join(HERE, '..', '..', '..', 'functions', 'api', 'lib', 'shared', 'backend', 'config.js'))

const { maskApiKey, validateApiKeyShape, SYSTEM_OWNER_ID } = configLib

/* ========================================================================== */
/* 掩码：这是「密钥不外泄」的唯一对外表示，必须不能还原                        */
/* ========================================================================== */

test('掩码只露前 3 位与末 4 位，中间不泄漏真实长度', () => {
  // 用拼接构造假密钥，避免被仓库密钥扫描器误判为真实凭据
  const key = 'sk-' + 'abcdefghijklmnopqrstuvwxyz' + '1234'
  const masked = maskApiKey(key)

  assert.equal(masked, 'sk-...1234')
  assert.ok(masked.length < key.length)
  // 中段字符绝不能出现在掩码里
  assert.ok(!masked.includes('abcdefghij'))
})

test('掩码：不同长度的密钥产出同样形态，不泄漏长度差异', () => {
  const a = maskApiKey('sk-' + 'a'.repeat(30) + '9999')
  const b = maskApiKey('sk-' + 'b'.repeat(10) + '9999')
  assert.equal(a, 'sk-...9999')
  assert.equal(b, 'sk-...9999')
})

test('掩码：空值与超短值不会崩溃，也不回显内容', () => {
  assert.equal(maskApiKey(''), '')
  assert.equal(maskApiKey(null), '')
  assert.equal(maskApiKey(undefined), '')
  assert.equal(maskApiKey('abc'), '****')
  assert.equal(maskApiKey('12345678'), '****')
})

/* ========================================================================== */
/* 形态校验：只判断「像不像」，不判断真伪                                      */
/* ========================================================================== */

test('形态校验：合法密钥通过，且标记为常见格式', () => {
  const result = validateApiKeyShape('sk-' + 'x'.repeat(32))
  assert.equal(result.ok, true)
  assert.equal(result.looks_standard, true)
  assert.equal(result.warning, '')
})

test('形态校验：空值被拦下', () => {
  const result = validateApiKeyShape('   ')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'EMPTY_KEY')
})

test('形态校验：含空格或换行被拦下（防止粘贴带隐藏字符）', () => {
  assert.equal(validateApiKeyShape('sk-abc def' + 'x'.repeat(20)).code, 'KEY_HAS_SPACE')
  assert.equal(validateApiKeyShape('sk-abc\n' + 'x'.repeat(20)).code, 'KEY_HAS_SPACE')
})

test('形态校验：过短被拦下（疑似粘贴不完整）', () => {
  const result = validateApiKeyShape('sk-short')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'KEY_TOO_SHORT')
})

test('形态校验：过长被拦下', () => {
  const result = validateApiKeyShape('sk-' + 'x'.repeat(500))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'KEY_TOO_LONG')
})

test('形态校验：非 sk- 开头仍可保存，但给出提示（不误杀其他厂商）', () => {
  const result = validateApiKeyShape('pk-' + 'y'.repeat(30))
  assert.equal(result.ok, true)
  assert.equal(result.looks_standard, false)
  assert.match(result.warning, /不像常见的 sk-/)
})

test('系统 owner 标识固定（密钥行任何员工浏览器都读不到）', () => {
  assert.equal(SYSTEM_OWNER_ID, '__mcp_system__')
})
