import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { pageText } from './_helpers/source.mjs'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const gradeReportLib = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'report', 'gradeReport.js'))
const aiReportLib = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'report', 'aiReport.js'))
const modelRegistryLib = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'model', 'modelRegistry.js'))

const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/model.js') + '\n' + read('functions/api/handlers/report.js') + '\n' + read('functions/api/handlers/ops.js')
const CLIENT = read('src/lib/api.js')
const ADMIN_REPORTS = read('src/pages/admin/AdminReports.jsx') + '\n' + read('src/features/admin/adminReportsView.jsx')
const PANEL = read('src/components/GradeReportPanel.jsx') + '\n' + read('src/features/report/gradeReportView.js')
const GRADE_PAGE = pageText('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')
const APP = read('src/App.jsx')
const SHELL = read('src/components/AppShell.jsx')
const OPS_PAGE = read('src/pages/admin/AdminOps.jsx')
const MANIFEST = JSON.parse(read('cloudbase.app.json'))

function makeBaseInput() {
  return {
    submission: {
      id: 'sub_1',
      student_name: '魏和平',
      student_no: '2026001',
      class_name: '一班',
      paper_title: '公考摸底卷',
      question_no: 'Q1',
      question_title: '归纳概括非现场执法举措',
      state: 'final_reviewed',
      rubric_id: 'RQ-1',
      rubric_version: 2,
      answer_text: '1.打造监管平台。2.规范执法流程。3.其他。'
    },
    question: {
      id: 'q1',
      question_no: 'Q1',
      title: '归纳概括非现场执法举措',
      question_type: 'summary',
      total_score: 10,
      rubric_id: 'RQ-1',
      rubric_version: 2
    },
    rubric: {
      rubric_id: 'RQ-1',
      version: 2,
      title: 'Q1 归纳概括采分点',
      total_score: 10,
      rules: [
        { code: 'K1', criterion: '写出打造监管平台', max_score: 4, loss_type: '要点遗漏', key_node: '打造监管平台' },
        { code: 'K2', criterion: '写出规范执法流程', max_score: 3, loss_type: '语言表达', key_node: '规范执法流程' },
        { code: 'K3', criterion: '写出闭环处置', max_score: 3, loss_type: '要点遗漏', key_node: '闭环处置' }
      ]
    },
    pages: [{ page_no: 1, image_data: 'data:image/jpeg;base64,AAAA' }],
    review: {
      final_score: 7,
      max_score: 10,
      ai_snapshot: {
        model: 'deepseek-chat',
        ai_total_score: 6,
        max_score: 10,
        findings: [
          { code: 'K1', status: 'appeared', quote: '打造监管平台', reason: '命中' },
          { code: 'K2', status: 'partial', quote: '规范执法流程', reason: '部分命中' },
          { code: 'K3', status: 'not_appeared', quote: '', reason: '未提及闭环处置' }
        ],
        score_lines: [
          { code: 'K1', status: 'appeared', awarded: 4, max_score: 4 },
          { code: 'K2', status: 'partial', awarded: 2, max_score: 3 },
          { code: 'K3', status: 'not_appeared', awarded: 0, max_score: 3 }
        ]
      },
      teacher_snapshot: {
        total_score: 7,
        max_score: 10,
        reviewer_name: '李老师',
        reviewed_at: '2026-12-21T01:30:00.000Z',
        rules: [
          { code: 'K1', status: 'appeared', score: 4, max_score: 4, quote: '打造监管平台', reason: '命中', action: 'accept' },
          { code: 'K2', status: 'partial', score: 2, max_score: 3, quote: '规范执法流程', reason: '表达不完整', action: 'correct', attribution: 'C_evidence_error' },
          { code: 'K3', status: 'not_appeared', score: 0, max_score: 3, reason: '未提及', action: 'accept' }
        ]
      },
      diff: [
        { code: 'K2', fields: ['分值'], attribution: 'C_evidence_error' },
        { code: 'K3', fields: ['理由'], attribution: 'A_rule_missing' }
      ],
      saved_at: '2026-12-21T01:30:00.000Z'
    }
  }
}

function makeBaseReport() {
  const input = makeBaseInput()
  input.generatedAt = '2026-12-21T02:00:00.000Z'
  const report = gradeReportLib.buildGradeReport(input)
  assert.equal(report.ok, true, JSON.stringify(report))
  assert.equal(report.source_kind, 'teacher')
  return report
}

function makeNarrative(overrides = {}) {
  return Object.assign(
    {
      headline: '结构清晰但要点不全，补齐闭环处置可再提分',
      overall_comment:
        '本次作答总分 7/10，已命中 1 条、部分命中 1 条、未命中 1 条；作答有分条意识，要点覆盖尚不完整，语言表达仍需更规范。',
      strengths: ['能够分条作答，要点呈现清楚', '打造监管平台要点完整命中'],
      weaknesses: ['要点遗漏：闭环处置未提及', '语言表达：规范执法流程表述不完整'],
      rule_comments: [
        { code: 'K2', comment: '“规范执法流程”只写出部分关键词，建议补全流程环节并前置主题词。' },
        { code: 'K3', comment: '答案未涉及“闭环处置”，回到材料相应段落补找处置闭环的表述。' }
      ],
      action_plan: [
        { priority: '高', goal: '补齐闭环处置要点', actions: '回读材料，标出处置闭环关键词并改写进答案。', practice: '限时 10 分钟重做本题并在原文划出出处' },
        { priority: '中', goal: '规范表达', actions: '把口语化表述改写为“主题词 + 具体做法”。', practice: '每天 3 条要点改写练习' }
      ],
      encouragement: '基础不错，补齐要点并坚持规范表达，下次一定能更进一步。'
    },
    overrides
  )
}

test('AI 个性化报告：模型应用 ai_report 独立注册、使用 DEEPSEEK_API_KEY 兜底', () => {
  assert.ok(modelRegistryLib.findApp('ai_report'), 'MODEL_APPS 应有 ai_report')
  const app = modelRegistryLib.findApp('ai_report')
  assert.equal(app.requires_vision, false)
  assert.equal(app.kind, 'text')
  assert.equal(app.env_fallback, 'DEEPSEEK_API_KEY')
  assert.equal(modelRegistryLib.normalizeAppId('ai_report'), 'ai_report')
  const generic = modelRegistryLib.resolveAiRuntime(modelRegistryLib.newEmptyRegistry(), 'ai_report', {
    DEEPSEEK_API_KEY: 'sk-env-key-1234567890'
  })
  assert.equal(generic.ok, true)
  assert.equal(generic.runtime.app, 'ai_report')
  assert.equal(generic.runtime.source, 'env')
})

test('prompt：只喂老师终审标准报告 + 标准模板四段 + 作答摘录，并声明硬约束', () => {
  const base = makeBaseReport()
  const prompt = aiReportLib.buildAiReportPrompt({
    baseReport: base,
    answerText: '1.打造监管平台。2.规范执法流程。3.其他。',
    generatedAt: '2026-12-21T03:00:00.000Z'
  })
  assert.equal(typeof prompt.system, 'string')
  assert.equal(typeof prompt.user, 'string')
  assert.match(prompt.system, /不得编造分数、名次、排名、人数、未给出的材料原文/)
  assert.match(prompt.system, /分数、判定、失分类型、证据摘句一律以给定数据为准/)
  assert.match(prompt.system, /只输出一个 JSON 对象/)
  for (const field of ['headline', 'overall_comment', 'strengths', 'rule_comments', 'weaknesses', 'action_plan', 'encouragement']) {
    assert.ok(prompt.system.includes('"' + field + '"'), 'prompt schema 应包含 ' + field)
  }
  const payload = JSON.parse(prompt.user)
  assert.equal(payload.template.version, aiReportLib.AI_REPORT_TEMPLATE_VERSION)
  assert.equal(payload.template.name, aiReportLib.AI_REPORT_TEMPLATE_NAME)
  assert.deepEqual(
    payload.template.sections.map((s) => s.title),
    ['一、总体评分与概述', '二、分题型作答诊断', '三、个性化诊断分析', '四、靶向改进任务清单'],
    '标准模板固定四段（对齐能力诊断报告章节）'
  )
  assert.equal(payload.student.name, '魏和平')
  assert.equal(payload.paper.rubric_key, 'RQ-1@v2')
  assert.equal(payload.final_result.source, 'teacher')
  assert.equal(payload.final_result.confirmed, true)
  assert.equal(payload.final_result.total_score, 7)
  assert.equal(payload.final_result.max_score, 10)
  assert.equal(payload.final_result.reviewer, '李老师')
  assert.equal(payload.final_result.counts.appeared, 1)
  assert.equal(payload.final_result.counts.partial, 1)
  assert.equal(payload.final_result.counts.not_appeared, 1)
  assert.equal(payload.rules.length, 3)
  assert.deepEqual(payload.rules.map((r) => r.code), ['K1', 'K2', 'K3'])
  assert.equal(payload.rules[1].score, '2')
  assert.equal(payload.rules[1].status_label, '部分命中')
  assert.ok(payload.rules[1].quote, '证据摘句来自老师终审快照')
  assert.equal(payload.loss_items.length, 2)
  assert.equal(payload.loss_items[0].code, 'K2')
  assert.equal(payload.loss_items[0].loss_type, '语言表达')
  assert.match(payload.answer_excerpt, /打造监管平台/)
  assert.ok(!prompt.system.includes('sk-'), 'prompt 不包含任何密钥')
})

test('prompt 作答摘录与超长文本截断，防上下文膨胀', () => {
  const base = makeBaseReport()
  const prompt = aiReportLib.buildAiReportPrompt({
    baseReport: base,
    answerText: '作'.repeat(5000),
    generatedAt: 't'
  })
  const payload = JSON.parse(prompt.user)
  assert.equal(payload.answer_excerpt.length, 1200)
})

test('sanitize：归一优先级、丢弃不存在的规则编号、去重并拒绝缺关键字段的输出', () => {
  const base = makeBaseReport()
  const ok = aiReportLib.sanitizeAiReportOutput(
    {
      headline: '  重点突出\n但需补齐要点  ',
      overall_comment: '总评内容',
      strengths: [' 亮点一 ', '亮点一', ''],
      weaknesses: ['薄弱点一'],
      rule_comments: [
        { code: 'K2', comment: '  K2 点评  ' },
        { code: 'K2', comment: '重复的 K2 点评应丢弃' },
        { code: 'K9', comment: '不存在的规则应丢弃' },
        { code: 'K3', comment: '' }
      ],
      action_plan: [
        { priority: 'high', goal: '目标一', actions: '行动一', practice: '练习一' },
        { priority: '低', goal: '目标二', actions: '行动二' },
        { priority: '未知', goal: '目标三', actions: '行动三', practice: '练习三' },
        { priority: '高', goal: '', actions: '缺目标应丢弃' }
      ],
      encouragement: '  加油  '
    },
    base
  )
  assert.equal(ok.ok, true)
  assert.equal(ok.narrative.headline, '重点突出 但需补齐要点')
  assert.deepEqual(ok.narrative.strengths, ['亮点一'])
  assert.deepEqual(ok.narrative.rule_comments, [{ code: 'K2', comment: 'K2 点评' }])
  assert.equal(ok.narrative.action_plan.length, 3)
  assert.deepEqual(ok.narrative.action_plan.map((a) => a.priority), ['高', '低', '中'])
  assert.equal(ok.narrative.action_plan[1].practice, '')
  assert.equal(ok.narrative.encouragement, '加油')

  const noHeadline = aiReportLib.sanitizeAiReportOutput({ overall_comment: 'x', action_plan: [{ goal: 'g', actions: 'a' }] }, base)
  assert.equal(noHeadline.ok, false)
  assert.equal(noHeadline.code, 'AI_REPORT_BAD_SCHEMA')
  assert.ok(noHeadline.detail.missing.includes('headline'))

  const noPlan = aiReportLib.sanitizeAiReportOutput({ headline: 'h', overall_comment: 'x', action_plan: [] }, base)
  assert.equal(noPlan.ok, false)
  assert.ok(noPlan.detail.missing.includes('action_plan'))

  const notJson = aiReportLib.sanitizeAiReportOutput(null, base)
  assert.equal(notJson.ok, false)
  assert.equal(notJson.code, 'AI_REPORT_BAD_SCHEMA')
})

test('Markdown 渲染：固定四段模板，分数/判定/证据严格取后端老师终审结果，AI 仅注入点评文字', () => {
  const base = makeBaseReport()
  const narrative = makeNarrative({
    overall_comment: '注意：AI 在文字里写了 99 分，但表格分数必须仍是后端 7 / 10。',
    action_plan: [{ priority: '高', goal: '目标|带竖线', actions: '行动\n换行', practice: '练习' }]
  })
  const md = aiReportLib.renderAiReportMarkdown({
    baseReport: base,
    narrative,
    info: { model: 'deepseek-chat', generatedAt: '2026-12-21T03:00:00.000Z' }
  })

  assert.match(md, /^# 公考摸底卷｜魏和平 个性化批改报告/)
  assert.match(md, /> \*\*一句话总评：\*\*/)
  assert.match(md, /模板版本：v1（申论个性化批改报告）/)
  assert.match(md, /数据来源：老师终审确认结果（李老师 · 2026-12-21T01:30:00.000Z）/)
  assert.match(md, /AI 模型：deepseek-chat（AI 仅生成个性化文字点评；分数、判定与证据均取自后端冻结结果）/)
  assert.match(md, /## 一、总体评分与概述/)
  assert.match(md, /## 二、分题型作答诊断/)
  assert.match(md, /## 三、个性化诊断分析/)
  assert.match(md, /## 四、靶向改进任务清单/)
  assert.match(md, /\| 最终得分（老师终审） \| \*\*7 \/ 10\*\* \|/, '得分取后端 final_total/max_total')
  assert.match(md, /已命中 1 条 · 部分命中 1 条 · 未命中 1 条 · 存疑 0 条/)
  assert.match(md, /\| K2 \| 写出规范执法流程 \| 部分命中 \| 2 \/ 3 \| 规范执法流程 \| 表达不完整 \| “规范执法流程”只写出部分关键词/)
  assert.match(md, /\| K3 \| 写出闭环处置 \| 未命中 \| 0 \/ 3 \| — \| 未提及 \|/)
  assert.match(md, /\| K3 \| 要点遗漏 \| 写出闭环处置 \| 未命中 \| — \| 未提及 \| A 规则缺失 \|/, '失分表带归因')
  assert.match(md, /目标\\\|带竖线/, 'Markdown 单元格竖线需转义')
  assert.match(md, /行动<br>换行/, '换行转 <br>')
  assert.match(md, /\*\*老师寄语：\*\* 基础不错/)
  assert.match(md, /AI 只负责个性化文字点评，不改变分数、判定与证据摘句/)
  assert.ok(md.indexOf('**总体评价：** 注意：AI 在文字里写了 99 分') > 0, 'AI 点评原文注入总体评价段')
  // AI 文字里乱写的 99 分不会进入分数表格/统计
  assert.ok(!/\| 最终得分（老师终审） \| \*\*99/.test(md))
})

test('Markdown 渲染：无失分项时给出正面提示；列表投影不含 markdown/base 大字段', () => {
  const base = makeBaseReport()
  base.loss_rows = []
  const md = aiReportLib.renderAiReportMarkdown({
    baseReport: base,
    narrative: makeNarrative({ weaknesses: [] }),
    info: { model: 'm', generatedAt: 't' }
  })
  assert.match(md, /本次老师终审未发现失分点/)
  assert.match(md, /题型：归纳概括/)

  const item = aiReportLib.toReportListItem({
    id: 'report_sub_1',
    submission_id: 'sub_1',
    student_name: '魏和平',
    paper_title: '公考摸底卷',
    final_total: 7,
    max_total: 10,
    markdown: 'SHOULD_NOT_LEAK',
    base: { rules: ['SHOULD_NOT_LEAK'] },
    generation_count: 2
  })
  assert.equal(item.report_id, 'report_sub_1')
  assert.equal(item.generation_count, 2)
  assert.equal(item.markdown, undefined)
  assert.equal(item.base, undefined)
  assert.ok(!JSON.stringify(item).includes('SHOULD_NOT_LEAK'))
})

test('后端接线：生成前校验老师终审、AI 只写文字点评、落库 ai_reports 固定 id + 审计，不改快照', () => {
  assert.match(API, /'report\.ai\.generate': handleReportAiGenerate/)
  assert.match(API, /'report\.ai\.list': handleReportAiList/)
  assert.match(API, /'report\.ai\.get': handleReportAiGet/)
  assert.match(API, /'report\.ai\.remove': handleReportAiRemove/)

  const genStart = API.indexOf('async function handleReportAiGenerate')
  const genEnd = API.indexOf('async function handleReportAiList', genStart)
  assert.ok(genStart > 0 && genEnd > genStart)
  const gen = API.slice(genStart, genEnd)
  assert.match(gen, /requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/, '管理员/老师可生成')
  assert.match(gen, /loadGradeReportInputs\(submissionId\)/)
  assert.match(gen, /teacher_snapshot/)
  assert.match(gen, /TEACHER_REVIEW_REQUIRED/, '没有老师终审时必须拒绝')
  assert.match(gen, /gradeReportLib\.buildGradeReport\(/)
  assert.match(gen, /baseReport\.source_kind !== 'teacher'/)
  assert.match(gen, /aiReportLib\.buildAiReportPrompt\(/)
  assert.match(gen, /app: aiReportLib\.AI_REPORT_APP_ID/, '调用 AI 报告专用模型应用')
  assert.match(gen, /timeoutMs: 50000/)
  assert.match(gen, /grading\.extractJsonObject\(aiResult\.content\)/)
  assert.match(gen, /aiReportLib\.sanitizeAiReportOutput\(parsed, baseReport\)/)
  assert.match(gen, /aiReportLib\.renderAiReportMarkdown\(/)
  assert.match(gen, /const AI_REPORTS_TABLE = 'ai_reports'|AI_REPORTS_TABLE/)
  assert.match(gen, /const reportId = AI_REPORT_ID_PREFIX \+ submissionId/, '每份提交固定 id，防重复行')
  assert.match(gen, /patchData\(AI_REPORTS_TABLE, reportId/)
  assert.match(gen, /generation_count: prevCount \+ 1/, '重新生成递增次数')
  assert.match(gen, /insertRow\(\s*AI_REPORTS_TABLE/, '首次生成插入')
  assert.match(gen, /writeAudit\(actor, 'report\.ai\.generate'/)
  assert.ok(!/patchData\('reviews'|patchData\('submissions'|insertRow\('reviews'|insertRow\('submissions'/.test(gen), '生成报告不得改写审核/提交快照')

  const listStart = API.indexOf('async function handleReportAiList')
  const listEnd = API.indexOf('async function handleReportAiGet', listStart)
  const list = API.slice(listStart, listEnd)
  assert.match(list, /await requireAdmin\(\)/, '报告列表仅管理员')
  assert.match(list, /queryAll\(AI_REPORTS_TABLE/, '报告列表全量分页后过滤已删除再截断，避免删除记录占名额')
  assert.match(list, /data\.deleted === true/) 
  assert.match(list, /aiReportLib\.toReportListItem/)
  assert.ok(!/insertRow|patchData|deleteRowsByIds/.test(list), '列表只读')

  const getStart = API.indexOf('async function handleReportAiGet')
  const getEnd = API.indexOf('async function handleReportAiRemove', getStart)
  const get = API.slice(getStart, getEnd)
  assert.match(get, /requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/)
  assert.match(get, /AI_REPORT_ID_PREFIX \+ submissionId/)
  assert.match(get, /REPORT_NOT_FOUND/)
  assert.ok(!/insertRow|patchData/.test(get), '读取只读')

  const removeStart = API.indexOf('async function handleReportAiRemove')
  const removeEnd = API.indexOf('/* ========================================================================== */', removeStart)
  const remove = API.slice(removeStart, removeEnd)
  assert.match(remove, /await requireAdmin\(\)/)
  assert.match(remove, /deleted: true/)
  assert.match(remove, /status: 'deleted'/)
  assert.match(remove, /writeAudit\(actor, 'report\.ai\.remove'/)
  assert.ok(!/deleteRowsByIds/.test(remove), '删除为软删，不物理删除')

  const resolveStart = API.indexOf('async function resolveAiRuntime(appId)')
  const resolveEnd = API.indexOf('async function readOcrRuntimeSettings', resolveStart)
  const resolveBody = API.slice(resolveStart, resolveEnd)
  assert.match(resolveBody, /sharedModelRouting\.pickAiRuntime\(registry, appId, process\.env\)/, '运行时解析委托共享路由')
  const sharedRouting = read('functions/api/lib/shared/backend/model/routing.js')
  assert.match(sharedRouting, /normalizedApp === 'ai_report'/, 'ai_report 未单独绑定时回退已绑定模型')
  assert.match(sharedRouting, /const fallbacks = \['paper_authoring', 'ai_grade'\]/, '回退顺序：AI 整理/清洗 → AI 初批')
  assert.match(sharedRouting, /fallback_from: fallbacks\[i\]/, '保留回退来源便于排查')

  assert.match(API, /const AI_REPORTS_TABLE = 'ai_reports'/)
  assert.match(API, /const AI_REPORT_ID_PREFIX = 'report_'/)
  const opsStart = API.indexOf('const OPS_TABLES')
  assert.ok(API.slice(opsStart, opsStart + 400).includes("'ai_reports'"), '运行状态包含 ai_reports 表计数')
})

test('数据声明与审计：cloudbase.app.json 声明 ai_reports，审计动作有中文标签', () => {
  assert.ok(MANIFEST.collections.includes('ai_reports'), 'cloudbase.app.json collections 需声明 ai_reports')
  assert.equal(MANIFEST.collection_access.ai_reports, 'team_read_owner_write')
  assert.match(OPS_PAGE, /ai_reports: 'AI 个性化报告 ai_reports'/)
  assert.match(OPS_PAGE, /'report\.ai\.generate': '生成 AI 个性化报告'/)
  assert.match(OPS_PAGE, /'report\.ai\.remove': '删除 AI 个性化报告'/)
})

test('前端接线：API 封装、管理员报告管理页、路由与菜单、AI 初批页入口', () => {
  assert.match(CLIENT, /export const generateAiReport = \(submissionId\) =>/)
  assert.match(CLIENT, /callRaw\('report\.ai\.generate', \{ submission_id: submissionId \}, \{ timeoutMs: 65000 \}\)/)
  assert.match(CLIENT, /export const listAiReports = \(payload\) => callRaw\('report\.ai\.list', payload \|\| \{\}\)/)
  assert.match(CLIENT, /export const getAiReport = \(payload\) => callRaw\('report\.ai\.get', payload \|\| \{\}\)/)
  assert.match(CLIENT, /export const removeAiReport = \(reportId\) =>/)

  assert.match(APP, /const AdminReports = lazyPage\(\(\) => import\('\.\/pages\/admin\/AdminReports\.jsx'\)\)/, '报告管理页按路由懒加载')
  assert.match(
    APP,
    /pattern: '#\/admin\/reports', name: 'admin\.reports', component: AdminReports, roles: \[ROLES\.ADMIN\], nav: true, title: '报告管理'/,
    '注册管理员报告管理路由'
  )
  assert.match(SHELL, /\{ hash: '#\/admin\/reports', label: '报告管理'/, '管理员侧栏含报告管理入口')

  assert.match(ADMIN_REPORTS, /import \{[\s\S]{0,200}Drawer[\s\S]{0,200}\} from 'antd'/)
  assert.match(ADMIN_REPORTS, /listAiReports\(\{ keyword: appliedKeyword \}\)/, '列表调用后端')
  assert.match(ADMIN_REPORTS, /listSubmissions\(\{ scope: 'all', limit: 200 \}\)/, '候选提交来自后端列表')
  assert.match(ADMIN_REPORTS, /FINAL_REVIEWED_STATES = \['final_reviewed', 'annotating', 'reporting', 'read'\]/, '只展示已老师终审的候选提交')
  assert.match(ADMIN_REPORTS, /generateAiReport\(targetId\)/, '一键生成')
  assert.match(ADMIN_REPORTS, /getAiReport\(\{ report_id: reportId \}\)/, '查看详情调用后端')
  assert.match(ADMIN_REPORTS, /removeAiReport\(report\.id\)/, '删除调用后端')
  assert.match(ADMIN_REPORTS, /confirmAction\(/, '覆盖生成与删除使用应用内确认框（不用 window.confirm）')
  assert.match(ADMIN_REPORTS, /<InfoTip title="个性化报告口径">/, '口径说明收进 InfoTip')
  assert.match(ADMIN_REPORTS, /下载 Markdown/, '提供 Markdown 下载')
  assert.match(ADMIN_REPORTS, /复制 Markdown/, '提供 Markdown 复制')
  assert.match(ADMIN_REPORTS, /老师终审确认结果/, '说明数据来源为老师终审')
  assert.ok(!/<(input|button|select|textarea)\b/.test(ADMIN_REPORTS), '报告管理页只用 antd 组件')
  assert.ok(!/window\.(confirm|alert|prompt)\(/.test(ADMIN_REPORTS), '不使用原生弹窗')
  assert.ok(!/\b(fetch|XMLHttpRequest)\b/.test(ADMIN_REPORTS), '页面不直接请求数据库/网络，只走封装 API')

  assert.match(PANEL, /import \{ generateAiReport, generateGradeReport \} from '\.\.\/lib\/api\.js'/)
  assert.match(PANEL, /5\. AI 个性化报告/, 'AI 初批页报告面板提供 AI 个性化报告入口')
  assert.match(PANEL, /<InfoTip title="AI 个性化报告口径">/)
  assert.match(PANEL, /generateAiReport\(submissionId\)/)
  assert.match(PANEL, /href="#\/admin\/reports"/, '管理员可跳到报告管理')
  assert.match(GRADE_PAGE, /<GradeReportPanel[\s\S]{0,260}isAdmin=\{Boolean\(me && me\.role === 'admin'\)\}/, '把管理员身份传给报告面板')
})
