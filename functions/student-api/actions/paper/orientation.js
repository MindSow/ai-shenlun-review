'use strict'

/**
 * functions/student-api/actions/paper/orientation.js
 *
 * 整卷自动定向：视觉判方向 → 转正（自 actions.js 拆出，只搬不改）。
 */

const {
  MAX_LIMIT,
  MAX_PAGE_BYTES,
  MAX_PAPER_PAGES,
  MAX_SUBMISSION_PAGES,
  PAGE_MIME_ALLOWED,
  attachPaperMaterial,
  fail,
  getDb,
  imagingPrompts,
  insertEventBestEffort,
  loadPaperRow,
  logInternalError,
  mergeForStudent,
  ok,
  paperAnchorLib,
  paperAsyncUtil,
  paperAutoAssignLib,
  paperEnvelope,
  paperOrientationLib,
  paperProjection,
  paperQualityLib,
  paperSubmissionLib,
  projectRow,
  queryAllRows,
  queryRowsOrEmpty,
  requireStudent,
  sharedModelVision,
  sharedPageView,
  tableOf,
  tencentOcrLib
} = require('../../kernel')
const { mapWithConcurrency, paperPageDataOf } = require('./context')

/**
 * 读取也可用于方向判断的视觉模型运行时：
 * 优先 app_config.model_registry_config 中 ocr_vision 绑定，其次 OCR_VISION_* 环境变量。
 * 只读服务端配置，密钥绝不下发、不写日志。
 */
async function readOrientationVisionRuntime() {
  try {
    const { db } = await getDb()
    const appConfig = await tableOf('app_config')
    const rows = await queryRowsOrEmpty(
      db.from(appConfig).select('*').eq('id', 'model_registry_config').limit(1),
      'orientation model registry'
    )
    const row = rows.length ? rows[0] : null
    const data = row && row.data && typeof row.data === 'object' ? row.data : null
    if (data && Array.isArray(data.services)) {
      const bindings = data.bindings && typeof data.bindings === 'object' ? data.bindings : {}
      const bound = bindings.ocr_vision && typeof bindings.ocr_vision === 'object' ? bindings.ocr_vision : null
      const service = bound && bound.service_id
        ? data.services.find(function (item) { return item && item.id === bound.service_id })
        : null
      const model = service && Array.isArray(service.models)
        ? service.models.find(function (item) { return item && item.id === bound.model_id })
        : null
      const endpoint = service ? String(service.endpoint || '').trim() : ''
      const apiKey = service ? String(service.api_key || '').trim() : ''
      if (service && model && /^https:\/\//i.test(endpoint) && apiKey) {
        return {
          endpoint: endpoint,
          model: String(model.id || bound.model_id || ''),
          apiKey: apiKey,
          source: 'model_registry'
        }
      }
    }
  } catch (error) {
    logInternalError('orientation registry read', error)
  }
  const endpoint = String(process.env.OCR_VISION_ENDPOINT || '').trim()
  const model = String(process.env.OCR_VISION_MODEL || '').trim()
  const apiKey = String(process.env.OCR_VISION_API_KEY || '').trim()
  if (/^https:\/\//i.test(endpoint) && model && apiKey) {
    return { endpoint: endpoint, model: model, apiKey: apiKey, source: 'env' }
  }
  return null
}

/** 思考开关参数复用共享视觉传输底座的规则（已知服务商才附带） */
function orientationThinkingPatch(runtime) {
  return sharedModelVision.buildThinkingDisabledPatch(runtime && runtime.endpoint, runtime && runtime.model)
}

/**
 * 让视觉模型只看文字朝向：返回 {rotate, confidence, reason}。
 * 传输/超时/错误归一化走共享底座 shared/backend/model/vision.js；
 * 本函数只负责领域提示词与结果解析；失败抛带 code 的错误，由上层明确报错并提示重新上传/配置模型。
 */
async function requestOrientationFromVision(runtime, dataUrl, timeoutMs) {
  const prompt = imagingPrompts.ORIENTATION_PROMPT
  let result
  try {
    result = await sharedModelVision.callVisionJson({
      endpoint: runtime.endpoint,
      apiKey: runtime.apiKey,
      model: runtime.model,
      promptText: prompt.build(),
      dataUrl: dataUrl,
      maxTokens: 300,
      timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : paperOrientationLib.ORIENTATION_VISION_TIMEOUT_MS,
      codes: {
        timeout: 'ORIENTATION_TIMEOUT',
        requestFailed: 'ORIENTATION_REQUEST_FAILED',
        httpError: 'ORIENTATION_HTTP_ERROR',
        badResponse: 'ORIENTATION_BAD_RESPONSE'
      }
    })
  } catch (error) {
    const messages = {
      ORIENTATION_TIMEOUT: '方向检测模型请求超时',
      ORIENTATION_REQUEST_FAILED: '方向检测模型请求失败',
      ORIENTATION_HTTP_ERROR: error && error.message,
      ORIENTATION_BAD_RESPONSE: '方向检测模型返回体不是合法 JSON'
    }
    throw Object.assign(new Error(messages[error && error.code] || '方向检测模型请求失败'), {
      code: (error && error.code) || 'ORIENTATION_REQUEST_FAILED',
      detail: error && error.detail ? error.detail : undefined
    })
  }
  const decision = paperOrientationLib.parseOrientationModelText(result.content)
  if (!decision) {
    throw Object.assign(new Error('方向检测模型未返回可解析的旋转角度'), { code: 'ORIENTATION_BAD_RESPONSE' })
  }
  return decision
}

/**
 * 切分前：逐页判断是否需要旋转；需要则把原图转正、写回 submission_pages，
 * 并把本次提交的切分裁切坐标同步旋转到新方向，再交给 planPageSplits 切分。
 * 校验失败的切分不会触发任何旋转（调用方先做 prePlan）。
 */
async function autoOrientPaperPages(db, pagesTable, events, ctx, pages, rawSplits) {
  const at = new Date().toISOString()
  const runtime = await readOrientationVisionRuntime()
  const pending = pages.filter(function (page) {
    if (!page || page.orientation_checked !== true) return true
    // 历史版本曾按尺寸兜底判定过的页：现在统一由视觉模型重新精确判定
    return page.orientation_source === 'dimension_heuristic'
  })
  if (!pending.length) {
    return { ok: true, pages: pages, splits: rawSplits, report: [], rotatedCount: 0 }
  }
  if (!runtime) {
    return {
      ok: false,
      code: 'AUTO_VISION_NOT_CONFIGURED',
      message: '尚未配置视觉模型（OCR 方案B），无法自动判断图片方向；请管理员在「应用设置」中绑定支持图片输入的视觉模型后重试'
    }
  }

  const visionResults = await mapWithConcurrency(pending, 3, async function (page) {
    try {
      const decision = await requestOrientationFromVision(runtime, String(page.image_data || ''))
      return { vision: decision, error: '' }
    } catch (error) {
      return { vision: null, error: (error && error.code) || 'ORIENTATION_FAILED' }
    }
  })

  // 先在内存里完成全部旋转计算（不写库）；任何一页失败都不产生半旋转状态
  const prepared = []
  for (let i = 0; i < pending.length; i += 1) {
    const page = pending[i]
    const base = paperPageDataOf(page)
    const width = Number(base.width) || 0
    const height = Number(base.height) || 0
    const visionInfo = visionResults[i]
    const vision = visionInfo && visionInfo.vision
    const decision = paperOrientationLib.pickRotationDecision({ vision: vision })
    if (!decision) {
      return {
        ok: false,
        code: 'AUTO_ORIENTATION_UNKNOWN',
        message:
          '视觉模型未能确定该页作答图片的方向（' +
          ((visionInfo && visionInfo.error) || (vision && vision.confidence < 0.55 ? '置信度不足' : '返回结果不可用')) +
          '），请重新拍摄/上传更清晰的照片后重试',
        detail: { page_id: page.id || page.page_id, page_no: Number(base.page_no) || 0 }
      }
    }
    let processed = null
    try {
      processed = paperOrientationLib.rotateAndTrimJpegDataUrl(base.image_data, decision.rotate, {})
    } catch (error) {
      return {
        ok: false,
        code: (error && error.code) || 'AUTO_ROTATE_FAILED',
        message: (error && error.message) || '自动转正/去边作答图片失败，请重新上传该页',
        detail: { page_id: page.id || page.page_id, rotate: decision.rotate }
      }
    }
    const trimmed = Boolean(processed && processed.trimmed)
    const rotatedWidth = processed ? Number(processed.rotatedWidth) || processed.width : width
    const rotatedHeight = processed ? Number(processed.rotatedHeight) || processed.height : height
    const trimPx = processed && processed.trim ? processed.trim : { left: 0, top: 0, right: 0, bottom: 0 }
    const nextWidth = processed ? processed.width : width
    const nextHeight = processed ? processed.height : height
    const noteParts = []
    if (decision.reason) noteParts.push(decision.reason)
    if (trimmed) noteParts.push('已自动去除边缘留白')
    const trimNormalized = trimmed
      ? {
          x: Math.round((trimPx.left / Math.max(1, rotatedWidth)) * 100000) / 100000,
          y: Math.round((trimPx.top / Math.max(1, rotatedHeight)) * 100000) / 100000,
          width: Math.round((nextWidth / Math.max(1, rotatedWidth)) * 100000) / 100000,
          height: Math.round((nextHeight / Math.max(1, rotatedHeight)) * 100000) / 100000
        }
      : null
    const nextData = Object.assign({}, base, {
      image_data: processed ? processed.dataUrl : base.image_data,
      mime: processed ? processed.mime : (base.mime || 'image/jpeg'),
      width: nextWidth || width || 0,
      height: nextHeight || height || 0,
      size: processed ? processed.bytes : base.size,
      original_width: base.original_width !== undefined ? base.original_width : (width || null),
      original_height: base.original_height !== undefined ? base.original_height : (height || null),
      auto_rotate: decision.rotate,
      auto_trim: trimNormalized,
      orientation_checked: true,
      orientation_source: decision.source,
      orientation_confidence: decision.confidence,
      orientation_uncertain: false,
      orientation_note: noteParts.join('；'),
      orientation_checked_at: at,
      auto_rotate_at: decision.rotate !== 0 ? at : (base.auto_rotate_at || null)
    })
    prepared.push({
      page: page,
      data: nextData,
      decision: decision,
      error: '',
      transformed: Boolean(processed && (processed.rotated || trimmed)),
      rotate: decision.rotate,
      rotatedWidth: rotatedWidth,
      rotatedHeight: rotatedHeight,
      trimPx: trimPx
    })
  }

  const transformByPage = {}
  const report = []
  for (let i = 0; i < prepared.length; i += 1) {
    const item = prepared[i]
    const pageId = String(item.page.id || item.page.page_id || '').trim()
    if (!pageId) continue
    const updated = await db
      .from(pagesTable)
      .update({ data: item.data, updated_at: at })
      .eq('id', pageId)
    if (updated.error) {
      logInternalError('auto orient page update', updated.error)
      return {
        ok: false,
        code: 'AUTO_ORIENT_SAVE_FAILED',
        message: '保存自动转正后的作答图片失败，请重试',
        detail: { page_id: pageId }
      }
    }
    // 同步内存中的页面对象，供后续 planPageSplits 使用
    Object.assign(item.page, item.data)
    if (item.transformed) {
      transformByPage[pageId] = {
        rotate: item.rotate,
        rotatedWidth: item.rotatedWidth,
        rotatedHeight: item.rotatedHeight,
        trim: item.trimPx
      }
    }
    report.push({
      page_id: pageId,
      page_no: Number(item.data.page_no) || 0,
      rotate: item.rotate,
      source: item.decision.source,
      confidence: item.decision.confidence,
      uncertain: false,
      note: String(item.data.orientation_note || '')
    })
    if (item.rotate !== 0 || item.transformed) {
      await insertEventBestEffort(db, events, {
        id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
        owner_id: ctx.uid,
        data: {
          submission_id: String(item.data.paper_submission_id || item.data.submission_id || ''),
          page_id: pageId,
          type: 'paper_auto_rotate',
          actor_uid: ctx.uid,
          actor_name: ctx.name,
          actor_source: 'student_http',
          reason: '切分前由视觉模型判断方向并自动处理：旋转 ' + item.rotate + '°、去除边缘留白',
          rotation: item.rotate,
          created_at: at
        },
        created_at: at,
        updated_at: at
      })
    }
  }

  // 裁切区域随图片旋转与自动去边同步换算（仅换算被本次处理过的页，且只改提交里的 crop）
  const splits = (Array.isArray(rawSplits) ? rawSplits : []).map(function (item) {
    const safeItem = item && typeof item === 'object' ? item : {}
    const pid = String(safeItem.page_id || safeItem.pageId || '').trim()
    const change = transformByPage[pid]
    if (!change || safeItem.crop === undefined || safeItem.crop === null) return item
    const transformed = paperOrientationLib.rebaseCropAfterTrimAndRotation(
      safeItem.crop,
      change.rotate,
      change.rotatedWidth,
      change.rotatedHeight,
      change.trim
    )
    if (!transformed) return item
    return Object.assign({}, safeItem, { crop: transformed })
  })

  return {
    ok: true,
    pages: pages,
    splits: splits,
    report: report,
    rotatedCount: report.filter(function (item) { return item.rotate !== 0 }).length
  }
}


module.exports = {
  autoOrientPaperPages,
  orientationThinkingPatch,
  readOrientationVisionRuntime,
  requestOrientationFromVision
}
