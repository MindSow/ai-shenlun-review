/**
 * 学员端「按试卷查看作业」纯逻辑：把 assignment.list 返回的逐题作业
 * 聚合成试卷维度（我的作业列表 → 试卷详情按题号排列）。
 *
 * 数据仍来自既有 assignment.list（每道题一条 assignment，带 paper_id / paper_title /
 * question_no / material_text / my_submission），本模块只做分组、排序与进度统计，
 * 不造数据、不修改提交状态。
 */

export const UNFILED_KEY = 'unfiled'

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

/** 解析中文数字（一 ~ 九十九 / 一百等简单形式）；解析不出返回 null */
function chineseNumber(text) {
  const match = String(text || '').match(/[零〇一二两三四五六七八九十百]+/)
  if (!match) return null
  let total = 0
  let current = 0
  for (const ch of match[0]) {
    if (ch === '百') {
      total += (current || 1) * 100
      current = 0
    } else if (ch === '十') {
      total += (current || 1) * 10
      current = 0
    } else {
      current = CN_DIGITS[ch] || 0
    }
  }
  total += current
  return total > 0 ? total : null
}

/** 题号数值（「题目三」→ 3、「Q2」→ 2；无法解析的排到最后） */
export function questionNoNumber(questionNo) {
  const raw = String(questionNo || '')
  const match = raw.match(/(\d+)/)
  if (match) return Number(match[1])
  const cn = chineseNumber(raw)
  return cn !== null ? cn : Number.MAX_SAFE_INTEGER
}

/** 同一试卷内按题号升序（数值优先，其次标题，最后按 id 稳定） */
export function compareStudentQuestions(a, b) {
  const na = questionNoNumber(a && a.question_no)
  const nb = questionNoNumber(b && b.question_no)
  if (na !== nb) return na - nb
  const ta = String((a && a.title) || '')
  const tb = String((b && b.title) || '')
  if (ta !== tb) return ta.localeCompare(tb)
  const ia = String((a && (a.assignment_id || a.id || a._id)) || '')
  const ib = String((b && (b.assignment_id || b.id || b._id)) || '')
  return ia.localeCompare(ib)
}

/** 学员某题最新提交状态（未提交返回空串；草稿返回 draft） */
export function submissionStateOf(item) {
  if (!item) return ''
  const sub = item.my_submission || item.submission || null
  if (sub && sub.state) return String(sub.state)
  return String(item.submission_state || '')
}

function summarize(items) {
  let submitted = 0
  let draft = 0
  let notStarted = 0
  items.forEach((item) => {
    const state = submissionStateOf(item)
    if (!state) notStarted += 1
    else if (state === 'draft') draft += 1
    else submitted += 1
  })
  return {
    total: items.length,
    submitted,
    draft,
    notStarted,
    questionLabels: items.map((item) => String((item && item.question_no) || '')).filter(Boolean)
  }
}

/**
 * 按试卷分组：paper_id 相同归一卷（无 paper_id 的历史作业归入「未归入试卷」）。
 * 组顺序保持后端返回顺序（作业按时间倒序），组内题目按题号升序。
 */
export function groupStudentAssignments(items) {
  const list = Array.isArray(items) ? items.filter((item) => item && typeof item === 'object') : []
  const map = new Map()
  const groups = []
  list.forEach((item) => {
    const paperId = String(item.paper_id || '').trim()
    const key = paperId || UNFILED_KEY
    let group = map.get(key)
    if (!group) {
      const title = String(item.paper_title || '').trim()
      group = {
        key,
        paperId,
        paperTitle: title || (paperId ? '未命名试卷' : '未归入试卷'),
        materialText: '',
        items: []
      }
      map.set(key, group)
      groups.push(group)
    }
    if (!group.paperTitle && item.paper_title) group.paperTitle = String(item.paper_title).trim()
    if (
      !group.materialText &&
      typeof item.material_text === 'string' &&
      item.material_text.trim()
    ) {
      group.materialText = item.material_text
    }
    group.items.push(item)
  })
  return groups.map((group) => {
    const ordered = group.items.slice().sort(compareStudentQuestions)
    return Object.assign({}, group, { items: ordered }, summarize(ordered))
  })
}

/** 按地址里的试卷键（paper_id 或 unfiled）找出分组；找不到返回 null */
export function findStudentPaperGroup(items, paperKey) {
  const key = String(paperKey || '').trim()
  if (!key) return null
  const groups = groupStudentAssignments(items)
  return groups.find((group) => group.key === key) || null
}
