'use strict'

/**
 * 评分标准（rubric）文档结构校验（四项校验的单一实现）。
 *
 * 纯函数：只做结构/分值闭合/编号唯一/判据与负面示例/层级字段一致性检查，
 * 不读写数据库、不访问网络、不依赖函数入口；handler 与测试共用。
 */

const { normalizeRuleCode } = require('./ruleCode')

function asString(value, fallback) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback === undefined ? '' : fallback
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function toScore(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function validateRubricDocument(rubric) {
  const problems = []
  if (!isPlainObject(rubric)) {
    return [{ code: 'BAD_ARGUMENT', message: 'rubric 必须是对象' }]
  }
  const rubricId = asString(rubric.rubric_id, '').trim()
  if (!rubricId) problems.push({ code: 'BAD_ARGUMENT', message: '缺少 rubric_id' })

  const version = Number(rubric.version)
  if (!Number.isInteger(version) || version < 1) {
    problems.push({ code: 'BAD_ARGUMENT', message: 'version 必须是 >= 1 的整数' })
  }

  const totalScore = toScore(rubric.total_score)
  if (totalScore === null || totalScore <= 0 || totalScore > 150) {
    problems.push({ code: 'SCORE_NOT_CLOSED', message: 'total_score 必须是 0–150 之间的正数' })
  }

  const qType = asString(rubric.question_type, '').trim()
  if (['summary', 'analysis', 'measure', 'execution', 'essay'].indexOf(qType) === -1) {
    problems.push({ code: 'BAD_ARGUMENT', message: 'question_type 不在允许集合内：' + (qType || '(空)') })
  }
  const strategy = asString(rubric.scoring_strategy, 'assign').trim() || 'assign'
  if (strategy !== 'assign') {
    problems.push({ code: 'BAD_ARGUMENT', message: 'scoring_strategy 只支持 assign：' + strategy })
  }

  // 两层模型审计字段：有就要结构合法，没有则视为历史单层 rubric（兼容已入库数据）
  if (rubric.template_ref !== undefined && rubric.template_ref !== null) {
    const ref = rubric.template_ref
    if (
      !isPlainObject(ref) ||
      !asString(ref.template_id, '').trim() ||
      !Number.isInteger(Number(ref.template_version)) ||
      Number(ref.template_version) < 1
    ) {
      problems.push({
        code: 'BAD_ARGUMENT',
        message: 'template_ref 必须是 { template_id, template_version >= 1 } 对象'
      })
    }
  }

  const rules = asArray(rubric.rules)
  if (!rules.length) {
    problems.push({ code: 'SCORE_NOT_CLOSED', message: 'rules 为空，无法闭合分值' })
  } else {
    let sum = 0
    const seen = {}
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i] || {}
      const score = toScore(rule.max_score)
      if (score === null || score <= 0 || score > 150) {
        problems.push({ code: 'SCORE_NOT_CLOSED', message: '第 ' + (i + 1) + ' 条分值无效（必须是大于 0 的数字）' })
      } else {
        sum += score
      }
      const code = asString(rule.code, '').trim()
      const codeKey = normalizeRuleCode(code)
      if (!code) problems.push({ code: 'CODE_DUPLICATED', message: '第 ' + (i + 1) + ' 条缺少编号' })
      else if (seen[codeKey]) problems.push({ code: 'CODE_DUPLICATED', message: '编号重复：' + code })
      else seen[codeKey] = true

      if (!asString(rule.criterion, '').trim()) {
        problems.push({ code: 'CRITERION_EMPTY', message: '采分点 ' + (code || i + 1) + ' 判据为空' })
      }
      if (!asString(rule.negative_example, '').trim()) {
        problems.push({
          code: 'CRITERION_EMPTY',
          message: '采分点 ' + (code || i + 1) + ' 缺少负面示例'
        })
      }

      // 层级字段只做一致性检查：generic 必须能回溯到模板规则，content 不得冒充 generic
      const layer = asString(rule.layer, '').trim()
      if (layer && layer !== 'content' && layer !== 'generic') {
        problems.push({
          code: 'BAD_ARGUMENT',
          message: '采分点 ' + (code || i + 1) + ' 的 layer 只能是 content / generic'
        })
      } else if (layer === 'generic' && !asString(rule.template_rule_id, '').trim()) {
        problems.push({
          code: 'BAD_ARGUMENT',
          message: '采分点 ' + (code || i + 1) + ' 是 generic 规则但缺少 template_rule_id'
        })
      }
    }
    if (totalScore !== null && Math.abs(sum - totalScore) > 1e-6) {
      problems.push({
        code: 'SCORE_NOT_CLOSED',
        message: '分值不闭合：合计 ' + sum + '，声明 ' + totalScore
      })
    }
  }

  return problems
}

/* ESM-BRIDGE:START */
module.exports = { validateRubricDocument }
/* ESM-BRIDGE:END */
