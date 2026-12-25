'use strict'


/**
 * 模型/配置/OCR handler 组（薄 handler，自 functions/api/index.js 抽出）：
 * 模型注册表读写与管理员接口（config.model.*）、运行时解析、连通性测试、文本调用底座、
 * 云端 OCR 识别（ocr.recognize）。
 *
 * 纯逻辑（注册表结构/路由/传输/校验）在 shared/backend 与 modules 门面；本模块只编排读写、
 * 审计与错误映射。依赖由入口在加载时注入（DB 原语、鉴权、审计、共享传输），
 * 模块自身不持有连接或密钥。
 */
function createModelHandlers(deps) {
  const {
    AI_MODEL,
    AI_TIMEOUT_MS,
    AppError,
    ROLES,
    appConfigLib,
    asArray,
    asString,
    deleteRowsByIds,
    fail,
    failFromError,
    isPlainObject,
    modelRegistryLib,
    nowIso,
    ok,
    query,
    rdb,
    requireAdmin,
    requireStaffRole,
    sharedModelChat,
    sharedModelPing,
    sharedModelRouting,
    tableOf,
    writeAudit
  } = deps || {}

/* --------------------------- 方案 B：外部定时批处理调度凭证（专用 token） --------------------------- */

/** app_config 单行 id：调度凭证（与 model_registry_config 等同表不同行） */
const PROCESSING_TOKEN_CONFIG_ID = 'paper.processing.token'
const PROCESSING_TOKEN_KIND = 'paper.processing.token'

/** 哈希：HMAC-SHA256(OPEN_SES_APP_SECRET, 'paper-cron|' + token)；secret 缺失时退回 sha256 */
function hashProcessingToken(token) {
  const crypto = require('node:crypto')
  const raw = String(token || '')
  const secret = String(process.env.OPEN_SES_APP_SECRET || '').trim()
  if (secret) return 'hmac:' + crypto.createHmac('sha256', secret).update('paper-cron|' + raw).digest('hex')
  return 'sha256:' + crypto.createHash('sha256').update(raw).digest('hex')
}

/** 生成 32 字节高熵 token（base64url，无需转义） */
function generateProcessingToken() {
  const crypto = require('node:crypto')
  return crypto.randomBytes(32).toString('base64url')
}

async function readProcessingTokenRow() {
  const rows = await query('app_config', function (q) {
    return q.eq('id', PROCESSING_TOKEN_CONFIG_ID).limit(1)
  })
  if (!rows.length) return null
  const row = rows[0]
  const data = isPlainObject(row && row.data) ? row.data : {}
  return {
    id: row.id,
    data: data,
    status: asString(data.status, '') || (data.token_hash ? 'active' : ''),
    token_hash: asString(data.token_hash, ''),
    created_at: asString(data.created_at, ''),
    rotated_at: asString(data.rotated_at, ''),
    disabled_at: asString(data.disabled_at, ''),
    updated_by: asString(data.updated_by, '')
  }
}

async function writeProcessingTokenRow(data) {
  const at = nowIso()
  const result = await rdb()
    .from(tableOf('app_config'))
    .upsert(
      {
        id: PROCESSING_TOKEN_CONFIG_ID,
        owner_id: '__mcp_system__',
        data: data,
        created_at: at,
        updated_at: at
      },
      { onConflict: 'id' }
    )
    .select()
  if (result && result.error) {
    throw new AppError('CONFIG_WRITE_FAILED', '调度凭证保存失败', {
      reason: String(result.error.message || result.error)
    })
  }
}

function processingTokenSummary(row) {
  if (!row || !row.token_hash) return { enabled: false, status: 'none' }
  return {
    enabled: row.status === 'active',
    status: row.status || 'active',
    created_at: row.created_at,
    rotated_at: row.rotated_at,
    disabled_at: row.disabled_at,
    updated_by: row.updated_by
  }
}

/** 读取当前调度凭证状态（仅管理员；只返回摘要，无明文无哈希） */
async function handleConfigProcessingTokenGet() {
  const actor = await requireAdmin()
  const row = await readProcessingTokenRow()
  return ok(
    Object.assign(processingTokenSummary(row), {
      requested_by: actor.uid,
      note:
        '外部定时器 POST /mcp，请求头 Authorization: Bearer <token>，body {"action":"paper.processing.cron","payload":{"wait_ms":25000}}；建议每 60 秒一次。'
    })
  )
}

/** 生成 / 轮换调度凭证（仅管理员）：明文只返回一次，旧凭证立即失效 */
async function handleConfigProcessingTokenRotate() {
  const actor = await requireAdmin()
  const previous = await readProcessingTokenRow()
  const token = generateProcessingToken()
  const tokenHash = hashProcessingToken(token)
  const at = nowIso()
  const data = {
    kind: PROCESSING_TOKEN_KIND,
    token_hash: tokenHash,
    status: 'active',
    created_at: (previous && previous.created_at) || at,
    rotated_at: at,
    disabled_at: '',
    updated_by: actor.uid
  }
  await writeProcessingTokenRow(data)
  await writeAudit(actor, 'config.processing.token.rotate', {
    rotated: Boolean(previous && previous.token_hash),
    previous_status: previous ? previous.status || 'none' : 'none'
  })
  return ok(
    Object.assign(processingTokenSummary({ status: 'active', token_hash: tokenHash, created_at: data.created_at, rotated_at: at, disabled_at: '', updated_by: actor.uid }), {
      token: token,
      rotated: Boolean(previous && previous.token_hash),
      warning: '明文只显示这一次；请立即复制到外部定时器的环境变量，离开本页后无法再次查看。'
    })
  )
}

/** 停用调度凭证（仅管理员）：标记 disabled，paper.processing.cron 立即拒绝 */
async function handleConfigProcessingTokenDisable() {
  const actor = await requireAdmin()
  const previous = await readProcessingTokenRow()
  if (!previous || !previous.token_hash) {
    return ok(Object.assign(processingTokenSummary(null), { note: '尚未生成调度凭证，无需停用。' }))
  }
  const at = nowIso()
  const data = {
    kind: PROCESSING_TOKEN_KIND,
    token_hash: previous.token_hash,
    status: 'disabled',
    created_at: previous.created_at,
    rotated_at: previous.rotated_at,
    disabled_at: at,
    updated_by: actor.uid
  }
  await writeProcessingTokenRow(data)
  await writeAudit(actor, 'config.processing.token.disable', {})
  return ok(
    Object.assign(processingTokenSummary({ status: 'disabled', token_hash: previous.token_hash, created_at: previous.created_at, rotated_at: previous.rotated_at, disabled_at: at, updated_by: actor.uid }), {
      note: '调度凭证已停用；外部定时器再带旧 token 调用会被拒绝（FORBIDDEN）。'
    })
  )
}

async function readConfigRow(configId) {
  const rows = await query('app_config', function (q) {
    return q.eq('id', configId).limit(1)
  })
  return rows.length ? rows[0] : null
}

async function readModelRegistryRow() {
  return readConfigRow(modelRegistryLib.MODEL_REGISTRY_CONFIG_ID)
}

async function saveModelRegistryRow(registry, actor, at) {
  const record = {
    kind: modelRegistryLib.MODEL_REGISTRY_KIND,
    services: registry.services,
    bindings: registry.bindings,
    ocr_mode: registry.ocr_mode,
    updated_by: actor.uid,
    updated_at: at,
    secret: true
  }
  let saved = false
  let errorMessage = ''
  try {
    const result = await rdb()
      .from(tableOf('app_config'))
      .upsert(
        {
          id: modelRegistryLib.MODEL_REGISTRY_CONFIG_ID,
          owner_id: appConfigLib.SYSTEM_OWNER_ID,
          data: record,
          created_at: at,
          updated_at: at
        },
        { onConflict: 'id' }
      )
      .select()
    const rows = asArray(result.data)
    if (result.error) errorMessage = String(result.error.message || result.error)
    else if (rows.length > 0) saved = true
  } catch (error) {
    errorMessage = (error && error.message) || String(error)
  }
  if (!saved) return { ok: false, error: errorMessage, record: record }
  return { ok: true, error: '', record: record }
}

async function purgeLegacyConfigRows(actor) {
  const ids = modelRegistryLib.LEGACY_CONFIG_IDS.slice()
  let rows = []
  try {
    rows = await query('app_config', function (q) {
      return q.in('id', ids)
    })
  } catch (error) {
    return { cleaned: false, ids: [], error: (error && error.message) || String(error) }
  }
  if (!rows.length) return { cleaned: false, ids: [], deleted: 0 }
  const existingIds = rows.map(function (row) { return row.id }).filter(Boolean)
  let deleted = 0
  try {
    deleted = await deleteRowsByIds('app_config', existingIds)
  } catch (error) {
    return { cleaned: false, ids: existingIds, deleted: 0, error: (error && error.message) || String(error) }
  }
  if (deleted > 0) {
    await writeAudit(actor, 'config.legacy.purge', {
      ids: existingIds,
      deleted: deleted,
      kinds: rows.map(function (row) {
        return isPlainObject(row.data) ? asString(row.data.kind, '') : ''
      })
    })
  }
  return { cleaned: deleted > 0, ids: existingIds, deleted: deleted }
}

async function loadModelRegistry(actor, options) {
  const opts = options && typeof options === 'object' ? options : {}
  let legacy = { cleaned: false, ids: [], deleted: 0 }
  if (opts.cleanupLegacy !== false && actor) {
    legacy = await purgeLegacyConfigRows(actor)
  }
  const row = await readModelRegistryRow().catch(function () {
    return null
  })
  let registry = modelRegistryLib.newEmptyRegistry()
  let converted = false
  if (row) {
    const read = modelRegistryLib.readRegistry(row)
    registry = read.registry
    converted = read.converted
    if (converted && actor) {
      const at = nowIso()
      registry.updated_at = registry.updated_at || at
      const saved = await saveModelRegistryRow(registry, actor, at)
      if (saved.ok) {
        await writeAudit(actor, 'config.model.convert', {
          from: 'legacy_flat_models',
          service_count: registry.services.length
        })
      }
    }
  }
  return { registry: registry, converted: converted, legacy: legacy }
}

function modelPublicState(registry, extras) {
  return modelRegistryLib.toPublicState(registry || modelRegistryLib.newEmptyRegistry(), Object.assign(
    { env: process.env },
    extras || {}
  ))
}

async function resolveAiRuntime(appId) {
  let registry = modelRegistryLib.newEmptyRegistry()
  const row = await readModelRegistryRow().catch(function () {
    return null
  })
  if (row) {
    registry = modelRegistryLib.readRegistry(row).registry
  }
  // 纯决策（绑定解析 + ai_report 回退）在共享路由 shared/backend/model/routing.js；本函数只读注册表与映射错误
  const resolved = sharedModelRouting.pickAiRuntime(registry, appId, process.env)
  if (!resolved.ok) {
    throw new AppError(resolved.code, resolved.message, resolved.detail)
  }
  return resolved.runtime
}

async function readOcrRuntimeSettings() {
  let registry = modelRegistryLib.newEmptyRegistry()
  const row = await readModelRegistryRow().catch(function () {
    return null
  })
  if (row) {
    registry = modelRegistryLib.readRegistry(row).registry
  }
  return modelRegistryLib.resolveOcrRuntime(registry, process.env)
}

async function discoverServiceModels(service, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const url = asString(service && service.models_url, '').trim() ||
    modelRegistryLib.deriveModelsUrl(asString(service && service.endpoint, ''))
  const apiKey = asString(service && service.api_key, '').trim()
  if (!url) {
    const error = new Error('缺少模型列表地址（模型列表地址留空时需能从接口地址推导出 /models）')
    error.code = 'MODEL_LIST_URL_INVALID'
    throw error
  }
  if (!apiKey) {
    const error = new Error('缺少 API Key，无法拉取模型列表')
    error.code = 'MODEL_KEY_REQUIRED'
    throw error
  }
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Math.min(Math.floor(Number(opts.timeoutMs)), 30000) : 15000
  const controller = new AbortController()
  const timer = setTimeout(function () {
    controller.abort()
  }, timeoutMs)
  const startedAt = Date.now()
  let response
  let rawText = ''
  try {
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          authorization: 'Bearer ' + apiKey,
          accept: 'application/json'
        },
        signal: controller.signal
      })
      rawText = await response.text()
    } catch (error) {
      const aborted = error && error.name === 'AbortError'
      const failure = new Error(aborted ? '拉取模型列表超时' : '无法连接到模型列表接口')
      failure.code = aborted ? 'MODEL_DISCOVERY_TIMEOUT' : 'MODEL_DISCOVERY_REQUEST_FAILED'
      failure.detail = { url: url, message: (error && error.message) || String(error) }
      throw failure
    }
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    const failure = new Error('模型列表接口返回非 2xx（HTTP ' + response.status + '）')
    failure.code = 'MODEL_DISCOVERY_HTTP_ERROR'
    failure.detail = { url: url, status: response.status, body: rawText.slice(0, 400), elapsed_ms: Date.now() - startedAt }
    throw failure
  }
  let parsed = null
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    const failure = new Error('模型列表接口返回体不是合法 JSON（请确认模型列表地址是 OpenAI 兼容的 /models 接口）')
    failure.code = 'MODEL_DISCOVERY_BAD_RESPONSE'
    failure.detail = { url: url, body: rawText.slice(0, 400) }
    throw failure
  }
  const normalized = modelRegistryLib.normalizeDiscoveredModels(parsed, {
    assume_vision: service && service.assume_vision === true
  })
  if (!normalized.ok) {
    const failure = new Error(normalized.message)
    failure.code = normalized.code
    failure.detail = { url: url, keys: parsed && typeof parsed === 'object' ? Object.keys(parsed).slice(0, 12) : [] }
    throw failure
  }
  if (!normalized.models.length) {
    const failure = new Error('模型列表为空：接口没有返回任何可用模型，请核对 API Key 权限或模型列表地址')
    failure.code = 'MODEL_DISCOVERY_EMPTY'
    failure.detail = { url: url }
    throw failure
  }
  return { models: normalized.models, models_url: url, elapsed_ms: Date.now() - startedAt }
}

async function pingTextModel(target, options) {
  const opts = options && typeof options === 'object' ? options : {}
  // 传输（超时/状态码/非法 JSON/choices 校验/内容提取）在共享模块 shared/backend/model/ping.js
  return sharedModelPing.pingText({
    endpoint: asString(target && target.endpoint, '').trim(),
    model: asString(target && target.model, '').trim(),
    apiKey: asString(target && target.api_key, '').trim(),
    timeoutMs: opts.timeoutMs
  })
}

async function callAiJson(prompt, options) {
  const opts = options || {}
  // 应用绑定：AI 初批显式传 app='ai_grade'；试卷整理/清洗（compose/rubric/standardize）默认 paper_authoring
  const appId = modelRegistryLib.normalizeAppId(opts.app) || 'paper_authoring'
  const runtime = await resolveAiRuntime(appId)
  const apiKey = runtime.apiKey
  const model = asString(opts.model, '').trim() || runtime.model || AI_MODEL
  const maxTokens =
    Number.isFinite(Number(opts.maxTokens)) && Number(opts.maxTokens) > 0
      ? Math.floor(Number(opts.maxTokens))
      : 4000
  const timeoutMs =
    Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
      ? Math.floor(Number(opts.timeoutMs))
      : AI_TIMEOUT_MS

  // 传输层（超时/响应解析/错误归一化/内容提取）在共享底座，本函数只负责解析应用绑定与错误映射
  try {
    return await sharedModelChat.callChatCompletion({
      endpoint: runtime.endpoint,
      apiKey: apiKey,
      model: model,
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user }
      ],
      responseFormat: { type: 'json_object' },
      temperature: 0,
      maxTokens: maxTokens,
      timeoutMs: timeoutMs
    })
  } catch (error) {
    if (error && error.code) {
      throw new AppError(
        error.code,
        error.message || 'AI 调用失败',
        Object.assign(
          { app: appId, app_label: runtime.app_label || appId, model: model },
          error.detail && typeof error.detail === 'object' ? error.detail : {}
        )
      )
    }
    throw error
  }
}

async function callGradingModel(prompt) {
  return callAiJson(prompt, { maxTokens: 5000, timeoutMs: AI_TIMEOUT_MS, app: 'ai_grade' })
}

async function callGradingModelWithBudget(prompt, maxTokens, timeoutMs) {
  const budget = {
    maxTokens: Number(maxTokens) > 0 ? Math.floor(Number(maxTokens)) : 8000,
    timeoutMs: Number(timeoutMs) > 0 ? Math.floor(Number(timeoutMs)) : AI_TIMEOUT_MS,
    app: 'ai_grade'
  }
  return callAiJson(prompt, budget)
}

async function handleConfigModelGet() {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  return ok(
    modelPublicState(loaded.registry, {
      converted: loaded.converted,
      legacy_cleaned: loaded.legacy.cleaned,
      note:
        loaded.legacy.cleaned || loaded.converted
          ? '旧版 AI 密钥 / OCR 设置已清空' +
            (loaded.converted ? '，旧模型配置已转换为「服务 + 模型列表」结构' : '') +
            '；请在下方重新录入模型 API 并绑定应用。'
          : undefined
    })
  )
}

async function handleConfigModelSave(payload) {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  const id = asString(payload && payload.id, '').trim()
  const existing = id ? modelRegistryLib.findService(loaded.registry, id) : null
  if (id && !existing) {
    return fail('MODEL_SERVICE_NOT_FOUND', '要编辑的模型 API 服务不存在，请刷新后重试', { service_id: id })
  }

  const input = {
    name: asString(payload && payload.name, ''),
    provider: asString(payload && payload.provider, ''),
    endpoint: asString(payload && payload.endpoint, ''),
    models_url: asString(payload && payload.models_url, ''),
    api_key: asString(payload && payload.api_key, ''),
    note: asString(payload && payload.note, ''),
    assume_vision: Boolean(payload && payload.assume_vision === true),
    provider_preset: asString(payload && payload.provider_preset, ''),
    // 先选模型再保存：只保留勾选的模型（未勾选的不落库、不能绑定）；自定义服务留空=保留全部
    selected_model_ids: payload && payload.selected_model_ids
  }
  const checked = modelRegistryLib.validateServiceInput(input, existing)
  if (!checked.ok) return fail(checked.code, checked.message)

  const probe = {
    endpoint: checked.value.endpoint,
    models_url: checked.value.models_url,
    api_key: checked.value.api_key,
    assume_vision: checked.value.assume_vision
  }
  const skipDiscovery = Boolean(payload && payload.skip_discovery === true)
  let discovered = null
  let discoveryError = null
  try {
    discovered = await discoverServiceModels(probe, { timeoutMs: 15000 })
  } catch (error) {
    discoveryError = error
  }
  if (!discovered && !skipDiscovery) {
    const message = (discoveryError && discoveryError.message) || '未能拉取模型列表'
    return fail((discoveryError && discoveryError.code) || 'MODEL_DISCOVERY_FAILED', message, Object.assign(
      { models_url: probe.models_url },
      discoveryError && discoveryError.detail ? discoveryError.detail : {}
    ))
  }

  const at = nowIso()
  const result = modelRegistryLib.upsertService(loaded.registry, input, {
    id: id,
    models: discovered ? discovered.models : existing ? existing.models : [],
    modelsSource: discovered ? 'discovered' : 'skipped',
    discoveredAt: discovered ? at : existing ? existing.models_discovered_at : '',
    adminUid: actor.uid,
    at: at
  })
  if (!result.ok) return fail(result.code, result.message, result.detail)

  const saved = await saveModelRegistryRow(result.registry, actor, at)
  if (!saved.ok) {
    return fail('CONFIG_WRITE_FAILED', '模型 API 服务保存失败', {
      reason: saved.error,
      hint: '写入未返回行，通常是行级安全策略拦截或数据库不可用，请重试并查看服务端日志。'
    })
  }

  await writeAudit(actor, 'config.model.service.save', {
    service_id: result.service.id,
    created: result.created,
    name: result.service.name,
    provider: result.service.provider,
    endpoint: result.service.endpoint,
    models_url: result.service.models_url,
    provider_preset: result.service.provider_preset,
    selected_model_ids: result.service.selected_model_ids.slice(),
    discovered_model_count: discovered && Array.isArray(discovered.models) ? discovered.models.length : null,
    model_count: result.service.models.length,
    masked: result.service.masked,
    key_provided: Boolean(asString(payload && payload.api_key, '').trim()),
    skipped_discovery: !discovered,
    cleared_apps: result.cleared_apps.slice()
  })

  return ok(
    Object.assign(
      modelPublicState(result.registry, {
        legacy_cleaned: loaded.legacy.cleaned,
        note:
          (discovered
            ? '模型 API 服务已保存：接口共返回 ' +
              discovered.models.length +
              ' 个模型，已按勾选保留 ' +
              result.service.models.length +
              ' 个（' +
              result.service.models.map(function (model) { return model.id }).join('、') +
              '）；未勾选的模型不保存、不能在应用中绑定。密钥仅保存服务端，页面只显示掩码。'
            : '模型 API 服务已保存，但未拉取模型列表（' + ((discoveryError && discoveryError.message) || '已跳过') + '），绑定前请点「刷新模型」。') +
          (result.cleared_apps.length ? ' 因保留模型变化已解除绑定：' + result.cleared_apps.join('、') + '。' : '')
      }),
      {
        saved_service_id: result.service.id,
        created: result.created,
        model_count: result.service.models.length,
        cleared_apps: result.cleared_apps.slice(),
        warning: checked.warning || ''
      }
    )
  )
}

async function handleConfigModelRefresh(payload) {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  const serviceId = asString(payload && payload.service_id, '').trim()
  const service = modelRegistryLib.findService(loaded.registry, serviceId)
  if (!service) {
    return fail('MODEL_SERVICE_NOT_FOUND', '模型 API 服务不存在，请刷新后重试', { service_id: serviceId })
  }
  let discovered = null
  try {
    discovered = await discoverServiceModels(service, { timeoutMs: 15000 })
  } catch (error) {
    await writeAudit(actor, 'config.model.refresh', {
      service_id: serviceId,
      ok: false,
      code: (error && error.code) || 'MODEL_DISCOVERY_FAILED'
    })
    return failFromError(error, 'MODEL_DISCOVERY_FAILED', '刷新模型列表失败')
  }
  const at = nowIso()
  const result = modelRegistryLib.refreshServiceModels(loaded.registry, serviceId, {
    models: discovered.models,
    discoveredAt: at,
    adminUid: actor.uid,
    at: at
  })
  if (!result.ok) return fail(result.code, result.message, result.detail)
  const saved = await saveModelRegistryRow(result.registry, actor, at)
  if (!saved.ok) {
    return fail('CONFIG_WRITE_FAILED', '刷新模型列表保存失败', { reason: saved.error })
  }
  await writeAudit(actor, 'config.model.refresh', {
    service_id: serviceId,
    ok: true,
    discovered_model_count: discovered.models.length,
    model_count: result.service.models.length,
    selected_model_ids: result.service.selected_model_ids.slice(),
    cleared_apps: result.cleared_apps.slice()
  })
  return ok(
    Object.assign(modelPublicState(result.registry, {}), {
      service_id: serviceId,
      model_count: result.service.models.length,
      cleared_apps: result.cleared_apps.slice(),
      missing_selected: (result.missing_selected || []).slice(),
      note:
        '已刷新模型列表：接口共返回 ' +
        discovered.models.length +
        ' 个模型，按勾选保留 ' +
        result.service.models.length +
        ' 个（' +
        result.service.models.map(function (model) { return model.id }).join('、') +
        '）' +
        (result.missing_selected && result.missing_selected.length
          ? '；勾选的模型已不在接口返回中：' + result.missing_selected.join('、')
          : '') +
        (result.cleared_apps.length ? '；已解除失效绑定：' + result.cleared_apps.join('、') : '') + '。'
    })
  )
}

async function handleConfigModelRemove(payload) {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  const serviceId = asString(payload && payload.service_id, '').trim()
  if (!serviceId) return fail('BAD_ARGUMENT', '缺少要删除的服务 id（service_id）')
  const at = nowIso()
  const result = modelRegistryLib.removeService(loaded.registry, serviceId, { adminUid: actor.uid, at: at })
  if (!result.ok) return fail(result.code, result.message, result.detail)
  const saved = await saveModelRegistryRow(result.registry, actor, at)
  if (!saved.ok) {
    return fail('CONFIG_WRITE_FAILED', '删除模型 API 服务失败', { reason: saved.error })
  }
  await writeAudit(actor, 'config.model.remove', {
    service_id: serviceId,
    name: result.removed.name,
    masked: result.removed.masked,
    cleared_apps: result.cleared_apps.slice()
  })
  return ok(
    Object.assign(modelPublicState(result.registry, {}), {
      removed_service_id: serviceId,
      cleared_apps: result.cleared_apps.slice(),
      note:
        '模型 API 服务已删除' +
        (result.cleared_apps.length ? '；已解除绑定：' + result.cleared_apps.join('、') : '') + '。'
    })
  )
}

async function handleConfigModelBind(payload) {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  const patch = payload && isPlainObject(payload.bindings) ? payload.bindings : {}
  const hasOcrMode = Boolean(payload && payload.ocr_mode !== undefined && payload.ocr_mode !== null)
  const at = nowIso()
  const result = modelRegistryLib.setBindings(loaded.registry, patch, {
    ocrMode: hasOcrMode ? payload.ocr_mode : undefined,
    adminUid: actor.uid,
    at: at
  })
  if (!result.ok) return fail(result.code, result.message, result.detail)
  const saved = await saveModelRegistryRow(result.registry, actor, at)
  if (!saved.ok) {
    return fail('CONFIG_WRITE_FAILED', '应用绑定保存失败', { reason: saved.error })
  }
  await writeAudit(actor, 'config.model.bind', {
    bindings: Object.assign({}, result.registry.bindings),
    ocr_mode: result.registry.ocr_mode,
    changed_apps: result.changed.slice()
  })
  return ok(
    Object.assign(modelPublicState(result.registry, {}), {
      changed_apps: result.changed.slice(),
      note: '应用绑定已保存；下一次调用对应应用即按所选服务与模型执行。'
    })
  )
}

async function handleConfigModelTest(payload) {
  const actor = await requireAdmin()
  const loaded = await loadModelRegistry(actor)
  const serviceId = asString(payload && payload.service_id, '').trim()
  const modelId = asString(payload && payload.model_id, '').trim()
  if (!serviceId || !modelId) return fail('BAD_ARGUMENT', '缺少 service_id 或 model_id')
  const service = modelRegistryLib.findService(loaded.registry, serviceId)
  if (!service) {
    return fail('MODEL_SERVICE_NOT_FOUND', '模型 API 服务不存在，请刷新后重试', { service_id: serviceId })
  }
  const model = modelRegistryLib.findServiceModel(service, modelId)
  if (!model) {
    return fail('MODEL_NOT_IN_SERVICE', '该模型不在服务已拉取的模型列表中，请先刷新模型列表', {
      service_id: serviceId,
      model_id: modelId
    })
  }

  const startedAt = Date.now()
  let outcome = null
  try {
    if (model.supports_vision) {
      const { pingVision } = require('../lib/ocr/vision')
      outcome = await pingVision(
        { endpoint: service.endpoint, model: model.id, apiKey: service.api_key },
        { timeoutMs: 30000 }
      )
    } else {
      outcome = await pingTextModel(
        { endpoint: service.endpoint, model: model.id, api_key: service.api_key },
        { timeoutMs: 30000 }
      )
    }
  } catch (error) {
    const elapsedMs = Date.now() - startedAt
    const code = (error && error.code) || 'MODEL_TEST_FAILED'
    await writeAudit(actor, 'config.model.test', {
      service_id: serviceId,
      model_id: modelId,
      ok: false,
      code: code,
      elapsed_ms: elapsedMs
    })
    return fail(code, (error && error.message) || '模型连通性测试失败', error && error.detail ? error.detail : {
      service_id: serviceId,
      model_id: modelId,
      endpoint: service.endpoint,
      elapsed_ms: elapsedMs
    })
  }

  const elapsedMs = Date.now() - startedAt
  await writeAudit(actor, 'config.model.test', {
    service_id: serviceId,
    model_id: modelId,
    ok: true,
    status: (outcome && outcome.status) || 0,
    elapsed_ms: elapsedMs
  })
  return ok({
    ok: true,
    service_id: serviceId,
    service_name: service.name,
    model_id: modelId,
    model_name: model.name,
    masked: service.masked,
    endpoint: service.endpoint,
    supports_vision: Boolean(model.supports_vision),
    status: (outcome && outcome.status) || 0,
    elapsed_ms: elapsedMs,
    reply: asString(outcome && outcome.reply, '').slice(0, 80),
    note:
      '已实际请求模型接口（' +
      (model.supports_vision ? '携带测试图片，验证图片输入' : '极短文本对话，不消耗推理额度') +
      '）。'
  })
}

/* --------------------------- 腾讯云 OCR 题号锚点配置（路线1 开关） --------------------------- */

/** app_config 行 id（与 student-api anchorProbe.js 读取同口径） */
const OCR_ANCHOR_CONFIG_ID = 'ocr_tencent_config'
const OCR_ANCHOR_MODES = ['off', 'shadow', 'commit']
const OCR_ANCHOR_ENGINES = ['GeneralHandwritingOCR', 'GeneralAccurateOCR']

async function readOcrAnchorRow() {
  const rows = await query('app_config', function (q) {
    return q.eq('id', OCR_ANCHOR_CONFIG_ID).limit(1)
  })
  return rows.length ? rows[0] : null
}

function ocrAnchorPublicState(row, envFallback) {
  const d = row && isPlainObject(row.data) ? row.data : {}
  const secretId = asString(d.secret_id, '') || asString(d.secretId, '')
  const secretKey = asString(d.secret_key, '') || asString(d.secretKey, '')
  const envId = asString(envFallback && envFallback.secretId, '')
  const envKey = asString(envFallback && envFallback.secretKey, '')
  const mode = asString(d.mode, '').toLowerCase()
  return {
    configured: Boolean(secretId && secretKey) || Boolean(envId && envKey),
    source: secretId && secretKey ? 'app_config' : envId || envKey ? 'env' : 'none',
    mode: OCR_ANCHOR_MODES.indexOf(mode) >= 0 ? mode : 'off',
    engine: asString(d.engine, '').trim() || 'GeneralHandwritingOCR',
    region: asString(d.region, '').trim() || 'ap-guangzhou',
    sample_rate: Number.isFinite(Number(d.sample_rate)) ? Number(d.sample_rate) : 1,
    timeout_ms: Number.isFinite(Number(d.timeout_ms)) ? Number(d.timeout_ms) : 12000,
    diff_tol_ratio: Number.isFinite(Number(d.diff_tol_ratio)) ? Number(d.diff_tol_ratio) : 0.02,
    secret_id_masked: secretId ? String(secretId).slice(0, 4) + '...' + String(secretId).slice(-4) : '',
    secret_key_masked: secretKey ? appConfigLib.maskApiKey(secretKey) : '',
    updated_at: asString(d.updated_at, ''),
    updated_by: asString(d.updated_by, ''),
    env: { secret_id: Boolean(envId), secret_key: Boolean(envKey) }
  }
}

/** 读取腾讯云 OCR 题号锚点配置（仅管理员；密钥只返回掩码） */
async function handleConfigOcrAnchorGet() {
  const actor = await requireAdmin()
  const row = await readOcrAnchorRow()
  const envFallback = {
    secretId: String(process.env.TENCENT_OCR_SECRET_ID || '').trim(),
    secretKey: String(process.env.TENCENT_OCR_SECRET_KEY || '').trim()
  }
  return ok(
    Object.assign(ocrAnchorPublicState(row, envFallback), {
      requested_by: actor.uid,
      note:
        'mode 默认 off（不调用、不产生费用）；shadow 只记录锚点与视觉 crop 的偏差，不改切分；commit 时探针 PASS 才用锚点切分替换视觉 crop。建议先 shadow 跑满阈值再切 commit。'
    })
  )
}

/** 保存腾讯云 OCR 题号锚点配置（仅管理员）。secret_id / secret_key 留空表示沿用已保存值 */
async function handleConfigOcrAnchorSave(payload) {
  const actor = await requireAdmin()
  const prev = await readOcrAnchorRow()
  const prevData = prev && isPlainObject(prev.data) ? prev.data : {}
  const d = payload && typeof payload === 'object' ? payload : {}

  const modeRaw = d.mode === undefined || d.mode === null ? (prevData.mode || 'off') : String(d.mode).trim().toLowerCase()
  if (OCR_ANCHOR_MODES.indexOf(modeRaw) < 0) {
    return fail('BAD_ARGUMENT', 'mode 只能是 off / shadow / commit')
  }
  const engineRaw = d.engine === undefined || d.engine === null ? (prevData.engine || 'GeneralHandwritingOCR') : String(d.engine).trim()
  if (OCR_ANCHOR_ENGINES.indexOf(engineRaw) < 0) {
    return fail('BAD_ARGUMENT', 'engine 只能是 GeneralHandwritingOCR / GeneralAccurateOCR')
  }

  const secretIdIn = asString(d.secret_id, '').trim()
  const secretKeyIn = asString(d.secret_key, '').trim()
  const clearSecret = d.clear_secret === true
  const envSecretId = String(process.env.TENCENT_OCR_SECRET_ID || '').trim()
  const envSecretKey = String(process.env.TENCENT_OCR_SECRET_KEY || '').trim()
  // 环境变量已配密钥且表单未覆盖：可只改 mode/engine，不强制重填
  const envReady = Boolean(envSecretId && envSecretKey)
  const nextSecretId = clearSecret ? '' : secretIdIn || asString(prevData.secret_id || prevData.secretId, '')
  const nextSecretKey = clearSecret ? '' : secretKeyIn || asString(prevData.secret_key || prevData.secretKey, '')
  if (modeRaw !== 'off' && !envReady && !(nextSecretId && nextSecretKey)) {
    return fail('TENCENT_OCR_NOT_CONFIGURED', '开启 shadow/commit 前需要先填写腾讯云 OCR 的 SecretId 与 SecretKey（或配置环境变量 TENCENT_OCR_*）')
  }
  if (!clearSecret && (secretIdIn || secretKeyIn) && (secretIdIn.length > 128 || secretKeyIn.length > 128)) {
    return fail('BAD_ARGUMENT', 'SecretId / SecretKey 过长')
  }

  const at = nowIso()
  const data = {
    kind: 'ocr_tencent_config',
    mode: modeRaw,
    engine: engineRaw,
    region: asString(d.region === undefined || d.region === null ? prevData.region || 'ap-guangzhou' : d.region, '') || 'ap-guangzhou',
    sample_rate: (function () {
      const v = d.sample_rate === undefined || d.sample_rate === null ? Number(prevData.sample_rate) : Number(d.sample_rate)
      return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1
    })(),
    timeout_ms: (function () {
      const v = d.timeout_ms === undefined || d.timeout_ms === null ? Number(prevData.timeout_ms) : Number(d.timeout_ms)
      return Number.isFinite(v) ? Math.min(20000, Math.max(1000, v)) : 12000
    })(),
    diff_tol_ratio: (function () {
      const v = d.diff_tol_ratio === undefined || d.diff_tol_ratio === null ? Number(prevData.diff_tol_ratio) : Number(d.diff_tol_ratio)
      return Number.isFinite(v) && v > 0 ? v : 0.02
    })(),
    secret_id: nextSecretId,
    secret_key: nextSecretKey,
    updated_at: at,
    updated_by: actor.uid
  }
  await rdb()
    .from(tableOf('app_config'))
    .upsert(
      {
        id: OCR_ANCHOR_CONFIG_ID,
        owner_id: '__mcp_system__',
        data: data,
        created_at: at,
        updated_at: at
      },
      { onConflict: 'id' }
    )
    .select()
  await writeAudit(actor, 'config.ocr.anchor.save', {
    mode: modeRaw,
    engine: engineRaw,
    region: data.region,
    sample_rate: data.sample_rate,
    timeout_ms: data.timeout_ms,
    diff_tol_ratio: data.diff_tol_ratio,
    secret_cleared: clearSecret,
    secret_updated: Boolean(secretIdIn || secretKeyIn),
    secret_source: nextSecretId && nextSecretKey ? 'app_config' : envReady ? 'env' : 'none'
  })
  return ok(
    Object.assign(ocrAnchorPublicState({ data: data }, { secretId: envSecretId, secretKey: envSecretKey }), {
      note:
        modeRaw === 'off'
          ? '已关闭腾讯云 OCR 题号锚点（不调用、不产生费用）。'
          : '已保存；下次后台处理该页时生效（每页 1 次调用）。shadow 不会改切分结果。'
    })
  )
}

async function handleOcrRecognize(payload) {
  const auth = await requireStaffRole([ROLES.ADMIN, ROLES.TEACHER])
  const actor = auth.actor
  const ocrLib = require('../lib/ocr')

  const images = asArray(payload.images).filter(function (item) {
    return typeof item === 'string' && item.trim()
  })
  if (!images.length) return fail('BAD_ARGUMENT', '缺少 images（图片 data URL 列表）')
  const purposeRaw = asString(payload.purpose, '').trim()
  const purpose = ocrLib.OCR_PURPOSES.indexOf(purposeRaw) >= 0 ? purposeRaw : 'general'

  const settings = await readOcrRuntimeSettings()

  try {
    const result = await ocrLib.recognizeImages(images, {
      purpose: purpose,
      settings: settings,
      timeoutMs: 52000
    })
    return ok({
      purpose: purpose,
      text: result.text,
      pages: result.pages,
      provider: result.provider,
      warnings: result.warnings,
      elapsed_ms: result.elapsed_ms,
      requested_by: actor.uid
    })
  } catch (error) {
    if (error && error.code) {
      return fail(error.code, error.message || '云端 OCR 识别失败', error.detail || undefined)
    }
    throw error
  }
}

  return {
    readConfigRow,
    readModelRegistryRow,
    saveModelRegistryRow,
    purgeLegacyConfigRows,
    loadModelRegistry,
    modelPublicState,
    resolveAiRuntime,
    readOcrRuntimeSettings,
    discoverServiceModels,
    pingTextModel,
    callAiJson,
    callGradingModel,
    callGradingModelWithBudget,
    handleConfigModelGet,
    handleConfigModelSave,
    handleConfigModelRefresh,
    handleConfigModelRemove,
    handleConfigModelBind,
    handleConfigModelTest,
    handleOcrRecognize,
    handleConfigProcessingTokenGet,
    handleConfigProcessingTokenRotate,
    handleConfigProcessingTokenDisable,
    handleConfigOcrAnchorGet,
    handleConfigOcrAnchorSave
  }
}

module.exports = { createModelHandlers }
