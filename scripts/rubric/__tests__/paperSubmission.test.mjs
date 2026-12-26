import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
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

import {bundle, tree, fnSource, pageText } from './_helpers/source.mjs'
const SERVER = bundle(['functions/student-api/kernel.js', 'functions/student-api/actions.js', 'functions/student-api/server.js']) + '\n' + tree('functions/student-api/actions')
const API = bundle(['functions/api/index.js', 'functions/api/kernel.js', 'functions/api/handlers/report.js', 'functions/api/handlers/paper.js', 'functions/api/handlers/submission.js']) + '\n' + tree('functions/api/handlers/paper')
const CLIENT = read('src/lib/api.js')
const STUDENT_SUBMIT = read('src/pages/student/StudentPaperSubmit.jsx')
const STUDENT_DETAIL = read('src/pages/student/StudentPaperDetail.jsx')
const TEACHER_PAPER = read('src/pages/teacher/TeacherPaperReview.jsx')
const TEACHER_QUEUE = read('src/pages/teacher/TeacherQueue.jsx')
const REPORT_VIEW = read('src/pages/ReportView.jsx')
const PAPER_REPORTS = read('src/components/PaperReports.jsx') + '\n' + read('src/features/report/paperReportsView.jsx')
const GRADE_PAGE = pageText('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')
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

  // 一题多块（同一页同一题拆成多个 crop）应生成多个切片，不能去重/拒绝
  const multiSlice = paperLib.planPageSplits({
    pages: PAGES,
    splits: [
      { page_id: 'p1', question_id: 'q1', crop: { x: 0, y: 0, width: 0.8, height: 0.32 } },
      { page_id: 'p1', question_id: 'q1', crop: { x: 0, y: 0.66, width: 0.8, height: 0.3 } },
      { page_id: 'p2', question_id: 'q1' },
      { page_id: 'p3', question_id: 'q2' }
    ],
    question_ids: ['q1', 'q2']
  })
  assert.equal(multiSlice.ok, true, '同一页同一题允许拆出多个切片')
  assert.equal(multiSlice.total_assignments, 4, '同页两块的同一题生成两个切片 + 其它页')
  const q1Multi = multiSlice.groups.find((g) => g.question_id === 'q1')
  assert.deepEqual(q1Multi.pages.map((p) => p.page_id), ['p1', 'p1', 'p2'], '同页两块按出现顺序排在续页前')
  assert.equal(q1Multi.pages[0].crop.y, 0)
  assert.equal(q1Multi.pages[1].crop.y, 0.66)
  const q1Recompute = paperLib.planPageSplits({ pages: PAGES, splits: multiSlice.assignments, question_ids: ['q1', 'q2'] })
  assert.equal(q1Recompute.ok, true, '切分结果可原样重新校验（幂等）')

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
  const viewFn = fnSource('actionPaperSubmissionView', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(viewFn, /requireStudent\(payload\)/, '整卷视图必须校验学员 token')
  const createFn = fnSource('actionPaperSubmissionCreate', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(createFn, /requireStudent\(payload\)/)
  assert.match(createFn, /PAPER_NOT_FULLY_PUBLISHED/, '整卷未全部发布给班级时拒绝整份提交')

  const pageFn = fnSource('actionPaperSubmissionPageAdd', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(pageFn, /requireStudent\(payload\)/)
  assert.match(pageFn, /MAX_PAPER_PAGES/, '整卷页数上限')
  assert.match(pageFn, /parseImageDataUrl\(payload\.image_data\)/, '整卷图片必须校验格式与魔数')
  assert.match(pageFn, /paperQualityLib\.analyzeImageQuality\(parsedImage\.dataUrl\)/, '上传页面时校验清晰度/曝光/分辨率/空白')
  assert.match(pageFn, /IMAGE_QUALITY_REJECTED/, '质量不合格返回明确失败原因')
  assert.match(pageFn, /PAPER_PAGE_ROLE_SOURCE/, '上传页标记整卷原件')
  assert.match(pageFn, /paperParentResetSplitPatch/, '追加图片后重置旧切分')
  assert.match(pageFn, /discardPaperChildren/, '追加图片后旧子提交作废')

  const updateFn = fnSource('actionPaperSubmissionPageUpdate', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(updateFn, /requireStudent\(payload\)/, '旋转/裁剪更新必须校验学员 token')
  assert.match(updateFn, /PAPER_PAGE_ROLE_DERIVED/, '只允许修改整卷原件，不允许改派生切片')
  assert.match(updateFn, /parseImageDataUrl\(payload\.image_data\)/, '更新图片必须校验格式与魔数')
  assert.match(updateFn, /image_data: parsedImage\.dataUrl/, '写回旋转/裁剪后的图片')
  assert.match(updateFn, /PAPER_PAGE_ROLE_DERIVED|NOT_PAPER_SOURCE_PAGE/, '拒绝直接改切分派生页')
  assert.match(updateFn, /discardPaperChildren\(db, submissions, parentId\)/, '原图变化后旧切分作废')
  assert.match(updateFn, /paperParentResetSplitPatch\(parentData\)/, '重置父提交切分标记')
  assert.match(updateFn, /'page_updated'/, '记录图片更新事件')

  const removeFn = fnSource('actionPaperSubmissionPageRemove', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(removeFn, /requireStudent\(payload\)/)
  assert.match(removeFn, /is_deleted: true, deleted_at: at/, '删除原图为软删除')
  assert.match(removeFn, /page_no: nextNo, upload_seq: nextNo/, '删除后剩余页重排页序')
  assert.match(removeFn, /'page_removed'/, '记录删除页事件')
  assert.match(removeFn, /paperParentResetSplitPatch\(parentData\)/, '删除后重置旧切分')

  const splitFn = fnSource('actionPaperSubmissionSplit', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(splitFn, /planPageSplits\(/, '按题切分走纯逻辑校验（支持一图多题/按题裁切）')
  assert.match(splitFn, /loadPaperSourcePages\(db, pagesTable, parentId\)/, '切分只读整卷原件页')
  assert.match(splitFn, /applyPaperSplit\(/, '手动切分与自动提交共用落库函数')
  assert.match(splitFn, /autoOrientPaperPages\(db, pagesTable, events, ctx, pages, splits\)/, '兼容的手动切分端点仍在切分前自动转正')
  const applySplitFn = fnSource('applyPaperSplit', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(applySplitFn, /PAPER_PAGE_ROLE_DERIVED/, '切分生成派生的题目切分页')
  assert.match(applySplitFn, /source_page_id: entry\.page_id/, '派生页记录来源整卷页')
  assert.match(applySplitFn, /const splitCropOf = function \(crop, bounds\) \{[\s\S]{0,1200}padVisionCrop\(crop, 0\.035\)/, '派生切片落库前外扩 3.5% 包含作答框边框（带相邻题目边界 bounds）')
  assert.match(applySplitFn, /const extra = 0\.03/, '右/下额外再多扩 3% 余量')
  assert.match(applySplitFn, /crop: splitCropOf\(entry\.crop, padBounds\[entry\.order\]\)/, '派生页保存按题裁切区域（含边框余量，按相邻题边界夹紧）')
  assert.match(applySplitFn, /crop: splitCropOf\(item\.crop, padBounds\[index\]\)/, '父提交保存页面归属（同样带边框余量，按相邻题边界夹紧）')
  assert.match(applySplitFn, /paperAutoAssignLib\.neighbourPadBounds\(plan\.assignments, 0\.003\)/, '按同页相邻题目的 crop 计算外扩边界')
  assert.match(applySplitFn, /paper_submission_id: parentId/, '派生页保留父提交归属')
  assert.match(applySplitFn, /paperSubmissionLib\.PAPER_CHILD_MODE/, '生成逐题切分子提交')
  assert.match(applySplitFn, /discardPaperChildren\(db, submissions, parentId\)/, '重建切分前作废旧子提交')
  // 提交（v0.1.185 起）：只把图片写库并把父提交置为待初批，立即返回成功；识别/切图由后台处理
  const submitFn = fnSource('actionPaperSubmissionSubmit', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(submitFn, /requireStudent\(payload\)/)
  assert.match(submitFn, /state: 'queued_initial'/, '提交把父提交置为待初批')
  assert.match(submitFn, /auto_processing: \{[\s\S]{0,200}status: 'queued'/, '提交通过质量检查后进入后台处理队列')
  assert.match(submitFn, /page_count: pages\.length/, '提交时记录页数')
  assert.match(submitFn, /processing: 'queued'/, '提交立即返回成功与入队状态')
  assert.match(submitFn, /triggerPaperQueueWorker\(\)/, '提交写库成功后触发后台队列处理（学员端不参与）')
  assert.match(submitFn, /paperQualityLib\.analyzeImageQuality\(String\(qpd\.image_data \|\| ''\)\)/, '提交前再次逐页做质量检查（清晰度等）')
  assert.ok(!/autoAnalyzePaperPages|callVisionJson|rotateAndTrimJpegDataUrl|applyPaperSplit\(/.test(submitFn), '提交接口不调用视觉模型、不切图（后台队列处理）')
  // 后台收尾（finalize）：全部页面识别完成后按题切分，子提交直接进入待初批
  const finalizeFn = fnSource('actionPaperSubmissionFinalize', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(finalizeFn, /requireStudent\(payload\)/)
  assert.match(finalizeFn, /split_done === true/, '已切分过的记录幂等返回')
  assert.match(finalizeFn, /storedModelResults/, '读取各页已固化的视觉识别结果')
  assert.match(finalizeFn, /orientation_checked === true/, '核对每页已完成方向检测与转正')
  assert.match(finalizeFn, /auto_assign_checked === true/, '核对每页已完成题目归属识别')
  assert.match(finalizeFn, /AUTO_ANALYZE_NOT_READY/, '页面未全部识别完成时明确返回待重试')
  assert.match(finalizeFn, /planAutoAssignments\(\{[\s\S]{0,400}storedModelResults/, '按全部原图统一做题目归属（仅采用模型结果）')
  assert.match(finalizeFn, /collective\.missingPages > 0/, '模型未识别出题目的页不切分，不做页序兜底')
  assert.match(finalizeFn, /collective\.uncoveredQuestionIds\.length > 0/, '有题目未被模型覆盖时明确报错')
  assert.match(finalizeFn, /AUTO_ASSIGN_INCOMPLETE/, '识别不全返回明确错误码')
  assert.match(finalizeFn, /applyPaperSplit\(/, '切分结果落到逐题子提交')
  assert.match(finalizeFn, /childState: 'queued_initial'/, '子提交直接进入待初批')
  assert.match(finalizeFn, /auto_processing: autoReport/, '后台处理结果写回父提交')
  assert.match(SERVER, /'paper\.submission\.finalize': \{ handler: actionPaperSubmissionFinalize, anonymous: false \}/, '注册后台切分收尾接口')
  const processErrFn = fnSource('actionPaperSubmissionProcessError', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(processErrFn, /requireStudent\(payload\)/, '记录后台处理失败也校验学员 token')
  assert.match(processErrFn, /status: 'failed'/, '后台处理失败原因写入记录')
  assert.match(SERVER, /'paper\.submission\.processError': \{ handler: actionPaperSubmissionProcessError, anonymous: false \}/, '注册后台处理失败记录接口')
  assert.match(applySplitFn, /readyState === 'queued_initial'/, '后台切分的子提交直接以待初批创建')
  assert.match(SERVER, /'paper\.submission\.checkImage': \{ handler: actionPaperSubmissionCheckImage, anonymous: false \}/, '注册提交前图片质量检查接口')
  const checkFn = fnSource('actionPaperSubmissionCheckImage', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(checkFn, /requireStudent\(payload\)/, '质量检查接口校验学员 token')
  assert.match(checkFn, /paperQualityLib\.analyzeImageQuality\(parsed\.dataUrl\)/, '质量检查由服务端解码像素判断')
  assert.match(checkFn, /quality\.reasons/, '返回质量失败明细')
  assert.match(SERVER, /'paper\.submission\.autoPage': \{ handler: actionPaperSubmissionAutoPage, anonymous: false \}/, '兼容的逐页预处理接口仍保留')
  const autoPageFn = fnSource('actionPaperSubmissionAutoPage', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(autoPageFn, /autoAnalyzePaperPages\(db, pagesTable, events, ctx, info, \[target\], \{ allowVision: true \}\)/, '逐页预处理每次只处理一页（含视觉模型）')
  assert.match(autoPageFn, /requireStudent\(payload\)/, '逐页预处理校验学员 token')
  assert.match(autoPageFn, /autoPageState !== 'draft' && autoPageState !== 'queued_initial'/, '草稿与已提交待处理记录才允许逐页预处理')
  assert.match(autoPageFn, /parentData\.split_done === true/, '已切分完成的记录不再重复识别')
  assert.match(applySplitFn, /image_data: '',\s*has_image: true/, '派生切片不复制原图 base64（按 source_page_id 回读）')
  assert.match(read('src/lib/api.js'), /export const autoProcessPaperPage = \(paperSubmissionId, pageId\) =>[\s\S]{0,200}'paper\.submission\.autoPage'/, '前端封装逐页自动预处理')
  assert.match(read('src/lib/api.js'), /export const removePaperSubmission = \(paperSubmissionId\) =>[\s\S]{0,180}'paper\.submission\.remove'/, '前端封装删除整卷提交记录')
  assert.match(SERVER, /'paper\.submission\.remove': \{ handler: actionPaperSubmissionRemove, anonymous: false \}/, '学员删除整卷提交记录路由')
  assert.match(SERVER, /async function actionPaperSubmissionRemove\(payload\)/, '学员删除整卷提交记录实现')
  const removePaperFn = fnSource('actionPaperSubmissionRemove', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(removePaperFn, /requireStudent\(payload\)/, '删除整卷提交校验学员 token')
  assert.match(removePaperFn, /String\(data\.student_uid \|\| ''\) !== ctx\.uid/, '只能删除自己的提交')
  assert.match(removePaperFn, /STUDENT_REMOVABLE_STATES/, '仅允许删除未终审/未出报告的提交')
  assert.match(removePaperFn, /SUBMISSION_LOCKED/, '已终审/报告阶段拒绝删除')
  assert.match(removePaperFn, /is_deleted: true, deleted_at: at/, '软删除父提交/子提交/图片页')
  assert.match(SERVER, /records: records/, '整卷提交视图返回提交记录列表')
  assert.ok(!/processing_status:|processing_error:/.test(SERVER), '学员端记录不下发后台处理状态/失败原因（只通知老师与管理员）')
  assert.ok(!/后台处理中…|后台处理失败|重试后台处理/.test(STUDENT_DETAIL), '学员试卷详情不提示后台处理失败')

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
  const getFn = fnSource('handlePaperSubmissionGet', ['functions/api/handlers/paper'])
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
  assert.ok(!/import StudentPaperSlice|import StudentAnswerBox/.test(STUDENT_DETAIL), '学员端不再显示逐题作答/切片组件')
  assert.ok(!/<StudentPaperSlice|<StudentAnswerBox/.test(STUDENT_DETAIL), '题目卡片只展示题目，不内嵌逐题作答区')
  assert.match(STUDENT_DETAIL, /getPaperSubmissionView\(paperKey\)/, '加载整卷提交视图（含提交记录）')
  assert.match(STUDENT_DETAIL, /<StudentPaperSubmit[\s\S]{0,200}view=\{paperView\.data\}/, '整份提交面板传入整卷视图')
  assert.match(STUDENT_DETAIL, /removePaperSubmission\(submissionId\)/, '提交记录支持删除（调用 paper.submission.remove）')
  assert.match(STUDENT_DETAIL, /paperView\.data\.records/, '提交记录列表读取 records')
  assert.match(STUDENT_DETAIL, /提交记录/, '页面展示提交记录区块')
  assert.match(STUDENT_DETAIL, /Popconfirm/, '删除提交记录前二次确认')

  assert.match(STUDENT_SUBMIT, /上传整卷作答图片（可多选）/, '整份提交上传按钮')
  assert.match(STUDENT_SUBMIT, /compressAnswerImage\(file\)/, '上传前在浏览器压缩整卷图片')
  assert.match(STUDENT_SUBMIT, /整份提交说明/, '说明收进 InfoTip')
  assert.match(STUDENT_SUBMIT, /未提交前只缓存在本页浏览器，不会写入数据库/, '明确提示未提交前只缓存浏览器')
  assert.match(STUDENT_SUBMIT, /sessionStorage/, '图片缓存走浏览器 sessionStorage（尽力持久化）')
  // 选择图片阶段只在浏览器本地缓存，不得写库
  const uploadFn = STUDENT_SUBMIT.slice(STUDENT_SUBMIT.indexOf('const handleUploadFiles'), STUDENT_SUBMIT.indexOf('function handleRemoveLocal'))
  assert.ok(uploadFn.length > 0, '上传处理函数存在')
  assert.match(uploadFn, /setLocalPages\(next\)/, '选择图片后只更新本地缓存')
  assert.ok(!/createPaperSubmission|addPaperSubmissionPage|autoProcessPaperPage|submitPaperSubmission/.test(uploadFn), '选择图片阶段不写数据库')
  // 点击「提交整卷」：先逐页做清晰度等质量检查（不写库），通过后才写库提交；后台处理与学员端无关
  const submitFn = STUDENT_SUBMIT.slice(STUDENT_SUBMIT.indexOf('async function handleSubmitPaper'), STUDENT_SUBMIT.indexOf('\n  return ('))
  // 质检已并入服务端：page.add 写入前逐页判定（不合格返回「第 N 页：原因」），submit 读 page_quality 缓存复核；
  // 前端不再单独发 checkImage 往返（同一张图只解码一次）
  assert.ok(!/checkPaperImageQuality\(/.test(submitFn), '前端不再在提交前单独调用 checkImage')
  assert.ok(!/正在检查第/.test(submitFn), '不再有前端逐页检查提示')
  assert.match(submitFn, /addPaperSubmissionPage\(parentId, \{/, '逐页写入图片（page.add 内含服务端质检）')
  assert.match(submitFn, /createPaperSubmission\(paperKey\)/, '创建整卷提交')
  assert.match(submitFn, /submitPaperSubmission\(\s*parentId,/, '提交整卷（服务端二次复核）')
  assert.match(submitFn, /整卷已提交成功/, '写库成功即提示提交成功')
  assert.match(submitFn, /addPaperSubmissionPage\(parentId, \{/, '通过后逐页写入图片')
  assert.match(submitFn, /submitPaperSubmission\(\s*parentId,/, '把图片与提交记录写入数据库')
  assert.ok(!/autoProcessPaperPage|finalizePaperSubmission|processSubmittedPaper|tickPaperSubmission|retryPaperBackground/.test(submitFn), '学员提交不触发也不轮询后台处理')
  assert.match(submitFn, /整卷已提交成功/, '写库成功即提示提交成功')
  assert.match(submitFn, /无需停留本页/, '提示学员无需停留')
  assert.match(submitFn, /removePaperSubmission\(parentId\)/, '写库中途失败时清理本次创建的记录')
  assert.match(STUDENT_SUBMIT, /import \{\s*addPaperSubmissionPage,\s*createPaperSubmission,\s*removePaperSubmission,\s*submitPaperSubmission\s*\} from '\.\.\/\.\.\/lib\/api\.js'/, '学员面板只引入上传/提交接口（质检由服务端负责）')
  assert.ok(!/paperProcessing|processSubmittedPaper|isRecordProcessing|canRetryRecord/.test(STUDENT_SUBMIT), '学员面板不再牵扯后台处理')
  assert.ok(!/paperProcessing|processSubmittedPaper|isRecordProcessing|canRetryRecord|retryPaperProcessing/.test(STUDENT_DETAIL), '学员试卷详情不再牵扯后台处理')
  assert.ok(!/paperProcessing/.test(read('src/lib/api.js')), '前端接口层不再提供学员侧后台处理轮询/重试')
  assert.match(STUDENT_DETAIL, /records/, '提交记录正常展示')
  assert.match(CLIENT, /export const checkPaperImageQuality = \(imageData\) =>[\s\S]{0,200}'paper\.submission\.checkImage'/, '前端封装图片质量检查接口')
  assert.ok(!/tickPaperSubmission|retryPaperBackground/.test(CLIENT), '前端不再封装学员侧后台处理推进/重试接口')
  assert.ok(!/tickPaperSubmission|retryPaperBackground/.test(STUDENT_DETAIL + STUDENT_SUBMIT), '学员界面不再轮询/重试后台处理')
  // 服务端后台队列：独立于学员端，按列表并发处理
  const bgSrc = fnSource('runPaperBackgroundProcessing', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(bgSrc, /const batch = pendingPages\.slice\(0, PAPER_BG_PAGE_CONCURRENCY\)/, '单份整卷每批最多并发 3 页')
  assert.match(bgSrc, /autoAnalyzePaperPages\(db, pagesTable, events, ctx, info, \[page\], \{\s*allowVision: true\s*\}\)/, '服务端逐页调用视觉模型识别方向与题目')
  assert.match(bgSrc, /planAutoAssignments\(\{/, '全部页面就绪后统一做题目归属')
  assert.match(bgSrc, /applyPaperSplit\(/, '归属校验通过后按题切分')
  assert.match(bgSrc, /auto\.status = 'done'/, '完成后写回 done 状态')
  assert.match(bgSrc, /auto\.lease = \{ token: token, at: new Date\(\)\.toISOString\(\) \}/, '处理期间持有租约，避免并发重复处理')
  assert.match(SERVER, /const PAPER_QUEUE_JOB_CONCURRENCY = 4/, '后台队列任务并发上限（并发 A：4 份整卷同时处理）')
  assert.match(bgSrc, /auto\.lease\.at = new Date\(\)\.toISOString\(\)/, '并发 A：每批开始前刷新租约 lease.at（防止长批 45s TTL 过期被抢）')
  assert.match(SERVER, /const PAPER_BG_PAGE_CONCURRENCY = 3/, '单份整卷页面并发上限（并发 B：3 页）')
  assert.match(SERVER, /async function listPaperQueueCandidates\(limit\)/, '扫描后台队列待处理整卷列表')
  assert.match(SERVER, /async function runPaperQueueWorker\(options\)/, '后台队列 worker 按列表处理')
  assert.match(SERVER, /const ids = candidates[\s\S]{0,220}\.slice\(0, PAPER_QUEUE_JOB_CONCURRENCY\)/, '每轮最多领取并发上限数量的整卷任务')
  assert.match(SERVER, /function triggerPaperQueueWorker\(options\)/, '提交/内部触发后台队列 worker（节流）')
  assert.match(SERVER, /PAPER_QUEUE_BUDGET_MS = 25000/, '单次队列处理有时间预算，到点让出续跑')
  assert.match(SERVER, /function schedulePaperQueueContinuation\(delayMs\)/, '还有待处理任务/失败待重试时安排续跑')
  assert.match(SERVER, /opts\.resetAttempts === true/, '手动重试（内部）可重置失败次数')
  // 重试必须真正重新识别：清空旧题目归属结果（保留已转正/去边图片与方向记录），否则旧 map 会让重试必然再次失败
  assert.match(SERVER, /async function paperBgResetAssignments\(db, pagesTable, pages, options\)/, '提供重置题目归属结果的后台函数')
  assert.match(SERVER, /auto_assign_checked: false,[\s\S]{0,160}auto_assign_source: '',[\s\S]{0,120}auto_question_map: \[\]/, '重置归属标记与旧识别 map，但不改图片/方向记录')
  const bgRunSrc = fnSource('runPaperBackgroundProcessing', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(bgRunSrc, /if \(opts\.resplit === true\) \{[\s\S]{0,160}paperBgResetAssignments\(db, pagesTable, pages, \{ resetOrientation: true \}\)/, '显式重新切分才重置全部页方向并重新判断')
  assert.match(bgRunSrc, /\(opts\.resetAttempts === true \|\| opts\.resetAssignments === true\) &&[\s\S]{0,80}pendingPages\.length === 0[\s\S]{0,160}paperBgResetAssignments\(db, pagesTable, pages, \{ resetOrientation: false \}\)/, '失败重试只在所有页已识别（失败在最终归属/切分阶段）时清空归属，保留已转正方向')
  assert.match(bgRunSrc, /if \(processingDeadline && Date\.now\(\) >= processingDeadline\) break/, '到预算不再开始新一批页面，避免单次调用超过函数时限')
  assert.match(bgRunSrc, /const rawMessage = String\(errResult\.message \|\| '后台识别失败'\)[\s\S]{0,160}rawMessage\.indexOf\('第 ' \+ pageNo \+ ' 页'\) === 0 \? rawMessage : '第 ' \+ pageNo \+ ' 页：' \+ rawMessage/, '失败页码前缀不重复')
  assert.match(read('shared/backend/imaging/paperOrientation.js'), /const ORIENTATION_VISION_TIMEOUT_MS = 15000/, '方向检测超时 12s（适配较慢视觉模型仍可返回）')
  assert.match(read('shared/backend/imaging/paperAutoAssign.js'), /const AUTO_ASSIGN_VISION_TIMEOUT_MS = 12000/, '题目归属超时 10s')
  assert.match(SERVER, /requestOrientationFromVision\(runtime, processed\.dataUrl, 5000\)/, '方向复核单独 5s 超时，失败不阻断主流程')
  assert.match(API, /const clientBudget = Math\.min\(52000, budget \+ 33000\)/, '内部调用等待覆盖单页最坏 27s 处理并限制在函数时限内')
  assert.match(API, /if \(remaining <= 1500\) break/, '多来源重试不超整体预算')
  assert.match(SERVER, /if \(result && result\.ok === true && result\.done !== true && Number\(result\.pending\) > 0\) \{[\s\S]{0,120}triggerPaperQueueWorker\(\)/, '到预算仍有待处理页时交给后台队列续跑')
  assert.match(read('src/lib/api.js'), /retryPaperProcessingIssue[\s\S]{0,200}timeoutMs: 48000/, '重试接口前端等待覆盖一页最坏处理时长')
  assert.match(read('src/lib/api.js'), /getPaperSubmissionForTeacher[\s\S]{0,160}timeoutMs: 48000/, '整卷批阅读取前端等待覆盖内部推进时长')
  assert.match(bgRunSrc, /const uncoveredNames = uncoveredQuestionIds\.map/, '未覆盖题目记下题号（uncovered_question_nos）')
  assert.match(bgRunSrc, /auto\.uncovered_question_ids = uncoveredQuestionIds[\s\S]{0,120}auto\.uncovered_question_nos = uncoveredNames/, '未识别到作答区域的题号写回 auto_processing 供页面提示')
  assert.ok(!/后台未识别到部分题目的作答区域（' \+ collective\.uncoveredQuestionIds\.length[\s\S]{0,200}paperBgMarkFailed/.test(bgRunSrc), '个别题未识别到作答区域不再让整卷失败卡住（先按已识别题目切分并提示）')
  // 未覆盖题目的自动补救：只把缺失题目发给模型逐页补找，合并新切片后重算覆盖，不必等用户再次点击重试
  assert.match(SERVER, /async function paperBgSupplementUncovered\(db, pagesTable, info, pages, uncoveredIds, runtime, guard\)/, '提供未覆盖题目补救识别函数（带续租/预算守卫 guard）')
  // 补救逐页调用视觉模型（单页最长 12s × 多页）：每次调用前续租并检查预算，
  // 避免补救超过租约 45s 被别的轮询实例重复接管（表现为「已识别 5/5 但一直不出切片」）
  assert.match(SERVER, /if \(guard && typeof guard\.touch === 'function'\) \{[\s\S]{0,160}await guard\.touch\(\)/, '补救调用模型前续租')
  assert.match(SERVER, /touch: function \(\) \{[\s\S]{0,220}auto\.lease\.at = new Date\(\)\.toISOString\(\)/, '补救续租刷新 lease.at')
  assert.match(API, /callStudentPaperInternal\(action, Object\.assign\(\{ background: true \}, payload \|\| \{\}\), signMessage, 28000\)/, 'background 触发给足单次后台处理预算（回执立即返回，不增加请求等待）')
  assert.match(SERVER, /missingIds\[String\(q\.question_id \|\| ''\)\]/, '补救只取尚未覆盖的题目')
  assert.match(SERVER, /requestAutoAnalyzeFromVision\(runtime, dataUrl, allPublished\)/, '补救改用完整题目清单重新识别（不给子集题单，避免每页都被判包含缺失题）')
  assert.match(SERVER, /if \(!isEssayLike\(q\) && list\.length > 1\) \{/, '非作文类缺失题多页候选只取一个来源页')
  assert.match(SERVER, /paperAutoAssignLib\.matchQuestionLabel\(String\(raw\.label \|\| ''\)\.trim\(\), allPublished\)/, '补救结果用完整题目清单匹配标签')
  assert.match(SERVER, /if \(!qid \|\| !missingIds\[qid\]\) continue/, '再只接受属于缺失题目的结果（避免子集序号误映射）')
  assert.match(SERVER, /grouped\[qid\]\.crops\.push\(raw\.crop\)/, '补救候选按题收集原始 crop')
  assert.match(SERVER, /const key = qid \+ '\|' \+ cropKey\(crop\)/, '补救合并仅新增，不与已有切片重复')
  assert.match(SERVER, /const isEssayLike = function \(q\)/, '作文类题目才允许多页补救')
  assert.match(SERVER, /auto_question_map: prevMap,[\s\S]{0,120}auto_assign_checked: true/, '补救结果写回页面识别 map')
  assert.match(SERVER, /paperBgSupplementUncovered\([\s\S]{0,220}collective\.uncoveredQuestionIds,[\s\S]{0,120}runtime/, '未覆盖题目时自动执行补救识别')
  assert.match(SERVER, /collective = paperAutoAssignLib\.planAutoAssignments\(\{[\s\S]{0,400}modelResults: rebuilt/, '补救后重算覆盖结果')
  assert.match(SERVER, /Date\.now\(\) - startedAt < budgetMs \* 0\.5/, '补救识别受处理预算约束（时间不足则留给下次重试）')
  assert.ok(!/后台未识别到部分题目的作答区域（' \+ collective\.uncoveredQuestionIds\.length/.test(bgRunSrc), '不再用「后台未识别到部分题目…」让整卷失败')
  assert.match(bgRunSrc, /new Error\(uncoveredQuestionIds\.length \+ ' 题未识别到作答区域（' \+ uncoveredNames\.join\('、'\)/, '日志里记录未识别题号便于排查')
  const manualResetMatches = bgRunSrc.match(/paperBgResetAssignments\(db, pagesTable, pages, \{ resetOrientation: true \}\)/g) || []
  assert.ok(manualResetMatches.length >= 1, '手动重新切分会清空旧方向/归属结果以便重新识别')
  assert.ok(!/paperBgResetAssignments\(db, pagesTable, pages\)\s*\n\s*await paperBgMarkFailed/.test(bgRunSrc), '未识别到个别题目时不再清空全部识别结果并判整卷失败（其余题目先切分，题号由页面提示）')
  const resetFn = fnSource('paperBgResetAssignments', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(resetFn, /const resetOrientation = opts\.resetOrientation === true/, '重置按需重判方向（手动重试开启）')
  assert.match(resetFn, /if \(resetOrientation\) \{[\s\S]{0,200}orientation_checked = false/, '手动重试同时重置方向检测记录')
  assert.ok(!/image_data/.test(resetFn), '重置不改图片数据')
  assert.match(SERVER, /if \(status === 'failed'\) \{[\s\S]{0,160}PAPER_MAX_ATTEMPTS/, '失败重试达到上限后不再自动重跑')
  assert.ok(!/resumePendingPaperProcessing|actionPaperSubmissionTick|actionPaperSubmissionRetryBackground/.test(SERVER), '学员侧后台推进/重试接口已移除')
  assert.ok(!/resumePendingPaperProcessing\(2\)/.test(SERVER), '学员读取整卷视图不触发后台处理')
  assert.match(SERVER, /'paper\.processing\.kick': \{ handler: actionPaperProcessingKick, anonymous: true \}/, '注册内部推进接口（HMAC 签名）')
  assert.match(SERVER, /'paper\.processing\.queue': \{ handler: actionPaperProcessingQueue, anonymous: true \}/, '注册内部队列推进接口（HMAC 签名）')
  const kickFn = fnSource('paperInternalSecret', ['functions/student-api/actions', 'functions/student-api']) + '\n' + fnSource('paperInternalSign', ['functions/student-api/actions', 'functions/student-api']) + '\n' + fnSource('paperInternalVerify', ['functions/student-api/actions', 'functions/student-api']) + '\n' + fnSource('actionPaperProcessingKick', ['functions/student-api/actions', 'functions/student-api']) + '\n' + fnSource('actionPaperProcessingQueue', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(kickFn, /OPEN_SES_APP_SECRET/, '内部通道用应用密钥做签名')
  assert.match(kickFn, /createHmac\('sha256'/, '内部通道用 HMAC 签名校验')
  assert.match(kickFn, /timingSafeEqual/, '签名比较用常量时间比较')
  assert.match(kickFn, /paperInternalVerify\('queue', ts, sig\)/, '队列通道校验 queue 签名')
  assert.match(kickFn, /runPaperQueueWorker\(\{ budgetMs: waitMs \}\)/, '队列通道按预算运行后台队列 worker')
  assert.match(SERVER, /function kickPaperProcessing|triggerPaperQueueWorker\(\)\n\n  return ok\(\{/, '提交写库成功后触发后台队列 worker')
  // 老师/管理员侧：查看整卷提交触发单份处理；列表加载触发后台队列
  const apiPaper = read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
  assert.match(apiPaper, /async function kickStudentPaperProcessing\(parentId, waitMs\)/, 'api 侧提供单份内部推进调用')
  assert.match(apiPaper, /globalThis\.crypto\.subtle/, '用 WebCrypto 计算 HMAC（不直接 require）')
  assert.match(apiPaper, /callStudentPaperInternal\('paper\.processing\.kick', \{ paper_submission_id: id \}, id, waitMs\)/, '调用 student-api 单份内部推进通道')
  assert.match(apiPaper, /String\(parentData\.state \|\| ''\) === 'queued_initial'[\s\S]{0,120}parentData\.split_done !== true/, '整卷未切分时由教师查看动作触发推进')
  assert.match(apiPaper, /async function kickStudentPaperQueue\(waitMs\)/, 'api 侧提供后台队列触发调用')
  const apiSubmission = read('functions/api/handlers/submission.js')
  assert.match(apiSubmission, /async function kickStudentPaperQueueFromList\(waitMs\)/, '列表接口提供后台队列触发')
  assert.match(apiSubmission, /action: 'paper\.processing\.queue'/, '列表触发 student-api 后台队列通道')
  assert.match(apiSubmission, /hasPendingPaper[\s\S]{0,220}kickStudentPaperQueueFromList\(8000\)/, '列表存在待处理整卷时推进后台队列一段')
  const aiGrade = pageText('src/pages/AiGradePage.jsx')
  assert.match(aiGrade, /const paperBundlePending = Boolean\(/, '教师端识别整卷后台处理中状态')
  assert.match(aiGrade, /paperBundle\.data\.parent\.split_done !== true/, '未切分时持续轮询切片清单')
  assert.match(aiGrade, /getPaperSubmissionForTeacher\(paperRootId\)[\s\S]{0,300}schedule\(\)/, '轮询间隔后再次读取切片清单')
  assert.match(STUDENT_SUBMIT, /handleRemoveLocal/, '未提交前可在本地删除误选页')
  assert.ok(!/removePaperSubmissionPage/.test(STUDENT_SUBMIT), '未提交前删除页不调用服务端删除接口')
  assert.match(STUDENT_SUBMIT, /提交整卷/, '提供提交整卷按钮')
  assert.ok(!/按页序自动归类|按尺寸兜底|按横竖尺寸/.test(STUDENT_SUBMIT), '学员端不再出现尺寸猜测/页序兜底提示')
  assert.match(STUDENT_SUBMIT, /识别失败/, '识别失败会明确提示')

  // 学员端不再出现旋转、裁剪去水印、选所属题目、保存切分等操作与组件
  assert.ok(!/CroppedAnswerImage|Slider|Select\b|transformAnswerImage|compressAnswerImage\(file, \{ rotate/.test(STUDENT_SUBMIT), '学员端不出现裁剪/旋转/选题目控件')
  assert.ok(!/handleRotate|handleApplyTrim|handleSaveSplit|handleQuestionSelect|handleCropTrimChange|openTrimPanel/.test(STUDENT_SUBMIT), '学员端不出现手动旋转/裁剪/切分处理函数')
  assert.ok(!/裁剪去水印|左转|右转|倒转|选择所属题目|保存按题切分|splitPaperSubmission|updatePaperSubmissionPage/.test(STUDENT_SUBMIT), '学员端不要求手动处理方向、水印或题目归属')
  assert.ok(!/recognizeAnswerImages|ocrRecognize/.test(STUDENT_SUBMIT), '学员端只传图，OCR 由老师点击触发')
  assert.ok(!/<(button|input|select|textarea)\b/.test(STUDENT_SUBMIT), '只用 antd 组件')
})

test('老师端整卷批阅界面：按本题区域裁切后 OCR、逐题初批/终审、全部确认后整卷报告', () => {
  assert.match(APP, /const TeacherPaperReview = lazyPage\(\(\) => import\('\.\/pages\/teacher\/TeacherPaperReview\.jsx'\)\)/, '注册整卷批阅页（按路由懒加载）')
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

test('整卷切分前自动方向判断：仅采用视觉模型结果（无尺寸兜底）、像素旋转、裁切坐标同步换算、提交前必须检测完成', () => {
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

  // 旋转判定只接受视觉模型结果：置信度足够才采用；没有模型/置信度不足返回 null（不做尺寸猜测）
  assert.deepEqual(
    orientation.pickRotationDecision({ vision: { rotate: 270, confidence: 0.9, reason: '倒置侧拍' } }),
    { rotate: 270, source: 'vision', confidence: 0.9, uncertain: false, reason: '倒置侧拍' }
  )
  assert.equal(orientation.pickRotationDecision({ vision: { rotate: 90, confidence: 0.2 } }), null, '置信度不足不做猜测')
  assert.equal(orientation.pickRotationDecision({ vision: null }), null, '没有模型结果不做尺寸猜测')
  assert.equal(orientation.rotationFromDimensions, undefined, '尺寸兜底函数已删除')
  assert.equal(orientation.LANDSCAPE_RATIO_THRESHOLD, undefined, '横竖比例阈值已删除')
  assert.equal(typeof orientation.rotateAndTrimJpegDataUrl, 'function', '保留旋转+去边实现')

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

test('整卷自动处理：可选去除边缘留白/桌面 + 旋转后裁切坐标换算 + 视觉提示词要求原图坐标', () => {
  const orientation = require('../../../functions/student-api/lib/shared/backend/imaging/paperOrientation.js')
  const autoAssign = require('../../../functions/student-api/lib/shared/backend/imaging/paperAutoAssign.js')
  const orientationLibSrc = read('shared/backend/imaging/paperOrientation.js')
  const autoAssignPrompt = require('../../../functions/student-api/lib/shared/backend/imaging/paperAutoAssign.js').buildAutoAssignPrompt([{ question_id: 'q1', question_no: '第二题', title: '提出对策' }])

  // 1) 合成 100x80：白底，中央深色作答区 x10..90 y8..72；四边各 8~10px 可裁
  const w = 100
  const h = 80
  const rgba = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i += 1) {
    rgba[i * 4] = 240
    rgba[i * 4 + 1] = 240
    rgba[i * 4 + 2] = 240
    rgba[i * 4 + 3] = 255
  }
  for (let y = 8; y < 72; y += 1) {
    for (let x = 10; x < 90; x += 1) {
      const i = (y * w + x) * 4
      rgba[i] = 30
      rgba[i + 1] = 30
      rgba[i + 2] = 30
      rgba[i + 3] = 255
    }
  }
  assert.deepEqual(orientation.computeContentTrim(rgba, w, h), { left: 0, top: 0, right: 0, bottom: 0 }, '默认不自动裁页面边缘（避免切掉正文与作答框边框）')
  assert.deepEqual(orientation.computeContentTrim(rgba, w, h, { maxTrimRatio: 0.12 }), { left: 10, top: 8, right: 10, bottom: 8 }, '显式开启裁边时只裁掉空白留白')
  // 满幅内容（每个像素都不同）没有可裁留白：不裁
  const busy = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4
      const dark = (x + y) % 2 === 0
      busy[i] = dark ? 30 : 240
      busy[i + 1] = dark ? 30 : 240
      busy[i + 2] = dark ? 30 : 240
      busy[i + 3] = 255
    }
  }
  assert.deepEqual(orientation.computeContentTrim(busy, w, h, { maxTrimRatio: 0.12 }), { left: 0, top: 0, right: 0, bottom: 0 })
  // 单边裁边不超过 maxTrimRatio（默认 12%），且内容区至少保留 minContentRatio（默认 55%）
  const capped = orientation.computeContentTrim(rgba, w, h, { maxTrimRatio: 0.05 })
  assert.ok(capped.left <= Math.floor(w * 0.05) && capped.top <= Math.floor(h * 0.05), '裁边受 maxTrimRatio 限制')
  const wide = new Uint8Array(200 * 20 * 4)
  for (let y = 0; y < 20; y += 1) {
    for (let x = 160; x < 200; x += 1) {
      const i = (y * 200 + x) * 4
      wide[i] = 20
      wide[i + 1] = 20
      wide[i + 2] = 20
      wide[i + 3] = 255
    }
  }
  const limited = orientation.computeContentTrim(wide, 200, 20, { maxTrimRatio: 0.12 })
  assert.ok(limited.left <= Math.floor(200 * 0.12), '单边裁边不超过 12%')
  assert.ok(200 - limited.left - limited.right >= Math.floor(200 * 0.55), '内容区至少保留 55%')

  // 2) 裁切坐标换算：原图上半 → 顺时针 90° 后为右半；再扣掉旋转后图片的四边裁边
  assert.deepEqual(
    orientation.rebaseCropAfterTrimAndRotation({ x: 0, y: 0, width: 1, height: 0.5 }, 90, 80, 100, { left: 2, top: 4, right: 2, bottom: 4 }),
    { x: 0.5, y: 0, width: 0.5, height: 1 }
  )
  assert.equal(
    orientation.rebaseCropAfterTrimAndRotation(null, 90, 80, 100, { left: 2, top: 4, right: 2, bottom: 4 }),
    null
  )
  const shifted = orientation.rebaseCropAfterTrimAndRotation(
    { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
    90,
    80,
    100,
    { left: 8, top: 10, right: 8, bottom: 10 }
  )
  assert.ok(
    shifted.x >= 0 &&
      shifted.y >= 0 &&
      shifted.x + shifted.width <= 1.0001 &&
      shifted.y + shifted.height <= 1.0001,
    '换算后仍在 0~1 内'
  )

  // 3) JPEG 旋转移库 + 自动去边：旋转 0 裁到内容区，旋转 90 后宽高互换并同样去边
  const jpeg = require('jpeg-js')
  const encoded = jpeg.encode({ data: Buffer.from(rgba), width: w, height: h }, 90)
  const sourceUrl = 'data:image/jpeg;base64,' + Buffer.from(encoded.data).toString('base64')
  const plain = orientation.rotateAndTrimJpegDataUrl(sourceUrl, 0)
  assert.equal(plain.rotated, false)
  assert.equal(plain.trimmed, false, '默认不裁页面边缘')
  assert.equal(plain.width, 100, '默认保留原宽度')
  assert.equal(plain.height, 80, '默认保留原高度')
  assert.equal(plain.dataUrl, sourceUrl, '无需旋转/擦除/裁边时原样返回（不重编码损失画质）')
  assert.equal(orientation.TRIM_DEFAULTS.maxTrimRatio, 0, '裁边默认关闭')
  const straight = orientation.rotateAndTrimJpegDataUrl(sourceUrl, 0, { trim: { maxTrimRatio: 0.12 } })
  assert.equal(straight.rotated, false)
  assert.equal(straight.trimmed, true)
  assert.ok(straight.width >= 74 && straight.width <= 84, '去边后宽度约等于内容区 80px，实际 ' + straight.width)
  assert.ok(straight.height >= 58 && straight.height <= 68, '去边后高度约等于内容区 64px，实际 ' + straight.height)
  assert.match(straight.dataUrl, /^data:image\/jpeg;base64,/)
  const turned = orientation.rotateAndTrimJpegDataUrl(sourceUrl, 90, { trim: { maxTrimRatio: 0.12 } })
  assert.equal(turned.rotated, true)
  assert.equal(turned.trimmed, true)
  assert.ok(turned.width >= 58 && turned.width <= 68, '旋转 90° 后宽度约 64px，实际 ' + turned.width)
  assert.ok(turned.height >= 74 && turned.height <= 84, '旋转 90° 后高度约 80px，实际 ' + turned.height)
  assert.throws(
    () => orientation.rotateAndTrimJpegDataUrl('data:image/png;base64,AAAA', 0),
    (error) => error && error.code === 'AUTO_ROTATE_UNSUPPORTED_IMAGE',
    '非 JPEG 图片明确报错'
  )

  // 4) 视觉提示词：要求原图坐标；服务端按旋转+去边换算 crop 并记录清理结果
  const prompt = autoAssign.buildAutoAssignPrompt([{ question_id: 'q1', question_no: '题目一', title: '概括做法' }])
  assert.match(prompt, /当前输入图片/, 'crop 坐标以当前输入（已转正）图片为准')
  assert.match(prompt, /已经由系统转正/, '告知模型输入图片已转正（方向由专用提示词判断）')
  assert.ok(!/水印/.test(prompt), '去水印功能已移除，提示词不再提水印')
  assert.match(SERVER, /rotateAndTrimJpegDataUrl\(base\.image_data, decision\.rotate/, '自动处理：转正（+可选去边）')
  assert.match(SERVER, /rebaseCropAfterTrimAndRotation\(/, '备用方向判定路径仍按旋转与自动裁边换算 crop')
  assert.match(SERVER, /auto_trim: trimNormalized/, '页面记录自动裁边结果供追溯')
  assert.match(SERVER, /const pristineImage = String\(base\.original_image_data \|\| base\.image_data \|\| ''\)/, '优先使用上传时保存的原图作为派生来源')
  assert.match(SERVER, /requestOrientationFromVision\(runtime, pristineImage\)/, '后台识别先用专用方向提示词在原图上判断朝向')
  assert.match(SERVER, /rotateAndTrimJpegDataUrl\(pristineImage, rotate, trimOptions\)/, '按方向判定结果从原图重新转正再去边')
  assert.match(SERVER, /方向复核追加旋转/, '转正后进行方向复核并在必要时追加旋转')
  assert.match(SERVER, /requestAutoAnalyzeFromVision\(runtime, assignImage, publishedQuestions\)/, '在转正后的最终图上识别题目归属')
  assert.match(SERVER, /const pageAssignments = plan\.assignments\.filter\(function \(a\) \{[\s\S]{0,120}return a\.page_id === pageId/, '页面归属保留同一题的多块切片')
  assert.match(SERVER, /const questionMap = pageAssignments\.map\(function \(a\) \{[\s\S]{0,120}question_id: a\.question_id, crop: a\.crop \|\| null/, 'auto_question_map 每块一条记录（不按题去重）')
  assert.match(SERVER, /function padVisionCrop\(crop, ratio\)/, '模型 crop 微扩避免切掉笔迹')
  assert.match(SERVER, /transformedItems\.push\(\{ label: label, crop: rawItem\.crop \|\| null \}\)/, '自动识别保留原始 crop 供相邻块合并，不在合并前扩边')
  assert.match(SERVER, /padVisionCrop\(crop, 0\.035\)/, '落库切片统一外扩 3.5% 包含作答框边框')
  assert.match(SERVER, /const extra = 0\.03[\s\S]{0,260}right = Math\.min\(maxRight, x0 \+ w0 \+ 0\.035 \+ extra\)/, '落库切片右/下额外再多留 3%（不超过相邻题目边界 maxRight/maxBottom）')
  assert.match(autoAssignPrompt, /必须包含作答框边框/, '提示词要求 crop 包含完整作答框边框')
  assert.match(autoAssignPrompt, /不能只框框内文字而把边框切掉/, '提示词禁止只框文字切掉边框')
  assert.match(autoAssignPrompt, /右侧与底部要留足/, '提示词强调右侧/底部留足余量避免显示不全')
  assert.match(autoAssignPrompt, /右侧\/底部至少 5%/, '提示词要求右侧/底部至少留 5% 余量')
  assert.ok(!/watermark|eraseWatermark|水印/i.test(orientationLibSrc), '去水印/水印带裁剪代码已彻底移除')
  assert.ok(!/水印|watermark/i.test(read('shared/backend/imaging/paperAutoAssign.js')), '提示词不含水印处理要求')
  assert.match(orientationLibSrc, /maxTrimRatio: 0,/, '裁边默认关闭（避免切掉正文与边框）')
  assert.match(SERVER, /待识别页并发 2|mapWithConcurrency\(pending, 2, async function \(page\)/, '每页两次视觉调用（方向 + 归属）并发受限')
})

test('切分前自动转正接入后端：先校验不合法不旋转、转正后同步 crop、提交要求全部页已检测', () => {
  assert.match(SERVER, /const paperOrientationLib = studentModelModule\.paperOrientation/, 'student-api 经领域模块门面引入方向判断库')
  const splitFn = fnSource('actionPaperSubmissionSplit', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(splitFn, /const prePlan = paperSubmissionLib\.planPageSplits\(/, '切分前先校验原始请求（不合法不触发旋转等副作用）')
  assert.match(splitFn, /await autoOrientPaperPages\(db, pagesTable, events, ctx, pages, splits\)/, '切分前自动判断方向并转正')
  assert.match(splitFn, /splits: orientation\.splits/, '使用旋转后同步换算的裁切坐标切分')
  const applySplitFn = fnSource('applyPaperSplit', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(applySplitFn, /orientation_report: orientationReport/, '父提交保存方向检测报告')
  assert.match(splitFn, /orientation\.report/, '手动切分把方向报告传给落库函数')
  assert.match(splitFn, /auto_orientation: \{/, '切分返回自动方向结果')
  const finalizeFn = fnSource('actionPaperSubmissionFinalize', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(finalizeFn, /orientation_checked === true/, '后台切分前检查整卷原图已完成方向检测')
  assert.match(finalizeFn, /pd\.orientation_checked === true/, '页面未完成方向检测时不切分')
  assert.match(finalizeFn, /AUTO_ANALYZE_NOT_READY/, '未完成检测/识别时明确待重试，不猜测方向')

  // 批次 0：跨段切片加锚点守卫 —— 两个锚点必须都在（拆分搬走后不返回空串、否定断言不会对空串恒真）
  const orientFn = fnSource('readOrientationVisionRuntime', ['functions/student-api/actions', 'functions/student-api']) + '\n' + fnSource('orientationThinkingPatch', ['functions/student-api/actions', 'functions/student-api']) + '\n' + fnSource('requestOrientationFromVision', ['functions/student-api/actions', 'functions/student-api']) + '\n' + fnSource('autoOrientPaperPages', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(orientFn, /readOrientationVisionRuntime\(\)/, '优先读取 OCR 视觉模型配置')
  assert.match(orientFn, /model_registry_config/, '从模型注册表读取 ocr_vision 绑定')
  assert.match(orientFn, /OCR_VISION_ENDPOINT/, '未绑定回退 OCR_VISION_* 环境变量')
  assert.match(orientFn, /pickRotationDecision\(/, '视觉模型判定（无尺寸兜底）')
  assert.match(orientFn, /rotateAndTrimJpegDataUrl\(base\.image_data, decision\.rotate/, '服务端旋转 + 自动去边')
  assert.match(orientFn, /orientation_checked: true/, '写回已检测标记，同页不重复判断')
  assert.match(orientFn, /auto_rotate: decision\.rotate/, '记录自动旋转角度')
  assert.match(orientFn, /rebaseCropAfterTrimAndRotation\(/, '裁切坐标随旋转与去边同步换算')
  assert.match(orientFn, /AUTO_VISION_NOT_CONFIGURED/, '未配置视觉模型时明确报错，不猜测方向')
  const autoOrientAt = orientFn.indexOf('async function autoOrientPaperPages')
  assert.ok(autoOrientAt > 0, 'autoOrientPaperPages 锚点存在于方向检测段内')
  assert.ok(!/rotationFromDimensions|dimension_heuristic'/.test(orientFn.slice(0, autoOrientAt)), '读模型配置阶段不再出现尺寸兜底')
  assert.match(orientFn, /mapWithConcurrency\(pending, 3/, '视觉方向检测并发受限，避免超时')
  assert.match(orientFn, /paper_auto_rotate/, '写自动旋转审计事件')
  assert.match(SERVER, /'paper\.submission\.page\.update': \{ handler: actionPaperSubmissionPageUpdate, anonymous: false \}/, '裁剪更新接口仍保留')
  assert.match(read('cloudbaserc.json'), /"name": "student-api"[\s\S]{0,220}"timeout": 60/, 'student-api 超时提升到 60s 以覆盖自动方向判断')
  assert.match(read('functions/student-api/package.json'), /"jpeg-js": "0\.4\.4"/, 'student-api 声明 jpeg-js 依赖')
  assert.match(CLIENT, /切分前可能调用视觉模型判断图片方向[\s\S]{0,60}timeoutMs: 58000/, '切分接口前端超时 58s')
})

test('提交后自动归属：题号/标题/序号匹配、一图多题/多图一题，缺失页不猜测（仅采用模型结果）', () => {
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

  // 同一题多块：questions[].crops 数组拆成多个扁平切片
  const multiCrops = autoAssign.parseAutoAssignModelText(
    JSON.stringify({
      rotate: 0,
      confidence: 0.9,
      questions: [
        { no: '题目一', crops: [{ x: 0, y: 0, width: 0.9, height: 0.3 }, { x: 0, y: 0.6, width: 0.9, height: 0.3 }] },
        { no: '第二题', crop: { x: 0.1, y: 0.32, width: 0.8, height: 0.26 } }
      ]
    })
  )
  assert.equal(multiCrops.items.length, 3, '一道题两块 + 另一题一块 → 3 个切片')
  assert.deepEqual(multiCrops.items.filter((it) => it.label === '题目一').map((it) => it.crop.y), [0, 0.6])
  const invalidCrops = autoAssign.parseAutoAssignModelText('{"questions":[{"no":"题目一","crops":[{"x":2,"y":0,"width":0.5,"height":0.5}]}]}')
  assert.equal(invalidCrops.items.length, 0, 'crop 全部非法时跳过该题，不误按整页切')
  // 提示词要求右侧/底部「到照片边缘或越过边框」，模型常给 x+width / y+height 略大于 1 的框：
  // 过去 normalizeCrop 直接丢弃 → 该题像没识别到一样（整卷报「未识别到部分题目的作答区域（N 题：Q4）」）。
  // 现在框体大部分在图内时夹回 [0,1]，真正跑到图外/过小才丢弃。
  const edgeCrops = autoAssign.parseAutoAssignModelText(
    JSON.stringify({ questions: [{ no: 'Q4', crops: [{ x: 0.04, y: 0.52, width: 0.99, height: 0.5 }] }] })
  )
  assert.equal(edgeCrops.items.length, 1, '略超出图片边缘的框不再被丢弃')
  assert.deepEqual(edgeCrops.items[0].crop, { x: 0.04, y: 0.52, width: 0.96, height: 0.48 })
  const negativeEdge = autoAssign.parseAutoAssignModelText(
    JSON.stringify({ questions: [{ no: 'Q4', crops: [{ x: -0.03, y: 0.1, width: 1.03, height: 0.4 }] }] })
  )
  assert.deepEqual(negativeEdge.items[0].crop, { x: 0, y: 0.1, width: 1, height: 0.4 }, '左侧略越界同样夹回图内')
  const farOut = autoAssign.parseAutoAssignModelText('{"questions":[{"no":"题目一","crops":[{"x":1.2,"y":0,"width":0.5,"height":0.5}]}]}')
  assert.equal(farOut.items.length, 0, '大半在图外的框仍丢弃（不误当整页/边缘切）')
  assert.equal(autoAssign.normalizeModelCrop({ x: 0, y: 0, width: 0.01, height: 0.5 }), null, '过小的框仍丢弃')
  assert.equal(autoAssign.normalizeModelCrop({ x: 'abc', y: 0, width: 0.5, height: 0.5 }), null, '非数字坐标仍丢弃')

  const prompt = autoAssign.buildAutoAssignPrompt(questions)
  assert.match(prompt, /题目清单/)
  assert.match(prompt, /"rotate":0/)
  assert.match(prompt, /crops/)
  assert.match(prompt, /一题多块/)
  assert.match(prompt, /不能切掉/)
  assert.match(prompt, /余量/)
  assert.match(prompt, /续写/)

  // 同页同题两块：planAutoAssignments 保留两个切片（不再按题去重）
  const samePageTwo = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }],
    questions: [questions[0], questions[1]],
    modelResults: {
      p1: {
        rotate: 0,
        confidence: 0.9,
        items: [
          { label: '题目一', crop: { x: 0, y: 0, width: 1, height: 0.3 } },
          { label: '题目一', crop: { x: 0, y: 0.65, width: 1, height: 0.3 } },
          { label: '第二题', crop: { x: 0, y: 0.32, width: 1, height: 0.3 } }
        ]
      }
    }
  })
  assert.equal(samePageTwo.assignments.filter((a) => a.question_id === 'q1').length, 2, '同页同题两块生成两个切片')
  assert.equal(samePageTwo.assignments.length, 3)
  assert.deepEqual(samePageTwo.pageReports[0].question_ids, ['q1', 'q2'], '页面题目列表去重用于报告')
  const dedupeSame = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }],
    questions: [questions[0]],
    modelResults: {
      p1: {
        rotate: 0,
        confidence: 0.9,
        items: [
          { label: '题目一', crop: { x: 0, y: 0.1, width: 1, height: 0.3 } },
          { label: '题目一', crop: { x: 0, y: 0.1, width: 1, height: 0.3 } }
        ]
      }
    }
  })
  assert.equal(dedupeSame.assignments.length, 1, '完全相同的 crop 才去重')

  // 一图多题：p1 同时含 q1/q2；p2 只含 q3
  const multi = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }, { id: 'p2' }],
    questions,
    modelResults: {
      p1: { rotate: 90, confidence: 0.9, items: [{ label: '题目一', crop: { x: 0, y: 0, width: 1, height: 0.5 } }, { label: '第二题', crop: { x: 0, y: 0.5, width: 1, height: 0.5 } }] },
      p2: { rotate: 0, confidence: 0.9, items: [{ label: '文章写作', crop: null }] }
    }
  })
  assert.equal(multi.missingPages, 0)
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

  // 模型缺失/失败：不按页序兜底，缺失页计数 + 未覆盖题目如实报出（由调用方明确报错）
  const missingAll = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
    questions,
    modelResults: {}
  })
  assert.equal(missingAll.missingPages, 3)
  assert.deepEqual(missingAll.assignments, [])
  assert.deepEqual(missingAll.uncoveredQuestionIds.slice().sort(), ['q1', 'q2', 'q3'])
  assert.ok(missingAll.pageReports.every((item) => item.source === 'missing' && item.uncertain === true))

  // 模型识别部分页失败：失败页记 missing，不猜测补位；已识别页保留
  const partial = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }, { id: 'p2' }],
    questions: [questions[0], questions[1]],
    modelResults: { p1: { rotate: 180, confidence: 0.8, items: [{ label: '题目一', crop: null }] } }
  })
  assert.equal(partial.missingPages, 1)
  assert.deepEqual(partial.assignments, [{ page_id: 'p1', question_id: 'q1', crop: null }])
  assert.deepEqual(partial.uncoveredQuestionIds, ['q2'])
})

test('数据统计口径：排除软删除与整卷切片子提交，整卷按父提交计 1 份，全量分页统计', () => {
  const statsSrc = fnSource('listAllSubmissions', ['functions/api/handlers/paper']) + fnSource('isEffectiveSubmissionRow', ['functions/api/handlers/paper']) + fnSource('countSubmissionsByState', ['functions/api/handlers/paper'])
  assert.match(statsSrc, /queryAll\('submissions'\)/, '统计全量分页读取，不只取前 200 条')
  assert.match(statsSrc, /if \(data\.is_deleted === true\) return false/, '统计排除软删除记录')
  assert.match(statsSrc, /if \(asString\(data\.paper_submission_id, ''\)\.trim\(\)\) return false/, '整卷逐题切片子提交不重复计入')
  const adminSrc = fnSource('statsForAdmin', ['functions/api/handlers/paper']) + '\n' + fnSource('buildStateCounts', ['functions/api/handlers/paper']) + '\n' + fnSource('isEffectiveSubmissionRow', ['functions/api/handlers/paper'])
  assert.match(adminSrc, /buildStateCounts\(rows, null\)/, '管理员按状态计数走统一口径')
  assert.match(adminSrc, /isEffectiveSubmissionRow\(rows\[i\]\)/, '班级维度同样排除软删除/切片子提交')
  assert.match(adminSrc, /counting_note: '已排除软删除记录；整卷提交按父提交计 1 份（逐题切片不重复计数）'/, '返回统计口径说明')
  assert.match(adminSrc, /sampled: sampled/, '超上限时返回 sampled 标记')
  const adminStatsPage = read('src/pages/admin/AdminStats.jsx')
  assert.match(adminStatsPage, /统计口径：\{data\.counting_note\}/, '统计页展示口径说明')
  assert.match(adminStatsPage, /data && data\.sampled \?/, '统计被截断时页面告警')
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
  // 拆分后函数顺序变了：按函数名取函数体（不依赖顺序）
  const nextFn = (src, name) => fnSource(name, ['functions/student-api/actions', 'functions/student-api', 'functions/api/handlers/paper', 'functions/api/handlers'])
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
  const serverPageView = fnSource('pageForView', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(serverPageView, /sharedPageView\.pageForView\(page\)/, 'pageForView 委托共享页面投影内核')
  assert.match(API, /'paper\.submission\.get': handlePaperSubmissionGet,[\s\S]{0,400}'page\.image': handlePageImageGet,/, 'api 注册单页图片接口')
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
  const gradeSrc = pageText('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')
  assert.match(gradeSrc, /function SlicePageThumb\(\{ page, label \}\)/, '提供整卷切片缩略图组件（按题裁切展示）')
  assert.match(gradeSrc, /function displaySubmissionItems\(items\)/, '整卷父提交与切片合并按 1 份展示')
  assert.match(gradeSrc, /getPaperSubmissionForTeacher\(paperRootId\)/, '读取整卷按题切片清单')
  assert.match(gradeSrc, /整卷提交切片（按题目）/, '按题输出整卷切片')
  assert.match(gradeSrc, /本题第 \$\{pageIndex \+ 1\} 页/, '切片标注本题第几页（按展示顺序）')
  assert.match(gradeSrc, /裁切 x\$\{Math\.round\(\(Number\(crop\.x\) \|\| 0\) \* 100\)\}%/, '切片显示裁切区域')
  assert.match(gradeSrc, /pageImageErrors\[page\.page_id\]/, '作答图片读取失败显示原因而不是永久加载中')
  assert.match(gradeSrc, /retryAnswerPageImage/, '读取失败可重试')
  const apiSubmissionGet = nextFn(API, 'handleSubmissionGet')
  assert.match(apiSubmissionGet, /paperSubmissionLib\.isPaperSubmissionData\(data\) \|\| asString\(data\.paper_submission_id, ''\)\.trim\(\) !== ''/, '整卷父提交/切分子提交（Event）的 submission.get 不下发图片')
  assert.match(apiSubmissionGet, /const livePages = asArray\(pages\)\.filter\(function \(row\) \{\s*const d = isPlainObject\(row && row\.data\) \? row\.data : \{\}\s*return d\.is_deleted !== true/, 'submission.get 过滤软删除页，避免点不开的死图')
  assert.match(pageText('src/pages/teacher/TeacherReview.jsx'), /loadPageImage\(pageId\)/, '审核工作台按页懒加载原图做批注叠加')
  assert.match(pageText('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx'), /loadPageImage\(p\.page_id\)/, 'AI 初批页按页懒加载作答图片预览与 OCR')

  // 前端：page.image 封装 + 缓存懒加载 + 各消费组件接入
  assert.match(CLIENT, /export const getPageImage = \(pageId\) =>/, '前端封装单页图片接口')
  assert.match(CLIENT, /callRaw\('page\.image', \{ page_id: pageId \|\| '' \}/, '调用 page.image 取单页图片')
  const pageImagesLib = read('src/features/imaging/pageImages.js')
  assert.match(pageImagesLib, /const imageCache = new Map\(\)/, '图片按页缓存')
  assert.match(pageImagesLib, /export function loadPageImage\(/, '提供单页图片加载函数')
  assert.match(pageImagesLib, /export function usePageImages\(pages\)/, '提供批量懒加载 hook')
  assert.match(pageImagesLib, /imageCache\.delete\(pageId\)/, '加载失败不缓存，允许重试')
  assert.match(STUDENT_SUBMIT, /page\.dataUrl/, '学员整卷预览直接使用本地缓存的 dataUrl（未提交不写库）')
  assert.match(STUDENT_SUBMIT, /readLocalCache\(paperKey\)/, '进入页面从浏览器缓存恢复未提交图片')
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
  const listFn = fnSource('handleSubmissionList', ['functions/api/handlers'])
  assert.match(listFn, /let filtered = rows\.filter\(function \(row\) \{[\s\S]{0,160}data\.is_deleted !== true/, '提交列表排除软删除记录')
  // AI 初批下拉：整卷父提交与逐题切片合并成 1 项；不再把切片当多份提交
  const gradePage = pageText('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')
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

test('整卷提交前图片质量检查：清晰度/曝光/分辨率/空白判定与失败原因', () => {
  const quality = require('../../../functions/student-api/lib/shared/backend/imaging/paperQuality.js')
  const jpeg = require('jpeg-js')
  function makeSharp(w, h) {
    const rgba = new Uint8Array(w * h * 4)
    for (let i = 0; i < w * h; i += 1) {
      rgba[i * 4] = 248
      rgba[i * 4 + 1] = 248
      rgba[i * 4 + 2] = 248
      rgba[i * 4 + 3] = 255
    }
    for (let y = 40; y < h - 40; y += 30) {
      for (let x = 40; x < w - 40; x += 1) {
        if ((x + y) % 37 < 14) {
          for (let k = 0; k < 8; k += 1) {
            const j = ((y + k) * w + x) * 4
            rgba[j] = 25
            rgba[j + 1] = 25
            rgba[j + 2] = 25
          }
        }
      }
    }
    return rgba
  }
  function toUrl(rgba, w, h) {
    const encoded = jpeg.encode({ data: Buffer.from(rgba), width: w, height: h }, 82)
    return 'data:image/jpeg;base64,' + Buffer.from(encoded.data).toString('base64')
  }
  function blur(rgba, w, h, iters) {
    let src = rgba
    for (let it = 0; it < iters; it += 1) {
      const out = new Uint8Array(src.length)
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          let r = 0, g = 0, b = 0, n = 0
          for (let dy = -2; dy <= 2; dy += 1) {
            for (let dx = -2; dx <= 2; dx += 1) {
              const nx = x + dx, ny = y + dy
              if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue
              const j = (ny * w + nx) * 4
              r += src[j]; g += src[j + 1]; b += src[j + 2]; n += 1
            }
          }
          const j = (y * w + x) * 4
          out[j] = r / n; out[j + 1] = g / n; out[j + 2] = b / n; out[j + 3] = 255
        }
      }
      src = out
    }
    return src
  }
  const w = 900, h = 1200
  const sharpRgba = makeSharp(w, h)
  const sharp = quality.analyzeImageQuality(toUrl(sharpRgba, w, h))
  assert.equal(sharp.passed, true, '清晰作答图片通过')
  assert.ok(sharp.metrics.sharpness > quality.QUALITY_LIMITS.minSharpness, '清晰度指标高于阈值')
  const blurred = quality.analyzeImageQuality(toUrl(blur(sharpRgba, w, h, 3), w, h))
  assert.equal(blurred.passed, false, '模糊图片不通过')
  assert.equal(blurred.code, 'IMAGE_TOO_BLURRY', '模糊返回 IMAGE_TOO_BLURRY')
  assert.match(blurred.message, /不够清晰/)
  const blankRgba = new Uint8Array(w * h * 4).fill(250)
  for (let i = 3; i < blankRgba.length; i += 4) blankRgba[i] = 255
  const blank = quality.analyzeImageQuality(toUrl(blankRgba, w, h))
  assert.equal(blank.passed, false, '空白图片不通过')
  assert.equal(blank.code, 'IMAGE_BLANK', '空白返回 IMAGE_BLANK')
  const small = quality.analyzeImageQuality(toUrl(makeSharp(300, 300), 300, 300))
  assert.equal(small.passed, false, '分辨率过低不通过')
  assert.equal(small.code, 'IMAGE_TOO_SMALL', '分辨率过低返回 IMAGE_TOO_SMALL')
  const nonJpeg = quality.analyzeImageQuality('data:image/png;base64,AAAA')
  assert.equal(nonJpeg.passed, true, '非 JPEG 交上层格式校验（仅放行尺寸兜底）')
  assert.equal(quality.analyzeImageQuality('not-a-data-url').passed, false, '非法格式不通过')
})

test('后台处理失败只通知管理员与老师：失败列表/重试接口、管理端提醒与老师端提醒（学员端不提示）', () => {
  const apiPaper = read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
  assert.match(apiPaper, /async function collectPaperProcessingFailures\(scope\)/, '收集整卷后台处理失败记录')
  assert.match(apiPaper, /paperSubmissionLib\.isPaperSubmissionData\(d\)/, '只收集整卷父提交')
  assert.match(apiPaper, /asString\(auto\.status, ''\) !== 'failed'/, '只筛出后台处理失败状态')
  assert.match(apiPaper, /scope\.classIds\.indexOf\(classId\) === -1/, '老师按班级范围过滤失败记录')
  assert.match(apiPaper, /async function handlePaperProcessingIssues\(payload\)/, '提供失败列表接口实现')
  assert.match(apiPaper, /async function handlePaperProcessingRetry\(payload\)/, '提供管理员/老师重试接口实现')
  assert.ok(/handlePaperProcessingIssues[\s\S]{0,400}requireStaffRole|requireStaffRole[\s\S]{0,400}handlePaperProcessingIssues/.test(apiPaper) || /requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/.test(apiPaper), '失败列表仅管理员/老师可访问')
  const retrySlice = fnSource('handlePaperProcessingRetry', ['functions/api/handlers/paper'])
  assert.match(retrySlice, /requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/, '重试仅管理员/老师可访问')
  assert.match(retrySlice, /teacherClassScopeError\(actor, role, classId\)/, '重试校验老师班级范围')
  assert.match(retrySlice, /reset_attempts: true/, '重试通过内部通道重置失败次数并推进')
  assert.match(retrySlice, /writeAudit\(actor, resplit \? 'paper\.processing\.resplit' : 'paper\.processing\.retry'/, '管理员/老师重试/重新切分写审计')
  assert.match(retrySlice, /const resplit = Boolean\(payload && payload\.resplit === true\)/, '支持重新切分标记 resplit')
  assert.match(retrySlice, /resplit: resplit/, '内部通道透传 resplit')
  assert.match(retrySlice, /if \(retried\.ok === false\) \{[\s\S]{0,200}PAPER_RETRY_FAILED/, '后台返回失败时明确报错（含保护原因）')
  const actionsJson = JSON.parse(read('shared/contracts/actions.json'))
  assert.ok(actionsJson.actions['paper.processing.retry'].request.optional.includes('resplit'), '重试契约允许可选 resplit 参数')
  const apiIndex = read('functions/api/index.js')
  assert.match(apiIndex, /'paper\.processing\.issues': handlePaperProcessingIssues/, '注册失败列表路由')
  assert.match(apiIndex, /'paper\.processing\.retry': handlePaperProcessingRetry/, '注册失败重试路由')
  assert.match(SERVER, /resetAttempts: payload\.reset_attempts === true/, '内部推进支持重置失败次数')
  const adminOps = read('src/pages/admin/AdminOps.jsx')
  // 管理端运行状态页必须同时导入 antd 组件与接口封装，否则整页渲染/加载会抛 ReferenceError 白屏
  assert.match(adminOps, /import \{ Alert, Button, Card, Checkbox, Popconfirm, Space, Table, Tag, Typography \} from 'antd'/, '运行状态页导入 Alert/Space/Popconfirm（失败提醒与恢复卡片使用）')
  assert.match(adminOps, /import \{ getPaperProcessingIssues, opsStatus, restoreDeletedPaperSubmissions, retryPaperProcessingIssue \} from '\.\.\/\.\.\/lib\/api\.js'/, '运行状态页导入失败列表/重试/恢复接口封装')
  assert.match(adminOps, /<Alert[\s\S]{0,400}后台处理失败列表加载失败/, '失败列表加载失败以 Alert 展示')
  assert.match(adminOps, /getPaperProcessingIssues\(\)/, '管理端读取后台处理失败列表')
  assert.match(adminOps, /retryPaperProcessingIssue\(submissionId\)/, '管理端可重试后台处理')
  assert.match(adminOps, /整卷后台处理失败提醒/, '管理端展示失败提醒卡片')
  assert.match(adminOps, /后台处理失败只通知管理员\/老师/, '管理端说明学员端不提示')
  const teacherQueue = read('src/pages/teacher/TeacherQueue.jsx')
  assert.match(teacherQueue, /getPaperProcessingIssues\(\)/, '老师待审核队列读取失败列表')
  assert.match(teacherQueue, /retryPaperProcessingIssue\(submissionId\)/, '老师可重试后台处理')
  assert.match(teacherQueue, /整卷后台处理失败提醒/, '老师端展示失败提醒卡片')
  const teacherReview = read('src/pages/teacher/TeacherPaperReview.jsx')
  assert.match(teacherReview, /processingFailed\s*=\s*String\(processing\.status \|\| ''\) === 'failed'/, '整卷批阅识别后台处理失败')
  assert.match(teacherReview, /该整卷的后台处理失败（仅提醒老师\/管理员，学员端仅显示提交成功）/, '整卷批阅提示失败并说明不通知学员')
  assert.match(teacherReview, /retryPaperProcessingIssue\(submissionId\)/, '整卷批阅可重试后台处理')
  assert.match(read('src/lib/api.js'), /export const getPaperProcessingIssues = \(\) =>[\s\S]{0,160}'paper\.processing\.issues'/, '前端封装失败列表接口')
  assert.match(read('src/lib/api.js'), /export const retryPaperProcessingIssue = \(submissionId\) =>[\s\S]{0,160}'paper\.processing\.retry'/, '前端封装失败重试接口')
  // 重新切分（老师端）与保护
  const resplitGuard = fnSource('paperBgResplitGuard', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(resplitGuard, /async function paperBgResplitGuard\(db, submissions, parentId\)/, '提供重新切分保护检查')
  assert.match(resplitGuard, /state !== 'queued_initial' && state !== 'draft'/, '已开始批改的子提交阻止重切')
  assert.match(resplitGuard, /String\(d\.answer_text \|\| ''\)\.trim\(\)\.length > 0/, '已有作答文本阻止重切')
  assert.match(resplitGuard, /Boolean\(d\.ai_snapshot\)/, '已有 AI 快照阻止重切')
  assert.match(resplitGuard, /PAPER_RESPLIT_LOCKED/, '返回明确锁定错误')
  const runResplit = fnSource('runPaperBackgroundProcessing', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(runResplit, /if \(opts\.resplit !== true\) return \{ ok: true, skipped: true, done: true, pending: 0 \}/, '非重新切分请求对已切分记录保持幂等跳过')
  assert.match(runResplit, /const guard = await paperBgResplitGuard\(db, submissions, id\)/, '重新切分先做保护检查')
  assert.match(runResplit, /await discardPaperChildren\(db, submissions, id\)/, '重新切分作废旧子提交')
  assert.match(runResplit, /split_done: false,[\s\S]{0,160}page_assignments: \[\],/, '重新切分重置父提交切分状态')
  assert.match(runResplit, /opts\.resplit === true[\s\S]{0,160}paperBgResetAssignments\(db, pagesTable, pages, \{ resetOrientation: true \}\)/, '重新切分重新判方向并清空旧识别')
  assert.match(SERVER, /resplit: payload\.resplit === true/, '内部推进接口透传 resplit')
  assert.match(teacherReview, /import \{[^}]*resplitPaperSubmission[^}]*\} from '\.\.\/\.\.\/lib\/api\.js'|resplitPaperSubmission,/, '整卷批阅引入重新切分接口')
  assert.match(teacherReview, /async function handleResplit\(\)/, '整卷批阅提供重新切分处理')
  assert.match(teacherReview, /resplitPaperSubmission\(submissionId\)/, '调用重新切分接口')
  assert.match(teacherReview, /<Popconfirm[\s\S]{0,200}title="重新切分整卷？"/, '重新切分前二次确认')
  assert.match(teacherReview, /parent && parent\.split_done === true && progress\.initialDone === 0 && progress\.reviewed === 0/, '仅在未开始 OCR/初批/终审时展示重新切分按钮')
  assert.match(teacherReview, /重新切分/ , '按钮文案重新切分')
  assert.match(read('src/lib/api.js'), /export const resplitPaperSubmission = \(submissionId\) =>[\s\S]{0,160}resplit: true/, '前端封装重新切分接口')
  assert.ok(!/处理失败|重试后台|processing_error|processing_status/.test(STUDENT_DETAIL), '学员端不显示后台处理失败信息')
  assert.ok(!/后台处理失败/.test(STUDENT_SUBMIT), '学员提交面板不显示后台处理失败信息')
})

test('后台批阅只展示裁切后的切片图并支持点击预览（切片预览不展示整页原图）；切片顺序可手动上移/下移（paper.slice.reorder）', () => {
  // 原图灯箱已移除；点击预览只展示按题裁切的切片图
  assert.equal(fs.existsSync(path.join(ROOT, 'src/components/AnswerImageLightbox.jsx')), false, '不再保留整页原图灯箱组件')
  assert.ok(!/AnswerImageLightbox/.test(read('src/components/ui/index.js')), '公共组件出口不再导出原图灯箱')
  const preview = read('src/components/SliceImagePreview.jsx')
  assert.match(preview, /import \{ Button, Modal, Space, Tag, Typography \} from 'antd'/, '切片预览使用 antd Modal')
  assert.match(preview, /切片预览/, '标题标明切片预览')
  assert.match(preview, /<CroppedAnswerImage[\s\S]{0,220}page=\{source\}/, '预览只渲染按题裁切的切片图')
  assert.ok(!/<img\b/.test(preview), '预览不直接渲染未裁切的整页图片')
  assert.ok(!/原始整页|整页原图切换|mode === 'original'|setMode\(/.test(preview), '预览不提供整页原图模式')
  assert.match(preview, /放大/, '支持放大')
  assert.match(preview, /缩小/, '支持缩小')
  assert.match(preview, /适应窗口/, '支持适应窗口')
  assert.match(preview, /切片尺寸/, '展示切片尺寸')
  assert.match(preview, /裁切区域/, '展示裁切区域信息')
  assert.match(read('src/components/ui/index.js'), /export \{ default as SliceImagePreview \} from '\.\.\/SliceImagePreview\.jsx'/, '公共组件出口导出切片预览')

  const teacher = read('src/pages/teacher/TeacherPaperReview.jsx')
  assert.match(teacher, /import SliceImagePreview from '\.\.\/\.\.\/components\/SliceImagePreview\.jsx'/, '整卷批阅引入切片预览')
  assert.match(teacher, /const \[previewSlice, setPreviewSlice\] = useState\(null\)/, '整卷批阅保存当前预览切片')
  assert.match(teacher, /title="点击预览切片图"/, '缩略图提示点击预览切片')
  assert.match(teacher, /onClick=\{\(\) =>[\s\S]{0,140}pageSrc &&[\s\S]{0,80}setPreviewSlice\(\{/, '点击切片打开预览')
  assert.match(teacher, /<SliceImagePreview[\s\S]{0,260}page=\{previewSlice && previewSlice\.page \? previewSlice\.page : null\}/, '渲染切片预览并传入当前切片')
  assert.match(teacher, /<CroppedAnswerImage/, '整卷批阅仅展示按题裁切的切片图')
  assert.match(teacher, /已按本题裁切/, '切片标明已按本题裁切')
  assert.ok(!/查看原图|整页原图|AnswerImageLightbox|previewPage/.test(teacher), '整卷批阅不提供查看整页原图入口')

  const grading = read('src/features/grading/gradingPresentation.jsx')
  assert.match(grading, /import SliceImagePreview from '\.\.\/\.\.\/components\/SliceImagePreview\.jsx'/, 'AI 初批引入切片预览')
  assert.match(grading, /const \[previewOpen, setPreviewOpen\] = useState\(false\)/, 'AI 初批保存切片预览开关')
  assert.match(grading, /title="点击预览切片图"/, 'AI 初批提示点击预览切片')
  assert.match(grading, /<SliceImagePreview[\s\S]{0,220}page=\{Object\.assign\(\{\}, page, \{ image_data: src \}\)\}/, 'AI 初批预览传入当前切片')
  assert.match(grading, /<CroppedAnswerImage/, 'AI 初批仅展示按题裁切的切片图')
  assert.match(grading, /按本题区域裁切/, 'AI 初批标注按本题裁切')
  assert.ok(!/查看原图|整页原图|AnswerImageLightbox/.test(grading), 'AI 初批不提供查看整页原图入口')

  const reports = read('src/features/report/paperReportsView.jsx')
  assert.ok(!/查看原图|整页原图|AnswerImageLightbox|previewOpen/.test(reports), '报告不提供查看整页原图入口')
  assert.match(reports, /<CroppedAnswerImage/, '报告仅展示按题裁切的切片图')

  // 手动调整切片顺序：后端接口 + 前端按钮
  const apiPaper = read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
  const reorderFn = apiPaper.slice(apiPaper.indexOf('async function handlePaperSliceReorder'), apiPaper.indexOf('async function handlePaperProcessingRetry'))
  assert.match(reorderFn, /requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/, '调整顺序仅管理员/老师可用')
  assert.match(reorderFn, /paperSubmissionLib\.isPaperChildData\(cd\)/, '只能调整整卷切分子提交')
  assert.match(reorderFn, /teacherClassScopeError\(actor, role, classId\)/, '调整顺序校验老师班级范围')
  assert.match(reorderFn, /paperSubmissionLib\.PAPER_PAGE_ROLE_DERIVED/, '只调整派生切片页')
  assert.match(reorderFn, /PAGE_ORDER_INVALID/, '切片列表变化后拒绝并提示刷新')
  assert.match(reorderFn, /slice_order: i \+ 1/, '按新顺序写入 slice_order')
  assert.match(reorderFn, /page_no: i \+ 1/, '按新顺序重排切片页号')
  assert.match(reorderFn, /patchData\('submissions', submissionId[\s\S]{0,160}page_ids: pageIds/, '子提交保存新的切片顺序')
  assert.match(reorderFn, /writeAudit\(actor, 'paper\.slice\.reorder'/, '调整切片顺序写审计')
  const apiIndex = read('functions/api/index.js')
  assert.match(apiIndex, /'paper\.slice\.reorder': handlePaperSliceReorder/, '注册切片排序路由')
  const contracts = JSON.parse(read('shared/contracts/actions.json'))
  assert.deepEqual(contracts.actions['paper.slice.reorder'].request.required, ['submission_id', 'page_ids'], '切片排序契约必填参数')
  assert.match(SERVER, /slice_order: i \+ 1,/, '生成派生切片时默认写入顺序')
  const viewSrc = read('src/features/submission/paperSubmissionView.js')
  assert.match(viewSrc, /const hasSa = Number\.isFinite\(sa\) && sa > 0/, '比较器支持 slice_order')
  assert.match(viewSrc, /if \(hasSa && hasSb && sa !== sb\) return sa - sb/, '手动顺序优先于页号/坐标推断')
  // 只有手动调过顺序（paper.slice.reorder 会写 slice_order_at）才按 slice_order；自动切分写入的序号不参与排序，
  // 避免序号与来源整卷页号相反时跨页题两页永远颠倒（整卷第 1 页的切片被排到第 2 页）
  assert.match(viewSrc, /if \(left\.slice_order_at && right\.slice_order_at\) \{/, 'slice_order 仅在两边都带手动调整标记时生效')
  // 派生切片写入数据库前按来源整卷页号重新排序编号（不信任上游传入顺序）
  const splitOrderSrc = fnSource('applyPaperSplit', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(splitOrderSrc, /const groupPages = group\.pages\.slice\(\)\.sort\(function \(x, y\) \{\s*\n\s*const ox = sourceOrderKey\(x\)/, '派生切片按来源整卷页号排序后再编号')
  assert.match(splitOrderSrc, /slice_order: i \+ 1,[\s\S]{0,400}source_page_no: Number\(sourceData\.page_no\)/, 'slice_order 与来源页号同源（整卷第 1 页在前）')
  assert.ok(!/for \(let i = 0; i < group\.pages\.length; i \+= 1\)/.test(splitOrderSrc), '不再直接按来源传入顺序创建派生页')
  assert.match(read('src/lib/api.js'), /export const reorderPaperSlices = \(submissionId, pageIds\) =>[\s\S]{0,200}'paper\.slice\.reorder'/, '前端封装切片排序接口')
  assert.match(teacher, / async function handleMoveSlice\(childSubmissionId, pages, pageIndex, delta\)/, '整卷批阅提供切片移动处理')
  assert.match(teacher, /await reorderPaperSlices\(childSubmissionId, ids\)/, '移动后调用排序接口')
  assert.match(teacher, /icon=\{<ArrowUpOutlined \/>\}[\s\S]{0,400}上移/, '提供上移按钮')
  assert.match(teacher, /icon=\{<ArrowDownOutlined \/>\}[\s\S]{0,400}下移/, '提供下移按钮')
  assert.match(teacher, /pages\.length > 1 \?/, '多页切片才显示排序按钮')
  assert.match(teacher, /onClick=\{\(\) => handleMoveSlice\(childId, pages, pageIndex, -1\)\}/, '上移调用 handleMoveSlice(-1)')
  assert.match(teacher, /onClick=\{\(\) => handleMoveSlice\(childId, pages, pageIndex, 1\)\}/, '下移调用 handleMoveSlice(1)')
})

test('重试重新转正且不重复裁边；多块补救不跨题误配；相邻/重叠 crop 自动合并防一题切片过多', () => {
  const orientation = require('../../../functions/student-api/lib/shared/backend/imaging/paperOrientation.js')
  const autoAssign = require('../../../functions/student-api/lib/shared/backend/imaging/paperAutoAssign.js')
  const bgRunSrc = fnSource('runPaperBackgroundProcessing', ['functions/student-api/actions', 'functions/student-api'])
  // 原图保留：上传时保存 original_image_data，重新切分/重试都从原图重新派生（不再把处理结果当原图）
  assert.match(SERVER, /original_image_data: parsedImage\.dataUrl/, '整卷上传保存原始作答图片')
  assert.match(SERVER, /const pristineImage = String\(base\.original_image_data \|\| base\.image_data \|\| ''\)/, '后台识别优先从原图派生')
  assert.match(SERVER, /const hasPristine = Boolean\(String\(base\.original_image_data \|\| ''\)\.trim\(\)\)/, '新版页面每次从原图重新处理（不累积旋转/裁边）')
  assert.match(read('shared/backend/submission/pageView.js'), /delete out\.original_image_data/, '页面视图剥离原图 base64，避免接口响应过大')
  // 历史无原图记录：识别是否处理过，已处理过只旋转不重复裁边
  assert.match(SERVER, /const legacyProcessed = !hasPristine && \([\s\S]{0,160}Object\.prototype\.hasOwnProperty\.call\(base, 'auto_trim'\)/, '历史无原图记录识别是否已处理过')
  assert.match(SERVER, /const trimOptions = legacyProcessed[\s\S]{0,160}maxTrimRatio: 0, minContentRatio: 1/, '历史记录重试转正时禁用再次裁边')
  assert.match(SERVER, /orientation_checked = false[\s\S]{0,400}orientation_source = ''[\s\S]{0,220}auto_rotate = 0/, '手动重试清空旧方向判定结果')
  const resetOrientationCall = bgRunSrc.indexOf('resetOrientation: true')
  assert.ok(resetOrientationCall > 0, '手动重新切分重置方向')
  assert.match(bgRunSrc, /const uncoveredQuestionIds = collective\.uncoveredQuestionIds\.slice\(\)/, '补救后仍未识别的题目单独记录，不再重置/判失败')
  assert.ok(!/collective\.uncoveredQuestionIds\.length > 0\) \{\s*\n\s*const missingNames/.test(bgRunSrc), '未识别到作答区域不再整卷失败（改由页面提示）')
  // 重试旋转不裁边的实际行为：重试传 trim 0 选项应保持尺寸
  const dataUrl = 'data:image/jpeg;base64,' + Buffer.from(require('jpeg-js').encode({ data: Buffer.alloc(40 * 30 * 4, 200), width: 40, height: 30 }, 80).data).toString('base64')
  const again = orientation.rotateAndTrimJpegDataUrl(dataUrl, 180, { trim: { maxTrimRatio: 0, minContentRatio: 1 } })
  assert.equal(again.width, 40, '重试转 180 不裁边：宽度不变')
  assert.equal(again.height, 30, '重试转 180 不裁边：高度不变')
  assert.equal(again.trimmed, false, '不重复裁边')
  assert.equal(again.rotated, true, '仍执行旋转')

  // 相邻/重叠 crop 合并：模型按 2×2 象限拆的 4 个框 → 合成 1 个整块
  const quadrants = [
    { x: 0, y: 0.03, width: 0.5, height: 0.1 },
    { x: 0.5, y: 0.03, width: 0.5, height: 0.1 },
    { x: 0, y: 0.13, width: 0.5, height: 0.2 },
    { x: 0.5, y: 0.13, width: 0.5, height: 0.2 }
  ]
  const mergedGrid = autoAssign.mergeConnectedCrops(quadrants, 0.015)
  assert.equal(mergedGrid.length, 1, '相邻象限合并为一块')
  assert.equal(mergedGrid[0].x, 0)
  assert.equal(mergedGrid[0].y, 0.03)
  assert.equal(mergedGrid[0].width, 1)
  assert.ok(Math.abs(mergedGrid[0].height - 0.3) < 1e-6, '合并后高度覆盖整块')
  const twoParts = autoAssign.mergeConnectedCrops([
    { x: 0, y: 0.04, width: 0.9, height: 0.25 },
    { x: 0, y: 0.65, width: 0.9, height: 0.25 }
  ], 0.015)
  assert.equal(twoParts.length, 2, '明显分开的两块不合并')
  const gridPlan = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }],
    questions: [{ question_id: 'q1', question_no: '第一题', title: '归纳概括' }, { question_id: 'q2', question_no: '第二题', title: '提出对策' }],
    modelResults: {
      p1: {
        rotate: 0,
        confidence: 0.9,
        items: [
          { label: '第一题', crop: { x: 0, y: 0.03, width: 0.5, height: 0.1 } },
          { label: '第一题', crop: { x: 0.5, y: 0.03, width: 0.5, height: 0.1 } },
          { label: '第一题', crop: { x: 0, y: 0.13, width: 0.5, height: 0.2 } },
          { label: '第一题', crop: { x: 0.5, y: 0.13, width: 0.5, height: 0.2 } },
          { label: '第二题', crop: { x: 0, y: 0.6, width: 0.9, height: 0.2 } }
        ]
      }
    }
  })
  assert.equal(gridPlan.assignments.filter((a) => a.question_id === 'q1').length, 1, '同题相邻四块合并为 1 个切片')
  assert.equal(gridPlan.assignments.filter((a) => a.question_id === 'q2').length, 1)

  const prompt = autoAssign.buildAutoAssignPrompt([{ question_id: 'q1', question_no: '第一题', title: '归纳概括' }])
  assert.match(prompt, /同一题同一页最多 2 块/, '限制同页同题最多两块')
  assert.match(prompt, /禁止把一个连续作答区按上下左右象限、行列网格/, '禁止把一个连续作答区按网格拆块')
  assert.match(prompt, /只标注确实出现在本页的题目/, '禁止在未出现的页面重复标注题目')
  assert.match(prompt, /一题多块仅限这两块/, '一题多块必须有明确分隔')

  const suppSrc = fnSource('paperBgSupplementUncovered', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(suppSrc, /const overlapRatio = function \(a, b\)/, '补救用重叠比例做去重/冲突判断')
  assert.match(suppSrc, /const isEssayLike = function \(q\)/, '作文类题目才允许多页补救')
  assert.match(suppSrc, /requestAutoAnalyzeFromVision\(runtime, dataUrl, allPublished\)/, '补救用完整题目清单重新识别（不给子集题单）')
  assert.match(suppSrc, /if \(!isEssayLike\(q\) && list\.length > 1\) \{/, '非作文类缺失题多页候选只取一个来源页')
  assert.match(suppSrc, /const clash = existing\.some\(function \(item\) \{/, '补救结果与已有其它题目区域大量重叠时丢弃')
  assert.match(suppSrc, /if \(seen\[key\]\) return/, '完全相同的块不追加到 auto_question_map')
  assert.match(suppSrc, /const nearDup = prevMap\.some\(function \(item\) \{/, '同题重叠 ≥70% 不重复追加')
})

test('切片顺序：同一题跨页按整卷页号（非上传序号）升序；同页多块按从上到下/从左到右', async () => {
  const pages = [
    { id: 'p1', page_no: 1, upload_seq: 2 },
    { id: 'p2', page_no: 2, upload_seq: 1 }
  ]
  const crossPage = paperLib.planPageSplits({
    pages,
    splits: [
      { page_id: 'p2', question_id: 'q2', crop: { x: 0, y: 0, width: 1, height: 0.4 } },
      { page_id: 'p1', question_id: 'q2', crop: { x: 0, y: 0.6, width: 1, height: 0.4 } }
    ],
    question_ids: ['q2']
  })
  assert.equal(crossPage.ok, true)
  const q2 = crossPage.groups.find((g) => g.question_id === 'q2')
  assert.deepEqual(q2.pages.map((x) => x.page_id), ['p1', 'p2'], '跨页切片按整卷页码 page_no 升序（即使传入顺序/upload_seq 颠倒）')
  const rePlan = paperLib.planPageSplits({ pages, splits: crossPage.assignments, question_ids: ['q2'] })
  assert.deepEqual(rePlan.groups[0].pages.map((x) => x.page_id), ['p1', 'p2'], '重新规划保持同一顺序（幂等）')

  // 同一页同一题两块：模型先给下面那块，也要按从上到下排成第 1 页、第 2 页
  const topBottom = paperLib.planPageSplits({
    pages: [{ id: 's1', page_no: 1, upload_seq: 1 }],
    splits: [
      { page_id: 's1', question_id: 'q2', crop: { x: 0, y: 0.55, width: 1, height: 0.3 } },
      { page_id: 's1', question_id: 'q2', crop: { x: 0, y: 0.1, width: 1, height: 0.3 } }
    ],
    question_ids: ['q2']
  })
  assert.equal(topBottom.ok, true)
  assert.deepEqual(topBottom.groups[0].pages.map((x) => x.crop.y), [0.1, 0.55], '上下两块按 y 从上到下')

  // 左右并排两块（纵向大面积重叠）：按 x 从左到右，而不是按 y 抖动
  const leftRight = paperLib.planPageSplits({
    pages: [{ id: 's1', page_no: 1, upload_seq: 1 }],
    splits: [
      { page_id: 's1', question_id: 'q2', crop: { x: 0.52, y: 0.2, width: 0.46, height: 0.6 } },
      { page_id: 's1', question_id: 'q2', crop: { x: 0.02, y: 0.18, width: 0.48, height: 0.6 } }
    ],
    question_ids: ['q2']
  })
  assert.deepEqual(leftRight.groups[0].pages.map((x) => x.crop.x), [0.02, 0.52], '左右并排两块按 x 从左到右')

  // 学生端不会再看到切片；老师端/AI 初批按 page_no 展示
  const teacher = read('src/pages/teacher/TeacherPaperReview.jsx')
  assert.match(teacher, /\.sort\(compareAnswerPages\)/, '整卷批阅用统一阅读顺序比较器展示切片')
  assert.match(teacher, /import \{[^}]*compareAnswerPages[^}]*\} from '\.\.\/\.\.\/features\/submission\/paperSubmissionView\.js'/, '整卷批阅引入统一比较器')
  const aiGrade = pageText('src/pages/AiGradePage.jsx')
  assert.match(aiGrade, /\.sort\(compareAnswerPages\)/, 'AI 初批切片清单用统一阅读顺序比较器')
  const viewSrc = read('src/features/submission/paperSubmissionView.js')
  assert.match(viewSrc, /export function compareAnswerPages\(a, b\)/, '导出统一作答页阅读顺序比较器')
  // 比较器行为：来源页号优先、同页上下/左右、稳定回退
  const { compareAnswerPages } = await import('../../../src/features/submission/paperSubmissionView.js')
  assert.ok(typeof compareAnswerPages === 'function', '比较器具名导出')
  // 自动切分（无 slice_order_at）：即使历史数据里 slice_order 与来源页号相反，也按来源整卷页号排序 → 整卷第 1 页在前
  const autoPair = [
    { id: 'slice-from-page-2', page_no: 1, slice_order: 1, source_page_no: 2, crop: { x: 0.04, y: 0.02, width: 0.9, height: 0.3 } },
    { id: 'slice-from-page-1', page_no: 2, slice_order: 2, source_page_no: 1, crop: { x: 0.04, y: 0.7, width: 0.9, height: 0.28 } }
  ]
  autoPair.sort(compareAnswerPages)
  assert.deepEqual(autoPair.map((p) => p.id), ['slice-from-page-1', 'slice-from-page-2'], '自动切片按来源整卷页号：整卷第 1 页的切片排第一（不再被自动 slice_order 带反）')
  // 手动调过顺序（paper.slice.reorder 写 slice_order_at）：按老师/管理员调好的 slice_order
  const manualPair = [
    { id: 'second', page_no: 1, slice_order: 2, slice_order_at: '2026-12-26T06:00:00.000Z', source_page_no: 1 },
    { id: 'first', page_no: 2, slice_order: 1, slice_order_at: '2026-12-26T06:00:00.000Z', source_page_no: 2 }
  ]
  manualPair.sort(compareAnswerPages)
  assert.deepEqual(manualPair.map((p) => p.id), ['first', 'second'], '手动调整过的顺序优先（带 slice_order_at 时）')
  // 同页多块：无手动标记时按 y 从上到下，纵向重叠按 x 从左到右
  const samePage = [
    { id: 'right', slice_order: 1, source_page_no: 1, crop: { x: 0.52, y: 0.2, width: 0.46, height: 0.5 } },
    { id: 'left', slice_order: 2, source_page_no: 1, crop: { x: 0.02, y: 0.2, width: 0.46, height: 0.5 } },
    { id: 'top', slice_order: 3, source_page_no: 1, crop: { x: 0.04, y: 0.02, width: 0.9, height: 0.1 } }
  ]
  samePage.sort(compareAnswerPages)
  assert.deepEqual(samePage.map((p) => p.id), ['top', 'left', 'right'], '同页多块按从上到下、从左到右（不被自动序号干扰）')
  assert.match(viewSrc, /const src = Number\(page\.source_page_no\)/, '比较器优先来源整卷页号（修复历史倒序记录展示）')
  const planSrc = read('shared/backend/submission/paperSubmission.js')
  assert.match(planSrc, /const pageOrderOf = function \(row, index\) \{[\s\S]{0,260}Number\(d\.page_no\)/, '切片排序以来源页 page_no 优先')
  assert.match(planSrc, /const pageOrderOf = function \(row, index\) \{[\s\S]{0,320}Number\(d\.upload_seq\)/, '缺 page_no 时回退 upload_seq')
  assert.match(planSrc, /overlap \/ minH > 0\.5/, '同页多块先判断是否左右并排')
})

test('OCR 多切片逐页识别不丢页：单页失败保留其它页并明确提示；整卷重切不沿用旧子提交文本；切片外扩包含边框', () => {
  const ocrClient = read('src/features/imaging/answerOcr.js')
  assert.match(ocrClient, /const allowPartial = options\.allowPartial === true/, '支持单页失败不中断整题 OCR')
  assert.match(ocrClient, /pageErrors\.push\(\{ page: i \+ 1, code: code, message: friendly \}\)/, '记录失败页页码与原因')
  assert.match(ocrClient, /page_errors: pageErrors/, '结果返回逐页错误列表')
  assert.match(ocrClient, /const text = pageTexts\.filter\(Boolean\)\.join\('\\n\\n'\)/, '成功页文本按页合并，不因单页失败整题丢弃')
  assert.match(ocrClient, /warnings\.push\(\`第 \${i \+ 1} 页识别失败/, '失败页写入明确提示')
  const teacher = read('src/pages/teacher/TeacherPaperReview.jsx')
  assert.match(teacher, /allowPartial: true,/, '整卷批阅 OCR 采用逐页容错模式')
  assert.match(teacher, /const summary =/, 'OCR 后给出逐页字数汇总')
  assert.match(teacher, /已识别 \${pageTexts\.filter\(\(s\) => String\(s \|\| ''\)\.trim\(\)\)\.length} \/ \${ocrInputs\.length} 张切片/, '汇总显示已识别页数/总页数')
  assert.match(teacher, /pageChars[\s\S]{0,220}第 \${index \+ 1} 页/, '汇总显示每页识别字数')
  assert.match(teacher, /if \(pageErrors\.length && !text\) \{/, '全部页失败才抛整题错误')
  assert.match(teacher, /const answerOwnerRef = useRef\(\{\}\)/, '记录每题作答文本所属子提交')
  assert.match(teacher, /const sameChild = Boolean\(childId\) && answerOwnerRef\.current\[qid\] === childId/, '仅在子提交未变时沿用未保存编辑')
  assert.match(teacher, /next\[qid\] = \(sameChild \? prevText : ''\) \|\| stored \|\| textFromPages\(entry\)/, '重切后以新子提交文本为准，不残留旧切分 OCR 文本')
  assert.match(teacher, /String\(answers\[qid\] \|\| ''\)\.trim\(\)[\s\S]{0,120}' · 本题已转写'/, '切片标注本题已转写状态')
  assert.match(teacher, /info\.status === 'failed'[\s\S]{0,80}页识别失败/, '进度显示失败页')
  assert.match(teacher, /answerOwnerRef\.current = \{\}[\s\S]{0,120}setOcrStates\(\{\}\)[\s\S]{0,80}setAnswers\(\{\}\)/, '重新切分时清空旧 OCR 文本与逐页提示')
})

test('切片外扩与边框提示（服务端行为）：padVisionCrop 3.5% 外扩并夹紧边界，原始 crop 合并不被扩边干扰', () => {
  const autoAssign = require('../../../functions/student-api/lib/shared/backend/imaging/paperAutoAssign.js')
  const prompt = autoAssign.buildAutoAssignPrompt([{ question_id: 'q1', question_no: '第二题', title: '提出对策' }])
  assert.match(prompt, /必须包含作答框边框/)
  assert.match(prompt, /不能只框框内文字而把边框切掉/)
  const raw = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }],
    questions: [{ question_id: 'q1', question_no: '第二题', title: '提出对策' }],
    modelResults: {
      p1: {
        rotate: 0,
        confidence: 0.9,
        items: [
          { label: '第二题', crop: { x: 0.05, y: 0.05, width: 0.9, height: 0.3 } },
          { label: '第二题', crop: { x: 0.05, y: 0.55, width: 0.9, height: 0.3 } }
        ]
      }
    }
  })
  assert.equal(raw.assignments.length, 2, '两块分开的作答框保持两个切片，不因外扩合并')
  const splitSource = fnSource('applyPaperSplit', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(splitSource, /padVisionCrop\(crop, 0\.035\)/, '落库切片外扩 3.5% 以包含边框与边缘笔迹')
  assert.match(splitSource, /crop: splitCropOf\(entry\.crop, padBounds\[entry\.order\]\)/, '派生页使用按相邻题边界夹紧后的扩边 crop')
  assert.match(splitSource, /crop: splitCropOf\(item\.crop, padBounds\[index\]\)/, '父提交 page_assignments 同步使用扩边后的 crop')
  // 右/下额外扩边：给定位于照片右边缘附近的作答区，splitCropOf 的右/下边界应大于左/上扩边量，且不越界
  const splitSrc2 = fnSource('applyPaperSplit', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(splitSrc2, /const extra = 0\.03/, '右/下额外 3% 余量')
  assert.match(splitSrc2, /Math\.min\(maxRight, x0 \+ w0 \+ 0\.035 \+ extra\)/, '右侧边界额外外扩并夹紧相邻题边界')
  assert.match(splitSrc2, /Math\.min\(maxBottom, y0 \+ h0 \+ 0\.035 \+ extra\)/, '底部边界额外外扩并夹紧相邻题边界')
  assert.match(splitSrc2, /const maxBottom = lim && Number\.isFinite\(Number\(lim\.bottom\)\) \? Math\.min\(1, Number\(lim\.bottom\)\) : 1/, '无相邻题时底部边界仍夹紧在图片 1 以内')
  const padSrc = fnSource('padVisionCrop', ['functions/student-api/actions', 'functions/student-api'])
  assert.match(padSrc, /const left = Math\.max\(0, x0 - pad\)/, '外扩不越左/上边界')
  assert.match(padSrc, /const right = Math\.min\(1, x0 \+ w0 \+ pad\)/, '外扩不越右/下边界')
})

test('切片范围不过界：模型底边画进下一题时整段回剪归下一题；落库外扩遇相邻题不再越界', () => {
  const autoAssign = require('../../../functions/student-api/lib/shared/backend/imaging/paperAutoAssign.js')
  const questions = [
    { question_id: 'q1', question_no: 'Q2', title: '第二题' },
    { question_id: 'q2', question_no: 'Q3', title: '第三题' },
    { question_id: 'q3', question_no: 'Q4', title: '第四题' }
  ]
  // 模型把每题底边都画进下一题（如 Q2 底 0.30、Q3 顶 0.20）：旧逻辑按重叠区中点切开，
  // 上一题仍带回下一题标题栏与前半段作答；现在整段重叠归下一题（上一题底 = 下一题顶 - 0.004）。
  const plan = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }],
    questions,
    modelResults: { p1: { rotate: 0, confidence: 0.9, items: [
      { label: 'Q2', crop: { x: 0.04, y: 0.02, width: 0.9, height: 0.28 } },
      { label: 'Q3', crop: { x: 0.04, y: 0.20, width: 0.9, height: 0.30 } },
      { label: 'Q4', crop: { x: 0.04, y: 0.42, width: 0.9, height: 0.50 } }
    ] } }
  })
  const a = plan.assignments.find((x) => x.question_id === 'q1')
  const b = plan.assignments.find((x) => x.question_id === 'q2')
  const c = plan.assignments.find((x) => x.question_id === 'q3')
  assert.ok(Math.abs((a.crop.y + a.crop.height) - (b.crop.y - 0.004)) < 1e-6, '上一题底边回剪到下一题顶边前（不再占重叠区）')
  assert.ok(Math.abs((b.crop.y + b.crop.height) - (c.crop.y - 0.004)) < 1e-6, '多题连环重叠逐对回剪')
  assert.equal(b.crop.y, 0.20, '下一题顶边不动、区域完整保留')
  // 同页不同题：上下相邻时上下留边不越界；并排时左右留边不越界；同题多块互不限制
  const bounds = autoAssign.neighbourPadBounds(plan.assignments, 0.003)
  assert.ok(Math.abs(bounds[0].bottom - (b.crop.y - 0.003)) < 1e-6, '上一题底部外扩边界 = 下一题顶 - 间隙')
  assert.ok(Math.abs(bounds[1].top - (a.crop.y + a.crop.height + 0.003)) < 1e-6, '下一题顶部外扩边界 = 上一题底 + 间隙')
  assert.ok(Math.abs(bounds[1].bottom - (c.crop.y - 0.003)) < 1e-6)
  assert.equal(bounds[2].bottom, 1, '最后一题可外扩到图片底边')
  const sideBySide = autoAssign.neighbourPadBounds([
    { page_id: 'p1', question_id: 'q1', crop: { x: 0.02, y: 0.1, width: 0.45, height: 0.3 } },
    { page_id: 'p1', question_id: 'q2', crop: { x: 0.51, y: 0.1, width: 0.45, height: 0.3 } }
  ], 0.003)
  assert.ok(Math.abs(sideBySide[0].right - (0.51 - 0.003)) < 1e-6, '左右并排：右扩不进入相邻题')
  assert.ok(Math.abs(sideBySide[1].left - (0.47 + 0.003)) < 1e-6, '左右并排：左扩不进入相邻题')
  assert.equal(sideBySide[0].bottom, 1, '并排时纵向仍可自由外扩（不互相限制）')
  const sameQuestion = autoAssign.neighbourPadBounds([
    { page_id: 'p1', question_id: 'q1', crop: { x: 0.1, y: 0.1, width: 0.8, height: 0.2 } },
    { page_id: 'p1', question_id: 'q1', crop: { x: 0.1, y: 0.4, width: 0.8, height: 0.2 } }
  ], 0.003)
  assert.equal(sameQuestion[0].bottom, 1, '同题两块之间不设外扩边界（不会把同题内容夹掉）')
  // 用落库外扩的同一公式验证：外扩后上一题切片底边不超过下一题切片顶边，不再把下一题标题/作答带进上一题
  const padSplit = (crop, lim) => {
    const extra = 0.03
    const left = Math.max(lim.left, Math.max(0, crop.x - 0.035))
    const top = Math.max(lim.top, Math.max(0, crop.y - 0.035))
    const right = Math.min(lim.right, crop.x + crop.width + 0.035 + extra)
    const bottom = Math.min(lim.bottom, crop.y + crop.height + 0.035 + extra)
    return { y: top, width: Math.min(Math.max(0.02, right - left), 1 - left), height: Math.min(Math.max(0.02, bottom - top), 1 - top) }
  }
  const splitA = padSplit(a.crop, bounds[0])
  const splitB = padSplit(b.crop, bounds[1])
  assert.ok(splitA.y + splitA.height <= splitB.y + 1e-6, '外扩后上一题切片底边不超过下一题切片顶边')
  assert.ok(splitB.y - (splitA.y + splitA.height) <= 0.006, '相邻两题切片之间只留极小间隙，不留重叠')
  assert.ok(splitA.height >= a.crop.height && splitB.height >= b.crop.height, '外扩不会把原题区域变小')
  assert.ok(splitB.y <= b.crop.y && splitB.y + splitB.height >= b.crop.y + b.crop.height, '下一题原区域完整保留')
})

test('管理员清理切片与 OCR 文字：只删除切片/派生页/审核并清空 OCR 文本，保留整卷提交与原始图片并自动重切（仅管理员）', () => {
  const apiPaper = read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
  const deleteFn = apiPaper.slice(apiPaper.indexOf('async function handlePaperSubmissionDelete'), apiPaper.indexOf('async function handlePaperProcessingRetry'))
  assert.match(deleteFn, /requireStaffRole\(\[ROLES\.ADMIN\]\)/, '清理切片仅管理员可用')
  assert.match(deleteFn, /paperSubmissionLib\.isPaperSubmissionData\(d\)/, '识别整卷提交/子提交')
  assert.match(deleteFn, /asString\(d\.paper_submission_id, ''\)\.trim\(\)/, '传入子提交 id 时解析到父提交')
  assert.match(deleteFn, /parentData\.is_deleted === true[\s\S]{0,120}SUBMISSION_DELETED/, '整卷已删除时明确报错')
  assert.match(deleteFn, /q\.eq\('data->>paper_submission_id', parentId\)/, '读取全部逐题切片子提交')
  // 只删子提交/派生页/审核，不删父提交与来源原图
  assert.match(deleteFn, /deleted_reason: 'admin_clear_paper_slices'[\s\S]{0,120}answer_text: ''[\s\S]{0,80}answer_length: 0/, '软删除子提交并清空 OCR 文本')
  assert.match(deleteFn, /pd\.page_role === paperSubmissionLib\.PAPER_PAGE_ROLE_DERIVED/, '只清理派生切片页')
  assert.ok(!/markDeleted\('submission_pages', page\.id[\s\S]{0,120}source/.test(deleteFn), '不按来源页删除原始上传图片')
  assert.match(deleteFn, /markDeleted\('reviews', review\.id, \{ deleted_reason: 'admin_clear_paper_slices' \}\)/, '软删除关联审核记录')
  assert.ok(!/markDeleted\('submissions', parentId/.test(deleteFn), '不删除整卷父提交')
  assert.ok(!/page_role\.includes\('source'\)/.test(deleteFn), '不删除学员原始上传图片')
  assert.match(deleteFn, /split_done: false,[\s\S]{0,220}child_submission_ids: \[\][\s\S]{0,120}question_splits: \[\][\s\S]{0,120}page_assignments: \[\]/, '重置父提交切分结果')
  assert.match(deleteFn, /answer_text: '',[\s\S]{0,80}answer_length: 0/, '清空父提交上的 OCR 文本字段')
  assert.match(deleteFn, /state: 'queued_initial'/, '父提交回到待后台处理状态')
  assert.match(deleteFn, /auto_processing: \{[\s\S]{0,200}status: 'queued'[\s\S]{0,200}attempts: 0/, '重置后台处理状态与尝试次数')
  assert.match(deleteFn, /delete next\.is_deleted/, '父提交保持未删除')
  assert.match(deleteFn, /fireStudentPaperInternal\([\s\S]{0,160}'paper\.processing\.kick'[\s\S]{0,160}reset_attempts: true, resplit: true/, '清理后立即触发后台按新规则重新切分（发完即返回，不等整批识别跑完）')
  assert.match(deleteFn, /kept_source_pages: sourceCount/, '返回保留的原图页数')
  assert.match(deleteFn, /cleared_slices: true/, '返回已清理切片标记')
  assert.match(deleteFn, /writeAudit\(actor, 'paper\.submission\.delete'/, '清理切片写审计')

  const apiIndex = read('functions/api/index.js')
  assert.match(apiIndex, /'paper\.submission\.delete': handlePaperSubmissionDelete/, '注册管理员清理切片路由')
  const contracts = JSON.parse(read('shared/contracts/actions.json'))
  assert.deepEqual(contracts.actions['paper.submission.delete'].request.required, ['submission_id'], '清理切片契约必填 submission_id')
  assert.ok(contracts.actions['paper.submission.delete'].channels.includes('api'), '清理切片仅员工 API 通道')

  assert.match(read('src/lib/api.js'), /export const deletePaperSubmission = \(submissionId\) =>[\s\S]{0,180}'paper\.submission\.delete'/, '前端封装管理员清理切片接口')
  const teacher = read('src/pages/teacher/TeacherPaperReview.jsx')
  assert.match(teacher, /const isAdmin = Boolean\(me && me\.role === 'admin'\)/, '整卷批阅识别管理员身份')
  assert.match(teacher, /const \[deleteBusy, setDeleteBusy\] = useState\(false\)/, '清理按钮忙碌状态')
  assert.match(teacher, /async function handleDeleteSubmission\(\)/, '提供清理切片处理')
  assert.match(teacher, /await deletePaperSubmission\(submissionId\)/, '调用管理员清理接口')
  assert.match(teacher, /await load\(\)/, '清理后刷新整卷批阅（显示重新切分结果）')
  assert.ok(!/onNavigate\('#\/teacher\/queue'\)/.test(teacher.slice(teacher.indexOf('async function handleDeleteSubmission'), teacher.indexOf('async function handleOcr'))), '清理后不跳离整卷批阅页')
  assert.match(teacher, /\{isAdmin \? \([\s\S]{0,900}title="清理切片与 OCR 文字？"/, '仅管理员显示清理按钮与二次确认')
  assert.match(teacher, /只删除当前按题切片、切片上的 OCR 转写文字与审核记录，保留学员原始提交图片；随后自动按新规则重新判方向并切分。/, '确认文案说明只删切片与 OCR 文字、保留原图并重切')
  assert.match(teacher, /删除切片与OCR文字/, '按钮文案')
  assert.match(teacher, /okButtonProps=\{\{ danger: true \}\}/, '清理确认按钮为危险样式')
  assert.ok(!/deletePaperSubmission/.test(read('src/pages/student/StudentPaperDetail.jsx')), '学员端不使用管理员清理接口')
})

test('去水印功能已全部移除：不再做水印检测/擦除/水印提示，旋转与可选去边保持原像素内容', () => {
  const orientation = require('../../../functions/student-api/lib/shared/backend/imaging/paperOrientation.js')
  const orientationLibSrc = read('shared/backend/imaging/paperOrientation.js')
  const autoAssignSrc = read('shared/backend/imaging/paperAutoAssign.js')
  const serverSrc = SERVER
  assert.ok(!/eraseWatermarkRgba|ERASE_DEFAULTS|watermarkMaxTrimRatio|isWatermarkWhite|eraseWatermark/i.test(orientationLibSrc), '图片方向库移除水印擦除与水印带裁剪实现')
  assert.equal(orientation.eraseWatermarkRgba, undefined, '不再导出 eraseWatermarkRgba')
  assert.equal(orientation.ERASE_DEFAULTS, undefined, '不再导出 ERASE_DEFAULTS')
  assert.ok(!/水印|watermark/i.test(autoAssignSrc), '归属提示词不再包含水印处理要求')
  assert.ok(!/eraseWatermarkRgba|ERASE_DEFAULTS|auto_watermark|水印/i.test(serverSrc), '后台处理不再记录/调用水印擦除')
  assert.match(autoAssignSrc, /已经由系统转正（未裁切页面边缘/, '提示词说明图片已转正且未裁切')
  // 白底上的白色水印块不再被处理（原样保留）；旋转只做方向，不改动像素内容
  const w = 120
  const h = 90
  const rgba = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i += 1) {
    rgba[i * 4] = 246
    rgba[i * 4 + 1] = 246
    rgba[i * 4 + 2] = 246
    rgba[i * 4 + 3] = 255
  }
  for (let y = 30; y < 50; y += 1) {
    for (let x = 30; x < 90; x += 1) {
      const i = (y * w + x) * 4
      rgba[i] = 250
      rgba[i + 1] = 250
      rgba[i + 2] = 250
    }
  }
  const jpeg = require('jpeg-js')
  const encoded = jpeg.encode({ data: Buffer.from(rgba), width: w, height: h }, 95)
  const url = 'data:image/jpeg;base64,' + Buffer.from(encoded.data).toString('base64')
  const turned = orientation.rotateAndTrimJpegDataUrl(url, 180)
  assert.equal(turned.rotated, true, '180° 正常旋转')
  assert.equal(turned.trimmed, false, '默认不裁页面边缘')
  assert.equal(turned.width, w)
  assert.equal(turned.height, h)
  assert.equal(turned.erased, undefined, '结果不再包含 erased')
  assert.equal(turned.watermark, undefined, '结果不再包含 watermark')
  const decoded = jpeg.decode(Buffer.from(turned.dataUrl.split(',')[1], 'base64'), { useTArray: true })
  let whiteCount = 0
  for (let i = 0; i < decoded.width * decoded.height; i += 1) {
    const idx = i * 4
    if (decoded.data[idx] >= 240 && decoded.data[idx + 1] >= 240 && decoded.data[idx + 2] >= 240) whiteCount += 1
  }
  assert.ok(whiteCount >= 1900, '白色水印块原样保留（未擦除/未提亮纸面，白色像素约 2000+，实际 ' + whiteCount + '）')
})

test('重新切分成功/失败有明确提示：自动轮询到完成弹成功提示并显示结果，失败弹错误提示', () => {
  const teacher = read('src/pages/teacher/TeacherPaperReview.jsx')
  // 操作结果提示：允许 antd 静态 message 或统一反馈桥（notifySuccess/notifyError/notifyInfo）——
  // 统一桥走 App.useApp 上下文，主题/语言与弹层一致；两种都算「有明确提示」
  assert.ok(/import \{[^}]*\bmessage\b[^}]*\} from 'antd'/.test(teacher) || /from '\.\.\/\.\.\/lib\/uiFeedback\.js'/.test(teacher), '引入操作结果提示（antd message 或统一反馈桥）')
  assert.match(teacher, /const resplitWatchRef = useRef\(false\)/, '记录是否正在等待重新切分结果')
  assert.match(teacher, /const notifyResplitState = useCallback\(\(data\) => \{/, '提供重新切分状态提示函数')
  assert.match(teacher, /if \(parentData\.split_done === true\) \{[\s\S]{0,1000}const mode = resplitWatchRef\.current[\s\S]{0,120}resplitWatchRef\.current = false[\s\S]{0,600}重新切分完成[\s\S]{0,140}已生成 \$\{count\} 题切片/, '切分完成提示生成题切片数（重试时提示后台处理完成；先记下 mode 再清标记）')
  assert.match(teacher, /uncoveredNos\.length > 0 \? `（\$\{uncoveredNos\.join\('、'\)\} 未识别到作答区域，未生成切片）` : ''/, '完成提示里说明哪些题没识别到作答区域')
  assert.match(teacher, /(?:message\.success|notifySuccess)\(text\)/, '切分完成用 success 提示')
  assert.match(teacher, /String\(processingInfo\.status \|\| ''\) === 'failed'[\s\S]{0,320}重新切分失败[\s\S]{0,160}(?:message\.error|notifyError)\(text\)/, '切分失败提示原因并用 error 弹窗')
  assert.match(teacher, /resplitWatchRef\.current = 'resplit'[\s\S]{0,420}await resplitPaperSubmission\(submissionId\)/, '开始重新切分时先开启结果监听再调用接口')
  assert.match(teacher, /resplitWatchRef\.current = 'resplit'[\s\S]{0,500}await deletePaperSubmission\(submissionId\)[\s\S]{0,320}(?:message\.info|notifyInfo)\('已清理切片并开始重新切分，完成后会自动提示新切片结果…'\)/, '清理切片后同样开启监听并提示将自动通知')
  assert.match(teacher, /已清理切片与 OCR 识别文字，保留原始提交图片，正在按新规则重新切分…（切分完成后会自动提示）/, '清理切片横幅说明完成后会提示')
  assert.match(teacher, /resplitWatchRef\.current = 'retry'[\s\S]{0,420}await retryPaperProcessingIssue\(submissionId\)/, '重试后台处理同样开启完成提示')
  assert.match(teacher, /(?:message\.info|notifyInfo)\('已重新启动后台处理，完成后会自动提示切片结果…'\)/, '重试后台处理立即给 info 提示')
  assert.match(teacher, /(?:message\.info|notifyInfo)\('已开始重新切分，完成后会自动提示新切片结果…'\)/, '开始重新切分立即给 info 提示')
  assert.match(teacher, /(?:message\.info|notifyInfo)[\s\S]{0,260}setRetryNotice\(\{ tone: 'info', text: '已开始重新切分（重新判方向\/转正并识别题目与裁切），页面每几秒自动刷新；切分成功后会自动提示' \}\)/, '页内横幅同步显示切分中与将自动提示')
  assert.match(teacher, /const data = await getPaperSubmissionForTeacher\(submissionId\)\n      setState\(\{ loading: false, error: null, data: data \|\| null \}\)\n      notifyResplitState\(data\)/, '手动刷新/加载时也检查切分是否完成')
  assert.match(teacher, /setState\(\{ loading: false, error: null, data: data \|\| null \}\)\n            notifyResplitState\(data\)\n            schedule\(\)/, '自动轮询拿到数据后触发完成/失败提示')
  assert.match(teacher, /resplitWatchRef\.current = false/, '失败/完成后停止监听避免重复提示')
  // 停止分发旧提示时需清空监听标记
  assert.match(teacher, /catch \(error\) \{[\s\S]{0,120}resplitWatchRef\.current = false/, '重新切分请求本身失败时也关闭监听')
})

test('切片缩略图显示修复：裁切内层图不再被页面 CSS 的 max-height/object-fit:contain 缩小居中（右侧被裁真正原因）', () => {
  const crop = read('src/components/CroppedAnswerImage.jsx')
  const css = read('src/styles.css')
  const teacher = read('src/pages/teacher/TeacherPaperReview.jsx')
  const grading = read('src/features/grading/gradingPresentation.jsx')
  const reports = read('src/features/report/paperReportsView.jsx')
  // 根因：缩略图 CSS 用后代选择器命中按 100/crop.width% 拉伸的内层 img，max-height + object-fit:contain 把它缩小居中
  assert.ok(!/\.teacher-paper-review__page img\s*\{/.test(css), '缩略图 CSS 不再用后代选择器命中裁切内层图片')
  assert.match(css, /\.teacher-paper-review__page > img\s*\{/, '缩略图样式只作用于无裁切的直接 img')
  assert.match(css, /\.cropped-answer-image img \{[\s\S]{0,140}max-height: none;[\s\S]{0,80}object-fit: fill;/, '裁切内层图片 CSS 兜底关闭 max-height/object-fit')
  // 内层图在 baseImgStyle 之后显式覆盖：铺满裁切窗口、关闭 max-height/object-fit
  assert.match(crop, /const positionImgStyle = Object\.assign\(\{\}, baseImgStyle, \{[\s\S]{0,520}maxWidth: 'none',[\s\S]{0,160}maxHeight: 'none',[\s\S]{0,160}objectFit: 'fill',[\s\S]{0,420}\(100 \/ crop\.width\)\.toFixed\(4\)/, '内层图显式关闭外部 max-height/object-fit 并按 100/crop.width% 铺开')
  assert.match(crop, /delete containerStyle\.maxHeight[\s\S]{0,120}delete containerStyle\.maxWidth/, '裁切容器不接受 maxHeight/maxWidth 压缩比例')
  assert.match(crop, /aspectRatio: .*cropWidthPx.*cropHeightPx/, '裁切容器严格按 crop 宽高比展示')
  // 调用方：不再给裁切组件传 maxHeight / imgStyle contain，改用外层滚动容器限制高度
  assert.ok(!/style=\{\{ maxHeight: 280 \}\}/.test(teacher), '整卷批阅不再给裁切容器传 maxHeight')
  assert.ok(!/imgStyle=\{\{ maxHeight: 240, objectFit: 'contain'/.test(grading), 'AI 初批不再把 maxHeight/contain 传给裁切图')
  assert.ok(!/imgStyle=\{\{ maxHeight: 220, objectFit: 'contain'/.test(reports), '报告不再把 maxHeight/contain 传给裁切图')
  assert.match(grading, /<div style=\{\{ maxHeight: 240, overflow: 'auto' \}\}>\s*<CroppedAnswerImage/, 'AI 初批用外层滚动容器限制高度')
  assert.match(reports, /<div style=\{\{ maxHeight: 220, overflow: 'auto' \}\}>\s*<CroppedAnswerImage/, '报告用外层滚动容器限制高度')
})

test('AI 初批提交不再被挤出：列表先取全量再过滤排序截断，软删除行不占配额', () => {
  const api = read('functions/api/handlers/submission.js')
  const listFn = api.slice(api.indexOf('async function handleSubmissionList'), api.indexOf('async function handleSubmissionGet'))
  assert.match(listFn, /const rows = \(await queryAll\('submissions'\)\)\.slice\(\)\.sort\(function \(a, b\) \{/, '列表按 id 游标取全量提交后在内存按更新时间倒序')
  assert.ok(!/q\.order\('updated_at', \{ ascending: false \}\)\.limit\(limit\)/.test(listFn), '不能先 limit 再过滤（软删除切片/子提交会挤掉更早的有效提交）')
  assert.match(listFn, /if \(filtered\.length > limit\) filtered = filtered\.slice\(0, limit\)/, '过滤完成后再按 limit 截断')
  assert.match(listFn, /if \(filtered\.length > limit\) filtered = filtered\.slice\(0, limit\)/, '过滤完成后再按 limit 截断')
  assert.match(api, /function createSubmissionHandlers\(deps\)[\s\S]{0,1200}queryAll,/, '提交 handler 工厂解构注入 queryAll')
  const gradePage = pageText('src/pages/AiGradePage.jsx')
  assert.match(gradePage, /listSubmissions\(\{ scope: 'all', limit: 200 \}\)/, 'AI 初批页拉取上限提高到 200，避免近期整卷切片/测试记录挤出学员提交')
})

test('管理员恢复旧版误删的整卷提交：找回父提交与来源原图页、清空软删标记、重置并重新切分', () => {
  const apiPaper = read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
  const restoreFn = apiPaper.slice(apiPaper.indexOf('async function handlePaperSubmissionRestore'), apiPaper.indexOf('async function handlePaperProcessingIssues'))
  assert.match(restoreFn, /requireStaffRole\(\[ROLES\.ADMIN\]\)/, '恢复误删整卷提交仅管理员可用')
  assert.match(restoreFn, /q\.eq\('data->>deleted_reason', 'admin_delete_paper_submission'\)/, '按旧版删除原因找回被误删记录')
  assert.match(restoreFn, /d\.is_deleted === true && paperSubmissionLib\.isPaperSubmissionData\(d\)/, '只恢复整卷父提交（不单独恢复逐题切片）')
  assert.match(restoreFn, /if \(existingData\.deleted_reason !== 'admin_delete_paper_submission'\) \{[\s\S]{0,120}SUBMISSION_NOT_RESTORABLE/, '非旧版误删记录明确拒绝')
  assert.match(restoreFn, /delete next\.is_deleted[\s\S]{0,260}delete next\.deleted_reason/, '恢复父提交时清空软删标记')
  assert.match(restoreFn, /next\.split_done = false[\s\S]{0,220}next\.page_assignments = \[\][\s\S]{0,220}next\.state = 'queued_initial'/, '父提交重置为待后台重新切分')
  assert.match(restoreFn, /next\.auto_processing = \{[\s\S]{0,120}status: 'queued'/, '重置后台处理状态')
  assert.match(restoreFn, /Number\(data\.page_count\) \|\| 0/, '恢复原图页数记录')
  assert.match(restoreFn, /q\.eq\('data->>submission_id', parentId\)/, '读取该整卷下的来源页面')
  assert.match(restoreFn, /pd\.deleted_reason === 'admin_delete_paper_submission' && pd\.page_role !== paperSubmissionLib\.PAPER_PAGE_ROLE_DERIVED/, '只恢复来源原图页，派生切片继续作废')
  assert.match(restoreFn, /clearDeleted\('submission_pages', page\.id\)/, '清空来源原图页软删标记')
  assert.match(restoreFn, /fireStudentPaperInternal\([\s\S]{0,200}'paper\.processing\.kick'[\s\S]{0,200}reset_attempts: true, resplit: true/, '恢复后立即触发后台重新判方向并切分（发完即返回）')
  assert.match(restoreFn, /writeAudit\(actor, 'paper\.submission\.restore'/, '恢复操作写审计')
  assert.match(restoreFn, /restored_total: restored\.length, restored_pages: restoredPages/, '返回恢复统计')
  const idx = read('functions/api/index.js')
  assert.match(idx, /'paper\.submission\.restore': handlePaperSubmissionRestore/, '注册恢复路由')
  const contracts = JSON.parse(read('shared/contracts/actions.json'))
  assert.deepEqual(contracts.actions['paper.submission.restore'].request.required, [], '恢复接口无必填参数')
  assert.deepEqual(contracts.actions['paper.submission.restore'].request.optional, ['submission_id', 'paper_submission_id'], '恢复接口可选指定提交')
  assert.ok(contracts.actions['paper.submission.restore'].channels.includes('api'), '恢复接口仅员工 API 通道')
  assert.match(read('src/lib/api.js'), /export const restoreDeletedPaperSubmissions = \(submissionId\) =>[\s\S]{0,160}'paper\.submission\.restore'/, '前端封装恢复接口')
  const adminOps = read('src/pages/admin/AdminOps.jsx')
  assert.match(adminOps, /restoreDeletedPaperSubmissions/, '运行状态页导入恢复接口')
  assert.match(adminOps, /async function handleRestoreDeleted\(\)/, '提供恢复处理函数')
  assert.match(adminOps, /title="恢复被旧版误删的整卷提交？"/, '恢复按钮二次确认')
  assert.match(adminOps, /恢复误删的整卷提交/, '管理员可点击恢复误删整卷提交')
  assert.match(adminOps, /已恢复 \$\{total\} 份误删整卷提交/, '恢复后提示份数与原图页数')
  assert.ok(!/restoreDeletedPaperSubmissions/.test(read('src/pages/student/StudentPaperDetail.jsx')), '学员端不使用恢复接口')
})

test('后台队列候选扫描不再被历史已完成整卷挤出：按 id 游标分页扫全量再过滤取最旧；整卷批阅页自动轮询待切分记录', () => {
  const server = SERVER
  const start = server.indexOf('async function listPaperQueueCandidates')
  const end = server.indexOf('async function countPendingPaperQueue', start)
  const fn = server.slice(start, end)
  assert.match(fn, /async function listPaperQueueCandidates\(limit\)/, '候选扫描函数')
  assert.match(fn, /if \(lastId\) builder = builder\.gt\('id', lastId\)/, '按 id 游标分页扫描（避免只取前 N 行）')
  assert.match(fn, /builder\.order\('id', \{ ascending: true \}\)\.limit\(200\)/, '每页 200 行扫完为止')
  assert.match(fn, /paperBgEligible\(\{ id: row\.id, data: d, updated_at: row\.updated_at \}, paperBgAutoOf\(d\)\)/, '在内存中按可处理条件过滤（排除已完成/已删除/失败到上限）')
  assert.match(fn, /eligible\.sort\(function \(a, b\) \{/, '过滤后再按更新时间升序取最旧待处理')
  assert.match(fn, /return eligible\.slice\(0, max\)/, '按 limit 截断')
  assert.ok(!/\.eq\('data->>submission_mode', paperSubmissionLib\.PAPER_SUBMISSION_MODE\)\s*\n\s*\.order\('updated_at'/.test(fn), '不能先按 updated_at 取前 N 行再过滤')
  assert.match(server, /async function runPaperQueueWorker\(options\)[\s\S]{0,800}listPaperQueueCandidates\(20\)/, '队列 worker 用候选扫描领取任务')
  assert.match(server, /const pending = await countPendingPaperQueue\(\)[\s\S]{0,120}if \(pending > 0\) schedulePaperQueueContinuation\(250\)/, '仍有候选时安排续跑')

  const teacher = read('src/pages/teacher/TeacherPaperReview.jsx')
  assert.match(teacher, /const paperPending = Boolean\([\s\S]{0,200}parent\.split_done !== true[\s\S]{0,80}!processingFailed/, '整卷未切分且未失败时识别为处理中')
  assert.match(teacher, /useEffect\(\(\) => \{[\s\S]{0,400}getPaperSubmissionForTeacher\(submissionId\)[\s\S]{0,300}schedule\(\)[\s\S]{0,80}\}, 4000\)/, '整卷批阅页每 4 秒自动轮询待切分记录')
  assert.match(teacher, /if \(!signedIn \|\| !submissionId \|\| !\(paperPending \|\| waitingReset\)\) return undefined/, '未切分完成或等待后端重置时轮询；失败后停止等待手动重试')
  // 点击「重新切分/清理切片」后立即刷新到的可能还是旧的 split_done=true 数据：
  // 必须等看到后端把 split_done 置回 false（resetSeenRef）才允许按完成提示，否则误报「重新切分完成」并停止轮询，页面看起来卡住
  assert.match(teacher, /const resetSeenRef = useRef\(false\)/, '记录是否已看到后端重置 split_done')
  assert.match(teacher, /if \(!resetSeenRef\.current\) \{[\s\S]{0,700}resetWaitsRef\.current \+= 1[\s\S]{0,900}return/, '未看到后端重置前不报完成、继续轮询')
  assert.match(teacher, /if \(parentData\.split_done !== true\) \{[\s\S]{0,160}resetSeenRef\.current = true/, '看到 split_done=false 后标记已重置')
  assert.match(teacher, /resetSeenRef\.current = false\s*\n\s*resetWaitsRef\.current = 0\s*\n\s*setWaitingReset\(true\)/, '重新切分/清理切片开始时进入等待重置状态')
  assert.match(teacher, /waitingReset && !paperPending \? \([\s\S]{0,260}正在启动后台重新切分…/, '等待重置期间显示「正在启动后台重新切分…」而不是空白或旧切片')
  assert.match(teacher, /resetWaitsRef\.current > 18[\s\S]{0,260}后台还没有开始重新切分/, '超时未重置明确提示再点一次，不无限等待')
  assert.match(teacher, /正在后台切分整卷…/, '处理中显示「正在后台切分整卷」进度提示（不再是点了没反应）')
  assert.match(teacher, /const pendingDonePages = Number\(processing\.done_pages\) \|\| 0/, '进度提示显示已识别页数')
  assert.match(teacher, /const pendingTotalPages = Number\(processing\.total_pages\) \|\| Number\(parent && parent\.page_count\) \|\| 0/, '进度提示显示总页数')
  // 个别题未识别到作答区域：不再整卷失败卡住，页面用黄色提示列出题号，其余题照常显示切片
  assert.match(teacher, /const uncoveredNos = parent && parent\.split_done === true && Array\.isArray\(processing\.uncovered_question_nos\)/, '读取后端记录的未识别题号')
  assert.match(teacher, /message=\{`有 \$\{uncoveredNos\.length\} 题未识别到作答区域（\$\{uncoveredNos\.join\('、'\)\}），这些题没有生成切片`\}/, '页面提示哪些题没有生成切片')
  assert.match(teacher, /其余题目已按识别结果正常切分，可以先批阅/, '提示其余题目可先批阅')
})

test('待处理队列只装活动任务：完成/失败到上限即离开队列，提交/重切/重试/恢复重新入队', () => {
  const server = SERVER
  const apiPaper = read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
  // 入队/离队生命周期
  assert.match(server, /state: 'queued_initial',\s*queue_active: true,\s*submitted_at: at/, '提交整卷进入队列写 queue_active=true')
  assert.match(server, /split_done: true,\s*queue_active: false,/, '切分完成离开待处理队列（queue_active=false）')
  assert.match(server, /split_done: false,\s*queue_active: true,/, '重新切分重新入队')
  assert.match(server, /async function paperBgSetQueueActive\(db, submissions, parentId, active\)/, '提供队列活跃标记维护函数')
  assert.match(server, /const exhausted = attempts >= PAPER_MAX_ATTEMPTS[\s\S]{0,160}queue_active: exhausted \? false : true/, '失败到上限离开队列，未到上限保持在队列')
  assert.match(server, /await paperBgSetQueueActive\(db, submissions, id, true\)/, '实际处理开始/手动重试时重新标记在队列中')
  // 候选只查活动任务
  const candStart = server.indexOf('async function listPaperQueueCandidates')
  const candEnd = server.indexOf('async function countPendingPaperQueue', candStart)
  const cand = server.slice(candStart, candEnd)
  assert.match(cand, /\.eq\('data->>queue_active', 'true'\)/, '候选查询只取 queue_active=true 的活动整卷，不再把历史已完成整卷拉进队列')
  assert.match(cand, /\.eq\('data->>state', 'queued_initial'\)/, '活动任务仍限定 queued_initial')
  assert.ok(cand.indexOf("queue_active', 'true'") < cand.indexOf('.gt('), '在 SQL 层过滤活跃标记后再分页')
  // 管理员清理切片/恢复误删重新入队
  const deleteFn = apiPaper.slice(apiPaper.indexOf('async function handlePaperSubmissionDelete'), apiPaper.indexOf('async function handlePaperSubmissionRestore'))
  assert.match(deleteFn, /split_done: false,\s*queue_active: true,/, '管理员清理切片重置后重新入队')
  const restoreFn = apiPaper.slice(apiPaper.indexOf('async function handlePaperSubmissionRestore'), apiPaper.indexOf('async function handlePaperProcessingIssues'))
  assert.match(restoreFn, /next\.split_done = false\s*next\.queue_active = true/, '恢复误删整卷重新入队')
  // 失败到上限的记录不再被 eligibility 当成活动任务
  assert.match(server, /if \(status === 'failed'\) \{[\s\S]{0,160}attempts >= PAPER_MAX_ATTEMPTS/, '失败到上限不再自动重跑')
})

test('整卷发布题目读取不再被班级历史发布记录挤出：按 id 游标分页读全部班级 assignment 再滤本卷题目', () => {
  const server = SERVER
  const ctxStart = server.indexOf('async function loadPaperContextForStudent')
  const ctxEnd = server.indexOf('function failPaperContext', ctxStart)
  const fn = server.slice(ctxStart, ctxEnd)
  assert.match(fn, /let lastAssignmentId = ''[\s\S]{0,400}for \(let page = 0; page < 50; page \+= 1\) \{/, '发布记录按 id 游标分页读取（不再只取前 200 条）')
  assert.match(fn, /if \(lastAssignmentId\) pageQuery = pageQuery\.gt\('id', lastAssignmentId\)/, '分页游标 gt id')
  assert.match(fn, /\.order\('id', \{ ascending: true \}\)\.limit\(200\)/, '每页 200 条按 id 升序')
  assert.match(fn, /if \(rows\.length < 200\) break[\s\S]{0,120}lastAssignmentId = String\(rows\[rows\.length - 1\]\.id \|\| ''\)/, '读完短页结束，否则推进游标')
  assert.ok(!/const assignmentRes = await db\s*\.from\(assignments\)[\s\S]{0,160}\.limit\(200\)\s*\n\s*if \(assignmentRes\.error\)/.test(fn), '不再单次 limit 200 就结束取班级发布记录')
  assert.match(fn, /if \(d\.paper_id && String\(d\.paper_id\) !== safePaperId\) return/, '仍按本卷过滤')
  // 派生页记录来源页是否有原图
  const serverAll = SERVER
  assert.match(serverAll, /source_has_original_image: Boolean\(String\(sourceData\.original_image_data \|\| ''\)\.trim\(\)\)/, '派生切片记录来源页是否保存原图')
})

test('旧版无原图提示：整卷批阅页与切片预览标明原图缺失无法恢复边缘', () => {
  const teacher = read('src/pages/teacher/TeacherPaperReview.jsx')
  const preview = read('src/components/SliceImagePreview.jsx')
  assert.match(teacher, /page\.source_has_original_image === false \? ' · 原图缺失（旧版上传，此前裁掉的边缘无法恢复）'/, '切片说明标明旧版原图缺失')
  assert.match(teacher, /const legacyNoOriginalPages = \[\][\s\S]{0,400}page\.source_has_original_image === false\) legacyNoOriginalPages\.push\(page\)/, '汇总需要提示的旧版页面')
  assert.match(teacher, /legacyNoOriginalPages\.length > 0 \? \(\s*<Alert[\s\S]{0,400}未保存原始上传图[\s\S]{0,260}无法恢复缺失边缘[\s\S]{0,120}请让学员重新上传整卷/, '顶部 Alert 提示旧版页面无法恢复被裁边缘')
  assert.match(preview, /source\.source_has_original_image === false \? <Tag color="warning">原图缺失（旧版上传，边缘不可恢复）<\/Tag>/, '切片预览标签说明原图缺失')
})

test('历史记录/软删除记录不再挤占固定 limit（学员端与报告聚合）：所有列表/子提交/页面查询先按 id 游标分页再过滤排序截断', () => {
  const kernel = read('functions/student-api/kernel.js')
  const server = SERVER
  assert.match(kernel, /async function queryAllRows\(db, tableName, apply, maxPages\)/, '学员端提供按 id 游标分页读取全部匹配行的 helper')
  assert.match(kernel, /builder\.order\('id', \{ ascending: true \}\)\.limit\(pageSize\)[\s\S]{0,120}builder\.gt\('id', lastId\)/, '游标分页实现（严格大于上一页最后 id）')
  assert.match(kernel, /if \(rows\.length < pageSize\) break/, '短页结束翻页')
  assert.match(kernel, /queryAllRows,/, '导出 queryAllRows')
  assert.match(server, /  queryAllRows,\n  queryRowsOrEmpty,/, 'actions 解构注入 queryAllRows')

  const listStart = server.indexOf('async function actionSubmissionList')
  const listEnd = server.indexOf('async function actionSubmissionGet', listStart)
  const listFn = server.slice(listStart, listEnd)
  assert.match(listFn, /const allRows = await queryAllRows\(db, submissions, function \(q\) \{[\s\S]{0,120}q\.eq\('data->>student_uid', ctx\.uid\)/, '学员提交列表全量分页读取本人记录')
  assert.ok(!/\.eq\('data->>student_uid', ctx\.uid\)\s*\n\s*\.order\('updated_at', \{ ascending: false \}\)\s*\n\s*\.limit\(limit\)/.test(listFn), '不再先按 limit 截断再内存过滤软删除/子提交')
  assert.match(listFn, /\.sort\(function \(a, b\) \{[\s\S]{0,260}\.slice\(0, limit\)\s*\n\s*\.map\(projectRow\)/, '先过滤再排序后截断 limit')
  assert.match(listFn, /const childRows = await queryAllRows\(db, submissions, function \(q\) \{[\s\S]{0,120}paper_submission_id/, '列表汇总子提交也全量分页读取')

  const assignStart = server.indexOf('async function actionAssignmentList')
  const assignFn = server.slice(assignStart, listStart)
  assert.match(assignFn, /const mySubRows = await queryAllRows\(db, submissions, function \(q\) \{[\s\S]{0,120}student_uid/, '作业列表「我的提交」徽标全量分页读取')
  assert.match(assignFn, /if \(ta !== tb\) return ta < tb \? 1 : -1/, '按更新时间倒序取最新提交')

  const reportStart = server.indexOf('async function actionReportPaperGet')
  const reportEnd = server.indexOf('async function actionReportSubmissionGet', reportStart)
  const reportFn = server.slice(reportStart, reportEnd > reportStart ? reportEnd : reportStart + 40000)
  assert.match(reportFn, /const mySubmissions = await queryAllRows\(db, submissions, function \(q\) \{[\s\S]{0,120}student_uid/, '学员报告聚合全量分页读取本人提交')
  assert.match(reportFn, /if \(d\.is_deleted === true\) return false\s*\n\s*if \(String\(d\.question_id/, '报告候选过滤软删除提交')
  assert.match(reportFn, /questionRows = await queryAllRows\(db, questions, function \(q\) \{[\s\S]{0,120}paper_id/, '报告题目清单全量分页读取')

  const loadPagesStart = server.indexOf('async function loadPagesOfSubmission')
  const loadPagesFn = server.slice(loadPagesStart, server.indexOf('async function loadPaperSourcePages', loadPagesStart))
  assert.match(loadPagesFn, /const rows = await queryAllRows\(db, pagesTable, function \(q\) \{[\s\S]{0,120}submission_id/, '页面列表全量分页读取')

  const discardStart = server.indexOf('async function discardPaperChildren')
  const discardFn = server.slice(discardStart, server.indexOf('function paperParentResetSplitPatch', discardStart))
  assert.match(discardFn, /const rows = await queryAllRows\(db, submissionsTable, function \(q\) \{[\s\S]{0,120}paper_submission_id/, '作废旧子提交全量分页读取')

  const viewStart = server.indexOf('async function buildPaperSubmissionView')
  const viewFn = server.slice(viewStart, viewStart + 6000)
  assert.match(viewFn, /const parentAll = await queryAllRows\(db, submissions, function \(q\) \{/, '整卷视图父提交全量分页读取')
  assert.match(viewFn, /const childAll = await queryAllRows\(db, submissions, function \(q\) \{[\s\S]{0,120}paper_submission_id/, '整卷视图子提交全量分页读取')
  assert.ok(!/\.eq\('data->>paper_submission_id', parentRow\.id\)\s*\n\s*\.limit\(100\)/.test(server), '整卷子提交查询不再固定 limit(100)')
  assert.ok(!/\.eq\('data->>paper_submission_id', parentId\)\s*\n\s*\.limit\(100\)/.test(server), '重切/删除/保护等子提交查询不再固定 limit(100)')
  assert.ok(!/\.eq\('data->>paper_submission_id', submissionId\)\s*\n\s*\.limit\(100\)/.test(server), '学员删除整卷子提交查询不再固定 limit(100)')
  assert.match(server, /async function paperBgResplitGuard\(db, submissions, parentId\) \{\n  const childAll = await queryAllRows/, '重切保护全量检查子提交（避免漏判已有批改内容）')
})

test('历史记录/软删除记录不再挤占固定 limit（API 端）：列表、整卷子提交、报告、发布去重、班级成员全部先分页再过滤', () => {
  const apiPaper = read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
  const apiReport = read('functions/api/handlers/report.js')
  const apiAdmin = read('functions/api/handlers/admin.js')
  // 试卷/题目/作业列表过滤后再截断
  assert.match(apiPaper, /const allPapers = await queryAll\('papers'\)[\s\S]{0,520}\.slice\(0, MAX_LIMIT\)/, '试卷列表先分页过滤软删再排序截断')
  assert.match(apiPaper, /const rawRows = await queryAll\('questions', function \(q\) \{[\s\S]{0,700}\.slice\(0, limit\)/, '题目列表先分页过滤软删/草稿再排序截断')
  assert.match(apiPaper, /const allAssignments = await queryAll\('assignments'\)[\s\S]{0,900}\.slice\(0, limit\)/, '作业列表先按可见班级过滤再排序截断')
  // 整卷子提交查询
  assert.match(apiPaper, /const childRows = await queryAll\('submissions', function \(q\) \{[\s\S]{0,160}paper_submission_id/, '老师端整卷批阅子提交全量分页')
  assert.match(apiPaper, /const childRows = await queryAll\('submissions', function \(q\) \{[\s\S]{0,160}paper_submission_id/, '同步整卷汇总子提交全量分页')
  const rollupSrc = apiPaper.slice(apiPaper.indexOf('async function syncPaperParentRollup'), apiPaper.indexOf('async function', apiPaper.indexOf('async function syncPaperParentRollup') + 10))
  assert.match(rollupSrc, /await queryAll\('submissions', function \(q\) \{[\s\S]{0,120}paper_submission_id/, '汇总子提交全量分页')
  const getStart = apiPaper.indexOf('async function handlePaperSubmissionGet')
  const getFn = apiPaper.slice(getStart, apiPaper.indexOf('async function listAllSubmissions', getStart))
  assert.match(getFn, /await queryAll\('submissions', function \(q\) \{[\s\S]{0,120}paper_submission_id/, '批阅页子提交全量分页')
  assert.match(getFn, /const pages = await queryAll\('submission_pages', function \(q\) \{[\s\S]{0,160}submission_id/, '批阅页子提交页面全量分页')
  assert.match(getFn, /await queryAll\('questions', function \(q\) \{[\s\S]{0,120}paper_id/, '批阅页题目全量分页')
  // 发布去重/整卷发布
  assert.match(apiPaper, /const existing = await queryAll\('assignments', function \(q\) \{[\s\S]{0,120}class_id/, '单题发布重复检查全量分页')
  assert.match(apiPaper, /const existing = await queryAll\('assignments', function \(q\) \{[\s\S]{0,120}class_id[\s\S]{0,220}const existingByQid/, '整卷发布已发布题目检查全量分页')
  // 切片排序
  const reorderStart = apiPaper.indexOf('async function handlePaperSliceReorder')
  const reorderFn = apiPaper.slice(reorderStart, apiPaper.indexOf('async function handlePaperSubmissionDelete', reorderStart))
  assert.match(reorderFn, /await queryAll\('submission_pages', function \(q\) \{[\s\S]{0,120}submission_id/, '切片排序页面全量分页')
  // 报告
  assert.match(apiReport, /const mySubmissions = studentUid[\s\S]{0,420}queryAll\('submissions', function \(q\) \{[\s\S]{0,300}\.filter\(function \(row\) \{[\s\S]{0,160}d\.is_deleted !== true/, '报告聚合学员提交全量分页并过滤软删除')
  assert.match(apiReport, /if \(d\.is_deleted === true\) return false\s*\n\s*if \(asString\(d\.question_id/, '报告候选过滤软删除提交')
  assert.match(apiReport, /const allReportRows = await queryAll\(AI_REPORTS_TABLE\)[\s\S]{0,800}\.slice\(0, MAX_LIMIT\)/, 'AI 报告列表先分页过滤删除再截断')
  assert.match(apiReport, /await queryAll\('questions', function \(q\) \{[\s\S]{0,120}paper_id/, '报告题目清单全量分页')
  // 管理员
  assert.match(apiAdmin, /const rows = \(await queryAll\('class_members', function \(q\) \{[\s\S]{0,120}class_id/, '班级成员列表全量分页（不再固定 200 上限）')
  assert.match(apiAdmin, /const existing = await queryAll\('students', function \(q\) \{[\s\S]{0,120}class_id/, '重复学员检查全量分页')
})

test('切图准确性校验层：输出前二次视觉校对 + 校对结果合并 + 同页跨题重叠切开', () => {
  const autoAssign = require('../../../functions/student-api/lib/shared/backend/imaging/paperAutoAssign.js')
  const sharedSrc = read('shared/backend/imaging/paperAutoAssign.js')
  const server = SERVER
  const questions = [
    { question_id: 'q1', question_no: '第一题', title: '归纳概括' },
    { question_id: 'q2', question_no: '第二题', title: '提出对策' },
    { question_id: 'q3', question_no: '第三题', title: '综合分析' }
  ]
  // 1) 初始提示词强调题与题边界：不得框入下一题标题栏/分栏条、不得漏题或并题
  const prompt = autoAssign.buildAutoAssignPrompt(questions)
  assert.match(prompt, /题与题的边界——严防切多 \/ 切少/, '初始提示词强调严防切多/切少')
  assert.match(prompt, /不得包含任何「第X题」标题栏、题号条、粉色\/彩色分栏条或分隔条/, '初始提示词禁止框入下一题标题栏/分栏条')
  assert.match(prompt, /严禁漏题，也严禁把两道题合并进一个 crop/, '初始提示词禁止漏题或把两题并成一题')
  // 2) 校对提示词：输出初版框 + 严格校对规则
  const verifyPrompt = autoAssign.buildAutoAssignVerifyPrompt(questions, [
    { label: '第一题', crop: { x: 0.1, y: 0.05, width: 0.8, height: 0.5 } }
  ])
  assert.match(verifyPrompt, /试卷切分结果校对员/, '校对提示词角色明确')
  assert.match(verifyPrompt, /绝不能包含任何「第X题」标题栏、题号条、粉色\/彩色分栏条或分隔条/, '校对提示词禁止包含其它题标题栏')
  assert.match(verifyPrompt, /本页上实际出现作答的每一道题都必须单独给出 crop，不得漏题/, '校对提示词要求不得漏题')
  assert.match(verifyPrompt, /初版裁切框（供核对修正）：/, '校对提示词附带初版裁切框')
  assert.match(verifyPrompt, /"no":"第一题"/, '校对提示词把初版 label 归一为题目清单的题号')
  assert.match(verifyPrompt, /"x":0\.1,"y":0\.05/, '校对提示词带初版归一化坐标')
  // 3) 合并逻辑：校对结果覆盖初版、校对漏掉的题保留初版、校对新增的题补进来
  const merged = autoAssign.mergeVerifiedAssignItems(
    [
      { label: '第一题', crop: { x: 0.1, y: 0.05, width: 0.8, height: 0.5 } },
      { label: '第二题', crop: { x: 0.1, y: 0.45, width: 0.8, height: 0.5 } }
    ],
    [
      { label: '第一题', crop: { x: 0.1, y: 0.08, width: 0.8, height: 0.32 } },
      { label: '第三题', crop: { x: 0.1, y: 0.62, width: 0.8, height: 0.3 } }
    ],
    questions
  )
  const byLabel = {}
  merged.forEach(function (item) {
    if (!byLabel[item.label]) byLabel[item.label] = []
    byLabel[item.label].push(item.crop)
  })
  assert.ok(byLabel.q1 && byLabel.q1.length === 1 && byLabel.q1[0].height === 0.32, '校对结果覆盖初版同题 crop')
  assert.ok(byLabel.q2 && byLabel.q2.length === 1 && byLabel.q2[0].height === 0.5, '校对漏掉的题目保留初版 crop（不丢题）')
  assert.ok(byLabel.q3 && byLabel.q3.length === 1 && byLabel.q3[0].y === 0.62, '校对额外发现的题目补进来')
  const mergeNoop = autoAssign.mergeVerifiedAssignItems(
    [{ label: '第一题', crop: { x: 0.1, y: 0.05, width: 0.8, height: 0.5 } }],
    [],
    questions
  )
  assert.equal(mergeNoop.length, 1, '校对无有效结果时返回初版')
  // 4) 同页跨题重叠：输出前自动切开，不再重叠
  const plan = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }],
    questions: questions,
    modelResults: {
      p1: {
        rotate: 0,
        confidence: 0.9,
        items: [
          { label: '第一题', crop: { x: 0.1, y: 0.05, width: 0.8, height: 0.5 } },
          { label: '第二题', crop: { x: 0.1, y: 0.40, width: 0.8, height: 0.5 } }
        ]
      }
    }
  })
  const a1 = plan.assignments.find(function (x) { return x.question_id === 'q1' })
  const a2 = plan.assignments.find(function (x) { return x.question_id === 'q2' })
  assert.ok(a1 && a2, '两题均有切片')
  assert.ok(a1.crop.y + a1.crop.height <= a2.crop.y + 0.000001, '跨题 crop 不再重叠（上题底边 ≤ 下题顶边）')
  assert.ok(a2.crop.y - (a1.crop.y + a1.crop.height) <= 0.006, '切开处留极小间隙（约 0.4%）')
  assert.ok(a1.crop.height >= 0.02 && a2.crop.height >= 0.02, '切开后高度仍有效')
  // 同题两块不被误切（只有不同题之间才切）
  const samePlan = autoAssign.planAutoAssignments({
    pages: [{ id: 'p1' }],
    questions: questions,
    modelResults: {
      p1: {
        rotate: 0,
        confidence: 0.9,
        items: [
          { label: '第一题', crop: { x: 0.1, y: 0.05, width: 0.8, height: 0.2 } },
          { label: '第一题', crop: { x: 0.1, y: 0.5, width: 0.8, height: 0.2 } }
        ]
      }
    }
  })
  assert.equal(samePlan.assignments.length, 2, '同题分开两块仍保留')
  // 5) 后台接线：多题页/超大框触发校对，失败不阻断；结果落库可追溯
  assert.match(sharedSrc, /const AUTO_ASSIGN_VERIFY_TIMEOUT_MS = 8000/, '校对超时 8s')
  assert.match(sharedSrc, /AUTO_ASSIGN_VERIFY_TIMEOUT_MS,/, '导出校对超时')
  assert.match(server, /async function requestAutoAssignVerifyFromVision\(runtime, dataUrl, questions, proposedItems\)/, '提供切分校对请求函数')
  assert.match(server, /paperAutoAssignLib\.buildAutoAssignVerifyPrompt\(questions, proposed\)/, '校对使用校对提示词')
  assert.match(server, /timeoutMs: paperAutoAssignLib\.AUTO_ASSIGN_VERIFY_TIMEOUT_MS/, '校对有独立短超时')
  assert.match(server, /const multiQuestionPage = proposedItems\.length > 1/, '一页多题触发校对')
  assert.match(server, /const oversizedCrop = proposedItems\.some\(function \(item\) \{[\s\S]{0,400}h >= 0\.5 \|\| area >= 0\.5/, '单块过大（疑似并题/切多）也触发校对')
  assert.match(server, /const mergedItems = paperAutoAssignLib\.mergeVerifiedAssignItems\(proposedItems, verified\.items, publishedQuestions\)/, '校对结果按题合并')
  assert.match(server, /let verifyApplied = false[\s\S]{0,1800}verifyApplied = true/, '记录是否成功校对')
  assert.match(server, /preparedById\[pageId\] = \{\s*\n\s*page: page,\s*\n\s*data: nextData,[\s\S]{0,220}verifyApplied: Boolean\(result && result\.verifyApplied\)/, '准备结果记录是否成功校对（第一遍循环 result 在作用域内，存入 preparedById）')
  assert.match(server, /auto_assign_verified: Boolean\(prep\.verifyApplied\),\s*\n\s*auto_assign_verified_at: prep\.verifyApplied \? at : null/, '写回循环用 prep.verifyApplied（该循环没有 result / verifyApplied 变量）')
  assert.ok(!/auto_assign_verified: Boolean\(result && result\.verifyApplied\)/.test(server), '写回循环不得引用未定义的 result（曾导致「第 1 页：result is not defined」）')
  assert.match(server, /auto_assign_verified: false,\s*\n\s*auto_assign_verified_at: null/, '重置识别时清空校对标记')
  assert.match(server, /try \{[\s\S]{0,600}timeout: 'AUTO_VERIFY_TIMEOUT'[\s\S]{0,500}\} catch \(error\) \{\s*\n\s*return null/, '校对失败/超时返回 null 沿用初版，不阻断')
})

test('质检只做一次：page.add 存 page_quality 缓存、submit 读缓存复核、page.update 改图补质检', () => {
  const server = SERVER
  // page.add：写入前质检，并把结果存进页面数据（供 submit 复用，不重复解码）
  assert.match(server, /page_quality: \{\s*\n\s*passed: pageQuality\.passed === true,/, 'page.add 质检后把结果写入 page_quality')
  // page.update：改图也要重新质检并刷新缓存
  assert.match(server, /const updatedQuality = paperQualityLib\.analyzeImageQuality\(parsedImage\.dataUrl\)/, 'page.update 改图后重新质检')
  assert.match(server, /passed: updatedQuality\.passed === true,/, 'page.update 刷新 page_quality 缓存')
  // submit：优先读缓存，缺失才回退解码
  assert.match(server, /const cached = qpd\.page_quality && typeof qpd\.page_quality === 'object' \? qpd\.page_quality : null/, 'submit 读 page_quality 缓存')
  assert.match(server, /\? cached\s*\n\s*: paperQualityLib\.analyzeImageQuality\(String\(qpd\.image_data \|\| ''\)\)/, '缓存缺失时回退到实际解码判定（老数据兼容）')
  // 前端不再单独发 checkImage
  const page = read('src/pages/student/StudentPaperSubmit.jsx')
  assert.ok(!/checkPaperImageQuality/.test(page), '学员提交页不再引入/调用 checkImage')
})

test('待审核队列：可点击筛选（全部/整卷/降级）+ 关键字搜索 + 筛选无结果空态', () => {
  const q = read('src/pages/teacher/TeacherQueue.jsx')
  assert.match(q, /const \[queueFilter, setQueueFilter\] = useState\('all'\)/, '筛选状态')
  assert.match(q, /const \[queueKeyword, setQueueKeyword\] = useState\(''\)/, '关键字搜索状态')
  assert.match(q, /const visibleRows = useMemo\(\(\) => \{/, '按筛选+关键字生成可见行')
  assert.match(q, /if \(queueFilter === 'paper' && !\(row && row\.is_paper_group\)\) return false/, '整卷筛选')
  assert.match(q, /if \(queueFilter === 'degraded'\)/, '降级筛选')
  assert.match(q, /dataSource=\{visibleRows\}/, '表格使用筛选后的行')
  assert.match(q, /onClick=\{\(\) => setQueueFilter\('all'\)\}/, '标签点击筛选全部')
  assert.match(q, /没有符合筛选条件的提交/, '筛选无结果给出空态与清空入口')
})

test('待审核队列：可点击筛选（全部/整卷/降级）+ 关键字搜索 + 筛选无结果空态', () => {
  const q = read('src/pages/teacher/TeacherQueue.jsx')
  assert.match(q, /const \[queueFilter, setQueueFilter\] = useState\('all'\)/, '筛选状态')
  assert.match(q, /const \[queueKeyword, setQueueKeyword\] = useState\(''\)/, '关键字搜索状态')
  assert.match(q, /const visibleRows = useMemo\(\(\) => \{/, '按筛选+关键字生成可见行')
  assert.match(q, /if \(queueFilter === 'paper' && !\(row && row\.is_paper_group\)\) return false/, '整卷筛选')
  assert.match(q, /if \(queueFilter === 'degraded'\)/, '降级筛选')
  assert.match(q, /dataSource=\{visibleRows\}/, '表格使用筛选后的行')
  assert.match(q, /onClick=\{\(\) => setQueueFilter\('all'\)\}/, '标签点击筛选全部')
  assert.match(q, /没有符合筛选条件的提交/, '筛选无结果给出空态与清空入口')
})

test('P3 列表搜索：试卷库 / 班级 / 采分点库 均有本地搜索框并过滤表格 dataSource', () => {
  const assign = read('src/pages/admin/AdminAssignments.jsx')
  assert.match(assign, /const \[paperKeyword, setPaperKeyword\] = useState\(''\)/, '试卷库搜索状态')
  assert.match(assign, /Input\.Search/, '试卷库搜索框')
  assert.match(assign, /dataSource=\{visiblePaperRows\}/, '试卷表格用过滤后的行')
  const classes = read('src/pages/admin/AdminClasses.jsx')
  assert.match(classes, /const \[classKeyword, setClassKeyword\] = useState\(''\)/, '班级搜索状态')
  assert.match(classes, /const \[studentKeyword, setStudentKeyword\] = useState\(''\)/, '学员搜索状态')
  assert.match(classes, /dataSource=\{visibleClasses\}/, '班级表格用过滤后的行')
  assert.match(classes, /dataSource=\{visibleStudents\}/, '学员表格用过滤后的行')
  const rubrics = read('src/pages/admin/AdminRubrics.jsx')
  assert.match(rubrics, /const \[rubricKeyword, setRubricKeyword\] = useState\(''\)/, '采分点搜索状态')
  assert.match(rubrics, /dataSource=\{visibleRubricRows\}/, '采分点表格用过滤后的行')
})

test('P3 防竞态：连点刷新只采用最后一次响应（请求序号 seqRef 守卫）', () => {
  for (const [rel, name] of [
    ['src/pages/admin/AdminAssignments.jsx', '试卷库'],
    ['src/pages/admin/AdminStats.jsx', '数据统计'],
    ['src/pages/teacher/TeacherQueue.jsx', '待审核队列']
  ]) {
    const src = read(rel)
    assert.match(src, /const loadSeqRef = useRef\(0\)/, name + ' 有请求序号')
    assert.match(src, /const seq = \+\+loadSeqRef\.current/, name + ' load 开始递增序号')
    assert.match(src, /if \(seq !== loadSeqRef\.current\) return/, name + ' 旧响应直接丢弃')
  }
  // 刷新按钮都带 loading，避免连点
  assert.match(read('src/pages/student/StudentAssignments.jsx'), /<Button onClick=\{load\} loading=\{state\.loading\}>/, '学员作业刷新按钮带 loading')
  assert.match(read('src/pages/admin/AdminRubrics.jsx'), /<Button onClick=\{load\} loading=\{rubricsState\.loading\}>/, '采分点库刷新按钮带 loading')
})

test('P3 防竞态：连点刷新只采用最后一次响应（请求序号 seqRef 守卫）', () => {
  for (const [rel, name] of [
    ['src/pages/admin/AdminAssignments.jsx', '试卷库'],
    ['src/pages/admin/AdminStats.jsx', '数据统计'],
    ['src/pages/teacher/TeacherQueue.jsx', '待审核队列']
  ]) {
    const src = read(rel)
    assert.match(src, /const loadSeqRef = useRef\(0\)/, name + ' 有请求序号')
    assert.match(src, /const seq = \+\+loadSeqRef\.current/, name + ' load 开始递增序号')
    assert.match(src, /if \(seq !== loadSeqRef\.current\) return/, name + ' 旧响应直接丢弃')
  }
  // 刷新按钮都带 loading，避免连点
  assert.match(read('src/pages/student/StudentAssignments.jsx'), /<Button onClick=\{load\} loading=\{state\.loading\}>/, '学员作业刷新按钮带 loading')
  assert.match(read('src/pages/admin/AdminRubrics.jsx'), /<Button onClick=\{load\} loading=\{rubricsState\.loading\}>/, '采分点库刷新按钮带 loading')
})
