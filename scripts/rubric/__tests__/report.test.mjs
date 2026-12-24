import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { tree } from './_helpers/source.mjs'
import {
  buildPaperReports,
  stageForScore,
  REPORT_TEMPLATE_VERSION,
  LOSS_TYPE
} from '../../../src/features/report/reportTemplate.js'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
const grading = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'grading', 'engine.js'))

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/report.js') + '\n' + read('functions/api/handlers/submission.js')
const STUDENT_SERVER = read('functions/student-api/kernel.js') + '\n' + read('functions/student-api/actions.js') + '\n' + tree('functions/student-api/actions') + '\n' + read('functions/student-api/server.js')
const CLIENT = read('src/lib/api.js')
const REPORT_VIEW = read('src/pages/ReportView.jsx')
const PAPER_REPORTS = read('src/components/PaperReports.jsx') + '\n' + read('src/features/report/paperReportsView.jsx')

function makeBundle(overrides = {}) {
  const q1 = {
    question: {
      id: 'q1',
      title: '题目一',
      question_no: '题目一',
      question_type: 'summary',
      total_score: 10,
      stem: '谈谈G省如何通过非现场执法实现高效精准执法。',
      requirements: ['全面、准确、有条理', '不超过250字'],
      reference_answer: '1.打造监管平台。……'
    },
    rubric: {
      rubric_id: 'R1',
      version: 1,
      total_score: 10,
      rules: [
        {
          code: 'K1',
          group: '要点归纳',
          key_node: '打造监管平台',
          criterion: '写出“打造监管平台”即得分',
          negative_example: '只写“数字化”',
          max_score: 2,
          loss_type: '要点遗漏',
          material_source: '资料1段②“生态环境智慧监管平台”'
        },
        {
          code: 'K2',
          group: '语言表达',
          key_node: '规范执法流程',
          criterion: '语序规范、主题词前置',
          negative_example: '语序混乱',
          max_score: 2,
          loss_type: '语言表达'
        }
      ]
    },
    submission: {
      id: 's1',
      answer_text: '1.打造监管平台。2.我们做了很多工作，通过科技赋能去衔接前端和后端。3.其他。',
      max_score: 10,
      state: 'final_reviewed'
    },
    pages: [{ _id: 'p1', page_no: 1, image_data: 'data:image/jpeg;base64,AAAA' }],
    review: {
      id: 'r1',
      final_score: 2,
      max_score: 10,
      teacher_snapshot: {
        rules: [
          { code: 'K1', key_node: '打造监管平台', status: 'appeared', score: 2, max_score: 2, reason: '命中' },
          {
            code: 'K2',
            key_node: '规范执法流程',
            status: 'partial',
            score: 0,
            max_score: 2,
            reason: '要点表述不完整，缺少规范主题词',
            quote: '通过科技赋能去衔接前端和后端'
          },
          { code: 'K3', key_node: '科技设备助力', status: 'partial', score: 1, max_score: 2 }
        ]
      }
    }
  }
  return {
    bundle_version: 1,
    template_version: 1,
    anchor_submission_id: 's1',
    paper: { paper_id: 'paper-1', title: '公考摸底卷（卷五）申论' },
    student: { name: '夏欣', student_no: '2024001' },
    questions: [q1],
    missing: [],
    ready: true,
    ...overrides
  }
}

test('报告模板版本固定、可复现', () => {
  assert.equal(REPORT_TEMPLATE_VERSION, 1)
  const bundle = makeBundle()
  const r1 = buildPaperReports(bundle)
  const r2 = buildPaperReports(JSON.parse(JSON.stringify(bundle)))
  assert.equal(r1.markdown.ability, r2.markdown.ability, '同一数据包两次渲染结果必须一致')
  assert.equal(r1.markdown.analysis, r2.markdown.analysis)
  assert.equal(r1.ready, true)
})

test('学习阶段五档边界：0–50 起步 / 51–60 夯实 / 61–70 稳步 / 71–80 突破 / 81–100 冲刺', () => {
  assert.equal(stageForScore(0).key, 'starter')
  assert.equal(stageForScore(50).key, 'starter')
  assert.equal(stageForScore(50.5).key, 'foundation')
  assert.equal(stageForScore(60).key, 'foundation')
  assert.equal(stageForScore(70).key, 'steady')
  assert.equal(stageForScore(74.5).key, 'breakthrough')
  assert.equal(stageForScore(80).key, 'breakthrough')
  assert.equal(stageForScore(80.5).key, 'sprint')
})

test('总分为后端确认快照逐题相加，不采信模型总分', () => {
  const report = buildPaperReports(makeBundle())
  assert.equal(report.summary.totalScore, 2)
  assert.equal(report.summary.totalMax, 10)
  assert.equal(report.summary.stage.key, 'starter')
  const analysis = report.analysis
  assert.equal(analysis.totalScore, 2)
  assert.equal(analysis.scoreRows[0].score, 2)
})

test('要点遗漏：失分具体内容按关键节点描述，材料出处列给原文/出处，不给关键节点', () => {
  const bundle = makeBundle({
    ready: true
  })
  // 把 K1 设为未命中，验证要点遗漏行
  bundle.questions[0].review.teacher_snapshot.rules = [
    { code: 'K1', key_node: '打造监管平台', status: 'not_appeared', score: 0, max_score: 2 },
    { code: 'K2', key_node: '规范执法流程', status: 'partial', score: 1, max_score: 2, quote: '通过科技赋能去衔接前端和后端' }
  ]
  const report = buildPaperReports(bundle)
  const q = report.ability.questions[0]
  const missed = q.lossRows.find((row) => row.lossType === LOSS_TYPE.KEY_MISSED)
  assert.ok(missed, '未命中节点应生成要点遗漏行')
  assert.match(missed.lossContent, /打造监管平台/)
  assert.ok(!/资料1段/.test(missed.lossContent), '要点遗漏的失分内容列不写材料出处')
  assert.match(missed.materialAnalysis, /资料1段②“生态环境智慧监管平台”/, '材料出处列展示原文出处，不展示关键节点')
})

test('语言表达 / 逻辑结构：失分内容结合关键节点与考生原句，解析列以作答优化方向描述', () => {
  const bundle = makeBundle()
  bundle.questions[0].review.teacher_snapshot.rules = [
    {
      code: 'K2',
      key_node: '规范执法流程',
      loss_type: '语言表达',
      status: 'partial',
      score: 1,
      max_score: 2,
      quote: '通过科技赋能去衔接前端和后端',
      reason: '要点表述不完整，缺少规范主题词'
    },
    {
      code: 'K3',
      key_node: '分析研判数据',
      loss_type: '逻辑结构',
      status: 'not_appeared',
      score: 0,
      max_score: 2,
      reason: '与“实时监控”内容混杂，未单独分条'
    }
  ]
  bundle.questions[0].submission.answer_text = '1.打造监管平台。\n2.通过科技赋能去衔接前端和后端，实时监控。\n3.未单独。'
  const report = buildPaperReports(bundle)
  const rows = report.ability.questions[0].lossRows
  const lang = rows.find((r) => r.lossType === LOSS_TYPE.LANGUAGE)
  const logic = rows.find((r) => r.lossType === LOSS_TYPE.LOGIC)
  assert.ok(lang && logic)
  assert.match(lang.lossContent, /您的答案第\d+条中“通过科技赋能去衔接前端和后端”/, '语言表达带考生原句与条次')
  assert.match(lang.materialAnalysis, /^作答优化方向：/, '语言表达解析列以作答优化方向描述')
  assert.match(logic.lossContent, /“分析研判数据”/, '逻辑结构带关键节点')
  assert.match(logic.materialAnalysis, /^作答优化方向：/, '逻辑结构解析列以作答优化方向描述')
  for (const row of rows) {
    assert.ok(typeof row.selfCheck === 'string' && row.selfCheck.includes('□其他：______'))
    assert.ok(!row.selfCheck.includes('☑'), '自查框只输出 □，不预勾选')
  }
})

test('格式 / 文体列使用专用列头，且每条失分项占一个单元格', () => {
  const bundle = makeBundle()
  bundle.questions[0].review.teacher_snapshot.rules = [
    { code: 'K1', key_node: '开头总观点', loss_type: '格式/文体', status: 'not_appeared', score: 0, max_score: 2, reason: '段落排布不够科学，首段篇幅偏长' },
    { code: 'K2', key_node: '结尾升华', loss_type: '逻辑结构', status: 'not_appeared', score: 0, max_score: 2, reason: '缺少总结升华' }
  ]
  const report = buildPaperReports(bundle)
  const q = report.ability.questions[0]
  assert.equal(q.lossRows.length, 2, '两条失分各自一行，不合并到同一单元格')
  const fmt = q.lossRows.find((r) => r.lossType === LOSS_TYPE.FORMAT)
  assert.ok(fmt)
  assert.match(fmt.lossContent, /段落排布不够科学/)
  assert.ok(fmt.materialAnalysis.length > 0)
})

test('能力诊断报告固定结构：使用说明/总评/分题型/失分类型/个性化诊断/靶向任务，无多余标题', () => {
  const md = buildPaperReports(makeBundle()).markdown.ability
  for (const heading of ['一、总体评分与概述', '二、分题型作答诊断', '三、个性化诊断分析', '四、靶向改进任务清单']) {
    assert.ok(md.includes(heading), '缺少固定章节：' + heading)
  }
  assert.ok(md.includes('风险星级说明'))
  assert.ok(md.includes('你的答题高频共性问题汇总'))
  assert.ok(md.includes('▶') === false)
  assert.ok(md.includes('√ 您的优点：'))
  assert.ok(md.includes('× 失分项汇总：'))
  assert.ok(md.includes('【此处插入WPS可编辑五边形雷达图】'))
  assert.ok(md.includes('优先级 | 任务内容（对应上面的共性问题） | 对应课程 / 考点手册 | 完成'))
  assert.ok(!md.includes('对应错题'), '任务表不出现「对应错题」列')
  assert.ok(md.includes('💡学习预期：'))
  assert.ok(md.trim().endsWith('完成以上训练后，能够有效弥补上述待提升点，释放小题、公文、作文得分潜力。'))
})

test('批改分析报告固定结构：套卷/姓名、总分、分数表、整体建议、批改详情与答案解析', () => {
  const md = buildPaperReports(makeBundle()).markdown.analysis
  assert.ok(md.includes('申论批改分析报告'))
  assert.ok(md.includes('套卷：公考摸底卷（卷五）申论'))
  assert.ok(md.includes('姓名：夏欣'))
  assert.ok(md.includes('共计2分'))
  assert.ok(md.includes('一、【整体批改建议】'))
  assert.ok(md.includes('二、【批改详情】'))
  assert.ok(md.includes('同学作答：'))
  assert.ok(md.includes('【题目一：参考答案】'))
  assert.ok(md.includes('亮点：'))
  assert.ok(md.includes('建议：'))
  assert.ok(md.includes('【总结】'))
  assert.ok(md.includes('打造监管平台。……'), '参考答案来自题目记录')
})

test('未老师确认的数据包不生成虚假完成报告（ready=false，列出缺失题）', () => {
  const bundle = makeBundle()
  bundle.questions[0].review = {}
  bundle.ready = false
  bundle.missing = [{ question_id: 'q1', question_no: '题目一', reason: 'NOT_TEACHER_CONFIRMED' }]
  const report = buildPaperReports(bundle)
  assert.equal(report.ready, false)
  assert.ok(report.missing.length === 1)
  assert.match(report.ability.questions[0].lossSummary, /老师尚未确认/)
})

test('关键节点三情形赋分：appeared 满分 / partial 酌情不拿满分 / not_appeared 0 分 / uncertain 0 分', () => {
  const engine = grading.getScoringEngine('assign')
  const out = engine.compute([
    { code: 'K1', status: 'appeared', max_score: 2 },
    { code: 'K2', status: 'partial', max_score: 2, partial_score: 1 },
    { code: 'K3', status: 'partial', max_score: 2 },
    { code: 'K4', status: 'not_appeared', max_score: 2 },
    { code: 'K5', status: 'uncertain', max_score: 2 }
  ])
  assert.equal(out.lines[0].awarded, 2, '同义替换/完整命中拿满分')
  assert.equal(out.lines[1].awarded, 1, '配置的酌情分')
  assert.ok(out.lines[2].awarded > 0 && out.lines[2].awarded < 2, '未配置时按部分给分且不能拿满分')
  assert.equal(out.lines[3].awarded, 0)
  assert.equal(out.lines[4].awarded, 0)
  assert.ok(out.total < 10)
})

test('关键节点 schema：partial 允许并必须带 quote，非法状态仍被拦', () => {
  const rules = [
    { code: 'K1', criterion: 'c1', max_score: 2 },
    { code: 'K2', criterion: 'c2', max_score: 2 }
  ]
  const withQuote = grading.validateFindings(
    { findings: [
      { code: 'K1', status: 'partial', quote: '原句', confidence: 0.7 },
      { code: 'K2', status: 'not_appeared', quote: '', confidence: 0.9 }
    ] },
    rules
  )
  assert.deepEqual(withQuote, [])
  const noQuote = grading.validateFindings(
    { findings: [
      { code: 'K1', status: 'partial', quote: '', confidence: 0.7 },
      { code: 'K2', status: 'not_appeared', quote: '', confidence: 0.9 }
    ] },
    rules
  )
  assert.ok(noQuote.some((p) => /partial/.test(p.message) || /quote/.test(p.message)))
  assert.ok(grading.validateFindings(
    { findings: [
      { code: 'K1', status: 'half', quote: 'x', confidence: 0.5 },
      { code: 'K2', status: 'not_appeared', quote: '', confidence: 0.9 }
    ] },
    rules
  ).some((p) => /status/.test(p.message)))
})

test('老师终审确认后：后端把确认分数写回 submissions，报告只读取确认快照', () => {
  assert.match(API, /'report\.paper\.get': handleReportPaperGet/, '后端注册套卷报告数据包 action')
  assert.match(API, /async function handleReportPaperGet\(payload\)/, '报告数据包只读接口')
  assert.match(API, /grading\.computeConfirmedScore\(teacherSnapshot\.rules, maxScoreForReview\)/, '确认分数由后端计算')
  assert.match(API, /data\.final_score = confirmedScore\.total/, '确认总分写回 submissions')
  assert.match(API, /data\.final_score_updated_at = at/, '写回时间留痕')
  assert.match(API, /reportQuestionSortKey/, '按题号排序整卷题目')

  assert.match(CLIENT, /export const getPaperReport = \(submissionId, options\)/, '前端封装 report.paper.get（支持 scope）')
  assert.match(CLIENT, /'report\.paper\.get'/)

  assert.match(STUDENT_SERVER, /'report\.paper\.get': \{ handler: actionReportPaperGet, anonymous: false \}/)
  assert.match(STUDENT_SERVER, /async function actionReportPaperGet\(payload\)/)
  assert.match(STUDENT_SERVER, /String\(anchorData\.student_uid \|\| ''\) !== ctx\.uid/, '学员只能读取本人报告数据包')

  assert.match(REPORT_VIEW, /import PaperReports from '\.\.\/components\/PaperReports\.jsx'/)
  assert.match(REPORT_VIEW, /import \{ getPaperReport, getReview, getSubmission \} from '\.\.\/lib\/api\.js'/)
  assert.match(REPORT_VIEW, /buildPaperReports\(/, '报告由固定模板函数拼装')
  assert.match(REPORT_VIEW, /<PaperReports[\s\S]{0,160}report=\{reportScope === 'question' \? questionReport : paperReport\}/, '报告页渲染标准化报告（整卷/单题）')

  assert.match(PAPER_REPORTS, /能力诊断报告/, '展示能力诊断报告页签')
  assert.match(PAPER_REPORTS, /批改分析报告/, '展示批改分析报告页签')
  assert.match(PAPER_REPORTS, /报告尚未生成：需要老师确认整卷各题结果/, '未确认时明确提示不生成')
  assert.match(PAPER_REPORTS, /下载\{label\}（Markdown）/, '支持导出 Markdown')
  assert.match(PAPER_REPORTS, /复制 Markdown/, '支持复制 Markdown')
  assert.ok(!/<button\b|<input\b|<textarea\b|<select\b/.test(PAPER_REPORTS), '只用 antd 组件')
})

test('报告数据包不含任何服务端算分逻辑：未确认提交标记 NOT_TEACHER_CONFIRMED', () => {
  assert.match(API, /reason: 'NOT_TEACHER_CONFIRMED'/)
  assert.match(API, /reason: 'NO_SUBMISSION'/)
  assert.match(STUDENT_SERVER, /reason: 'NOT_TEACHER_CONFIRMED'/)
})

test('报告模板固定常量与题号/列头：语言表达与逻辑结构固定五列表，作文用存在问题/改进建议', () => {
  const essayBundle = makeBundle()
  essayBundle.questions = [{
    question: {
      id: 'q5', question_no: '题目五', question_type: 'essay', total_score: 35,
      stem: '结合给定资料写一篇文章。', reference_answer: '参考范文'
    },
    rubric: { rules: [
      { code: 'E1', key_node: '智能化改革分论点', loss_type: '论点遗漏', max_score: 10, material_source: '资料1' },
      { code: 'E2', key_node: '语言表达', loss_type: '语言表达', max_score: 5 },
      { code: 'E3', key_node: '论证说理', loss_type: '逻辑结构', max_score: 5 }
    ] },
    submission: { id: 's5', answer_text: '开头。\n分论点一。', max_score: 35, state: 'final_reviewed' },
    pages: [],
    review: {
      final_score: 12,
      max_score: 35,
      teacher_snapshot: { rules: [
        { code: 'E1', key_node: '智能化改革分论点', loss_type: '论点遗漏', status: 'not_appeared', score: 0, max_score: 10, reason: '文章缺少智能化改革分论点' },
        { code: 'E2', key_node: '语言表达', loss_type: '语言表达', status: 'partial', score: 5, max_score: 5, quote: '部分语句啰嗦冗余' },
        { code: 'E3', key_node: '论证说理', loss_type: '逻辑结构', status: 'partial', score: 7, max_score: 20, reason: '仅复述事实案例，缺少剖析阐释道理分析' }
      ] }
    }
  }]
  essayBundle.missing = []
  essayBundle.ready = true
  const report = buildPaperReports(essayBundle)
  const q = report.ability.questions[0]
  assert.deepEqual(q.columns.map((c) => c.title), ['序号', '失分项类型', '存在问题', '改进建议', '失分原因自查（可勾选）'])
  const arg = q.lossRows.find((r) => r.lossType === LOSS_TYPE.ARGUMENT_MISSED)
  assert.ok(arg)
  assert.match(arg.lossContent, /文章缺少智能化改革分论点/)
  assert.ok(arg.materialAnalysis.length > 0)
  assert.match(report.markdown.ability, /论点遗漏/)
  assert.match(report.markdown.analysis, /题目五：文章写作/)
})
