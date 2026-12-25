import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {tree, pageText } from './_helpers/source.mjs'
import {
  aiRulesFromSnapshot,
  normalizeReviewPages,
  pageImageUrl,
  pickReviewRules,
  unwrapReview
} from '../../../src/features/review/reviewSnapshot.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/submission.js') + '\n' + read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
const SERVER = read('functions/student-api/kernel.js') + '\n' + read('functions/student-api/actions.js') + '\n' + tree('functions/student-api/actions') + '\n' + read('functions/student-api/server.js')
const TEACHER_REVIEW = pageText('src/pages/teacher/TeacherReview.jsx')
const REPORT_VIEW = read('src/pages/ReportView.jsx')

const AI_SNAPSHOT = {
  model: 'deepseek-chat',
  rubric_id: 'R1',
  rubric_version: 1,
  ai_total_score: 3.5,
  max_score: 10,
  findings: [
    { code: 'K1', status: 'appeared', max_score: 2, quote: '打造监管平台', reason: '命中关键点' },
    { code: 'K2', status: 'partial', max_score: 2, partial_score: 1, quote: '科技赋能', reason: '部分涉及' },
    { code: 'K3', status: 'not_appeared', max_score: 2, quote: '', reason: '未提及' },
    { code: 'K4', status: 'uncertain', max_score: 2, quote: '', reason: '存疑' }
  ],
  score_lines: [
    { code: 'K1', status: 'appeared', max_score: 2, awarded: 2 },
    { code: 'K2', status: 'partial', max_score: 2, awarded: 1 },
    { code: 'K3', status: 'not_appeared', max_score: 2, awarded: 0 },
    { code: 'K4', status: 'uncertain', max_score: 2, awarded: 0 }
  ]
}

test('AI 快照 findings + score_lines 归一为可展示规则（score 取后端 awarded，不重算）', () => {
  const rules = aiRulesFromSnapshot(AI_SNAPSHOT)
  assert.equal(rules.length, 4)
  assert.equal(rules[0].score, 2, 'K1 得分取 score_lines.awarded')
  assert.equal(rules[1].score, 1, 'K2 酌情分取 awarded')
  assert.equal(rules[2].score, 0)
  assert.equal(rules[3].status, 'uncertain')
  assert.equal(rules[1].partial_score, 1)
  assert.equal(rules[1].reason, '部分涉及')
  // 同一对象重复调用结果稳定
  assert.deepEqual(aiRulesFromSnapshot(AI_SNAPSHOT), rules)
})

test('规则读取兼容 rules / findings / 内嵌 ai_snapshot', () => {
  assert.equal(pickReviewRules({ rules: [{ code: 'A' }] })[0].code, 'A')
  assert.equal(pickReviewRules([{ code: 'B' }])[0].code, 'B')
  assert.equal(pickReviewRules(AI_SNAPSHOT).length, 4)
  assert.equal(pickReviewRules({ ai_snapshot: AI_SNAPSHOT }).length, 4)
  assert.deepEqual(pickReviewRules(null), [])
})

test('review.get 包装结构解开：{ review: {...} } 与顶层字段都兼容', () => {
  const wrapped = unwrapReview({
    exists: true,
    review: { _id: 'r1', ai_snapshot: AI_SNAPSHOT, teacher_snapshot: { rules: [] }, final_score: 3.5 }
  })
  assert.equal(wrapped._id, 'r1')
  assert.equal(wrapped.ai_snapshot.ai_total_score, 3.5)
  assert.equal(wrapped.teacher_snapshot.rules.length, 0)

  const flat = unwrapReview({ exists: true, ai_snapshot: AI_SNAPSHOT, teacher_snapshot: null })
  assert.equal(flat.ai_snapshot.ai_total_score, 3.5)

  const legacy = unwrapReview({ review: { ai_snapshot: null }, ai_snapshot: AI_SNAPSHOT })
  assert.equal(legacy.ai_snapshot.ai_total_score, 3.5, '包装内缺失时用顶层兜底')
})

test('作答页归一：page.image_data 补成 image_url，缺 page_no 按顺序补齐', () => {
  const pages = normalizeReviewPages([
    { _id: 'p1', page_no: 1, image_data: 'data:image/jpeg;base64,AAAA' },
    { _id: 'p2', image_data: 'data:image/jpeg;base64,BBBB' },
    { _id: 'p3', page_no: 3, image_url: 'https://example.invalid/x.png' }
  ])
  assert.equal(pages[0].image_url, 'data:image/jpeg;base64,AAAA')
  assert.equal(pages[1].page_no, 2)
  assert.equal(pages[1].image_url, 'data:image/jpeg;base64,BBBB')
  assert.equal(pages[2].image_url, 'https://example.invalid/x.png')
  assert.equal(pageImageUrl({ image_data: 'data:x' }), 'data:x')
  assert.equal(pageImageUrl(null), '')
})

test('后端 review.get 顶层返回 ai_snapshot / teacher_snapshot（兼容 review 包装）', () => {
  const i = API.indexOf('async function handleReviewGet(payload)')
  assert.ok(i > 0)
  const body = API.slice(i, i + 2400)
  assert.match(body, /ai_snapshot: isPlainObject\(reviewDoc\.ai_snapshot\) \? reviewDoc\.ai_snapshot : null/, '顶层返回 ai_snapshot')
  assert.match(body, /teacher_snapshot: isPlainObject\(reviewDoc\.teacher_snapshot\) \? reviewDoc\.teacher_snapshot : null/, '顶层返回 teacher_snapshot')
  assert.match(body, /review: reviewDoc/, '保留 review 包装兼容旧调用方')
  assert.match(body, /exists: false,[\s\S]{0,160}ai_snapshot: null/, '无审核记录时也返回稳定字段')
})

test('审核工作台与报告页改用统一归一函数，不再只认 review 顶层/rules/image_url', () => {
  assert.match(TEACHER_REVIEW, /import \{[\s\S]{0,140}normalizeReviewPages,[\s\S]{0,80}pageImageUrl,[\s\S]{0,80}pickReviewRules,[\s\S]{0,80}unwrapReview[\s\S]{0,60}from '\.\.\/\.\.\/features\/review\/reviewSnapshot\.js'/, '审核工作台引入统一归一')
  assert.match(TEACHER_REVIEW, /setPages\(normalizeReviewPages\(pageList\)\)/, '作答页补 image_url')
  assert.match(TEACHER_REVIEW, /const doc = unwrapReview\(reviewData\)/, '解包 review.get')
  assert.match(TEACHER_REVIEW, /pickReviewRules\(snapshots\.ai\)/, 'AI 规则从 findings/score_lines 归一读取')
  assert.match(TEACHER_REVIEW, /const imageUrl = pageImageUrl\(page\)/, '渲染使用兼容 image_data 的图片地址')
  assert.match(TEACHER_REVIEW, /stateValue === SUBMISSION_STATE\.INITIAL_DONE \|\|[\s\S]{0,120}SUBMISSION_STATE\.MANUAL_PENDING/, '从已初批/待人工进入时先推进到待审核')
  assert.match(TEACHER_REVIEW, /await transition\(submissionId, SUBMISSION_STATE\.PENDING_REVIEW,/, '保存终审前经状态机进入待审核（不跳步）')

  assert.match(REPORT_VIEW, /import \{[\s\S]{0,140}normalizeReviewPages,[\s\S]{0,80}pageImageUrl,[\s\S]{0,80}pickReviewRules as pickRules,[\s\S]{0,80}unwrapReview[\s\S]{0,60}from '\.\.\/features\/review\/reviewSnapshot\.js'/, '报告页引入统一归一')
  assert.match(REPORT_VIEW, /setPages\(normalizeReviewPages\(pageList\)\)/, '报告页作答页补 image_url')
  assert.match(REPORT_VIEW, /const doc = unwrapReview\(reviewData\)/, '报告页解包 review.get')
})

test('学员通道新增 review.get：仅本人提交可读，且无需登录以外的写入能力', () => {
  assert.match(SERVER, /'review\.get': \{ handler: actionReviewGet, anonymous: false \}/, '注册学员 review.get（需 token）')
  const i = SERVER.indexOf('async function actionReviewGet(payload)')
  assert.ok(i > 0)
  const body = SERVER.slice(i, i + 800)
  assert.match(body, /await requireStudent\(payload\)/, '必须校验学员身份')
  assert.match(body, /String\(data\.student_uid \|\| ''\) !== ctx\.uid/, '只能读取本人提交的审核快照')
  assert.match(body, /FORBIDDEN/, '越权拒绝')
})

/* ========================================================================== */
/* 老师终审差异：AI 快照 findings + score_lines 归一后才能与老师规则比较     */
/* ========================================================================== */

const { createRequire } = await import('node:module')
const requireCjs = createRequire(import.meta.url)
const reviewDiff = requireCjs(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'review', 'reviewDiff.js'))

function teacherFromAi(aiSnapshot) {
  // 与审核工作台 buildTeacherRules 的无改动输出一致：status/score 沿用 AI 快照
  const rules = aiRulesFromSnapshot(aiSnapshot).map((r) => ({
    code: r.code,
    criterion: r.criterion || '',
    status: r.status,
    score: r.score,
    action: 'accept',
    attribution: ''
  }))
  return { rules }
}

test('reviewDiff：AI findings + score_lines 合并后，无改动保存不产生差异（不触发归因校验）', () => {
  const teacher = teacherFromAi(AI_SNAPSHOT)
  const diff = reviewDiff.computeDiff(AI_SNAPSHOT, teacher)
  assert.deepEqual(diff, [], '无改动时不得判定为差异，否则会被 ATTRIBUTION_REQUIRED 拦下')
})

test('reviewDiff：改动分值或状态才产生差异；新增/移除规则也产生差异且必须归因', () => {
  const teacher = teacherFromAi(AI_SNAPSHOT)
  teacher.rules[0].score = 0
  teacher.rules[0].action = 'remove'
  teacher.rules[0].attribution = 'C_evidence_error'
  teacher.rules[2].status = 'appeared'
  teacher.rules[2].score = 2
  teacher.rules[2].attribution = 'D_location_error'
  teacher.rules.push({ code: 'K9', status: 'appeared', score: 1, action: 'add', attribution: 'A_rule_missing' })
  const diff = reviewDiff.computeDiff(AI_SNAPSHOT, teacher)
  const byCode = Object.fromEntries(diff.map((d) => [d.code, d]))
  assert.equal(byCode.K1.ai_score, 2)
  assert.equal(byCode.K1.teacher_score, 0)
  assert.equal(byCode.K1.attribution, 'C_evidence_error')
  assert.equal(byCode.K3.ai_status, 'not_appeared')
  assert.equal(byCode.K3.teacher_status, 'appeared')
  assert.equal(byCode.K9.teacher_score, 1)
  assert.equal(byCode.K9.ai_score, null)
})

test('reviewDiff：旧格式 rules 快照与 findings 快照均可比较；回归后端使用共享模块', () => {
  const legacyAi = { rules: [{ code: 'K1', status: 'appeared', score: 2 }] }
  const teacher = { rules: [{ code: 'K1', status: 'appeared', score: 2 }] }
  assert.deepEqual(reviewDiff.computeDiff(legacyAi, teacher), [])
  assert.match(API, /const reviewDiff = require\('\.\/modules\/review'\)/, '后端差异计算经领域模块引用共享模块')
  assert.match(API, /reviewDiff\.computeDiff\(aiSnapshot, teacherSnapshot\)/, 'review.save 使用共享 computeDiff')
})
