import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  applyRuleActionPatch,
  reviseScoreHint,
  ruleActionFeedback,
  ruleActionView,
  ruleCriterionTooltip,
  rulePoints,
  ruleReasonTooltip
} from '../../../src/features/review/teacherReview.js'
import { REVIEW_ACTION } from '../../../src/lib/constants.js'
import { pageText } from './_helpers/source.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const PAGE = pageText('src/pages/teacher/TeacherReview.jsx')
const LIB = read('src/features/review/teacherReview.js')
const STYLES = read('src/styles.css')

test('点击「认可」写入 confirmed，并清空之前试填的理由/分值/归因', () => {
  const typed = {
    action: REVIEW_ACTION.CORRECT,
    reason: '试填理由',
    score: '1',
    attribution: 'A'
  }
  const accepted = applyRuleActionPatch(typed, REVIEW_ACTION.ACCEPT)
  assert.equal(accepted.action, REVIEW_ACTION.ACCEPT)
  assert.equal(accepted.confirmed, true)
  assert.equal(accepted.reason, '')
  assert.equal(accepted.score, '')
  assert.equal(accepted.attribution, '')
  assert.equal(typed.action, REVIEW_ACTION.CORRECT, '不原地修改旧对象')

  const fromEmpty = applyRuleActionPatch(undefined, REVIEW_ACTION.ACCEPT)
  assert.equal(fromEmpty.confirmed, true)
  assert.equal(fromEmpty.action, REVIEW_ACTION.ACCEPT)
})

test('切换修正/改理由/移除时取消 confirmed，并照旧清空不适用的分值', () => {
  const corrected = applyRuleActionPatch({ action: REVIEW_ACTION.ACCEPT, confirmed: true }, REVIEW_ACTION.CORRECT)
  assert.equal(corrected.action, REVIEW_ACTION.CORRECT)
  assert.equal(corrected.confirmed, false)

  const reasonOnly = applyRuleActionPatch(
    { action: REVIEW_ACTION.CORRECT, confirmed: false, score: '2', reason: 'x' },
    REVIEW_ACTION.REASON_ONLY
  )
  assert.equal(reasonOnly.score, '')
  assert.equal(reasonOnly.reason, 'x', '改理由保留已填理由')
  assert.equal(reasonOnly.confirmed, false)

  const removed = applyRuleActionPatch({ action: REVIEW_ACTION.CORRECT, score: '2' }, REVIEW_ACTION.REMOVE)
  assert.equal(removed.score, '')
  assert.equal(removed.confirmed, false)
})

test('动作按钮展示：默认认可不高亮，点击后显示「已认可」并高亮', () => {
  const pending = ruleActionView(REVIEW_ACTION.ACCEPT, REVIEW_ACTION.ACCEPT, false)
  assert.equal(pending.highlighted, false, '默认 accept 不再提前高亮，避免点击无可感知变化')
  assert.equal(pending.acceptedConfirmed, false)
  assert.equal(pending.label, '认可')

  const done = ruleActionView(REVIEW_ACTION.ACCEPT, REVIEW_ACTION.ACCEPT, true)
  assert.equal(done.highlighted, true)
  assert.equal(done.acceptedConfirmed, true)
  assert.equal(done.label, '已认可')

  const correct = ruleActionView(REVIEW_ACTION.CORRECT, REVIEW_ACTION.CORRECT, false)
  assert.equal(correct.highlighted, true)
  assert.equal(correct.label, '修正')
  const removeIdle = ruleActionView(REVIEW_ACTION.REMOVE, REVIEW_ACTION.ACCEPT, true)
  assert.equal(removeIdle.highlighted, false, '已认可时仅认可高亮')
  assert.equal(removeIdle.label, '移除')
})

test('规则反馈文案：未确认提示默认计分，确认后显示状态/分值与生效方式', () => {
  const rule = { status: 'partial', score: 0.25 }
  const pending = ruleActionFeedback(rule, false)
  assert.match(pending, /默认按 AI 判定计分（部分命中，0\.25 分）/)
  assert.match(pending, /点「认可」确认本条/)

  const done = ruleActionFeedback(rule, true)
  assert.match(done, /已认可本条 AI 判定：部分命中，按 0\.25 分计入总分/)
  assert.match(done, /保存终审并迁移状态/)

  const missing = ruleActionFeedback({}, true)
  assert.match(missing, /未返回判定，按 分值未返回计入总分/)
})

test('审核工作台接线：认可按钮带图标与 aria-pressed，键盘 A 同走确认逻辑', () => {
  assert.match(PAGE, /import \{ CheckOutlined, InfoCircleOutlined \} from '@ant-design\/icons'/)
  assert.match(PAGE, /applyRuleActionPatch,[\s\S]{0,120}ruleActionFeedback,[\s\S]{0,80}ruleActionView/)
  assert.match(PAGE, /const handleRuleAction = useCallback\(\(code, option\) => \{/)
  assert.match(PAGE, /setSelectedCode\(code\)/)
  assert.match(PAGE, /applyRuleActionPatch\(base, option\)/)
  assert.match(PAGE, /handleRuleAction\(selectedCode, key === 'a' \? REVIEW_ACTION\.ACCEPT : REVIEW_ACTION\.REMOVE\)/)
  assert.match(PAGE, /const view = ruleActionView\(option, action, edit\.confirmed\)/)
  assert.match(PAGE, /onClick=\{\(\) => handleRuleAction\(code, option\)\}/)
  assert.match(PAGE, /type=\{view\.highlighted \? 'primary' : 'default'\}/)
  assert.match(PAGE, /icon=\{view\.acceptedConfirmed \? <CheckOutlined \/> : undefined\}/)
  assert.match(PAGE, /confirmed: true/, '从已有老师快照回填时视为已确认')
  assert.match(PAGE, /<CheckOutlined \/> 已认可/, '已认可标签有可见反馈')
  assert.match(PAGE, /ruleActionFeedback\(rule, acceptedConfirmed\)/)
  assert.match(LIB, /confirmed: option === REVIEW_ACTION\.ACCEPT/)
  assert.ok(!/setEdit\(code, \{ action: option \}\)/.test(PAGE), '不再沿用点击认可无变化的旧实现')
  assert.ok(!/<(button|input|select|textarea)\b/.test(PAGE), '仅使用 antd 组件')
  assert.ok(!/window\.(confirm|alert|prompt)\(/.test(PAGE))
})

test('两栏布局：左侧保留提交概览，右栏上方原文批注、下方老师修改（原右栏移到批注下面）', () => {
  assert.match(PAGE, /const LAYOUT_STYLE = \{\s*gridTemplateColumns: 'minmax\(230px, 270px\) minmax\(0, 1fr\)'/, '两栏网格：左窄概览 / 右宽工作区')
  // 左栏只放提交概览卡片（保持原位置）
  assert.match(
    PAGE,
    /<div className="review teacher-review__layout" style=\{LAYOUT_STYLE\}>\s*<Card\s+className="teacher-review__sidebar"[\s\S]{0,1800}?<\/Card>\s*<div className="teacher-review__main">\s*<section className="teacher-review__stage review__stage">/,
    '提交概览单独在左栏，右侧主区先原文批注'
  )
  // 右侧主区内：批注在前，老师修改（原 2）在批注下方
  assert.match(
    PAGE,
    /<div className="teacher-review__main">[\s\S]{0,12000}<section className="teacher-review__stage review__stage">[\s\S]{0,9000}<\/section>\s*<aside className="teacher-review__panel review__side">[\s\S]{0,9000}老师修改/,
    '老师修改区位于原文批注下方'
  )
  assert.match(PAGE, /<\/aside>\s*<\/div>\s*<\/div>\s*\)\s*:\s*null\}/, '右栏（批注+修改）同属 teacher-review__main，闭环结构')
  assert.ok(!/ScorePanel/.test(PAGE), '不重复铺整份 ScorePanel 规则列表')
  assert.ok(!/LAYOUT_STYLE[\s\S]{0,120}minmax\(180px/.test(PAGE), '旧三栏定义已移除')
  assert.match(STYLES, /\.teacher-review__layout > \.teacher-review__sidebar\s*\{[\s\S]{0,80}position: sticky/, '左侧概览吸顶常驻')
  assert.match(STYLES, /\.teacher-review__layout \.teacher-review__main\s*\{[\s\S]{0,140}flex-direction: column[\s\S]{0,80}gap: 12px/, '右侧主区纵向堆叠批注与老师修改')
  assert.match(STYLES, /\.teacher-review__layout \.teacher-review__panel\s*\{[\s\S]{0,80}position: static/, '老师修改随右栏滚动，避免错位')
  assert.match(STYLES, /@media \(max-width: 900px\) \{\s*\.teacher-review__layout\.review/, '窄屏回落单列')
})

test('AI 批阅理由正文展示，评分标准（判据/不采分示例）收进图标悬浮，规则赋分显式展示', () => {
  const rule = { code: 'K1', status: 'partial', score: 0.25, max_score: 2, criterion: '出现改革推动营商环境改善或同义', negative_example: '只说营商改善', reason: '只说营商环境改善，未点明改革推动改善' }

  assert.deepEqual(
    { maxScore: rulePoints(rule).maxScore, aiScore: rulePoints(rule).aiScore, maxLabel: rulePoints(rule).maxLabel, aiLabel: rulePoints(rule).aiLabel },
    { maxScore: 2, aiScore: 0.25, maxLabel: '2', aiLabel: '0.25' }
  )
  assert.equal(rulePoints(rule).band, '满分 2 分 · AI 得分 0.25 分')
  assert.equal(rulePoints({}).band, '满分未返回')
  assert.equal(rulePoints({ max_score: 2 }).aiLabel, '—')
  assert.equal(reviseScoreHint(rule), '修正分值（满分 2 分，AI 初批 0.25 分；必填）')
  assert.equal(reviseScoreHint({}), '修正分值（必填，写入终审快照）')
  assert.equal(ruleReasonTooltip(rule), '只说营商环境改善，未点明改革推动改善')
  assert.equal(ruleReasonTooltip({}), 'AI 未返回批阅理由')
  assert.equal(ruleCriterionTooltip(rule), '评分标准：出现改革推动营商环境改善或同义\n不采分示例：只说营商改善')
  assert.equal(ruleCriterionTooltip({}), '未返回评分标准')

  assert.match(PAGE, /import \{ Alert, Button, Card, Input, Select, Tag, Tooltip, Typography \} from 'antd'/)
  assert.match(PAGE, /import \{ CheckOutlined, InfoCircleOutlined \} from '@ant-design\/icons'/)
  assert.match(
    PAGE,
    /<Tooltip\s+title=\{\s*<span style=\{\{ whiteSpace: 'pre-wrap' \}\}>\s*\{ruleCriterionTooltip\(rule\)\}\s*<\/span>\s*\}\s+placement="left"\s*>\s*<InfoCircleOutlined\s+className="teacher-review__criterion-icon"/,
    '评分标准（判据/不采分示例）收进图标悬浮显示'
  )
  assert.match(
    PAGE,
    /<p className="teacher-review__rule-ai-reason">\s*AI 批阅理由：\{ruleReasonTooltip\(rule\)\}\s*<\/p>/,
    'AI 批阅理由正文直接展示'
  )
  assert.ok(!/AI 批阅理由：\$\{ruleReasonTooltip\(rule\)\}\s*<\/span>\s*\}\s+placement="left"\s*>\s*<InfoCircleOutlined/.test(PAGE), 'AI 理由不再藏进悬浮图标')
  assert.ok(!/teacher-review__reason-icon/.test(PAGE), '旧理由图标类名已移除')
  assert.ok(!/className="teacher-review__rule-criterion"/.test(PAGE), '规则头不再铺判据正文，判据收进图标')
  assert.match(PAGE, /ruleCriterionTooltip\(rule\)/, '判据 Tooltip 仍复用纯逻辑')
  assert.ok(!/<(button|input|select|textarea)\b/.test(PAGE), '仅使用 antd 组件')
  assert.match(PAGE, /<Tag color="processing">规则满分 \{points\.maxLabel\} 分<\/Tag>/, '规则卡片标出规则满分（赋分）')
  assert.match(PAGE, /<Tag>AI 得分 \{points\.aiLabel\} 分<\/Tag>/, '规则卡片标出 AI 得分')
  assert.match(PAGE, /AI \{points\.aiLabel\} \/ \{points\.maxLabel\}/, '规则头显示 AI 得分 / 满分')
  assert.match(PAGE, /reviseScoreHint\(rule\)/, '修正分值字段提示满分与 AI 参考分')
  assert.match(PAGE, /max=\{points\.maxScore === null \? undefined : points\.maxScore\}/, '修正分值输入限制不超过规则满分')
  assert.match(PAGE, /max_score: rule && rule\.max_score !== undefined \? rule\.max_score : null/, '终审快照回传规则满分供报告参考')
  assert.match(STYLES, /\.teacher-review__criterion-icon\s*\{[\s\S]{0,120}cursor: help/, '评分标准图标可悬停')
  assert.match(STYLES, /\.teacher-review__rule-ai-reason\s*\{[\s\S]{0,160}font-size: 12\.5px/, 'AI 理由正文样式')
})
