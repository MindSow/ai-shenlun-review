'use strict'

/** 采分点库构建器辅助：模板筛选/空构建器/标签拆分/校验码提取/时间格式化（纯函数与数据，页面仅编排与渲染）。 */
import { VALIDATION_CODE } from '../../lib/constants.js'
import rubricTemplates from '../../data/rubricTemplates.json'

const SUPPORTED_TEMPLATES = (rubricTemplates.templates || []).filter((t) => t.supported === true)

function contentGroupsOf(template) {
  return template && Array.isArray(template.groups)
    ? template.groups.filter((group) => group.layer === 'content')
    : []
}

function genericRulesOf(template) {
  return template && Array.isArray(template.generic_rules) ? template.generic_rules : []
}

function emptyBuilderFor(template) {
  const contentGroups = contentGroupsOf(template)
  const rows = []
  for (const group of contentGroups) {
    const need = Number.isInteger(group.min_rules) && group.min_rules > 0 ? group.min_rules : 0
    for (let i = 0; i < need; i += 1) {
      rows.push({
        code: `K${rows.length + 1}`,
        group: group.name,
        point_no: String(rows.length + 1),
        max_score: '',
        criterion: '',
        negative_example: '',
        tags: '必答点'
      })
    }
  }
  return {
    question_id: '',
    rubric_id: '',
    version: '1',
    title: '',
    total_score: '',
    variables: {},
    contentRules: rows,
    includeOptional: []
  }
}

function splitTags(text) {
  return String(text || '')
    .split(/[;；,，、\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

const VALIDATION_ITEMS = [
  {
    code: VALIDATION_CODE.SCORE_NOT_CLOSED,
    label: '分值未闭合',
    detail: '各采分点分值之和与题目满分不一致时触发；校验器拒绝入库。'
  },
  {
    code: VALIDATION_CODE.CODE_DUPLICATED,
    label: '采分点 code 重复',
    detail: '同一套 rubric 内 code 必须唯一，否则批注与报告无法稳定对齐。'
  },
  {
    code: VALIDATION_CODE.CRITERION_EMPTY,
    label: 'criterion 为空',
    detail: '采分点必须给出可判定的判定标准文本，空 criterion 直接判失败。'
  },
  {
    code: VALIDATION_CODE.TAG_CONFLICT,
    label: '标签冲突',
    detail: '同一采分点的互斥标签同时出现时触发，需要人工确认后重新导入。'
  }
]

function pickList(data, keys) {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (let i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]]
    }
  }
  return []
}

function readText(item, keys) {
  if (!item) return ''
  for (let i = 0; i < keys.length; i += 1) {
    const value = item[keys[i]]
    if (typeof value === 'string' && value) return value
    if (typeof value === 'number') return String(value)
  }
  return ''
}

function rawTime(value) {
  if (value && typeof value === 'object') {
    if (value.$date) return value.$date
    if (value.seconds) return value.seconds * 1000
    if (value.time) return value.time
  }
  return value
}

function formatTime(value) {
  const raw = rawTime(value)
  if (!raw) return '—'
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return String(raw)
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 从后端错误 detail 里尽量提取校验码；提不到就原样展示，不臆造。 */
function collectValidationCodes(error) {
  if (!error) return []
  const found = []
  const detail = error.detail
  if (Array.isArray(detail)) {
    detail.forEach((item) => {
      const code = typeof item === 'string' ? item : item && item.code
      if (typeof code === 'string' && code) found.push(code)
    })
  } else if (detail && typeof detail === 'object' && Array.isArray(detail.errors)) {
    detail.errors.forEach((item) => {
      const code = typeof item === 'string' ? item : item && item.code
      if (typeof code === 'string' && code) found.push(code)
    })
  }
  const direct = error.code
  const known = Object.keys(VALIDATION_CODE).map((key) => VALIDATION_CODE[key])
  if (typeof direct === 'string' && known.indexOf(direct) >= 0) found.push(direct)
  return found.filter((code, index) => found.indexOf(code) === index)
}

export {
  SUPPORTED_TEMPLATES,
  VALIDATION_ITEMS,
  contentGroupsOf,
  genericRulesOf,
  emptyBuilderFor,
  splitTags,
  pickList,
  readText,
  rawTime,
  formatTime,
  collectValidationCodes
}
