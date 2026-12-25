import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 管理端「腾讯云 OCR 题号锚点（路线1）」配置：config.ocr.anchor.get / save。
 *
 * 不新增接口语义：读写的是 student-api anchorProbe.js 同一行 app_config（id=ocr_tencent_config），
 * 只有管理员可操作；密钥只回掩码、留空沿用已保存值；mode=shadow/commit 前必须已有密钥
 * （app_config 或环境变量 TENCENT_OCR_*）；保存写审计（不记密钥）。
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const MODEL = read('functions/api/handlers/model.js')
const INDEX = read('functions/api/index.js')
const CONTRACT = JSON.parse(read('shared/contracts/actions.json'))
const API_JS = read('src/lib/api.js')
const SETTINGS = read('src/pages/admin/AdminSettings.jsx')

test('契约与路由：config.ocr.anchor.get / save 仅在 api 通道注册，仅管理员', () => {
  for (const name of ['config.ocr.anchor.get', 'config.ocr.anchor.save']) {
    const c = CONTRACT.actions[name]
    assert.ok(c, '契约包含 ' + name)
    assert.deepEqual(c.channels, ['api'], name + ' 仅员工通道')
    assert.ok(c.error_domains.includes('ocr'), name + ' 错误域含 ocr')
  }
  assert.match(INDEX, /'config\.ocr\.anchor\.get': handleConfigOcrAnchorGet/)
  assert.match(INDEX, /'config\.ocr\.anchor\.save': handleConfigOcrAnchorSave/)
  const saveFn = MODEL.slice(MODEL.indexOf('async function handleConfigOcrAnchorSave'), MODEL.indexOf('async function handleOcrRecognize'))
  assert.match(saveFn, /const actor = await requireAdmin\(\)/, 'save 仅管理员')
  const getFn = MODEL.slice(MODEL.indexOf('async function handleConfigOcrAnchorGet'), MODEL.indexOf('async function handleConfigOcrAnchorSave'))
  assert.match(getFn, /const actor = await requireAdmin\(\)/, 'get 仅管理员')
})

test('读写同一行 app_config（ocr_tencent_config），密钥不回传、留空沿用、写审计', () => {
  assert.match(MODEL, /const OCR_ANCHOR_CONFIG_ID = 'ocr_tencent_config'/, '与 student-api 读取同口径')
  assert.match(MODEL, /mode: OCR_ANCHOR_MODES\.indexOf\(mode\) >= 0 \? mode : 'off'/, 'mode 只认 off/shadow/commit')
  // 对外状态只给掩码
  const stateFn = MODEL.slice(MODEL.indexOf('function ocrAnchorPublicState'), MODEL.indexOf('async function handleConfigOcrAnchorGet'))
  assert.match(stateFn, /secret_id_masked/, '返回 SecretId 掩码')
  assert.match(stateFn, /secret_key_masked/, '返回 SecretKey 掩码')
  assert.ok(!/secret_key:\s*secretKey\b/.test(stateFn), '不得回传 SecretKey 明文')
  // 留空沿用
  const saveFn = MODEL.slice(MODEL.indexOf('async function handleConfigOcrAnchorSave'), MODEL.indexOf('async function handleOcrRecognize'))
  assert.match(saveFn, /secretIdIn \|\| asString\(prevData\.secret_id/, 'SecretId 留空沿用已保存值')
  assert.match(saveFn, /secretKeyIn \|\| asString\(prevData\.secret_key/, 'SecretKey 留空沿用已保存值')
  assert.match(saveFn, /TENCENT_OCR_NOT_CONFIGURED/, '开启 shadow/commit 前必须有密钥')
  assert.match(saveFn, /config\.ocr\.anchor\.save/, '保存写审计')
  // 审计里不能出现密钥明文
  const auditBlock = (saveFn.match(/writeAudit\(actor, 'config\.ocr\.anchor\.save', \{[\s\S]*?\}\)/) || [''])[0]
  assert.ok(auditBlock.length > 0, '存在审计调用')
  assert.ok(!/secret_id:/.test(auditBlock) && !/secret_key:/.test(auditBlock), '审计不记录密钥原文')
})

test('前端：api 封装 + 管理端设置页卡片（模式/引擎/抽样/密钥掩码）', () => {
  assert.match(API_JS, /export const getOcrAnchorConfig = \(\) => callRaw\('config\.ocr\.anchor\.get'\)/)
  assert.match(API_JS, /export const saveOcrAnchorConfig = \(payload\) => callRaw\('config\.ocr\.anchor\.save', payload \|\| \{\}\)/)
  assert.match(SETTINGS, /腾讯云 OCR 题号锚点（路线1）/, '设置页有该卡片')
  assert.match(SETTINGS, /shadow · 影子/, '模式选项含 shadow')
  assert.match(SETTINGS, /commit · 命中 PASS/, '模式选项含 commit')
  assert.match(SETTINGS, /GeneralHandwritingOCR · 通用手写体/, '引擎选项含 GH')
  assert.match(SETTINGS, /GeneralAccurateOCR · 高精度版/, '引擎选项含 GA')
  assert.match(SETTINGS, /secret_key_masked/, '密钥回显掩码')
  assert.match(SETTINGS, /留空沿用/, '留空沿用提示')
  assert.match(SETTINGS, /handleSaveOcrAnchor/, '保存处理函数存在')
})

test('两端配置读取口径一致：student-api 读 ocr_tencent_config，管理端写同一 id 的 mode/engine/secret_*', () => {
  const probe = read('functions/student-api/actions/paper/anchorProbe.js')
  assert.match(probe, /eq\('id', 'ocr_tencent_config'\)/)
  for (const key of ['mode', 'engine', 'region', 'sample_rate', 'timeout_ms', 'diff_tol_ratio']) {
    assert.match(probe, new RegExp(key), 'student-api 读取字段 ' + key)
  }
  assert.match(MODEL, /id: OCR_ANCHOR_CONFIG_ID/, '管理端 upsert 同一行 id')
  assert.match(MODEL, /secret_id: nextSecretId/, '写入 secret_id')
  assert.match(MODEL, /secret_key: nextSecretKey/, '写入 secret_key')
})
