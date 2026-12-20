/**
 * 规则编号归一（全库唯一口径）：全角转半角 → 去空白/连字符/下划线 → 大写。
 * 与 scripts/rubric/parse.mjs 的 normalizeCode、functions/api/lib/ruleCode.js 保持一致（有对照测试）。
 */
export function normalizeRuleCode(input) {
  return String(input === undefined || input === null ? '' : input)
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\s\-_—–]/g, '')
    .toUpperCase()
}
