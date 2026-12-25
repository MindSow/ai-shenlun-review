import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const lib = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'model', 'modelRegistry.js'))

const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/model.js') + '\n' + read('functions/api/handlers/grading.js')
const CLIENT = read('src/lib/api.js')
const SETTINGS = read('src/pages/admin/AdminSettings.jsx') + '\n' + read('src/features/admin/adminSettingsView.js')

const KEY_A = 'sk-' + 'a'.repeat(30) + '1111'
const KEY_V = 'sk-' + 'v'.repeat(30) + '3333'
const ENDPOINT = 'https://api.deepseek.com/chat/completions'
const MODELS_URL = 'https://api.deepseek.com/models'
const VISION_ENDPOINT = 'https://vision.example/v1/chat/completions'
const VISION_MODELS_URL = 'https://vision.example/v1/models'

const DISCOVERED_TEXT = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat', input_modalities: ['text'], context_window: 65536, max_output_tokens: 8192 },
  { id: 'deepseek-flash', name: 'DeepSeek Flash', input_modalities: ['text', 'image'], context_window: 1048576, max_output_tokens: 384000 }
]
const DISCOVERED_VISION = [
  { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', input_modalities: ['text', 'image'], context_window: 1048576 },
  { id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', input_modalities: ['text'] }
]

function addService(registry, input, models, extra) {
  return lib.upsertService(
    registry,
    input,
    Object.assign(
      {
        models: models,
        modelsSource: 'discovered',
        discoveredAt: '2026-01-01T00:00:00.000Z',
        adminUid: 'admin-1',
        at: '2026-01-01T00:00:00.000Z'
      },
      extra || {}
    )
  )
}

function parseDiscovery(data, options) {
  const result = lib.normalizeDiscoveredModels({ object: 'list', data: data }, options)
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.models
}

test('常量与应用定义：四个应用与三种 OCR 模式白名单', () => {
  assert.equal(lib.MODEL_REGISTRY_CONFIG_ID, 'model_registry_config')
  assert.deepEqual(lib.LEGACY_CONFIG_IDS, ['ai_provider_key', 'ocr_provider_config'])
  assert.deepEqual(
    lib.MODEL_APPS.map((app) => app.id),
    ['ai_grade', 'paper_authoring', 'ai_report', 'ocr_vision']
  )
  assert.equal(lib.findApp('ocr_vision').requires_vision, true)
  assert.equal(lib.findApp('ai_grade').requires_vision, false)
  assert.equal(lib.normalizeAppId('ai_grade'), 'ai_grade')
  assert.equal(lib.normalizeAppId('nope'), '')
  assert.equal(lib.normalizeOcrMode('vision'), 'vision')
  assert.equal(lib.normalizeOcrMode('bad'), 'auto')
})

test('模型列表地址推导：/chat/completions → /models，保留前缀与 /v1', () => {
  assert.equal(lib.deriveModelsUrl('https://api.deepseek.com/chat/completions'), MODELS_URL)
  assert.equal(
    lib.deriveModelsUrl('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'),
    'https://dashscope.aliyuncs.com/compatible-mode/v1/models'
  )
  assert.equal(lib.deriveModelsUrl('https://openrouter.ai/api/v1/chat/completions/'), 'https://openrouter.ai/api/v1/models')
  assert.equal(lib.deriveModelsUrl('https://gateway.example.com/v1'), 'https://gateway.example.com/v1/models')
  assert.equal(lib.deriveModelsUrl('https://api.example.com/models'), 'https://api.example.com/models')
  assert.equal(lib.deriveModelsUrl('http://insecure.example.com/v1'), '', '非 https 不推导')
  assert.equal(lib.deriveModelsUrl(''), '')
})

test('模型列表解析：读取 input_modalities 判定图片能力，去重、限量、兼容字段与假设视觉', () => {
  const models = parseDiscovery(DISCOVERED_TEXT)
  assert.equal(models.length, 2)
  assert.equal(models[0].id, 'deepseek-chat')
  assert.equal(models[0].supports_vision, false)
  assert.equal(models[1].supports_vision, true)
  assert.equal(models[1].context_window, 1048576)
  assert.equal(models[1].max_output_tokens, 384000)
  assert.deepEqual(models[1].input_modalities, ['text', 'image'])

  const assumptive = parseDiscovery(DISCOVERED_TEXT, { assume_vision: true })
  assert.equal(assumptive[0].supports_vision, true, 'assume_vision 时无图片模态也视为支持图片')

  const legacy = parseDiscovery([
    { id: 'm1', context_length: 32768 },
    { id: 'm1', name: '重复项' },
    { id: 'm2', architecture: { input_modalities: ['text', 'image'] } }
  ])
  assert.equal(legacy.length, 2, '重复模型 id 去重')
  assert.equal(legacy[0].context_window, 32768, '兼容 context_length')
  assert.equal(legacy[1].supports_vision, true, '兼容 architecture.input_modalities')

  const bad = lib.normalizeDiscoveredModels({ models: [] })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'MODEL_LIST_BAD_RESPONSE')
})

test('服务录入校验：必填与格式，编辑时密钥留空沿用原密钥', () => {
  assert.equal(lib.validateServiceInput({}).code, 'MODEL_ENDPOINT_REQUIRED')
  assert.equal(
    lib.validateServiceInput({ name: 'x', endpoint: 'http://x/v1/chat/completions', api_key: KEY_A }).code,
    'MODEL_ENDPOINT_INVALID'
  )
  assert.equal(
    lib.validateServiceInput({ name: 'x', endpoint: ENDPOINT, models_url: 'http://x/models', api_key: KEY_A }).code,
    'MODEL_LIST_URL_INVALID'
  )
  assert.equal(lib.validateServiceInput({ name: 'x', endpoint: ENDPOINT }).code, 'MODEL_KEY_REQUIRED')
  assert.equal(
    lib.validateServiceInput({ name: 'x', endpoint: ENDPOINT, api_key: 'sk-short' }).code,
    'KEY_TOO_SHORT'
  )

  const existing = { id: 'svc_1', api_key: KEY_A, models_url: MODELS_URL }
  const edited = lib.validateServiceInput({ name: '改名', endpoint: ENDPOINT, api_key: '' }, existing)
  assert.equal(edited.ok, true)
  assert.equal(edited.value.api_key, KEY_A, '编辑留空沿用原密钥')
  assert.equal(edited.value.masked, 'sk-...1111')
  assert.equal(edited.value.models_url, MODELS_URL)

  const created = lib.validateServiceInput({ endpoint: ENDPOINT, api_key: KEY_A })
  assert.equal(created.ok, true)
  assert.equal(created.value.name, ENDPOINT, '未填名称时用接口地址兜底')
  assert.equal(created.value.models_url, MODELS_URL, '模型列表地址留空自动推导')
})

test('服务增改：密钥落库、重复接口拒绝、模型列表仅来自拉取结果', () => {
  const created = addService(
    lib.newEmptyRegistry(),
    { name: 'DeepSeek', provider: 'deepseek', endpoint: ENDPOINT, api_key: KEY_A },
    parseDiscovery(DISCOVERED_TEXT),
    { newId: 'svc_deepseek' }
  )
  assert.equal(created.ok, true)
  assert.equal(created.created, true)
  assert.equal(created.service.id, 'svc_deepseek')
  assert.equal(created.service.api_key, KEY_A, '服务端保留密钥供调用')
  assert.equal(created.service.masked, 'sk-...1111')
  assert.equal(created.service.models.length, 2)
  assert.equal(created.service.models[1].supports_vision, true)

  const duplicate = addService(
    created.registry,
    { name: '重复', endpoint: ENDPOINT, api_key: KEY_A },
    parseDiscovery(DISCOVERED_TEXT)
  )
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.code, 'MODEL_SERVICE_DUPLICATE')

  const missing = lib.upsertService(
    created.registry,
    { name: 'x', endpoint: 'https://x.example/chat/completions', api_key: KEY_A },
    { id: 'svc_missing', models: [] }
  )
  assert.equal(missing.code, 'MODEL_SERVICE_NOT_FOUND')

  const edited = lib.upsertService(
    created.registry,
    { id: 'svc_deepseek', name: 'DeepSeek 改名', endpoint: ENDPOINT, api_key: '' },
    {
      id: 'svc_deepseek',
      models: parseDiscovery([DISCOVERED_TEXT[0]]),
      adminUid: 'admin-2',
      at: '2026-01-01T00:01:00.000Z'
    }
  )
  assert.equal(edited.ok, true)
  assert.equal(edited.created, false)
  assert.equal(edited.service.api_key, KEY_A, '编辑时留空沿用密钥')
  assert.equal(edited.service.name, 'DeepSeek 改名')
  assert.equal(edited.service.models.length, 1, '模型列表以本次拉取结果为准')
})

test('预设服务商 + 先选模型：DeepSeek 直接出 flash/pro，只勾 flash 就只保留 flash', () => {
  const presets = lib.publicPresets()
  const deepseekPreset = presets.find((preset) => preset.id === 'deepseek')
  assert.ok(deepseekPreset, '目录包含 DeepSeek 预设')
  assert.equal(deepseekPreset.endpoint, ENDPOINT)
  assert.equal(deepseekPreset.models_url, MODELS_URL)
  assert.ok(deepseekPreset.models.some((model) => model.id === 'deepseek-flash' && model.supports_vision === true))
  assert.ok(deepseekPreset.models.some((model) => model.id === 'deepseek-v4-pro' && model.supports_vision === false))
  assert.equal(lib.findProviderPreset('deepseek').id, 'deepseek')
  assert.equal(lib.findProviderPreset('custom').id, 'custom')
  assert.equal(lib.findProviderPreset('unknown'), null)
  assert.deepEqual(lib.normalizeSelectedModelIds('a, b\n a，c'), ['a', 'b', 'c'])
  assert.deepEqual(lib.normalizeSelectedModelIds(['x', 'x', ' y ']), ['x', 'y'])

  const filtered = lib.filterModelsBySelection(parseDiscovery(DISCOVERED_TEXT), ['deepseek-flash'])
  assert.deepEqual(filtered.models.map((m) => m.id), ['deepseek-flash'])
  assert.deepEqual(filtered.missing, [])

  // 未勾选模型：预设必须选，否则拒绝
  const noneSelected = lib.upsertService(
    lib.newEmptyRegistry(),
    { provider_preset: 'deepseek', name: 'DeepSeek', provider: 'deepseek', endpoint: ENDPOINT, api_key: KEY_A, selected_model_ids: [] },
    { models: parseDiscovery(DISCOVERED_TEXT), adminUid: 'admin-1', at: 't1', newId: 'svc_ds' }
  )
  assert.equal(noneSelected.ok, false)
  assert.equal(noneSelected.code, 'MODEL_SELECTION_REQUIRED')
  assert.deepEqual(noneSelected.detail.candidates, ['deepseek-flash', 'deepseek-v4-pro'])

  // 勾选 flash + pro 但接口没有返回 pro：拒绝并列出可用模型
  const badSelection = lib.upsertService(
    lib.newEmptyRegistry(),
    { provider_preset: 'deepseek', name: 'DeepSeek', provider: 'deepseek', endpoint: ENDPOINT, api_key: KEY_A, selected_model_ids: ['deepseek-flash', 'deepseek-v9'] },
    { models: parseDiscovery(DISCOVERED_TEXT), adminUid: 'admin-1', at: 't1', newId: 'svc_ds' }
  )
  assert.equal(badSelection.ok, false)
  assert.equal(badSelection.code, 'MODEL_SELECTION_NOT_DISCOVERED')
  assert.deepEqual(badSelection.detail.missing, ['deepseek-v9'])
  assert.deepEqual(badSelection.detail.available, ['deepseek-chat', 'deepseek-flash'])

  // 只勾 flash：只保留 flash，pro 不保存、不能绑定
  const onlyFlash = lib.upsertService(
    lib.newEmptyRegistry(),
    {
      provider_preset: 'deepseek',
      name: 'DeepSeek 开放平台',
      provider: 'deepseek',
      endpoint: ENDPOINT,
      models_url: MODELS_URL,
      api_key: KEY_A,
      selected_model_ids: ['deepseek-flash']
    },
    { models: parseDiscovery(DISCOVERED_TEXT), adminUid: 'admin-1', at: 't1', newId: 'svc_ds' }
  )
  assert.equal(onlyFlash.ok, true)
  assert.deepEqual(onlyFlash.service.models.map((m) => m.id), ['deepseek-flash'], '未勾选的模型不保存')
  assert.deepEqual(onlyFlash.service.selected_model_ids, ['deepseek-flash'])
  assert.equal(onlyFlash.service.provider_preset, 'deepseek')
  assert.equal(onlyFlash.service.models[0].supports_vision, true, 'flash 保留图片输入能力')

  const bindPro = lib.setBindings(
    onlyFlash.registry,
    { paper_authoring: { service_id: 'svc_ds', model_id: 'deepseek-v4-pro' } },
    { adminUid: 'a', at: 't2' }
  )
  assert.equal(bindPro.ok, false)
  assert.equal(bindPro.code, 'MODEL_NOT_IN_SERVICE', '未勾选的 pro 不可绑定')

  const bindFlash = lib.setBindings(
    onlyFlash.registry,
    { paper_authoring: { service_id: 'svc_ds', model_id: 'deepseek-flash' } },
    { adminUid: 'a', at: 't2' }
  )
  assert.equal(bindFlash.ok, true)

  // 刷新仍按勾选过滤：接口后来多返回 pro，也不会出现
  const refreshed = lib.refreshServiceModels(onlyFlash.registry, 'svc_ds', {
    models: parseDiscovery(DISCOVERED_TEXT),
    discoveredAt: 't3',
    adminUid: 'a',
    at: 't3'
  })
  assert.equal(refreshed.ok, true)
  assert.deepEqual(refreshed.service.models.map((m) => m.id), ['deepseek-flash'], '刷新后仍只保留勾选的模型')

  // 勾选的模型下线：刷新保留存在的，并回报缺失项，同时解除失效绑定
  const dropped = lib.refreshServiceModels(bindFlash.registry, 'svc_ds', {
    models: parseDiscovery([{ id: 'deepseek-v4-pro', input_modalities: ['text'] }]),
    discoveredAt: 't4',
    adminUid: 'a',
    at: 't4'
  })
  assert.equal(dropped.ok, true)
  assert.deepEqual(dropped.service.models, [], '勾选的 flash 已不在接口返回中')
  assert.deepEqual(dropped.missing_selected, ['deepseek-flash'])
  assert.deepEqual(dropped.cleared_apps, ['paper_authoring'], '绑定到 flash 的应用自动解除')
})

test('自定义服务：勾选模型 ID 时只保留所选；留空保留全部拉取到的模型', () => {
  const customAll = addService(
    lib.newEmptyRegistry(),
    { provider_preset: 'custom', name: '自定义接口', endpoint: ENDPOINT, api_key: KEY_A },
    parseDiscovery(DISCOVERED_TEXT)
  )
  assert.equal(customAll.ok, true)
  assert.equal(customAll.service.models.length, 2, '未勾选时保留接口返回的全部模型')
  assert.deepEqual(customAll.service.selected_model_ids, [])

  const customPick = addService(
    lib.newEmptyRegistry(),
    {
      provider_preset: 'custom',
      name: '自定义接口',
      endpoint: ENDPOINT,
      api_key: KEY_A,
      selected_model_ids: ['deepseek-flash']
    },
    parseDiscovery(DISCOVERED_TEXT)
  )
  assert.equal(customPick.ok, true)
  assert.deepEqual(customPick.service.models.map((m) => m.id), ['deepseek-flash'])
  assert.deepEqual(customPick.service.selected_model_ids, ['deepseek-flash'])

  const pub = lib.toPublicState(customPick.registry, { env: {} })
  assert.ok(Array.isArray(pub.providers) && pub.providers.some((preset) => preset.id === 'deepseek'), '公开状态带出服务商预设目录')
  assert.equal(pub.services[0].provider_preset, 'custom')
  assert.deepEqual(pub.services[0].selected_model_ids, ['deepseek-flash'])
  assert.ok(!JSON.stringify(pub).includes('a'.repeat(30)), '公开状态不含密钥原文')
})

test('绑定限制：只能选已拉取的模型；OCR 方案B 必须支持图片；解除与模式校验', () => {
  const deepseek = addService(
    lib.newEmptyRegistry(),
    { name: 'DeepSeek', endpoint: ENDPOINT, api_key: KEY_A },
    parseDiscovery(DISCOVERED_TEXT),
    { newId: 'svc_ds' }
  )
  const vision = addService(
    deepseek.registry,
    { name: 'Qwen 视觉', endpoint: VISION_ENDPOINT, api_key: KEY_V },
    parseDiscovery(DISCOVERED_VISION),
    { newId: 'svc_qv' }
  )

  const bound = lib.setBindings(
    vision.registry,
    {
      ai_grade: { service_id: 'svc_ds', model_id: 'deepseek-chat' },
      paper_authoring: { service_id: 'svc_ds', model_id: 'deepseek-flash' },
      ocr_vision: { service_id: 'svc_qv', model_id: 'qwen3.8-flash' }
    },
    { adminUid: 'admin-1', at: 't1', ocrMode: 'auto' }
  )
  assert.equal(bound.ok, true)
  assert.deepEqual(bound.changed.sort(), ['ai_grade', 'ocr_vision', 'paper_authoring'])
  assert.deepEqual(bound.registry.bindings.ocr_vision, { service_id: 'svc_qv', model_id: 'qwen3.8-flash' })

  const notVision = lib.setBindings(
    vision.registry,
    { ocr_vision: { service_id: 'svc_ds', model_id: 'deepseek-chat' } },
    { adminUid: 'admin-1', at: 't1' }
  )
  assert.equal(notVision.ok, false)
  assert.equal(notVision.code, 'MODEL_NOT_VISION')

  const notListed = lib.setBindings(
    vision.registry,
    { ai_grade: { service_id: 'svc_ds', model_id: 'not-discovered-model' } },
    { adminUid: 'admin-1', at: 't1' }
  )
  assert.equal(notListed.ok, false)
  assert.equal(notListed.code, 'MODEL_NOT_IN_SERVICE', '只能从服务已拉取的模型列表中选择')

  const unknownApp = lib.setBindings(vision.registry, { nope: { service_id: 'svc_ds', model_id: 'deepseek-chat' } }, {})
  assert.equal(unknownApp.code, 'UNKNOWN_MODEL_APP')

  const missingSvc = lib.setBindings(vision.registry, { ai_grade: { service_id: 'svc_missing', model_id: 'deepseek-chat' } }, {})
  assert.equal(missingSvc.code, 'MODEL_SERVICE_NOT_FOUND')

  const badMode = lib.setBindings(bound.registry, {}, { ocrMode: 'magic', adminUid: 'a', at: 't2' })
  assert.equal(badMode.code, 'OCR_MODE_INVALID')

  const cleared = lib.setBindings(bound.registry, { ai_grade: null }, { adminUid: 'a', at: 't3' })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.registry.bindings.ai_grade, undefined)
  assert.deepEqual(cleared.registry.bindings.paper_authoring, {
    service_id: 'svc_ds',
    model_id: 'deepseek-flash'
  })
})

test('刷新/删除服务：失效模型自动解除绑定；删除服务解除引用应用', () => {
  const deepseek = addService(
    lib.newEmptyRegistry(),
    { name: 'DeepSeek', endpoint: ENDPOINT, api_key: KEY_A },
    parseDiscovery(DISCOVERED_TEXT),
    { newId: 'svc_ds' }
  )
  const bound = lib.setBindings(
    deepseek.registry,
    {
      ai_grade: { service_id: 'svc_ds', model_id: 'deepseek-chat' },
      paper_authoring: { service_id: 'svc_ds', model_id: 'deepseek-chat' }
    },
    { adminUid: 'a', at: 't1' }
  )
  const refreshed = lib.refreshServiceModels(bound.registry, 'svc_ds', {
    models: parseDiscovery([{ id: 'deepseek-chat', input_modalities: ['text'] }]),
    discoveredAt: 't2',
    adminUid: 'a',
    at: 't2'
  })
  assert.equal(refreshed.ok, true)
  assert.equal(refreshed.service.models.length, 1)
  assert.equal(refreshed.registry.bindings.ai_grade.model_id, 'deepseek-chat', '仍在列表中的模型绑定保留')

  const removed = lib.removeService(refreshed.registry, 'svc_ds', { adminUid: 'a', at: 't3' })
  assert.equal(removed.ok, true)
  assert.deepEqual(removed.cleared_apps.sort(), ['ai_grade', 'paper_authoring'])
  assert.equal(removed.registry.services.length, 0)
  const missing = lib.removeService(removed.registry, 'svc_ds', { adminUid: 'a', at: 't4' })
  assert.equal(missing.code, 'MODEL_SERVICE_NOT_FOUND')

  // 刷新后模型列表不再包含被绑定的模型 → 绑定被解除
  const refreshDrop = lib.refreshServiceModels(
    lib.setBindings(
      deepseek.registry,
      { paper_authoring: { service_id: 'svc_ds', model_id: 'deepseek-flash' } },
      { adminUid: 'a', at: 't5' }
    ).registry,
    'svc_ds',
    { models: parseDiscovery([{ id: 'deepseek-chat', input_modalities: ['text'] }]), discoveredAt: 't6', at: 't6' }
  )
  assert.deepEqual(refreshDrop.cleared_apps, ['paper_authoring'])
  assert.equal(refreshDrop.registry.bindings.paper_authoring, undefined)
})

test('运行时解析：绑定模型优先、环境变量兜底、未绑定时明确报错', () => {
  const deepseek = addService(
    lib.newEmptyRegistry(),
    { name: 'DeepSeek', endpoint: ENDPOINT, api_key: KEY_A },
    parseDiscovery(DISCOVERED_TEXT),
    { newId: 'svc_ds' }
  )
  const vision = addService(
    deepseek.registry,
    { name: 'Qwen 视觉', endpoint: VISION_ENDPOINT, api_key: KEY_V },
    parseDiscovery(DISCOVERED_VISION),
    { newId: 'svc_qv' }
  )
  const bound = lib.setBindings(
    vision.registry,
    {
      ai_grade: { service_id: 'svc_ds', model_id: 'deepseek-chat' },
      ocr_vision: { service_id: 'svc_qv', model_id: 'qwen3.8-flash' }
    },
    { adminUid: 'a', at: 't1', ocrMode: 'vision' }
  ).registry

  const ai = lib.resolveAiRuntime(bound, 'ai_grade', {})
  assert.equal(ai.ok, true)
  assert.equal(ai.runtime.endpoint, ENDPOINT)
  assert.equal(ai.runtime.model, 'deepseek-chat')
  assert.equal(ai.runtime.apiKey, KEY_A)
  assert.equal(ai.runtime.source, 'model_registry')

  const unbound = lib.resolveAiRuntime(bound, 'paper_authoring', {})
  assert.equal(unbound.ok, false)
  assert.equal(unbound.code, 'AI_KEY_MISSING')
  assert.equal(unbound.detail.app, 'paper_authoring')

  const envFallback = lib.resolveAiRuntime(bound, 'paper_authoring', { DEEPSEEK_API_KEY: KEY_A })
  assert.equal(envFallback.ok, true)
  assert.equal(envFallback.runtime.source, 'env')
  assert.equal(envFallback.runtime.endpoint, lib.DEFAULT_ENV_ENDPOINT)

  const ocr = lib.resolveOcrRuntime(bound, {})
  assert.equal(ocr.mode, 'vision')
  assert.equal(ocr.vision.source, 'model_registry')
  assert.equal(ocr.vision.endpoint, VISION_ENDPOINT)
  assert.equal(ocr.vision.model, 'qwen3.8-flash')
  assert.equal(ocr.vision.apiKey, KEY_V)

  const ocrEnv = lib.resolveOcrRuntime(lib.newEmptyRegistry(), {
    OCR_VISION_ENDPOINT: VISION_ENDPOINT,
    OCR_VISION_MODEL: 'env-vl',
    OCR_VISION_API_KEY: KEY_V
  })
  assert.equal(ocrEnv.vision.source, 'env')
  assert.equal(ocrEnv.vision.configured, true)

  const ocrNone = lib.resolveOcrRuntime(lib.newEmptyRegistry(), {})
  assert.equal(ocrNone.vision.configured, false)
  assert.equal(ocrNone.vision.source, 'none')
})

test('对外状态：只回掩码、不泄露密钥；绑定展示服务与模型', () => {
  const deepseek = addService(
    lib.newEmptyRegistry(),
    { name: 'DeepSeek', endpoint: ENDPOINT, api_key: KEY_A },
    parseDiscovery(DISCOVERED_TEXT),
    { newId: 'svc_ds' }
  )
  const vision = addService(
    deepseek.registry,
    { name: 'Qwen 视觉', endpoint: VISION_ENDPOINT, api_key: KEY_V },
    parseDiscovery(DISCOVERED_VISION),
    { newId: 'svc_qv' }
  )
  const bound = lib.setBindings(
    vision.registry,
    {
      ai_grade: { service_id: 'svc_ds', model_id: 'deepseek-chat' },
      ocr_vision: { service_id: 'svc_qv', model_id: 'qwen3.8-flash' }
    },
    { adminUid: 'a', at: 't1', ocrMode: 'auto' }
  ).registry
  const pub = lib.toPublicState(bound, {
    env: { DEEPSEEK_API_KEY: KEY_A, OCR_VISION_ENDPOINT: VISION_ENDPOINT, OCR_VISION_MODEL: 'v', OCR_VISION_API_KEY: KEY_V },
    converted: false,
    legacy_cleaned: true
  })
  const json = JSON.stringify(pub)
  assert.ok(!json.includes('a'.repeat(30)), '公开状态不得包含服务密钥原文')
  assert.ok(!json.includes('v'.repeat(30)), '公开状态不得包含环境变量密钥原文')
  assert.equal(pub.services.length, 2)
  assert.equal(pub.services[0].masked, 'sk-...1111')
  assert.equal(pub.services[0].model_count, 2)
  assert.equal(pub.services[0].vision_model_count, 1)
  const aiApp = pub.apps.find((app) => app.id === 'ai_grade')
  assert.equal(aiApp.bound.model_id, 'deepseek-chat')
  assert.equal(aiApp.bound.service_name, 'DeepSeek')
  assert.equal(aiApp.ready, true)
  const paperApp = pub.apps.find((app) => app.id === 'paper_authoring')
  assert.equal(paperApp.bound, null)
  assert.equal(paperApp.env_fallback_available, true)
  assert.equal(pub.legacy_cleaned, true)
  assert.equal(pub.ocr_mode, 'auto')
})

test('读取兼容：0.1.116 扁平 models[] 自动转换为服务 + 模型列表与新绑定', () => {
  const row = {
    id: 'model_registry_config',
    data: {
      kind: 'model_registry',
      models: [
        {
          id: 'm_abc',
          name: 'DeepSeek',
          provider: 'deepseek',
          endpoint: ENDPOINT,
          model: 'deepseek-chat',
          api_key: KEY_A,
          masked: 'sk-...1111',
          supports_vision: true,
          note: ''
        }
      ],
      bindings: { ai_grade: 'm_abc', ocr_vision: 'm_abc' },
      ocr_mode: 'vision'
    }
  }
  const read = lib.readRegistry(row)
  assert.equal(read.ok, true)
  assert.equal(read.converted, true)
  assert.equal(read.registry.services.length, 1)
  const svc = read.registry.services[0]
  assert.equal(svc.id, 'svc_abc')
  assert.equal(svc.models[0].id, 'deepseek-chat')
  assert.equal(svc.models[0].supports_vision, true)
  assert.equal(svc.api_key, KEY_A)
  assert.deepEqual(read.registry.bindings.ai_grade, { service_id: 'svc_abc', model_id: 'deepseek-chat' })
  assert.equal(read.registry.ocr_mode, 'vision')
})

test('后端接口与运行时接线：config.model.* 管理员鉴权、旧配置清空、/models 拉取与测试', () => {
  for (const [action, fn] of [
    ['config.model.get', 'handleConfigModelGet'],
    ['config.model.save', 'handleConfigModelSave'],
    ['config.model.refresh', 'handleConfigModelRefresh'],
    ['config.model.remove', 'handleConfigModelRemove'],
    ['config.model.bind', 'handleConfigModelBind'],
    ['config.model.test', 'handleConfigModelTest']
  ]) {
    assert.match(API, new RegExp("'" + action.replace('.', '\\.') + "': " + fn))
    const start = API.indexOf('async function ' + fn)
    assert.ok(start > 0, '缺少 ' + fn)
    const body = API.slice(start, start + 1300)
    assert.match(body, /requireAdmin\(\)/, fn + ' 仅管理员')
  }
  for (const removed of [
    'config.aiKey.get',
    'config.aiKey.set',
    'config.aiKey.clear',
    'config.aiKey.test',
    'config.ocr.get',
    'config.ocr.set',
    'config.ocr.clear',
    'config.ocr.test'
  ]) {
    assert.ok(!API.includes("'" + removed + "'"), '旧接口应已移除：' + removed)
  }

  const purgeStart = API.indexOf('async function purgeLegacyConfigRows')
  const purgeBody = API.slice(purgeStart, purgeStart + 1400)
  assert.match(purgeBody, /modelRegistryLib\.LEGACY_CONFIG_IDS/)
  assert.match(purgeBody, /deleteRowsByIds\('app_config'/, '旧版配置行物理清空')
  assert.match(purgeBody, /writeAudit\(actor, 'config\.legacy\.purge'/)

  const loadStart = API.indexOf('async function loadModelRegistry')
  const loadBody = API.slice(loadStart, loadStart + 1500)
  assert.match(loadBody, /purgeLegacyConfigRows\(actor\)/)
  assert.match(loadBody, /modelRegistryLib\.readRegistry\(row\)/)
  assert.match(loadBody, /config\.model\.convert/, '旧扁平结构转换留审计')

  const saveRowStart = API.indexOf('async function saveModelRegistryRow')
  const saveRowBody = API.slice(saveRowStart, saveRowStart + 1000)
  assert.match(saveRowBody, /owner_id: appConfigLib\.SYSTEM_OWNER_ID/, '密钥存系统 owner 行')
  assert.match(saveRowBody, /secret: true/)

  const discoverStart = API.indexOf('async function discoverServiceModels')
  const discoverBody = API.slice(discoverStart, discoverStart + 4200)
  assert.match(discoverBody, /fetch\(url, \{[\s\S]{0,120}method: 'GET'/, '保存前真实 GET /models')
  assert.match(discoverBody, /authorization: 'Bearer ' \+ apiKey/)
  assert.match(discoverBody, /modelRegistryLib\.normalizeDiscoveredModels\(parsed/)
  assert.match(discoverBody, /MODEL_DISCOVERY_HTTP_ERROR/)
  assert.match(discoverBody, /MODEL_DISCOVERY_EMPTY/)

  const saveStart = API.indexOf('async function handleConfigModelSave')
  const saveBody = API.slice(saveStart, saveStart + 3600)
  assert.match(saveBody, /discoverServiceModels\(probe/, '保存前先拉取模型')
  assert.match(saveBody, /MODEL_DISCOVERY_FAILED|discoveryError\.code/)
  assert.match(saveBody, /skip_discovery/, '允许显式跳过拉取（此时无可绑定模型）')
  assert.match(saveBody, /provider_preset: asString\(payload && payload\.provider_preset/, '保存时接收服务商预设')
  assert.match(saveBody, /selected_model_ids: payload && payload\.selected_model_ids/, '保存时接收模型勾选')
  assert.match(saveBody, /modelRegistryLib\.upsertService\(loaded\.registry, input/)
  const auditStart = saveBody.indexOf("await writeAudit(actor, 'config.model.service.save'")
  const auditBlock = saveBody.slice(auditStart, auditStart + 1000)
  assert.ok(auditBlock.length > 0)
  assert.ok(!/api_key\s*:/.test(auditBlock), '审计不记录密钥原文')
  assert.match(auditBlock, /masked: result\.service\.masked/)
  assert.match(auditBlock, /selected_model_ids: result\.service\.selected_model_ids/, '审计记录勾选的模型 id（非密钥）')
  assert.match(read('functions/api/lib/shared/backend/model/modelRegistry.js'), /providers: publicPresets\(\),/, '公开状态带出服务商预设目录')
  assert.throws(() => readFileSync(path.join(ROOT, 'functions', 'api', 'lib', 'modelRegistry.js')), '旧薄适配路径已移除（只保留重构后的引用路径）')
  assert.match(API, /provider_preset: asString\(payload && payload\.provider_preset/, '保存时接收服务商预设')

  const refreshStart = API.indexOf('async function handleConfigModelRefresh')
  const refreshBody = API.slice(refreshStart, refreshStart + 1600)
  assert.match(refreshBody, /discoverServiceModels\(service/)
  assert.match(refreshBody, /modelRegistryLib\.refreshServiceModels\(/)

  const testStart = API.indexOf('async function handleConfigModelTest')
  const testBody = API.slice(testStart, testStart + 2000)
  assert.match(testBody, /modelRegistryLib\.findServiceModel\(service, modelId\)/, '只能测试已拉取的模型')
  assert.match(testBody, /pingVision\(/, '视觉模型用图片连通性测试')
  assert.match(testBody, /pingTextModel\(/, '文本模型用极短对话测试')
  const pingBody = API.slice(API.indexOf('async function pingTextModel'), API.indexOf('async function pingTextModel') + 600)
  assert.match(pingBody, /sharedModelPing\.pingText\(/, '文本连通性测试委托共享传输模块')
  assert.match(read('functions/api/lib/shared/backend/model/ping.js'), /fetch\(endpoint,/, '共享模块真实请求模型接口')

  const callStart = API.indexOf('async function callAiJson')
  const callBody = API.slice(callStart, callStart + 1800)
  assert.match(callBody, /resolveAiRuntime\(appId\)/, '文本模型调用按应用解析绑定')
  assert.match(callBody, /endpoint: runtime\.endpoint/, '按绑定服务接口地址请求')
  assert.match(callBody, /model: model,/, '按绑定模型 id 请求')
  assert.match(callBody, /sharedModelChat\.callChatCompletion\(/, '统一走共享传输底座')
  const sharedChat = read('functions/api/lib/shared/backend/model/chat.js')
  assert.match(sharedChat, /fetch\(endpoint,/, '共享底座按绑定服务接口地址请求')
  assert.match(sharedChat, /response_format: safe\.responseFormat/, '支持 JSON 对象输出模式')
  assert.match(API, /callGradingModel\(prompt\)[\s\S]{0,160}app: 'ai_grade'/, 'AI 初批绑定 ai_grade')
  assert.match(API, /callAiJson\(prompt, \{ maxTokens: 2500, timeoutMs: 45000 \}\)/, '整理清洗沿用默认 paper_authoring')

  const resolveStart = API.indexOf('async function resolveAiRuntime')
  const resolveBody = API.slice(resolveStart, resolveStart + 900)
  assert.match(resolveBody, /modelRegistryLib\.readRegistry\(row\)\.registry/)
  assert.match(resolveBody, /sharedModelRouting\.pickAiRuntime\(registry, appId, process\.env\)/, '运行时解析委托共享路由模块')
  assert.match(resolveBody, /AI_KEY_MISSING|resolved\.code/)
  const sharedRouting = read('functions/api/lib/shared/backend/model/routing.js')
  assert.match(sharedRouting, /modelRegistry\.resolveAiRuntime\(registry, normalizedApp, env\)/, '共享路由按应用解析绑定')
  assert.match(sharedRouting, /fallbacks = \['paper_authoring', 'ai_grade'\]/, 'ai_report 未绑定时回退到已有应用模型')

  const ocrRuntimeStart = API.indexOf('async function readOcrRuntimeSettings')
  const ocrRuntimeBody = API.slice(ocrRuntimeStart, ocrRuntimeStart + 700)
  assert.match(ocrRuntimeBody, /modelRegistryLib\.resolveOcrRuntime\(registry, process\.env\)/)
  const recognizeStart = API.indexOf('async function handleOcrRecognize')
  const recognizeBody = API.slice(recognizeStart, recognizeStart + 1100)
  assert.match(recognizeBody, /await readOcrRuntimeSettings\(\)/, 'OCR 识别使用注册表绑定/环境变量兜底')
  assert.ok(!/readOcrConfigRow|ocrConfigLib/.test(API), '后端不再读取旧版 OCR 配置')
  assert.ok(!/AI_KEY_CONFIG_ID|readConfigRow\(appConfigLib/.test(API), '后端不再读取旧版 AI 密钥行')
})

test('前端接线：模型服务管理/模型列表展示/绑定选择/测试/刷新/删除与 API 封装', () => {
  assert.match(CLIENT, /export const getModelConfig = \(\) => callRaw\('config\.model\.get'\)/)
  assert.match(CLIENT, /export const saveModelConfig = \(payload\) =>/)
  assert.match(CLIENT, /export const refreshModelConfig = \(serviceId\) =>/)
  assert.match(CLIENT, /export const removeModelConfig = \(serviceId\) =>/)
  assert.match(CLIENT, /export const bindModelConfig = \(payload\) =>/)
  assert.match(CLIENT, /export const testModelConfig = \(serviceId, modelId\) =>/)
  assert.ok(!/getAiKeyConfig|setAiKey|clearAiKey|testAiKey|getOcrConfig|setOcrConfig|clearOcrConfig|testOcrConfig/.test(CLIENT), '旧版设置接口封装已移除')
  assert.ok(!/config\.aiKey|config\.ocr\.(?!anchor\.)/.test(CLIENT), '前端不再调用旧版接口（OCR 题号锚点 config.ocr.anchor.* 除外）')

  assert.match(SETTINGS, /模型 API 管理/)
  assert.match(SETTINGS, /应用模型绑定/)
  assert.match(SETTINGS, /保存并校验所选模型/)
  assert.match(SETTINGS, /刷新模型/)

  // 先选服务商 → 勾选需要的模型 → 填 API Key
  assert.match(SETTINGS, /① 选择服务商/)
  assert.match(SETTINGS, /② 选择需要的模型（只勾要用的）/)
  assert.match(SETTINGS, /handleProviderPresetChange/)
  assert.match(SETTINGS, /<Checkbox\.Group/, '候选模型用复选组勾选')
  assert.match(SETTINGS, /selected_model_ids: selected/, '保存时提交所选模型')
  assert.match(SETTINGS, /provider_preset: form\.provider_preset \|\| 'custom'/)
  assert.match(SETTINGS, /isCustomPreset && candidateModels\.length === 0/, '自定义且无候选时提供模型 ID 输入')

  // 防回归：initialBindingDraft 只能依赖入参 data，不得引用组件内状态（曾因插错位置导致设置页白屏）
  const draftStart = SETTINGS.indexOf('function initialBindingDraft(data)')
  const draftEnd = SETTINGS.indexOf('function formatTime', draftStart)
  const draftBody = SETTINGS.slice(draftStart, draftEnd)
  assert.ok(draftStart > 0 && draftEnd > draftStart)
  assert.ok(!/\bform\b|\bservices\b|\bactivePreset\b/.test(draftBody), 'initialBindingDraft 不得引用组件内变量')
  const compStart = SETTINGS.indexOf('export default function AdminSettings')
  const compBody = SETTINGS.slice(compStart)
  assert.match(compBody, /const providers = data && Array\.isArray\(data\.providers\)/, '组件内定义服务商预设')
  assert.match(compBody, /const editingService = form\.id \? services\.find/, '组件内定义正在编辑的服务')
  assert.match(compBody, /let candidateModels = \[\]/, '组件内计算候选模型')
  assert.match(SETTINGS, /MODEL_SELECTION_REQUIRED/, '前端提示先勾选模型')
  assert.match(SETTINGS, /例如只用 flash 就只勾 flash，不勾 pro|例如只用 flash 就只勾 deepseek-flash，不勾 pro/, '明确只勾需要的模型')
  const presetSelectAt = SETTINGS.indexOf('① 选择服务商')
  const modelPickAt = SETTINGS.indexOf('② 选择需要的模型')
  const apiKeyAt = SETTINGS.indexOf('title="API Key 怎么填"')
  assert.ok(presetSelectAt > 0 && modelPickAt > presetSelectAt && apiKeyAt > modelPickAt, '表单顺序：服务商 → 模型勾选 → API Key')

  // 字段填写说明统一收进字段标签后的 InfoTip（悬停展示），不再以括号/提示段占内容区
  assert.match(SETTINGS, /import InfoTip from '\.\.\/\.\.\/components\/InfoTip\.jsx'/, '设置页复用公共 InfoTip')
  for (const title of ['服务商预设怎么用', '模型勾选怎么用', '服务名称怎么填', '服务商标识怎么填', '接口地址怎么填', '模型列表地址怎么填', 'API Key 怎么填', '备注怎么填', '勾选与不勾选的区别']) {
    assert.ok(SETTINGS.includes('title="' + title + '"'), '缺少字段说明图标：' + title)
  }
  assert.match(SETTINGS, /接口地址怎么填[\s\S]{0,1800}\/chat\/completions/, '接口地址说明应写怎么填与示例')
  assert.match(SETTINGS, /模型列表地址怎么填[\s\S]{0,1800}\/models/, '模型列表地址说明应写怎么填与示例')
  assert.match(SETTINGS, /模型列表地址怎么填[\s\S]{0,1800}绑定只能从保留的模型里选/, '模型列表地址说明应写目的')
  assert.match(SETTINGS, /模型列表地址怎么填[\s\S]{0,2200}未勾选的模型不会保留/, '模型列表地址说明应写勾选模型校验')
  assert.match(SETTINGS, /API Key 怎么填[\s\S]{0,1800}只保存服务端|API Key 怎么填[\s\S]{0,1800}只保存在服务端/, 'API Key 说明应写安全边界')
  assert.match(SETTINGS, /勾选与不勾选的区别[\s\S]{0,1200}不勾选（默认）[\s\S]{0,1200}勾选/, '勾选说明要区分勾选与不勾选')
  assert.match(SETTINGS, /勾选与不勾选的区别[\s\S]{0,1600}刷新模型/, '勾选说明要写生效时机')

  assert.doesNotMatch(SETTINGS, /模型列表地址（可选，留空由接口地址推导 \/models）/, '模型列表地址不再在标签里写括号说明')
  assert.doesNotMatch(SETTINGS, /接口地址（OpenAI 兼容 chat\/completions）/, '接口地址不再在标签里写括号说明')
  assert.doesNotMatch(SETTINGS, /密钥仅保存服务端，页面只显示掩码，保存成功后输入框立即清空/, 'API Key 下方说明段已收进图标')
  assert.doesNotMatch(SETTINGS, /接口 \/models 未返回模态信息时，按「支持图片输入」处理（仅勾选后刷新的模型生效）/, '勾选项括号说明已收进图标')
  assert.match(SETTINGS, /getModelConfig\(\)/)
  assert.match(SETTINGS, /saveModelConfig\(\{/)
  assert.match(SETTINGS, /refreshModelConfig\(service\.id\)/)
  assert.match(SETTINGS, /removeModelConfig\(service\.id\)/)
  assert.match(SETTINGS, /testModelConfig\(service\.id, model\.id\)/)
  assert.match(SETTINGS, /confirmAction\(\{[\s\S]{0,140}title: '删除模型 API 服务'/, '删除走 antd 确认框')
  assert.match(SETTINGS, /bindModelConfig\(\{ bindings: bindings, ocr_mode: ocrMode \}\)/)
  assert.match(SETTINGS, /<OptGroup/, '绑定下拉按服务分组，只列已拉取模型')
  assert.match(SETTINGS, /!app\.requires_vision \|\| model\.supports_vision/, 'OCR 方案B 只列支持图片的模型')
  assert.match(SETTINGS, /parseBindingValue/, '绑定值解析 service_id::model_id')
  assert.match(SETTINGS, /OCR_MODE_OPTIONS/)
  assert.match(SETTINGS, /type="password"/, 'API Key 密码框')
  assert.match(SETTINGS, /setForm\(EMPTY_FORM\)/, '保存后清空密钥与表单')
  assert.ok(!/<(button|input|select|textarea)\b/.test(SETTINGS), '仅使用 antd 组件')
  assert.ok(!/window\.(confirm|alert|prompt)\(/.test(SETTINGS), '不使用原生弹窗')
  assert.ok(!/getAiKeyConfig|setAiKey|clearAiKey|testAiKey|getOcrConfig|setOcrConfig|clearOcrConfig|testOcrConfig/.test(SETTINGS), '设置页不再调用旧接口')
})
