/**
 * 申论题目与评分标准标准化类目（shenlun.taxonomy/1）读取与校验。
 *
 * - 数据源：shared/backend/paper/shenlunTaxonomy.json（唯一枚举来源；代码只读这张表，不散落硬编码）
 * - 题目类目：5 个一级题型（与 constants.js 的 QUESTION_TYPES 一致）→ 二级子类 code
 * - 评分标准类目：评分维度（content/structure/format/language/length/essay_*）、
 *   规则类型、给分方式、证据类型、分组映射、受控标签
 * - 验证：validateTaxonomy() 供测试与导入检查用，不修改任何运行时状态
 */
import catalog from '../../../shared/backend/paper/shenlunTaxonomy.json' with { type: 'json' }
import rubricTemplates from '../../data/rubricTemplates.json' with { type: 'json' }

export const TAXONOMY = catalog

export const ANSWER_ELEMENTS = catalog.answer_elements || []
export const MATERIAL_SCOPES = catalog.material_scopes || []
export const QUESTION_TYPES = catalog.question_types || []

function findIn(list, code) {
  const target = String(code || '').trim()
  if (!target) return null
  return (list || []).find((item) => item && item.code === target) || null
}

/** 按 code 取一级题型类目（不存在返回 null） */
export function getQuestionTypeMeta(typeCode) {
  return findIn(QUESTION_TYPES, typeCode)
}

/** 某题型下全部子类（不传 type 时返回全部子类） */
export function listSubtypes(typeCode) {
  if (!typeCode) return QUESTION_TYPES.reduce((acc, item) => acc.concat(item.subtypes || []), [])
  const type = getQuestionTypeMeta(typeCode)
  return type ? type.subtypes || [] : []
}

/** 按子类 code 取条目（含所属题型） */
export function getSubtypeMeta(subtypeCode) {
  const target = String(subtypeCode || '').trim()
  if (!target) return null
  for (const type of QUESTION_TYPES) {
    const found = (type.subtypes || []).find((item) => item.code === target)
    if (found) return Object.assign({ question_type: type.code, question_type_label: type.label }, found)
  }
  return null
}

function markerScore(text, markers) {
  let score = 0
  for (const marker of markers || []) {
    const parts = String(marker || '')
      .split(/……|\.\.\.|…/g)
      .map((part) => part.trim())
      .filter((part) => part.length >= 2)
    if (!parts.length) continue
    const hits = parts.filter((part) => text.indexOf(part) >= 0).length
    if (hits === parts.length) score += 3
    else if (hits > 0) score += 1
  }
  return score
}

const TYPE_HINTS = {
  summary: ['概括', '归纳', '总结', '提炼', '概述', '指出', '梳理'],
  analysis: ['分析', '理解', '评析', '评价', '看法', '认识', '启示', '含义', '深意', '谈谈', '关系', '原因', '为什么', '反驳', '回应'],
  measure: ['对策', '建议', '措施', '解决', '如何推进', '怎么办', '提出……对策', '改进意见'],
  execution: [
    '写一份', '撰写', '拟写', '起草', '写一篇', '发言稿', '讲话稿', '倡议书', '公开信', '一封信',
    '短评', '新闻稿', '宣传稿', '调研报告', '汇报', '工作方案', '实施方案', '通知', '通报',
    '公告', '解说词', '主持词', '讲解词', '提纲', '颁奖词', '招募令', '启事', '编者按', '推文', '回信', '答复'
  ],
  essay: ['文章', '大作文', '议论文', '以……为题', '自拟题目', '自拟标题', '1000', '1200', '800字', '900字']
}

/**
 * 根据题干（+ 要求）推测一级题型。仅用于录入时的建议提示，不替代人工确认。
 * 返回 { code, label, score } 或 null
 */
export function suggestQuestionType(text) {
  const source = String(text || '')
  if (!source.trim()) return null
  let best = null
  for (const type of QUESTION_TYPES) {
    const score = markerScore(source, TYPE_HINTS[type.code] || [])
    if (score > 0 && (!best || score > best.score)) {
      best = { code: type.code, label: type.label, score }
    }
  }
  return best
}

/**
 * 根据题干推测某题型下的二级子类。
 * @param {string} typeCode 一级题型；不传时先自动推断题型
 * @param {string} text 题干+要求原文
 * @returns {{code:string,label:string,question_type:string,score:number}|null}
 */
export function suggestQuestionSubtype(typeCode, text) {
  const source = String(text || '')
  if (!source.trim()) return null
  const resolvedType = typeCode || (suggestQuestionType(source) || {}).code || ''
  const subtypes = listSubtypes(resolvedType || null)
  let best = null
  for (const subtype of subtypes) {
    const score = markerScore(source, subtype.prompt_markers || [])
    if (score > 0 && (!best || score > best.score)) {
      best = {
        code: subtype.code,
        label: subtype.label,
        question_type: String(subtype.code).split('.')[0],
        score
      }
    }
  }
  return best
}

/** 从题干/要求文本中识别题干明确提到的文种（execution.context.doc_type），识别不到返回 '' */
export function suggestDocType(text) {
  const source = String(text || '')
  if (!source.trim()) return ''
  const pairs = [
    ['讲话稿', /讲话稿|发言稿|演讲稿|动员讲话|致辞|交流发言|开幕词/],
    ['公开信/倡议书/建议书/信件', /公开信|倡议书|建议书|慰问信|感谢信|一封信|回信|来信/],
    ['短评/新闻稿/评论', /短评|时评|述评|评论文|新闻稿|通讯|报道|编者按|推文|宣传稿|宣传手册/],
    ['调研报告/总结/汇报', /调研报告|调查报告|情况汇报|简报|信息专报|工作总结|经验材料|汇报/],
    ['工作方案/实施方案', /工作方案|实施方案|活动方案|项目计划|策划书|整改方案|方案/],
    ['通知/通报/公告/函/请示/批复/纪要', /通知|通报|公告|通告|决定|命令|请示|批复|函|纪要/],
    ['信访答复/留言回复/情况说明', /信访答复|网民留言回复|留言回复|咨询答复|情况说明|答复/],
    ['讲解词/解说词/主持词/提纲/标语', /讲解词|解说词|主持词|直播稿|发言提纲|调研提纲|宣传标语|广告语/],
    ['推荐语/颁奖词/启事/招募令/微写作', /推荐语|导读|颁奖词|留言|短信|启事|招募令|海报文案|招募/]
  ]
  for (const [label, pattern] of pairs) {
    if (pattern.test(source)) return label
  }
  return ''
}

/** 推断作答要素（只能取类目表 answer_elements 的 code；按命中题干识别词） */
export function suggestAnswerElements(text) {
  const source = String(text || '')
  if (!source.trim()) return []
  const found = []
  for (const el of ANSWER_ELEMENTS) {
    const markers = Array.isArray(el.markers) ? el.markers : []
    if (markers.some((m) => source.indexOf(m) >= 0)) found.push(el.code)
  }
  return found.slice(0, 6)
}

/** 中文/全角/半角序数 → 正整数；识别不了返回 0 */
function materialOrdinal(raw) {
  const text = String(raw || '').trim()
  if (!text) return 0
  const ascii = text.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  if (/^\d+$/.test(ascii)) return Number(ascii)
  const digits = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  if (text === '十') return 10
  if (/^十[一二三四五六七八九]$/.test(text)) return 10 + digits[text[1]]
  if (/^[一二三四五六七八九]$/.test(text)) return digits[text]
  return 0
}

/** 推断材料范围：multiple 多则 / single 单则 / all 全篇；无法判断返回 '' */
export function suggestMaterialScope(text) {
  const source = String(text || '')
  if (!source.trim()) return ''
  const prefix = '(?:给定资料|给定材料|材料|资料)'
  const num = '([0-9０-９一二三四五六七八九十]+)'
  const range = new RegExp(prefix + '\\s*' + num + '\\s*[—\\-~～至到]\\s*' + num).exec(source)
  if (range) {
    const a = materialOrdinal(range[1])
    const b = materialOrdinal(range[2])
    if (a > 0 && b > 0 && b > a) return 'multiple'
  }
  const list = new RegExp(prefix + '\\s*' + num + '\\s*[、和及与]\\s*' + num).exec(source)
  if (list) {
    const a = materialOrdinal(list[1])
    const b = materialOrdinal(list[2])
    if (a > 0 && b > 0 && a !== b) return 'multiple'
  }
  // 「材料一至三」「材料1到4」之外，材料一/材料二同时出现也属于多则
  const mentioned = new Set()
  const each = new RegExp(prefix + '\\s*' + num, 'g')
  let hit = null
  while ((hit = each.exec(source))) {
    const n = materialOrdinal(hit[1])
    if (n > 0) mentioned.add(n)
  }
  if (mentioned.size > 1) return 'multiple'
  if (mentioned.size === 1) return 'single'
  if (/全篇|通篇|结合给定资料|给定资料整体|全部给定资料/.test(source)) return 'all'
  return ''
}

/**
 * 依据题干文本推荐完整题目档案（全部来自标准类目枚举，不猜内容）：
 * { question_type, subtype, elements, material_scope, context:{doc_type,identity,audience,purpose} }
 * 仅作录入/清洗建议，最终由人工确认。
 */
export function suggestTaxonomyProfile(text, questionType) {
  const source = String(text || '')
  const typeMeta = questionType ? getQuestionTypeMeta(questionType) : null
  const resolvedType = typeMeta ? typeMeta.code : (suggestQuestionType(source) || {}).code || ''
  const subtypeMeta = suggestQuestionSubtype(resolvedType, source)
  const elements = suggestAnswerElements(source)
  const materialScope = suggestMaterialScope(source)
  const context = {}
  if (resolvedType === 'execution') {
    const docType = suggestDocType(source)
    if (docType) context.doc_type = docType
    const identityMatch = /以[「“"]?([^，。；\n「」“”"]{1,16}?)[」”"]?(?:身份|的名义|名义)/.exec(source)
    if (identityMatch) context.identity = identityMatch[1].trim()
  }
  return {
    question_type: resolvedType,
    subtype: subtypeMeta ? subtypeMeta.code : '',
    elements,
    material_scope: materialScope,
    context
  }
}

export const TAXONOMY_ELEMENT_CODES = ANSWER_ELEMENTS.map((e) => e.code)
export const TAXONOMY_SCOPE_CODES = MATERIAL_SCOPES.map((s) => s.code)

/** 评分维度类目 */
export const RUBRIC_DIMENSIONS = (catalog.rubric_categories && catalog.rubric_categories.dimensions) || []
export const RULE_KINDS = (catalog.rubric_categories && catalog.rubric_categories.rule_kinds) || []
export const SCORING_MODELS = (catalog.rubric_categories && catalog.rubric_categories.scoring_models) || []
export const EVIDENCE_TYPES = (catalog.rubric_categories && catalog.rubric_categories.evidence_types) || []
export const GROUP_MAPPING = (catalog.rubric_categories && catalog.rubric_categories.group_mapping) || {}
export const CONTROLLED_TAGS = (catalog.rubric_categories && catalog.rubric_categories.controlled_tags) || {}
export const ESSAY_TIERS = (catalog.rubric_categories && catalog.rubric_categories.essay_tiers) || []

export function getDimensionMeta(code) {
  return findIn(RUBRIC_DIMENSIONS, code)
}

/** 某题型在类目表中声明使用的评分维度（含权重与建议分组） */
export function dimensionsForQuestionType(typeCode) {
  const type = getQuestionTypeMeta(typeCode)
  if (!type || !Array.isArray(type.dimensions)) return []
  return type.dimensions.map((entry) => {
    const meta = getDimensionMeta(entry.dimension)
    return Object.assign({}, entry, {
      label: (meta && meta.label) || entry.dimension,
      dimension_meta: meta || null
    })
  })
}

/** 采分点分组名 → { dimension, layer, owner }；未知分组返回 null */
export function resolveGroupDimension(groupName) {
  const key = String(groupName || '').trim()
  if (!key) return null
  return GROUP_MAPPING[key] || null
}

/** 按题型取推荐模板（来自 rubricTemplates.json 的当前目录） */
export function templateForType(typeCode) {
  const type = getQuestionTypeMeta(typeCode)
  if (!type || !type.template_id) return null
  return (rubricTemplates.templates || []).find((tpl) => tpl.template_id === type.template_id) || null
}

const REQUIRED_TYPES = ['summary', 'analysis', 'measure', 'execution', 'essay']
const REQUIRED_DIMENSIONS = ['content', 'structure', 'format', 'language', 'essay_intent', 'essay_argument', 'essay_structure', 'essay_language', 'essay_roll']
const REQUIRED_RULE_KINDS = ['required_point', 'bonus_point', 'generic_rule', 'tier_anchor', 'deduction']
const REQUIRED_MODELS = ['assign', 'tiered', 'deduct']

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * 校验类目表内部一致性与对现有模板目录的覆盖。
 * 返回 { ok, issues: [{ code, message }], stats }
 */
export function validateTaxonomy(data) {
  const cat = data && typeof data === 'object' ? data : catalog
  const issues = []
  const push = (code, message) => issues.push({ code, message })

  if (!cat || !isNonEmptyString(cat.schema) || !isNonEmptyString(cat.title)) {
    push('HEADER_INVALID', '缺少 schema 或 title')
  }

  const categories = cat.rubric_categories || {}
  const dimsList = Array.isArray(categories.dimensions) ? categories.dimensions : []
  const types = Array.isArray(cat.question_types) ? cat.question_types : []
  const typeCodes = types.map((t) => t && t.code)
  if (types.length !== REQUIRED_TYPES.length || REQUIRED_TYPES.some((code) => typeCodes.indexOf(code) < 0)) {
    push('QUESTION_TYPES_INCOMPLETE', '一级题型必须恰好是 ' + REQUIRED_TYPES.join('/'))
  }
  if (new Set(typeCodes).size !== typeCodes.length) push('QUESTION_TYPE_DUPLICATED', '一级题型 code 重复')

  const templates = (rubricTemplates.templates || [])
  const templateIds = templates.map((t) => t.template_id)
  const templateByType = {}
  for (const tpl of templates) templateByType[tpl.question_type] = tpl

  const subtypeCodes = []
  for (const type of types) {
    if (!type || !isNonEmptyString(type.label) || !isNonEmptyString(type.definition) || !isNonEmptyString(type.score_focus)) {
      push('QUESTION_TYPE_INVALID', '题型 ' + (type && type.code) + ' 缺少 label/definition/score_focus')
    }
    if (templateIds.indexOf(type.template_id) < 0) {
      push('TEMPLATE_NOT_FOUND', '题型 ' + type.code + ' 的 template_id 不在 rubricTemplates.json：' + type.template_id)
    } else {
      const tpl = templateByType[type.code]
      if (tpl && tpl.template_id !== type.template_id) {
        push('TEMPLATE_MISMATCH', '题型 ' + type.code + ' 应指向 ' + tpl.template_id + '，实际 ' + type.template_id)
      }
    }
    const allowedModels = (cat.rubric_categories && cat.rubric_categories.scoring_models) || []
    if (!allowedModels.some((m) => m.code === type.scoring_strategy)) {
      push('SCORING_STRATEGY_INVALID', '题型 ' + type.code + ' 的 scoring_strategy 未在 scoring_models 中声明：' + type.scoring_strategy)
    }
    const subtypes = Array.isArray(type.subtypes) ? type.subtypes : []
    if (subtypes.length < 3) push('SUBTYPES_TOO_FEW', '题型 ' + type.code + ' 至少需要 3 个子类')
    for (const sub of subtypes) {
      if (!sub || !isNonEmptyString(sub.code) || sub.code.indexOf(type.code + '.') !== 0) {
        push('SUBTYPE_CODE_INVALID', '子类 code 必须以「' + type.code + '.」开头：' + (sub && sub.code))
      }
      if (subtypeCodes.indexOf(sub.code) >= 0) push('SUBTYPE_CODE_DUPLICATED', '子类 code 重复：' + sub.code)
      subtypeCodes.push(sub.code)
      if (!isNonEmptyString(sub.label) || !isNonEmptyString(sub.definition) || !isNonEmptyString(sub.score_focus)) {
        push('SUBTYPE_FIELDS_INVALID', '子类 ' + sub.code + ' 缺少 label/definition/score_focus')
      }
      if (!Array.isArray(sub.prompt_markers) || !sub.prompt_markers.length) {
        push('SUBTYPE_MARKERS_MISSING', '子类 ' + sub.code + ' 缺少 prompt_markers')
      }
      if (!Array.isArray(sub.common_mistakes) || !sub.common_mistakes.length) {
        push('SUBTYPE_MISTAKES_MISSING', '子类 ' + sub.code + ' 缺少 common_mistakes')
      }
    }
    const dims = Array.isArray(type.dimensions) ? type.dimensions : []
    if (!dims.length) push('DIMENSIONS_MISSING', '题型 ' + type.code + ' 未声明评分维度')
    for (const dim of dims) {
      if (!dim || !isNonEmptyString(dim.dimension)) {
        push('DIMENSION_REF_INVALID', '题型 ' + type.code + ' 的维度引用为空')
        continue
      }
      if (!dimsList.some((d) => d && d.code === dim.dimension)) {
        push('DIMENSION_NOT_FOUND', '题型 ' + type.code + ' 引用了未声明的维度：' + dim.dimension)
      }
    }
  }

  const dimCodes = dimsList.map((d) => d && d.code)
  if (new Set(dimCodes).size !== dimCodes.length) push('DIMENSION_DUPLICATED', '评分维度 code 重复')
  for (const code of REQUIRED_DIMENSIONS) {
    if (dimCodes.indexOf(code) < 0) push('DIMENSION_MISSING', '缺少必需评分维度：' + code)
  }
  for (const dim of dimsList) {
    if (!dim || !isNonEmptyString(dim.label) || !isNonEmptyString(dim.definition)) {
      push('DIMENSION_INVALID', '评分维度 ' + (dim && dim.code) + ' 缺少 label/definition')
    }
    if (!Array.isArray(dim.applies_to) || !dim.applies_to.length || dim.applies_to.some((t) => REQUIRED_TYPES.indexOf(t) < 0)) {
      push('DIMENSION_APPLIES_INVALID', '评分维度 ' + (dim && dim.code) + ' 的 applies_to 非法')
    }
  }

  const kinds = (categories.rule_kinds || []).map((k) => k.code)
  for (const code of REQUIRED_RULE_KINDS) {
    if (kinds.indexOf(code) < 0) push('RULE_KIND_MISSING', '缺少规则类型：' + code)
  }
  if (new Set(kinds).size !== kinds.length) push('RULE_KIND_DUPLICATED', '规则类型 code 重复')
  const models = (categories.scoring_models || []).map((m) => m.code)
  for (const code of REQUIRED_MODELS) {
    if (models.indexOf(code) < 0) push('SCORING_MODEL_MISSING', '缺少给分方式：' + code)
  }
  const evidence = (categories.evidence_types || []).map((e) => e.code)
  if (new Set(evidence).size !== evidence.length) push('EVIDENCE_DUPLICATED', '证据类型 code 重复')
  for (const dim of dimsList) {
    for (const ev of (dim && dim.evidence_types) || []) {
      if (evidence.indexOf(ev) < 0) push('EVIDENCE_NOT_FOUND', '维度 ' + dim.code + ' 引用未知证据类型：' + ev)
    }
  }

  // 分组映射必须覆盖现有模板用到的全部分组，且维度/层级与维度表一致
  const mapping = categories.group_mapping || {}
  const templateGroups = new Set()
  for (const tpl of templates) {
    for (const group of tpl.groups || []) templateGroups.add(group.name)
  }
  for (const groupName of templateGroups) {
    if (!mapping[groupName]) push('GROUP_NOT_MAPPED', '模板分组未在类目表中映射：' + groupName)
  }
  for (const [groupName, entry] of Object.entries(mapping)) {
    if (!entry || !isNonEmptyString(entry.dimension) || !isNonEmptyString(entry.layer) || !isNonEmptyString(entry.owner)) {
      push('GROUP_MAPPING_INVALID', '分组映射不完整：' + groupName)
      continue
    }
    if (REQUIRED_TYPES.indexOf(entry.owner) < 0) push('GROUP_OWNER_INVALID', '分组 ' + groupName + ' 的 owner 非题型：' + entry.owner)
    const dim = dimsList.find((d) => d.code === entry.dimension)
    if (!dim) {
      push('GROUP_DIMENSION_NOT_FOUND', '分组 ' + groupName + ' 指向未知维度：' + entry.dimension)
      continue
    }
    if ((dim.groups || []).indexOf(groupName) < 0) {
      push('GROUP_NOT_IN_DIMENSION', '分组 ' + groupName + ' 未列在维度 ' + dim.code + ' 的 groups 中')
    }
    if (dim.layer !== entry.layer) {
      push('GROUP_LAYER_MISMATCH', '分组 ' + groupName + ' 的 layer（' + entry.layer + '）与维度 ' + dim.code + '（' + dim.layer + '）不一致')
    }
  }

  // 作文档位与 rubricTemplates.TPL-ESSAY 对齐
  const essayTemplate = templates.find((t) => t.template_id === 'TPL-ESSAY')
  const tiers = (categories.essay_tiers || []).map((t) => ({ name: t.name, min_score: t.min_score, max_score: t.max_score }))
  if (!essayTemplate || !Array.isArray(essayTemplate.tiers)) {
    push('ESSAY_TEMPLATE_MISSING', 'rubricTemplates.json 缺少 TPL-ESSAY 档位')
  } else if (JSON.stringify(tiers) !== JSON.stringify(essayTemplate.tiers.map((t) => ({ name: t.name, min_score: t.min_score, max_score: t.max_score })))) {
    push('ESSAY_TIERS_MISMATCH', 'essay_tiers 与 TPL-ESSAY.tiers 不一致')
  }
  const essayDimNames = (categories.essay_tiers || []).every((t) => isNonEmptyString(t.description))
  if (!essayDimNames) push('ESSAY_TIER_DESC_MISSING', '作文档位缺少 description')

  // 受控标签互斥对与 tag-rules.json 语义兼容
  const pairs = (categories.controlled_tags && categories.controlled_tags.exclusive_pairs) || []
  if (!Array.isArray(pairs) || pairs.length < 3) push('EXCLUSIVE_PAIRS_MISSING', '受控标签互斥对不足 3 组')
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(isNonEmptyString)) {
      push('EXCLUSIVE_PAIR_INVALID', '互斥对必须为两个非空字符串：' + JSON.stringify(pair))
    }
  }

  const elements = (cat.answer_elements || []).map((e) => e.code)
  if (new Set(elements).size !== elements.length) push('ELEMENT_DUPLICATED', '要素 code 重复')
  for (const el of cat.answer_elements || []) {
    if (!isNonEmptyString(el.label) || !Array.isArray(el.markers) || !el.markers.length) {
      push('ELEMENT_INVALID', '要素 ' + el.code + ' 缺少 label/markers')
    }
  }
  const scopes = (cat.material_scopes || []).map((s) => s.code)
  if (new Set(scopes).size !== scopes.length || scopes.length < 3) push('SCOPE_INVALID', '材料范围枚举不完整或重复')

  return {
    ok: issues.length === 0,
    issues,
    stats: {
      question_types: types.length,
      subtypes: subtypeCodes.length,
      dimensions: dimsList.length,
      rule_kinds: kinds.length,
      scoring_models: models.length,
      evidence_types: evidence.length,
      answer_elements: elements.length,
      groups_mapped: Object.keys(mapping).length
    }
  }
}

export default TAXONOMY
