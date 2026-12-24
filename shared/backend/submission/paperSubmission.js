'use strict'

/**
 * 整卷提交（整份试卷一次上传，再按题目切分）的纯逻辑。
 *
 * 数据模型（复用 submissions / submission_pages，不新增集合）：
 * - 父提交（submission_mode='paper'）：代表学员本次「整卷提交」，question_id 为空，
 *   保存 paper_id、class_id、题量、整卷原件（parent_pages）、按题切分归属 page_assignments；
 * - 整卷原件页（page_role='paper_source'）：学员上传并旋转/裁剪后的整卷作答图片，始终留在父提交下；
 * - 子提交（submission_mode='paper_child'、paper_submission_id=父 id）：每道有作答的题目一条，
 *   带 assignment/rubric 快照与该题的作答页；老师 AI 初批与审核逐题走既有流程；
 * - 子提交页（page_role='paper_derived'）：按切分归属从整卷原件派生（保留 source_page_id 与
 *   crop 区域；一页包含多题时同一原图可派生到多道题，多页拼一题时按上传顺序重排 page_no）。
 *
 * 切分规则（适应真实拍照）：
 * - 一张图片可同时属于多个题目（一图多题，按 crop 区域区分）；
 * - 同一题目可接收多张图片（多图拼一题，按原图上传顺序排序）；
 * - 每张图片至少归属一个题目，同一 (page, question) 不重复。
 */

const PAPER_SUBMISSION_MODE = 'paper'
const PAPER_CHILD_MODE = 'paper_child'
const PAPER_PAGE_ROLE_SOURCE = 'paper_source'
const PAPER_PAGE_ROLE_DERIVED = 'paper_derived'
const MAX_PAPER_PAGES = 12
const MIN_CROP_SIDE = 0.02

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isPaperSubmissionData(data) {
  const d = isPlainObject(data) ? data : {}
  if (d.submission_mode === PAPER_SUBMISSION_MODE) return true
  return !d.question_id && Boolean(d.paper_id) && Array.isArray(d.assignment_ids)
}

function isPaperChildData(data) {
  const d = isPlainObject(data) ? data : {}
  return d.submission_mode === PAPER_CHILD_MODE || Boolean(d.paper_submission_id && String(d.paper_submission_id).trim())
}

/** 题号排序键：优先 question_no 中的数字，其次 sort_order / created_at 兜底 999 */
function paperQuestionSortKey(row) {
  const d = isPlainObject(row && row.data) ? row.data : isPlainObject(row) ? row : {}
  const match = String(d.question_no || '').match(/(\d+)/)
  if (match) return Number(match[1])
  const order = Number(d.sort_order)
  if (Number.isFinite(order)) return order
  return 999
}

function sortQuestionRows(rows) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : []
  return list.slice().sort(function (a, b) {
    const ka = paperQuestionSortKey(a)
    const kb = paperQuestionSortKey(b)
    if (ka !== kb) return ka - kb
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''))
  })
}

function round5(value) {
  return Math.round(value * 100000) / 100000
}

/**
 * 归一裁切区域：标准形制为归一化坐标 { x, y, width, height }（0..1，相对整张原图）。
 * 兼容四边裁剪写法 { left, top, right, bottom }（同样为 0..1 比例，语义为「裁掉多少」）。
 * 返回 null 表示非法或空区域；调用方据是否传了 crop 字段区分「未裁切」与「非法」。
 */
function normalizeCrop(raw) {
  if (!isPlainObject(raw)) return null
  let x
  let y
  let width
  let height
  if (
    raw.width !== undefined ||
    raw.height !== undefined ||
    raw.x !== undefined ||
    raw.y !== undefined
  ) {
    x = Number(raw.x)
    y = Number(raw.y)
    width = Number(raw.width)
    height = Number(raw.height)
  } else if (
    raw.left !== undefined ||
    raw.top !== undefined ||
    raw.right !== undefined ||
    raw.bottom !== undefined
  ) {
    const left = Number(raw.left) || 0
    const top = Number(raw.top) || 0
    const right = Number(raw.right) || 0
    const bottom = Number(raw.bottom) || 0
    if (
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(right) ||
      !Number.isFinite(bottom) ||
      left < 0 ||
      top < 0 ||
      right < 0 ||
      bottom < 0 ||
      left + right >= 1 ||
      top + bottom >= 1
    ) {
      return null
    }
    x = left
    y = top
    width = 1 - left - right
    height = 1 - top - bottom
  } else {
    return null
  }

  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    x < 0 ||
    y < 0 ||
    width < MIN_CROP_SIDE ||
    height < MIN_CROP_SIDE ||
    x + width > 1.0001 ||
    y + height > 1.0001
  ) {
    return null
  }
  return {
    x: round5(Math.max(0, x)),
    y: round5(Math.max(0, y)),
    width: round5(Math.min(1 - x, width)),
    height: round5(Math.min(1 - y, height))
  }
}

/** 四边裁剪百分比（0–100，裁掉比例）转标准 crop 对象；用于前端/后端统一换算 */
function cropFromEdges(leftPct, topPct, rightPct, bottomPct) {
  const l = Number(leftPct) || 0
  const t = Number(topPct) || 0
  const r = Number(rightPct) || 0
  const b = Number(bottomPct) || 0
  return normalizeCrop({ left: l / 100, top: t / 100, right: r / 100, bottom: b / 100 })
}

function hasCropInput(raw) {
  return raw !== undefined && raw !== null && raw !== '' && isPlainObject(raw)
}

/**
 * 校验并规划「按题目切分」：splits = [{ page_id, question_id, crop? }]。
 * - 必须覆盖本批次全部页（每页至少一个题目）；
 * - 一张页可属于多个题目（一图多题）；同一 (page, question) 可拆出多个 crop 切片（一题多块）；
 * - 同一题目可接收多张页（多图拼一题）；
 * - question_id 必须属于本卷已发布题目；
 * - 结果按题目顺序 + 页上传顺序（upload_seq，缺省用原 page_no）分组。
 *
 * @returns {{ok:boolean, code?:string, message?:string, detail?:object, groups?:Array, assignments?:Array}}
 */
function planPageSplits(input) {
  const safe = isPlainObject(input) ? input : {}
  const pages = Array.isArray(safe.pages) ? safe.pages.filter(Boolean) : []
  const rawSplits = Array.isArray(safe.splits) ? safe.splits : []
  const questionIds = Array.isArray(safe.question_ids)
    ? safe.question_ids.map(function (id) { return String(id || '') })
    : []

  if (!pages.length) {
    return { ok: false, code: 'NO_PAGES', message: '还没有可切分的作答图片，请先上传整卷图片' }
  }
  const pageById = {}
  pages.forEach(function (row) {
    const id = String((row && (row.id || row._id || row.page_id)) || '')
    if (id) pageById[id] = row
  })

  const assignments = []
  const assignedPages = {}
  for (let i = 0; i < rawSplits.length; i += 1) {
    const item = isPlainObject(rawSplits[i]) ? rawSplits[i] : {}
    const pageId = String(item.page_id || item.pageId || '').trim()
    const questionId = String(item.question_id || item.questionId || '').trim()
    if (!pageId || !questionId) {
      return {
        ok: false,
        code: 'SPLIT_INVALID',
        message: '切分项必须包含 page_id 与 question_id',
        detail: { index: i }
      }
    }
    if (!pageById[pageId]) {
      return {
        ok: false,
        code: 'SPLIT_PAGE_NOT_FOUND',
        message: '切分项引用的作答图片不属于本次整卷提交',
        detail: { index: i, page_id: pageId }
      }
    }
    if (questionIds.indexOf(questionId) === -1) {
      return {
        ok: false,
        code: 'SPLIT_QUESTION_NOT_FOUND',
        message: '切分目标题目不属于本卷已发布题目',
        detail: { index: i, question_id: questionId, allowed: questionIds.slice() }
      }
    }
    let crop = null
    if (hasCropInput(item.crop)) {
      crop = normalizeCrop(item.crop)
      if (!crop) {
        return {
          ok: false,
          code: 'SPLIT_CROP_INVALID',
          message: '按题裁切区域不合法：裁切后区域至少保留原图的 2%，且不能超出图片范围',
          detail: { index: i, page_id: pageId, question_id: questionId, crop: item.crop }
        }
      }
    }
    assignments.push({
      page_id: pageId,
      question_id: questionId,
      crop: crop,
      order: i
    })
    if (!assignedPages[pageId]) assignedPages[pageId] = true
  }

  const missing = []
  pages.forEach(function (row) {
    const id = String((row && (row.id || row._id || row.page_id)) || '')
    if (id && !assignedPages[id]) missing.push(id)
  })
  if (missing.length) {
    return {
      ok: false,
      code: 'SPLIT_INCOMPLETE',
      message: '还有 ' + missing.length + ' 张图片没有指定所属题目，请全部切分后再保存',
      detail: { missing_page_ids: missing }
    }
  }

  // 切片排序基准：以来源整卷页的 page_no 为准（与界面「整卷第 N 页」一致），
  // 缺省回退 upload_seq，最后回退页在列表中的位置。
  const pageOrderOf = function (row, index) {
    const d = isPlainObject(row && row.data) ? row.data : isPlainObject(row) ? row : {}
    const pno = Number(d.page_no)
    if (Number.isFinite(pno) && pno > 0) return pno
    const seq = Number(d.upload_seq)
    if (Number.isFinite(seq) && seq > 0) return seq
    return index + 1
  }
  const pageIndexMap = {}
  pages.forEach(function (row, index) {
    const id = String((row && (row.id || row._id || row.page_id)) || '')
    if (id) pageIndexMap[id] = index
  })

  const groups = []
  questionIds.forEach(function (qid) {
    const group = []
    assignments.forEach(function (item) {
      if (item.question_id !== qid) return
      const row = pageById[item.page_id]
      const index = pageIndexMap[item.page_id] || 0
      const d = isPlainObject(row && row.data) ? row.data : isPlainObject(row) ? row : {}
      group.push({
        page_row: row,
        page_id: item.page_id,
        data: d,
        seq: pageOrderOf(row, index),
        order: item.order,
        crop: item.crop
      })
    })
    if (group.length) {
      const cropY = function (entry) {
        const c = entry && entry.crop && typeof entry.crop === 'object' ? entry.crop : null
        return c && Number.isFinite(Number(c.y)) ? Number(c.y) : -1
      }
      const cropX = function (entry) {
        const c = entry && entry.crop && typeof entry.crop === 'object' ? entry.crop : null
        return c && Number.isFinite(Number(c.x)) ? Number(c.x) : -1
      }
      const cropH = function (entry) {
        const c = entry && entry.crop && typeof entry.crop === 'object' ? entry.crop : null
        return c && Number.isFinite(Number(c.height)) ? Number(c.height) : 1
      }
      group.sort(function (a, b) {
        // 1) 先按来源整卷页号（跨页切片：整卷第 1 页在前，第 2 页在后）
        if (a.seq !== b.seq) return a.seq - b.seq
        const ay = cropY(a)
        const by = cropY(b)
        const ax = cropX(a)
        const bx = cropX(b)
        if (ay < 0 && by >= 0) return -1
        if (by < 0 && ay >= 0) return 1
        if (ay >= 0 && by >= 0) {
          // 2) 同一页多块：上下关系（无纵向重叠）按 y 从上到下；
          //    左右并排（纵向重叠超过较矮块高度的 50%）按 x 从左到右。
          const aBottom = ay + cropH(a)
          const bBottom = by + cropH(b)
          const overlap = Math.min(aBottom, bBottom) - Math.max(ay, by)
          const minH = Math.max(1e-6, Math.min(cropH(a), cropH(b)))
          if (overlap / minH > 0.5) {
            if (ax !== bx) return ax - bx
          } else if (ay !== by) {
            return ay - by
          }
        }
        // 3) 完全相同位置时按模型返回顺序
        return a.order - b.order
      })
      groups.push({ question_id: qid, pages: group })
    }
  })

  return {
    ok: true,
    groups: groups,
    assignments: assignments.map(function (item) {
      return { page_id: item.page_id, question_id: item.question_id, crop: item.crop }
    }),
    total_pages: pages.length,
    total_assignments: assignments.length
  }
}

/** 汇总子提交上的最终分/满分（只读求和，用于父提交展示与报告） */
function sumPaperScores(children) {
  const list = Array.isArray(children) ? children.filter(Boolean) : []
  let finalScore = 0
  let maxScore = 0
  let hasFinal = false
  list.forEach(function (child) {
    const d = isPlainObject(child && child.data) ? child.data : isPlainObject(child) ? child : {}
    const max = Number(d.max_score)
    if (Number.isFinite(max)) maxScore += max
    if (d.final_score !== null && d.final_score !== undefined && d.final_score !== '') {
      const fin = Number(d.final_score)
      if (Number.isFinite(fin)) {
        finalScore += fin
        hasFinal = true
      }
    }
  })
  return {
    final_score: hasFinal ? Math.round(finalScore * 1000) / 1000 : null,
    max_score: Math.round(maxScore * 1000) / 1000
  }
}

module.exports = {
  PAPER_SUBMISSION_MODE,
  PAPER_CHILD_MODE,
  PAPER_PAGE_ROLE_SOURCE,
  PAPER_PAGE_ROLE_DERIVED,
  MAX_PAPER_PAGES,
  MIN_CROP_SIDE,
  isPaperSubmissionData,
  isPaperChildData,
  paperQuestionSortKey,
  sortQuestionRows,
  normalizeCrop,
  cropFromEdges,
  planPageSplits,
  sumPaperScores
}
