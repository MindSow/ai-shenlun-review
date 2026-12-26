/**
 * 整卷提交 / 整卷批阅的纯逻辑（无 I/O，前后端语义一致，便于单测）。
 *
 * 两种提交方式并存：
 * 1. 逐题提交：沿用每题各自的提交记录（submission per assignment）；
 * 2. 整份提交：学员一次上传整卷作答图片 → 按题目切分（每页指定所属题）→
 *    落到各题的切分子提交（question_id 有值）→ 老师按整卷逐题 OCR / 初批 / 终审 →
 *    全部题目确认后生成整卷报告。
 *
 * 本模块只做页面状态归一、切分规划与分组，不读写任何数据。
 */

export const PAPER_SUBMISSION_MODE = 'paper'
export const PAPER_CHILD_MODE = 'paper_child'
/** 整卷一次上传页数上限（与后端 MAX_PAPER_PAGES 保持一致） */
export const MAX_PAPER_PAGES = 12

export const PAPER_REPORTED_STATES = Object.freeze([
  'final_reviewed',
  'annotating',
  'reporting',
  'read'
])

export function isPaperSubmission(item) {
  if (!item || typeof item !== 'object') return false
  if (item.submission_mode === PAPER_SUBMISSION_MODE) return true
  return Boolean(item.is_paper_submission)
}

export function isPaperChild(item) {
  if (!item || typeof item !== 'object') return false
  if (item.submission_mode === PAPER_CHILD_MODE) return true
  return Boolean(item.paper_submission_id && String(item.paper_submission_id).trim())
}

function text(value, fallback = '') {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number') return String(value)
  return fallback
}

export function questionOptionLabel(question, index = 0) {
  const no = text(question && question.question_no) || `第 ${index + 1} 题`
  const title = text(question && (question.title || question.name))
  return title ? `${no} · ${title}` : no
}

/** 题目下拉选项（只列已发布给本班的题；整卷切分只能落到已发布题目） */
export function questionOptionList(questions) {
  const list = Array.isArray(questions) ? questions.filter(Boolean) : []
  return list.map((q, index) => ({
    value: String(q.question_id || q.id || q._id || ''),
    label: questionOptionLabel(q, index),
    published: q.published !== false
  }))
}

function pageIdOf(page, index) {
  return String((page && (page.page_id || page._id || page.id)) || `page-${index + 1}`)
}

function pageOrderOf(page, index) {
  const seq = Number(page && (page.upload_seq || page.page_no))
  return Number.isFinite(seq) && seq > 0 ? seq : index + 1
}

/**
 * 把所有整卷图片归一展示（尚未切分的父页 + 已切分到各题的页）。
 * 每项带 question_id / question_no（未切分为空）。
 */
export function mergePaperPages(parentPages, children) {
  const seen = {}
  const out = []
  const push = (page, index, extra) => {
    if (!page) return
    const id = pageIdOf(page, index)
    if (!id || seen[id]) return
    seen[id] = true
    const entry = Object.assign(
      {
        page_id: id,
        page_no: Number(page.page_no) || index + 1,
        upload_seq: pageOrderOf(page, index),
        image_data: String(page.image_data || ''),
        name: text(page.name),
        width: Number(page.width) || 0,
        height: Number(page.height) || 0,
        question_id: '',
        question_no: ''
      },
      extra || {}
    )
    if (!entry.image_data) return
    out.push(entry)
  }
  ;(Array.isArray(parentPages) ? parentPages : []).forEach((page, index) => {
    push(page, index, { question_id: '', question_no: '' })
  })
  ;(Array.isArray(children) ? children : []).forEach((child) => {
    const qid = String((child && (child.question_id || (child.submission && child.submission.question_id))) || '')
    const qno = text(child && (child.question_no || (child.submission && child.submission.question_no)))
    const pages = child && Array.isArray(child.pages) ? child.pages : []
    pages.forEach((page, index) => {
      push(page, index, { question_id: qid, question_no: qno })
    })
  })
  return out.sort((a, b) => a.upload_seq - b.upload_seq || a.page_no - b.page_no)
}

/**
 * 默认切分规划：
 * - 已有切分（fromChildren）优先保留；
 * - 否则若页数 === 题目数，按顺序一页一题自动预选；
 * - 只有一道题时全部页归该题；
 * - 其它情况留空，交给学员逐页选择，避免错误归档。
 */
export function buildDefaultSplits(pages, questions, existingSplits) {
  const map = {}
  const pageList = Array.isArray(pages) ? pages.filter(Boolean) : []
  const qList = Array.isArray(questions) ? questions.filter(Boolean) : []
  const qids = qList.map((q) => String(q.question_id || q.id || q._id || '')).filter(Boolean)
  const valid = (qid) => qids.indexOf(String(qid || '')) !== -1

  if (existingSplits && typeof existingSplits === 'object') {
    const entries = Array.isArray(existingSplits)
      ? existingSplits.map((item) => [item && (item.page_id || item.pageId), item && (item.question_id || item.questionId)])
      : Object.keys(existingSplits).map((key) => [key, existingSplits[key]])
    const knownPageIds = pageList.map((page, index) => pageIdOf(page, index))
    entries.forEach(([pid, qid]) => {
      if (!pid || !qid) return
      const pageId = knownPageIds.indexOf(String(pid)) !== -1
        ? String(pid)
        : (() => {
            const hit = pageList.find((p, i) => String((p && (p.page_id || p._id || p.id)) || '') === String(pid))
            return hit ? String(pid) : ''
          })()
      if (pageId && valid(qid)) map[pageId] = String(qid)
    })
    if (Object.keys(map).length > 0) return map
  }

  if (pageList.length > 0 && qList.length === 1 && qids.length === 1) {
    pageList.forEach((page, index) => {
      map[pageIdOf(page, index)] = qids[0]
    })
    return map
  }
  if (pageList.length > 0 && pageList.length === qList.length) {
    pageList.forEach((page, index) => {
      const qid = qids[index]
      if (qid) map[pageIdOf(page, index)] = qid
    })
  }
  return map
}

/** 把页面映射转成后端 splits 数组（仅包含已指定题目的页，按页序） */
export function splitsPayload(pages, splitMap) {
  const pageList = Array.isArray(pages) ? pages.filter(Boolean) : []
  const map = splitMap && typeof splitMap === 'object' ? splitMap : {}
  const out = []
  pageList.forEach((page, index) => {
    const pid = pageIdOf(page, index)
    const qid = map[pid] ? String(map[pid]) : ''
    if (pid && qid) out.push({ page_id: pid, question_id: qid })
  })
  return out
}

/**
 * 校验切分完整性：每张图都必须指定所属题目，且题目必须属于本卷已发布题。
 * @returns {{ok:boolean, missing:string[], invalid:string[], assignedCount:number}}
 */
/**
 * 作答切片展示顺序比较器（纯函数，前后端展示共用同一阅读顺序）：
 * 1) 仅当老师/管理员手动调整过顺序（paper.slice.reorder 会写 slice_order_at）时，按 slice_order；
 *    自动切分时写入的 slice_order 只是生成顺序（曾出现与来源整卷页号相反，导致跨页题两页颠倒），
 *    未手动调整过时不参与排序；
 * 2) 跨页按来源整卷页号（source_page_no，缺省 page_no）升序；
 * 3) 同一来源页多块切片：上下关系（纵向重叠 ≤ 较矮块 50%）按 y 从上到下；
 *    左右并排（纵向大面积重叠）按 x 从左到右；
 * 4) 最后按切片页号 page_no、id 稳定排序。
 */
export function compareAnswerPages(a, b) {
  const left = a && typeof a === 'object' ? a : {}
  const right = b && typeof b === 'object' ? b : {}
  // 手动调整过的顺序优先（两边都带手动标记才生效，避免与未调整页混排时错位）
  if (left.slice_order_at && right.slice_order_at) {
    const sa = Number(left.slice_order)
    const sb = Number(right.slice_order)
    const hasSa = Number.isFinite(sa) && sa > 0
    const hasSb = Number.isFinite(sb) && sb > 0
    if (hasSa && hasSb && sa !== sb) return sa - sb
  }
  const orderOf = (page) => {
    const src = Number(page.source_page_no)
    if (Number.isFinite(src) && src > 0) return src
    const no = Number(page.page_no)
    return Number.isFinite(no) && no > 0 ? no : 0
  }
  const oa = orderOf(left)
  const ob = orderOf(right)
  if (oa !== ob) return oa - ob
  const crop = (page) => (page && page.crop && typeof page.crop === 'object' ? page.crop : null)
  const ca = crop(left)
  const cb = crop(right)
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback)
  if (ca && cb) {
    const ay = num(ca.y, 0)
    const by = num(cb.y, 0)
    const ax = num(ca.x, 0)
    const bx = num(cb.x, 0)
    const ah = Math.max(1e-6, num(ca.height, 1))
    const bh = Math.max(1e-6, num(cb.height, 1))
    const overlap = Math.min(ay + ah, by + bh) - Math.max(ay, by)
    if (overlap / Math.min(ah, bh) > 0.5) {
      if (ax !== bx) return ax - bx
    } else if (ay !== by) {
      return ay - by
    }
    if (ax !== bx) return ax - bx
    if (ay !== by) return ay - by
  } else if (ca && !cb) {
    return -1
  } else if (!ca && cb) {
    return 1
  }
  const na = Number(left.page_no) || 0
  const nb = Number(right.page_no) || 0
  if (na !== nb) return na - nb
  return String(left.id || left._id || left.page_id || '').localeCompare(String(right.id || right._id || right.page_id || ''))
}

export function validatePaperSplits(pages, splitMap, questions) {
  const pageList = Array.isArray(pages) ? pages.filter(Boolean) : []
  const qList = Array.isArray(questions) ? questions.filter(Boolean) : []
  const validQids = qList
    .filter((q) => q.published !== false)
    .map((q) => String(q.question_id || q.id || q._id || ''))
    .filter(Boolean)
  const map = splitMap && typeof splitMap === 'object' ? splitMap : {}
  const missing = []
  const invalid = []
  let assignedCount = 0
  pageList.forEach((page, index) => {
    const pid = pageIdOf(page, index)
    const qid = map[pid] ? String(map[pid]) : ''
    if (!qid) {
      missing.push(pid)
      return
    }
    if (validQids.indexOf(qid) === -1) {
      invalid.push(pid)
      return
    }
    assignedCount += 1
  })
  return {
    ok: pageList.length > 0 && missing.length === 0 && invalid.length === 0,
    missing,
    invalid,
    assignedCount
  }
}

/** 按题目把切分结果归纳出来：用于展示「第 N 题已分到 X 张图」 */
export function splitsByQuestion(pages, splitMap) {
  const pageList = Array.isArray(pages) ? pages.filter(Boolean) : []
  const map = splitMap && typeof splitMap === 'object' ? splitMap : {}
  const groups = {}
  pageList.forEach((page, index) => {
    const pid = pageIdOf(page, index)
    const qid = map[pid] ? String(map[pid]) : ''
    if (!qid) return
    if (!groups[qid]) groups[qid] = []
    groups[qid].push({
      page_id: pid,
      page_no: pageOrderOf(page, index),
      image_data: String(page.image_data || ''),
      name: text(page.name)
    })
  })
  return groups
}

/** 从整卷批阅数据包（paper.submission.get）计算进度与汇总 */ 
export function summarizePaperView(view) {
  const questions = view && Array.isArray(view.questions) ? view.questions.filter(Boolean) : []
  const total = Number(view && view.paper && view.paper.question_count) || questions.length
  let submitted = 0
  let reviewed = 0
  let initialDone = 0
  let finalScore = 0
  let maxScore = 0
  let hasFinalScore = false
  let pageCount = 0
  questions.forEach((entry) => {
    const pages = Array.isArray(entry.pages) ? entry.pages.length : 0
    pageCount += pages
    if (entry.child) submitted += 1
    if (entry.confirmed) reviewed += 1
    const childState = String((entry.child && (entry.child.state || entry.child.status)) || '')
    if (entry.has_ai_snapshot || ['initial_done', 'pending_review', 'manual_pending'].indexOf(childState) !== -1 || entry.confirmed) {
      initialDone += 1
    }
    const childMax = Number((entry.child && (entry.child.max_score || entry.child.total_score)) || (entry.question && entry.question.total_score))
    if (Number.isFinite(childMax)) maxScore += childMax
    const reviewFinal = entry.review ? Number(entry.review.final_score) : NaN
    const childFinal = entry.child ? Number(entry.child.final_score) : NaN
    const score = Number.isFinite(reviewFinal) ? reviewFinal : childFinal
    if (Number.isFinite(score) && entry.confirmed) {
      finalScore += score
      hasFinalScore = true
    }
  })
  const allReviewed = total > 0 && reviewed >= total
  return {
    total,
    submitted,
    initialDone,
    reviewed,
    pageCount,
    allReviewed,
    finalScore: hasFinalScore ? Math.round(finalScore * 1000) / 1000 : null,
    maxScore: Math.round(maxScore * 1000) / 1000
  }
}

/**
 * 老师审核队列分组：同一父提交下的整卷逐题切分子提交合并为一行「整卷批阅」入口；
 * 普通逐题提交保持一行一份。返回保持首次出现顺序。
 */
export function groupReviewQueueItems(items) {
  const list = Array.isArray(items) ? items.filter(Boolean) : []
  const groups = []
  const byKey = {}
  list.forEach((item) => {
    const parentId = isPaperChild(item) ? String(item.paper_submission_id || '').trim() : ''
    if (parentId) {
      const key = `paper:${parentId}`
      if (!byKey[key]) {
        byKey[key] = {
          kind: 'paper',
          key,
          id: parentId,
          paper_parent_id: parentId,
          paper_id: text(item.paper_id),
          title: text(item.paper_title) || text(item.assignment_title) || '整卷提交',
          student_name: text(item.student_name) || '未知学员',
          student_no: text(item.student_no),
          student_uid: text(item.student_uid),
          items: [],
          pending_count: 0,
          degraded_count: 0,
          question_count: Number(item.question_count) || 0
        }
        groups.push(byKey[key])
      }
      const group = byKey[key]
      group.items.push(item)
      group.pending_count += 1
      const stateValue = text(item.state || item.status)
      if (stateValue === 'manual_pending') group.degraded_count += 1
      if (!group.student_name || group.student_name === '未知学员') {
        group.student_name = text(item.student_name) || group.student_name
      }
      return
    }
    const id = String(item._id || item.id || item.submission_id || '')
    const key = `single:${id}`
    if (byKey[key]) return
    byKey[key] = {
      kind: 'single',
      key,
      id,
      item,
      title: text(item.assignment_title) || text(item.title) || '未命名作业',
      student_name: text(item.student_name) || '未知学员',
      state: text(item.state || item.status)
    }
    groups.push(byKey[key])
  })
  return groups
}

/** 整卷报告页锚点是否为整卷提交（父提交或整份提交的子提交） */
export function isPaperReportAnchor(submission, view) {
  if (view && view.paper_submission_id) return true
  if (!submission) return false
  return isPaperSubmission(submission) || Boolean(String(submission.paper_submission_id || '').trim())
}

/* ------------------------------------------------------------------ */
/* 一图多题 / 多图一题 / 按题裁切 / 旋转/裁剪                                      */
/* ------------------------------------------------------------------ */

export const PAPER_PAGE_ROLE_SOURCE = 'paper_source'
export const PAPER_PAGE_ROLE_DERIVED = 'paper_derived'

/** 归一化裁切区域（相对整图 0..1 的 x/y/width/height）；非法返回 null */
export function normalizeCropRect(crop) {
  if (!crop || typeof crop !== 'object') return null
  const x = Number(crop.x)
  const y = Number(crop.y)
  const width = Number(crop.width)
  const height = Number(crop.height)
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    x < 0 ||
    y < 0 ||
    width < 0.02 ||
    height < 0.02 ||
    x + width > 1.0001 ||
    y + height > 1.0001
  ) {
    return null
  }
  return {
    x: Math.round(Math.max(0, x) * 100000) / 100000,
    y: Math.round(Math.max(0, y) * 100000) / 100000,
    width: Math.round(Math.min(1 - x, width) * 100000) / 100000,
    height: Math.round(Math.min(1 - y, height) * 100000) / 100000
  }
}

/** 四边裁剪百分比（裁掉比例 0–100）→ 归一化 crop；裁得太小返回 null */
export function cropFromTrimPercents(trim) {
  const t = trim && typeof trim === 'object' ? trim : {}
  const left = Number(t.left) || 0
  const top = Number(t.top) || 0
  const right = Number(t.right) || 0
  const bottom = Number(t.bottom) || 0
  const widthPct = 100 - left - right
  const heightPct = 100 - top - bottom
  if (left < 0 || top < 0 || right < 0 || bottom < 0) return null
  if (widthPct < 2 || heightPct < 2) return null
  return normalizeCropRect({
    x: left / 100,
    y: top / 100,
    width: widthPct / 100,
    height: heightPct / 100
  })
}

/** 归一化 crop → 四边裁掉百分比（供滑块展示，保留一位小数） */
export function trimPercentsFromCrop(crop) {
  const c = normalizeCropRect(crop) || { x: 0, y: 0, width: 1, height: 1 }
  const round1 = (value) => Math.round(value * 10) / 10
  return {
    left: round1(c.x * 100),
    top: round1(c.y * 100),
    right: round1((1 - c.x - c.width) * 100),
    bottom: round1((1 - c.y - c.height) * 100)
  }
}

/** 空的一页归属状态：selected=题目 id 列表，crops=按题裁切区域（null 表示整页） */
export function emptyPageAssignment() {
  return { selected: [], crops: {} }
}

/**
 * 从整卷提交视图还原页面归属状态：
 * 优先 view.page_assignments（[{page_id, question_id, crop}]），旧草稿从子提交页反推。
 */
export function paperAssignmentsFromView(view) {
  const out = {}
  const ensure = (pageId) => {
    if (!out[pageId]) out[pageId] = emptyPageAssignment()
    return out[pageId]
  }
  const stored = view && Array.isArray(view.page_assignments) ? view.page_assignments : []
  stored.forEach((item) => {
    const pageId = String((item && item.page_id) || '').trim()
    const qid = String((item && item.question_id) || '').trim()
    if (!pageId || !qid) return
    const entry = ensure(pageId)
    if (entry.selected.indexOf(qid) === -1) entry.selected.push(qid)
    entry.crops[qid] = item && item.crop ? normalizeCropRect(item.crop) : null
  })
  if (stored.length) return out
  const children = view && Array.isArray(view.children) ? view.children : []
  children.forEach((child) => {
    const qid = String((child && child.question_id) || '').trim()
    const pages = child && Array.isArray(child.pages) ? child.pages : []
    pages.forEach((page) => {
      const sourceId = String((page && (page.source_page_id || page.page_id)) || '').trim()
      if (!sourceId || !qid) return
      const entry = ensure(sourceId)
      if (entry.selected.indexOf(qid) === -1) entry.selected.push(qid)
      entry.crops[qid] = page && page.crop ? normalizeCropRect(page.crop) : null
    })
  })
  return out
}

/**
 * 补齐默认归属（不覆盖已有选择）：
 * - 只有一道题：所有页默认归该题；
 * - 页数 === 题数：按上传顺序一页一题预选；
 * - 其它情况留空，由学员逐页选择（支持一图多题 / 多图一题）。
 */
export function fillDefaultPaperAssignments(pageList, questions, current) {
  const pages = Array.isArray(pageList) ? pageList.filter(Boolean) : []
  const qList = Array.isArray(questions) ? questions.filter((q) => q && q.published !== false) : []
  const qids = qList.map((q, index) => String(q.question_id || q.id || q._id || '') || `q-${index}`)
  const base = current && typeof current === 'object' ? current : {}
  const next = {}
  pages.forEach((page, index) => {
    const pid = pageIdOf(page, index)
    const prev = base[pid] && typeof base[pid] === 'object' ? base[pid] : emptyPageAssignment()
    const selected = Array.isArray(prev.selected)
      ? prev.selected.map((id) => String(id)).filter((id) => qids.indexOf(id) !== -1)
      : []
    const crops = {}
    selected.forEach((qid) => {
      crops[qid] = prev.crops && prev.crops[qid] ? normalizeCropRect(prev.crops[qid]) : null
    })
    next[pid] = { selected, crops }
  })
  // 仅对完全未选择的页补默认
  const untouched = pages.filter((page, index) => next[pageIdOf(page, index)].selected.length === 0)
  if (untouched.length === pages.length && pages.length > 0) {
    if (qids.length === 1) {
      pages.forEach((page, index) => {
        next[pageIdOf(page, index)].selected = [qids[0]]
      })
    } else if (pages.length === qids.length) {
      pages.forEach((page, index) => {
        const pid = pageIdOf(page, index)
        next[pid].selected = [qids[index]]
      })
    }
  }
  return next
}

/** 页面归属状态 → 后端 splits 数组（按页上传顺序、题序排列） */
export function paperAssignmentsToSplits(pageList, assignments, questions) {
  const pages = Array.isArray(pageList) ? pageList.filter(Boolean) : []
  const state = assignments && typeof assignments === 'object' ? assignments : {}
  const qList = Array.isArray(questions) ? questions.filter(Boolean) : []
  const qOrder = {}
  qList.forEach((q, index) => {
    const qid = String(q.question_id || q.id || q._id || '')
    if (qid) qOrder[qid] = index
  })
  const orderedPages = pages
    .map((page, index) => ({ page, pid: pageIdOf(page, index), seq: pageOrderOf(page, index) }))
    .sort((a, b) => a.seq - b.seq)
  const out = []
  orderedPages.forEach(({ pid }) => {
    const entry = state[pid] && typeof state[pid] === 'object' ? state[pid] : emptyPageAssignment()
    const selected = Array.isArray(entry.selected) ? entry.selected.slice() : []
    selected.sort((a, b) => {
      const oa = qOrder[String(a)] === undefined ? 9999 : qOrder[String(a)]
      const ob = qOrder[String(b)] === undefined ? 9999 : qOrder[String(b)]
      return oa - ob
    })
    selected.forEach((qid) => {
      const item = { page_id: pid, question_id: String(qid) }
      const crop = entry.crops && entry.crops[qid] ? normalizeCropRect(entry.crops[qid]) : null
      if (crop) item.crop = crop
      out.push(item)
    })
  })
  return out
}

/**
 * 校验页面归属：每页至少选一个题目；题目必须是本卷已发布题；已设裁切区域必须合法。
 */
export function validatePaperAssignments(pageList, assignments, questions) {
  const pages = Array.isArray(pageList) ? pageList.filter(Boolean) : []
  const state = assignments && typeof assignments === 'object' ? assignments : {}
  const qList = Array.isArray(questions) ? questions.filter((q) => q && q.published !== false) : []
  const validQids = qList
    .map((q) => String(q.question_id || q.id || q._id || ''))
    .filter(Boolean)
  const unassignedPageIds = []
  const invalidQuestionIds = []
  const invalidCropKeys = []
  let assignedCount = 0
  let assignmentCount = 0
  pages.forEach((page, index) => {
    const pid = pageIdOf(page, index)
    const entry = state[pid] && typeof state[pid] === 'object' ? state[pid] : emptyPageAssignment()
    const selected = Array.isArray(entry.selected) ? entry.selected.map((id) => String(id)).filter(Boolean) : []
    if (!selected.length) {
      unassignedPageIds.push(pid)
      return
    }
    assignedCount += 1
    selected.forEach((qid) => {
      if (validQids.indexOf(qid) === -1) {
        invalidQuestionIds.push({ page_id: pid, question_id: qid })
        return
      }
      assignmentCount += 1
      const crop = entry.crops ? entry.crops[qid] : null
      if (crop) {
        const normalized = normalizeCropRect(crop)
        if (!normalized || normalized.width < 0.02 || normalized.height < 0.02) {
          invalidCropKeys.push(`${pid}::${qid}`)
        } else {
          // 校验通过即写回归一化结果，保证提交 payload 与预览一致
          entry.crops[qid] = normalized
        }
      }
    })
  })
  return {
    ok:
      pages.length > 0 &&
      unassignedPageIds.length === 0 &&
      invalidQuestionIds.length === 0 &&
      invalidCropKeys.length === 0,
    unassignedPageIds,
    invalidQuestionIds,
    invalidCropKeys,
    assignedCount,
    assignmentCount
  }
}

/** 派生页是否带有按题裁切区域（用于展示/OCR 前裁切） */
export function pageCropOf(page) {
  if (!page || typeof page !== 'object') return null
  const raw = page.crop || (page.data && page.data.crop) || null
  return raw ? normalizeCropRect(raw) : null
}
