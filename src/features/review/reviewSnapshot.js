/**
 * 快照读取辅助（纯逻辑，前后端可测）。
 *
 * 背景（0.1.110 修复）：
 * 1. `review.get` 返回 `{ exists, review: {...} }` 包装结构，页面若只读顶层
 *    `ai_snapshot` 会永远得到 null（提示「缺少 AI 初批快照」）；
 * 2. AI 快照里存的是 `findings`（逐条取证）+ `score_lines`（后端计分明细），
 *    不是 `rules` 数组；页面只认 `rules/results` 会显示「AI 初批未返回任何规则」；
 * 3. 学员作答页图片字段是 `image_data`（data URL），页面只认 `image_url/url/preview_url`
 *    会显示「后端未返回 image_url」。
 *
 * 本文件只做结构归一（不计算分数）：AI 规则的分值直接取后端 score_lines.awarded。
 */

export function normalizeFindingRule(finding, lineByCode) {
  const source = finding && typeof finding === 'object' ? finding : {}
  const code = source.code === undefined || source.code === null ? '' : String(source.code)
  const line = (lineByCode && lineByCode[code]) || {}
  const maxScore = source.max_score !== undefined && source.max_score !== null
    ? source.max_score
    : line.max_score !== undefined && line.max_score !== null
      ? line.max_score
      : null
  let score
  if (line.awarded !== undefined && line.awarded !== null) {
    score = Number(line.awarded) || 0
  } else if (source.status === 'appeared') {
    score = Number(maxScore) || 0
  } else if (source.status === 'partial') {
    const cap = Number(maxScore) || 0
    const partial = source.partial_score !== undefined && source.partial_score !== null
      ? Number(source.partial_score)
      : NaN
    score = Number.isFinite(partial) && partial > 0 && partial < cap
      ? partial
      : Math.round(cap * 0.5 * 100) / 100
  } else {
    score = 0
  }
  return Object.assign({}, source, {
    score: score,
    max_score: maxScore,
    reason: source.reason || line.reason || ''
  })
}

/** 取 AI 快照的逐条规则：优先 rules，其次把 findings + score_lines 归一成规则 */
export function aiRulesFromSnapshot(snapshot) {
  if (!snapshot) return []
  if (Array.isArray(snapshot)) return snapshot
  if (Array.isArray(snapshot.rules)) return snapshot.rules
  if (Array.isArray(snapshot.results)) return snapshot.results
  const findings = Array.isArray(snapshot.findings) ? snapshot.findings : []
  if (!findings.length) return []
  const lines = Array.isArray(snapshot.score_lines) ? snapshot.score_lines : []
  const lineByCode = {}
  lines.forEach((line) => {
    if (line && line.code !== undefined && line.code !== null) lineByCode[String(line.code)] = line
  })
  return findings.filter(Boolean).map((finding) => normalizeFindingRule(finding, lineByCode))
}

/** 统一读取规则数组：rules / results / findings / 内嵌 ai_snapshot 都兼容 */
export function pickReviewRules(source) {
  if (!source) return []
  if (Array.isArray(source)) return source
  if (Array.isArray(source.rules)) return source.rules
  if (Array.isArray(source.results)) return source.results
  if (Array.isArray(source.findings)) return aiRulesFromSnapshot(source)
  if (source.ai_snapshot) {
    const nested = pickReviewRules(source.ai_snapshot)
    if (nested.length) return nested
  }
  return []
}

/** 拆掉 review.get 的 { review } 包装；兼容直接返回快照字段的旧结构 */
export function unwrapReview(reviewData) {
  if (!reviewData || typeof reviewData !== 'object') return {}
  if (reviewData.review && typeof reviewData.review === 'object') {
    const inner = reviewData.review
    return Object.assign({}, inner, {
      ai_snapshot: inner.ai_snapshot || reviewData.ai_snapshot || reviewData.ai || null,
      teacher_snapshot: inner.teacher_snapshot || reviewData.teacher_snapshot || reviewData.teacher || null
    })
  }
  return reviewData
}

/** 作答页归一：补 image_url（来自 image_data）与 page_no */
export function normalizeReviewPages(pages) {
  const list = Array.isArray(pages) ? pages.filter((page) => page && typeof page === 'object') : []
  return list.map((page, index) =>
    Object.assign({}, page, {
      page_no:
        page.page_no !== undefined
          ? page.page_no
          : page.pageNo !== undefined
            ? page.pageNo
            : index + 1,
      image_url:
        page.image_url || page.url || page.preview_url || page.image_data || ''
    })
  )
}

/** 单页图片地址兜底（供渲染处直接使用） */
export function pageImageUrl(page) {
  if (!page || typeof page !== 'object') return ''
  return page.image_url || page.url || page.preview_url || page.image_data || ''
}
