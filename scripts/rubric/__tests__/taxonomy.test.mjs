import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import {
  TAXONOMY,
  QUESTION_TYPES,
  RUBRIC_DIMENSIONS,
  RULE_KINDS,
  SCORING_MODELS,
  EVIDENCE_TYPES,
  ESSAY_TIERS,
  getQuestionTypeMeta,
  listSubtypes,
  getSubtypeMeta,
  suggestQuestionType,
  suggestQuestionSubtype,
  getDimensionMeta,
  dimensionsForQuestionType,
  resolveGroupDimension,
  templateForType,
  validateTaxonomy,
  suggestDocType,
  suggestAnswerElements,
  suggestMaterialScope,
  suggestTaxonomyProfile,
  getSubtypeMeta as getSubtype
} from '../../../src/features/rubric/taxonomy.js'
import { cleanPaperSource } from '../../../src/features/paper/paperPackClean.js'
import { normalizePaperPack, questionPayloadFromPack } from '../../../src/features/paper/paperPack.js'
import { tree } from './_helpers/source.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
const templates = JSON.parse(readFileSync(path.join(ROOT, 'src', 'data', 'rubricTemplates.json'), 'utf8'))
const tagRules = JSON.parse(readFileSync(path.join(ROOT, 'scripts', 'rubric', 'tag-rules.json'), 'utf8'))

test('类目表本身通过完整性与一致性校验（题型/子类/维度/分组/档位/互斥标签）', () => {
  const report = validateTaxonomy(TAXONOMY)
  assert.deepEqual(report.issues, [], '类目表不应有任何一致性问题')
  assert.equal(report.ok, true)
  assert.equal(report.stats.question_types, 5)
  assert.equal(report.stats.scoring_models, 3)
  assert.equal(report.stats.answer_elements, 10)
  assert.ok(report.stats.subtypes >= 25, '二级子类应足够详细（至少 25 个）')
  assert.ok(report.stats.dimensions >= 10, '评分维度应覆盖基础维度与作文维度')
  assert.ok(report.stats.groups_mapped >= 11, '应覆盖全部模板分组映射')
})

test('一级题型与 constants.js 的 QUESTION_TYPES 完全一致，且与现有模板、给分方式一一对应', () => {
  const constants = readFileSync(path.join(ROOT, 'src', 'lib', 'constants.js'), 'utf8')
  for (const type of QUESTION_TYPES) {
    assert.ok(constants.includes(type.code), 'constants.js 缺少题型 ' + type.code)
    assert.equal(getQuestionTypeMeta(type.code).label, type.label)
    const tpl = templateForType(type.code)
    assert.ok(tpl, '题型 ' + type.code + ' 找不到对应模板')
    assert.equal(tpl.question_type, type.code)
    assert.equal(tpl.scoring_strategy, type.scoring_strategy)
    assert.equal(tpl.scoring_strategy, type.code === 'essay' ? 'tiered' : 'assign')
  }
  // 模板目录里的每个模板都应在类目表里有归属题型
  for (const tpl of templates.templates || []) {
    const type = QUESTION_TYPES.find((t) => t.template_id === tpl.template_id)
    assert.ok(type, '模板 ' + tpl.template_id + ' 未在类目表中归属任何题型')
    assert.equal(type.code, tpl.question_type)
  }
})

test('题目子类是有限枚举、编码规范、字段详细（定义/识别特征/评分焦点/常见失误）', () => {
  const all = listSubtypes()
  const codes = all.map((s) => s.code)
  assert.equal(new Set(codes).size, codes.length, '子类 code 不得重复')
  for (const type of QUESTION_TYPES) {
    const subs = listSubtypes(type.code)
    assert.ok(subs.length >= 5, type.code + ' 子类应至少 5 个（当前 ' + subs.length + '）')
    for (const sub of subs) {
      assert.ok(sub.code.startsWith(type.code + '.'), '子类编码应以题型前缀开头：' + sub.code)
      assert.ok(sub.label && sub.definition && sub.score_focus, '子类 ' + sub.code + ' 字段不完整')
      assert.ok(sub.prompt_markers.length >= 2, '子类 ' + sub.code + ' 应有至少 2 条识别特征')
      assert.ok(sub.common_mistakes.length >= 2, '子类 ' + sub.code + ' 应写明常见失误')
      const meta = getSubtypeMeta(sub.code)
      assert.equal(meta.question_type, type.code)
      assert.equal(meta.label, sub.label)
    }
  }
  // 按题型查询只返回该题型子类；未知 code 返回 null
  assert.ok(listSubtypes('summary').every((s) => s.code.startsWith('summary.')))
  assert.equal(getSubtypeMeta('nope.x'), null)
  assert.equal(getQuestionTypeMeta(''), null)
})

test('评分维度类目：维度定义/适用题型/证据类型齐全，模板分组全部有归属且层级一致', () => {
  const codes = RUBRIC_DIMENSIONS.map((d) => d.code)
  for (const required of ['content', 'structure', 'format', 'language', 'length', 'essay_intent', 'essay_argument', 'essay_structure', 'essay_language', 'essay_roll']) {
    assert.ok(codes.includes(required), '缺少维度 ' + required)
  }
  const evidenceCodes = EVIDENCE_TYPES.map((e) => e.code)
  for (const dim of RUBRIC_DIMENSIONS) {
    assert.ok(dim.label && dim.definition, '维度 ' + dim.code + ' 缺少说明')
    assert.ok(Array.isArray(dim.applies_to) && dim.applies_to.length, '维度 ' + dim.code + ' 缺少适用题型')
    for (const ev of dim.evidence_types || []) {
      assert.ok(evidenceCodes.includes(ev), '维度 ' + dim.code + ' 引用未知证据类型 ' + ev)
    }
  }
  assert.ok(getDimensionMeta('content').label === '内容要点')
  assert.ok(getDimensionMeta('format').layer === 'generic')
  assert.ok(getDimensionMeta('essay_intent').layer === 'tiered')

  // rubricTemplates.json 每个分组都必须映射到维度，且 layer 与映射一致
  const groupSeen = new Set()
  for (const tpl of templates.templates || []) {
    for (const group of tpl.groups || []) {
      groupSeen.add(group.name)
      const mapped = resolveGroupDimension(group.name)
      assert.ok(mapped, '模板分组未映射：' + group.name)
      const dim = getDimensionMeta(mapped.dimension)
      assert.ok(dim, '分组 ' + group.name + ' 指向未知维度')
      assert.equal(mapped.layer, dim.layer, '分组 ' + group.name + ' 的 layer 应与维度一致')
      assert.equal(mapped.layer, group.layer, '分组 ' + group.name + ' 的 layer 应与模板分组一致')
      assert.equal(mapped.owner, tpl.question_type, '分组 ' + group.name + ' 归属题型应与模板一致')
    }
  }
  assert.ok(groupSeen.size >= 11)
  assert.equal(resolveGroupDimension('不存在的组'), null)
})

test('给分方式、规则类型、证据类型、作文档位与互斥标签（对齐全套模板与 tag-rules）', () => {
  const models = SCORING_MODELS.map((m) => m.code)
  assert.deepEqual(models, ['assign', 'tiered', 'deduct'])
  assert.equal(SCORING_MODELS.find((m) => m.code === 'assign').implemented, true)
  assert.equal(SCORING_MODELS.find((m) => m.code === 'tiered').implemented, false)
  assert.equal(SCORING_MODELS.find((m) => m.code === 'deduct').implemented, false)
  for (const m of SCORING_MODELS) assert.ok(m.label && m.note)

  const kinds = RULE_KINDS.map((k) => k.code)
  for (const code of ['required_point', 'bonus_point', 'generic_rule', 'tier_anchor', 'deduction']) {
    assert.ok(kinds.includes(code), '缺少规则类型 ' + code)
  }
  assert.equal(RULE_KINDS.find((k) => k.code === 'required_point').layer, 'content')
  assert.equal(RULE_KINDS.find((k) => k.code === 'generic_rule').layer, 'generic')
  assert.equal(RULE_KINDS.find((k) => k.code === 'deduction').layer, 'penalty')

  // 作文档位与 TPL-ESSAY.tiers 完全一致
  const essayTpl = (templates.templates || []).find((t) => t.template_id === 'TPL-ESSAY')
  assert.deepEqual(
    ESSAY_TIERS.map((t) => ({ name: t.name, min_score: t.min_score, max_score: t.max_score })),
    essayTpl.tiers
  )
  for (const tier of ESSAY_TIERS) assert.ok(tier.description && tier.description.length > 10, '档位缺少描述 ' + tier.name)

  // 受控标签互斥对与 scripts/rubric/tag-rules.json 一致（保持两项校验口径不变）
  const controlledPairs = TAXONOMY.rubric_categories.controlled_tags.exclusive_pairs
  assert.deepEqual(controlledPairs, tagRules.mutually_exclusive_pairs)
  assert.ok(TAXONOMY.rubric_categories.controlled_tags.point_nature.includes('必答点'))
  assert.ok(TAXONOMY.rubric_categories.controlled_tags.point_nature.includes('可选加分点'))
})

test('题型维度权重表：谁得分、分值占比、建议分组明确且引用合法维度', () => {
  const summary = dimensionsForQuestionType('summary')
  assert.equal(summary[0].dimension, 'content')
  assert.equal(summary[0].group, '内容要点')
  assert.equal(summary[0].label, '内容要点')
  assert.match(summary[0].weight_percent, /85-95/)
  assert.ok(summary.some((d) => d.group === '结构与条理'))

  const analysis = dimensionsForQuestionType('analysis')
  assert.deepEqual(['释义', '作用', '原因', '收束'].every((g) => analysis.some((d) => d.group === g)), true)
  const measure = dimensionsForQuestionType('measure')
  assert.ok(measure.some((d) => d.group === '对策要点'))
  const execution = dimensionsForQuestionType('execution')
  assert.ok(execution.some((d) => d.group === '内容'))
  assert.ok(execution.some((d) => d.group === '格式'))
  const essay = dimensionsForQuestionType('essay')
  assert.deepEqual(essay.map((d) => d.group), ['立意', '论证', '结构', '语言', '卷面'])
  assert.ok(essay.every((d) => d.dimension_meta && d.dimension_meta.layer === 'tiered'))
  // execution 必须声明文种/身份/对象/目的四要素
  assert.deepEqual(
    getQuestionTypeMeta('execution').required_context.map((x) => x.code).sort(),
    ['audience', 'doc_type', 'identity', 'purpose'].sort()
  )
  // 未知题型返回空数组
  assert.deepEqual(dimensionsForQuestionType('nope'), [])
})

test('按题干建议题型与子类：典型设问能命中正确类目，空文本返回 null', () => {
  const cases = [
    ['根据给定资料 1，概括 F 市实现「能办」到「方便办」「高效办」的主要做法。', 'summary', 'summary.single_element'],
    ['谈谈对「点燃了乡村文化振兴的星火」的理解。', 'analysis', 'analysis.phrase_understanding'],
    ['请分析「线上」与「线下」的关系。', 'analysis', 'analysis.relationship'],
    ['针对材料反映的问题，提出解决对策。', 'measure', 'measure.problem_derived'],
    ['为这篇报道配写一篇短评。', 'execution', 'execution.publicity'],
    ['给广大市民写一封公开信，倡议文明出行。', 'execution', 'execution.proposal_letter'],
    ['请写一份关于开展读书月活动的实施方案。', 'execution', 'execution.plan'],
    ['以「……之帆」为题，写一篇文章（1000—1200 字）。', 'essay', 'essay.proposition']
  ]
  for (const [text, type, subtype] of cases) {
    const t = suggestQuestionType(text)
    assert.ok(t, '未识别题型：' + text)
    assert.equal(t.code, type, '题型错误：' + text)
    const s = suggestQuestionSubtype(type, text)
    assert.ok(s, '未识别子类：' + text)
    assert.equal(s.code, subtype, '子类错误：' + text + '（得到 ' + s.code + '）')
    assert.equal(getSubtypeMeta(s.code).label, s.label)
  }
  // 不传题型时先推断题型再匹配子类
  assert.equal(suggestQuestionSubtype('', '谈谈对……的理解').code, 'analysis.phrase_understanding')
  assert.equal(suggestQuestionType('   '), null)
  assert.equal(suggestQuestionSubtype('', ''), null)
})

test('管理端参考页接线：采分点管理新增「标准类目」tab，只读展示题型/分组/维度/档位', () => {
  const rubricsPage = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminRubrics.jsx'), 'utf8')
  assert.match(rubricsPage, /import TaxonomyReference from '\.\.\/\.\.\/components\/TaxonomyReference\.jsx'/)
  assert.match(rubricsPage, /title="标准类目（题目 × 评分标准）"/, '标准类目页签应带完整说明')
  assert.match(rubricsPage, /key: 'taxonomy',/)
  assert.match(rubricsPage, /activeKey=\{tab\}/)
  assert.match(rubricsPage, /\{tab === 'taxonomy' \? <TaxonomyReference \/> : null\}/)

  const page = readFileSync(path.join(ROOT, 'src', 'components', 'TaxonomyReference.jsx'), 'utf8')
  for (const token of ['QUESTION_TYPES', 'RUBRIC_DIMENSIONS', 'GROUP_MAPPING', 'RULE_KINDS', 'SCORING_MODELS', 'EVIDENCE_TYPES', 'ESSAY_TIERS', 'ANSWER_ELEMENTS', 'MATERIAL_SCOPES']) {
    assert.ok(page.includes(token), '参考页未展示 ' + token)
  }
  assert.match(page, /一、题目类目（5 大类 · 32 子类）/)
  assert.match(page, /二、评分标准类目：评分维度/)
  assert.match(page, /三、采分点分组映射/)
  assert.match(page, /四、规则类型、给分方式与证据类型/)
  assert.match(page, /五、文章写作档位/)
  assert.match(page, /六、受控标签/, '参考页应展示受控标签取值')
  assert.match(page, /七、示例：题目画像与模板对照/, '参考页应展示示例对照')
  assert.ok(!/callRaw\(|insertRow|updateRow|fetch\(/.test(page), '标准类目页只读，不得发起写操作')
})

test('标准类目只保留「采分点库 → 标准类目」一个入口：独立页面/菜单/路由已移除', () => {
  const app = readFileSync(path.join(ROOT, 'src', 'App.jsx'), 'utf8')
  const shell = readFileSync(path.join(ROOT, 'src', 'components', 'AppShell.jsx'), 'utf8')
  const rubricsPage = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminRubrics.jsx'), 'utf8')

  assert.ok(!/AdminTaxonomy/.test(app), 'App 不应再引入独立标准类目页')
  assert.ok(!/'#\/admin\/taxonomy'/.test(app), '不应再保留 #/admin/taxonomy 路由')
  assert.ok(!/hash: '#\/admin\/taxonomy'/.test(shell), '管理员菜单不应再有「标准类目」项')
  assert.ok(!/label: '标准类目'/.test(shell), '管理员菜单不应再出现标准类目')
  // 采分点库里的标准类目 tab 保留且仍是唯一入口（标题与渲染在上一用例已断言，这里只确认页签文字仍在）
  assert.match(rubricsPage, />\s*标准类目\s*</, '页签标题应为「标准类目」')
})

test('标准类目接入清洗/归类：单文件规则清洗给每题附题型子类/要素/材料范围/应用文四要素，并可写入题目载荷', () => {
  const rawText = [
    '2024 年山东省考申论 A 卷',
    '材料一：F 市推进政务服务改革……',
    'Q1 归纳概括（15 分）',
    '根据给定资料 1，概括 F 市实现「能办」到「方便办」的主要做法。',
    '要求：全面、准确，不超过 250 字。',
    'Q2 应用文（25 分）',
    'A 市将举办全国博士后创新创业大赛，请以组委会名义写一篇短评。',
    '要求：观点鲜明，不超过 400 字。'
  ].join('\n')
  const cleaned = cleanPaperSource(rawText, { file: 'a.md', format: 'md' })
  assert.equal(cleaned.ok, true, JSON.stringify(cleaned.error))
  const pack = cleaned.packs[0]
  assert.ok(pack)
  const q1 = pack.questions[0]
  assert.equal(q1.question_type, 'summary')
  assert.equal(q1.subtype, 'summary.single_element', '单一要素概括应命中子类')
  assert.ok(q1.elements.includes('measure'), '「做法」应命中作答要素 measure')
  assert.equal(q1.material_scope, 'single', '「给定资料 1」应识别为单则材料')
  const q2 = pack.questions.find((x) => x.question_type === 'execution')
  assert.ok(q2, '应用文题应识别为 execution')
  assert.equal(q2.subtype, 'execution.publicity', '「短评」应命中宣传评论类')
  assert.ok(q2.material_scope === '' || q2.material_scope === 'all', '未限定资料的范围不臆断为单则')
  assert.ok(typeof q2.context === 'object')

  // normalizePaperPack 保留类目字段；非法/不匹配值会被过滤；载荷带出供入库持久化
  const normalized = normalizePaperPack({
    paper: { title: '卷' },
    questions: [
      {
        question_no: 'Q1',
        question_type: 'execution',
        subtype: 'execution.publicity',
        elements: ['fact', 'nope', 'viewpoint', 'fact'],
        material_scope: 'multiple',
        context: { doc_type: '短评', identity: '组委会', audience: '读者', purpose: '评论赛事', extra: '丢弃' }
      },
      { question_no: 'Q2', question_type: 'summary', subtype: 'execution.publicity', elements: ['bad'], material_scope: 'nope' }
    ]
  })
  const n1 = normalized.questions[0]
  assert.equal(n1.subtype, 'execution.publicity')
  assert.deepEqual(n1.elements, ['fact', 'viewpoint'])
  assert.equal(n1.material_scope, 'multiple')
  assert.deepEqual(n1.context, { doc_type: '短评', identity: '组委会', audience: '读者', purpose: '评论赛事' })
  const n2 = normalized.questions[1]
  assert.equal(n2.subtype, '', '子类与题型不匹配必须丢弃，不得写成错误题型')
  assert.deepEqual(n2.elements, [])
  assert.equal(n2.material_scope, '')
  const payload = questionPayloadFromPack(normalized, 0)
  assert.equal(payload.subtype, 'execution.publicity')
  assert.deepEqual(payload.elements, ['fact', 'viewpoint'])
  assert.equal(payload.material_scope, 'multiple')
  assert.equal(payload.context.doc_type, '短评')
})

test('题目档案建议：文种/要素/材料范围/应用文身份从题干原文取，不编造；空文本返回空建议', () => {
  assert.equal(suggestDocType('请写一份关于开展读书月活动的实施方案。'), '工作方案/实施方案')
  assert.equal(suggestDocType('为报道配写一篇短评。'), '短评/新闻稿/评论')
  assert.equal(suggestDocType('今天天气不错'), '')
  assert.deepEqual(suggestAnswerElements('分析该做法的成效与问题'), ['problem', 'effect', 'measure'])
  assert.deepEqual(suggestAnswerElements(''), [])
  assert.equal(suggestMaterialScope('根据给定资料1—3'), 'multiple')
  assert.equal(suggestMaterialScope('给定资料 1、2 反映了'), 'multiple')
  assert.equal(suggestMaterialScope('根据给定资料 2 概括'), 'single')
  assert.equal(suggestMaterialScope('结合给定资料，自选角度'), 'all')
  assert.equal(suggestMaterialScope('根据材料概括'), '')

  const exec = suggestTaxonomyProfile(
    'A 市将举办全国博士后创新创业大赛，请以组委会名义写一篇短评（25 分，400 字）。',
    'execution'
  )
  assert.equal(exec.question_type, 'execution')
  assert.equal(exec.subtype, 'execution.publicity')
  assert.deepEqual(exec.elements, ['viewpoint'], '「短评」命中观点/评价要素')
  assert.equal(exec.context.doc_type, '短评/新闻稿/评论')
  assert.equal(exec.context.identity, '组委会')
  assert.equal(exec.context.audience, undefined)
  // 未指定题型时先推断题型；空文本全部为空
  const inferred = suggestTaxonomyProfile('谈谈对「点燃了乡村文化振兴的星火」的理解。')
  assert.equal(inferred.question_type, 'analysis')
  assert.equal(inferred.subtype, 'analysis.phrase_understanding')
  const empty = suggestTaxonomyProfile('   ')
  assert.deepEqual(empty, { question_type: '', subtype: '', elements: [], material_scope: '', context: {} })
  assert.equal(getSubtype('execution.publicity').label, '宣传评论类')
})

test('云函数附带同一份类目表，题目 create/update 持久化类目字段，清洗面板显示标准类目', () => {
  const srcCopy = readFileSync(path.join(ROOT, 'shared', 'backend', 'paper', 'shenlunTaxonomy.json'), 'utf8')
  const fnCopy = readFileSync(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'paper', 'shenlunTaxonomy.json'), 'utf8')
  assert.equal(fnCopy, srcCopy, '云函数同步副本必须与 shared 唯一类目表一致，改类目时运行 sync-shared')

  const api = readFileSync(path.join(ROOT, 'functions', 'api', 'index.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'api', 'kernel.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'api', 'handlers', 'paper.js'), 'utf8') + '\n' + tree('functions/api/handlers/paper')
  const createIdx = api.indexOf('async function handleQuestionCreate')
  const updateIdx = api.indexOf('async function handleQuestionUpdate')
  assert.ok(createIdx > 0 && updateIdx > createIdx)
  const createBody = api.slice(createIdx, updateIdx)
  const updateBody = api.slice(updateIdx, updateIdx + 7000)
  for (const [name, body] of [['create', createBody], ['update', updateBody]]) {
    assert.match(body, /paperLayout\.sanitizeTaxonomyProfile\(\{/, name + ' 必须用标准类目收敛字段')
    assert.match(body, /subtype:/, name + ' 未持久化 subtype')
    assert.match(body, /elements:/, name + ' 未持久化 elements')
    assert.match(body, /material_scope:/, name + ' 未持久化 material_scope')
    assert.match(body, /context:/, name + ' 未持久化 context')
  }
  assert.match(createBody, /question_type: questionType/, 'create 保存收敛后的题型')
  assert.match(updateBody, /data\.subtype = questionSubtype/, 'update 回写 subtype')
  assert.match(updateBody, /data\.elements = questionElements/)
  assert.match(updateBody, /data\.material_scope = questionMaterialScope/)
  assert.match(updateBody, /data\.context = questionContext/)

  const panel = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminCleanPanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(panel, /标准类目：/)
  assert.match(panel, /getSubtypeMeta\(q\.subtype\)/)
  assert.match(panel, /子类 \$\{subMeta\.label\}/)
  assert.match(panel, /要素 \$\{elementLabels\.join\('\/'\)\}/)
  assert.ok(panel.includes('subtype: skeleton.subtype') || panel.includes('subtype: skeleton.subtype,'), '综合清洗合并题目时需带出子类')
  assert.ok(panel.includes('elements: skeleton.elements'), '综合清洗合并题目时需带出要素')
})

test('validateTaxonomy 能捕获破坏类目一致性的改动（测试校验器本身有效）', () => {
  const clone = JSON.parse(JSON.stringify(TAXONOMY))
  // 1. 删掉一个必需维度
  clone.rubric_categories.dimensions = clone.rubric_categories.dimensions.filter((d) => d.code !== 'format')
  const r1 = validateTaxonomy(clone)
  assert.equal(r1.ok, false)
  assert.ok(r1.issues.some((i) => i.code === 'DIMENSION_MISSING'))
  assert.ok(r1.issues.some((i) => i.code === 'GROUP_DIMENSION_NOT_FOUND') || r1.issues.some((i) => i.code === 'GROUP_LAYER_MISMATCH') || r1.issues.some((i) => i.code === 'GROUP_NOT_IN_DIMENSION'))

  // 2. 子类编码前缀错误 + 重复
  const clone2 = JSON.parse(JSON.stringify(TAXONOMY))
  clone2.question_types[0].subtypes.push(JSON.parse(JSON.stringify(clone2.question_types[0].subtypes[0])))
  clone2.question_types[0].subtypes[1].code = 'wrong.code'
  const r2 = validateTaxonomy(clone2)
  assert.ok(r2.issues.some((i) => i.code === 'SUBTYPE_CODE_DUPLICATED'))
  assert.ok(r2.issues.some((i) => i.code === 'SUBTYPE_CODE_INVALID'))

  // 3. 作文档位被篡改
  const clone3 = JSON.parse(JSON.stringify(TAXONOMY))
  clone3.rubric_categories.essay_tiers[0].min_score = 30
  const r3 = validateTaxonomy(clone3)
  assert.ok(r3.issues.some((i) => i.code === 'ESSAY_TIERS_MISMATCH'))

  // 4. 分组映射缺失/维度引用错误/模板 id 错误
  const clone4 = JSON.parse(JSON.stringify(TAXONOMY))
  delete clone4.rubric_categories.group_mapping['对策要点']
  clone4.rubric_categories.group_mapping['格式'].dimension = 'no_such_dim'
  clone4.question_types[0].template_id = 'TPL-NOPE'
  const r4 = validateTaxonomy(clone4)
  assert.ok(r4.issues.some((i) => i.code === 'GROUP_NOT_MAPPED'))
  assert.ok(r4.issues.some((i) => i.code === 'GROUP_DIMENSION_NOT_FOUND'))
  assert.ok(r4.issues.some((i) => i.code === 'TEMPLATE_NOT_FOUND'))
})
