/**
 * 采分点「修改」纯逻辑（可单测，不依赖 React / DOM）。
 *
 * 已入库的采分点版本是冻结只读、只追加（append_only）的：
 * - 修改不会覆盖旧版本，而是把改动保存为同一 rubric_id 的下一个版本；
 * - 旧版本继续作为历史作业/历史提交的计分依据，保持不变；
 * - 修改保存后，界面上再把仍绑定旧版本的题目改绑到新版本（由调用方完成）。
 *
 * 这里负责：
 * - revisionDraftFromRubric：把已入库版本转成可编辑草稿（自动计算新版本号）；
 * - buildRevisionRubric：校验草稿 → 生成一份完整的新版本 rubric 文档（含 checksum）；
 * - 标签拆分 / 新增规则编号等小工具。
 */

import { sha256Hex } from './rubricTemplate.js'
import { normalizeRuleCode } from '../../lib/ruleCode.js'
import { QUESTION_TYPES } from '../../lib/constants.js'
import { validateRubric } from '../../../scripts/rubric/validate.mjs'

export const RUBRIC_REVISION_SOURCE = 'admin-edit'

const QUESTION_TYPE_VALUES = Object.freeze(Object.values(QUESTION_TYPES))

/** 编辑器里以文本保存的标签（分号分隔）→ 去重后的标签数组 */
export function splitRevisionTags(value) {
  const list = Array.isArray(value) ? value : String(value === undefined || value === null ? '' : value).split(/[;；,，、\s]+/)
  const out = []
  const seen = {}
  for (let i = 0; i < list.length; i += 1) {
    const tag = String(list[i] === undefined || list[i] === null ? '' : list[i]).trim()
    if (!tag || seen[tag]) continue
    seen[tag] = true
    out.push(tag)
  }
  return out
}

function text(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function trim(value) {
  return text(value).trim()
}

function round3(value) {
  return Math.round(value * 1000) / 1000
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key])
    return out
  }
  return value
}

const KNOWN_RULE_KEYS = Object.freeze([
  'code',
  'group',
  'point_no',
  'max_score',
  'criterion',
  'negative_example',
  'tags',
  'note',
  'layer',
  'template_rule_id',
  'template_id',
  'template_version'
])

function extraRuleFields(rule) {
  const extras = {}
  if (!rule || typeof rule !== 'object') return extras
  for (const key of Object.keys(rule)) {
    if (KNOWN_RULE_KEYS.includes(key)) continue
    // 旧数据里可能残留空值；保留非空/有意义的扩展字段（如 loss_type/key_node/material_source/source_line）
    if (rule[key] === undefined) continue
    extras[key] = rule[key]
  }
  return extras
}

function normalizeTemplateRef(raw) {
  if (!raw || typeof raw !== 'object') return null
  const templateId = trim(raw.template_id)
  const templateVersion = Number(raw.template_version)
  if (!templateId || !Number.isInteger(templateVersion) || templateVersion < 1) return null
  const ref = { template_id: templateId, template_version: templateVersion }
  const checksum = trim(raw.template_checksum)
  if (checksum) ref.template_checksum = checksum
  return ref
}

/** 该 rubric_id 在所有已知列表项里的最大版本号 */
export function maxKnownVersion(rubricId, items) {
  const rid = trim(rubricId)
  let max = 0
  const list = Array.isArray(items) ? items : []
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    if (!item || typeof item !== 'object') continue
    if (trim(item.rubric_id) !== rid) continue
    const version = Number(item.version)
    if (Number.isInteger(version) && version > max) max = version
  }
  return max
}

/**
 * 把一份已入库 rubric 转成编辑器草稿。
 * 新版本号 = max(base.version, 列表中同 rubric_id 的所有版本) + 1。
 *
 * @param {object} baseRubric getRubric 返回的完整文档
 * @param {object[]} [versionItems] rubric.list 的列表项（用于跨过已存在版本）
 */
export function revisionDraftFromRubric(baseRubric, versionItems) {
  const base = baseRubric && typeof baseRubric === 'object' ? baseRubric : {}
  const rubricId = trim(base.rubric_id)
  const baseVersion = Number(base.version)
  const knownMax = maxKnownVersion(rubricId, versionItems)
  const startVersion = Math.max(Number.isInteger(baseVersion) && baseVersion > 0 ? baseVersion : 0, knownMax)
  const templateRef = normalizeTemplateRef(base.template_ref)
  const baseRules = Array.isArray(base.rules) ? base.rules : []
  const rules = baseRules.map((rule, index) => {
    const source = rule && typeof rule === 'object' ? rule : {}
    const layer = source.layer === 'generic' ? 'generic' : 'content'
    const templateVersionRaw = source.template_version !== undefined && source.template_version !== null && source.template_version !== ''
      ? Number(source.template_version)
      : templateRef
        ? templateRef.template_version
        : ''
    return {
      code: text(source.code),
      group: text(source.group),
      point_no: text(source.point_no === undefined || source.point_no === null ? String(index + 1) : source.point_no),
      max_score: text(source.max_score),
      criterion: text(source.criterion),
      negative_example: text(source.negative_example),
      tags: Array.isArray(source.tags) ? source.tags.join(';') : text(source.tags),
      note: text(source.note),
      layer,
      template_rule_id: layer === 'generic' ? text(source.template_rule_id) : '',
      template_id:
        layer === 'generic'
          ? text(source.template_id) || (templateRef ? templateRef.template_id : '')
          : '',
      template_version: layer === 'generic' ? templateVersionRaw : '',
      extras: extraRuleFields(source)
    }
  })
  return {
    rubric_id: rubricId,
    base_version: baseVersion,
    version: String(startVersion + 1),
    title: text(base.title),
    question_type: trim(base.question_type),
    total_score: text(base.total_score),
    template_ref: templateRef,
    rules
  }
}

/** 为新增规则生成不重复的编号（K1/K2…） */
export function nextRevisionRuleCode(rules) {
  const list = Array.isArray(rules) ? rules : []
  const used = {}
  let max = 0
  for (let i = 0; i < list.length; i += 1) {
    const code = trim(list[i] && list[i].code)
    if (!code) continue
    used[normalizeRuleCode(code)] = true
    const m = /^K(\d+)$/i.exec(code)
    if (m) {
      const n = Number(m[1])
      if (Number.isInteger(n) && n > max) max = n
    }
  }
  let candidate = max + 1
  while (used[normalizeRuleCode('K' + candidate)]) candidate += 1
  return 'K' + candidate
}

/** 新建一条默认的内容规则行（layer=content） */
export function createBlankRevisionRule(rules, group) {
  const list = Array.isArray(rules) ? rules : []
  const nextPoint = list.reduce((max, row) => {
    const n = Number(row && row.point_no)
    return Number.isFinite(n) && n > max ? n : max
  }, 0) + 1
  return {
    code: nextRevisionRuleCode(list),
    group: trim(group) || '内容要点',
    point_no: String(nextPoint),
    max_score: '',
    criterion: '',
    negative_example: '',
    tags: '',
    note: '',
    layer: 'content',
    template_rule_id: '',
    template_id: '',
    template_version: '',
    extras: {}
  }
}

/**
 * 校验草稿并生成新版本 rubric。
 *
 * @param {object} input
 * @param {object} input.baseRubric 原版本（用于校验新版本号、保留 template_ref）
 * @param {object} input.draft 编辑器草稿
 * @param {object} [input.tagRules] scripts/rubric/tag-rules.json（标签互斥与判据可检验性）
 * @param {object[]} [input.boundQuestions] 当前仍绑定旧版本的题目（校验满分是否一致）
 * @returns {{passed:boolean, violations:object[], rubric:object|null}}
 */
export function buildRevisionRubric(input) {
  const safe = input && typeof input === 'object' ? input : {}
  const base = safe.baseRubric && typeof safe.baseRubric === 'object' ? safe.baseRubric : {}
  const draft = safe.draft && typeof safe.draft === 'object' ? safe.draft : {}
  const tagRules = safe.tagRules && typeof safe.tagRules === 'object' ? safe.tagRules : {}
  const boundQuestions = Array.isArray(safe.boundQuestions) ? safe.boundQuestions : []

  const violations = []
  const push = (code, message, extra) => {
    violations.push(Object.assign({ code, message, severity: 'error' }, extra || {}))
  }

  const rubricId = trim(draft.rubric_id) || trim(base.rubric_id)
  if (!rubricId) push('BAD_ARGUMENT', '缺少 rubric_id')

  const baseVersion = Number(draft.base_version !== undefined && draft.base_version !== '' ? draft.base_version : base.version)
  const version = Number(draft.version)
  if (!Number.isInteger(version) || version < 1) {
    push('BAD_ARGUMENT', 'version 必须是 >= 1 的整数')
  } else if (Number.isInteger(baseVersion) && baseVersion >= 1 && version <= baseVersion) {
    push('BAD_ARGUMENT', `新版本号 ${version} 必须大于原版本号 ${baseVersion}`)
  }

  const questionType = trim(draft.question_type) || trim(base.question_type)
  if (!QUESTION_TYPE_VALUES.includes(questionType)) {
    push('BAD_ARGUMENT', 'question_type 不在允许集合内：' + (questionType || '(空)'))
  }

  const totalScore = Number(draft.total_score)
  if (!Number.isFinite(totalScore) || totalScore <= 0 || totalScore > 150) {
    push('SCORE_NOT_CLOSED', '题目满分必须是 0–150 之间的正数')
  }

  const templateRef = normalizeTemplateRef(draft.template_ref) || normalizeTemplateRef(base.template_ref)
  const rawRules = Array.isArray(draft.rules) ? draft.rules : []
  if (!rawRules.length) push('SCORE_NOT_CLOSED', 'rules 为空，无法闭合分值')

  const rules = rawRules.map((row, index) => {
    const source = row && typeof row === 'object' ? row : {}
    const layer = source.layer === 'generic' ? 'generic' : 'content'
    const extras = source.extras && typeof source.extras === 'object' && !Array.isArray(source.extras)
      ? source.extras
      : {}
    const maxScoreRaw = Number(source.max_score)
    const maxScore = Number.isFinite(maxScoreRaw) ? round3(maxScoreRaw) : NaN
    const out = Object.assign({}, extras, {
      code: trim(source.code),
      group: trim(source.group) || (layer === 'generic' ? '' : '内容要点'),
      point_no: trim(source.point_no) || String(index + 1),
      max_score: maxScore,
      criterion: trim(source.criterion),
      negative_example: trim(source.negative_example),
      tags: splitRevisionTags(source.tags),
      note: trim(source.note),
      layer
    })
    if (layer === 'generic') {
      out.template_rule_id = trim(source.template_rule_id) || trim(extras.template_rule_id)
      out.template_id =
        trim(source.template_id) ||
        trim(extras.template_id) ||
        (templateRef ? templateRef.template_id : '')
      const tvRaw =
        source.template_version !== undefined && source.template_version !== null && source.template_version !== ''
          ? source.template_version
          : extras.template_version !== undefined && extras.template_version !== null && extras.template_version !== ''
            ? extras.template_version
            : templateRef
              ? templateRef.template_version
              : ''
      const tv = Number(tvRaw)
      if (Number.isInteger(tv) && tv >= 1) out.template_version = tv
      else delete out.template_version
    } else {
      delete out.template_rule_id
      delete out.template_id
      delete out.template_version
    }
    return out
  })

  // 按行补充结构性校验（判据/负面示例/编号唯一/标签冲突等由 validateRubric 一并检查）
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]
    const label = rule.code || `第 ${i + 1} 条`
    if (!rule.code) {
      push('CODE_DUPLICATED', `第 ${i + 1} 条缺少编号`, { rule_index: i })
    }
    if (!Number.isFinite(rule.max_score) || rule.max_score <= 0 || rule.max_score > 150) {
      push('SCORE_NOT_CLOSED', `第 ${i + 1} 条分值无效（必须大于 0）`, { rule_index: i })
    }
    if (rule.layer === 'generic' && !rule.template_rule_id) {
      push('BAD_ARGUMENT', `第 ${i + 1} 条（${label}）是通用规则但缺少 template_rule_id`, { rule_index: i })
    }
  }

  const rowsForValidation = rules.map((rule, index) => ({
    row_no: index + 1,
    line_no: index + 1,
    code: rule.code,
    group: rule.group,
    point_no: rule.point_no,
    max_score: rule.max_score,
    criterion: rule.criterion,
    negative_example: rule.negative_example,
    tags: rule.tags,
    note: rule.note
  }))

  // 复用四项校验（分值闭合 / 编号唯一 / 判据可检验+负面示例 / 标签互斥）
  const checked = validateRubric({
    meta: {
      rubric_id: rubricId,
      version: Number.isInteger(version) ? version : 1,
      total_score: Number.isFinite(totalScore) ? totalScore : NaN
    },
    rows: rowsForValidation,
    rules: tagRules
  })
  for (let i = 0; i < checked.violations.length; i += 1) {
    const item = checked.violations[i] || {}
    if (item.severity !== 'error') continue
    violations.push({
      code: item.code || 'VALIDATION_FAILED',
      message: item.message || '采分点校验未通过',
      severity: 'error',
      rule_rows: Array.isArray(item.rows) ? item.rows.slice() : undefined,
      detail: item.detail
    })
  }

  // 若新版本仍由题目绑定，满分必须与绑定题目一致（question.update 会强校验，先在此拦下，避免生成无法绑定的孤儿版本）
  if (Number.isFinite(totalScore)) {
    for (let i = 0; i < boundQuestions.length; i += 1) {
      const q = boundQuestions[i] || {}
      const qScore = Number(q.total_score)
      if (Number.isFinite(qScore) && Math.abs(qScore - totalScore) > 1e-6) {
        const label = trim(q.title) || trim(q.question_no) || trim(q._id || q.id) || `第 ${i + 1} 道题`
        push(
          'SCORE_NOT_CLOSED',
          `题目「${label}」满分为 ${round3(qScore)} 分，与修改后的采分点合计 ${round3(totalScore)} 分不一致；请保持原题目满分或同步调整题目满分`
        )
      }
    }
  }

  if (violations.length) {
    return { passed: false, violations, rubric: null }
  }

  const scoringStrategy = 'assign'
  const contentForChecksum = {
    rubric_id: rubricId,
    version,
    question_type: questionType,
    total_score: round3(totalScore),
    scoring_strategy: scoringStrategy,
    rules: rules.map((rule) => ({
      code: rule.code,
      group: rule.group,
      max_score: rule.max_score,
      criterion: rule.criterion,
      negative_example: rule.negative_example,
      tags: rule.tags
    }))
  }
  const checksum = sha256Hex(JSON.stringify(sortKeysDeep(contentForChecksum)))

  const groupMap = new Map()
  for (const rule of rules) {
    const name = rule.group || '未分组'
    const current = groupMap.get(name) || { name, max_score: 0, rule_count: 0 }
    current.max_score = round3(current.max_score + (Number.isFinite(rule.max_score) ? rule.max_score : 0))
    current.rule_count += 1
    groupMap.set(name, current)
  }

  const genericCount = rules.filter((rule) => rule.layer === 'generic').length
  const contentCount = rules.length - genericCount

  const rubric = {
    schema_version: 1,
    rubric_id: rubricId,
    version,
    title: trim(draft.title) || trim(base.title),
    question_type: questionType,
    total_score: round3(totalScore),
    scoring_strategy: scoringStrategy,
    version_policy: 'append_only',
    rule_count: rules.length,
    groups: Array.from(groupMap.values()),
    rules,
    checksum,
    template_ref: templateRef,
    layer_summary: {
      reusable_rule_count: genericCount,
      non_reusable_rule_count: contentCount
    },
    source: {
      file: '',
      total_score_inferred: false,
      kind: 'revision',
      base_version: Number.isInteger(baseVersion) ? baseVersion : null
    },
    generated_at: new Date().toISOString()
  }

  return { passed: true, violations: [], rubric }
}
