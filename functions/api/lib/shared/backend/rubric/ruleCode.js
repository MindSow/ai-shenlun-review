'use strict'

/**
 * 规则编号归一（与 src/lib/ruleCode.js、scripts/rubric/parse.mjs 的 normalizeCode 同一口径）：
 * 全角转半角 → 去空白/连字符/下划线 → 大写。由 scripts/rubric/__tests__/ruleCode.test.mjs 做输出对照。
 */
function normalizeRuleCode(input) {
  return String(input === undefined || input === null ? '' : input)
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0xfee0) })
    .replace(/[\s\-_—–]/g, '')
    .toUpperCase()
}

module.exports = { normalizeRuleCode: normalizeRuleCode }
