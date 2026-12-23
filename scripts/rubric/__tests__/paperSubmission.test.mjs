import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

import {
  MAX_PAPER_PAGES,
  PAPER_PAGE_ROLE_DERIVED,
  PAPER_PAGE_ROLE_SOURCE,
  buildDefaultSplits,
  cropFromTrimPercents,
  fillDefaultPaperAssignments,
  groupReviewQueueItems,
  isPaperChild,
  isPaperReportAnchor,
  isPaperSubmission,
  mergePaperPages,
  normalizeCropRect,
  pageCropOf,
  paperAssignmentsFromView,
  paperAssignmentsToSplits,
  questionOptionList,
  splitsPayload,
  summarizePaperView,
  trimPercentsFromCrop,
  validatePaperAssignments,
  validatePaperSplits
} from '../../../src/features/submission/paperSubmissionView.js'

const require = createRequire(import.meta.url)
const paperLib = require('../../../functions/student-api/lib/shared/backend/submission/paperSubmission.js')
const apiPaperLib = require('../../../functions/api/lib/shared/backend/submission/paperSubmission.js')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const SERVER = read('functions/student-api/kernel.js') + '\n' + read('functions/student-api/actions.js') + '\n' + read('functions/student-api/server.js')
const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/report.js') + '\n' + read('functions/api/handlers/paper.js') + '\n' + read('functions/api/handlers/submission.js')
const CLIENT = read('src/lib/api.js')
const STUDENT_SUBMIT = read('src/pages/student/StudentPaperSubmit.jsx')
const STUDENT_SLICE = read('src/pages/student/StudentPaperSlice.jsx')
const STUDENT_DETAIL = read('src/pages/student/StudentPaperDetail.jsx')
const TEACHER_PAPER = read('src/pages/teacher/TeacherPaperReview.jsx')
const TEACHER_QUEUE = read('src/pages/teacher/TeacherQueue.jsx')
const REPORT_VIEW = read('src/pages/ReportView.jsx')
const PAPER_REPORTS = read('src/components/PaperReports.jsx') + '\n' + read('src/features/report/paperReportsView.jsx')
const GRADE_PAGE = read('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')
const VISION = read('functions/api/lib/ocr/vision.js')
const APP = read('src/App.jsx')

const PAGES = [
  { id: 'p1', data: { page_no: 1, upload_seq: 1 } },
  { id: 'p2', data: { page_no: 2, upload_seq: 2 } },
  { id: 'p3', data: { page_no: 3, upload_seq: 3 } }
]

test('两份 paperSubmission 纯逻辑逐字一致；裁切归一化与四边比例互转', () => {
  assert.equal(
    read('functions/api/lib/shared/backend/submission/paperSubmission.js'),
    read('functions/student-api/lib/shared/backend/submission/paperSubmission.js'),
    'functions/api 与 functions/student-api 的 paperSubmission.js 必须逐字一致'
  )
  assert.equal(PAPER_PAGE_ROLE_SOURCE, apiPaperLib.PAPER_PAGE_ROLE_SOURCE)
  assert.equal(PAPER_PAGE_ROLE_DERIVED, paperLib.PAPER_PAGE_ROLE_DERIVED)
  assert.deepEqual(paperLib.normalizeCrop({ x: 0, y: 0.1, width: 1, height: 0.8 }), {
    x: 0,
    y: 0.1,
    width: 1,
    height: 0.8
  })
  assert.deepEqual(paperLib.normalizeCrop({ left: 0.05, top: 0.1, right: 0.05, bottom: 0.2 }), {
    x: 0.05,
    y: 0.1,
    width: 0.9,
    height: 0.7
  })
  assert.equal(paperLib.normalizeCrop({ x: 0.9, y: 0, width: 0.2, height: 1 }), null, '超出图片范围拒绝')
  assert.equal(paperLib.normalizeCrop({ x: 0, y: 0, width: 0.01, height: 1 }), null, '过小区域拒绝')
  assert.deepEqual(paperLib.cropFromEdges(10, 10, 10, 10), { x: 0.1, y: 0.1, width: 0.8, height: 0.8 })
  assert.deepEqual(cropFromTrimPercents({ left: 10, top: 20, right: 10, bottom: 0 }), {
    x: 0.1,
    y: 0.2,
    width: 0.8,
    height: 0.8
  })
  assert.equal(cropFromTrimPercents({ left: 60, top: 0, right: 40, bottom: 0 }), null, '裁完后过小拒绝')
  assert.deepEqual(trimPercentsFromCrop({ x: 0.1, y: 0.2, width: 0.8, height: 0.8 }), {
    left: 10,
    top: 20,
    right: 10,
    bottom: 0
  })
})

test('整卷切分：一图多题 + 多图一题 + 按题裁切区域；校验重复/缺失/未知题/非法裁切', () => {
  // 同一张 p1 同时属于 q1（含裁切）和 q2；p2 也属于 q1（两图拼一题）；p3 属于 q2
  const ok = paperLib.planPageSplits({
    pages: PAGES,
    splits: [
      { page_id: 'p1', question_id: 'q2', crop: { x: 0, y: 0.55, width: 1, height: 0.4 } },
      { page_id: 'p1', question_id: 'q1', crop: { x: 0, y: 0, width: 1, height: 0.5 } },
      { page_id: 'p2', question_id: 'q1' },
      { page_id: 'p3', question_id: 'q2' }
    ],
    question_ids: ['q1', 'q2']
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.total_pages, 3, '原图页数不变')
  assert.equal(ok.total_assignments, 4, '一图多题产生多份题目切片')
  assert.equal(ok.assignments.length, 4)
  assert.deepEqual(ok.assignments[0], {
    page_id: 'p1',
    question_id: 'q2',
    crop: { x: 0, y: 0.55, width: 1, height: 0.4 }
  })
  const q1 = ok.groups.find((g) => g.question_id === 'q1')
  const q2 = ok.groups.find((g) => g.question_id === 'q2')
  assert.deepEqual(q1.pages.map((p) => p.page_id), ['p1', 'p2'], '两图拼一题按上传顺序排列')
  assert.deepEqual(q2.pages.map((p) => p.page_id), ['p1', 'p3'])
  assert.deepEqual(q1.pages[0].crop, { x: 0, y: 0, width: 1, height: 0.5 })
  assert.equal(q1.pages[1].crop, null)

  const duplicate = paperLib.planPageSplits({
    pages: PAGES,
    splits: [
      { page_id: 'p1', question_id: 'q1' },
      { page_id: 'p1', question_id: 'q1' },
      { page_id: 'p2', question_id: 'q1' },
      { page_id: 'p3', question_id: 'q2' }
    ],
    question_ids: ['q1', 'q2']
  })
  assert.equal(duplicate.code, 'SPLIT_DUPLICATE')

  const incomplete = paperLib.planPageSplits({
    pages: PAGES,
    splits: [{ page_id: 'p1', question_id: 'q1' }],
    question_ids: ['q1', 'q2']
  })
  assert.equal(incomplete.ok, false)
  assert.equal(incomplete.code, 'SPLIT_INCOMPLETE')
  assert.deepEqual(incomplete.detail.missing_page_ids.sort(), ['p2', 'p3'])

  const unknownQ = paperLib.planPageSplits({
    pages: PAGES,
    splits: [
      { page_id: 'p1', question_id: 'q1' },
      { page_id: 'p2', question_id: 'qx' },
      { page_id: 'p3', question_id: 'q2' }
    ],
    question_ids: ['q1', 'q2']
  })
  assert.equal(unknownQ.code, 'SPLIT_QUESTION_NOT_FOUND')

  const badCrop = paperLib.planPageSplits({
    pages: PAGES,
    splits: [
      { page_id: 'p1', question_id: 'q1', crop: { x: 0.9, y: 0, width: 0.5, height: 1 } },
      { page_id: 'p2', question_id: 'q1' },
      { page_id: 'p3', question_id: 'q2' }
    ],
    question_ids: ['q1', 'q2']
  })
  assert.equal(badCrop.code, 'SPLIT_CROP_INVALID')

  const noPages = paperLib.planPageSplits({ pages: [], splits: [], question_ids: ['q1'] })
  assert.equal(noPages.code, 'NO_PAGES')

  const notFound = paperLib.planPageSplits({
    pages: PAGES,
    splits: [
      { page_id: 'p1', question_id: 'q1' },
      { page_id: 'p2', question_id: 'q1' },
      { page_id: 'p9', question_id: 'q2' }
    ],
    question_ids: ['q1', 'q2']
  })
  assert.equal(notFound.code, 'SPLIT_PAGE_NOT_FOUND')
})

test('整卷分数汇总只累加后端已落库的 final_score，缺失时不伪造', () => {
  const partial = paperLib.sumPaperScores([
    { data: { max_score: 20, final_score: 15.5 } },
    { data: { max_score: 30 } }
  ])
  assert.equal(partial.final_score, 15.5)
  assert.equal(partial.max_score, 50)
  const none = paperLib.sumPaperScores([{ data: { max_score: 20 } }])
  assert.equal(none.final_score, null)
  assert.equal(none.max_score, 20)
})

test('页面归属状态纯逻辑：一图多题 / 多图一题 / 视图还原 / 默认预选 / 校验', () => {
  const questions = [
    { question_id: 'q1', question_no: '题目一', title: '概括做法', published: true },
    { question_id: 'q2', question_no: '题目二', title: '提出对策', published: true }
  ]
  const pages = [
    { page_id: 'p1', page_no: 1, upload_seq: 1, image_data: 'data:image/jpeg;base64,AAA', width: 1000, height: 1400 },
    { page_id: 'p2', page_no: 2, upload_seq: 2, image_data: 'data:image/jpeg;base64,BBB', width: 1000, height: 1400 },
    { page_id: 'p3', page_no: 3, upload_seq: 3, image_data: 'data:image/jpeg;base64,CCC', width: 1000, height: 1400 }
  ]
  const options = questionOptionList(questions)
  assert.equal(options[0].label, '题目一 · 概括做法')
  assert.equal(options[1].value, 'q2')

  const view = {
    page_assignments: [
      { page_id: 'p1', question_id: 'q1', crop: { x: 0, y: 0, width: 1, height: 0.5 } },
      { page_id: 'p1', question_id: 'q2', crop: { x: 0, y: 0.5, width: 1, height: 0.5 } },
      { page_id: 'p2', question_id: 'q1', crop: null },
      { page_id: 'p3', question_id: 'q2', crop: null }
    ]
  }
  const state = paperAssignmentsFromView(view)
  assert.deepEqual(state.p1.selected, ['q1', 'q2'], '一页可同时归属多题')
  assert.deepEqual(state.p1.crops, {
    q1: { x: 0, y: 0, width: 1, height: 0.5 },
    q2: { x: 0, y: 0.5, width: 1, height: 0.5 }
  })
  assert.deepEqual(state.p2.selected, ['q1'])

  const splits = paperAssignmentsToSplits(pages, state, questions)
  assert.equal(splits.length, 4)
  assert.deepEqual(splits[0], {
    page_id: 'p1',
    question_id: 'q1',
    crop: { x: 0, y: 0, width: 1, height: 0.5 }
  })
  assert.deepEqual(splits[2], { page_id: 'p2', question_id: 'q1' }, '无裁切不写 crop')

  const validation = validatePaperAssignments(pages, state, questions)
  assert.equal(validation.ok, true)
  assert.equal(validation.assignedCount, 3)
  assert.equal(validation.assignmentCount, 4)

  // 旧草稿从子提交页反推归属
  const legacy = paperAssignmentsFromView({
    page_assignments: [],
    children: [
      {
        question_id: 'q1',
        pages: [{ page_id: 'd1', source_page_id: 'p1', crop: { x: 0, y: 0, width: 1, height: 0.5 } }]
      }
    ]
  })
  assert.deepEqual(legacy.p1.selected, ['q1'])
  assert.deepEqual(legacy.p1.crops.q1, { x: 0, y: 0, width: 1, height: 0.5 })

  // 默认：页数=题数按序一题一页；只有一题全部归该题；页数不等留空
  const defaults = fillDefaultPaperAssignments(pages.slice(0, 2), questions, null)
  assert.deepEqual(defaults.p1.selected, ['q1'])
  assert.deepEqual(defaults.p2.selected, ['q2'])
  const singleQ = fillDefaultPaperAssignments(pages, [questions[0]], null)
  assert.deepEqual(singleQ.p1.selected, ['q1'])
  assert.deepEqual(singleQ.p3.selected, ['q1'])
  const uneven = fillDefaultPaperAssignments(pages, questions, null)
  assert.deepEqual(uneven.p1.selected, [], '页数≠题数不自动猜')

  // 未选题目 / 无效裁切被拦下
  const missing = validatePaperAssignments(pages, { p1: state.p1, p2: state.p2 }, questions)
  assert.equal(missing.ok, false)
  assert.deepEqual(missing.unassignedPageIds, ['p3'])
  const badCropState = {
    p1: { selected: ['q1'], crops: { q1: { x: 0.8, y: 0, width: 0.5, height: 1 } } },
    p2: state.p2,
    p3: state.p3
  }
  const badCropValidation = validatePaperAssignments(pages, badCropState, questions)
  assert.equal(badCropValidation.ok, false)
  assert.deepEqual(badCropValidation.invalidCropKeys, ['p1::q1'])

  assert.deepEqual(pageCropOf({ crop: { x: 0, y: 0, width: 1, height: 0.5 } }), {
    x: 0,
    y: 0,
    width: 1,
    height: 0.5
  })
  assert.equal(pageCropOf({ crop: null }), null)

  // 旧的单题切分辅助函数保留（兼容旧数据/工具）
  const oldDefaults = buildDefaultSplits(pages.slice(0, 2), questions, null)
  assert.deepEqual(oldDefaults, { p1: 'q1', p2: 'q2' })
  assert.deepEqual(splitsPayload(pages.slice(0, 1), { p1: 'q1' }), [{ page_id: 'p1', question_id: 'q1' }])
  const oldValidation = validatePaperSplits(pages.slice(0, 2), { p1: 'q1', p2: 'q2' }, questions)
  assert.equal(oldValidation.ok, true)
  const merged = mergePaperPages(
    [{ page_id: 'p0', page_no: 1, upload_seq: 1, image_data: 'data:image/jpeg;base64,000' }],
    [
      {
        question_id: 'q1',
        question_no: '题目一',
        pages: [{ page_id: 'p1', page_no: 1, upload_seq: 2, image_data: 'data:image/jpeg;base64,AAA' }]
      }
    ]
  )
  assert.equal(merged.length, 2)
  assert.equal(MAX_PAPER_PAGES, 12)
})

test('整卷批阅进度与队列分组：同一父提交的逐题切片合并为一行整卷批阅', () => {
  const view = {
    paper: { question_count: 3 },
    questions: [
      {
        question_no: '题目一',
        question: { question_id: 'q1', total_score: 20 },
        child: { id: 'c1', state: 'final_reviewed', max_score: 20, final_score: 16 },
        pages: [{ page_id: 'p1' }],
        review: { final_score: 16, teacher_snapshot: { rules: [{ code: 'R1' }] } },
        has_ai_snapshot: true,
        confirmed: true
      },
      {
        question_no: '题目二',
        question: { question_id: 'q2', total_score: 30 },
        child: { id: 'c2', state: 'initial_done', max_score: 30 },
        pages: [{ page_id: 'p2' }, { page_id: 'p3' }],
        review: { ai_snapshot: { ai_total_score: 20 } },
        has_ai_snapshot: true,
        confirmed: false
      },
      {
        question_no: '题目三',
        question: { question_id: 'q3', total_score: 50 },
        child: null,
        pages: [],
        review: null,
        confirmed: false
      }
    ]
  }
  const summary = summarizePaperView(view)
  assert.equal(summary.total, 3)
  assert.equal(summary.submitted, 2)
  assert.equal(summary.initialDone, 2)
  assert.equal(summary.reviewed, 1)
  assert.equal(summary.allReviewed, false)
  assert.equal(summary.finalScore, 16, '只汇总已确认题的 final_score')
  assert.equal(summary.maxScore, 100)
  assert.equal(summary.pageCount, 3)

  const items = [
    { _id: 'c1', paper_submission_id: 'parent1', paper_title: '摸底卷', student_name: '张三', state: 'pending_review', question_id: 'q1' },
    { _id: 'c2', paper_submission_id: 'parent1', paper_title: '摸底卷', student_name: '张三', state: 'manual_pending', question_id: 'q2' },
    { _id: 's1', assignment_title: '摸底卷 · 题目一', student_name: '李四', state: 'pending_review' }
  ]
  const groups = groupReviewQueueItems(items)
  assert.equal(groups.length, 2, '整卷多题合并 + 普通逐题一份')
  assert.equal(groups[0].kind, 'paper')
  assert.equal(groups[0].id, 'parent1')
  assert.equal(groups[0].pending_count, 2)
  assert.equal(groups[0].degraded_count, 1)
  assert.equal(groups[0].title, '摸底卷')
  assert.equal(groups[1].kind, 'single')
  assert.equal(groups[1].id, 's1')

  assert.equal(isPaperSubmission({ submission_mode: 'paper' }), true)
  assert.equal(isPaperSubmission({ is_paper_submission: true }), true)
  assert.equal(isPaperSubmission({ question_id: 'q1' }), false)
  assert.equal(isPaperChild({ paper_submission_id: 'parent1' }), true)
  assert.equal(isPaperChild({ paper_submission_id: '' }), false)
  assert.equal(isPaperReportAnchor({ submission_mode: 'paper' }, null), true)
  assert.equal(isPaperReportAnchor({ paper_submission_id: 'parent1' }, null), true)
  assert.equal(isPaperReportAnchor({ question_id: 'q1' }, null), false)
  assert.equal(isPaperReportAnchor(null, { paper_submission_id: 'parent1' }), true)
})

test('学员端 HTTP：整卷原件保留、旋转/裁剪更新、删除、按题切分与提交', () => {
  for (const action of [
    'paper.submission.view',
    'paper.submission.create',
    'paper.submission.page.add',
    'paper.submission.page.update',
    'paper.submission.page.remove',
    'paper.submission.split',
    'paper.submission.submit'
  ]) {
    assert.match(SERVER, new RegExp("'" + action.replace(/\./g, '\\.') + "': \\{ handler: actionPaperSubmission"), action + ' 注册学员端接口')
  }
  const viewFn = SERVER.slice(SERVER.indexOf('async function actionPaperSubmissionView'), SERVER.indexOf('async function actionPaperSubmissionCreate'))
  assert.match(viewFn, /requireStudent\(payload\)/, '整卷视图必须校验学员 token')
  const createFn = SERVER.slice(SERVER.indexOf('async function actionPaperSubmissionCreate'), SERVER.indexOf('async function actionPaperSubmissionPageAdd'))
  assert.match(createFn, /requireStudent\(payload\)/)
  assert.match(createFn, /PAPER_NOT_FULLY_PUBLISHED/, '整卷未全部发布给班级时拒绝整份提交')

  const pageFn = SERVER.slice(SERVER.indexOf('async function actionPaperSubmissionPageAdd'), SERVER.indexOf('async function actionPaperSubmissionPageUpdate'))
  assert.match(pageFn, /requireStudent\(payload\)/)
  assert.match(pageFn, /MAX_PAPER_PAGES/, '整卷页数上限')
  assert.match(pageFn, /parseImageDataUrl\(payload\.image_data\)/, '整卷图片必须校验格式与魔数')
  assert.match(pageFn, /PAPER_PAGE_ROLE_SOURCE/, '上传页标记整卷原件')
  assert.match(pageFn, /paperParentResetSplitPatch/, '追加图片后重置旧切分')
  assert.match(pageFn, /discardPaperChildren/, '追加图片后旧子提交作废')

  const updateFn = SERVER.slice(SERVER.indexOf('async function actionPaperSubmissionPageUpdate'), SERVER.indexOf('async function actionPaperSubmissionPageRemove'))
  assert.match(updateFn, /requireStudent\(payload\)/, '旋转/裁剪更新必须校验学员 token')
  assert.match(updateFn, /PAPER_PAGE_ROLE_DERIVED/, '只允许修改整卷原件，不允许改派生切片')
  assert.match(updateFn, /parseImageDataUrl\(payload\.image_data\)/, '更新图片必须校验格式与魔数')
  assert.match(updateFn, /image_data: parsedImage\.dataUrl/, '写回旋转/裁剪后的图片')
  assert.match(updateFn, /PAPER_PAGE_ROLE_DERIVED|NOT_PAPER_SOURCE_PAGE/, '拒绝直接改切分派生页')
  assert.match(updateFn, /discardPaperChildren\(db, submissions, parentId\)/, '原图变化后旧切分作废')
  assert.match(updateFn, /paperParentResetSplitPatch\(parentData\)/, '重置父提交切分标记')
  assert.match(updateFn, /'page_updated'/, '记录图片更新事件')

  const removeFn = SERVER.slice(SERVER.indexOf('async function actionPaperSubmissionPageRemove'), SERVER.indexOf('async function actionPaperSubmissionSplit'))
  assert.match(removeFn, /requireStudent\(payload\)/)
  assert.match(removeFn, /is_deleted: true, deleted_at: at/, '删除原图为软删除')
  assert.match(removeFn, /page_no: nextNo, upload_seq: nextNo/, '删除后剩余页重排页序')
  assert.match(removeFn, /'page_removed'/, '记录删除页事件')
  assert.match(removeFn, /paperParentResetSplitPatch\(parentData\)/, '删除后重置旧切分')

  const splitFn = SERVER.slice(SERVER.indexOf('async function actionPaperSubmissionSplit'), SERVER.indexOf('async function actionPaperSubmissionSubmit'))
  assert.match(splitFn, /planPageSplits\(/, '按题切分走纯逻辑校验（支持一图多题/按题裁切）')
  assert.match(splitFn, /loadPaperSourcePages\(db, pagesTable, parentId\)/, '切分只读整卷原件页')
  assert.match(splitFn, /applyPaperSplit\(/, '手动切分与自动提交共用落库函数')
  assert.match(splitFn, /autoOrientPaperPages\(db, pagesTable, events, ctx, pages, splits\)/, '兼容的手动切分端点仍在切分前自动转正')
  const applySplitFn = SERVER.slice(SERVER.indexOf('async function applyPaperSplit'), SERVER.indexOf('async function buildPaperSubmissionView'))
  assert.match(applySplitFn, /PAPER_PAGE_ROLE_DERIVED/, '切分生成派生的题目切分页')
  assert.match(applySplitFn, /source_page_id: entry\.page_id/, '派生页记录来源整卷页')
  assert.match(applySplitFn, /crop: entry\.crop \|\| null/, '派生页保存按题裁切区域')
  assert.match(applySplitFn, /page_assignments: plan\.assignments/, '父提交保存页面归属（可一页多题）')
  assert.match(applySplitFn, /paper_submission_id: parentId/, '派生页保留父提交归属')
  assert.match(applySplitFn, /paperSubmissionLib\.PAPER_CHILD_MODE/, '生成逐题切分子提交')
  assert.match(applySplitFn, /discardPaperChildren\(db, submissions, parentId\)/, '重建切分前作废旧子提交')
  const submitFn = SERVER.slice(SERVER.indexOf('async function actionPaperSubmissionSubmit'), SERVER.indexOf('/* ------------------------------------------------------------------ */\n/* 路由'))
  assert.match(submitFn, /PAPER_SPLIT_REQUIRED/, '自动切分未生成可提交逐题记录时拒绝提交')
  assert.match(submitFn, /PAPER_SPLIT_INCOMPLETE/, '归属或切片异常时拒绝提交')
  assert.match(submitFn, /autoAnalyzePaperPages\(db, pagesTable, events, ctx, autoInfo, autoPages, \{ allowVision: false \}\)/, '提交时只用本地兜底处理未预处理页（绝不发起视觉模型请求，避免网关超时 524）')
  assert.match(submitFn, /storedModelResults/, '读取各页已固化的视觉识别结果')
  assert.match(submitFn, /planAutoAssignments\(\{[\s\S]{0,400}storedModelResults/, '按全部原图统一做题目归属（视觉结果 + 缺失页按页序兜底）')
  assert.match(submitFn, /applyPaperSplit\(/, '自动切分结果落到逐题子提交')
  assert.match(SERVER, /'paper\.submission\.autoPage': \{ handler: actionPaperSubmissionAutoPage, anonymous: false \}/, '新增逐页自动预处理接口')
  const autoPageFn = SERVER.slice(SERVER.indexOf('async function actionPaperSubmissionAutoPage'), SERVER.indexOf('/* ------------------------------------------------------------------ */\n/* 路由'))
  assert.match(autoPageFn, /autoAnalyzePaperPages\(db, pagesTable, events, ctx, info, \[target\], \{ allowVision: true \}\)/, '逐页预处理每次只处理一页（含视觉模型）')
  assert.match(autoPageFn, /requireStudent\(payload\)/, '逐页预处理校验学员 token')
  assert.match(autoPageFn, /String\(parentData\.state \|\| ''\) !== 'draft'/, '已提交后不允许再逐页预处理')
  assert.match(applySplitFn, /image_data: '',\s*has_image: true/, '派生切片不复制原图 base64（按 source_page_id 回读）')
  assert.match(read('src/lib/api.js'), /export const autoProcessPaperPage = \(paperSubmissionId, pageId\) =>[\s\S]{0,200}'paper\.submission\.autoPage'/, '前端封装逐页自动预处理')
  assert.match(STUDENT_SUBMIT, /await autoProcessPaperPage\(parentId, pageIds\[i\]\)/, '提交前逐页调用预处理（单次请求短，避免 524）')
  assert.match(submitFn, /storedAssignments\.some/, '提交前核对每张原图均已归属题目')
  assert.match(submitFn, /MAX_SUBMISSION_PAGES/, '单题切片页数上限保护')
  assert.match(submitFn, /state: 'queued_initial'/, '父提交与子提交进入待初批')
  assert.match(submitFn, /requireStudent\(payload\)/)
  assert.match(submitFn, /sourcePages\.length \|\| totalSlices/, '父提交页数统计')
  assert.match(submitFn, /auto_processing: autoReport/, '返回自动处理结果（转正、兜底页、题目归属）')

  // 逐题提交接口保持可用（两种方式并存）
  assert.match(SERVER, /'submission\.create': \{ handler: actionSubmissionCreate, anonymous: false \}/)
  assert.match(SERVER, /'submission\.page\.add': \{ handler: actionSubmissionPageAdd, anonymous: false \}/)
  assert.match(SERVER, /'submission\.answer\.save': \{ handler: actionSubmissionAnswerSave, anonymous: false \}/)
  // 学员报告与提交列表适配整卷提交
  assert.match(SERVER, /paperSubmissionLib\.isPaperChildData\(d\)/, '我的报告列表不单列整卷子提交')
  assert.match(SERVER, /item\.is_paper_submission = true/, '整卷父提交标记整卷')
  assert.match(SERVER, /paper_all_reviewed/, '逐题终审完成后汇总整卷状态')
  assert.match(SERVER, /anchorIsPaperParent/, '学员整卷报告支持父提交锚点')
  assert.match(SERVER, /page_assignments: pageAssignments/, '整卷视图返回页面归属')
})

test('老师端 Event：整卷批阅数据包、整卷报告聚合与终审后父提交汇总', () => {
  assert.match(API, /'paper\.submission\.get': handlePaperSubmissionGet/, '注册整卷批阅数据包接口')
  const getFn = API.slice(API.indexOf('async function handlePaperSubmissionGet'), API.indexOf('async function handleReviewSave'))
  assert.match(getFn, /requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/, '仅老师/管理员可读整卷批阅数据')
  assert.match(getFn, /teacherClassScopeError\(actor, role, classId\)/, '受教师班级范围约束')
  assert.match(getFn, /paperSubmissionLib\.sortQuestionRows\(/, '按题号排序各题')
  assert.match(getFn, /childrenByQuestion\[qid\] = childRow/, '按题目聚合切分子提交')
  assert.match(getFn, /has_ai_snapshot/, '返回是否已 AI 初批')
  assert.match(getFn, /confirmed/, '返回是否已老师终审确认')
  assert.match(getFn, /progress: \{/, '返回整卷批阅进度')

  assert.match(API, /async function syncPaperParentRollup\(parentId\)/, '整卷父提交汇总函数')
  assert.match(API, /await syncPaperParentRollup\(paperParentIdForRollup\)/, 'review.save 后汇总父提交')
  assert.match(API, /paper_all_reviewed: total > 0 && reviewedCount >= total/, '全部题目确认才标记整卷已终审')

  assert.match(API, /anchorIsPaperParent/, '整卷报告支持父提交锚点')
  assert.match(API, /d\.paper_submission_id, ''\) !== anchorPaperParentId/, '整卷报告只聚合同一父提交下的逐题切分')
  assert.match(API, /paper_submission_id: anchorPaperParentId \|\| ''/)
  assert.match(API, /is_paper_submission_report: Boolean\(anchorPaperParentId\)/)
  assert.match(API, /out\.is_paper_submission = paperSubmissionLib\.isPaperSubmissionData\(out\)/, '提交列表标记整卷提交')
  assert.match(API, /out\.is_paper_child = /, '提交列表标记整卷子提交')
})

test('前端接口封装与学员整份提交：学员只上传提交，不出现旋转/裁剪/选题目 / 按题切分等操作', () => {
  for (const name of [
    'getPaperSubmissionView',
    'createPaperSubmission',
    'addPaperSubmissionPage',
    'updatePaperSubmissionPage',
    'removePaperSubmissionPage',
    'splitPaperSubmission',
    'submitPaperSubmission',
    'getPaperSubmissionForTeacher'
  ]) {
    assert.match(CLIENT, new RegExp('export const ' + name + ' ='), '封装 ' + name)
  }
  assert.match(CLIENT, /'paper\.submission\.page\.update',/)
  assert.match(CLIENT, /'paper\.submission\.page\.remove',/)

  assert.match(STUDENT_DETAIL, /import StudentPaperSubmit from '\.\/StudentPaperSubmit\.jsx'/, '试卷详情引入整份提交面板')
  assert.match(STUDENT_DETAIL, /import StudentPaperSlice from '\.\/StudentPaperSlice\.jsx'/, '试卷详情引入本题切片组件')
  assert.match(STUDENT_DETAIL, /getPaperSubmissionView\(paperKey\)/, '加载整卷提交视图')
  assert.match(STUDENT_DETAIL, /<StudentPaperSubmit[\s\S]{0,200}view=\{paperView\.data\}/, '整份提交面板传入整卷视图')
  assert.match(STUDENT_DETAIL, /\{paperChild \? \(\s*<StudentPaperSlice child=\{paperChild\} \/>/, '切分到本题的切片加载到对应题目卡片')
  assert.match(STUDENT_DETAIL, /<StudentAnswerBox[\s\S]{0,80}item=\{item\}/, '未整卷切分的题目仍保留逐题提交上传')

  assert.match(STUDENT_SUBMIT, /上传整卷作答图片（可多选）/, '整份提交上传按钮')
  assert.match(STUDENT_SUBMIT, /compressAnswerImage\(file\)/, '上传前在浏览器压缩整卷图片')
  assert.match(STUDENT_SUBMIT, /addPaperSubmissionPage\(sid, \{/, '逐页上传整卷图片到父提交')
  assert.match(STUDENT_SUBMIT, /submitPaperSubmission\(parentId,/, '提交整卷调用提交接口')
  assert.match(STUDENT_SUBMIT, /removePaperSubmissionPage\(pid\)/, '提交前可删除误传页')
  assert.match(STUDENT_SUBMIT, /提交整卷/, '提供提交整卷按钮')
  assert.match(STUDENT_SUBMIT, /系统自动处理/, '提示提交后由系统自动处理')
  assert.match(STUDENT_SUBMIT, /整份提交说明/, '说明收进 InfoTip')
  assert.match(STUDENT_SUBMIT, /auto_processing/, '读取自动处理结果（转正页数/兜底页数）')
  assert.match(STUDENT_SUBMIT, /按页序自动归类/, '兜底自动归属时提示核对')

  // 学员端不再出现旋转、裁剪去水印、选所属题目、保存切分等操作与组件
  assert.ok(!/CroppedAnswerImage|Slider|Select\b|transformAnswerImage|compressAnswerImage\(file, \{ rotate/.test(STUDENT_SUBMIT), '学员端不出现裁剪/旋转/选题目控件')
  assert.ok(!/handleRotate|handleApplyTrim|handleSaveSplit|handleQuestionSelect|handleCropTrimChange|openTrimPanel/.test(STUDENT_SUBMIT), '学员端不出现手动旋转/裁剪/切分处理函数')
  assert.ok(!/裁剪去水印|左转|右转|倒转|选择所属题目|保存按题切分|splitPaperSubmission|updatePaperSubmissionPage/.test(STUDENT_SUBMIT), '学员端不要求手动处理方向、水印或题目归属')
  assert.ok(!/recognizeAnswerImages|ocrRecognize/.test(STUDENT_SUBMIT), '学员端只传图，OCR 由老师点击触发')
  assert.ok(!/<(button|input|select|textarea)\b/.test(STUDENT_SUBMIT), '只用 antd 组件')
  assert.ok(!/<(button|input|select|textarea)\b/.test(STUDENT_SLICE), '切片组件只用 antd 组件')
  assert.match(STUDENT_SLICE, /saveSubmissionAnswer\(childId, text\)/, '草稿切片可保存本题作答文字草稿')
  assert.match(STUDENT_SLICE, /整卷切分到本题/, '明确标注图片来自整卷切分')
  assert.match(STUDENT_SLICE, /<CroppedAnswerImage/, '本题切片按裁切区域展示')
  assert.match(STUDENT_SLICE, /等待老师逐题点击 OCR 转写与批阅/, '提交后提示等待老师逐题 OCR')
})

test('老师端整卷批阅界面：按本题区域裁切后 OCR、逐题初批/终审、全部确认后整卷报告', () => {
  assert.match(APP, /import TeacherPaperReview from '\.\/pages\/teacher\/TeacherPaperReview\.jsx'/, '注册整卷批阅页')
  assert.match(APP, /pattern: '#\/teacher\/paper-review\/:id'[\s\S]{0,160}component: TeacherPaperReview/, '整卷批阅路由')
  assert.match(TEACHER_PAPER, /getPaperSubmissionForTeacher\(submissionId\)/, '读取整卷批阅数据包')
  assert.match(TEACHER_PAPER, /OCR 转写本题作答图片/, '每题提供 OCR 转写按钮')
  assert.match(TEACHER_PAPER, /cropAnswerImageRegion\(source, crop\)/, '一图多题时先裁出本题区域再 OCR')
  assert.match(TEACHER_PAPER, /const ocrInputs = \[\]/, '构造本题 OCR 输入')
  assert.match(TEACHER_PAPER, /recognizeAnswerImages\(\s*ocrInputs,/, 'OCR 以本题裁切后的图片为输入')
  assert.match(TEACHER_PAPER, /<CroppedAnswerImage/, '按题裁切区域展示作答图片')
  assert.match(TEACHER_PAPER, /setSubmissionAnswer\(childId, trimmed\)/, '运行 AI 初批前回写修改后的转录文本')
  assert.match(TEACHER_PAPER, /aiGrade\(payload\)/, '每题运行 AI 初批')
  assert.match(TEACHER_PAPER, /#\/teacher\/review\/\$\{childId\}/, '逐题进入审核工作台终审')
  assert.match(TEACHER_PAPER, /查看整卷报告/, '全部确认后提供整卷报告入口')
  assert.match(TEACHER_PAPER, /整卷批阅说明/, '说明收进 InfoTip')
  assert.match(TEACHER_PAPER, /忽略图片水印/, '说明 OCR 忽略水印')
  assert.ok(!/<(button|input|select|textarea|table)\b/.test(TEACHER_PAPER), '只用 antd 组件')

  assert.match(TEACHER_QUEUE, /groupReviewQueueItems/, '待审核队列按整卷父提交分组')
  assert.match(TEACHER_QUEUE, /整卷批阅/, '整卷行提供整卷批阅入口')
  assert.match(TEACHER_QUEUE, /#\/teacher\/paper-review\/\$\{id\}/, '整卷批阅路由跳转')
  assert.match(TEACHER_QUEUE, /readText\(item, \['assignment_title', 'title', 'assignment_name'\]\)/, '保留普通提交标题读取')

  assert.match(REPORT_VIEW, /isPaperReportAnchor\(submission, null\)/, '报告页识别整份提交锚点')
  assert.match(REPORT_VIEW, /整份提交 · 整卷报告/, '整份提交报告页标明整卷报告')
  assert.match(REPORT_VIEW, /paperAnchor\s*\? \[/, '整份提交只展示整卷报告维度')
  assert.match(REPORT_VIEW, /scope=\{reportScope\}/, '整卷报告维度传给 PaperReports')
  assert.match(PAPER_REPORTS, /<CroppedAnswerImage/, '报告作答图片支持按题裁切展示')
  assert.match(PAPER_REPORTS, /按题裁切/, '报告标注按题裁切页')
})

test('整卷切分前自动方向判断：视觉模型优先 + 尺寸兜底、像素旋转、裁切坐标同步换算、提交前必须检测完成', () => {
  const orientation = require('../../../functions/student-api/lib/shared/backend/imaging/paperOrientation.js')
  assert.equal(orientation.normalizeRotationAngle(0), 0)
  assert.equal(orientation.normalizeRotationAngle('90°'), 90)
  assert.equal(orientation.normalizeRotationAngle(-90), 270)
  assert.equal(orientation.normalizeRotationAngle(450), 90)
  assert.equal(orientation.normalizeRotationAngle(180), 180)
  assert.equal(orientation.normalizeRotationAngle('abc'), null)
  assert.equal(orientation.normalizeRotationAngle(null), null)

  const parsed = orientation.parseOrientationModelText('```json\n{"rotate":90,"confidence":0.9,"reason":"文字侧倒"}\n```')
  assert.deepEqual(parsed, { rotate: 90, confidence: 0.9, reason: '文字侧倒' })
  assert.deepEqual(orientation.parseOrientationModelText('{"rotate":180,"confidence":0.8}'), {
    rotate: 180,
    confidence: 0.8,
    reason: ''
  })
  assert.equal(orientation.parseOrientationModelText('90').rotate, 90, '裸角度也可解析')
  assert.equal(orientation.parseOrientationModelText('看不清'), null)

  // 视觉判定置信度足够采用；不足则回退尺寸判断
  assert.deepEqual(
    orientation.pickRotationDecision({ vision: { rotate: 270, confidence: 0.9, reason: '倒置侧拍' }, width: 1000, height: 1400 }),
    { rotate: 270, source: 'vision', confidence: 0.9, uncertain: false, reason: '倒置侧拍' }
  )
  const lowConf = orientation.pickRotationDecision({ vision: { rotate: 90, confidence: 0.2 }, width: 1600, height: 1200 })
  assert.equal(lowConf.source, 'dimension_heuristic')
  assert.equal(lowConf.rotate, 90)
  assert.equal(lowConf.uncertain, true)
  const portrait = orientation.rotationFromDimensions(1200, 1600)
  assert.equal(portrait.rotate, 0)
  const noSize = orientation.rotationFromDimensions(0, 0)
  assert.equal(noSize.rotate, 0)
  assert.equal(noSize.uncertain, true)

  // 裁切区域随顺时针旋转同步换算（旧图坐标 → 新图坐标）
  assert.deepEqual(
    orientation.transformCropForRotation({ x: 0, y: 0, width: 1, height: 0.5 }, 90),
    { x: 0.5, y: 0, width: 0.5, height: 1 },
    '旧图上半 → 新图右半'
  )
  assert.deepEqual(
    orientation.transformCropForRotation({ x: 0, y: 0, width: 1, height: 0.5 }, 180),
    { x: 0, y: 0.5, width: 1, height: 0.5 },
    '旧图上半 → 新图下半'
  )
  assert.deepEqual(
    orientation.transformCropForRotation({ x: 0, y: 0, width: 1, height: 0.5 }, 270),
    { x: 0, y: 0, width: 0.5, height: 1 },
    '旧图上半 → 新图左半'
  )
  assert.equal(orientation.transformCropForRotation(null, 90), null)
  assert.equal(orientation.transformCropForRotation({ x: 0, y: 0, width: 1, height: 1 }, 0).height, 1)

  // 像素旋转：2x2 区分四角
  const pixels = new Uint8Array([
    1, 0, 0, 255, 2, 0, 0, 255,
    3, 0, 0, 255, 4, 0, 0, 255
  ])
  const r90 = orientation.rotatePixelsRgba(pixels, 2, 2, 90)
  assert.equal(r90.width, 2)
  assert.equal(r90.height, 2)
  // 顺时针 90°：左上原像素3、右上原像素1、左下原像素4、右下原像素2
  assert.equal(r90.data[0], 3)
  assert.equal(r90.data[8], 4)
  const r180 = orientation.rotatePixelsRgba(pixels, 2, 2, 180)
  assert.equal(r180.data[0], 4)
  const r270 = orientation.rotatePixelsRgba(pixels, 2, 2, 270)
  assert.equal(r270.data[0], 2)
  const wide = orientation.rotatePixelsRgba(new Uint8Array(3 * 2 * 4), 3, 2, 90)
  assert.equal(wide.width, 2)
  assert.equal(wide.height, 3)

  // JPEG data URL 旋转输出仍是 JPEG 且宽高互换
  const jpeg = require('jpeg-js')
  const sourceJpeg = jpeg.encode({ data: Buffer.alloc(40 * 20 * 4, 255), width: 40, height: 20 }, 90)
  const sourceUrl = 'data:image/jpeg;base64,' + Buffer.from(sourceJpeg.data).toString('base64')
  const rotated = orientation.rotateJpegDataUrl(sourceUrl, 90)
  assert.equal(rotated.width, 20)
  assert.equal(rotated.height, 40)
  assert.match(rotated.dataUrl, /^data:image\/jpeg;base64,/)
  assert.equal(orientation.rotateJpegDataUrl(sourceUrl, 0).dataUrl, sourceUrl, '无需旋转时原样返回')
  assert.throws(
    () => orientation.rotateJpegDataUrl('data:image/png;base64,AAAA', 90),
    (error) => error && error.code === 'AUTO_ROTATE_UNSUPPORTED_IMAGE',
    '需要旋转但图片不是 JPEG 时明确报错'
  )
})

test('切分前自动转正接入后端：先校验不合法不旋转、转正后同步 crop、提交要求全部页已检测', () => {
  assert.match(SERVER, /const paperOrientationLib = studentModelModule\.paperOrientation/, 'student-api 经领域模块门面引入方向判断库')
  const splitFn = SERVER.slice(SERVER.indexOf('async function actionPaperSubmissionSplit'), SERVER.indexOf('async function actionPaperSubmissionSubmit'))
  assert.match(splitFn, /const prePlan = paperSubmissionLib\.planPageSplits\(/, '切分前先校验原始请求（不合法不触发旋转等副作用）')
  assert.match(splitFn, /await autoOrientPaperPages\(db, pagesTable, events, ctx, pages, splits\)/, '切分前自动判断方向并转正')
  assert.match(splitFn, /splits: orientation\.splits/, '使用旋转后同步换算的裁切坐标切分')
  const applySplitFn = SERVER.slice(SERVER.indexOf('async function applyPaperSplit'), SERVER.indexOf('async function buildPaperSubmissionView'))
  assert.match(applySplitFn, /orientation_report: orientationReport/, '父提交保存方向检测报告')
  assert.match(splitFn, /orientation\.report/, '手动切分把方向报告传给落库函数')
  assert.match(splitFn, /auto_orientation: \{/, '切分返回自动方向结果')
  const submitFn = SERVER.slice(SERVER.indexOf('async function actionPaperSubmissionSubmit'))
  assert.match(submitFn, /orientation_checked !== true/, '提交前检查整卷原图已完成方向检测')
  assert.match(submitFn, /PAPER_ORIENTATION_PENDING/, '未检测不允许提交整卷')

  const orientFn = SERVER.slice(
    SERVER.indexOf('async function readOrientationVisionRuntime'),
    SERVER.indexOf('async function actionPaperSubmissionView')
  )
  assert.match(orientFn, /readOrientationVisionRuntime\(\)/, '优先读取 OCR 视觉模型配置')
  assert.match(orientFn, /model_registry_config/, '从模型注册表读取 ocr_vision 绑定')
  assert.match(orientFn, /OCR_VISION_ENDPOINT/, '未绑定回退 OCR_VISION_* 环境变量')
  assert.match(orientFn, /pickRotationDecision\(/, '视觉模型判定 + 尺寸兜底')
  assert.match(orientFn, /rotateJpegDataUrl\(base\.image_data, decision\.rotate\)/, '服务端像素旋转 JPEG')
  assert.match(orientFn, /orientation_checked: true/, '写回已检测标记，同页不重复判断')
  assert.match(orientFn, /auto_rotate: decision\.rotate/, '记录自动旋转角度')
  assert.match(orientFn, /transformCropForRotation\(safeItem\.crop, angle\)/, '裁切坐标随旋转同步换算')
  assert.match(orientFn, /mapWithConcurrency\(pending, 3/, '视觉方向检测并发受限，避免超时')
  assert.match(orientFn, /paper_auto_rotate/, '写自动旋转审计事件')
  assert.match(SERVER, /'paper\.submission\.page\.update': \{ handler: actionPaperSubmissionPageUpdate, anonymous: false \}/, '裁剪更新接口仍保留')
  assert.match(read('cloudbaserc.json'), /"name": "student-api"[\s\S]{0,220}"timeout": 60/, 'student-api 超时提升到 60s 以覆盖自动方向判断')
  assert.match(read('functions/student-api/package.json'), /"jpeg-js": "0\.4\.4"/, 'student-api 声明 jpeg-js 依赖')
  assert.match(CLIENT, /切分前可能调用视觉模型判断图片方向[\s\S]{0,60}timeoutMs: 58000/, '切分接口前端超时 58s')
})

test('提交后自动归属：题号/标题/序号匹配、一图多题/多图一题与按页序兜底', () => {
  const autoAssign = require('../../../functions/student-api/lib/shared/backend/imaging/paperAutoAssign.js')
  const questions = [
    { question_id: 'q1', question_no: '题目一', title: '概括做法' },
    { question_id: 'q2', question_no: '第二题', title: '提出对策' },
    { question_id: 'q3', question_no: '3', title: '文章写作' }
  ]
  assert.equal(autoAssign.parseChineseNumber('十二'), 12)
  assert.equal(autoAssign.parseChineseNumber('二十'), 20)
  assert.equal(autoAssign.parseChineseNumber('一'), 1)
  assert.equal(autoAssign.extractQuestionOrdinal('题目三'), 3)
  assert.equal(autoAssign.extractQuestionOrdinal('第 2 题'), 2)
  assert.equal(autoAssign.matchQuestionLabel('q2', questions), 'q2', '题目 ID 直接匹配')
  assert.equal(autoAssign.matchQuestionLabel('题目一', questions), 'q1', '中文题号匹配')
  assert.equal(autoAssign.matchQuestionLabel('第二题', questions), 'q2')
  assert.equal(autoAssign.matchQuestionLabel('概括做法', questions), 'q1', '标题包含匹配')
  assert.equal(autoAssign.matchQuestionLabel('第三题', questions), 'q3', '序号映射到第 3 题')
  assert.equal(autoAssign.matchQuestionLabel('不存在', questions), '')

  const parsed = autoAssign.parseAutoAssignModelText(
    '```json\n{"rotate":90,"confidence":0.9,"questions":[{"no":"题目一","crop":{"x":0,"y":0,"width":1,"height":0.5}},{"no":"第二题","crop":{"x":0,"y":0.5,"width":1,"height":0.5}}]}\n```'
  )
  assert.equal(parsed.rotate, 90)
  assert.equal(parsed.items.length, 2)
  assert.equal(parsed.items[0].label, '题目一')
  assert.deepEqual(parsed.items[0].crop, { x: 0, y: 0, width: 1, height: 0.5 })
  assert.equal(autoAssign.parseAutoAssignModelText('无法识别'), null)
  assert.match(autoAssign.buildAutoAssignPrompt(questions), /题目清单/)
  assert.match(autoAssign.buildAutoAssignPrompt(questions), /"rotate":0/)

  // 一图多题：p1 同时含 q1/q2；p2 只含 q3
  const multi = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }, { id: 'p2' }],
    questions,
    modelResults: {
      p1: { rotate: 90, confidence: 0.9, items: [{ label: '题目一', crop: { x: 0, y: 0, width: 1, height: 0.5 } }, { label: '第二题', crop: { x: 0, y: 0.5, width: 1, height: 0.5 } }] },
      p2: { rotate: 0, confidence: 0.9, items: [{ label: '文章写作', crop: null }] }
    }
  })
  assert.equal(multi.uncertainCount, 0)
  assert.deepEqual(
    multi.assignments,
    [
      { page_id: 'p1', question_id: 'q1', crop: { x: 0, y: 0, width: 1, height: 0.5 } },
      { page_id: 'p1', question_id: 'q2', crop: { x: 0, y: 0.5, width: 1, height: 0.5 } },
      { page_id: 'p2', question_id: 'q3', crop: null }
    ]
  )
  assert.deepEqual(multi.uncoveredQuestionIds, [])

  // 多图一题：p1、p2 都含 q1（后续页拼接为 q1 的第 1、2 页）
  const merge = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }, { id: 'p2' }],
    questions: [questions[0]],
    modelResults: {
      p1: { rotate: 0, confidence: 0.9, items: [{ label: '题目一', crop: null }] },
      p2: { rotate: 0, confidence: 0.9, items: [{ label: '概括做法', crop: null }] }
    }
  })
  assert.deepEqual(merge.assignments, [
    { page_id: 'p1', question_id: 'q1', crop: null },
    { page_id: 'p2', question_id: 'q1', crop: null }
  ])

  // 模型缺失/失败：按页序兜底，保证每题都有页、每页至少归 1 题，并标 uncertain
  const fallback = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
    questions,
    modelResults: {}
  })
  assert.equal(fallback.fallbackPages, 3)
  assert.equal(fallback.uncertainCount, 3)
  assert.deepEqual(fallback.uncoveredQuestionIds, [])
  const firstPage = fallback.assignments.filter((a) => a.page_id === 'p1').map((a) => a.question_id)
  assert.deepEqual(firstPage, ['q1'])
  const page2 = fallback.assignments.filter((a) => a.page_id === 'p2').map((a) => a.question_id)
  assert.deepEqual(page2, ['q2'])
  const page3 = fallback.assignments.filter((a) => a.page_id === 'p3').map((a) => a.question_id)
  assert.deepEqual(page3, ['q3'])

  // 模型识别部分页失败：失败页按页序补位，已识别页保留
  const partial = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }, { id: 'p2' }],
    questions: [questions[0], questions[1]],
    modelResults: { p1: { rotate: 180, confidence: 0.8, items: [{ label: '题目一', crop: null }] } }
  })
  assert.equal(partial.fallbackPages, 1)
  assert.equal(partial.uncertainCount, 1)
  assert.deepEqual(partial.assignments, [
    { page_id: 'p1', question_id: 'q1', crop: null },
    { page_id: 'p2', question_id: 'q2', crop: null }
  ])
})

test('OCR 忽略水印；AI 初批页与整卷批阅对带裁切区域的题目页先裁切再 OCR', () => {
  assert.match(VISION, /忽略图片中的水印/, '视觉 OCR 提示词要求忽略水印')
  assert.match(VISION, /相机\/应用水印/, '明确相机/应用水印')
  assert.match(VISION, /时间戳/, '明确时间戳/边框文字')
  assert.match(GRADE_PAGE, /import \{ cropAnswerImageRegion \} from '\.\.\/features\/imaging\/answerImage\.js'/, 'AI 初批页引用图片裁切')
  assert.match(GRADE_PAGE, /pageCropOf\(p\)/, 'AI 初批页读取页面裁切区域')
  assert.match(GRADE_PAGE, /cropAnswerImageRegion\(source, crop\)/, 'OCR 前按本题区域裁切（整卷切分页先按页懒加载原图）')
  assert.match(GRADE_PAGE, /recognizeAnswerImages\(\s*ocrImages,/, 'OCR 使用裁切后的图片')
  assert.match(GRADE_PAGE, /crop: p\.crop \|\| null/, '页面归一保留裁切字段')
  assert.match(read('src/components/CroppedAnswerImage.jsx'), /aspectRatio/, '裁切展示按裁切比例设置容器')
  assert.match(read('src/features/imaging/answerImage.js'), /export async function transformAnswerImage/, '新增旋转/裁剪纯浏览器图片处理')
  assert.match(read('src/features/imaging/answerImage.js'), /export async function cropAnswerImageRegion/, '新增按题裁切 helper')
})

test('作答图片按页懒加载：接口不下发多页 base64，page.image 单独取一页并校验权限', () => {
  const nextFn = (src, name) => {
    const start = src.indexOf('async function ' + name)
    if (start < 0) return ''
    const end = src.indexOf('\nasync function ', start + 20)
    return src.slice(start, end > 0 ? end : undefined)
  }
  // student-api：整卷视图/报告/整卷父提交的 submission.get 都去掉 image_data，只留 has_image
  assert.match(SERVER, /function pageForView\(page\)/, 'student-api 提供页面精简函数')
  assert.match(SERVER, /'page\.image': \{ handler: actionPageImageGet, anonymous: false \}/, 'student-api 注册单页图片接口')
  const pageImageFn = nextFn(SERVER, 'actionPageImageGet')
  assert.match(pageImageFn, /requireStudent\(payload\)/, '单页图片接口校验学员 token')
  assert.match(pageImageFn, /String\(pageData\.student_uid \|\| ''\) !== ctx\.uid/, '只能读取本人页面')
  assert.match(pageImageFn, /pageData\.source_page_id/, '派生页缺图时回退来源整卷页')
  assert.match(pageImageFn, /image_data: imageData/, '单独返回该页图片 data URL')
  const viewFn = nextFn(SERVER, 'buildPaperSubmissionView')
  assert.match(viewFn, /parentPages = \(await loadPaperSourcePages\(db, pagesTable, parentRow\.id\)\)\.map\(pageForView\)/, '整卷原件页不下发 image_data')
  assert.match(viewFn, /\(await loadPagesOfSubmission\(db, pagesTable, childRow\.id\)\)\.map\(pageForView\)/, '逐题切片页不下发 image_data')
  assert.match(viewFn, /question_id: row\.id,\s*question_no:/, '整卷视图题目只返回最小摘要字段')
  assert.ok(!/projectForStudent\(row\)/.test(viewFn), '整卷视图不重复下发题干与整篇给定资料')
  const submissionGetFn = nextFn(SERVER, 'actionSubmissionGet')
  assert.match(submissionGetFn, /paperSubmissionLib\.isPaperSubmissionData\(data\) \|\|\s*String\(data\.paper_submission_id \|\| ''\)\.trim\(\) !== ''/, '整卷父提交/切分子提交的 submission.get 也不下发图片')
  const reportFn = nextFn(SERVER, 'actionReportPaperGet')
  assert.match(reportFn, /item\.pages = pageRows\.map\(function \(pageRow\) \{\s*return pageForView\(projectRow\(pageRow\)\)/, '整卷报告页不下发图片本体')

  // Event api：老师端整卷批阅/报告同样去掉图片，单页图片接口受教师班级范围约束
  const apiStrip = API.slice(API.indexOf('function stripPageImage'), API.indexOf('function stripPageImage') + 400)
  assert.match(apiStrip, /sharedPageView\.stripPageImage\(page\)/, 'stripPageImage 委托共享页面投影内核')
  const pageViewKernel = read('functions/api/lib/shared/backend/submission/pageView.js')
  assert.match(pageViewKernel, /delete out\.image_data/, 'stripPageImage 去掉 image_data')
  assert.match(pageViewKernel, /out\.has_image = hasImage/, 'stripPageImage 保留 has_image 标记')
  const serverPageView = SERVER.slice(SERVER.indexOf('function pageForView'), SERVER.indexOf('function pageForView') + 400)
  assert.match(serverPageView, /sharedPageView\.pageForView\(page\)/, 'pageForView 委托共享页面投影内核')
  assert.match(API, /'paper\.submission\.get': handlePaperSubmissionGet,\s*'page\.image': handlePageImageGet,/, 'api 注册单页图片接口')
  const staffImageFn = nextFn(API, 'handlePageImageGet')
  assert.match(staffImageFn, /requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/, '单页图片接口仅老师/管理员可读')
  assert.match(staffImageFn, /teacherClassScopeError\(actor, role, classId\)/, '单页图片受教师班级范围约束')
  assert.match(staffImageFn, /image_data: imageData/, '单独返回该页图片')
  const teacherGetFn = nextFn(API, 'handlePaperSubmissionGet')
  assert.match(teacherGetFn, /item\.pages = projectList\(livePages\)\.map\(stripPageImage\)/, '整卷批阅数据包不下发多页图片并过滤软删除页')
  assert.match(teacherGetFn, /d\.is_deleted !== true/, '整卷批阅页面过滤软删除页')
  const reportGetFn = nextFn(API, 'handleReportPaperGet')
  assert.match(reportGetFn, /item\.pages = projectList\(livePageRows\)\.map\(stripPageImage\)/, '报告数据包不下发多页图片并过滤软删除页')
  assert.match(reportGetFn, /d\.is_deleted !== true/, '报告页过滤软删除页')
  const studentSubGet = nextFn(SERVER, 'actionSubmissionGet')
  assert.match(studentSubGet, /return d\.is_deleted !== true/, '学员 submission.get 同样过滤软删除页')
  // AI 初批页选中整卷汇总记录：按题输出切片清单（含裁切区域）而不是混在一起的父提交原图
  const gradeSrc = read('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')
  assert.match(gradeSrc, /function SlicePageThumb\(\{ page, label \}\)/, '提供整卷切片缩略图组件（按题裁切展示）')
  assert.match(gradeSrc, /function displaySubmissionItems\(items\)/, '整卷父提交与切片合并按 1 份展示')
  assert.match(gradeSrc, /getPaperSubmissionForTeacher\(paperRootId\)/, '读取整卷按题切片清单')
  assert.match(gradeSrc, /整卷提交切片（按题目）/, '按题输出整卷切片')
  assert.match(gradeSrc, /本题第 \$\{page\.page_no \|\| pageIndex \+ 1\} 页/, '切片标注本题第几页')
  assert.match(gradeSrc, /裁切 x\$\{Math\.round\(\(Number\(crop\.x\) \|\| 0\) \* 100\)\}%/, '切片显示裁切区域')
  assert.match(gradeSrc, /pageImageErrors\[page\.page_id\]/, '作答图片读取失败显示原因而不是永久加载中')
  assert.match(gradeSrc, /retryAnswerPageImage/, '读取失败可重试')
  const apiSubmissionGet = nextFn(API, 'handleSubmissionGet')
  assert.match(apiSubmissionGet, /paperSubmissionLib\.isPaperSubmissionData\(data\) \|\| asString\(data\.paper_submission_id, ''\)\.trim\(\) !== ''/, '整卷父提交/切分子提交（Event）的 submission.get 不下发图片')
  assert.match(apiSubmissionGet, /const livePages = asArray\(pages\)\.filter\(function \(row\) \{\s*const d = isPlainObject\(row && row\.data\) \? row\.data : \{\}\s*return d\.is_deleted !== true/, 'submission.get 过滤软删除页，避免点不开的死图')
  assert.match(read('src/pages/teacher/TeacherReview.jsx'), /loadPageImage\(pageId\)/, '审核工作台按页懒加载原图做批注叠加')
  assert.match(read('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx'), /loadPageImage\(p\.page_id\)/, 'AI 初批页按页懒加载作答图片预览与 OCR')

  // 前端：page.image 封装 + 缓存懒加载 + 各消费组件接入
  assert.match(CLIENT, /export const getPageImage = \(pageId\) =>/, '前端封装单页图片接口')
  assert.match(CLIENT, /callRaw\('page\.image', \{ page_id: pageId \|\| '' \}/, '调用 page.image 取单页图片')
  const pageImagesLib = read('src/features/imaging/pageImages.js')
  assert.match(pageImagesLib, /const imageCache = new Map\(\)/, '图片按页缓存')
  assert.match(pageImagesLib, /export function loadPageImage\(/, '提供单页图片加载函数')
  assert.match(pageImagesLib, /export function usePageImages\(pages\)/, '提供批量懒加载 hook')
  assert.match(pageImagesLib, /imageCache\.delete\(pageId\)/, '加载失败不缓存，允许重试')
  assert.match(STUDENT_SUBMIT, /usePageImages\(pageList\)/, '学员整卷草稿预览按页加载图片')
  assert.match(STUDENT_SUBMIT, /const pageSrc = pageImages\[pid\] \|\| page\.image_data \|\| ''/, '预览图优先使用懒加载图片')
  assert.match(STUDENT_SLICE, /usePageImages\(pages\)/, '学员题目切片按页加载图片')
  assert.match(STUDENT_SLICE, /const pageSrc = pageImages\[pageKey\] \|\| page\.image_data \|\| ''/, '切片展示使用懒加载图片')
  assert.match(TEACHER_PAPER, /const pageImages = usePageImages\(allPages\)/, '老师整卷批阅按页加载图片')
  assert.match(TEACHER_PAPER, /loadPageImage\(page\)/, 'OCR 前按需取单页图片（即使尚未加载完成）')
  assert.match(TEACHER_PAPER, /PAGE_IMAGE_LOAD_FAILED/, '图片加载失败明确报错，不把空图送 OCR')
  const reportsSrc = read('src/components/PaperReports.jsx') + '\n' + read('src/features/report/paperReportsView.jsx')
  assert.match(reportsSrc, /function ReportAnswerImage\(/, '报告图片懒加载子组件')
  assert.match(reportsSrc, /loadPageImage\(pageKey\)/, '报告按页加载图片')
  assert.match(read('src/pages/ReportView.jsx'), /loadPageImage\(pageId\)/, '报告页批注图片按页加载')
})

test('整卷提交在列表/下拉中按 1 份计：软删除旧草稿不出现、父提交与逐题切片合并展示', () => {
  // 老师端提交列表过滤软删除记录（重新切分/重新提交时作废的旧草稿子提交）
  const listFn = API.slice(API.indexOf('async function handleSubmissionList'), API.indexOf('async function handleSubmissionGet'))
  assert.match(listFn, /let filtered = rows\.filter\(function \(row\) \{[\s\S]{0,160}data\.is_deleted !== true/, '提交列表排除软删除记录')
  // AI 初批下拉：整卷父提交与逐题切片合并成 1 项；不再把切片当多份提交
  const gradePage = read('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')
  assert.match(gradePage, /function displaySubmissionItems\(items\)/, '提供提交展示合并函数')
  const displayFn = gradePage.slice(gradePage.indexOf('function displaySubmissionItems'), gradePage.indexOf('/** 该提交冻结的采分点版本键'))
  assert.match(displayFn, /if \(!item\.is_paper_submission && String\(item\.paper_submission_id \|\| ''\)\.trim\(\)\) return/, '整卷切分子提交不在下拉中单列')
  assert.match(displayFn, /paper_child_count: childCountByParent\[parentId\] \|\| 0/, '父提交汇总切片题数')
  assert.match(gradePage, /const submissionItems = displaySubmissionItems\(submissions\.items\)/, '页面用合并后的提交列表统计份数与选项')
  assert.match(gradePage, /整卷提交\$\{childCount \? `（\$\{childCount\} 题切片）` : ''\}/, '整卷提交标签标明切片题数')
  assert.match(gradePage, /const selectedIsPaperParent = Boolean\(selectedSubmission && selectedSubmission\.is_paper_submission\)/, '识别选中的整卷汇总记录')
  assert.match(gradePage, /这是整卷提交的汇总记录（不是单题提交）/, '选中整卷汇总记录时提示进入整卷批阅')
  assert.match(gradePage, /整卷提交不能在这里按单题运行 AI 初批/, '整卷汇总记录不提供单题 AI 初批按钮')
})
