'use strict'

/**
 * AI 初批的纯逻辑层（无 SDK、无网络、无 I/O）。
 *
 * 抽出来的理由：
 * 1. 这些函数决定「分数怎么算、坐标怎么定位、schema 怎么判」，是铁律 1 的核心，
 *    必须能被 node:test 直接断言，而不是只能靠部署后人工点。
 * 2. 与 CloudBase SDK 解耦后，云函数只负责取数、调用与落库。
 *
 * 约定：本文件不 require 任何外部包，抛错用带 code 的 Error。
 */

const FINDING_STATUS = Object.freeze({
  APPEARED: 'appeared',
  PARTIAL: 'partial',
  NOT_APPEARED: 'not_appeared',
  UNCERTAIN: 'uncertain'
})

const FINDING_STATUSES = Object.freeze([
  FINDING_STATUS.APPEARED,
  FINDING_STATUS.PARTIAL,
  FINDING_STATUS.NOT_APPEARED,
  FINDING_STATUS.UNCERTAIN
])

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function asString(value, fallback) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback === undefined ? '' : fallback
}

function toScore(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function codedError(code, message, detail) {
  const error = new Error(message)
  error.code = code
  error.detail = detail === undefined ? null : detail
  return error
}

/* ========================================================================== */
/* 计分引擎                                                                   */
/* ========================================================================== */

/**
 * 策略注册表。铁律：引擎不得硬编码策略。
 * 本版只实现 assign；deduct 只有端口，调用会明确报未实现，不会偷偷按 assign 算。
 */
const SCORING_ENGINES = Object.freeze({
  assign: {
    id: 'assign',
    label: '采分点累加',
    compute: function (findings) {
      let total = 0
      const lines = []
      for (let i = 0; i < findings.length; i += 1) {
        const finding = findings[i]
        // 关键节点三情形赋分：
        // appeared（同义替换/完整命中）→ 满分；partial（部分涉及）→ 酌情分（不得拿全分）；
        // uncertain 与 not_appeared → 0 分，uncertain 留给老师裁决。
        const maxScore = toScore(finding.max_score)
        let awarded = 0
        if (finding.status === FINDING_STATUS.APPEARED) {
          awarded = maxScore === null ? 0 : maxScore
        } else if (finding.status === FINDING_STATUS.PARTIAL) {
          const configured = toScore(finding.partial_score)
          const cap = maxScore === null ? 0 : maxScore
          if (configured !== null && configured > 0 && configured < cap) awarded = configured
          else if (cap > 0) awarded = Math.round(cap * 0.5 * 100) / 100
          // partial 默认按半分计，且无论如何不能拿满分
          if (cap > 0 && awarded >= cap) awarded = Math.round(cap * 0.5 * 100) / 100
        }
        total += awarded
        lines.push({
          code: finding.code,
          status: finding.status,
          max_score: finding.max_score === undefined ? null : finding.max_score,
          partial_score: finding.partial_score === undefined ? null : finding.partial_score,
          awarded: awarded,
          reason:
            finding.status === FINDING_STATUS.APPEARED
              ? '同义替换/完整命中'
              : finding.status === FINDING_STATUS.PARTIAL
                ? '部分涉及，酌情给分'
                : finding.status === FINDING_STATUS.UNCERTAIN
                  ? '存疑，不计分，待人工裁决'
                  : '完全未涉及'
        })
      }
      return { total: Math.round(total * 1000) / 1000, lines: lines }
    }
  },
  deduct: {
    id: 'deduct',
    label: '扣分制（预留，本版未实现）',
    compute: function () {
      throw codedError('SCORING_NOT_IMPLEMENTED', '扣分制尚未实现，本版仅支持 assign', {
        strategy: 'deduct'
      })
    }
  }
})

function getScoringEngine(id) {
  const key = asString(id, 'assign').trim() || 'assign'
  const engine = Object.prototype.hasOwnProperty.call(SCORING_ENGINES, key) ? SCORING_ENGINES[key] : null
  if (!engine) {
    throw codedError('SCORING_STRATEGY_UNKNOWN', '未知的评分策略', {
      strategy: key,
      allowed: Object.keys(SCORING_ENGINES)
    })
  }
  return engine
}

/* ========================================================================== */
/* 证据定位                                                                   */
/* ========================================================================== */

/**
 * 在原文里定位证据引句，返回真实字符区间。
 *
 * 为什么不采信模型报的坐标：模型数不准字符位置，它给的 start/end 常落在无关句子上，
 * 而且错得很自然。让模型只负责「哪句是证据」，位置交给 indexOf，
 * 失败就能被硬检测出来（找不到 = 明确 null），不会被当成有效证据。
 *
 * 同一引句多次出现时用前后锚点消歧；仍无法唯一确定则标记 ambiguous，
 * 由上层降级为 uncertain，绝不随便选一处冒充正确位置。
 */
function locateEvidence(answerText, quote, anchorBefore, anchorAfter) {
  if (!answerText || !quote) return null

  const occurrences = []
  let cursor = answerText.indexOf(quote)
  while (cursor !== -1 && occurrences.length < 50) {
    occurrences.push(cursor)
    cursor = answerText.indexOf(quote, cursor + 1)
  }

  if (occurrences.length === 0) return null

  if (occurrences.length === 1) {
    return {
      start: occurrences[0],
      end: occurrences[0] + quote.length,
      occurrences: 1,
      ambiguous: false,
      method: 'exact'
    }
  }

  const scored = occurrences.map(function (start) {
    let score = 0
    if (anchorBefore) {
      const before = answerText.slice(Math.max(0, start - anchorBefore.length), start)
      if (before === anchorBefore) score += 2
      else if (before.endsWith(anchorBefore.slice(-4))) score += 1
    }
    if (anchorAfter) {
      const after = answerText.slice(start + quote.length, start + quote.length + anchorAfter.length)
      if (after === anchorAfter) score += 2
      else if (after.startsWith(anchorAfter.slice(0, 4))) score += 1
    }
    return { start: start, score: score }
  })

  let best = scored[0]
  for (let i = 1; i < scored.length; i += 1) {
    if (scored[i].score > best.score) best = scored[i]
  }
  const topCount = scored.filter(function (item) {
    return item.score === best.score
  }).length

  return {
    start: best.start,
    end: best.start + quote.length,
    occurrences: occurrences.length,
    ambiguous: topCount > 1,
    method: 'anchor'
  }
}

/**
 * 把模型取证结果 + 后端定位合成最终 findings。
 * 规则：
 * - appeared 但 quote 在原文找不到 → 降级 uncertain
 * - appeared 但引句多处出现且锚点无法唯一确定 → 降级 uncertain
 * - 其余保持模型判定
 */
function resolveFindings(rawFindings, rubricRules, answerText) {
  const ruleMap = {}
  for (let i = 0; i < rubricRules.length; i += 1) {
    const rule = rubricRules[i] || {}
    ruleMap[asString(rule.code, '')] = rule
  }

  return rawFindings.map(function (item) {
    const code = asString(item.code, '').trim()
    const rule = ruleMap[code] || {}
    const status = asString(item.status, '').trim()
    const quote = asString(item.quote, '').trim()
    const anchorBefore = asString(item.anchor_before, '').trim()
    const anchorAfter = asString(item.anchor_after, '').trim()

    let located = null
    let finalStatus = status
    let downgradeReason = ''

    if (status === FINDING_STATUS.APPEARED || status === FINDING_STATUS.PARTIAL) {
      located = locateEvidence(answerText, quote, anchorBefore, anchorAfter)
      if (!located) {
        finalStatus = FINDING_STATUS.UNCERTAIN
        downgradeReason = '模型给出的 quote 在原文中不存在，已降级为存疑'
      } else if (located.ambiguous) {
        finalStatus = FINDING_STATUS.UNCERTAIN
        downgradeReason =
          'quote 在原文中出现 ' + located.occurrences + ' 次且锚点无法唯一确定位置，已降级为存疑'
      }
    }

    return {
      code: code,
      group: asString(rule.group, ''),
      criterion: asString(rule.criterion, ''),
      key_node: asString(rule.key_node, ''),
      loss_type: asString(rule.loss_type, ''),
      material_source: asString(rule.material_source, ''),
      max_score: toScore(rule.max_score),
      partial_score: toScore(rule.partial_score),
      status: finalStatus,
      model_status: status,
      quote: quote,
      anchor_before: anchorBefore,
      anchor_after: anchorAfter,
      start: located ? located.start : null,
      end: located ? located.end : null,
      occurrences: located ? located.occurrences : 0,
      confidence: Number(item.confidence),
      reason: asString(item.reason, ''),
      downgrade_reason: downgradeReason
    }
  })
}

/* ========================================================================== */
/* schema 校验                                                                */
/* ========================================================================== */

/**
 * 校验模型产出的取证结构。
 * 有任何 problem 就返回非空数组——上层据此「不入库、不出分、降级人工」。
 */
function validateFindings(parsed, rubricRules) {
  const problems = []
  if (!isPlainObject(parsed)) {
    return [{ code: 'SCHEMA_INVALID', message: '模型输出不是 JSON 对象' }]
  }

  const findings = parsed.findings
  if (!Array.isArray(findings)) {
    return [{ code: 'SCHEMA_INVALID', message: '缺少 findings 数组' }]
  }

  const expectedCodes = rubricRules
    .map(function (rule) {
      return asString(rule.code, '').trim()
    })
    .filter(Boolean)

  const seen = {}
  for (let i = 0; i < findings.length; i += 1) {
    const item = findings[i]
    const at = 'findings[' + i + ']'

    if (!isPlainObject(item)) {
      problems.push({ code: 'SCHEMA_INVALID', message: at + ' 不是对象' })
      continue
    }

    const code = asString(item.code, '').trim()
    if (!code) {
      problems.push({ code: 'SCHEMA_INVALID', message: at + ' 缺少 code' })
    } else if (expectedCodes.indexOf(code) === -1) {
      problems.push({ code: 'SCHEMA_INVALID', message: at + ' 的 code 不在采分点清单内：' + code })
    } else if (seen[code]) {
      problems.push({ code: 'SCHEMA_INVALID', message: at + ' 的 code 重复：' + code })
    } else {
      seen[code] = true
    }

    const status = asString(item.status, '').trim()
    if (FINDING_STATUSES.indexOf(status) === -1) {
      problems.push({
        code: 'SCHEMA_INVALID',
        message: at + ' 的 status 不合法：' + (status || '(空)'),
        allowed: FINDING_STATUSES.slice()
      })
    }

    const confidence = Number(item.confidence)
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      problems.push({ code: 'SCHEMA_INVALID', message: at + ' 的 confidence 不在 0~1 之间' })
    }

    if (
      (status === FINDING_STATUS.APPEARED || status === FINDING_STATUS.PARTIAL) &&
      !asString(item.quote, '').trim()
    ) {
      problems.push({
        code: 'SCHEMA_INVALID',
        message: at + ' 判定 ' + status + ' 但没有给出原文 quote'
      })
    }
  }

  const missing = expectedCodes.filter(function (code) {
    return !seen[code]
  })
  if (missing.length) {
    problems.push({
      code: 'SCHEMA_INCOMPLETE',
      message: '模型漏掉了 ' + missing.length + ' 条采分点',
      missing: missing
    })
  }

  return problems
}

/**
 * 把模型响应的 message.content 统一转成文本。
 * 兼容：字符串、内容分段数组（[{type:'text',text:'...'}]）、纯文本对象。
 * 部分推理模型还会把思考过程放在 reasoning_content，最终 JSON 在 content（或内容为空时由上层兼容）。
 */
/** 统一分段/文本内容提取（唯一实现位于 shared/backend/model/chat.js） */
const sharedModelChat = require('../model/chat')

function contentText(content) {
  return sharedModelChat.contentText(content)
}

/** 去掉推理 思考块（不把思考过程当最终答案） */
function stripReasoningTags(text) {
  return String(text || '')
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .trim()
}

function extractBalancedJson(text, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

/**
 * 从模型输出里提取 JSON 对象（容忍推理标签、```json 包裹、前后废话、正文里夹杂花括号）。
 * 解析失败返回 null，由上层按 schema 不通过处理（绝不用半截数据算分）。
 */
function extractJsonObject(content) {
  let text = contentText(content).trim()
  if (!text) return null
  const stripped = stripReasoningTags(text)
  if (stripped) text = stripped
  else if (/^<think(?:ing)?>/i.test(text)) return null

  const tryParse = function (raw) {
    try {
      return { ok: true, value: JSON.parse(String(raw).trim()) }
    } catch (error) {
      return { ok: false }
    }
  }

  const direct = tryParse(text)
  if (direct.ok) return direct.value

  const fenceRe = /```(?:json|javascript|js)?\s*([\s\S]*?)```/gi
  let fenced = null
  while ((fenced = fenceRe.exec(text))) {
    const inner = fenced[1].trim()
    if (!inner) continue
    const parsedInner = tryParse(inner)
    if (parsedInner.ok) return parsedInner.value
  }

  let cursor = text.indexOf('{')
  let tries = 0
  while (cursor >= 0 && tries < 20) {
    const candidate = extractBalancedJson(text, cursor)
    if (candidate) {
      const parsedCandidate = tryParse(candidate)
      if (parsedCandidate.ok) return parsedCandidate.value
    }
    cursor = text.indexOf('{', cursor + 1)
    tries += 1
  }

  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first >= 0 && last > first) {
    const fallback = tryParse(text.slice(first, last + 1))
    if (fallback.ok) return fallback.value
  }
  return null
}

/* ========================================================================== */
/* prompt 构造                                                                */
/* ========================================================================== */

/** 构造取证 prompt：只问「有没有出现」，绝不提分数 */
function buildGradingPrompt(rubric, answerText) {
  const rules = (rubric.rules || [])
    .map(function (rule, index) {
      const lines = [
        '第 ' + (index + 1) + ' 条',
        '  编号：' + asString(rule.code, ''),
        '  分组：' + asString(rule.group, ''),
        '  采分点判据（可检验条件）：' + asString(rule.criterion, ''),
        '  不采分的负面示例：' + asString(rule.negative_example, '')
      ]
      if (asString(rule.key_node, '').trim()) lines.push('  关键节点：' + asString(rule.key_node, ''))
      if (asString(rule.full_terms, '').trim()) lines.push('  满分同义替换词：' + asString(rule.full_terms, ''))
      if (asString(rule.partial_terms, '').trim()) {
        lines.push('  酌情给分词（仅部分涉及）：' + asString(rule.partial_terms, ''))
      }
      if (asString(rule.material_source, '').trim()) {
        lines.push('  材料出处：' + asString(rule.material_source, ''))
      }
      return lines.join('\n')
    })
    .join('\n\n')

  const total = (rubric.rules || []).length

  const system = [
    '你是一名严格按规则取证的申论阅卷助手。',
    '你的唯一职责是：判断考生作答里是否出现了每条采分点要求的内容，并摘出原文证据。',
    '',
    '【绝对禁止】',
    '- 禁止输出任何分数、分值、加分、扣分、总分。你不负责评分，评分由系统按规则机械计算。',
    '- 禁止为了让考生得分而放宽判据；也禁止因为表达不优美而否定已经出现的内容。',
    '- 禁止捏造原文。你摘出的 quote 必须是考生作答里逐字存在的连续片段。',
    '',
    '【判定口径（关键节点三情形）】',
    '- appeared：同义替换/完整表达判据要求的内容，且能摘出对应原文，按满分计。',
    '- partial：只部分涉及该关键节点含义，表述不完整（如仅使用酌情给分词、缺少核心限定），按酌情分计，绝不能判为 appeared。',
    '- not_appeared：完全未涉及（无任何表意、无近似替换表述），计 0 分；或只出现了负面示例描述的情形。',
    '- uncertain：写法模糊、无法确定是否同义对应、或需要老师判断的边界情况。宁可给 uncertain，也不要硬判。',
    '',
    '【输出格式】必须是单个 JSON 对象，不要任何解释文字、不要 markdown 代码块：',
    '{',
    '  "findings": [',
    '    {',
    '      "code": "采分点编号，必须与输入一致",',
    '      "status": "appeared | partial | not_appeared | uncertain",',
    '      "quote": "考生原文中逐字存在的证据片段；not_appeared 时填空字符串",',
    '      "anchor_before": "quote 前面紧邻的 6-10 个字，用于定位去重；可为空",',
    '      "anchor_after": "quote 后面紧邻的 6-10 个字，用于定位去重；可为空",',
    '      "confidence": 0.0 到 1.0 之间的小数,',
    '      "reason": "一句话说明判定依据，不超过 50 字"',
    '    }',
    '  ]',
    '}',
    '',
    '要求：findings 必须覆盖全部 ' + total + ' 条采分点，编号一条不漏、不多。',
    '不要输出字符位置，位置由系统自行定位。'
  ].join('\n')

  const user = [
    '【采分点清单】共 ' + total + ' 条，满分 ' + rubric.total_score + ' 分',
    '',
    rules,
    '',
    '【考生作答原文】',
    '-----',
    answerText,
    '-----'
  ].join('\n')

  return { system: system, user: user }
}

/**
 * 老师终审确认后的最终分数计算（后端唯一权威）。
 * 只累加老师确认快照里各条规则的 score（移除/非数字按 0 计），并按本题满分封顶；
 * 前端/模型给出的总分一律不采信作为结算依据，只用于比对展示。
 */
function computeConfirmedScore(rules, maxScore) {
  const list = Array.isArray(rules) ? rules : []
  let sum = 0
  for (let i = 0; i < list.length; i += 1) {
    const rule = list[i] || {}
    if (asString(rule.action, '') === 'remove') continue
    const score = toScore(rule.score)
    if (score !== null && score > 0) sum += score
  }
  const rounded = Math.round(sum * 1000) / 1000
  const max = toScore(maxScore)
  if (max !== null && rounded > max) {
    return { total: max, raw_total: rounded, capped: true }
  }
  return { total: rounded, raw_total: rounded, capped: false }
}

module.exports = {
  FINDING_STATUS: FINDING_STATUS,
  FINDING_STATUSES: FINDING_STATUSES,
  SCORING_ENGINES: SCORING_ENGINES,
  isPlainObject: isPlainObject,
  getScoringEngine: getScoringEngine,
  locateEvidence: locateEvidence,
  resolveFindings: resolveFindings,
  validateFindings: validateFindings,
  contentText: contentText,
  stripReasoningTags: stripReasoningTags,
  extractJsonObject: extractJsonObject,
  buildGradingPrompt: buildGradingPrompt,
  computeConfirmedScore: computeConfirmedScore
}
