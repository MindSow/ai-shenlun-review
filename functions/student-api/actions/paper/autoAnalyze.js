'use strict'

/**
 * functions/student-api/actions/paper/autoAnalyze.js
 *
 * 整卷视觉分析：题目归属 + 校对 + 切分计划（自 actions.js 拆出，只搬不改）。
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
const { readTencentAnchorRuntime, runTencentAnchorProbe, stableSample } = require('./anchorProbe')
const { mapWithConcurrency, paperPageDataOf, publishedQuestionsOf } = require('./context')
const { readOrientationVisionRuntime, requestOrientationFromVision } = require('./orientation')
const { applyPaperSplit } = require('./split')

/**
 * 并发 B：方向判定 + 题目归属合并为一次视觉调用（省一半调用，1000 并发下最直观的降本）。
 * 返回 { rotate, orientation:{rotate,confidence,reason}, assign:{confidence,items:[{label,crop}]} }。
 * 提示词在「当前未转正图」上做方向，crops 也以当前图坐标为准 —— 转正后由调用方用
 * paperOrientationLib.transformCropForRotation 把 crop 换算到转正图坐标；rotate=0 时无换算。
 * 仅在 mergedVision !== false 时走这里；失败/不可解析时抛错，由调用方回退到原「先方向后归属」路径。
 */
/** 并发 B 合并开关：app_config.vision_merge_config.merged！==false 或 MERGED_VISION_MODE！=='0'（默认开） */
async function readMergedVisionFlag() {
  try {
    const { db } = await getDb()
    const appConfig = await tableOf('app_config')
    const rows = await queryRowsOrEmpty(
      db.from(appConfig).select('*').eq('id', 'vision_merge_config').limit(1),
      'vision merge config'
    )
    const row = rows.length ? rows[0] : null
    const cfg = row && row.data && typeof row.data === 'object' ? row.data : null
    if (cfg && cfg.merged === false) return false
  } catch (error) {
    logInternalError('vision merge config read', error)
  }
  return String(process.env.MERGED_VISION_MODE || '1') !== '0'
}

async function requestCombinedVision(runtime, dataUrl, questions) {
  const promptText = paperAutoAssignLib.buildCombinedVisionPrompt(questions)
  let result
  try {
    result = await sharedModelVision.callVisionJson({
      endpoint: runtime.endpoint,
      apiKey: runtime.apiKey,
      model: runtime.model,
      promptText: promptText,
      dataUrl: dataUrl,
      maxTokens: 900,
      timeoutMs: paperAutoAssignLib.AUTO_ASSIGN_VISION_TIMEOUT_MS,
      codes: {
        timeout: 'AUTO_ANALYZE_TIMEOUT',
        requestFailed: 'AUTO_ANALYZE_REQUEST_FAILED',
        httpError: 'AUTO_ANALYZE_HTTP_ERROR',
        badResponse: 'AUTO_ANALYZE_BAD_RESPONSE'
      }
    })
  } catch (error) {
    const messages = {
      AUTO_ANALYZE_TIMEOUT: '自动识别模型请求超时',
      AUTO_ANALYZE_REQUEST_FAILED: '自动识别模型请求失败',
      AUTO_ANALYZE_HTTP_ERROR: error && error.message,
      AUTO_ANALYZE_BAD_RESPONSE: '自动识别模型返回体不是合法 JSON'
    }
    throw Object.assign(new Error(messages[error && error.code] || '自动识别模型请求失败'), {
      code: (error && error.code) || 'AUTO_ANALYZE_REQUEST_FAILED',
      detail: error && error.detail ? error.detail : undefined
    })
  }
  const decision = paperAutoAssignLib.parseAutoAssignModelText(result.content)
  if (!decision) {
    throw Object.assign(new Error('自动识别模型未返回可解析的结果'), { code: 'AUTO_ANALYZE_BAD_RESPONSE' })
  }
  return decision
}

/**
 * 视觉模型一次调用完成：判断方向 + 在正立图上识别本页包含哪些题目及作物区域。
 * 返回 {rotate, confidence, items:[{label,crop}]}；失败抛带 code 的错误。
 */
async function requestAutoAnalyzeFromVision(runtime, dataUrl, questions) {
  const prompt = imagingPrompts.AUTO_ASSIGN_PROMPT
  let result
  try {
    result = await sharedModelVision.callVisionJson({
      endpoint: runtime.endpoint,
      apiKey: runtime.apiKey,
      model: runtime.model,
      promptText: prompt.build(questions),
      dataUrl: dataUrl,
      maxTokens: 700,
      timeoutMs: paperAutoAssignLib.AUTO_ASSIGN_VISION_TIMEOUT_MS,
      codes: {
        timeout: 'AUTO_ANALYZE_TIMEOUT',
        requestFailed: 'AUTO_ANALYZE_REQUEST_FAILED',
        httpError: 'AUTO_ANALYZE_HTTP_ERROR',
        badResponse: 'AUTO_ANALYZE_BAD_RESPONSE'
      }
    })
  } catch (error) {
    const messages = {
      AUTO_ANALYZE_TIMEOUT: '自动识别模型请求超时',
      AUTO_ANALYZE_REQUEST_FAILED: '自动识别模型请求失败',
      AUTO_ANALYZE_HTTP_ERROR: error && error.message,
      AUTO_ANALYZE_BAD_RESPONSE: '自动识别模型返回体不是合法 JSON'
    }
    throw Object.assign(new Error(messages[error && error.code] || '自动识别模型请求失败'), {
      code: (error && error.code) || 'AUTO_ANALYZE_REQUEST_FAILED',
      detail: error && error.detail ? error.detail : undefined
    })
  }
  const decision = paperAutoAssignLib.parseAutoAssignModelText(result.content)
  if (!decision) {
    throw Object.assign(new Error('自动识别模型未返回可解析的结果'), { code: 'AUTO_ANALYZE_BAD_RESPONSE' })
  }
  return decision
}

/**
 * 切分结果二次校对（输出前校验层）：把初版 crop 与题目清单发给视觉模型核对修正，
 * 专门修复切多（包含上一题/下一题标题栏或作答区）、切少（漏题、两题并成一题）与边界错位。
 * 失败/超时返回 null（不阻断主流程，沿用初版 crop）。
 */
async function requestAutoAssignVerifyFromVision(runtime, dataUrl, questions, proposedItems) {
  const proposed = Array.isArray(proposedItems) ? proposedItems : []
  if (!runtime || !dataUrl || !proposed.length) return null
  const promptText = paperAutoAssignLib.buildAutoAssignVerifyPrompt(questions, proposed)
  let result
  try {
    result = await sharedModelVision.callVisionJson({
      endpoint: runtime.endpoint,
      apiKey: runtime.apiKey,
      model: runtime.model,
      promptText: promptText,
      dataUrl: dataUrl,
      maxTokens: 800,
      timeoutMs: paperAutoAssignLib.AUTO_ASSIGN_VERIFY_TIMEOUT_MS,
      codes: {
        timeout: 'AUTO_VERIFY_TIMEOUT',
        requestFailed: 'AUTO_VERIFY_REQUEST_FAILED',
        httpError: 'AUTO_VERIFY_HTTP_ERROR',
        badResponse: 'AUTO_VERIFY_BAD_RESPONSE'
      }
    })
  } catch (error) {
    return null
  }
  const decision = paperAutoAssignLib.parseAutoAssignModelText(result.content)
  if (!decision || !Array.isArray(decision.items) || !decision.items.length) return null
  return decision
}

/**
 * 自动判断方向/转正 + 识别每页题目归属（统一由视觉模型完成，不做尺寸猜测/页序兜底）。
 * - 逐页预处理接口（paper.submission.autoPage）每页单独调用一次（allowVision=true），单次只调一次视觉模型；
 * - 提交接口传 allowVision=false：不再发起模型请求，但要求全部页已完成模型识别，否则明确报错让前端重试；
 * - 未配置视觉模型、模型失败/置信度不足、识别不出所属题目：一律返回明确错误，不猜测方向、不按页序乱分。
 */
/** 模型给出的 crop 向四周微扩 1.5%（不越界），避免把笔迹边缘/半个字切掉 */

async function autoAnalyzePaperPages(db, pagesTable, events, ctx, info, pages, options) {
  const at = new Date().toISOString()
  const allowVision = !options || options.allowVision !== false
  const pending = pages.filter(function (page) {
    if (!page) return false
    if (page.auto_assign_checked !== true || page.orientation_checked !== true) return true
    // 历史版本按尺寸兜底判定过的页：现统一由视觉模型重新判定
    if (page.orientation_source === 'dimension_heuristic') return true
    // 历史版本识别失败的页：允许重试一次
    return page.auto_assign_source === 'missing'
  })

  const publishedQuestions = publishedQuestionsOf(info)
  if (!publishedQuestions.length) {
    return {
      ok: false,
      code: 'NO_PUBLISHED_QUESTIONS',
      message: '本卷尚未发布题目给班级，无法自动识别归属'
    }
  }

  if (pending.length && !allowVision) {
    return {
      ok: false,
      code: 'AUTO_ANALYZE_NOT_READY',
      message: '还有 ' + pending.length + ' 页作答图片未完成视觉模型识别，请稍后重试',
      detail: {
        pending_pages: pending.map(function (page) {
          return String(page.id || page.page_id || '')
        })
      }
    }
  }

  const runtime = pending.length ? await readOrientationVisionRuntime() : null
  if (pending.length && !runtime) {
    return {
      ok: false,
      code: 'AUTO_VISION_NOT_CONFIGURED',
      message: '尚未配置视觉模型（OCR 方案B），无法自动识别图片方向与所属题目；请管理员在「应用设置」中绑定支持图片输入的视觉模型后重试'
    }
  }

  const tencentAnchor = pending.length ? await readTencentAnchorRuntime() : null
  // 并发 B：方向+归属合并一次调用（默认开；设 MERGED_VISION_MODE=0 回退到「先方向后归属」两次调用）
  const mergedVision = await readMergedVisionFlag()

  const visionResults = {}
  if (pending.length && runtime) {
    await mapWithConcurrency(pending, 2, async function (page) {
      const pageId = String(page.id || page.page_id || '')
      if (!pageId) return
      try {
        const base = paperPageDataOf(page)
        // 可重新派生的原图：新版页面上传时保存了 original_image_data；历史页面回退当前 image_data
        const pristineImage = String(base.original_image_data || base.image_data || '')
        if (!String(pristineImage || '').trim()) {
          throw Object.assign(new Error('该页作答图片内容为空'), { code: 'PAGE_IMAGE_EMPTY' })
        }
        const orientationDone =
          base.orientation_checked === true && base.orientation_source === 'vision' && base.orientation_source !== 'dimension_heuristic'
        let anchorAuditCache = null
        let mergedCoord = false
        // 并发 B（anchor-first）：commit 模式下先跑腾讯云 OCR 题号锚点，PASS 且映射到题目时直接用锚点切分，
        // 跳过本页全部视觉调用（方向/归属/复核都不调）——这是「锚点 commit」相对「视觉给出后替换」的真正省法。
        // 前提：图片已转正（orientationDone 且无 dimension_heuristic）——锚点几何按正立页计算。
        // 失败/不 PASS/未映射到题目 → 回落到视觉链路，不引入新的失败面。
        if (orientationDone && tencentAnchor && tencentAnchor.mode === 'commit' && stableSample(pageId, tencentAnchor.sampleRate)) {
          try {
            const anchorAudit = await runTencentAnchorProbe(
              tencentAnchor,
              pristineImage,
              {
                pageId: pageId,
                pageWidth: Number(base.width) || 0,
                pageHeight: Number(base.height) || 0,
                visionItems: []
              },
              publishedQuestions
            )
            if (
              anchorAudit &&
              anchorAudit.verdict === 'PASS' &&
              Array.isArray(anchorAudit.commit_items) &&
              anchorAudit.commit_items.length
            ) {
              anchorAudit.commit_applied = true
              visionResults[pageId] = {
                result: {
                  rotate: 0,
                  orientationReason: String(base.orientation_note || ''),
                  orientationConfidence: Number(base.orientation_confidence) || 0,
                  processed: null,
                  assign: {
                    confidence: 0.8,
                    items: anchorAudit.commit_items.map(function (item) {
                      return { label: item.label, crop: item.crop }
                    })
                  },
                  verifyApplied: false,
                  anchor: anchorAudit
                },
                error: ''
              }
              return
            }
            anchorAuditCache = anchorAudit
            mergedCoord = true
          } catch (anchorError) {
            anchorAuditCache = null
            mergedCoord = false
          }
        }
        let rotate = 0
        let orientationReason = String(base.orientation_note || '')
        let orientationConfidence = Number(base.orientation_confidence) || 0
        let mergedAssign = null
        // 并发 B 合并路径：方向+归属一次调用（提示词见 buildCombinedVisionPrompt，输出同形 JSON）。
        // 若合并请求失败（超时/不可解析），回退到「先方向、后归属」原路径，不因合并引入新的失败面。
        if (!orientationDone && mergedVision) {
          try {
            const combined = await requestCombinedVision(runtime, pristineImage, publishedQuestions)
            const decidedMerged = paperOrientationLib.pickRotationDecision({ vision: combined })
            if (decidedMerged) {
              rotate = decidedMerged.rotate
              orientationReason = String(decidedMerged.reason || '')
              orientationConfidence = decidedMerged.confidence
              // 合并调用拿到的 items 是「未转正图」坐标：保留原 crop，稍后用 rebaseCropAfterTrimAndRotation
              // 按「最终 rotate（含方向复核追加旋转）+ 实际 trim」重算到最终图坐标（rotate=0 时原样返回）
              const rawItems = Array.isArray(combined.items) ? combined.items : []
              mergedAssign = {
                confidence: Number(combined.confidence) || 0.8,
                merged_coords: true,
                items: rawItems.map(function (item) {
                  return { label: String((item && item.label) || ''), crop: item && item.crop ? item.crop : null }
                })
              }
            }
          } catch (mergedError) {
            mergedAssign = null
          }
        }
        if (!orientationDone && !mergedAssign) {
          const orientation = await requestOrientationFromVision(runtime, pristineImage)
          const decided = paperOrientationLib.pickRotationDecision({ vision: orientation })
          if (!decided) {
            throw Object.assign(new Error('模型无法确定图片方向（置信度不足）'), { code: 'AUTO_ANALYZE_FAILED' })
          }
          rotate = decided.rotate
          orientationReason = String(decided.reason || '')
          orientationConfidence = decided.confidence
        }
        // 第二步：服务端按判定角度转正（默认不裁页面边缘，避免切掉正文/作答框边框）。
        // 有原图时每次都从原图重新派生（重新切分/重试不会在上一次结果上反复旋转或裁边导致累积损坏）；
        // 历史记录已无原图时，若此前处理过则只旋转、不再裁边。
        let processed = null
        if (!orientationDone) {
          const hasPristine = Boolean(String(base.original_image_data || '').trim())
          const legacyProcessed = !hasPristine && (
            Object.prototype.hasOwnProperty.call(base, 'auto_trim') ||
            (base.original_width !== undefined && base.original_width !== null)
          )
          const trimOptions = legacyProcessed
            ? { trim: { maxTrimRatio: 0, minContentRatio: 1 } }
            : {}
          processed = paperOrientationLib.rotateAndTrimJpegDataUrl(pristineImage, rotate, trimOptions)
          // 方向复核：在转正后的图上再判一次方向；模型仍认为明显偏转（置信度>=0.75）时追加旋转纠正。
          // 复试只旋转、不裁边，不改写已确定的 trim 结果。
          try {
            // 复核只再判一次方向（超时更短，复核失败不影响主流程）；仅在改写方向时避免与首次判定同样长等待
            const recheck = await requestOrientationFromVision(runtime, processed.dataUrl, 5000)
            const recheckDecision = paperOrientationLib.pickRotationDecision({ vision: recheck })
            if (recheckDecision && recheckDecision.rotate !== 0 && recheckDecision.confidence >= 0.75) {
              const fixed = paperOrientationLib.rotateAndTrimJpegDataUrl(processed.dataUrl, recheckDecision.rotate, {
                trim: { maxTrimRatio: 0, minContentRatio: 1 }
              })
              processed = fixed
              rotate = (rotate + recheckDecision.rotate) % 360
              orientationReason = (orientationReason ? orientationReason + '；' : '') + '方向复核追加旋转 ' + recheckDecision.rotate + '°'
              orientationConfidence = Math.max(orientationConfidence, recheckDecision.confidence)
            }
          } catch (verifyError) {
            // 复核失败不影响主流程（按首次判定结果继续）
          }
        }
        const assignImage = processed ? processed.dataUrl : String(base.image_data || '')
        // 并发 B：合并路径的 items 坐标基于「未转正图」，此处按「最终 rotate（含复核追加）+ 实际 trim」重算到最终图坐标
        if (mergedAssign && mergedAssign.merged_coords) {
          const rotatedWidth = processed ? Number(processed.rotatedWidth) || processed.width : Number(base.width) || 0
          const rotatedHeight = processed ? Number(processed.rotatedHeight) || processed.height : Number(base.height) || 0
          const trim = processed && processed.trim ? processed.trim : { left: 0, top: 0, right: 0, bottom: 0 }
          mergedAssign.items = (Array.isArray(mergedAssign.items) ? mergedAssign.items : []).map(function (item) {
            return {
              label: item.label,
              crop: item.crop
                ? paperOrientationLib.rebaseCropAfterTrimAndRotation(item.crop, rotate, rotatedWidth, rotatedHeight, trim)
                : null
            }
          })
          mergedAssign.merged_coords = false
        }
        // 第三步：在已正立的图上识别每页题目归属与裁切区域（crop 直接以该最终图为坐标，无需再做换算）
        // 并发 B：合并路径已拿到归属，不再单独调用（省 1 次视觉调用）；未走合并时仍按原逻辑调用
        let assign = mergedAssign || (await requestAutoAnalyzeFromVision(runtime, assignImage, publishedQuestions))
        // 第四步（输出前校验）：一页多题、或单块区域过大（疑似把多道题框在一起/切多切少）时，
        // 把初版 crop 交视觉模型二次核对并修正；失败/超时沿用初版，不阻断后台处理。
        let verifyApplied = false
        const proposedItems = Array.isArray(assign && assign.items) ? assign.items : []
        const multiQuestionPage = proposedItems.length > 1
        const oversizedCrop = proposedItems.some(function (item) {
          const c = item && item.crop && typeof item.crop === 'object' ? item.crop : null
          if (!c) return false
          const h = Number(c.height) || 0
          const w = Number(c.width) || 0
          const area = h * w
          return h >= 0.5 || area >= 0.5 || (w >= 0.9 && h >= 0.35)
        })
        if (proposedItems.length && (multiQuestionPage || oversizedCrop)) {
          const verified = await requestAutoAssignVerifyFromVision(runtime, assignImage, publishedQuestions, proposedItems)
          if (verified && Array.isArray(verified.items) && verified.items.length) {
            const mergedItems = paperAutoAssignLib.mergeVerifiedAssignItems(proposedItems, verified.items, publishedQuestions)
            if (Array.isArray(mergedItems) && mergedItems.length) {
              assign = Object.assign({}, assign, { items: mergedItems })
              verifyApplied = true
            }
          }
        }
        // 第五步（可选，默认关闭）：腾讯云 OCR 题号锚点探针。
        // shadow：只写审计（ocr_anchor）与偏差，不改切分；commit：PASS 时由锚点切分替换视觉 crop。
        // 并发 B：anchor-first 未 PASS 的页带回了探针结果（基于原图坐标），这里补做坐标换算并按真实视觉 items 重算 diff
        let anchorAudit = anchorAuditCache || null
        if (anchorAudit && mergedCoord && Array.isArray(anchorAudit.commit_items) && anchorAudit.commit_items.length) {
          const rotatedWidth = processed ? Number(processed.rotatedWidth) || processed.width : Number(base.width) || 0
          const rotatedHeight = processed ? Number(processed.rotatedHeight) || processed.height : Number(base.height) || 0
          const trim = processed && processed.trim ? processed.trim : { left: 0, top: 0, right: 0, bottom: 0 }
          anchorAudit.commit_items = anchorAudit.commit_items.map(function (item) {
            return {
              label: item.label,
              question_no: item.question_no,
              crop: item.crop ? paperOrientationLib.rebaseCropAfterTrimAndRotation(item.crop, rotate, rotatedWidth, rotatedHeight, trim) : null
            }
          })
          anchorAudit.items = anchorAudit.commit_items
          mergedCoord = false
        }
        if (anchorAudit && Array.isArray(anchorAudit.commit_items) && anchorAudit.commit_items.length && assign && Array.isArray(assign.items) && assign.items.length) {
          anchorAudit.diff = paperAnchorLib.diffVsVision(anchorAudit.commit_items, assign.items, { tolRatio: tencentAnchor.diffTolRatio })
        }
        if (!anchorAudit && tencentAnchor && tencentAnchor.mode !== 'off' && stableSample(pageId, tencentAnchor.sampleRate)) {
          try {
            anchorAudit = await runTencentAnchorProbe(
              tencentAnchor,
              assignImage,
              {
                pageId: pageId,
                pageWidth: processed ? Number(processed.width) || 0 : Number(base.width) || 0,
                pageHeight: processed ? Number(processed.height) || 0 : Number(base.height) || 0,
                visionItems: assign && Array.isArray(assign.items) ? assign.items : []
              },
              publishedQuestions
            )
          } catch (error) {
            anchorAudit = {
              mode: tencentAnchor.mode,
              algo_version: paperAnchorLib.ANCHOR_ALGO_VERSION,
              engine: tencentAnchor.engine,
              verdict: 'ERROR',
              error: (error && error.code) || 'OCR_TENCENT_FAILED',
              error_message: (error && error.message) || '',
              elapsed_ms: 0,
              at: new Date().toISOString()
            }
          }
        }
        visionResults[pageId] = {
          result: {
            rotate: rotate,
            orientationReason: orientationReason,
            orientationConfidence: orientationConfidence,
            processed: processed,
            assign: assign,
            verifyApplied: verifyApplied,
            anchor: anchorAudit
          },
          error: ''
        }
      } catch (error) {
        visionResults[pageId] = {
          result: null,
          error: (error && error.message) || (error && error.code) || 'AUTO_ANALYZE_FAILED'
        }
      }
    })
  }

  // 1) 先在内存完成逐页旋转、去边与模型结果整理（任何一页失败都不产生半写状态）
  const preparedById = {}
  const modelResults = {}
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]
    const pageId = String(page.id || page.page_id || '')
    const base = paperPageDataOf(page)
    const isPending = pending.indexOf(page) !== -1
    const prevWidth = Number(base.width) || 0
    const prevHeight = Number(base.height) || 0

    if (!isPending) {
      // 已完成模型识别的页：沿用当前已转正图片与已识别归属
      const stored = Array.isArray(base.auto_question_map) ? base.auto_question_map : []
      if (!stored.length || base.auto_assign_source !== 'vision') {
        return {
          ok: false,
          code: 'AUTO_ANALYZE_NOT_READY',
          message: '作答图片尚未完成视觉模型识别，请稍后重试',
          detail: { page_id: pageId }
        }
      }
      modelResults[pageId] = {
        rotate: 0,
        confidence: 1,
        items: stored.map(function (item) {
          return { label: String(item.question_id || ''), crop: item.crop || null }
        })
      }
      preparedById[pageId] = { page: page, data: base, changed: false, rotate: 0, source: 'vision', transformed: false, verifyApplied: false }
      continue
    }

    const outcome = visionResults[pageId] || { result: null, error: 'AUTO_ANALYZE_FAILED' }
    if (!outcome.result) {
      return {
        ok: false,
        code: 'AUTO_ANALYZE_FAILED',
        message:
          '第 ' + (Number(base.page_no) || i + 1) + ' 页作答图片后台识别失败（' + outcome.error + '），请稍后重试',
        detail: { page_id: pageId, page_no: Number(base.page_no) || i + 1, error: outcome.error }
      }
    }
    const result = outcome.result
    const assign = result.assign && typeof result.assign === 'object' ? result.assign : {}
    const rawItems = Array.isArray(assign.items) ? assign.items : []
    const transformedItems = []
    for (let itemIndex = 0; itemIndex < rawItems.length; itemIndex += 1) {
      const rawItem = rawItems[itemIndex] && typeof rawItems[itemIndex] === 'object' ? rawItems[itemIndex] : {}
      const label = String(rawItem.label || '').trim()
      if (!label) continue
      // 识别基于「已转正并去边的最终图」，crop 直接就是最终图坐标；
      // 这里保留原始 crop 供相邻块合并，外扩留边在落库切片时统一做（applyPaperSplit），避免先扩边导致相邻块误合并
      transformedItems.push({ label: label, crop: rawItem.crop || null })
    }
    // 锚点审计（影子/提交共用）：commit 且 PASS 时用锚点切分替换视觉 crop；否则只记录不改切分
    const anchorAudit = result.anchor && typeof result.anchor === 'object' ? result.anchor : null
    if (
      anchorAudit &&
      anchorAudit.mode === 'commit' &&
      anchorAudit.verdict === 'PASS' &&
      Array.isArray(anchorAudit.commit_items) &&
      anchorAudit.commit_items.length
    ) {
      transformedItems.length = 0
      anchorAudit.commit_items.forEach(function (item) {
        transformedItems.push({ label: item.label, crop: item.crop })
      })
      anchorAudit.commit_applied = true
    }
    if (!transformedItems.length) {
      return {
        ok: false,
        code: 'AUTO_ASSIGN_UNMATCHED',
        message:
          '第 ' + (Number(base.page_no) || i + 1) + ' 页图片中未识别出本卷任何题目的作答区域，请重新上传该页或联系老师核对题目清单',
        detail: { page_id: pageId, page_no: Number(base.page_no) || i + 1 }
      }
    }
    modelResults[pageId] = {
      rotate: 0,
      confidence: Number(assign.confidence) || 0.8,
      items: transformedItems
    }

    const processed = result.processed
    const trimmed = Boolean(processed && processed.trimmed)
    const trimPx = processed && processed.trim ? processed.trim : { left: 0, top: 0, right: 0, bottom: 0 }
    const rotatedWidth = processed ? Number(processed.rotatedWidth) || processed.width : prevWidth
    const rotatedHeight = processed ? Number(processed.rotatedHeight) || processed.height : prevHeight
    const nextWidth = processed ? processed.width : prevWidth
    const nextHeight = processed ? processed.height : prevHeight
    const rotate = Number(result.rotate) || 0
    const trimNormalized = trimmed
      ? {
          x: Math.round((trimPx.left / Math.max(1, rotatedWidth)) * 100000) / 100000,
          y: Math.round((trimPx.top / Math.max(1, rotatedHeight)) * 100000) / 100000,
          width: Math.round((nextWidth / Math.max(1, rotatedWidth)) * 100000) / 100000,
          height: Math.round((nextHeight / Math.max(1, rotatedHeight)) * 100000) / 100000
        }
      : null
    const baseNote = String(result.orientationReason || base.orientation_note || '')
    const nextData = Object.assign({}, base, {
      image_data: processed ? processed.dataUrl : base.image_data,
      mime: processed ? processed.mime : (base.mime || 'image/jpeg'),
      width: nextWidth || prevWidth || 0,
      height: nextHeight || prevHeight || 0,
      size: processed ? processed.bytes : base.size,
      original_width: base.original_width !== undefined ? base.original_width : (prevWidth || null),
      original_height: base.original_height !== undefined ? base.original_height : (prevHeight || null),
      auto_rotate: rotate,
      auto_trim: trimNormalized || base.auto_trim || null,
      orientation_checked: true,
      orientation_source: 'vision',
      orientation_confidence: Number(result.orientationConfidence) || Number(base.orientation_confidence) || 0,
      orientation_uncertain: false,
      orientation_note: baseNote + (trimmed ? '；已自动去除边缘留白' : ''),
      orientation_checked_at: at,
      auto_rotate_at: rotate !== 0 ? at : (base.auto_rotate_at || null),
      ocr_anchor: anchorAudit || base.ocr_anchor || null,
      ocr_anchor_at: anchorAudit ? at : (base.ocr_anchor_at || null)
    })
    preparedById[pageId] = {
      page: page,
      data: nextData,
      transformed: Boolean(processed && (processed.rotated || trimmed)),
      rotate: rotate,
      source: 'vision',
      changed: true,
      verifyApplied: Boolean(result && result.verifyApplied)
    }
  }

  // 2) 规划页面 → 题目归属（只采用视觉模型结果，没有模型结果的页不会乱分）
  const plan = paperAutoAssignLib.planAutoAssignments({
    pages: pages.map(function (page) { return { id: page.id || page.page_id || '' } }),
    questions: publishedQuestions,
    modelResults: modelResults
  })
  if (plan.missingPages > 0) {
    const missing = plan.pageReports
      .filter(function (item) { return item.source !== 'vision' })
      .map(function (item) { return item.page_id })
    return {
      ok: false,
      code: 'AUTO_ASSIGN_UNMATCHED',
      message: '视觉模型未能识别部分页面的题目归属，请重新上传或重试',
      detail: { page_ids: missing }
    }
  }
  const reportByPage = {}
  plan.pageReports.forEach(function (item) {
    reportByPage[item.page_id] = item
  })

  // 3) 写回页面：转正/去边后的原图 + 模型归属结果 + 检测标记
  const report = []
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]
    const pageId = String(page.id || page.page_id || '')
    const prep = preparedById[pageId]
    if (!prep) continue
    const pageReport = reportByPage[pageId] || { source: 'missing', uncertain: true, rotate: 0, question_ids: [] }
    const pageAssignments = plan.assignments.filter(function (a) {
      return a.page_id === pageId
    })
    const questionIds = []
    pageAssignments.forEach(function (a) {
      if (questionIds.indexOf(a.question_id) === -1) questionIds.push(a.question_id)
    })
    // 同一页同一题可有多块作答：auto_question_map 每项对应一个切片 crop（按出现顺序）
    const questionMap = pageAssignments.map(function (a) {
      return { question_id: a.question_id, crop: a.crop || null }
    })
    const nextData = Object.assign({}, prep.data, {
      auto_question_map: questionMap,
      auto_assign_source: pageReport.source,
      auto_assign_uncertain: false,
      auto_assign_checked: true,
      auto_assign_checked_at: at,
      auto_assign_verified: Boolean(prep.verifyApplied),
      auto_assign_verified_at: prep.verifyApplied ? at : null
    })
    if (prep.changed) {
      const updated = await db
        .from(pagesTable)
        .update({ data: nextData, updated_at: at })
        .eq('id', pageId)
      if (updated.error) {
        logInternalError('auto analyze page update', updated.error)
        return {
          ok: false,
          code: 'AUTO_ANALYZE_SAVE_FAILED',
          message: '保存自动识别/转正后的作答图片失败，请重试',
          detail: { page_id: pageId }
        }
      }
      Object.assign(page, nextData)
    }
    report.push({
      page_id: pageId,
      page_no: Number(nextData.page_no) || 0,
      rotate: prep.rotate,
      source: 'vision',
      confidence: Number(nextData.orientation_confidence) || 0,
      uncertain: false,
      question_ids: questionIds,
      note: String(nextData.orientation_note || '')
    })
    if (prep.rotate !== 0 || prep.transformed) {
      await insertEventBestEffort(db, events, {
        id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
        owner_id: ctx.uid,
        data: {
          submission_id: String(nextData.paper_submission_id || nextData.submission_id || ''),
          page_id: pageId,
          type: 'paper_auto_rotate',
          actor_uid: ctx.uid,
          actor_name: ctx.name,
          actor_source: 'student_http',
          reason: '提交后由视觉模型判断方向并自动处理：旋转 ' + prep.rotate + '°、去除边缘留白',
          rotation: prep.rotate,
          created_at: at
        },
        created_at: at,
        updated_at: at
      })
    }
  }

  return {
    ok: true,
    pages: pages,
    assignments: plan.assignments,
    report: report,
    rotatedCount: report.filter(function (item) { return item.rotate !== 0 }).length,
    uncertainCount: 0,
    fallbackPages: 0,
    uncoveredQuestionIds: plan.uncoveredQuestionIds,
    visionUsed: true
  }
}


module.exports = {
  autoAnalyzePaperPages,
  requestAutoAnalyzeFromVision,
  requestAutoAssignVerifyFromVision
}
