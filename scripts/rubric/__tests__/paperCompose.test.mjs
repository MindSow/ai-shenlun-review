import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import {
  buildRubricFromComposeEditor,
  editorFromComposed,
  emptyComposeRule,
  paperPayloadFromEditor,
  questionPayloadFromEditor,
  validateComposeEditor
} from '../../../src/features/paper/paperCompose.js'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
const paperLayout = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'paper', 'docStandardize.js'))

function sampleComposed() {
  return {
    paper: {
      title: '2024 山东省考申论 A 卷第 1 题',
      year: '2024',
      province: '山东',
      exam_type: '省考',
      source: '',
      material_text: '给定资料 1：……'
    },
    questions: [
      {
        question_no: 'Q1',
        title: '归纳概括',
        question_type: 'summary',
        total_score: 15,
        word_limit: 250,
        stem: '请根据“给定资料 1”，概括 F 市如何实现从“能办”到“方便办”“高效办”。',
        requirements: ['全面、准确、有条理', '不超过 250 字'],
        reference_answer: '',
        intent_note: '',
        rubric: {
          title: '归纳概括采分点',
          rules: [
            {
              code: 'K1',
              group: '内容要点',
              point_no: '1',
              max_score: 3,
              criterion: '出现「打包办」或「一件事」的整合做法',
              negative_example: '只写「优化服务」而未出现任何具体做法关键词',
              tags: ['必答点'],
              note: '对应原文①'
            },
            {
              code: 'K2',
              group: '内容要点',
              point_no: '2',
              max_score: 12,
              criterion: '出现「数据共享」与「主动办理」的主动服务动作',
              negative_example: '只写「加强信息化建设」而未出现主动服务动作',
              tags: ['必答点'],
              note: ''
            }
          ]
        }
      }
    ],
    notes: ['第 1 题总分 15 分，与要点合计一致']
  }
}

test('editorFromComposed：结构转可编辑草稿（数字转字符串、要求转多行、标签用顿号连接、非法题型回落 summary）', () => {
  const structure = sampleComposed()
  structure.questions[0].question_type = 'not-a-type'
  const editor = editorFromComposed(structure)
  assert.equal(editor.paper.title, '2024 山东省考申论 A 卷第 1 题')
  const q = editor.questions[0]
  assert.equal(q.total_score, '15')
  assert.equal(q.word_limit, '250')
  assert.equal(q.question_type, 'summary', '未知题型应回落默认值，由管理员核对')
  assert.equal(q.requirements_text, '全面、准确、有条理\n不超过 250 字')
  assert.equal(q.rubric.rules[0].max_score, '3')
  assert.equal(q.rubric.rules[0].tags_text, '必答点')
  assert.deepEqual(editor.notes, ['第 1 题总分 15 分，与要点合计一致'])
})

test('editorFromComposed：AI 缺分值/缺规则时保留空值，不自动猜测分值', () => {
  const editor = editorFromComposed({
    paper: { title: '测试卷' },
    questions: [
      {
        question_no: 'Q1',
        title: '归纳概括',
        question_type: 'summary',
        total_score: null,
        word_limit: null,
        stem: '题干',
        rubric: { rules: [{ code: 'K1', max_score: null, criterion: '要点', negative_example: '反例' }] }
      }
    ]
  })
  assert.equal(editor.questions[0].total_score, '')
  assert.equal(editor.questions[0].word_limit, '')
  assert.equal(editor.questions[0].rubric.rules[0].max_score, '')
  const validation = validateComposeEditor(editor)
  assert.equal(validation.ok, false)
  assert.ok(validation.errors.some((e) => e.code === 'QUESTION_SCORE_INVALID'))
  assert.ok(validation.errors.some((e) => e.code === 'RULE_SCORE_INVALID'))
})

test('validateComposeEditor：合法草稿通过，并返回每题要点合计', () => {
  const editor = editorFromComposed(sampleComposed())
  const validation = validateComposeEditor(editor)
  assert.equal(validation.ok, true, JSON.stringify(validation.errors))
  assert.deepEqual(validation.questionSums, [15])
  assert.equal(validation.warnings.length, 0)
})

test('validateComposeEditor：缺标题 / 缺题干 / 缺短标题 / 要点合计不闭合 / 编号重复 / 缺不采分示例 都明确报错', () => {
  const editor = editorFromComposed(sampleComposed())
  editor.paper.title = '  '
  assert.ok(validateComposeEditor(editor).errors.some((e) => e.code === 'PAPER_TITLE_MISSING'))

  const noStem = editorFromComposed(sampleComposed())
  noStem.questions[0].stem = ''
  assert.ok(validateComposeEditor(noStem).errors.some((e) => e.code === 'QUESTION_STEM_MISSING'))

  const noTitle = editorFromComposed(sampleComposed())
  noTitle.questions[0].title = ''
  assert.ok(validateComposeEditor(noTitle).errors.some((e) => e.code === 'QUESTION_TITLE_MISSING'))

  const notClosed = editorFromComposed(sampleComposed())
  notClosed.questions[0].rubric.rules[1].max_score = '10'
  const notClosedResult = validateComposeEditor(notClosed)
  assert.equal(notClosedResult.ok, false)
  assert.ok(notClosedResult.errors.some((e) => e.code === 'SCORE_NOT_CLOSED' && /合计 13 分.*15 分/.test(e.message)))
  assert.deepEqual(notClosedResult.questionSums, [13])

  const dup = editorFromComposed(sampleComposed())
  dup.questions[0].rubric.rules[1].code = 'K1'
  assert.ok(validateComposeEditor(dup).errors.some((e) => e.code === 'CODE_DUPLICATED'))

  const noNeg = editorFromComposed(sampleComposed())
  noNeg.questions[0].rubric.rules[0].negative_example = ''
  assert.ok(validateComposeEditor(noNeg).errors.some((e) => e.code === 'NEGATIVE_EXAMPLE_EMPTY'))

  const noRules = editorFromComposed(sampleComposed())
  noRules.questions[0].rubric.rules = []
  assert.ok(validateComposeEditor(noRules).errors.some((e) => e.code === 'RUBRIC_EMPTY'))
})

test('validateComposeEditor：文章写作题提醒按要点式 assign 计分（warnings，不阻塞）', () => {
  const editor = editorFromComposed(sampleComposed())
  editor.questions[0].question_type = 'essay'
  const validation = validateComposeEditor(editor)
  assert.equal(validation.ok, true)
  assert.ok(validation.warnings.some((w) => /assign/.test(w.message)))
})

test('buildRubricFromComposeEditor：生成可入库 rubric（规则层 content、校验和确定、合计闭合）', () => {
  const editor = editorFromComposed(sampleComposed())
  const built = buildRubricFromComposeEditor(editor.questions[0], { rubric_id: 'RQ-TEST-001', version: 2 })
  assert.equal(built.passed, true, JSON.stringify(built.violations))
  const rubric = built.rubric
  assert.equal(rubric.rubric_id, 'RQ-TEST-001')
  assert.equal(rubric.version, 2)
  assert.equal(rubric.total_score, 15)
  assert.equal(rubric.rule_count, 2)
  assert.equal(rubric.scoring_strategy, 'assign')
  assert.equal(rubric.version_policy, 'append_only')
  assert.equal(rubric.template_ref, null)
  assert.deepEqual(rubric.layer_summary, { reusable_rule_count: 0, non_reusable_rule_count: 2 })
  assert.equal(rubric.rules[0].layer, 'content')
  assert.equal(rubric.rules[0].max_score, 3)
  assert.equal(rubric.rules[0].criterion, '出现「打包办」或「一件事」的整合做法')
  assert.equal(rubric.rules[1].tags.length, 1)
  assert.equal(typeof rubric.checksum, 'string')
  assert.equal(rubric.checksum.length, 64)

  // 同一内容重复构建 → 校验和一致；改分值 → 校验和变化
  const again = buildRubricFromComposeEditor(editor.questions[0], { rubric_id: 'RQ-TEST-001', version: 2 })
  assert.equal(again.rubric.checksum, rubric.checksum)
  const changed = editorFromComposed(sampleComposed())
  changed.questions[0].rubric.rules[0].criterion = '出现「打包办」即可'
  const changedBuilt = buildRubricFromComposeEditor(changed.questions[0], { rubric_id: 'RQ-TEST-001', version: 2 })
  assert.notEqual(changedBuilt.rubric.checksum, rubric.checksum)
})

test('buildRubricFromComposeEditor：分值不闭合时返回 violations，不产出 rubric', () => {
  const editor = editorFromComposed(sampleComposed())
  editor.questions[0].rubric.rules = [editor.questions[0].rubric.rules[0]]
  const built = buildRubricFromComposeEditor(editor.questions[0], { rubric_id: 'RQ-BAD', version: 1 })
  assert.equal(built.passed, false)
  assert.equal(built.rubric, null)
  assert.ok(built.violations.some((v) => v.code === 'SCORE_NOT_CLOSED'))
})

test('paperPayloadFromEditor / questionPayloadFromEditor：组装入库参数（要求按行拆分、空字数转 null）', () => {
  const editor = editorFromComposed(sampleComposed())
  editor.questions[0].word_limit = ''
  const paper = paperPayloadFromEditor(editor)
  assert.equal(paper.title, '2024 山东省考申论 A 卷第 1 题')
  assert.equal(paper.material_text, '给定资料 1：……')
  const q = questionPayloadFromEditor(editor.questions[0])
  assert.equal(q.question_no, 'Q1')
  assert.equal(q.total_score, 15)
  assert.equal(q.word_limit, null)
  assert.deepEqual(q.requirements, ['全面、准确、有条理', '不超过 250 字'])
  const rule = emptyComposeRule(editor.questions[0], 2)
  assert.equal(rule.code, 'K3')
  assert.equal(rule.point_no, '3')
})

test('AI 整理的轻量人工确认：要点标 AI 整理待核对、勾选确认后才能保存、导入记录人工确认', () => {
  const editor = editorFromComposed(sampleComposed())
  assert.equal(editor.questions[0].rubric.rules[0].ai_draft, true, 'AI 整理出的要点默认标待核对')
  assert.equal(editor.questions[0].rubric.rules[0].human_edited, false)
  assert.equal(emptyComposeRule({}, 0).ai_draft, false, '手动新增要点不算 AI 待核对')
  // 冻结进库的采分点规则只保留业务字段，不带 UI 核对标记
  const built = buildRubricFromComposeEditor(editor.questions[0], { rubric_id: 'RQ-CONFIRM', version: 1 })
  assert.equal(built.passed, true, JSON.stringify(built.violations))
  assert.equal(Object.prototype.hasOwnProperty.call(built.rubric.rules[0], 'ai_draft'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(built.rubric.rules[0], 'human_edited'), false)

  const panel = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminComposePanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'admin', 'adminPaperView.js'), 'utf8')
  assert.match(panel, /import \{[^}]*Checkbox[^}]*\} from 'antd'/, '确认使用 antd Checkbox')
  assert.match(panel, /const \[confirmed, setConfirmed\] = useState\(false\)/, '确认勾选默认未勾选')
  assert.match(panel, /我已逐条核对本卷全部采分点（判据 \/ 分值 \/ 负面示例）/, '保存前必做的确认勾选文案')
  assert.match(panel, /disabled=\{saving \|\| !validation \|\| !validation\.ok \|\| !confirmed\}/, '未确认时禁用保存按钮')
  assert.match(panel, /if \(!confirmed\) \{[\s\S]{0,200}HUMAN_CONFIRM_REQUIRED/, '未确认时保存被拒并明确提示')
  assert.match(panel, /importRubric\(\{ rubric: built\.rubric, source: 'direct-input', confirmed: true \}\)/, '导入时携带人工确认')
  assert.match(panel, /rule\.ai_draft \?[\s\S]{0,80}AI 整理 · 待核对/, 'AI 整理要点显示待核对标签')
  assert.match(panel, /human_edited \?[\s\S]{0,80}人工已改/, '编辑过的要点显示人工已改标签')
  assert.match(panel, /Object\.assign\(\{\}, r, \{ \[field\]: value, ai_draft: false, human_edited: true \}\)/, '编辑要点即标人工已改')
  assert.match(panel, /setEditor\(editorFromComposed\(structured\)\)|setConfirmed\(false\)\s*\n\s*setEditor\(editorFromComposed/, '重新整理会复位确认')
  for (const fn of ['patchPaper', 'patchQuestion', 'patchRule', 'patchRubricTitle', 'addQuestion', 'removeQuestion', 'addRule', 'removeRule']) {
    assert.match(panel, new RegExp('function ' + fn + '\\([^)]*\\) \\{\\s*\\n\\s*setConfirmed\\(false\\)'), fn + ' 编辑后复位确认勾选')
  }

  const api = readFileSync(path.join(ROOT, 'functions', 'api', 'index.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'api', 'kernel.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'api', 'handlers', 'rubric.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'api', 'handlers', 'grading.js'), 'utf8')
  const importStart = api.indexOf('async function handleRubricImport')
  const importEnd = api.indexOf('async function handleRubricList', importStart)
  const importBody = api.slice(importStart, importEnd)
  assert.match(importBody, /if \(importSource === 'direct-input' && !humanConfirmed\)/, '后端强制 direct-input 必须人工确认')
  assert.match(importBody, /return fail\('HUMAN_CONFIRM_REQUIRED'/, '未确认返回 HUMAN_CONFIRM_REQUIRED')
  assert.match(importBody, /human_confirmed: humanConfirmed,/, '采分点记录写入人工确认标记')
  assert.match(importBody, /confirmed_by: humanConfirmed \? actor\.uid : null,/, '记录确认人')
  assert.match(importBody, /confirmed_at: humanConfirmed \? nowIso\(\) : null,/, '记录确认时间')
  assert.match(importBody, /human_confirmed: humanConfirmed,\s*\n\s*confirmed_by: humanConfirmed \? actor\.uid : null\s*\n\s*\}\)/, '审计记录人工确认')
})

/* ------------------------------------------------------------------ */
/* 后端：整理 prompt、清洗、端点契约                                       */
/* ------------------------------------------------------------------ */

test('paperLayout.buildComposePrompt：约束只抄录/不猜分值/总分闭合，并附用户输入', () => {
  const prompt = paperLayout.buildComposePrompt('题目：概括做法（15分）\n赋分要点：1. 打包办 3分')
  assert.equal(typeof prompt.system, 'string')
  assert.match(prompt.system, /绝对禁止把总分平均分给各要点/)
  assert.match(prompt.system, /不得编造题目/)
  assert.match(prompt.system, /negative_example/)
  assert.match(prompt.system, /rubric/)
  assert.match(prompt.user, /赋分要点：1\. 打包办 3分/)
  assert.match(prompt.user, /概括做法/)
})

test('paperLayout.sanitizeComposedResult：保留 null 分值、规则清洗、notes 字符串化', () => {
  const clean = paperLayout.sanitizeComposedResult({
    paper: { title: '卷', material_text: '材料' },
    questions: [
      {
        question_no: '',
        title: '归纳概括',
        total_score: null,
        word_limit: '250',
        stem: '题干',
        requirements: ['甲', '', null],
        rubric: {
          rules: [
            { code: '', max_score: null, criterion: ' 要点 ', negative_example: ' 反例 ', tags: ['a', '', null] },
            { code: 'K2', max_score: 'abc', criterion: '要点2', negative_example: '反例2' }
          ]
        }
      }
    ],
    notes: [' 说明 ', '', null]
  })
  assert.equal(clean.questions.length, 1)
  const q = clean.questions[0]
  assert.equal(q.question_no, 'Q1')
  assert.equal(q.total_score, null)
  assert.equal(q.word_limit, 250)
  assert.deepEqual(q.requirements, ['甲'])
  assert.equal(q.rubric.rules[0].code, 'K1')
  assert.equal(q.rubric.rules[0].max_score, null, '无效分值必须保留 null，不能补数')
  assert.equal(q.rubric.rules[0].criterion, '要点')
  assert.deepEqual(q.rubric.rules[0].tags, ['a'])
  assert.equal(q.rubric.rules[1].max_score, null)
  assert.deepEqual(clean.notes, ['说明'])
})

test('paper.compose 端点：仅管理员/老师、只读不写库、调用已配置模型并返回结构', () => {
  const api = readFileSync(path.join(ROOT, 'functions', 'api', 'index.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'api', 'kernel.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'api', 'handlers', 'grading.js'), 'utf8')
  assert.match(api, /'paper\.compose': handlePaperCompose/)
  const idx = api.indexOf('async function handlePaperCompose')
  assert.ok(idx > 0)
  const body = api.slice(idx, idx + 2200)
  assert.match(body, /ROLES\.ADMIN && role !== ROLES\.TEACHER/)
  assert.match(body, /paperLayout\.buildComposePrompt/)
  assert.match(body, /callAiJson\(prompt/)
  assert.match(body, /grading\.extractJsonObject/)
  assert.match(body, /paperLayout\.sanitizeComposedResult/)
  assert.ok(!/insertRow|patchData|updateQuestion|writeAudit|importRubric/.test(body), '整理接口只读，不得写库')
})

test('前端接线：composePaperText + 直接输入面板（可编辑、校验、保存并绑定）', () => {
  const client = readFileSync(path.join(ROOT, 'src', 'lib', 'api.js'), 'utf8')
  assert.match(client, /export const composePaperText/)
  assert.match(client, /callRaw\('paper\.compose', \{ text:/)
  assert.match(client, /timeoutMs: 70000/)

  const panel = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminComposePanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'admin', 'adminPaperView.js'), 'utf8')
  assert.match(panel, /composePaperText\(text\)/)
  assert.match(panel, /function patchPaper/)
  assert.match(panel, /function patchQuestion/)
  assert.match(panel, /function patchRule/)
  assert.match(panel, /function addRule/)
  assert.match(panel, /function removeRule/)
  assert.match(panel, /function addQuestion/)
  assert.match(panel, /validateComposeEditor\(editor\)/)
  assert.match(panel, /buildRubricFromComposeEditor/)
  assert.match(panel, /createPaper\(/)
  assert.match(panel, /createQuestion\(/)
  assert.match(panel, /importRubric\(/)
  assert.match(panel, /updateQuestion\(/)
  assert.match(panel, /nextRubricVersion/)
  assert.ok(!/sk-[A-Za-z0-9]/.test(panel), '前端不得出现任何 API Key 形式的内容')

  const page = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminAssignments.jsx'), 'utf8')
  assert.match(page, /import AdminComposePanel from '\.\/AdminComposePanel\.jsx'/)
  assert.match(page, /<AdminComposePanel/)
  assert.match(page, /手动录入/)
  const composeAt = page.indexOf("addMode === 'compose'")
  const blankAt = page.indexOf('新建试卷', composeAt)
  const panelAt = page.indexOf('<AdminComposePanel', composeAt)
  assert.ok(composeAt >= 0 && blankAt > composeAt && panelAt > blankAt, '手动录入上下堆叠「新建试卷」与「AI 整理」两张卡')
  assert.doesNotMatch(page, /COMPOSE_MODES|composeMode/, '手动录入不再用 Segmented 子模式切换')
  assert.match(panel, /AI 整理[\s\S]{0,200}<InfoTip title="整理说明">/, '成卷面板卡片标题为「AI 整理」')
  assert.match(page, /handleCreate\(\)/, '空白试卷表单独立提交')
  assert.doesNotMatch(page, /composeHasEditor/, '空白试卷与 AI 整理不再共享提交按钮状态')
})
