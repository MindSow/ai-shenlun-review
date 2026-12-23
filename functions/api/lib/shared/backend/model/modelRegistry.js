'use strict'

/**
 * 模型 API 管理与应用绑定（纯逻辑，无 SDK、无 I/O）。
 *
 * 结构（存 app_config 的 model_registry_config 行，secret:true）：
 *   services[]  每个 = 一个 OpenAI 兼容模型 API 服务：
 *               { id, name, provider, endpoint, models_url, api_key(服务端), masked,
 *                 models:[{ id, name, supports_vision, context_window, max_output_tokens }],
 *                 models_discovered_at, models_source, assume_vision, note,
 *                 created_at, updated_at, updated_by }
 *   bindings    { appId: { service_id, model_id } }，只允许绑定「已拉取到的模型」：
 *               - ai_grade        AI 初批（评分取证）
 *               - paper_authoring AI 整理/清洗（试卷与采分点）
 *               - ocr_vision      云端 OCR 方案B（模型必须支持图片输入）
 *   ocr_mode    'auto' | 'tesseract' | 'vision'
 *
 * 安全边界：
 * 1. API Key 只保存服务端（系统 owner 行）；对外状态只返回掩码。
 * 2. 所有接口调用方由云函数 handler 的 requireAdmin 保证；密钥只进入运行时解析函数。
 * 3. 审计只记录 id / 名称 / 接口地址 / 掩码 / 模型数量；绝不记录密钥原文。
 * 4. 旧版「AI 密钥」「OCR 方案B」配置行由后端显式清理，不再参与运行时解析。
 */

const crypto = require('node:crypto')
const configLib = require('../config')

const MODEL_REGISTRY_CONFIG_ID = 'model_registry_config'
const MODEL_REGISTRY_KIND = 'model_registry'
/** 已废弃并会被清理的旧版配置行 id */
const LEGACY_CONFIG_IDS = Object.freeze(['ai_provider_key', 'ocr_provider_config'])

const OCR_MODES = Object.freeze(['auto', 'tesseract', 'vision'])
const OCR_MODE_LABEL = Object.freeze({
  auto: '自动（答题图片优先方案B；印刷体/PDF 优先方案A；失败互相兜底）',
  tesseract: '仅方案A：云函数内置 Tesseract（无需模型/密钥）',
  vision: '仅方案B：绑定的视觉模型（须支持图片输入）'
})

const MODEL_APPS = Object.freeze([
  Object.freeze({
    id: 'ai_grade',
    label: 'AI 初批（评分取证）',
    kind: 'text',
    requires_vision: false,
    description: '按采分点在作答里找原文证据；模型只取证、不计分，分数由后端按策略机械累加。',
    env_fallback: 'DEEPSEEK_API_KEY'
  }),
  Object.freeze({
    id: 'paper_authoring',
    label: 'AI 整理 / 清洗（试卷与采分点）',
    kind: 'text',
    requires_vision: false,
    description: '手动录入的题目与赋分要点整理、采分点归纳、多文档综合清洗；结果仍需人工核对确认后才入库。',
    env_fallback: 'DEEPSEEK_API_KEY'
  }),
  Object.freeze({
    id: 'ai_report',
    label: 'AI 个性化报告（老师终审后）',
    kind: 'text',
    requires_vision: false,
    description: '在老师终审确认后，结合标准报告模板与老师终审结果生成贴合考生作答情况的个性化文字点评；分数与判定仍取自后端冻结结果。',
    env_fallback: 'DEEPSEEK_API_KEY'
  }),
  Object.freeze({
    id: 'ocr_vision',
    label: '云端 OCR 方案B（视觉模型识别）',
    kind: 'vision',
    requires_vision: true,
    description: '识别学员作答图片、清洗扫描版 PDF 页面文字；方案A（云函数内置 Tesseract）始终可用并作为兜底，不需要模型。',
    env_fallback: 'OCR_VISION_ENDPOINT / OCR_VISION_MODEL / OCR_VISION_API_KEY'
  })
])

const MAX_DISCOVERED_MODELS = 200
const MAX_SELECTED_MODELS = 50
const DEFAULT_ENV_ENDPOINT = 'https://api.deepseek.com/chat/completions'
const DEFAULT_ENV_MODEL = 'deepseek-chat'

/**
 * 预设服务商目录：录入模型 API 时先选服务商 → 直接展示可选模型（如 DeepSeek 的
 * flash / pro）让管理员在填 API Key 前就勾选「需要的模型」→ 保存时后端请求 /models
 * 校验并只保留勾选的模型（未勾选的不保存、不能绑定）。
 * 仅作为候选与默认地址参考；真实可用性以 /models 返回为准。
 */
const PROVIDER_PRESETS = Object.freeze([
  Object.freeze({
    id: 'deepseek',
    label: 'DeepSeek 开放平台',
    provider: 'deepseek',
    endpoint: 'https://api.deepseek.com/chat/completions',
    models_url: 'https://api.deepseek.com/models',
    note: '官方模型：deepseek-flash 支持图片输入，deepseek-v4-pro 为纯文本模型；按需只勾选要用于应用的模型。',
    models: Object.freeze([
      Object.freeze({ id: 'deepseek-flash', name: 'DeepSeek Flash（V4.1 Flash，支持图片输入）', supports_vision: true }),
      Object.freeze({ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro（纯文本）', supports_vision: false })
    ])
  }),
  Object.freeze({
    id: 'qwen',
    label: '通义千问（阿里云百炼）',
    provider: 'qwen',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    models_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models',
    note: '百炼 OpenAI 兼容接口：视觉理解模型可绑定 AI 初批 / 整理清洗 / OCR 方案B；实际可用模型以 /models 返回为准。',
    models: Object.freeze([
      Object.freeze({ id: 'qwen3.8-flash', name: 'Qwen3.8 Flash（均衡低成本，支持图片输入）', supports_vision: true }),
      Object.freeze({ id: 'qwen3.7-plus', name: 'Qwen3.7 Plus（均衡，支持图片输入）', supports_vision: true }),
      Object.freeze({ id: 'qwen4-max', name: 'Qwen4 Max（效果优先，支持图片输入）', supports_vision: true }),
      Object.freeze({ id: 'qwen3.5-ocr', name: 'Qwen3.5 OCR（文字提取专用）', supports_vision: true })
    ])
  }),
  Object.freeze({
    id: 'custom',
    label: '自定义 / 其他 OpenAI 兼容服务',
    provider: '',
    endpoint: '',
    models_url: '',
    note: '手动填写接口地址与模型列表地址（可留空自动推导 /models）；保存时会拉取 /models 全部模型，若填写了模型 ID 则只保留所列模型。',
    models: Object.freeze([])
  })
])

function trimText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeOcrMode(raw) {
  const mode = trimText(raw)
  return OCR_MODES.indexOf(mode) >= 0 ? mode : 'auto'
}

function normalizeAppId(raw) {
  const id = trimText(raw)
  return MODEL_APPS.some(function (app) { return app.id === id }) ? id : ''
}

/** 把模型勾选值归一为去重后的模型 ID 数组（兼容数组或逗号/换行分隔字符串） */
function normalizeSelectedModelIds(raw) {
  let list = []
  if (Array.isArray(raw)) list = raw
  else if (typeof raw === 'string') list = raw.split(/[\n,，;；]+/)
  const out = []
  const seen = {}
  for (let i = 0; i < list.length && out.length < MAX_SELECTED_MODELS; i += 1) {
    const id = trimText(list[i])
    if (!id || seen[id]) continue
    seen[id] = true
    out.push(id.slice(0, 120))
  }
  return out
}

function findProviderPreset(idOrProvider) {
  const key = trimText(idOrProvider)
  if (!key) return null
  for (let i = 0; i < PROVIDER_PRESETS.length; i += 1) {
    if (PROVIDER_PRESETS[i].id === key) return PROVIDER_PRESETS[i]
  }
  for (let i = 0; i < PROVIDER_PRESETS.length; i += 1) {
    if (PROVIDER_PRESETS[i].provider && PROVIDER_PRESETS[i].provider === key) return PROVIDER_PRESETS[i]
  }
  return null
}

/**
 * 服务商预设目录（公开视图，无密钥）。
 * 前端据此在录入时直接展示候选模型勾选（如 DeepSeek 的 flash / pro）。
 */
function publicPresets() {
  return PROVIDER_PRESETS.map(function (preset) {
    return {
      id: preset.id,
      label: preset.label,
      provider: preset.provider,
      endpoint: preset.endpoint,
      models_url: preset.models_url,
      note: preset.note,
      models: preset.models.map(function (model) {
        return {
          id: model.id,
          name: model.name,
          supports_vision: model.supports_vision === true,
          context_window: null,
          max_output_tokens: null,
          input_modalities: model.supports_vision === true ? ['text', 'image'] : ['text']
        }
      })
    }
  })
}

/**
 * 按勾选模型过滤 /models 拉取结果。
 * selection 为空 → 保留全部拉取到的模型（自定义服务默认）；
 * selection 非空 → 只保留勾选的模型；勾选的模型未在 /models 返回时记入 missing（由调用方决定是否拒绝）。
 */
function filterModelsBySelection(discovered, selection) {
  const all = Array.isArray(discovered) ? discovered.slice() : []
  const selected = normalizeSelectedModelIds(selection)
  if (!selected.length) return { models: all, missing: [], selected: [] }
  const wanted = {}
  selected.forEach(function (id) { wanted[id] = true })
  const seen = {}
  const models = all.filter(function (model) {
    if (!model || !wanted[model.id] || seen[model.id]) return false
    seen[model.id] = true
    return true
  })
  const missing = selected.filter(function (id) { return !seen[id] })
  return { models: models, missing: missing, selected: selected.slice() }
}

function findApp(appId) {
  const id = normalizeAppId(appId)
  if (!id) return null
  for (let i = 0; i < MODEL_APPS.length; i += 1) {
    if (MODEL_APPS[i].id === id) return MODEL_APPS[i]
  }
  return null
}

function generateId(prefix) {
  return (prefix || 'svc_') + crypto.randomBytes(6).toString('hex')
}

function newEmptyRegistry() {
  return {
    kind: MODEL_REGISTRY_KIND,
    services: [],
    bindings: {},
    ocr_mode: 'auto',
    updated_at: '',
    updated_by: ''
  }
}

function isHttpsUrl(value) {
  return /^https:\/\/[^\s]+$/i.test(trimText(value))
}

/**
 * 由 chat/completions 接口地址推导模型列表地址（通常同基址的 /models）。
 * 例：https://api.deepseek.com/chat/completions → https://api.deepseek.com/models
 *     https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions → .../v1/models
 */
function deriveModelsUrl(endpoint) {
  const raw = trimText(endpoint)
  if (!isHttpsUrl(raw)) return ''
  try {
    const url = new URL(raw)
    let pathname = url.pathname.replace(/\/+$/, '')
    if (/\/chat\/completions$/i.test(pathname)) {
      pathname = pathname.replace(/\/chat\/completions$/i, '/models')
    } else if (/\/completions$/i.test(pathname)) {
      pathname = pathname.replace(/\/completions$/i, '/models')
    } else if (/\/models$/i.test(pathname)) {
      pathname = pathname
    } else {
      pathname = pathname + '/models'
    }
    if (!pathname.startsWith('/')) pathname = '/' + pathname
    return url.origin + pathname
  } catch (error) {
    return ''
  }
}

function toPositiveInt(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

/**
 * 解析 /models 响应为受控模型列表（不含未知字段）。
 * 兼容 OpenAI / DeepSeek 的 { data: [...] }；读取 input_modalities（含 image 即支持图片输入）。
 * @returns {{ok:boolean, code?:string, message?:string, models?:Array}}
 */
function normalizeDiscoveredModels(payload, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const assumeVision = opts.assume_vision === true
  const data = payload && Array.isArray(payload.data) ? payload.data : null
  if (!data) {
    return {
      ok: false,
      code: 'MODEL_LIST_BAD_RESPONSE',
      message: '模型列表响应格式不符合预期（应为 OpenAI 兼容的 { data: [ { id, ... } ] }）'
    }
  }
  const seen = {}
  const models = []
  for (let i = 0; i < data.length && models.length < MAX_DISCOVERED_MODELS; i += 1) {
    const item = data[i] && typeof data[i] === 'object' ? data[i] : {}
    const id = trimText(item.id)
    if (!id || seen[id]) continue
    seen[id] = true
    const modalities = Array.isArray(item.input_modalities)
      ? item.input_modalities.map(function (m) { return trimText(m).toLowerCase() })
      : []
    const hasVisionMeta =
      modalities.indexOf('image') !== -1 ||
      item.supports_vision === true ||
      (item.architecture && Array.isArray(item.architecture.input_modalities) &&
        item.architecture.input_modalities.map(function (m) { return trimText(m).toLowerCase() }).indexOf('image') !== -1)
    models.push({
      id: id,
      name: trimText(item.name) || id,
      supports_vision: Boolean(hasVisionMeta || assumeVision),
      context_window: toPositiveInt(item.context_window !== undefined ? item.context_window : item.context_length),
      max_output_tokens: toPositiveInt(item.max_output_tokens),
      input_modalities: modalities
    })
  }
  return { ok: true, code: '', message: '', models: models }
}

/**
 * 读取注册表（兼容 0.1.116 的扁平 models[] 结构：自动转换为 services + 新绑定结构）。
 * 返回 { ok, registry, converted, reason }：输入数据不是对象时 ok=false 不猜测。
 */
function readRegistry(row) {
  const data = row && row.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data : null
  const base = newEmptyRegistry()
  if (!data) return { ok: true, registry: base, converted: false }
  if (data.kind !== MODEL_REGISTRY_KIND && !Array.isArray(data.services) && !Array.isArray(data.models)) {
    return { ok: true, registry: base, converted: false }
  }

  base.ocr_mode = normalizeOcrMode(data.ocr_mode)
  base.updated_at = trimText(data.updated_at)
  base.updated_by = trimText(data.updated_by)

  // 旧版扁平结构（0.1.116）：models[] 每个 = 一个 API；bindings: appId -> modelId
  if (!Array.isArray(data.services) && Array.isArray(data.models)) {
    const idMap = {}
    ;(data.models || []).forEach(function (item) {
      if (!item || typeof item !== 'object') return
      const oldId = trimText(item.id)
      const modelName = trimText(item.model)
      const endpoint = trimText(item.endpoint)
      if (!oldId || !modelName || !endpoint) return
      const serviceId = 'svc_' + oldId.replace(/^m_/, '')
      idMap[oldId] = { serviceId: serviceId, modelId: modelName }
      base.services.push({
        id: serviceId,
        name: trimText(item.name) || trimText(item.provider) || modelName,
        provider: trimText(item.provider),
        endpoint: endpoint,
        models_url: deriveModelsUrl(endpoint),
        api_key: trimText(item.api_key),
        masked: trimText(item.masked) || (trimText(item.api_key) ? configLib.maskApiKey(trimText(item.api_key)) : ''),
        models: [{
          id: modelName,
          name: modelName,
          supports_vision: item.supports_vision === true,
          context_window: null,
          max_output_tokens: null,
          input_modalities: item.supports_vision === true ? ['text', 'image'] : ['text']
        }],
        models_discovered_at: trimText(item.updated_at),
        models_source: 'legacy_single',
        provider_preset: '',
        selected_model_ids: [modelName],
        assume_vision: item.supports_vision === true,
        note: trimText(item.note),
        created_at: trimText(item.created_at),
        updated_at: trimText(item.updated_at),
        updated_by: trimText(item.updated_by)
      })
    })
    const rawBindings = data.bindings && typeof data.bindings === 'object' && !Array.isArray(data.bindings) ? data.bindings : {}
    MODEL_APPS.forEach(function (app) {
      const oldBound = trimText(rawBindings[app.id])
      const mapped = idMap[oldBound]
      if (mapped) base.bindings[app.id] = { service_id: mapped.serviceId, model_id: mapped.modelId }
    })
    return { ok: true, registry: base, converted: true, reason: 'legacy_flat_models' }
  }

  const services = Array.isArray(data.services) ? data.services : []
  services.forEach(function (raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const id = trimText(raw.id)
    const endpoint = trimText(raw.endpoint)
    if (!id || !endpoint) return
    const models = (Array.isArray(raw.models) ? raw.models : [])
      .filter(function (m) { return m && typeof m === 'object' && trimText(m.id) })
      .map(function (m) {
        const modalities = Array.isArray(m.input_modalities) ? m.input_modalities.slice() : []
        return {
          id: trimText(m.id),
          name: trimText(m.name) || trimText(m.id),
          supports_vision: m.supports_vision === true || modalities.indexOf('image') !== -1,
          context_window: toPositiveInt(m.context_window),
          max_output_tokens: toPositiveInt(m.max_output_tokens),
          input_modalities: modalities.length ? modalities : (m.supports_vision === true ? ['text', 'image'] : ['text'])
        }
      })
    base.services.push({
      id: id,
      name: trimText(raw.name) || trimText(raw.provider) || trimText(endpoint),
      provider: trimText(raw.provider),
      endpoint: endpoint,
      models_url: trimText(raw.models_url) || deriveModelsUrl(endpoint),
      api_key: trimText(raw.api_key),
      masked: trimText(raw.masked) || (trimText(raw.api_key) ? configLib.maskApiKey(trimText(raw.api_key)) : ''),
      models: models,
      models_discovered_at: trimText(raw.models_discovered_at),
      models_source: trimText(raw.models_source) || 'discovered',
      provider_preset: trimText(raw.provider_preset),
      selected_model_ids: normalizeSelectedModelIds(raw.selected_model_ids),
      assume_vision: raw.assume_vision === true,
      note: trimText(raw.note).slice(0, 200),
      created_at: trimText(raw.created_at),
      updated_at: trimText(raw.updated_at),
      updated_by: trimText(raw.updated_by)
    })
  })

  const rawBindings = data.bindings && typeof data.bindings === 'object' && !Array.isArray(data.bindings) ? data.bindings : {}
  MODEL_APPS.forEach(function (app) {
    const bound = rawBindings[app.id]
    if (!bound || typeof bound !== 'object') return
    const serviceId = trimText(bound.service_id)
    const modelId = trimText(bound.model_id)
    if (!serviceId || !modelId) return
    const service = base.services.find(function (item) { return item.id === serviceId })
    if (!service) return
    const model = service.models.find(function (item) { return item.id === modelId })
    if (!model) return
    if (app.requires_vision && !model.supports_vision) return
    base.bindings[app.id] = { service_id: serviceId, model_id: modelId }
  })

  return { ok: true, registry: base, converted: false }
}

function cloneRegistry(registry) {
  const safe = registry && typeof registry === 'object' ? registry : newEmptyRegistry()
  return {
    kind: MODEL_REGISTRY_KIND,
    services: (Array.isArray(safe.services) ? safe.services : []).map(function (service) {
      return Object.assign({}, service, {
        models: (Array.isArray(service.models) ? service.models : []).map(function (model) {
          return Object.assign({}, model, {
            input_modalities: Array.isArray(model.input_modalities) ? model.input_modalities.slice() : []
          })
        }),
        selected_model_ids: normalizeSelectedModelIds(service.selected_model_ids)
      })
    }),
    bindings: Object.assign({}, safe.bindings && typeof safe.bindings === 'object' ? safe.bindings : {}),
    ocr_mode: normalizeOcrMode(safe.ocr_mode),
    updated_at: trimText(safe.updated_at),
    updated_by: trimText(safe.updated_by)
  }
}

function findService(registry, serviceId) {
  const id = trimText(serviceId)
  if (!id) return null
  const services = Array.isArray(registry && registry.services) ? registry.services : []
  for (let i = 0; i < services.length; i += 1) {
    if (services[i] && services[i].id === id) return services[i]
  }
  return null
}

function findServiceModel(service, modelId) {
  const id = trimText(modelId)
  if (!service || !id) return null
  const models = Array.isArray(service.models) ? service.models : []
  for (let i = 0; i < models.length; i += 1) {
    if (models[i] && models[i].id === id) return models[i]
  }
  return null
}

/** 模型对外视图（不含密钥） */
function publicModel(model) {
  return {
    id: trimText(model.id),
    name: trimText(model.name) || trimText(model.id),
    supports_vision: model.supports_vision === true,
    context_window: toPositiveInt(model.context_window),
    max_output_tokens: toPositiveInt(model.max_output_tokens),
    input_modalities: Array.isArray(model.input_modalities) ? model.input_modalities.slice() : []
  }
}

/** 服务对外视图（不含 api_key） */
function publicService(service) {
  const models = (Array.isArray(service.models) ? service.models : []).map(publicModel)
  const key = trimText(service.api_key)
  return {
    id: service.id,
    name: service.name,
    provider: service.provider,
    endpoint: service.endpoint,
    models_url: service.models_url,
    masked: key ? configLib.maskApiKey(key) : trimText(service.masked),
    has_key: Boolean(key),
    models: models,
    model_count: models.length,
    vision_model_count: models.filter(function (m) { return m.supports_vision }).length,
    models_discovered_at: trimText(service.models_discovered_at),
    models_source: trimText(service.models_source) || 'discovered',
    provider_preset: trimText(service.provider_preset),
    selected_model_ids: normalizeSelectedModelIds(service.selected_model_ids),
    assume_vision: service.assume_vision === true,
    note: trimText(service.note),
    created_at: trimText(service.created_at),
    updated_at: trimText(service.updated_at),
    updated_by: trimText(service.updated_by)
  }
}

/**
 * 校验服务录入表单。editing 时 api_key 留空表示沿用已保存密钥。
 * @returns {{ok:boolean, code?:string, message?:string, value?:object, warning?:string}}
 */
function validateServiceInput(input, existing) {
  const safe = input && typeof input === 'object' ? input : {}
  const endpoint = trimText(safe.endpoint)
  const name = trimText(safe.name)
  const provider = trimText(safe.provider)
  const modelsUrl = trimText(safe.models_url)
  const apiKey = trimText(safe.api_key)
  const note = trimText(safe.note).slice(0, 200)
  const assumeVision = safe.assume_vision === true
  const providerPresetRaw = trimText(safe.provider_preset)
  const preset = findProviderPreset(providerPresetRaw)
  const providerPreset = preset ? preset.id : ''
  const selectedModelIds = normalizeSelectedModelIds(safe.selected_model_ids)

  if (!endpoint) {
    return { ok: false, code: 'MODEL_ENDPOINT_REQUIRED', message: '请填写模型接口地址（https:// 开头的 OpenAI 兼容 chat/completions 地址）' }
  }
  if (!isHttpsUrl(endpoint)) {
    return { ok: false, code: 'MODEL_ENDPOINT_INVALID', message: '接口地址必须是以 https:// 开头的完整 URL，且不含空格' }
  }
  if (modelsUrl && !isHttpsUrl(modelsUrl)) {
    return { ok: false, code: 'MODEL_LIST_URL_INVALID', message: '模型列表地址必须是 https:// 开头的完整 URL；留空则按接口地址自动推导 /models' }
  }
  if (name.length > 100 || provider.length > 60 || endpoint.length > 500) {
    return { ok: false, code: 'MODEL_ARGUMENT_TOO_LONG', message: '名称 / 接口地址过长，请核对是否粘贴有误' }
  }

  const existingKey = existing && existing.api_key ? trimText(existing.api_key) : ''
  if (!apiKey && !existingKey) {
    return { ok: false, code: 'MODEL_KEY_REQUIRED', message: '请填写 API Key' }
  }
  let warning = ''
  if (apiKey) {
    const shape = configLib.validateApiKeyShape(apiKey)
    if (!shape.ok) return { ok: false, code: shape.code, message: shape.message }
    warning = shape.warning || ''
  }
  return {
    ok: true,
    code: '',
    message: '',
    warning: warning,
    value: {
      name: (name || provider || endpoint).slice(0, 100),
      provider: provider.slice(0, 60),
      endpoint: endpoint,
      models_url: modelsUrl || trimText(existing && existing.models_url) || deriveModelsUrl(endpoint),
      api_key: apiKey || existingKey,
      key_provided: Boolean(apiKey),
      masked: configLib.maskApiKey(apiKey || existingKey),
      assume_vision: assumeVision,
      provider_preset: providerPreset,
      selected_model_ids: selectedModelIds,
      note: note
    }
  }
}

/** 绑定失效清理：模型不在新列表中或应用不再接受（视觉要求）时解除 */
function pruneBindings(registry, reason) {
  const cleared = []
  MODEL_APPS.forEach(function (app) {
    const bound = registry.bindings[app.id]
    if (!bound) return
    const service = findService(registry, bound.service_id)
    const model = service ? findServiceModel(service, bound.model_id) : null
    if (!model || (app.requires_vision && !model.supports_vision)) {
      delete registry.bindings[app.id]
      cleared.push(app.id)
    }
  })
  return cleared
}

/**
 * 新增或编辑服务（模型列表由调用方先拉取后传入）。
 * @param {object} registry
 * @param {object} input 表单
 * @param {{id?:string, models:Array, modelsSource?:string, skipDiscovery?:boolean, adminUid?:string, at?:string, newId?:string}} options
 */
function upsertService(registry, input, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const current = cloneRegistry(registry)
  const id = trimText(opts.id || (input && input.id))
  let existing = null
  if (id) {
    existing = findService(current, id)
    if (!existing) {
      return { ok: false, code: 'MODEL_SERVICE_NOT_FOUND', message: '要编辑的模型 API 服务不存在，请刷新后重试', detail: { service_id: id } }
    }
  }
  const checked = validateServiceInput(input, existing)
  if (!checked.ok) return checked
  const value = checked.value

  const duplicate = current.services.find(function (service) {
    if (!service || service.id === id) return false
    return trimText(service.endpoint).toLowerCase() === value.endpoint.toLowerCase()
  })
  if (duplicate) {
    return {
      ok: false,
      code: 'MODEL_SERVICE_DUPLICATE',
      message: '已存在相同接口地址的服务「' + duplicate.name + '」，请直接编辑已有服务或修改接口地址',
      detail: { duplicate_service_id: duplicate.id, duplicate_service_name: duplicate.name }
    }
  }

  const at = trimText(opts.at)
  const adminUid = trimText(opts.adminUid)
  const discovered = Array.isArray(opts.models)
    ? opts.models.slice(0, MAX_DISCOVERED_MODELS).map(function (m) {
        return {
          id: trimText(m.id),
          name: trimText(m.name) || trimText(m.id),
          supports_vision: m.supports_vision === true,
          context_window: toPositiveInt(m.context_window),
          max_output_tokens: toPositiveInt(m.max_output_tokens),
          input_modalities: Array.isArray(m.input_modalities) ? m.input_modalities.slice() : []
        }
      }).filter(function (m) { return Boolean(m.id) })
    : existing
      ? existing.models.slice()
      : []

  const preset = findProviderPreset(value.provider_preset)
  const selected = value.selected_model_ids.slice()
  if (preset && preset.id !== 'custom' && preset.models.length && !selected.length) {
    return {
      ok: false,
      code: 'MODEL_SELECTION_REQUIRED',
      message: '请先勾选「' + preset.label + '」需要使用的模型（可只选其中需要的，例如只选 deepseek-flash 不选 pro）',
      detail: {
        provider_preset: preset.id,
        candidates: preset.models.map(function (model) { return model.id })
      }
    }
  }
  const filtered = filterModelsBySelection(discovered, selected)
  if (selected.length && filtered.missing.length) {
    return {
      ok: false,
      code: 'MODEL_SELECTION_NOT_DISCOVERED',
      message:
        '所选模型未在接口拉取到的模型列表中：' +
        filtered.missing.join('、') +
        '；请核对模型 ID，或改从接口实际返回的模型中选择',
      detail: {
        provider_preset: preset ? preset.id : '',
        missing: filtered.missing.slice(),
        available: discovered.map(function (model) { return model.id })
      }
    }
  }
  const models = filtered.models

  const nowService = {
    id: existing ? existing.id : trimText(opts.newId) || generateId('svc_'),
    name: value.name,
    provider: value.provider,
    endpoint: value.endpoint,
    models_url: value.models_url,
    api_key: value.api_key,
    masked: value.masked,
    models: models,
    models_discovered_at: trimText(opts.discoveredAt) || (existing ? existing.models_discovered_at : ''),
    models_source: trimText(opts.modelsSource) || (existing ? existing.models_source : 'discovered'),
    provider_preset: preset ? preset.id : '',
    // 未勾选（自定义服务）保存为空 = 保留接口返回的全部模型；勾选了则只保留所选
    selected_model_ids: selected.length ? selected.slice() : [],
    assume_vision: value.assume_vision,
    note: value.note,
    created_at: existing ? existing.created_at || at : at,
    updated_at: at,
    updated_by: adminUid
  }

  const services = current.services.map(function (service) {
    return service.id === nowService.id ? nowService : service
  })
  if (!existing) services.push(nowService)
  current.services = services
  current.updated_at = at
  current.updated_by = adminUid
  const clearedApps = pruneBindings(current, 'service_saved')
  return {
    ok: true,
    code: '',
    message: '',
    warning: checked.warning || '',
    registry: current,
    service: nowService,
    created: !existing,
    cleared_apps: clearedApps
  }
}

/** 刷新服务已拉取的模型列表（密钥、地址不变），并清理失效的绑定 */
function refreshServiceModels(registry, serviceId, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const current = cloneRegistry(registry)
  const service = findService(current, serviceId)
  if (!service) {
    return { ok: false, code: 'MODEL_SERVICE_NOT_FOUND', message: '模型 API 服务不存在，请刷新后重试', detail: { service_id: serviceId } }
  }
  const discovered = (Array.isArray(opts.models) ? opts.models : []).slice(0, MAX_DISCOVERED_MODELS).map(function (m) {
    return {
      id: trimText(m.id),
      name: trimText(m.name) || trimText(m.id),
      supports_vision: m.supports_vision === true,
      context_window: toPositiveInt(m.context_window),
      max_output_tokens: toPositiveInt(m.max_output_tokens),
      input_modalities: Array.isArray(m.input_modalities) ? m.input_modalities.slice() : []
    }
  }).filter(function (m) { return Boolean(m.id) })
  // 刷新仍按该服务保存的「勾选模型」过滤：只保留选定的模型（未勾选的不出现、不能绑定）
  const filtered = filterModelsBySelection(discovered, service.selected_model_ids)
  service.models = filtered.models
  service.models_discovered_at = trimText(opts.discoveredAt)
  service.models_source = 'discovered'
  service.updated_at = trimText(opts.at)
  service.updated_by = trimText(opts.adminUid)
  current.updated_at = trimText(opts.at)
  current.updated_by = trimText(opts.adminUid)
  const clearedApps = pruneBindings(current, 'service_refresh')
  return {
    ok: true,
    code: '',
    message: '',
    registry: current,
    service: service,
    cleared_apps: clearedApps,
    missing_selected: filtered.missing.slice()
  }
}

/** 删除服务：同时解除所有引用它的应用绑定 */
function removeService(registry, serviceId, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const current = cloneRegistry(registry)
  const id = trimText(serviceId)
  const existing = findService(current, id)
  if (!existing) {
    return { ok: false, code: 'MODEL_SERVICE_NOT_FOUND', message: '要删除的模型 API 服务不存在，请刷新后重试', detail: { service_id: id } }
  }
  current.services = current.services.filter(function (service) { return service.id !== id })
  const clearedApps = []
  MODEL_APPS.forEach(function (app) {
    const bound = current.bindings[app.id]
    if (bound && bound.service_id === id) {
      delete current.bindings[app.id]
      clearedApps.push(app.id)
    }
  })
  current.updated_at = trimText(opts.at)
  current.updated_by = trimText(opts.adminUid)
  return { ok: true, code: '', message: '', registry: current, removed: existing, cleared_apps: clearedApps }
}

/**
 * 保存应用绑定与 OCR 模式。
 * bindingsPatch: { appId: { service_id, model_id } | null | '' }
 * 选择必须来自该服务「已拉取的模型列表」；ocr_vision 还要求模型支持图片输入。
 */
function setBindings(registry, bindingsPatch, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const current = cloneRegistry(registry)
  const patch = bindingsPatch && typeof bindingsPatch === 'object' && !Array.isArray(bindingsPatch) ? bindingsPatch : {}

  for (const key of Object.keys(patch)) {
    const app = findApp(key)
    if (!app) {
      return {
        ok: false,
        code: 'UNKNOWN_MODEL_APP',
        message: '未知的应用绑定项：' + key,
        detail: { app: key, allowed_apps: MODEL_APPS.map(function (item) { return item.id }) }
      }
    }
    const rawValue = patch[key]
    if (rawValue === null || rawValue === undefined || rawValue === '') continue
    if (typeof rawValue !== 'object') {
      return { ok: false, code: 'BAD_ARGUMENT', message: '绑定项格式应为 { service_id, model_id }', detail: { app: app.id } }
    }
    const serviceId = trimText(rawValue.service_id)
    const modelId = trimText(rawValue.model_id)
    if (!serviceId || !modelId) continue
    const service = findService(current, serviceId)
    if (!service) {
      return {
        ok: false,
        code: 'MODEL_SERVICE_NOT_FOUND',
        message: app.label + ' 选择的模型 API 服务不存在，请刷新后重试',
        detail: { app: app.id, service_id: serviceId }
      }
    }
    const model = findServiceModel(service, modelId)
    if (!model) {
      return {
        ok: false,
        code: 'MODEL_NOT_IN_SERVICE',
        message: app.label + ' 选择的模型「' + modelId + '」不在服务「' + service.name + '」已拉取的模型列表中；请刷新模型列表后重新选择',
        detail: { app: app.id, service_id: serviceId, model_id: modelId, service_name: service.name }
      }
    }
    if (app.requires_vision && !model.supports_vision) {
      return {
        ok: false,
        code: 'MODEL_NOT_VISION',
        message: app.label + ' 需要支持图片输入的模型；「' + model.id + '」未标记为支持图片输入，请换一个模型或编辑该服务勾选「接口未返回模态信息时按支持图片输入处理」后刷新',
        detail: { app: app.id, service_id: serviceId, model_id: modelId }
      }
    }
  }

  let nextMode = current.ocr_mode
  if (opts.ocrMode !== undefined) {
    const rawMode = trimText(opts.ocrMode)
    if (OCR_MODES.indexOf(rawMode) === -1) {
      return {
        ok: false,
        code: 'OCR_MODE_INVALID',
        message: 'OCR 模式只能是：' + OCR_MODES.join(' / '),
        detail: { ocr_mode: opts.ocrMode, allowed: OCR_MODES.slice() }
      }
    }
    nextMode = rawMode
  }

  const changed = []
  for (const key of Object.keys(patch)) {
    const app = findApp(key)
    const rawValue = patch[key]
    const empty = rawValue === null || rawValue === undefined || rawValue === ''
    const next = empty ? null : { service_id: trimText(rawValue.service_id), model_id: trimText(rawValue.model_id) }
    const previous = current.bindings[app.id] || null
    const same = previous && next && previous.service_id === next.service_id && previous.model_id === next.model_id
    if (empty || !next || !next.service_id || !next.model_id) {
      if (previous) changed.push(app.id)
      delete current.bindings[app.id]
    } else {
      if (!same) changed.push(app.id)
      current.bindings[app.id] = next
    }
  }

  current.ocr_mode = nextMode
  current.updated_at = trimText(opts.at)
  current.updated_by = trimText(opts.adminUid)
  return { ok: true, code: '', message: '', registry: current, changed: changed }
}

/** 解析应用当前绑定的服务+模型（含密钥，仅服务端运行时使用） */
function resolveBoundRuntime(registry, appId) {
  const app = findApp(appId)
  if (!app) return null
  const safe = registry && typeof registry === 'object' ? registry : newEmptyRegistry()
  const bound = safe.bindings && typeof safe.bindings === 'object' ? safe.bindings[app.id] : null
  if (!bound) return null
  const service = findService(safe, bound.service_id)
  if (!service) return null
  const model = findServiceModel(service, bound.model_id)
  if (!model) return null
  const apiKey = trimText(service.api_key)
  if (!service.endpoint || !apiKey) return null
  return {
    app: app.id,
    app_label: app.label,
    service_id: service.id,
    service_name: service.name,
    endpoint: service.endpoint,
    model: model.id,
    model_name: model.name,
    apiKey: apiKey,
    supports_vision: model.supports_vision === true,
    source: 'model_registry'
  }
}

/**
 * 文本应用运行时解析：绑定模型 > 环境变量兜底（DEEPSEEK_API_KEY）。
 * 无绑定且无兜底时返回 { ok:false, code:'AI_KEY_MISSING' }，由调用方抛错。
 */
function resolveAiRuntime(registry, appId, env) {
  const app = findApp(appId) || findApp('paper_authoring')
  const bound = app ? resolveBoundRuntime(registry, app.id) : null
  if (bound) {
    return { ok: true, runtime: bound }
  }
  const e = env && typeof env === 'object' ? env : {}
  const envKey = trimText(e.DEEPSEEK_API_KEY)
  if (envKey) {
    return {
      ok: true,
      runtime: {
        app: app ? app.id : 'paper_authoring',
        app_label: app ? app.label : 'paper_authoring',
        service_id: '',
        service_name: '环境变量兜底',
        endpoint: DEFAULT_ENV_ENDPOINT,
        model: DEFAULT_ENV_MODEL,
        model_name: DEFAULT_ENV_MODEL,
        apiKey: envKey,
        supports_vision: true,
        source: 'env'
      }
    }
  }
  return {
    ok: false,
    code: 'AI_KEY_MISSING',
    message: '应用「' + (app ? app.label : appId) + '」尚未绑定模型 API，且没有可用的环境变量兜底（DEEPSEEK_API_KEY）',
    detail: {
      app: app ? app.id : appId,
      app_label: app ? app.label : appId,
      hint: '请管理员在「管理 → 应用设置 → 模型 API 管理」录入模型 API 并绑定该应用；或用环境变量 DEEPSEEK_API_KEY 兜底。'
    }
  }
}

/**
 * OCR 运行时设置（兼容 lib/ocr/index.js 的 settings 契约）：
 * 以注册表 ocr_mode 与 ocr_vision 绑定为准；未绑定回退环境变量 OCR_VISION_*。
 */
function resolveOcrRuntime(registry, env) {
  const safe = registry && typeof registry === 'object' ? registry : newEmptyRegistry()
  const mode = normalizeOcrMode(safe.ocr_mode)
  const bound = resolveBoundRuntime(safe, 'ocr_vision')
  if (bound && bound.supports_vision) {
    return {
      mode: mode,
      bound_service_id: bound.service_id,
      bound_model_id: bound.model,
      vision: {
        endpoint: bound.endpoint,
        model: bound.model,
        apiKey: bound.apiKey,
        configured: true,
        source: 'model_registry'
      }
    }
  }
  const e = env && typeof env === 'object' ? env : {}
  const endpoint = trimText(e.OCR_VISION_ENDPOINT)
  const model = trimText(e.OCR_VISION_MODEL)
  const apiKey = trimText(e.OCR_VISION_API_KEY)
  return {
    mode: mode,
    bound_service_id: '',
    bound_model_id: '',
    vision: {
      endpoint: endpoint,
      model: model,
      apiKey: apiKey,
      configured: Boolean(endpoint && model && apiKey),
      source: apiKey ? 'env' : 'none'
    }
  }
}

/**
 * 对外状态（管理员配置页用；绝不包含密钥原文）。
 * options: { env, converted, legacy_cleaned, note }
 */
function toPublicState(registry, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const safe = registry && typeof registry === 'object' ? registry : newEmptyRegistry()
  const env = opts.env && typeof opts.env === 'object' ? opts.env : {}
  const aiEnvAvailable = Boolean(trimText(env.DEEPSEEK_API_KEY))
  const ocrEnvAvailable = Boolean(
    trimText(env.OCR_VISION_ENDPOINT) && trimText(env.OCR_VISION_MODEL) && trimText(env.OCR_VISION_API_KEY)
  )

  const services = (safe.services || []).map(publicService)
  const apps = MODEL_APPS.map(function (app) {
    const bound = safe.bindings && safe.bindings[app.id] ? safe.bindings[app.id] : null
    const service = bound ? findService(safe, bound.service_id) : null
    const model = service ? findServiceModel(service, bound.model_id) : null
    return {
      id: app.id,
      label: app.label,
      kind: app.kind,
      requires_vision: app.requires_vision,
      description: app.description,
      env_fallback: app.env_fallback,
      env_fallback_available: app.id === 'ocr_vision' ? ocrEnvAvailable : aiEnvAvailable,
      bound: service && model
        ? {
            service_id: service.id,
            service_name: service.name,
            model_id: model.id,
            model_name: model.name,
            supports_vision: model.supports_vision === true
          }
        : null,
      ready: Boolean(service && model) || (app.id === 'ocr_vision' ? ocrEnvAvailable : aiEnvAvailable)
    }
  })

  return {
    services: services,
    providers: publicPresets(),
    apps: apps,
    bindings: Object.assign({}, safe.bindings || {}),
    ocr_mode: normalizeOcrMode(safe.ocr_mode),
    ocr_mode_label: OCR_MODE_LABEL[normalizeOcrMode(safe.ocr_mode)],
    ocr_modes: OCR_MODES.map(function (mode) { return { value: mode, label: OCR_MODE_LABEL[mode] } }),
    env_fallback: {
      ai_text_available: aiEnvAvailable,
      ocr_vision_available: ocrEnvAvailable,
      note: '未绑定模型的应用，在配置了对应环境变量时仍会回退使用环境变量（不写入数据库）。'
    },
    converted: Boolean(opts.converted),
    legacy_cleaned: Boolean(opts.legacy_cleaned),
    updated_at: trimText(safe.updated_at),
    updated_by: trimText(safe.updated_by),
    note:
      trimText(opts.note) ||
      '接口只返回密钥掩码，原文不会下发浏览器；模型只负责取证/转写/整理，不产出最终分数。'
  }
}

module.exports = {
  MODEL_REGISTRY_CONFIG_ID,
  MODEL_REGISTRY_KIND,
  LEGACY_CONFIG_IDS,
  MODEL_APPS,
  OCR_MODES,
  OCR_MODE_LABEL,
  MAX_DISCOVERED_MODELS,
  MAX_SELECTED_MODELS,
  PROVIDER_PRESETS,
  DEFAULT_ENV_ENDPOINT,
  DEFAULT_ENV_MODEL,
  normalizeOcrMode,
  normalizeAppId,
  normalizeSelectedModelIds,
  findProviderPreset,
  publicPresets,
  filterModelsBySelection,
  findApp,
  deriveModelsUrl,
  normalizeDiscoveredModels,
  newEmptyRegistry,
  readRegistry,
  findService,
  findServiceModel,
  publicService,
  validateServiceInput,
  upsertService,
  refreshServiceModels,
  removeService,
  setBindings,
  resolveBoundRuntime,
  resolveAiRuntime,
  resolveOcrRuntime,
  toPublicState
}
