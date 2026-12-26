'use strict'

/**
 * functions/student-api/actions/paper/background.js
 *
 * 整卷后台处理：队列常量、租约与步骤（自 actions.js 拆出，只搬不改）。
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
const { autoAnalyzePaperPages, requestAutoAnalyzeFromVision } = require('./autoAnalyze')
const { discardPaperChildren, loadPaperContextForStudent, loadPaperSourcePages, paperPageDataOf, publishedQuestionsOf } = require('./context')
const { readOrientationVisionRuntime } = require('./orientation')
const { applyPaperSplit } = require('./split')

function paperBgCtxFromParent(parentData) {
  const d = parentData && typeof parentData === 'object' ? parentData : {}
  return {
    uid: String(d.student_uid || ''),
    name: String(d.student_name || ''),
    studentNo: String(d.student_no || ''),
    classId: String(d.class_id || '')
  }
}

async function paperBgReadParent(db, submissions, parentId) {
  const res = await db.from(submissions).select('*').eq('id', parentId).limit(1)
  const rows = Array.isArray(res.data) ? res.data : []
  if (!rows.length) return null
  const row = rows[0]
  return { row: row, data: row.data && typeof row.data === 'object' ? row.data : {} }
}

function paperBgPagePending(page) {
  const pd = paperPageDataOf(page)
  return !(
    pd.orientation_checked === true &&
    pd.auto_assign_checked === true &&
    pd.auto_assign_source === 'vision' &&
    Array.isArray(pd.auto_question_map) &&
    pd.auto_question_map.length > 0
  )
}

/**
 * 重置「题目归属」识别结果（保留已转正/去边的图片与方向记录），
 * 让下一次后台处理会重新调用视觉模型识别题目与裁切块。
 * 用于：老师/管理员手动重试失败记录；以及「有题目未被识别覆盖」失败后再次尝试。
 */
async function paperBgResetAssignments(db, pagesTable, pages, options) {
  const at = new Date().toISOString()
  const opts = options && typeof options === 'object' ? options : {}
  const resetOrientation = opts.resetOrientation === true
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]
    const pageId = String((page && (page.id || page.page_id)) || '')
    if (!pageId) continue
    const pd = paperPageDataOf(page)
    const hasWork =
      pd.orientation_checked === true ||
      pd.auto_assign_checked === true ||
      (Array.isArray(pd.auto_question_map) && pd.auto_question_map.length > 0)
    if (!hasWork) continue
    const nextFields = {
      auto_assign_checked: false,
      auto_assign_checked_at: null,
      auto_assign_source: '',
      auto_assign_uncertain: false,
      auto_assign_verified: false,
      auto_assign_verified_at: null,
      auto_question_map: []
    }
    // 手动重试允许重新判断方向（旧版可能把倒置图片误判成 0 或已转错）；
    // 图片本身保留（已是上一次处理后的图），重新判方向时只旋转不再裁边，避免越裁越狠。
    if (resetOrientation) {
      nextFields.orientation_checked = false
      nextFields.orientation_source = ''
      nextFields.orientation_confidence = 0
      nextFields.orientation_uncertain = false
      nextFields.orientation_checked_at = null
      nextFields.auto_rotate = 0
      nextFields.orientation_note = ''
    }
    const nextData = Object.assign({}, pd, nextFields)
    try {
      await db.from(pagesTable).update({ data: nextData, updated_at: at }).eq('id', pageId)
    } catch (error) {
      logInternalError('paper background reset page assignments', error)
    }
  }
}

/**
 * 未覆盖题目的补救识别：只把尚未被任何页覆盖的题目交给视觉模型，在每页上重新找这些题的作答块，
 * 把新找到的切片合并回页面 auto_question_map（仅新增，不删除已识别块）。
 * 用于模型第一轮遗漏部分题目时的自动补救，避免整卷直接失败。
 */
/**
 * 未覆盖题目的补救：用「完整题目清单」重新识别（不再只给缺失题目——只给缺失题会让模型倾向在每页都回答它，
 * 导致同一题被分配到所有页、切片暴增）。候选必须与已有题目区域不大量重叠，且非作文类题目只能落到一个来源页。
 */
async function paperBgSupplementUncovered(db, pagesTable, info, pages, uncoveredIds, runtime, guard) {
  const allPublished = publishedQuestionsOf(info)
  const missingIds = {}
  ;(Array.isArray(uncoveredIds) ? uncoveredIds : []).forEach(function (qid) {
    missingIds[String(qid)] = true
  })
  const missing = allPublished.filter(function (q) {
    return missingIds[String(q.question_id || '')]
  })
  if (!runtime || !missing.length) return { added: 0 }
  const at = new Date().toISOString()
  const cropKey = function (crop) {
    return crop && typeof crop === 'object' ? [crop.x, crop.y, crop.width, crop.height].join(',') : 'full'
  }
  const isEssayLike = function (q) {
    const text = String((q && q.title) || '') + ' ' + String((q && q.question_no) || '')
    return /作文|写作|论述|文章/.test(text)
  }
  const overlapRatio = function (a, b) {
    if (!a || !b) return 0
    const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
    const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
    const minArea = Math.max(1e-9, Math.min(a.width * a.height, b.width * b.height))
    return (ix * iy) / minArea
  }
  // 第一轮补救：每页都发「完整题目清单」，只收集缺失题目的候选（附模型置信度与页面顺序）
  const candidates = {}
  const pageList = Array.isArray(pages) ? pages : []
  for (let pi = 0; pi < pageList.length; pi += 1) {
    const page = pageList[pi]
    const pageId = String((page && (page.id || page.page_id)) || '')
    const pd = paperPageDataOf(page)
    const dataUrl = String(pd.image_data || '')
    if (!pageId || !dataUrl) continue
    // 补救识别逐页调用视觉模型（每页最长 12s）：每次调用前续租 + 检查时间预算，
    // 避免长时间补救期间租约 45s 过期被别的实例/轮询重复接管同一份整卷（表现为「已识别 5/5 却一直不出切片」）。
    if (guard && typeof guard.touch === 'function') {
      try {
        await guard.touch()
      } catch (error) {
        /* 续租失败不阻断补救 */
      }
    }
    if (guard && typeof guard.expired === 'function' && guard.expired()) break
    let assign = null
    try {
      assign = await requestAutoAnalyzeFromVision(runtime, dataUrl, allPublished)
    } catch (error) {
      continue
    }
    const existing = Array.isArray(pd.auto_question_map) ? pd.auto_question_map : []
    const rawItems = Array.isArray(assign.items) ? assign.items : []
    const grouped = {}
    for (let i = 0; i < rawItems.length; i += 1) {
      const raw = rawItems[i] && typeof rawItems[i] === 'object' ? rawItems[i] : {}
      const qid = paperAutoAssignLib.matchQuestionLabel(String(raw.label || '').trim(), allPublished)
      if (!qid || !missingIds[qid]) continue
      // 与已识别为其它题目的区域大量重叠（>=50%）→ 可疑，丢弃
      const clash = existing.some(function (item) {
        return item && item.question_id !== qid && item.crop && raw.crop && overlapRatio(item.crop, raw.crop) >= 0.5
      })
      if (clash) continue
      if (!grouped[qid]) grouped[qid] = { crops: [], hasFull: false }
      if (raw.crop) grouped[qid].crops.push(raw.crop)
      else grouped[qid].hasFull = true
    }
    Object.keys(grouped).forEach(function (qid) {
      const entry = grouped[qid]
      const crops = entry.hasFull
        ? [null]
        : paperAutoAssignLib.mergeConnectedCrops(entry.crops, 0.015).map(function (c) { return c })
      if (!crops.length) return
      if (!candidates[qid]) candidates[qid] = []
      candidates[qid].push({
        pageId: pageId,
        pageIndex: pi,
        confidence: Number(assign.confidence) || 0,
        crops: crops
      })
    })
  }
  // 每道缺失题只接受一个来源页（作文类允许跨页续写）；多页候选时取模型置信度最高的那一页
  let added = 0
  for (let mi = 0; mi < missing.length; mi += 1) {
    const q = missing[mi]
    const qid = String(q.question_id || '')
    const list = candidates[qid] || []
    if (!list.length) continue
    let chosen = list
    if (!isEssayLike(q) && list.length > 1) {
      const best = list.slice().sort(function (a, b) {
        if (b.confidence !== a.confidence) return b.confidence - a.confidence
        return a.pageIndex - b.pageIndex
      })[0]
      chosen = [best]
    }
    for (let ci = 0; ci < chosen.length; ci += 1) {
      const cand = chosen[ci]
      const page = pageList[cand.pageIndex]
      const pageId = String((page && (page.id || page.page_id)) || '')
      const pd = paperPageDataOf(page)
      const prevMap = Array.isArray(pd.auto_question_map) ? pd.auto_question_map.slice() : []
      const seen = {}
      prevMap.forEach(function (item) {
        if (item && item.question_id) seen[String(item.question_id) + '|' + cropKey(item.crop)] = true
      })
      let changed = false
      cand.crops.forEach(function (crop) {
        const key = qid + '|' + cropKey(crop)
        if (seen[key]) return
        const nearDup = prevMap.some(function (item) {
          return item && String(item.question_id) === qid && overlapRatio(item.crop, crop) >= 0.7
        })
        if (nearDup) return
        seen[key] = true
        prevMap.push({ question_id: qid, crop: crop || null })
        added += 1
        changed = true
      })
      if (!changed) continue
      const nextData = Object.assign({}, pd, {
        auto_question_map: prevMap,
        auto_assign_checked: true,
        auto_assign_source: 'vision',
        auto_assign_uncertain: false
      })
      const res = await db.from(pagesTable).update({ data: nextData, updated_at: at }).eq('id', pageId)
      if (res && res.error) logInternalError('paper background supplement save', res.error)
    }
  }
  return { added: added }
}

/** 标记整卷是否仍在后台处理队列中（true=待/正在处理；false=已完成/失败到上限，离开队列） */
async function paperBgSetQueueActive(db, submissions, parentId, active) {
  try {
    const fresh = await paperBgReadParent(db, submissions, parentId)
    if (!fresh) return
    const at = new Date().toISOString()
    await db
      .from(submissions)
      .update({ data: Object.assign({}, fresh.data, { queue_active: active === true }), updated_at: at })
      .eq('id', parentId)
  } catch (error) {
    logInternalError('paper background set queue active', error)
  }
}

function paperBgAutoOf(data) {
  return data && data.auto_processing && typeof data.auto_processing === 'object' ? data.auto_processing : {}
}

function paperBgLeaseFresh(auto) {
  const lease = auto && auto.lease && typeof auto.lease === 'object' ? auto.lease : null
  if (!lease) return false
  return Date.now() - (Date.parse(lease.at || '') || 0) < PAPER_LEASE_TTL_MS
}

function paperBgEligible(row, auto) {
  const d = row && row.data && typeof row.data === 'object' ? row.data : {}
  if (!row || !row.id || d.is_deleted === true || d.split_done === true) return false
  if (!paperSubmissionLib.isPaperSubmissionData(d)) return false
  if (String(d.state || '') !== 'queued_initial') return false
  if (paperBgState.inFlight.has(row.id)) return false
  const status = String(auto.status || 'queued')
  if (status === 'done') return false
  if (paperBgLeaseFresh(auto)) return false
  if (status === 'failed') {
    const attempts = Number(auto.attempts) || 0
    if (attempts >= PAPER_MAX_ATTEMPTS) return false
    const updatedAt = Date.parse(auto.updated_at || auto.failed_at || row.updated_at || '') || 0
    if (Date.now() - updatedAt < PAPER_FAILED_RETRY_GAP_MS) return false
  }
  return true
}

async function paperBgPatchAuto(db, submissions, parentId, mutate) {
  const fresh = await paperBgReadParent(db, submissions, parentId)
  if (!fresh) return null
  const auto = paperBgAutoOf(fresh.data)
  const nextAuto = mutate(Object.assign({}, auto), fresh.data)
  const at = new Date().toISOString()
  nextAuto.updated_at = at
  await db
    .from(submissions)
    .update({ data: Object.assign({}, fresh.data, { auto_processing: nextAuto }), updated_at: at })
    .eq('id', parentId)
  return fresh
}

async function paperBgReleaseLease(db, submissions, parentId, token) {
  try {
    await paperBgPatchAuto(db, submissions, parentId, function (auto) {
      if (auto.lease && auto.lease.token === token) auto.lease = null
      return auto
    })
  } catch (error) {
    logInternalError('paper background release lease', error)
  }
}

async function paperBgMarkFailed(db, submissions, events, parentId, message) {
  try {
    const fresh = await paperBgReadParent(db, submissions, parentId)
    if (!fresh) return
    if (fresh.data.split_done === true || String(fresh.data.state || '') !== 'queued_initial') return
    const prev = paperBgAutoOf(fresh.data)
    const at = new Date().toISOString()
    const attempts = (Number(prev.attempts) || 0) + 1
    const next = Object.assign({}, prev, {
      status: 'failed',
      error: String(message || '后台处理失败').slice(0, 300),
      failed_at: at,
      updated_at: at,
      attempts: attempts,
      lease: null
    })
    const exhausted = attempts >= PAPER_MAX_ATTEMPTS
    await db
      .from(submissions)
      .update({ data: Object.assign({}, fresh.data, { auto_processing: next, queue_active: exhausted ? false : true }), updated_at: at })
      .eq('id', parentId)
    await insertEventBestEffort(db, events, {
      id: 'evt_' + require('node:crypto').randomBytes(12).toString('hex'),
      owner_id: String(fresh.data.student_uid || ''),
      data: {
        submission_id: parentId,
        paper_id: String(fresh.data.paper_id || ''),
        type: 'paper_process_failed',
        from: 'queued_initial',
        to: 'queued_initial',
        actor_uid: String(fresh.data.student_uid || ''),
        actor_name: String(fresh.data.student_name || ''),
        actor_source: 'system_background',
        reason: '后台处理失败（第 ' + attempts + ' 次）：' + String(message || '').slice(0, 200),
        created_at: at
      },
      created_at: at,
      updated_at: at
    })
  } catch (error) {
    logInternalError('paper background mark failed', error)
  }
}

/**
 * 处理单个整卷提交：逐页调用视觉模型（先方向判断并转正去边，再识别题目归属与裁切区域），
 * 全部页面就绪后按题切分生成逐题子提交（直接待初批）。幂等、可重试：
 * - 已处理的页会跳过；已切分的记录直接返回；
 * - 处理期间持有租约（lease），同一提交同时只允许一个处理者；
 * - options.budgetMs > 0 时最多处理到预算时间后让出，由队列后续继续。
 */
/**
 * 重新切分前的保护：只允许「尚未开始老师处理」的整卷（子提交都是待初批/草稿、无作答文本/终审分）。
 * 一旦有 OCR 转写文本、AI 初批或终审，就不能作废切片，避免丢失老师工作。
 */
async function paperBgResplitGuard(db, submissions, parentId) {
  const childAll = await queryAllRows(db, submissions, function (q) {
    return q.eq('data->>paper_submission_id', parentId)
  })
  const rows = childAll.filter(function (row) {
    const d = row && row.data && typeof row.data === 'object' ? row.data : {}
    return d.is_deleted !== true
  })
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    const d = row.data && typeof row.data === 'object' ? row.data : {}
    const state = String(d.state || '')
    const started =
      (state !== 'queued_initial' && state !== 'draft') ||
      String(d.answer_text || '').trim().length > 0 ||
      (d.final_score !== null && d.final_score !== undefined) ||
      Boolean(d.ai_snapshot) ||
      Boolean(d.initial_done_at)
    if (started) {
      return {
        ok: false,
        code: 'PAPER_RESPLIT_LOCKED',
        message: '该整卷已有 OCR 转写/批改内容，不能重新切分；如需重切请先删除本次整卷提交由学员重新上传',
        detail: { submission_id: row.id, state: state }
      }
    }
  }
  return { ok: true }
}

/* ------------------------------------------------------------------ */
/* 整卷后台处理队列：与学员端完全解耦，提交成功即入队，服务端按队列处理    */
/* ------------------------------------------------------------------ */

/** 单页识别并发（并发 B：同一份整卷内最多同时处理 3 页；合并调用后每页约 1 次视觉，合并失败才回退 2 次） */
const PAPER_BG_PAGE_CONCURRENCY = 3

/** 队列任务并发（后台队列同时最多处理 4 份整卷提交；并发 A 从 2 提到 4，页并发仍 2） */
const PAPER_QUEUE_JOB_CONCURRENCY = 4

/** 单次队列处理预算：到点停止并让出，等下一次触发续跑（HTTP 函数超时 60s，留足余量） */
const PAPER_QUEUE_BUDGET_MS = 25000

const PAPER_LEASE_TTL_MS = 45000

const PAPER_MAX_ATTEMPTS = 3

const PAPER_FAILED_RETRY_GAP_MS = 15000

const PAPER_TRIGGER_THROTTLE_MS = 1200

const paperBgState = {
  inFlight: new Set(),
  workerRunning: false,
  lastTriggerAt: 0,
  continueTimer: null
}

async function runPaperBackgroundProcessing(parentId, options) {
  const id = String(parentId || '').trim()
  if (!id) return { ok: false, error: '缺少整卷提交 ID' }
  if (paperBgState.inFlight.has(id)) return { ok: false, skipped: true, reason: 'in_flight', pending: null }
  paperBgState.inFlight.add(id)
  const opts = options && typeof options === 'object' ? options : {}
  const budgetMs = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : 0
  const startedAt = Date.now()
  const token = 'bg_' + require('node:crypto').randomBytes(8).toString('hex')
  let leaseHeld = false
  let queueActivated = false
  try {
    const { db } = await getDb()
    const submissions = await tableOf('submissions')
    const pagesTable = await tableOf('submission_pages')
    const events = await tableOf('submission_events')
    const initial = await paperBgReadParent(db, submissions, id)
    if (!initial) return { ok: false, error: '整卷提交不存在' }
    let parentData0 = initial.data
    if (String(parentData0.state || '') !== 'queued_initial' || parentData0.is_deleted === true) {
      return { ok: true, skipped: true, done: parentData0.split_done === true, pending: 0 }
    }
    if (!paperSubmissionLib.isPaperSubmissionData(parentData0)) return { ok: false, error: '该提交不是整卷提交' }
    // 重新切分：仅老师/管理员手动触发（resplit=true）且尚未开始批改；作废旧切片后按新规则重新判方向/识别/切分
    if (parentData0.split_done === true) {
      if (opts.resplit !== true) return { ok: true, skipped: true, done: true, pending: 0 }
      const guard = await paperBgResplitGuard(db, submissions, id)
      if (!guard.ok) return { ok: false, error: guard.message, code: guard.code, detail: guard.detail || null }
      await discardPaperChildren(db, submissions, id)
      const resetAt = new Date().toISOString()
      const resetData = Object.assign({}, parentData0, {
        split_done: false,
        queue_active: true,
        page_assignments: [],
        question_splits: [],
        child_submission_ids: [],
        auto_processing: {
          status: 'queued',
          queued_at: resetAt,
          updated_at: resetAt,
          total_pages: Number(parentData0.auto_processing && parentData0.auto_processing.total_pages) || Number(parentData0.page_count) || 0,
          done_pages: 0,
          attempts: 0,
          note: '手动重新切分：重新判断方向并识别题目与裁切区域'
        }
      })
      const resetRes = await db
        .from(submissions)
        .update({ data: resetData, updated_at: resetAt })
        .eq('id', id)
      if (resetRes.error) {
        logInternalError('paper resplit reset parent', resetRes.error)
        return { ok: false, error: '重新切分重置提交失败，请重试', code: 'PAPER_RESPLIT_FAILED' }
      }
      parentData0 = resetData
    }
    const auto0 = paperBgAutoOf(parentData0)
    const lock = auto0.lease && typeof auto0.lease === 'object' ? auto0.lease : null
    if (lock && lock.token !== token && paperBgLeaseFresh(auto0)) {
      return { ok: false, skipped: true, reason: 'locked', pending: null }
    }
    const attempts0 = Number(auto0.attempts) || 0
    if (String(auto0.status || '') === 'failed' && attempts0 >= PAPER_MAX_ATTEMPTS && opts.resetAttempts !== true) {
      return { ok: false, skipped: true, reason: 'attempts_exhausted', pending: null }
    }
    const ctx = paperBgCtxFromParent(parentData0)
    if (!ctx.uid || !ctx.classId) {
      await paperBgMarkFailed(db, submissions, events, id, '整卷提交缺少学员或班级信息，无法后台处理')
      return { ok: false, error: '整卷提交缺少学员或班级信息' }
    }
    const info = await loadPaperContextForStudent(ctx, String(parentData0.paper_id || ''))
    if (!info.ok) {
      const message = String(info.message || '读取试卷题目失败')
      await paperBgMarkFailed(db, submissions, events, id, message)
      return { ok: false, error: message }
    }
    await paperBgPatchAuto(db, submissions, id, function (auto) {
      auto.status = 'processing'
      auto.started_at = auto.started_at || new Date().toISOString()
      auto.lease = { token: token, at: new Date().toISOString() }
      if (opts.resetAttempts === true) auto.attempts = 0
      delete auto.error
      delete auto.failed_at
      return auto
    })
    leaseHeld = true
    // 进入实际处理即标记在队列中（涵盖手动重试/整卷批阅读取/恢复等直接 kick 的旧记录：即使原记录缺少 queue_active 也会被重新纳入队列续跑）
    if (!queueActivated) {
      queueActivated = true
      await paperBgSetQueueActive(db, submissions, id, true)
    }

    let pages = await loadPaperSourcePages(db, pagesTable, id)
    if (!pages.length) {
      await paperBgMarkFailed(db, submissions, events, id, '整卷提交没有可处理的作答图片')
      leaseHeld = false
      return { ok: false, error: '整卷提交没有可处理的作答图片' }
    }
    let pendingPages = pages.filter(paperBgPagePending)
    // 重新切分（老师/管理员显式操作）：重置全部页的方向+归属结果，重新判方向（从原图重新派生）并识别；
    // 失败重试：只在「所有页都已识别过」（失败发生在最终归属/切分阶段）时才清空归属重新识别，且保留已转正方向；
    // 若仍有未处理完的页（例如某页方向请求超时），直接续跑未完成的页，不把已完成页重跑一遍导致超时。
    if (opts.resplit === true) {
      await paperBgResetAssignments(db, pagesTable, pages, { resetOrientation: true })
      pages = await loadPaperSourcePages(db, pagesTable, id)
      pendingPages = pages.filter(paperBgPagePending)
    } else if (
      (opts.resetAttempts === true || opts.resetAssignments === true) &&
      pendingPages.length === 0
    ) {
      await paperBgResetAssignments(db, pagesTable, pages, { resetOrientation: false })
      pages = await loadPaperSourcePages(db, pagesTable, id)
      pendingPages = pages.filter(paperBgPagePending)
    }
    const processingDeadline = budgetMs > 0 ? startedAt + budgetMs : 0
    while (pendingPages.length > 0) {
      // 到预算就不再开始新一批（单批内仍会把已开始的页做完），避免超出函数/网关时限导致客户端读不到响应
      if (processingDeadline && Date.now() >= processingDeadline) break
      // 租约续期（并发 A）：单批最多 35s 视觉超时，45s TTL 在长批里会过期被别的实例抢；每批开始前刷新 lease.at
      await paperBgPatchAuto(db, submissions, id, function (auto) {
        if (auto.lease && auto.lease.token === token) auto.lease.at = new Date().toISOString()
        return auto
      })
      const batch = pendingPages.slice(0, PAPER_BG_PAGE_CONCURRENCY)
      const batchResults = await Promise.all(
        batch.map(async function (page) {
          try {
            const result = await autoAnalyzePaperPages(db, pagesTable, events, ctx, info, [page], {
              allowVision: true
            })
            return { page: page, result: result }
          } catch (error) {
            return {
              page: page,
              result: {
                ok: false,
                code: (error && error.code) || 'AUTO_ANALYZE_FAILED',
                message: (error && error.message) || '后台识别失败'
              }
            }
          }
        })
      )
      const failed = batchResults.find(function (item) {
        return !item.result || item.result.ok !== true
      })
      if (failed) {
        const errResult = failed.result || {}
        const pageNo = Number(paperPageDataOf(failed.page).page_no) || 1
        const rawMessage = String(errResult.message || '后台识别失败')
        const message = rawMessage.indexOf('第 ' + pageNo + ' 页') === 0 ? rawMessage : '第 ' + pageNo + ' 页：' + rawMessage
        await paperBgMarkFailed(db, submissions, events, id, message)
        leaseHeld = false
        return { ok: false, error: message, code: errResult.code || 'AUTO_ANALYZE_FAILED' }
      }
      pages = await loadPaperSourcePages(db, pagesTable, id)
      pendingPages = pages.filter(paperBgPagePending)
      const total = pages.length
      const done = total - pendingPages.length
      await paperBgPatchAuto(db, submissions, id, function (auto) {
        auto.status = 'processing'
        auto.total_pages = total
        auto.done_pages = done
        auto.lease = { token: token, at: new Date().toISOString() }
        return auto
      })
      if (budgetMs > 0 && Date.now() - startedAt >= budgetMs) break
    }

    if (pendingPages.length > 0) {
      await paperBgReleaseLease(db, submissions, id, token)
      leaseHeld = false
      return { ok: true, done: false, pending: pendingPages.length, total: pages.length }
    }

    // 全部页就绪：按已存储的识别结果统一做题目归属并切分
    const storedModelResults = {}
    pages.forEach(function (page) {
      const pd = paperPageDataOf(page)
      const pid = String(page.id || page.page_id || '')
      if (!pid) return
      const map = Array.isArray(pd.auto_question_map) ? pd.auto_question_map : []
      storedModelResults[pid] = {
        rotate: 0,
        confidence: Number(pd.orientation_confidence) || 0.9,
        items: map.map(function (item) {
          return { label: String((item && item.question_id) || ''), crop: item && item.crop ? item.crop : null }
        })
      }
    })
    let collective = paperAutoAssignLib.planAutoAssignments({
      pages: pages.map(function (page) {
        return { id: page.id || page.page_id || '' }
      }),
      questions: publishedQuestionsOf(info),
      modelResults: storedModelResults
    })
    // 第一轮识别有题目未被任何页覆盖：用「只含缺失题目」的提示词逐页再找一次并合并切片
    if (
      collective.uncoveredQuestionIds.length > 0 &&
      collective.missingPages === 0 &&
      (budgetMs === 0 || Date.now() - startedAt < budgetMs * 0.5)
    ) {
      try {
        const runtime = await readOrientationVisionRuntime()
        if (runtime) {
          const supplemented = await paperBgSupplementUncovered(
            db,
            pagesTable,
            info,
            pages,
            collective.uncoveredQuestionIds,
            runtime,
            {
              touch: function () {
                return paperBgPatchAuto(db, submissions, id, function (auto) {
                  if (auto.lease && auto.lease.token === token) auto.lease.at = new Date().toISOString()
                  return auto
                })
              }
            }
          )
          if (supplemented.added > 0) {
            pages = await loadPaperSourcePages(db, pagesTable, id)
            const rebuilt = {}
            pages.forEach(function (page) {
              const pd = paperPageDataOf(page)
              const pid = String(page.id || page.page_id || '')
              if (!pid) return
              const map = Array.isArray(pd.auto_question_map) ? pd.auto_question_map : []
              rebuilt[pid] = {
                rotate: 0,
                confidence: Number(pd.orientation_confidence) || 0.9,
                items: map.map(function (item) {
                  return { label: String((item && item.question_id) || ''), crop: item && item.crop ? item.crop : null }
                })
              }
            })
            collective = paperAutoAssignLib.planAutoAssignments({
              pages: pages.map(function (page) {
                return { id: page.id || page.page_id || '' }
              }),
              questions: publishedQuestionsOf(info),
              modelResults: rebuilt
            })
          }
        }
      } catch (error) {
        logInternalError('paper background supplement pass', error)
      }
    }
    if (collective.missingPages > 0) {
      const message = '有 ' + collective.missingPages + ' 页作答图片未识别出所属题目'
      await paperBgMarkFailed(db, submissions, events, id, message)
      leaseHeld = false
      return { ok: false, error: message, code: 'AUTO_ASSIGN_INCOMPLETE' }
    }
    // 补救后仍有题目找不到作答区域（学员该题未作答、作答在别的照片里、或模型始终没框到）：
    // 不再让整卷一直失败——先按已识别的题目切分（其余题目可正常批阅），把缺失题号记进
    // auto_processing.uncovered_question_ids / uncovered_question_nos，由老师/管理员页面提示确认。
    const uncoveredQuestionIds = collective.uncoveredQuestionIds.slice()
    const uncoveredNames = uncoveredQuestionIds.map(function (qid) {
      const q = info.questionMap && info.questionMap[qid] ? info.questionMap[qid].data || {} : {}
      return String(q.question_no || qid).slice(0, 20)
    })
    if (uncoveredQuestionIds.length > 0) {
      logInternalError(
        'paper background uncovered questions',
        new Error(uncoveredQuestionIds.length + ' 题未识别到作答区域（' + uncoveredNames.join('、') + '），按已识别题目先切分')
      )
    }
    const plan = paperSubmissionLib.planPageSplits({
      pages: pages,
      splits: collective.assignments,
      question_ids: info.publishedIds
    })
    if (!plan.ok) {
      const message = String(plan.message || '后台按题切分失败')
      await paperBgMarkFailed(db, submissions, events, id, message)
      leaseHeld = false
      return { ok: false, error: message, code: plan.code }
    }
    const reportByPage = {}
    collective.pageReports.forEach(function (item) {
      reportByPage[item.page_id] = item
    })
    const orientationReport = pages.map(function (page, index) {
      const pd = paperPageDataOf(page)
      const pid = String(page.id || page.page_id || '')
      const planReport = reportByPage[pid] || { source: 'missing', uncertain: true, question_ids: [] }
      return {
        page_id: pid,
        page_no: Number(pd.page_no) || index + 1,
        rotate: Number(pd.auto_rotate) || 0,
        source: planReport.source === 'vision' ? 'vision' : 'missing',
        confidence: Number(pd.orientation_confidence) || 0,
        uncertain: Boolean(planReport.uncertain),
        question_ids: Array.isArray(planReport.question_ids) ? planReport.question_ids : []
      }
    })
    const splitAt = new Date().toISOString()
    const freshParent = await paperBgReadParent(db, submissions, id)
    if (!freshParent) return { ok: false, error: '整卷提交不存在' }
    const applied = await applyPaperSplit(
      db,
      submissions,
      pagesTable,
      events,
      ctx,
      freshParent.row,
      freshParent.data,
      info,
      plan,
      orientationReport,
      { childState: 'queued_initial', at: splitAt }
    )
    if (!applied.ok) {
      const message = String(applied.message || '后台按题切分失败')
      await paperBgMarkFailed(db, submissions, events, id, message)
      leaseHeld = false
      return { ok: false, error: message, code: applied.code || 'PAPER_SPLIT_FAILED' }
    }
    const finishedAt = new Date().toISOString()
    await paperBgPatchAuto(db, submissions, id, function (auto) {
      auto.status = 'done'
      auto.finished_at = finishedAt
      auto.total_pages = plan.total_pages
      auto.done_pages = pages.length
      auto.rotated_count = orientationReport.filter(function (item) {
        return item.rotate !== 0
      }).length
      auto.question_count = applied.splitMeta.length
      auto.page_count = plan.total_pages
      auto.slice_count = plan.total_assignments
      auto.pages = orientationReport
      auto.uncovered_question_ids = uncoveredQuestionIds
      auto.uncovered_question_nos = uncoveredNames
      auto.uncovered_count = uncoveredQuestionIds.length
      auto.lease = null
      auto.error = ''
      return auto
    })
    leaseHeld = false
    return {
      ok: true,
      done: true,
      question_count: applied.splitMeta.length,
      page_count: plan.total_pages,
      slice_count: plan.total_assignments,
      uncovered_question_ids: uncoveredQuestionIds,
      uncovered_question_nos: uncoveredNames
    }
  } catch (error) {
    logInternalError('paper background process', error)
    try {
      const { db } = await getDb()
      const submissions = await tableOf('submissions')
      const events = await tableOf('submission_events')
      await paperBgMarkFailed(db, submissions, events, id, (error && error.message) || '后台处理异常')
    } catch (inner) {
      /* ignore */
    }
    return { ok: false, error: (error && error.message) || '后台处理异常' }
  } finally {
    if (leaseHeld) {
      try {
        const { db } = await getDb()
        const submissions = await tableOf('submissions')
        await paperBgReleaseLease(db, submissions, id, token)
      } catch (error) {
        /* ignore */
      }
    }
    paperBgState.inFlight.delete(id)
  }
}


module.exports = {
  PAPER_BG_PAGE_CONCURRENCY,
  PAPER_FAILED_RETRY_GAP_MS,
  PAPER_LEASE_TTL_MS,
  PAPER_MAX_ATTEMPTS,
  PAPER_QUEUE_BUDGET_MS,
  PAPER_QUEUE_JOB_CONCURRENCY,
  PAPER_TRIGGER_THROTTLE_MS,
  paperBgAutoOf,
  paperBgCtxFromParent,
  paperBgEligible,
  paperBgLeaseFresh,
  paperBgMarkFailed,
  paperBgPagePending,
  paperBgPatchAuto,
  paperBgReadParent,
  paperBgReleaseLease,
  paperBgResetAssignments,
  paperBgResplitGuard,
  paperBgSetQueueActive,
  paperBgState,
  paperBgSupplementUncovered,
  runPaperBackgroundProcessing
}
