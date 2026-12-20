import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import {
  TEMPLATE_CODES,
  findTemplate,
  instantiateTemplate,
  templateChecksum,
  validateTemplate,
  validateTemplateCatalog
} from '../template.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
const catalog = JSON.parse(readFileSync(path.join(ROOT, 'src', 'data', 'rubricTemplates.json'), 'utf8'))
const tagRules = JSON.parse(readFileSync(path.join(ROOT, 'scripts', 'rubric', 'tag-rules.json'), 'utf8'))

function summaryContent() {
  return [
    {
      code: 'K1',
      group: '内容要点',
      point_no: '1',
      max_score: 8,
      criterion: '必须写出「打包办」或「一件事」的整合做法，并至少出现「23 项」这类数量限定',
      negative_example: '只写「优化服务」等泛化表述，未出现任何业务整合的具体做法',
      tags: ['业务打包', '必答点']
    },
    {
      code: 'K2',
      group: '内容要点',
      point_no: '2',
      max_score: 6,
      criterion: '必须写出「数据共享」或「数据比对」，并出现「主动提醒」等主动服务动作',
      negative_example: '只写「加强信息化建设」，未出现数据共享或主动服务的具体动作',
      tags: ['数据共享', '必答点']
    }
  ]
}

function summaryQuestion(overrides = {}) {
  return Object.assign(
    {
      rubric_id: 'TEST-SD-2024-Q1',
      version: 1,
      title: '测试·归纳概括',
      question_type: 'summary',
      total_score: 15
    },
    overrides
  )
}

function executionContent() {
  const base = { group: '内容', tags: ['内容要点', '必答点'] }
  return [
    Object.assign({}, base, { code: 'K1', point_no: '1', max_score: 4, criterion: '必须写出赛事定位，出现「规模最大」「层次最高」中至少一项', negative_example: '只写「大赛成功举办」而未出现任何定位性表述' }),
    Object.assign({}, base, { code: 'K2', point_no: '2', max_score: 3, criterion: '必须写出组织保障，出现「协同联动」「拧成一股绳」中至少一项', negative_example: '完全未提及组织层面的保障措施' }),
    Object.assign({}, base, { code: 'K3', point_no: '3', max_score: 5, criterion: '必须写出机制创新，出现「企业出题」「常态机制」中至少一项', negative_example: '只写「促进产学研合作」而不出现任何具体机制名称' }),
    Object.assign({}, base, { code: 'K4', point_no: '4', max_score: 4, criterion: '必须写出政策成效，出现具体政策名称及「13.54 亿」这类具体数据', negative_example: '只写「出台优惠政策」而无具体政策名，或只写「成效显著」而不给数据' }),
    Object.assign({}, base, { code: 'K5', point_no: '5', max_score: 3, criterion: '必须出现「意义升华」「双向奔赴」等等价价值判断表述', negative_example: '以事实陈述结尾，未提炼出意义或价值判断' })
  ]
}

function analysisContent(scores) {
  const [a, b, c, d] = scores
  return [
    { code: 'K1', group: '释义', point_no: '1', max_score: a, criterion: '必须点明「乡村艺术建设」对本村振兴起推动/带动作用，且出现「自娱自乐」的反面转折', negative_example: '只复述原句字面意思，未说明这句话的实质含义', tags: ['点明句意', '必答点'] },
    { code: 'K2', group: '作用', point_no: '2', max_score: b, criterion: '必须写出文化与人居层面的变化，至少出现「民宿」「书屋」「美术馆」中的两项', negative_example: '只写「环境变好了」而不出现任何具体文化设施或场景名称', tags: ['文化人居', '必答点'] },
    { code: 'K3', group: '原因', point_no: '3', max_score: c, criterion: '必须同时具备产业/增收与主体地位两项，出现「文创」「休闲游」之一且出现「村民增收」之一', negative_example: '只写「带动经济」而不出现任何具体业态，或只写产业而未涉及村民主体地位', tags: ['增收主体', '必答点'] },
    { code: 'K4', group: '收束', point_no: '4', max_score: d, criterion: '必须写出群众自发与干部引导的双向作用，同时出现「群众自发」与「干部引导」', negative_example: '只写「政府重视」或只写「群众参与」，未体现两者结合', tags: ['群众干部', '必答点'] }
  ]
}

function measureContent() {
  const base = { group: '对策要点', tags: ['对策要点', '必答点'] }
  return [
    Object.assign({}, base, { code: 'K1', point_no: '1', max_score: 10, criterion: '必须针对材料问题提出具体对策，出现「完善」「建立」「加强」中至少一项并带具体对象', negative_example: '只写「重视问题」而不提出任何具体动作' }),
    Object.assign({}, base, { code: 'K2', point_no: '2', max_score: 10, criterion: '必须写出保障措施，出现「监督」「考核」「培训」中至少一项', negative_example: '对策全为口号，未出现任何保障措施名称' })
  ]
}

/* ------------------------------------------------------------------ */
/* 模板目录自身合法性                                                   */
/* ------------------------------------------------------------------ */

test('模板目录通过结构校验：五个题型齐全、版本唯一', () => {
  const problems = validateTemplateCatalog(catalog)
  assert.deepEqual(problems, [], `模板目录不合法：${JSON.stringify(problems)}`)
})

test('可复用层只包含题型骨架，不包含任何题目专属内容要点', () => {
  for (const template of catalog.templates) {
    assert.equal(template.layer, undefined) // 单模板不重复声明目录层
    for (const rule of template.generic_rules || []) {
      // 通用规则不允许写死具体题目里的材料词（如「打包办」「23 项」）
      assert.ok(
        !/打包办|一件事|数据共享|民宿|农家乐/.test(rule.criterion),
        `${template.template_id}/${rule.template_rule_id} 混入了题目专属内容，应属于不可复用层`
      )
    }
  }
})

test('4 个 assign 题型模板启用了策略，作文模板登记为 tiered 但 supported=false', () => {
  const assignTemplates = catalog.templates.filter((t) => t.supported === true)
  assert.equal(assignTemplates.length, 4)
  assert.deepEqual(assignTemplates.map((t) => t.question_type).sort(), ['analysis', 'execution', 'measure', 'summary'])
  for (const template of assignTemplates) {
    assert.equal(template.scoring_strategy, 'assign')
    assert.ok(template.groups.some((g) => g.layer === 'content'), '必须有逐题内容层分组')
  }

  const essay = findTemplate(catalog, 'TPL-ESSAY')
  assert.equal(essay.supported, false)
  assert.equal(essay.scoring_strategy, 'tiered')
  assert.equal(essay.tiers.length, 4, '档位制必须显式登记四档')
})

test('validateTemplate 能拦住未声明占位变量', () => {
  const broken = JSON.parse(JSON.stringify(findTemplate(catalog, 'TPL-SUMMARY')))
  broken.generic_rules[0].variables = ['word_min']
  const problems = validateTemplate(broken)
  assert.ok(problems.some((p) => p.message.includes('{{word_max}}')), '不得放过未声明的占位变量')
})

/* ------------------------------------------------------------------ */
/* 实例化：可复用 + 不可复用 → 冻结实例                                 */
/* ------------------------------------------------------------------ */

test('归纳概括实例化：通用结构规则自动展开，内容要点逐题填入，分值闭合', () => {
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-SUMMARY',
    question: summaryQuestion(),
    contentRules: summaryContent(),
    variables: { word_min: 220, word_max: 245 },
    tagRules
  })

  assert.equal(result.passed, true, JSON.stringify(result.violations))
  const rubric = result.rubric
  assert.equal(rubric.total_score, 15)
  assert.equal(rubric.rules.length, 3)

  const generic = rubric.rules.filter((r) => r.layer === 'generic')
  const content = rubric.rules.filter((r) => r.layer === 'content')
  assert.equal(generic.length, 1)
  assert.equal(content.length, 2)
  assert.equal(generic[0].code, 'S1')
  assert.equal(generic[0].max_score, 1)
  assert.match(generic[0].criterion, /220—245/)
  assert.doesNotMatch(generic[0].criterion, /\{\{/, '占位变量必须全部替换')
  assert.equal(generic[0].template_rule_id, 'SUMMARY-STRUCTURE-1')

  // 内容要点保持逐题原样，不被模板覆盖
  assert.deepEqual(content.map((r) => r.code), ['K1', 'K2'])
  assert.match(content.find((r) => r.code === 'K1').criterion, /打包办/)

  assert.deepEqual(rubric.layer_summary, { reusable_rule_count: 1, non_reusable_rule_count: 2 })
  assert.equal(rubric.template_ref.template_id, 'TPL-SUMMARY')
  assert.equal(rubric.template_ref.template_version, 1)
  assert.equal(rubric.template_ref.template_checksum, templateChecksum(findTemplate(catalog, 'TPL-SUMMARY')))
  assert.ok(rubric.checksum)
})

test('模板只负责结构分：内容要点分值不足导致总分不闭合时必须拒绝', () => {
  const content = summaryContent()
  content[1].max_score = 5 // 合计 13 + 通用 1 = 14 ≠ 15
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-SUMMARY',
    question: summaryQuestion(),
    contentRules: content,
    variables: { word_min: 220, word_max: 245 },
    tagRules
  })
  assert.equal(result.passed, false)
  assert.ok(result.violations.some((v) => v.code === 'SCORE_NOT_CLOSED'))
  assert.equal(result.rubric, null)
})

test('通用规则缺少占位变量（字数）时必须拒绝，不能留下 {{word_max}}', () => {
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-SUMMARY',
    question: summaryQuestion(),
    contentRules: summaryContent(),
    tagRules
  })
  assert.equal(result.passed, false)
  assert.ok(result.violations.some((v) => v.code === TEMPLATE_CODES.TEMPLATE_VAR_MISSING))
  assert.deepEqual(
    result.violations.find((v) => v.code === TEMPLATE_CODES.TEMPLATE_VAR_MISSING).detail.missing.sort(),
    ['word_max', 'word_min']
  )
})

test('贯彻执行实例化：格式三项由模板展开（6 分），内容要点 19 分闭合到 25', () => {
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-EXECUTION',
    question: {
      rubric_id: 'TEST-SD-2024-Q3',
      version: 1,
      title: '测试·应用文',
      question_type: 'execution',
      total_score: 25
    },
    contentRules: executionContent(),
    variables: { doc_type: '新闻短评', word_min: 360, word_max: 400 },
    tagRules
  })

  assert.equal(result.passed, true, JSON.stringify(result.violations))
  const rubric = result.rubric
  assert.deepEqual(rubric.groups.map((g) => g.name), ['格式', '内容'], '分组顺序按模板骨架')
  const generic = rubric.rules.filter((r) => r.layer === 'generic')
  assert.deepEqual(generic.map((r) => r.code), ['F1', 'F2', 'F3'])
  assert.equal(generic.reduce((sum, r) => sum + r.max_score, 0), 6)
  assert.match(generic.find((r) => r.code === 'F2').criterion, /新闻短评体例/)
  assert.equal(rubric.rules.filter((r) => r.layer === 'content').length, 5)
})

test('综合分析实例化：可选通用规则默认不启用', () => {
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-ANALYSIS',
    question: { rubric_id: 'TEST-SD-2024-Q2', version: 1, title: '测试·词句理解', question_type: 'analysis', total_score: 20 },
    contentRules: analysisContent([4, 6, 6, 4]),
    tagRules
  })
  assert.equal(result.passed, true, JSON.stringify(result.violations))
  assert.equal(result.rubric.rules.every((r) => r.layer === 'content'), true)
  assert.equal(result.rubric.layer_summary.reusable_rule_count, 0)
})

test('综合分析显式启用可选条理规则：通用 2 分 + 内容 18 分闭合到 20', () => {
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-ANALYSIS',
    question: { rubric_id: 'TEST-SD-2024-Q2B', version: 1, title: '测试·词句理解', question_type: 'analysis', total_score: 20 },
    contentRules: analysisContent([4, 5, 5, 4]),
    include_optional_generic: ['ANALYSIS-LENGTH-1'],
    variables: { word_limit: 350 },
    tagRules
  })
  assert.equal(result.passed, true, JSON.stringify(result.violations))
  const generic = result.rubric.rules.filter((r) => r.layer === 'generic')
  assert.equal(generic.length, 1)
  assert.equal(generic[0].template_rule_id, 'ANALYSIS-LENGTH-1')
  assert.match(generic[0].criterion, /350/)
  assert.equal(result.rubric.total_score, 20)
})

test('提出对策可选通用规则挂在 content 分组上也是 generic 层，且只能显式启用', () => {
  const withoutGeneric = instantiateTemplate({
    catalog,
    template_id: 'TPL-MEASURE',
    question: { rubric_id: 'TEST-MEASURE-1', version: 1, title: '测试·对策', question_type: 'measure', total_score: 20 },
    contentRules: measureContent(),
    tagRules
  })
  assert.equal(withoutGeneric.passed, true, JSON.stringify(withoutGeneric.violations))
  assert.equal(withoutGeneric.rubric.rules.every((r) => r.layer === 'content'), true)

  const content = measureContent()
  content[0].max_score = 8
  content[1].max_score = 8 // 内容 16 + 通用针对性 2 = 18
  const withGeneric = instantiateTemplate({
    catalog,
    template_id: 'TPL-MEASURE',
    question: { rubric_id: 'TEST-MEASURE-2', version: 1, title: '测试·对策', question_type: 'measure', total_score: 18 },
    contentRules: content,
    include_optional_generic: ['MEASURE-PERTINENCE-1'],
    tagRules
  })
  assert.equal(withGeneric.passed, true, JSON.stringify(withGeneric.violations))
  const generic = withGeneric.rubric.rules.filter((r) => r.layer === 'generic')
  assert.equal(generic.length, 1)
  assert.equal(generic[0].code, 'P1')
  assert.equal(generic[0].group, '对策要点')
  assert.equal(generic[0].template_rule_id, 'MEASURE-PERTINENCE-1')
})

test('作文模板不可实例化：tiered 未实现时明确拒绝而不是按 assign 硬算', () => {
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-ESSAY',
    question: { rubric_id: 'TEST-ESSAY-1', version: 1, title: '测试·作文', question_type: 'essay', total_score: 40 },
    contentRules: [],
    tagRules
  })
  assert.equal(result.passed, false)
  assert.equal(result.rubric, null)
  assert.ok(result.violations.some((v) => v.code === TEMPLATE_CODES.TEMPLATE_UNSUPPORTED))
})

/* ------------------------------------------------------------------ */
/* 两层边界：不可越层                                                   */
/* ------------------------------------------------------------------ */

test('逐题内容要点不得声明为 generic 层（防止绕过模板复用）', () => {
  const content = summaryContent()
  content[0].layer = 'generic'
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-SUMMARY',
    question: summaryQuestion(),
    contentRules: content,
    variables: { word_min: 220, word_max: 245 },
    tagRules
  })
  assert.equal(result.passed, false)
  assert.ok(result.violations.some((v) => v.code === TEMPLATE_CODES.LAYER_OVERRIDE_FORBIDDEN))
})

test('内容要点不能放进 generic 分组', () => {
  const content = summaryContent()
  content[0].group = '结构与条理'
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-SUMMARY',
    question: summaryQuestion(),
    contentRules: content,
    variables: { word_min: 220, word_max: 245 },
    tagRules
  })
  assert.equal(result.passed, false)
  assert.ok(result.violations.some((v) => v.code === TEMPLATE_CODES.CONTENT_RULE_IN_GENERIC_GROUP))
})

test('内容要点分组必须在模板中声明（防止自造分组绕过骨架）', () => {
  const content = summaryContent()
  content[0].group = '自由发挥'
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-SUMMARY',
    question: summaryQuestion(),
    contentRules: content,
    variables: { word_min: 220, word_max: 245 },
    tagRules
  })
  assert.equal(result.passed, false)
  assert.ok(result.violations.some((v) => v.code === TEMPLATE_CODES.CONTENT_GROUP_MISSING))
})

test('模板分组最少条数约束生效：内容要点不能为空', () => {
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-SUMMARY',
    question: summaryQuestion(),
    contentRules: [],
    variables: { word_min: 220, word_max: 245 },
    tagRules
  })
  assert.equal(result.passed, false)
  assert.ok(result.violations.some((v) => v.code === TEMPLATE_CODES.TEMPLATE_GROUP_RULES))
})

test('题目题型与模板题型不一致时拒绝', () => {
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-SUMMARY',
    question: summaryQuestion({ question_type: 'analysis' }),
    contentRules: summaryContent(),
    variables: { word_min: 220, word_max: 245 },
    tagRules
  })
  assert.equal(result.passed, false)
  assert.ok(result.violations.some((v) => v.code === TEMPLATE_CODES.TEMPLATE_QUESTION_TYPE_MISMATCH))
})

test('不存在的可选通用规则 id 明确报错，不静默忽略', () => {
  const result = instantiateTemplate({
    catalog,
    template_id: 'TPL-ANALYSIS',
    question: { rubric_id: 'TEST-SD-2024-Q2C', version: 1, title: '测试', question_type: 'analysis', total_score: 20 },
    contentRules: analysisContent([4, 6, 6, 4]),
    include_optional_generic: ['NOT-EXIST'],
    tagRules
  })
  assert.equal(result.passed, false)
  assert.ok(result.violations.some((v) => v.code === TEMPLATE_CODES.TEMPLATE_OPTION_UNKNOWN))
})

/* ------------------------------------------------------------------ */
/* 冻结语义：改模板不改历史实例                                         */
/* ------------------------------------------------------------------ */

test('同一输入重复实例化得到相同 checksum；修改模板不影响已实例化的 rubric', () => {
  const first = instantiateTemplate({
    catalog,
    template_id: 'TPL-SUMMARY',
    question: summaryQuestion(),
    contentRules: summaryContent(),
    variables: { word_min: 220, word_max: 245 },
    tagRules
  })
  const second = instantiateTemplate({
    catalog,
    template_id: 'TPL-SUMMARY',
    question: summaryQuestion(),
    contentRules: summaryContent(),
    variables: { word_min: 220, word_max: 245 },
    tagRules
  })
  assert.equal(first.passed, true)
  assert.equal(first.rubric.checksum, second.rubric.checksum, '同一内容应得到相同 checksum')

  const mutableCatalog = JSON.parse(JSON.stringify(catalog))
  const template = findTemplate(mutableCatalog, 'TPL-SUMMARY')
  template.generic_rules[0].criterion = '改版后的结构判据，字数 {{word_min}}—{{word_max}}'
  template.generic_rules[0].max_score = 2

  // 旧实例是自包含的：判据、分值、checksum 全部不变
  const oldS1 = first.rubric.rules.find((r) => r.code === 'S1')
  assert.equal(oldS1.max_score, 1)
  assert.match(oldS1.criterion, /全文有总括句/)

  // 新模板需要升版本才能再实例化（此处演示同版本内容已变化：checksum 不同）
  const third = instantiateTemplate({
    catalog: mutableCatalog,
    template_id: 'TPL-SUMMARY',
    question: summaryQuestion({ rubric_id: 'TEST-SD-2024-Q1-V2', version: 2 }),
    contentRules: summaryContent(),
    variables: { word_min: 220, word_max: 245 },
    tagRules
  })
  // 内容 14 + 通用 2 = 16 ≠ 15，被分值闭合拦下——模板改版不会悄悄改变预算
  assert.equal(third.passed, false)
  assert.ok(third.violations.some((v) => v.code === 'SCORE_NOT_CLOSED'))
})
