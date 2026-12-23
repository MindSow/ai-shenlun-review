'use strict'

/**
 * 试卷规则纯内核（不读 DB、不碰网络/密钥）：
 * - 题目要求行归一、题号解析、整卷给定资料补齐、试卷行投影
 * - 新题号推导、题号重复检测（入参为已查出的题目行，DB 读取留在 handler）
 */

function asString(value, fallback) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback === undefined ? '' : fallback
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeRequirements(raw) {
  let list = []
  if (Array.isArray(raw)) {
    list = raw.map(function (item) {
      return asString(item, '').trim()
    })
  } else {
    list = asString(raw, '')
      .split(/\r?\n/)
      .map(function (line) {
        return line.trim()
      })
  }
  return list.filter(Boolean).slice(0, 20)
}

function paperQuestionNumber(questionNo) {
  const match = String(questionNo || '').match(/(\d+)/)
  return match ? Number(match[1]) : 999
}

function applyPaperMaterial(item, paperRow) {
  return require('../submission/paperProjection').attachPaperMaterial(item, paperRow)
}

function projectPaper(row) {
  if (!row) return null
  const data = isPlainObject(row.data) ? row.data : {}
  return Object.assign({}, data, {
    _id: row.id,
    id: row.id,
    created_at: row.created_at,
    updated_at: row.updated_at
  })
}

function pickNextQuestionNo(rows) {
  let max = 0
  for (let i = 0; i < rows.length; i += 1) {
    const n = paperQuestionNumber((rows[i].data || {}).question_no)
    if (Number.isFinite(n) && n > max && n < 999) max = n
  }
  return 'Q' + (max + 1)
}

function hasDuplicateQuestionNo(rows, questionNo, selfId) {
  const key = asString(questionNo, '').trim().toUpperCase()
  if (!key) return false
  return rows.some(function (row) {
    if (selfId && row.id === selfId) return false
    const d = isPlainObject(row.data) ? row.data : {}
    if (d.is_deleted === true) return false
    return asString(d.question_no, '').trim().toUpperCase() === key
  })
}

/* ESM-BRIDGE:START */
module.exports = {
  normalizeRequirements,
  paperQuestionNumber,
  applyPaperMaterial,
  projectPaper,
  pickNextQuestionNo,
  hasDuplicateQuestionNo
}
/* ESM-BRIDGE:END */
