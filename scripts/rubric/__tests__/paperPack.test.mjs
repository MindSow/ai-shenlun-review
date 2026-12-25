import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PACK_CODES,
  PACK_ORIGIN,
  PACK_REVIEW_STATUS,
  PACK_SCHEMA,
  addPackQuestion,
  addPackRule,
  applyAiRules,
  confirmPackAllRules,
  confirmPackQuestionRules,
  emptyPack,
  emptyPackQuestion,
  normalizePaperPack,
  packFromPaperDetail,
  packToJsonText,
  packToMarkdown,
  questionIssues,
  removePackRule,
  rubricFromPackQuestion,
  rubricOnlyBlocking,
  setPackMaterialText,
  updatePackPaper,
  updatePackQuestion,
  updatePackQuestionRequirements,
  updatePackRule,
  validatePaperPack
} from '../../../src/features/paper/paperPack.js'
import { cleanPaperSource, parseRubricLines, summarizeCleanResult } from '../../../src/features/paper/paperPackClean.js'
import { pageText } from './_helpers/source.mjs'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

const SAMPLE_JIEXICE = [
  '山东申论真题解析与判分标准',
  '年份：2024',
  '省份：山东',
  '考试类型：省考',
  '',
  'A 卷',
  '材料一：非现场执法减少了无效执法和无差别检查，企业负担明显减轻。',
  '材料二：F 市推行“打包办”“数据共享”，压缩办理时限。',
  '',
  '【题目一】归纳概括（15 分）',
  '请根据给定资料 1，概括 F 市政务服务改革的主要做法。（15 分）',
  '要求：全面、准确，不超过 250 字。',
  '参考答案：1. 业务打包办；2. 数据共享主动办；3. 流程压缩一窗办。',
  '解析：本题要点来自给定资料一与二。',
  '评分标准',
  '一、内容要点（12 分）',
  '1. 业务打包办：出现「打包办」或「一件事」即可（3 分）',
  '2. 数据共享：出现「数据共享」和「主动办理」（3 分）',
  '3. 一窗办理：出现「一窗」和「时限压缩」（3 分）',
  '4. 平台支撑：出现「平台」或「制度」（3 分）',
  '二、结构分（3 分）',
  '1. 结构清晰：有总括句且分条表述（3 分）',
  '',
  '【题目二】综合分析（20 分）',
  '谈谈对「先行后列」的理解。（20 分）',
  '要求：分析透彻，不超过 300 字。',
  '参考答案：先行后列体现了……',
  '解析：先解释含义，再分析原因，最后提对策。',
  '评分标准',
  '1. 解释含义：出现「先行后列」的含义（8 分）',
  '2. 分析原因：出现「原因」和「必要性」（6 分）',
  '3. 提出对策：写出「对策」且不少于两条（6 分）',
  '',
  'B 卷',
  '材料一：B 卷的材料正文。',
  '【题目一】归纳概括（20 分）',
  '请根据给定资料，概括 B 卷主要做法。（20 分）',
  '要求：全面准确，不超过 200 字。',
  '评分标准',
  '1. 要点全面：出现至少三个做法要点（20 分）'
].join('\n')

test('解析册文本清洗：按题块切分、自动按重复题号分套、字段带来源', () => {
  const result = cleanPaperSource(SAMPLE_JIEXICE, { file: '山东申论真题解析与判分标准.pdf', format: '.pdf' })
  assert.equal(result.ok, true)
  assert.equal(result.packs.length, 2, 'A/B 两套应分成两个标准包')
  const [packA, packB] = result.packs
  assert.equal(packA.schema, PACK_SCHEMA)
  assert.match(packA.paper.title, /山东申论真题解析与判分标准/)
  assert.match(packA.paper.title, /A\s*卷/)
  assert.equal(packA.paper.year, '2024')
  assert.equal(packA.paper.province, '山东')
  assert.equal(packA.paper.exam_type, '省考')
  assert.equal(packA.questions.length, 2)
  assert.equal(packA.materials.length, 2)
  assert.match(packA.materials[0].text, /非现场执法/)

  const q1 = packA.questions[0]
  assert.equal(q1.question_no, 'Q1')
  assert.equal(q1.question_type, 'summary')
  assert.equal(q1.total_score, 15)
  assert.equal(q1.word_limit, 250)
  assert.match(q1.stem, /概括\s*F\s*市政务服务改革的主要做法/)
  assert.equal(q1.requirements.length, 1)
  assert.match(q1.requirements[0], /全面、准确/)
  assert.match(q1.reference_answer, /业务打包办/)
  assert.match(q1.analysis, /给定资料一与二/)
  assert.equal(q1.rubric.rules.length, 5, '应抽出 4 条内容要点 + 1 条结构分')
  assert.equal(q1.rubric.rules[0].code, 'K1')
  assert.equal(q1.rubric.rules[0].max_score, 3)
  assert.equal(q1.rubric.rules[0].group, '内容要点')
  assert.match(q1.rubric.rules[0].criterion, /出现「打包办」/)
  assert.equal(q1.rubric.rules[0].negative_example_origin, 'derived', '原文无负面示例时应派生占位并标记')
  assert.equal(q1.rubric.rules[0].review_status, PACK_REVIEW_STATUS.PENDING)
  assert.equal(q1.rubric.rules[4].group, '结构分')
  assert.equal(q1.source.file, '山东申论真题解析与判分标准.pdf')
  assert.ok(q1.source.raw_excerpt.includes('题目一'))

  const q2 = packA.questions[1]
  assert.equal(q2.question_no, 'Q2')
  assert.equal(q2.question_type, 'analysis')
  assert.equal(q2.total_score, 20)
  assert.equal(q2.rubric.rules.length, 3)
  assert.equal(q2.rubric.rules.reduce((acc, r) => acc + r.max_score, 0), 20)

  assert.equal(packB.questions.length, 1)
  assert.match(packB.paper.title, /B\s*卷/)
  assert.equal(packB.questions[0].total_score, 20)
  assert.equal(packB.questions[0].rubric.rules.length, 1)
  assert.match(packB.paper.material_text, /B\s*卷的材料正文/)

  const summary = summarizeCleanResult(result)
  assert.equal(summary.packCount, 2)
  assert.equal(summary.totalQuestions, 3)
  assert.equal(summary.totalRules, 9)
})

test('清洗后未补齐的包：校验如实列出待处理项（不猜分值/不编题干）', () => {
  const result = cleanPaperSource(SAMPLE_JIEXICE, { file: 'x.pdf' })
  const report = validatePaperPack(result.packs[0])
  assert.equal(report.schemaOk, true)
  assert.equal(report.readyForImport, false, '规则尚未确认，不能直接入库')
  const codes = report.blockingIssues.map((i) => i.code)
  assert.ok(codes.includes(PACK_CODES.RUBRIC_PENDING_CONFIRM))
  // 分值闭合已满足：所有 blocking 中不应有 RUBRIC_SCORE_NOT_CLOSED
  assert.ok(!codes.includes(PACK_CODES.RUBRIC_SCORE_NOT_CLOSED))

  // 确认全部规则后可入库
  const confirmed = confirmPackAllRules(result.packs[0])
  const okReport = validatePaperPack(confirmed)
  assert.equal(okReport.readyForImport, true, JSON.stringify(okReport.blockingIssues))
  assert.equal(okReport.stats.pendingRules, 0)
})

test('缺分值/缺题干/缺采分点只记为待补项，不编造；不猜分值', () => {
  const messy = [
    '2024 省考申论练习卷',
    'Q1 归纳概括',
    '请根据给定资料，谈谈你对乡村振兴的理解。',
    '',
    'Q2 综合分析（20 分）',
    '要求：全面准确。'
  ].join('\n')
  const result = cleanPaperSource(messy, { file: 'messy.docx', format: '.docx' })
  assert.equal(result.ok, true)
  assert.equal(result.packs.length, 1)
  const pack = result.packs[0]
  assert.equal(pack.questions.length, 2)
  const [q1, q2] = pack.questions
  assert.equal(q1.total_score, null, '原文没写分值时为 null，绝不猜')
  assert.equal(q1.stem, '请根据给定资料，谈谈你对乡村振兴的理解。')
  assert.equal(q1.rubric.rules.length, 0)
  assert.equal(q2.total_score, 20)
  assert.equal(q2.stem, '', '只有要求没有题干时 stem 为空')
  const report = validatePaperPack(pack)
  assert.equal(report.readyForImport, false)
  const codes = report.blockingIssues.map((i) => i.code)
  assert.ok(codes.includes(PACK_CODES.QUESTION_SCORE_MISSING))
  assert.ok(codes.includes(PACK_CODES.RUBRIC_MISSING))
  assert.ok(codes.includes(PACK_CODES.QUESTION_STEM_MISSING))
})

test('Markdown 结构文档（### Q1 / 题干: / 要求: / 评分标准:）也能清洗为标准包', () => {
  const md = [
    '# 2024 山东省考申论 A 卷',
    '年份: 2024',
    '## 给定资料',
    '材料正文一段。',
    '### Q1 归纳概括（15 分）',
    '题干: 请概括主要做法。',
    '要求:',
    '- 全面、准确',
    '- 不超过 250 字',
    '参考答案: 打包办、数据共享。',
    '评分标准:',
    '1. 打包办：出现「打包办」即得分（8 分）',
    '负面示例：只写「优化流程」',
    '2. 数据共享：出现「数据共享」（7 分）'
  ].join('\n')
  const result = cleanPaperSource(md, { file: '标准卷.md', format: '.md' })
  assert.equal(result.ok, true)
  assert.equal(result.packs.length, 1)
  const q = result.packs[0].questions[0]
  assert.equal(q.question_no, 'Q1')
  assert.equal(q.total_score, 15)
  assert.equal(q.word_limit, 250)
  assert.deepEqual(q.requirements, ['全面、准确', '不超过250字'])
  assert.equal(q.reference_answer, '打包办、数据共享。')
  assert.equal(q.rubric.rules.length, 2)
  assert.equal(q.rubric.rules[0].negative_example, '只写「优化流程」')
  assert.equal(q.rubric.rules[0].negative_example_origin, 'source_text')
  assert.equal(q.rubric.rules[0].review_status, PACK_REVIEW_STATUS.PENDING)
})

test('parseRubricLines：分组标题/编号/分值/内联负面示例/续行都能正确解析', () => {
  const rules = parseRubricLines([
    '一、内容要点（8 分）',
    '1. 业务打包办（3 分）',
    '2. 数据共享：出现两个关键词（3 分）；负面示例：只写「数据」未出现「共享」',
    '3. 一窗办理：出现「一窗」',
    '并写出压缩时限（2 分）',
    '二、语言分（2 分）',
    '（1）条理清晰：分条作答（2 分）'
  ])
  assert.equal(rules.length, 4)
  assert.equal(rules[0].group, '内容要点')
  assert.equal(rules[0].max_score, 3)
  assert.equal(rules[1].negative_example, '只写「数据」未出现「共享」')
  assert.equal(rules[1].negative_example_origin, 'source_text')
  assert.equal(rules[1].max_score, 3)
  assert.equal(rules[2].criterion, '一窗办理：出现「一窗」；并写出压缩时限', '无分值续行应并入上一条判据')
  assert.equal(rules[2].max_score, 2)
  assert.equal(rules[3].group, '语言分')
  assert.equal(rules[3].code, 'K4')
})

test('AI 归纳采分点：标记 origin=ai_inferred / 待确认，确认前阻塞入库；闭合校验不自动均分', () => {
  let pack = cleanPaperSource('试卷标题\nQ1 归纳概括（15 分）\n题干: 请概括主要做法。', { file: 'a.md' }).packs[0]
  assert.equal(pack.questions[0].rubric.rules.length, 0)

  pack = applyAiRules(pack, 0, {
    model: 'deepseek-chat',
    notes: ['AI 归纳，待人工确认'],
    rules: [
      { group: '内容要点', max_score: 10, criterion: '出现「打包办」', negative_example: '只写「优化」' },
      { group: '结构分', max_score: 5, criterion: '分条作答', negative_example: '整段不分条' }
    ]
  })
  const rules = pack.questions[0].rubric.rules
  assert.equal(rules.length, 2)
  assert.equal(rules[0].code, 'A1')
  assert.equal(rules[0].origin, PACK_ORIGIN.AI)
  assert.equal(rules[0].review_status, PACK_REVIEW_STATUS.PENDING)
  assert.equal(pack.questions[0].rubric.source, 'ai')
  assert.match(pack.questions[0].rubric.notes.join(''), /deepseek-chat/)

  const before = validatePaperPack(pack)
  assert.equal(before.readyForImport, false)
  assert.ok(before.blockingIssues.some((i) => i.code === PACK_CODES.RUBRIC_PENDING_CONFIRM))

  // 未确认前尝试构建也失败（rubricFromPackQuestion 本身只看采分点内容；这里确认后才成功）
  pack = confirmPackQuestionRules(pack, 0)
  const after = validatePaperPack(pack)
  assert.equal(after.readyForImport, true, JSON.stringify(after.blockingIssues))

  const built = rubricFromPackQuestion(pack, 0, { rubric_id: 'RQ-TEST-1', version: 1 })
  assert.equal(built.passed, true, JSON.stringify(built.violations))
  assert.equal(built.rubric.rules.length, 2)
  assert.equal(built.rubric.source.kind, 'pack_clean')
  assert.equal(built.rubric.checksum.length, 64)

  // 分值不闭合 → 构造失败且校验报 RUBRIC_SCORE_NOT_CLOSED（不自动均分）
  let unclosed = updatePackRule(pack, 0, 0, 'max_score', '9')
  assert.equal(unclosed.questions[0].rubric.rules[0].max_score, 9)
  const badReport = validatePaperPack(unclosed)
  assert.ok(badReport.blockingIssues.some((i) => i.code === PACK_CODES.RUBRIC_SCORE_NOT_CLOSED))
  const failed = rubricFromPackQuestion(unclosed, 0, { rubric_id: 'RQ-TEST-1', version: 1 })
  assert.equal(failed.passed, false)
  assert.equal(failed.violations[0].code, 'SCORE_NOT_CLOSED')
})

test('标准包可编辑并导出 JSON / Markdown 校对稿（导出再读回不丢字段）', () => {
  const pack = cleanPaperSource(SAMPLE_JIEXICE, { file: '山东申论真题解析与判分标准.pdf' }).packs[0]
  let edited = updatePackPaper(pack, 'title', '2024 山东省考申论 A 卷（已清洗）')
  edited = updatePackQuestion(edited, 0, 'total_score', '15')
  edited = updatePackQuestionRequirements(edited, 0, '全面、准确\n不超过 250 字')
  edited = updatePackRule(edited, 0, 0, 'max_score', '3')
  edited = updatePackRule(edited, 0, 0, 'tags_text', '打包办、必答点')
  edited = addPackRule(edited, 0)
  assert.equal(edited.questions[0].rubric.rules.length, 6)
  edited = removePackRule(edited, 0, 5)
  assert.equal(edited.questions[0].rubric.rules.length, 5)
  edited = addPackQuestion(edited, emptyPackQuestion(2))
  assert.equal(edited.questions.length, 3)
  edited = confirmPackQuestionRules(edited, 0)

  const json = packToJsonText(edited)
  const parsed = JSON.parse(json)
  assert.equal(parsed.schema, PACK_SCHEMA)
  assert.equal(parsed.paper.title, '2024 山东省考申论 A 卷（已清洗）')
  assert.deepEqual(parsed.questions[0].requirements, ['全面、准确', '不超过 250 字'])
  assert.deepEqual(parsed.questions[0].rubric.rules[0].tags, ['打包办', '必答点'])
  assert.equal(parsed.questions[0].rubric.rules[0].review_status, 'confirmed')

  const md = packToMarkdown(edited)
  assert.match(md, /^# 2024 山东省考申论 A 卷（已清洗）/m)
  assert.match(md, /## Q1 归纳概括（15 分）/)
  assert.match(md, /\| K1 \| 内容要点 \| 3 \|/)
  assert.match(md, /标准包：`shenlun\.paper\/1`/)
  assert.match(md, /采分点合计：15 分 \/ 题目满分：15 分/)
  assert.match(md, /AI 归纳|原文抽取/)
})

test('空输入/无题块：明确报错或产出带提醒的空包', () => {
  const empty = cleanPaperSource('   ', { file: 'empty.md' })
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'EMPTY_SOURCE')

  const noQuestions = cleanPaperSource('只有一段说明文字，没有题号，也没有题型。', { file: 'note.txt' })
  assert.equal(noQuestions.ok, false)
  assert.equal(noQuestions.packs.length, 1)
  assert.equal(noQuestions.packs[0].questions.length, 0)
  assert.equal(noQuestions.error.code, 'NO_QUESTIONS')
  const report = validatePaperPack(noQuestions.packs[0])
  assert.ok(report.blockingIssues.some((i) => i.code === PACK_CODES.NO_QUESTIONS))

  const bad = validatePaperPack({ schema: 'other/1' })
  assert.equal(bad.schemaOk, false)
  assert.equal(bad.issues[0].code, PACK_CODES.SCHEMA_INVALID)
  assert.equal(bad.readyForImport, false)
})

test('normalizePaperPack 容错：缺字段/非法值有默认但不猜数值', () => {
  const p = emptyPack({ file: 'a.md' })
  const n = normalizePaperPack(Object.assign({}, p, {
    questions: [{ question_no: 'Q9', total_score: 'abc', question_type: 'nope', rubric: { rules: [{ max_score: 'x' }] } }]
  }))
  assert.equal(n.questions[0].total_score, null)
  assert.equal(n.questions[0].question_type, 'summary')
  assert.equal(n.questions[0].rubric.rules[0].max_score, null)
  assert.equal(n.questions[0].rubric.rules[0].review_status, 'pending')
})

test('questionIssues：按题判断是否可入库（缺项/待确认/未闭合逐题暴露）', () => {
  let pack = cleanPaperSource(SAMPLE_JIEXICE, { file: 'x.pdf' }).packs[0]
  assert.equal(questionIssues(pack, 0).ready, false, '规则未确认前不可入库')
  assert.ok(questionIssues(pack, 0).blocking.some((i) => i.code === PACK_CODES.RUBRIC_PENDING_CONFIRM))
  pack = confirmPackQuestionRules(pack, 0)
  assert.equal(questionIssues(pack, 0).ready, true, JSON.stringify(questionIssues(pack, 0).blocking))
  assert.equal(questionIssues(pack, 1).ready, false, '未确认的 Q2 仍不可入库')

  // 单题缺题干/缺分值时只有该题不可入库，不影响已齐全的题
  let one = cleanPaperSource('试卷标题\nQ1 归纳概括（15 分）\n题干: 概括做法。\nQ2 综合分析\n要求: 全面。', { file: 'y.md' }).packs[0]
  one = confirmPackQuestionRules(one, 0)
  assert.equal(questionIssues(one, 0).ready, false, 'Q1 没有采分点仍不可入库')
  one = updatePackQuestion(one, 0, 'total_score', '15')
  assert.equal(questionIssues(one, 1).ready, false)
  assert.ok(questionIssues(one, 1).blocking.some((i) => i.code === PACK_CODES.QUESTION_SCORE_MISSING))
})

test('rubricOnlyBlocking：只差采分点的题可先只导入题目，缺题干/分值的题不行', () => {
  // 有题干和满分、没有采分点 → 阻塞项全部是 RUBRIC_*
  const pack = cleanPaperSource('试卷标题\nQ1 归纳概括（15 分）\n题干: 概括做法。\n要求: 全面。\nQ2 综合分析（20 分）\n题干: 分析原因。\n要求: 准确。', { file: 'z.md' }).packs[0]
  const issues0 = questionIssues(pack, 0)
  assert.equal(issues0.ready, false)
  const only = rubricOnlyBlocking(issues0)
  assert.ok(only.length > 0, '只缺采分点的题应返回仅剩的采分点阻塞项')
  assert.ok(only.every((item) => item.code.startsWith('RUBRIC_')))

  // 已就绪的题没有阻塞项，不走「只导入题目」
  const readyPack = confirmPackQuestionRules(cleanPaperSource(SAMPLE_JIEXICE, { file: 'x.pdf' }).packs[0], 0)
  assert.equal(questionIssues(readyPack, 0).ready, true)
  assert.deepEqual(rubricOnlyBlocking(questionIssues(readyPack, 0)), [])

  // 缺满分的题不算「只差采分点」
  const noScore = updatePackQuestion(pack, 1, 'total_score', null)
  assert.equal(rubricOnlyBlocking(questionIssues(noScore, 1)).length, 0)
})

test('setPackMaterialText：直接编辑给定资料后只认 paper.material_text（与分段列表不冲突）', () => {
  const pack = cleanPaperSource(SAMPLE_JIEXICE, { file: 'x.pdf' }).packs[0]
  assert.ok(pack.materials.length > 0)
  const edited = setPackMaterialText(pack, '新的整套给定资料正文')
  assert.equal(edited.paper.material_text, '新的整套给定资料正文')
  assert.equal(edited.materials.length, 0)
  assert.equal(packToMarkdown(edited).includes('新的整套给定资料正文'), true)
})

test('单文件规则清洗：封面说明句不当试卷标题，回退到文件名并保留可识别的年份/省份', () => {
  const text = [
    '申论（共 5 题，参考时限 150 分钟）',
    '',
    'Q1 归纳概括（10 分）',
    '题干: 请根据给定资料，概括主要做法。',
    '要求: 全面、准确。'
  ].join('\n')
  const pack = cleanPaperSource(text, { file: '《公考摸底卷》卷五-申论-题本.pdf', format: '.pdf' }).packs[0]
  assert.ok(!/共 5 题|参考时限/.test(pack.paper.title), '不得把封面说明当标题：' + pack.paper.title)
  assert.match(pack.paper.title, /《公考摸底卷》卷五-申论-题本/)

  const text2 = [
    '标题：申论（共 5 题，参考时限 150 分钟）',
    '',
    'Q1 归纳概括（10 分）',
    '题干: 请概括主要做法。',
    '要求: 全面。'
  ].join('\n')
  const pack2 = cleanPaperSource(text2, { file: '2024年山东省考申论A卷.md', format: '.md' }).packs[0]
  assert.equal(pack2.paper.title, '2024年山东省考申论A卷')
  assert.equal(pack2.paper.year, '2024')
  assert.equal(pack2.paper.exam_type, '省考')
})

test('paper.rubric 端点接线 + 前端调用 + 清洗面板契约', () => {
  const apiIndex = readFileSync(path.join(ROOT, 'functions/api/index.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions/api/kernel.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions/api/handlers/grading.js'), 'utf8')
  assert.match(apiIndex, /'paper\.rubric': handlePaperRubric/)
  assert.match(apiIndex, /async function handlePaperRubric\(payload\)/)
  assert.match(apiIndex, /paperLayout\.buildRubricInferPrompt\(question\)/)
  assert.match(apiIndex, /AI 归纳 · 待人工确认|AI 归纳，只读不写库/)
  const client = readFileSync(path.join(ROOT, 'src/lib/api.js'), 'utf8')
  assert.match(client, /export const inferRubricForQuestion/)
  assert.match(client, /callRaw\('paper\.rubric', \{ question: question \|\| \{\} \}, \{ timeoutMs: 70000 \}\)/)

  const panel = pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + readFileSync(path.join(ROOT, 'src/features/paper/paperCleanView.js'), 'utf8')
  assert.match(panel, /cleanPaperSource\(text, \{ file: file\.name/)
  // 导出 JSON / Markdown 已移到「管理试卷 → 试卷详情」；清洗面板不再提供导出按钮
  assert.ok(!/packToJsonText|packToMarkdown/.test(panel), '清洗面板不再负责导出标准包')
  assert.ok(!/导出 JSON 标准包|导出 Markdown 校对稿/.test(panel), '清洗面板移除两个导出按钮')
  assert.match(panel, /inferRubricForQuestion\(/)
  assert.match(panel, /confirmPackQuestionRules/)
  assert.match(panel, /validatePaperPack\(pack\)/)
  assert.match(panel, /questionIssues\(pack, i\)\.blocking/, '入库前逐题判断是否就绪（并将未就绪题列为待修改）')
  assert.match(panel, /readyToImportCount = questionRows\.filter\(\(row\) => row\.ready && !row\.imported\)\.length/)
  assert.match(panel, /pendingToRecordCount = questionRows\.filter\(\(row\) => !row\.ready && !row\.imported\)\.length/)
  assert.match(panel, /rubricFromPackQuestion\(pack, qi/)
  assert.match(panel, /importRubric\(\{ rubric: built\.rubric, source: 'pack_clean' \}\)/)
  assert.match(panel, /rubric_id: rubricId, rubric_version: actualVersion/, '建题时直接绑定刚写入的采分点版本')
  assert.match(panel, /saveQuestionDraft\(/, '未就绪题应保存为「待修改」草稿')
  assert.ok(!/自动绑定采分点|按比例均分/.test(panel), '面板不得承诺自动绑定或均分')

  const page = readFileSync(path.join(ROOT, 'src/pages/admin/AdminAssignments.jsx'), 'utf8')
  assert.match(page, /import AdminCleanPanel from '\.\/AdminCleanPanel\.jsx'/)
  assert.match(page, /<AdminCleanPanel/)
  assert.match(page, /文档清洗 → 标准包（试卷库 \+ 采分点）/)
})

test('导出 JSON 标准包 / Markdown 校对稿移到「管理试卷 → 试卷详情」，从已入库题目与绑定采分点重建标准包', () => {
  const detailPage = readFileSync(path.join(ROOT, 'src/pages/admin/AdminPaperDetail.jsx'), 'utf8')
  assert.match(detailPage, /import \{ packFromPaperDetail, packToJsonText, packToMarkdown \} from '\.\.\/\.\.\/features\/paper\/paperPack\.js'/, '试卷详情引入标准包重建与导出函数')
  assert.match(detailPage, /getRubric,/, '按题目绑定的采分点 ID 读取采分点规则')
  assert.match(detailPage, /async function handleExport\(kind\)/, '应有导出处理函数')
  assert.match(detailPage, /导出 JSON 标准包/, '试卷详情提供「导出 JSON 标准包」')
  assert.match(detailPage, /导出 Markdown 校对稿/, '试卷详情提供「导出 Markdown 校对稿」')
  assert.match(detailPage, /packFromPaperDetail\(\s*\{ item: currentPaper, questions: formalQuestions \}/, '按当前试卷与正式题目重建标准包')
  assert.match(detailPage, /packToJsonText\(pack\)/, '导出 JSON 用统一序列化')
  assert.match(detailPage, /packToMarkdown\(pack\)/, '导出 Markdown 用统一校对稿')
  assert.match(detailPage, /\.paperpack\.json/, 'JSON 文件名后缀不变')
  assert.match(detailPage, /\.校对稿\.md/, 'Markdown 文件名后缀不变')
  assert.match(detailPage, /pending_import !== true/, '待修改草稿题不进入导出')
  assert.match(detailPage, /error\.code === 'RUBRIC_NOT_FOUND'/, '只有采分点版本缺失才按空规则导出，其他读取失败要报错')
  assert.match(detailPage, /title="导出标准包失败"/, '导出失败明确提示')

  const paper = {
    _id: 'paper-1',
    title: '《公考摸底卷》卷五 申论',
    year: '2026',
    province: '',
    exam_type: '',
    source: '文档清洗',
    material_text: '材料一：非现场执法……'
  }
  const detail = {
    item: paper,
    questions: [
      {
        question_no: 'Q1',
        title: '归纳概括',
        question_type: 'summary',
        subtype: 'summary.single_element',
        elements: ['measure'],
        material_scope: 'single',
        total_score: 10,
        word_limit: 250,
        stem: '请概括主要做法。',
        requirements: ['全面、准确', '不超过 250 字'],
        reference_answer: '参考答案文本',
        intent_note: '命题意图文本',
        rubric_bound: true,
        rubric_id: 'RQ-demo-Q1',
        rubric_version: 2,
        source: '卷五 题目.pdf'
      },
      {
        question_no: 'Q2',
        title: '原因分析',
        question_type: 'analysis',
        total_score: 15,
        stem: '谈谈为什么……',
        rubric_bound: true,
        rubric_id: 'RQ-demo-Q2',
        rubric_version: 1,
        rubric_exists: false
      },
      {
        question_no: 'Q3',
        title: '待修改题',
        question_type: 'measure',
        total_score: 20,
        stem: '草稿题',
        pending_import: true
      }
    ]
  }
  const rubricsByKey = {
    'RQ-demo-Q1@v2': {
      rubric_id: 'RQ-demo-Q1',
      version: 2,
      title: 'Q1 采分点',
      source: { kind: 'pack_clean' },
      rules: [
        {
          code: 'K1',
          group: '内容要点',
          point_no: '1',
          max_score: 10,
          criterion: '出现「监管平台」即得分',
          negative_example: '只写「加强监管」不给分',
          tags: ['关键词'],
          note: ''
        }
      ]
    }
  }
  const pack = packFromPaperDetail(detail, rubricsByKey, { generated_at: '2026-12-20T00:00:00.000Z' })
  assert.equal(pack.paper.title, '《公考摸底卷》卷五 申论')
  assert.equal(pack.paper.material_text, '材料一：非现场执法……')
  assert.equal(pack.questions.length, 2, '待修改草稿题不导出')
  const q1 = pack.questions[0]
  assert.equal(q1.question_no, 'Q1')
  assert.equal(q1.total_score, 10)
  assert.equal(q1.word_limit, 250)
  assert.deepEqual(q1.requirements, ['全面、准确', '不超过 250 字'])
  assert.equal(q1.reference_answer, '参考答案文本')
  assert.equal(q1.source.file, '卷五 题目.pdf')
  assert.equal(q1.rubric.title, 'Q1 采分点')
  assert.equal(q1.rubric.rules.length, 1)
  assert.equal(q1.rubric.rules[0].code, 'K1')
  assert.equal(q1.rubric.rules[0].criterion, '出现「监管平台」即得分')
  assert.equal(q1.rubric.rules[0].review_status, PACK_REVIEW_STATUS.CONFIRMED, '已入库绑定的采分点视为已确认')
  assert.equal(pack.questions[1].rubric.rules.length, 0, '采分点版本缺失的题按空规则导出')
  const report = validatePaperPack(pack)
  assert.ok(
    !report.issues.some((item) => item.code === PACK_CODES.RUBRIC_PENDING_CONFIRM),
    '从试卷库导出不应把已确认采分点误标为待确认'
  )
  assert.ok(report.issues.some((item) => item.code === PACK_CODES.RUBRIC_MISSING), '缺采分点的题在校验中列出')

  const json = JSON.parse(packToJsonText(pack))
  assert.equal(json.schema, PACK_SCHEMA)
  assert.equal(json.questions.length, 2)
  const md = packToMarkdown(pack)
  assert.match(md, /## Q1 归纳概括（10 分）/)
  assert.match(md, /出现「监管平台」即得分/)
  assert.match(md, /尚未抽取到采分点/, '缺采分点的题在校对稿里说明')
})

test('规则清洗：显式「字数要求：1000—1200字」取上限 1200，且不算推断；「不少于」不当作上限', () => {
  const md = [
    '# 试卷',
    '## 给定资料',
    '材料正文。',
    '### Q5 文章写作（35 分）',
    '题干: 围绕……自拟题目，写一篇文章。',
    '字数要求：1000—1200字',
    '评分标准:',
    '1. 立意准确（35 分）'
  ].join('\n')
  const result = cleanPaperSource(md, { file: '卷.md', format: '.md' })
  assert.equal(result.ok, true, JSON.stringify(result.errors || []))
  const q = result.packs[0].questions[0]
  assert.equal(q.word_limit, 1200, '字数要求区间取更大的上限')
  assert.equal(q.inferred.word_limit, false, '原文显式写出的字数要求不算推断')

  const minOnly = cleanPaperSource(
    ['# 试卷', '### Q1 归纳概括（15 分）', '题干: 请概括主要做法。', '要求: 不少于 800 字', '评分标准:', '1. 要点齐全（15 分）'].join('\n'),
    { file: '卷.md', format: '.md' }
  )
  assert.equal(minOnly.ok, true, JSON.stringify(minOnly.errors || []))
  assert.equal(minOnly.packs[0].questions[0].word_limit, null, '只有下限时不当作上限')
})
