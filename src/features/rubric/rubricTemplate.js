/**
 * 评分标准两层模型：题型模板（可复用层）→ 冻结实例（题目级）
 *
 * 本模块是**纯浏览器可用**的实现（不依赖 node:*）：
 * - 管理端「采分点库 → 按模板新建」直接调用，先在浏览器实例化并跑四项校验，
 *   再把冻结实例交给云函数 rubric.import 入库；
 * - scripts/rubric/template.mjs 只是本模块的 Node 侧转出口，CLI 与测试共用同一套逻辑。
 *
 * 边界：
 * - 模板 = 题型骨架（分组）+ 通用维度规则（结构/格式/字数…），按 template_id@version 冻结；
 * - 内容要点（逐题）必须由本模块的层标记约束为 layer: 'content'，禁止冒充 generic；
 * - 实例化产物是自包含的 ruled 列表 + checksum，之后评分只读实例，不回读模板。
 */

import { validateRubric } from '../../../scripts/rubric/validate.mjs'
import { QUESTION_TYPES as QUESTION_TYPE_ENUM, IMPLEMENTED_STRATEGIES } from '../../lib/constants.js'
import { normalizeRuleCode } from '../../lib/ruleCode.js'

export const TEMPLATE_LAYER = Object.freeze({
  REUSABLE: 'reusable',
  GENERIC: 'generic',
  CONTENT: 'content'
})

export const TEMPLATE_CODES = Object.freeze({
  TEMPLATE_INVALID: 'TEMPLATE_INVALID',
  TEMPLATE_UNSUPPORTED: 'TEMPLATE_UNSUPPORTED',
  TEMPLATE_QUESTION_TYPE_MISMATCH: 'TEMPLATE_QUESTION_TYPE_MISMATCH',
  TEMPLATE_VAR_MISSING: 'TEMPLATE_VAR_MISSING',
  TEMPLATE_GROUP_RULES: 'TEMPLATE_GROUP_RULES',
  TEMPLATE_OPTION_UNKNOWN: 'TEMPLATE_OPTION_UNKNOWN',
  LAYER_OVERRIDE_FORBIDDEN: 'LAYER_OVERRIDE_FORBIDDEN',
  CONTENT_GROUP_MISSING: 'CONTENT_GROUP_MISSING',
  CONTENT_RULE_IN_GENERIC_GROUP: 'CONTENT_RULE_IN_GENERIC_GROUP',
  TEMPLATE_CATALOG_INVALID: 'TEMPLATE_CATALOG_INVALID'
})

const QUESTION_TYPES = Object.freeze(Object.values(QUESTION_TYPE_ENUM))
const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g

/* ------------------------------------------------------------------ */
/* SHA-256（纯 JS，输出与 node:crypto 的 hex 一致）                        */
/* ------------------------------------------------------------------ */

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]

function rotr32(value, bits) {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0
}

export function bytesToHex(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16)
  }
  return out
}

export function sha256Hex(input) {
  const text = String(input === undefined || input === null ? '' : input)
  const data = new TextEncoder().encode(text)
  const bitLen = data.length * 8
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64
  const bytes = new Uint8Array(paddedLen)
  bytes.set(data)
  bytes[data.length] = 0x80
  const view = new DataView(bytes.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  const h = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ]
  const w = new Uint32Array(64)

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0
      const s1 = (rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }

    let a = h[0]
    let b = h[1]
    let c = h[2]
    let d = h[3]
    let e = h[4]
    let f = h[5]
    let g = h[6]
    let hh = h[7]

    for (let i = 0; i < 64; i += 1) {
      const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0
      const ch = ((e & f) ^ (~e & g)) >>> 0
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0
      const temp2 = (S0 + maj) >>> 0

      hh = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    h[0] = (h[0] + a) >>> 0
    h[1] = (h[1] + b) >>> 0
    h[2] = (h[2] + c) >>> 0
    h[3] = (h[3] + d) >>> 0
    h[4] = (h[4] + e) >>> 0
    h[5] = (h[5] + f) >>> 0
    h[6] = (h[6] + g) >>> 0
    h[7] = (h[7] + hh) >>> 0
  }

  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  for (let i = 0; i < 8; i += 1) outView.setUint32(i * 4, h[i], false)
  return bytesToHex(out)
}

/* ------------------------------------------------------------------ */
/* 通用工具                                                             */
/* ------------------------------------------------------------------ */

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key])
    return out
  }
  return value
}

function round3(value) {
  return Math.round(value * 1000) / 1000
}

function findPlaceholders(text) {
  const names = []
  const source = String(text || '')
  let match = PLACEHOLDER_RE.exec(source)
  while (match) {
    if (names.indexOf(match[1]) === -1) names.push(match[1])
    match = PLACEHOLDER_RE.exec(source)
  }
  PLACEHOLDER_RE.lastIndex = 0
  return names
}

/** 模板内容指纹（不含生成时间；覆盖所有影响展开结果的字段） */
export function templateChecksum(template) {
  const { generated_at: _generatedAt, ...content } = template || {}
  return sha256Hex(JSON.stringify(sortKeysDeep(content)))
}

/** 从模板通用规则里收集所有占位变量名 */
export function declaredVariableNames(template) {
  const names = []
  for (const rule of (template && template.generic_rules) || []) {
    const declared = Array.isArray(rule.variables) ? rule.variables : []
    for (const name of declared) if (names.indexOf(name) === -1) names.push(name)
    for (const used of findPlaceholders(rule.criterion).concat(findPlaceholders(rule.negative_example))) {
      if (names.indexOf(used) === -1 && declared.includes(used)) names.push(used)
    }
  }
  return names
}

/* ------------------------------------------------------------------ */
/* 模板校验                                                             */
/* ------------------------------------------------------------------ */

/**
 * 校验单个模板结构（不校验题目侧内容）。
 * @returns {{field:string, message:string}[]} 空数组表示通过
 */
export function validateTemplate(template) {
  const problems = []
  const add = (field, message) => problems.push({ field, message })

  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    add('template', '模板必须是对象')
    return problems
  }

  if (!String(template.template_id || '').trim()) add('template_id', '缺少 template_id')
  if (!Number.isInteger(Number(template.template_version)) || Number(template.template_version) < 1) {
    add('template_version', 'template_version 必须是 >= 1 的整数')
  }
  if (!QUESTION_TYPES.includes(template.question_type)) {
    add('question_type', `question_type 不在允许集合内：${template.question_type}`)
  }
  if (typeof template.supported !== 'boolean') add('supported', 'supported 必须是布尔值')
  if (!IMPLEMENTED_STRATEGIES.includes(template.scoring_strategy) && template.supported !== false) {
    add('scoring_strategy', `已启用的模板只允许 assign 策略，收到：${template.scoring_strategy}`)
  }

  const groups = Array.isArray(template.groups) ? template.groups : []
  const groupByName = new Map()
  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i] || {}
    const name = String(group.name || '').trim()
    if (!name) add(`groups[${i}].name`, '分组名不能为空')
    else if (groupByName.has(name)) add(`groups[${i}].name`, `分组名重复：${name}`)
    if (!['content', 'generic'].includes(group.layer)) {
      add(`groups[${i}].layer`, `分组 ${name || i} 的 layer 只能是 content / generic`)
    }
    const minRules = group.min_rules === undefined ? 0 : group.min_rules
    const maxRules = group.max_rules
    if (!Number.isInteger(minRules) || minRules < 0) add(`groups[${i}].min_rules`, 'min_rules 必须是 >= 0 的整数')
    if (maxRules !== undefined && (!Number.isInteger(maxRules) || maxRules < minRules)) {
      add(`groups[${i}].max_rules`, 'max_rules 必须是 >= min_rules 的整数')
    }
    groupByName.set(name, group)
  }

  const genericRules = Array.isArray(template.generic_rules) ? template.generic_rules : []
  const genericIds = new Set()
  for (let i = 0; i < genericRules.length; i += 1) {
    const rule = genericRules[i] || {}
    const rid = String(rule.template_rule_id || '').trim()
    const label = rid || `generic_rules[${i}]`
    if (!rid) add(`generic_rules[${i}].template_rule_id`, '缺少 template_rule_id')
    else if (genericIds.has(rid)) add(`generic_rules[${i}].template_rule_id`, `template_rule_id 重复：${rid}`)
    else genericIds.add(rid)

    if (!String(rule.code_hint || '').trim()) add(`generic_rules[${i}].code_hint`, `${label} 缺少 code_hint`)
    if (!groupByName.has(rule.group)) {
      add(`generic_rules[${i}].group`, `${label} 使用了未声明的分组：${rule.group}`)
    } else if (groupByName.get(rule.group).layer !== 'generic' && rule.required === true) {
      // 通用规则可以挂在 content 分组上（如「针对性」与要点共用分组），但必须是可选项，
      // 否则它会挤占逐题内容要点的分值预算，且让 content 层不再完全由教研逐题掌控。
      add(`generic_rules[${i}].group`, `${label} 挂在 content 分组上时必须 required=false`)
    }
    if (!(Number(rule.max_score) > 0)) add(`generic_rules[${i}].max_score`, `${label} 的 max_score 必须大于 0`)
    if (typeof rule.required !== 'boolean') add(`generic_rules[${i}].required`, `${label} 的 required 必须是布尔值`)
    if (!String(rule.criterion || '').trim()) add(`generic_rules[${i}].criterion`, `${label} 判据为空`)
    if (!String(rule.negative_example || '').trim()) {
      add(`generic_rules[${i}].negative_example`, `${label} 缺少负面示例`)
    }

    const declaredVars = Array.isArray(rule.variables) ? rule.variables : []
    const usedVars = findPlaceholders(rule.criterion).concat(findPlaceholders(rule.negative_example))
    for (const name of usedVars) {
      if (!declaredVars.includes(name)) {
        add(`generic_rules[${i}].variables`, `${label} 使用了未声明的占位变量 {{${name}}}`)
      }
    }
  }

  if (template.supported === true) {
    if (!groups.length) add('groups', '已启用的模板必须声明分组骨架')
    const hasContentGroup = groups.some((group) => group && group.layer === 'content')
    if (!hasContentGroup) add('groups', '已启用的模板至少要有一个 content 分组（逐题内容要点）')
  }

  if (template.question_type === 'essay' && template.supported === false) {
    const tiers = Array.isArray(template.tiers) ? template.tiers : []
    if (!tiers.length) add('tiers', '档位制模板必须声明 tiers')
  }

  return problems
}

/** 校验整份模板目录：版本唯一、各题型齐全、结构合法 */
export function validateTemplateCatalog(catalog) {
  const problems = []
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.templates)) {
    return [{ field: 'templates', message: '模板目录缺少 templates 数组' }]
  }

  const seen = new Set()
  const covered = new Set()
  for (let i = 0; i < catalog.templates.length; i += 1) {
    const template = catalog.templates[i]
    const tag = `${template && template.template_id}@v${template && template.template_version}`
    for (const item of validateTemplate(template)) {
      problems.push({ field: `templates[${i}].${item.field}`, message: `${tag}: ${item.message}` })
    }
    if (template && template.template_id) {
      const key = tag
      if (seen.has(key)) problems.push({ field: `templates[${i}]`, message: `模板版本重复：${key}` })
      seen.add(key)
      covered.add(template.question_type)
    }
  }

  for (const type of QUESTION_TYPES) {
    if (!covered.has(type)) {
      problems.push({ field: 'templates', message: `缺少题型模板覆盖：${type}` })
    }
  }

  return problems
}

/** 查找模板；不传版本时取同一 template_id 的最高版本 */
export function findTemplate(catalog, templateId, templateVersion) {
  const list = catalog && Array.isArray(catalog.templates) ? catalog.templates : []
  const candidates = list.filter((template) => template && template.template_id === templateId)
  if (!candidates.length) return null
  if (templateVersion !== undefined && templateVersion !== null && templateVersion !== '') {
    const version = Number(templateVersion)
    return candidates.find((template) => Number(template.template_version) === version) || null
  }
  return candidates
    .slice()
    .sort((a, b) => Number(b.template_version) - Number(a.template_version))[0]
}

/* ------------------------------------------------------------------ */
/* 实例化：模板 + 逐题内容要点 → 冻结 rubric                              */
/* ------------------------------------------------------------------ */

function expandPlaceholders(text, variables) {
  const missing = []
  const raw = String(text || '')
  const output = raw.replace(PLACEHOLDER_RE, function (_whole, name) {
    const value = variables[name]
    if (value === undefined || value === null || String(value).trim() === '') {
      if (!missing.includes(name)) missing.push(name)
      return `{{${name}}}`
    }
    return String(value)
  })
  PLACEHOLDER_RE.lastIndex = 0
  return { text: output, missing }
}

function collectVariables(question, variables) {
  const out = {}
  const fromQuestion = question && typeof question === 'object' ? question : {}
  for (const key of ['word_limit', 'word_min', 'word_max', 'doc_type']) {
    if (fromQuestion[key] !== undefined && fromQuestion[key] !== null) out[key] = fromQuestion[key]
  }
  if (variables && typeof variables === 'object') {
    for (const key of Object.keys(variables)) {
      if (variables[key] !== undefined && variables[key] !== null) out[key] = variables[key]
    }
  }
  return out
}

function buildViolation(code, message, detail = {}) {
  return { code, severity: 'error', message, rows: [], detail }
}

/**
 * 与 scripts/rubric/import.mjs 的 buildRubric 等价的纯浏览器版本。
 * 保持 checksum 覆盖范围完全一致：只覆盖决定分数的内容。
 */
function buildFrozenRubric({ meta, rows }) {
  const ruleRows = rows.map((row) => ({
    code: row.code,
    group: row.group,
    point_no: row.point_no,
    max_score: row.max_score,
    criterion: row.criterion,
    negative_example: row.negative_example,
    tags: row.tags,
    note: row.note,
    source_line: row.source_line === undefined ? row.row_no : row.source_line
  }))

  const groupMap = new Map()
  for (const row of ruleRows) {
    const name = row.group || '未分组'
    const current = groupMap.get(name) || { name, max_score: 0, rule_count: 0 }
    current.max_score = round3(current.max_score + row.max_score)
    current.rule_count += 1
    groupMap.set(name, current)
  }

  const contentForChecksum = {
    rubric_id: meta.rubric_id,
    version: meta.version,
    question_type: meta.question_type,
    total_score: meta.total_score,
    scoring_strategy: meta.scoring_strategy,
    rules: ruleRows.map((row) => ({
      code: row.code,
      group: row.group,
      max_score: row.max_score,
      criterion: row.criterion,
      negative_example: row.negative_example,
      tags: row.tags
    }))
  }
  const checksum = sha256Hex(JSON.stringify(sortKeysDeep(contentForChecksum)))

  return {
    schema_version: 1,
    rubric_id: meta.rubric_id,
    version: meta.version,
    title: meta.title,
    question_type: meta.question_type,
    total_score: meta.total_score,
    scoring_strategy: meta.scoring_strategy,
    version_policy: 'append_only',
    rule_count: ruleRows.length,
    groups: [...groupMap.values()],
    rules: ruleRows,
    checksum,
    source: { file: '', total_score_inferred: false },
    generated_at: new Date().toISOString()
  }
}

/**
 * 直接人工/整理录入的「逐题内容要点」→ 一份完整 rubric 文档（未入库，未冻结）。
 *
 * 与 instantiateTemplate 的区别：不引用可复用模板（没有通用结构分规则），
 * 规则全部来自管理员确认过的逐题赋分要点；仍然遵守同一套底线：
 * 分值不闭合（rules 合计 !== total_score）返回 passed:false，绝不编造分值。
 *
 * @param {object} input
 * @param {object} input.rubric { rubric_id, version, title, question_type, total_score, scoring_strategy? }
 * @param {object[]} input.rules [{ code, group, point_no, max_score, criterion, negative_example, tags?, note? }]
 * @returns {{ passed:boolean, violations:object[], rubric:object|null }}
 */
export function buildAssignedRubric(input) {
  const meta = (input && input.rubric) || {}
  const rawRules = Array.isArray(input && input.rules) ? input.rules : []
  const totalScore = Number(meta.total_score)
  const violations = []
  const rules = []

  if (!String(meta.rubric_id || '').trim()) {
    violations.push({ code: 'BAD_ARGUMENT', message: '缺少 rubric_id' })
  }
  const version = Number(meta.version)
  if (!Number.isInteger(version) || version < 1) {
    violations.push({ code: 'BAD_ARGUMENT', message: 'version 必须是 >= 1 的整数' })
  }
  if (!Number.isFinite(totalScore) || totalScore <= 0) {
    violations.push({ code: 'SCORE_NOT_CLOSED', message: '题目满分无效，无法闭合' })
  }
  const questionType = String(meta.question_type || 'summary').trim()
  if (!QUESTION_TYPES.includes(questionType)) {
    violations.push({ code: 'BAD_ARGUMENT', message: 'question_type 不在允许集合内：' + questionType })
  }
  if (!rawRules.length) {
    violations.push({ code: 'SCORE_NOT_CLOSED', message: '没有赋分要点（rules 为空），无法计分' })
  }

  let sum = 0
  const seen = {}
  rawRules.forEach((raw, index) => {
    const item = raw || {}
    const code = String(item.code || '').trim() || 'K' + (index + 1)
    const maxScore = Number(item.max_score)
    const criterion = String(item.criterion || '').trim()
    const negativeExample = String(item.negative_example || '').trim()
    if (!Number.isFinite(maxScore) || maxScore <= 0) {
      violations.push({ code: 'SCORE_NOT_CLOSED', message: '第 ' + (code || index + 1) + ' 条分值无效（必须 > 0）' })
    } else {
      sum += maxScore
    }
    if (seen[normalizeRuleCode(code)]) violations.push({ code: 'CODE_DUPLICATED', message: '编号重复：' + code })
    seen[normalizeRuleCode(code)] = true
    if (!criterion) violations.push({ code: 'CRITERION_EMPTY', message: '采分点 ' + code + ' 判据为空' })
    if (!negativeExample) {
      violations.push({ code: 'CRITERION_EMPTY', message: '采分点 ' + code + ' 缺少负面示例' })
    }
    rules.push({
      code: code,
      group: String(item.group || '').trim() || '内容要点',
      point_no: String(item.point_no || '').trim() || String(index + 1),
      max_score: Number.isFinite(maxScore) ? round3(maxScore) : NaN,
      criterion: criterion,
      negative_example: negativeExample,
      tags: Array.isArray(item.tags) ? item.tags.map((t) => String(t || '').trim()).filter(Boolean) : [],
      note: String(item.note || '').trim()
    })
  })

  if (Number.isFinite(totalScore) && totalScore > 0 && Math.abs(round3(sum) - round3(totalScore)) > 1e-6) {
    violations.push({
      code: 'SCORE_NOT_CLOSED',
      message: '赋分要点合计 ' + round3(sum) + ' 分，与题目满分 ' + round3(totalScore) + ' 分不一致',
      detail: { sum: round3(sum), total_score: round3(totalScore) }
    })
  }

  if (violations.length) {
    return { passed: false, violations: violations, rubric: null }
  }

  const rubric = buildFrozenRubric({
    meta: {
      rubric_id: String(meta.rubric_id).trim(),
      version: version,
      title: String(meta.title || ''),
      question_type: questionType,
      total_score: totalScore,
      scoring_strategy: 'assign'
    },
    rows: rules.map((rule, idx) => Object.assign({}, rule, {
      layer: TEMPLATE_LAYER.CONTENT,
      row_no: idx + 1
    }))
  })
  rubric.rules = rubric.rules.map((rule) => Object.assign({}, rule, { layer: TEMPLATE_LAYER.CONTENT }))
  rubric.version_policy = 'append_only'
  rubric.template_ref = null
  rubric.layer_summary = {
    reusable_rule_count: 0,
    non_reusable_rule_count: rules.length
  }
  rubric.source = {
    file: '',
    total_score_inferred: false,
    kind: 'direct_input'
  }
  return { passed: true, violations: [], rubric: rubric }
}

/**
 * 实例化：模板 + 逐题内容要点 → 一份完整 rubric（未入库，未冻结）。
 *
 * @param {object} input
 * @param {object} input.catalog 模板目录（src/data/rubricTemplates.json 内容）
 * @param {string} input.template_id
 * @param {number} [input.template_version]
 * @param {object} input.question { rubric_id, version, title?, question_type?, total_score, word_limit? ... }
 * @param {object[]} input.contentRules 逐题内容要点（非复用层），结构同 rubric rule
 * @param {string[]} [input.include_optional_generic] 显式启用的可选通用规则 id
 * @param {object} [input.variables] 占位变量（如 { word_min, word_max }）
 * @param {object} [input.tagRules] 标签互斥规则；不传则不启用标签冲突校验（调用方应传入）
 */
export function instantiateTemplate(input) {
  const params = input || {}
  const {
    catalog,
    template_id: templateId,
    template_version: templateVersion,
    question = {},
    contentRules = [],
    include_optional_generic: includeOptionalGeneric = [],
    variables = {},
    tagRules = {}
  } = params

  const violations = []

  const template = findTemplate(catalog, templateId, templateVersion)
  if (!template) {
    violations.push(
      buildViolation(TEMPLATE_CODES.TEMPLATE_INVALID, `未找到模板：${templateId || '（空）'}`, {
        template_id: templateId || null,
        template_version: templateVersion === undefined ? null : templateVersion
      })
    )
    return { passed: false, violations, checks: [], rubric: null, template: null }
  }

  const templateProblems = validateTemplate(template)
  for (const problem of templateProblems) {
    violations.push(
      buildViolation(TEMPLATE_CODES.TEMPLATE_INVALID, `模板结构不合法：${problem.message}`, {
        field: problem.field
      })
    )
  }

  if (template.supported !== true) {
    violations.push(
      buildViolation(
        TEMPLATE_CODES.TEMPLATE_UNSUPPORTED,
        `模板 ${template.template_id} 为 ${template.scoring_strategy} 策略（未实现），不能实例化为可计分 rubric`,
        { template_id: template.template_id, scoring_strategy: template.scoring_strategy }
      )
    )
    return { passed: false, violations, checks: [], rubric: null, template }
  }

  const questionType = String(question.question_type || template.question_type || '').trim()
  if (questionType !== template.question_type) {
    violations.push(
      buildViolation(
        TEMPLATE_CODES.TEMPLATE_QUESTION_TYPE_MISMATCH,
        `题目题型 ${questionType || '（未声明）'} 与模板题型 ${template.question_type} 不一致`,
        { question_type: questionType, template_question_type: template.question_type }
      )
    )
  }

  const rubricId = String(question.rubric_id || '').trim()
  if (!rubricId) violations.push(buildViolation('BAD_ARGUMENT', '缺少 rubric_id'))
  if (!Number.isInteger(Number(question.version)) || Number(question.version) < 1) {
    violations.push(buildViolation('BAD_ARGUMENT', 'version 必须是 >= 1 的整数'))
  }
  const totalScore = Number(question.total_score)
  if (!Number.isFinite(totalScore) || totalScore <= 0) {
    violations.push(buildViolation('BAD_ARGUMENT', 'total_score 必须是大于 0 的数值'))
  }

  const groups = Array.isArray(template.groups) ? template.groups : []
  const groupByName = new Map(groups.map((group) => [group.name, group]))

  /* ---------------- 逐题内容要点校验（非复用层边界） ---------------- */

  if (!Array.isArray(contentRules)) {
    violations.push(buildViolation('BAD_ARGUMENT', 'contentRules 必须是数组'))
  }
  const safeContentRules = Array.isArray(contentRules) ? contentRules : []

  for (let i = 0; i < safeContentRules.length; i += 1) {
    const rule = safeContentRules[i] || {}
    const label = String(rule.code || `contentRules[${i}]`)
    if (rule.layer !== undefined && rule.layer !== TEMPLATE_LAYER.CONTENT) {
      violations.push(
        buildViolation(
          TEMPLATE_CODES.LAYER_OVERRIDE_FORBIDDEN,
          `内容要点 ${label} 不得声明为 ${rule.layer}：通用规则只能由模板展开`,
          { code: rule.code || null, layer: rule.layer }
        )
      )
    }
    const groupDef = groupByName.get(rule.group)
    if (!groupDef) {
      violations.push(
        buildViolation(
          TEMPLATE_CODES.CONTENT_GROUP_MISSING,
          `内容要点 ${label} 的分组「${rule.group || '（空）'}」未在模板 ${template.template_id} 中声明`,
          { code: rule.code || null, group: rule.group || null, available: groups.map((group) => group.name) }
        )
      )
    } else if (groupDef.layer !== TEMPLATE_LAYER.CONTENT) {
      violations.push(
        buildViolation(
          TEMPLATE_CODES.CONTENT_RULE_IN_GENERIC_GROUP,
          `内容要点 ${label} 不能放进 generic 分组「${groupDef.name}」`,
          { code: rule.code || null, group: groupDef.name }
        )
      )
    }
  }

  /* ---------------- 通用规则展开（可复用层） ---------------- */

  const vars = collectVariables(question, variables)
  const genericRules = Array.isArray(template.generic_rules) ? template.generic_rules : []
  const genericById = new Map(genericRules.map((rule) => [rule.template_rule_id, rule]))
  const requestedOptional = Array.isArray(includeOptionalGeneric) ? includeOptionalGeneric : []
  const optionalSet = new Set()

  for (const id of requestedOptional) {
    const rule = genericById.get(id)
    if (!rule) {
      violations.push(
        buildViolation(TEMPLATE_CODES.TEMPLATE_OPTION_UNKNOWN, `模板中不存在可启用规则：${id}`, {
          template_rule_id: id
        })
      )
      continue
    }
    if (rule.required === true) continue // 必选规则本来就会展开，忽略重复请求
    optionalSet.add(id)
  }

  const expandedGeneric = []
  const genericRows = []
  for (let i = 0; i < genericRules.length; i += 1) {
    const rule = genericRules[i]
    if (rule.required !== true && !optionalSet.has(rule.template_rule_id)) continue

    const criterionExpanded = expandPlaceholders(rule.criterion, vars)
    const negativeExpanded = expandPlaceholders(rule.negative_example, vars)
    const missing = []
    for (const name of criterionExpanded.missing.concat(negativeExpanded.missing)) {
      if (!missing.includes(name)) missing.push(name)
    }
    if (missing.length) {
      violations.push(
        buildViolation(
          TEMPLATE_CODES.TEMPLATE_VAR_MISSING,
          `通用规则 ${rule.template_rule_id} 缺少占位变量：${missing.join('、')}`,
          { template_rule_id: rule.template_rule_id, missing }
        )
      )
    }

    expandedGeneric.push(rule.template_rule_id)
    genericRows.push({
      code: String(rule.code_hint || rule.template_rule_id).trim(),
      group: rule.group,
      point_no: String(rule.point_no || i + 1),
      max_score: Number(rule.max_score),
      criterion: criterionExpanded.text,
      negative_example: negativeExpanded.text,
      tags: Array.isArray(rule.tags) ? rule.tags.slice() : [],
      note: String(rule.note || ''),
      layer: TEMPLATE_LAYER.GENERIC,
      template_rule_id: rule.template_rule_id,
      template_id: template.template_id,
      template_version: Number(template.template_version),
      source_line: 0
    })
  }

  const contentRows = safeContentRules.map((rule, index) => ({
    code: String(rule.code || '').trim(),
    group: String(rule.group || '').trim(),
    point_no: String(rule.point_no || index + 1),
    max_score: Number(rule.max_score),
    criterion: String(rule.criterion || ''),
    negative_example: String(rule.negative_example || ''),
    tags: Array.isArray(rule.tags) ? rule.tags.slice() : [],
    note: String(rule.note || ''),
    layer: TEMPLATE_LAYER.CONTENT,
    source_line: Number(rule.source_line) || 0
  }))

  /* ---------------- 分组条数覆盖（骨架约束） ---------------- */

  const counts = {}
  for (const row of genericRows.concat(contentRows)) {
    if (row.group) counts[row.group] = (counts[row.group] || 0) + 1
  }
  for (const group of groups) {
    const actual = counts[group.name] || 0
    const minRules = group.min_rules === undefined ? 0 : group.min_rules
    if (actual < minRules) {
      violations.push(
        buildViolation(
          TEMPLATE_CODES.TEMPLATE_GROUP_RULES,
          `分组「${group.name}」至少需要 ${minRules} 条规则，实际 ${actual} 条`,
          { group: group.name, actual, min_rules: minRules }
        )
      )
    }
    if (group.max_rules !== undefined && actual > group.max_rules) {
      violations.push(
        buildViolation(
          TEMPLATE_CODES.TEMPLATE_GROUP_RULES,
          `分组「${group.name}」最多允许 ${group.max_rules} 条规则，实际 ${actual} 条`,
          { group: group.name, actual, max_rules: group.max_rules }
        )
      )
    }
  }

  /* ---------------- 按模板分组顺序排列并跑四项校验 ---------------- */

  const groupOrder = new Map(groups.map((group, index) => [group.name, index]))
  const orderedRows = genericRows
    .concat(contentRows)
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const orderA = groupOrder.has(a.row.group) ? groupOrder.get(a.row.group) : groups.length
      const orderB = groupOrder.has(b.row.group) ? groupOrder.get(b.row.group) : groups.length
      return orderA - orderB || a.index - b.index
    })
    .map((entry) => entry.row)

  const rowsForValidation = orderedRows.map((row, index) => ({
    row_no: index + 1,
    line_no: index + 1,
    code: row.code,
    group: row.group,
    point_no: row.point_no,
    max_score: row.max_score,
    criterion: row.criterion,
    negative_example: row.negative_example,
    tags: row.tags,
    note: row.note
  }))

  const result = validateRubric({
    meta: {
      rubric_id: rubricId,
      version: Number(question.version),
      total_score: Number.isFinite(totalScore) ? totalScore : NaN
    },
    rows: rowsForValidation,
    rules: tagRules
  })

  const allViolations = violations.concat(result.violations)
  const passed = allViolations.filter((item) => item.severity === 'error').length === 0 && result.passed

  if (!passed) {
    return { passed: false, violations: allViolations, checks: result.checks, rubric: null, template }
  }

  const meta = {
    rubric_id: rubricId,
    version: Number(question.version),
    title: String(question.title || template.title || ''),
    question_type: template.question_type,
    total_score: totalScore,
    scoring_strategy: 'assign'
  }

  const rubric = buildFrozenRubric({ meta, rows: rowsForValidation })

  const layerByCode = new Map(orderedRows.map((row) => [row.code, row]))
  rubric.rules = rubric.rules.map((rule) => {
    const source = layerByCode.get(rule.code) || {}
    const out = Object.assign({}, rule, { layer: source.layer || TEMPLATE_LAYER.CONTENT })
    if (source.layer === TEMPLATE_LAYER.GENERIC) {
      out.template_rule_id = source.template_rule_id
      out.template_id = source.template_id
      out.template_version = source.template_version
    }
    return out
  })

  rubric.template_ref = {
    template_id: template.template_id,
    template_version: Number(template.template_version),
    template_checksum: templateChecksum(template)
  }
  rubric.layer_summary = {
    reusable_rule_count: genericRows.length,
    non_reusable_rule_count: contentRows.length
  }
  rubric.source = Object.assign({}, rubric.source, {
    kind: 'template_instance',
    template_id: template.template_id,
    template_version: Number(template.template_version)
  })

  return {
    passed: true,
    violations: [],
    checks: result.checks,
    rubric,
    template,
    expanded_generic: expandedGeneric
  }
}
