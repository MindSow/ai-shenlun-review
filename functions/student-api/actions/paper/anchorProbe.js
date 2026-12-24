'use strict'

/**
 * functions/student-api/actions/paper/anchorProbe.js
 *
 * 腾讯云 OCR 题号锚点探针（shadow/commit）（自 actions.js 拆出，只搬不改）。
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

/**
 * 腾讯云 OCR 题号锚点（路线1）运行时配置：
 * 优先 app_config.ocr_tencent_config，其次 TENCENT_OCR_* 环境变量。
 * mode 默认 off（不调用、不产生费用）：shadow=只记录锚点与视觉 crop 的偏差，不改切分结果；
 * commit=探针 PASS 时用锚点切分替换视觉 crop。密钥只在服务端内存中使用，不写日志、不下发前端。
 */
async function readTencentAnchorRuntime() {
  let cfg = null
  try {
    const { db } = await getDb()
    const appConfig = await tableOf('app_config')
    const rows = await queryRowsOrEmpty(
      db.from(appConfig).select('*').eq('id', 'ocr_tencent_config').limit(1),
      'tencent ocr config'
    )
    const row = rows.length ? rows[0] : null
    cfg = row && row.data && typeof row.data === 'object' ? row.data : null
  } catch (error) {
    logInternalError('tencent ocr config read', error)
  }
  const pick = function (keys, envKey) {
    if (cfg) {
      for (let i = 0; i < keys.length; i += 1) {
        const value = cfg[keys[i]]
        if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim()
      }
    }
    return String(process.env[envKey] || '').trim()
  }
  const secretId = pick(['secret_id', 'secretId'], 'TENCENT_OCR_SECRET_ID')
  const secretKey = pick(['secret_key', 'secretKey'], 'TENCENT_OCR_SECRET_KEY')
  const region = pick(['region'], 'TENCENT_OCR_REGION') || 'ap-guangzhou'
  const rawMode = pick(['mode'], 'TENCENT_OCR_MODE').toLowerCase()
  const mode = rawMode === 'shadow' || rawMode === 'commit' ? rawMode : 'off'
  const engine = pick(['engine'], 'TENCENT_OCR_ENGINE') === 'GeneralAccurateOCR' ? 'GeneralAccurateOCR' : 'GeneralHandwritingOCR'
  const rawSample = Number(pick(['sample_rate', 'sampleRate'], 'TENCENT_OCR_SAMPLE_RATE'))
  const sampleRate = Number.isFinite(rawSample) ? Math.min(1, Math.max(0, rawSample)) : 1
  const rawTimeout = Number(pick(['timeout_ms', 'timeoutMs'], 'TENCENT_OCR_TIMEOUT_MS'))
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 1000 ? Math.min(rawTimeout, 20000) : 12000
  const rawTol = Number(pick(['diff_tol_ratio', 'diffTolRatio'], 'TENCENT_OCR_DIFF_TOL'))
  const diffTolRatio = Number.isFinite(rawTol) && rawTol > 0 ? rawTol : 0.02
  if (mode === 'off' || !secretId || !secretKey) {
    return { mode: 'off', configured: Boolean(secretId && secretKey), engine: engine, sampleRate: 0, region: region, timeoutMs: timeoutMs }
  }
  return {
    mode: mode,
    configured: true,
    engine: engine,
    secretId: secretId,
    secretKey: secretKey,
    region: region,
    sampleRate: sampleRate,
    timeoutMs: timeoutMs,
    diffTolRatio: diffTolRatio,
    source: cfg && (cfg.secret_id || cfg.secretId) ? 'app_config' : 'env'
  }
}

/** 影子抽样：按 pageId 稳定哈希，同一页每次结论一致（便于复现与对账） */
function stableSample(id, rate) {
  const p = Number(rate)
  if (!Number.isFinite(p)) return true
  if (p >= 1) return true
  if (p <= 0) return false
  const text = String(id || '')
  let hash = 0
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 1000003
  return hash % 1000 < Math.round(p * 1000)
}

/**
 * 对已转正的最终页跑一次腾讯云 OCR 题号锚点探针（每页 1 次调用）。
 * 返回可直接落库的审计对象：verdict / anchors / cuts / gates / items / 与视觉 crop 的 diff。
 * 任何失败都只影响本条审计，不阻断视觉链路（由调用方 catch）。
 */
async function runTencentAnchorProbe(runtime, dataUrl, pageMeta, questions) {
  const startedAt = Date.now()
  const meta = pageMeta && typeof pageMeta === 'object' ? pageMeta : {}
  const base64 = tencentOcrLib.extractBase64(dataUrl)
  if (!base64) {
    return {
      mode: runtime.mode,
      algo_version: paperAnchorLib.ANCHOR_ALGO_VERSION,
      engine: runtime.engine,
      verdict: 'ERROR',
      error: 'OCR_TENCENT_NO_IMAGE',
      at: new Date().toISOString()
    }
  }
  const callOptions = {
    imageBase64: base64,
    secretId: runtime.secretId,
    secretKey: runtime.secretKey,
    region: runtime.region,
    timeoutMs: runtime.timeoutMs
  }
  const response = runtime.engine === 'GeneralAccurateOCR'
    ? await tencentOcrLib.recognizeAccurate(callOptions)
    : await tencentOcrLib.recognizeHandwriting(callOptions)
  const detections = Array.isArray(response.TextDetections) ? response.TextDetections : []
  const probe = paperAnchorLib.probePage({
    detections: detections,
    pageWidth: Number(meta.pageWidth) || 0,
    pageHeight: Number(meta.pageHeight) || 0,
    angle: response.Angle !== undefined ? response.Angle : response.Angel
  })
  // 题号文本 → question_id：复用视觉归属同一套匹配，保证锚点结果可直接进 planAutoAssignments
  const commitItems = []
  const unmatched = []
  probe.items.forEach(function (item) {
    const qid = paperAutoAssignLib.matchQuestionLabel(item.label, questions)
    if (qid) commitItems.push({ label: qid, crop: item.crop, question_no: item.label })
    else unmatched.push(item.label)
  })
  const visionItems = (Array.isArray(meta.visionItems) ? meta.visionItems : []).map(function (item) {
    const qid = paperAutoAssignLib.matchQuestionLabel(item && item.label, questions)
    return { label: qid || String((item && item.label) || ''), crop: item && item.crop ? item.crop : null }
  })
  const diff = paperAnchorLib.diffVsVision(commitItems, visionItems, { tolRatio: runtime.diffTolRatio })
  return {
    mode: runtime.mode,
    algo_version: probe.algo_version,
    engine: runtime.engine,
    verdict: probe.verdict,
    page_w: probe.page_w,
    page_h: probe.page_h,
    angle: probe.angle,
    line_count: probe.line_count,
    anchors: probe.anchors,
    dropped: probe.dropped.slice(0, 20),
    footer: probe.footer,
    head: probe.head,
    cuts: probe.cuts,
    gates: probe.gates,
    items: probe.items,
    commit_items: commitItems,
    unmatched_labels: unmatched,
    diff: diff,
    elapsed_ms: Date.now() - startedAt,
    at: new Date().toISOString()
  }
}


module.exports = {
  readTencentAnchorRuntime,
  runTencentAnchorProbe,
  stableSample
}
