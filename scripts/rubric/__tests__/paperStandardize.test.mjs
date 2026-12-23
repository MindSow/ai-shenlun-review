import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { normalizePaperPack, validatePaperPack, PACK_CODES } from '../../../src/features/paper/paperPack.js'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
const paperLayout = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'paper', 'docStandardize.js'))

const DOC_PAPER = {
  name: '2024山东申论A卷-题本.pdf',
  text: [
    '2024 年山东省考申论 A 卷',
    '给定资料',
    '材料一：F 市推进政务服务改革……',
    'Q1 归纳概括（15 分）',
    '请根据“给定资料 1”，概括 F 市的主要做法。',
    '要求：全面、准确、有条理，不超过 250 字。'
  ].join('\n')
}
const DOC_RUBRIC = {
  name: '2024山东申论A卷-评分标准.docx',
  text: ['评分标准', '一、内容要点（12 分）', '1. 业务打包办：出现「打包办」即得分（4 分）', '2. 数据共享：出现「数据共享」（4 分）', '3. 一窗办理：出现「一窗办理」（4 分）'].join('\n')
}
const DOC_ANSWER = {
  name: '2024山东申论A卷-答案与解析.md',
  text: ['参考答案', '一是业务打包办……二是数据共享……', '解析：本题按点给分。'].join('\n')
}

test('trimDocumentsForStandardize：超过总字数预算时按份裁剪并标 truncated；空文本忽略；上限 12 份', () => {
  const small = paperLayout.trimDocumentsForStandardize([DOC_PAPER, DOC_RUBRIC])
  assert.equal(small.length, 2)
  assert.equal(small[0].truncated, false)
  assert.equal(small[0].text, DOC_PAPER.text)

  const big = '材'.repeat(45000)
  const trimmed = paperLayout.trimDocumentsForStandardize([
    { name: 'a.pdf', text: big },
    { name: 'b.pdf', text: big },
    { name: 'c.pdf', text: big }
  ])
  assert.equal(trimmed.length, 3)
  assert.ok(trimmed.every((d) => d.truncated === true), '三份各 4.5 万字（合计超过预算）应都被截断')
  const total = trimmed.reduce((acc, d) => acc + d.text.length, 0)
  assert.ok(total <= paperLayout.MAX_STANDARDIZE_TOTAL_CHARS, '裁剪后总字数不得超过预算')
  assert.ok(trimmed.every((d) => d.text.length >= 2500), '每份至少保留 2500 字')
  assert.ok(trimmed.every((d) => d.text.includes('中间部分因篇幅限制已截断')), '截断应保留头尾并标出中间截断')

  // 预算从 5 万提高到 10 万：每份各 3 万字（合计 9 万）应完整保留，不再截断丢失评分标准尾部
  const three = paperLayout.trimDocumentsForStandardize([
    { name: 'x.pdf', text: '甲'.repeat(30000) },
    { name: 'y.pdf', text: '乙'.repeat(30000) },
    { name: 'z.pdf', text: '丙'.repeat(30000) }
  ])
  assert.ok(three.every((d) => d.truncated === false), '合计 9 万字应完整保留（总预算 10 万）')
  assert.equal(three[0].text.length, 30000)

  const many = Array.from({ length: 20 }, (_, i) => ({ name: 'doc' + i + '.md', text: '题干内容' }))
  assert.equal(paperLayout.trimDocumentsForStandardize(many).length, paperLayout.MAX_STANDARDIZE_DOCS)
  assert.equal(paperLayout.trimDocumentsForStandardize([{ name: 'x', text: '   ' }]).length, 0)
})

test('buildStandardizePrompt：含归类要求、防编造/不猜分值/不生成答案规则、文档原文与截断提示', () => {
  const prompt = paperLayout.buildStandardizePrompt([DOC_PAPER, DOC_RUBRIC, DOC_ANSWER])
  assert.equal(typeof prompt.system, 'string')
  assert.equal(typeof prompt.user, 'string')
  assert.equal(prompt.doc_count, 3)
  // 归类与按套合并
  assert.match(prompt.system, /doc_roles/)
  assert.match(prompt.system, /question_paper\|rubric\|answer\|analysis\|mixed\|other/)
  assert.match(prompt.system, /一套试卷＝一份标准试卷包/)
  assert.match(prompt.system, /多套卷（如 A 卷\/B 卷）分别成为不同的 pack/)
  // 铁律
  assert.match(prompt.system, /只能使用文档原文里明确写出的内容/)
  assert.match(prompt.system, /不得猜测或计算分值，不得均分/)
  assert.match(prompt.system, /找不到就填 null/)
  assert.match(prompt.system, /origin 只能是 "source_text"/)
  assert.match(prompt.system, /review_status 一律填 "pending"/)
  assert.match(prompt.system, /不得用 AI 自己生成参考答案或解析/)
  assert.match(prompt.system, /summary.*analysis.*measure.*execution.*essay/s)
  assert.match(prompt.system, /materials/)
  assert.match(prompt.system, /doc_roles/)
  // 输入原文带文件名
  assert.match(prompt.user, /===== 文档 1：2024山东申论A卷-题本\.pdf =====/)
  assert.match(prompt.user, /业务打包办：出现「打包办」即得分/)
  assert.match(prompt.user, /文档 3：2024山东申论A卷-答案与解析\.md/)
  assert.ok(!/【已截断】/.test(prompt.user), '未超预算时不应标截断')

  const longPrompt = paperLayout.buildStandardizePrompt([
    { name: 'big1.pdf', text: '甲'.repeat(60000) },
    { name: 'big2.pdf', text: '乙'.repeat(60000) }
  ])
  assert.match(longPrompt.user, /（已截断）/)
  assert.match(longPrompt.system, /【已截断】/)
  assert.match(longPrompt.system, /截断可能造成/)
  assert.ok(longPrompt.user.includes('中间部分因篇幅限制已截断'), '截断应保留开头与结尾')
})

test('综合清洗逐题整理：AI 返回不可解析结构时自动重试一次，仍失败才记空采分点并注明重试次数', () => {
  const panel = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminCleanPanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(panel, /async function requestQuestionDetailWithRetry\(docs, set, roles, skeleton\)/, '应有单题整理带重试的封装')
  assert.match(panel, /function isRetriableQuestionAiError\(error\)/, '应区分可重试的 AI 输出结构错误')
  assert.match(panel, /code === 'AI_BAD_RESPONSE' \|\| code === 'AI_EMPTY_PACK'/, '仅在 AI 返回无法解析/空结构时自动重试')
  assert.match(panel, /for \(let attempt = 1; attempt <= 2; attempt \+= 1\)/, '最多自动重试一次（总共 2 次调用）')
  assert.match(panel, /if \(!isRetriableQuestionAiError\(error\) \|\| attempt >= 2\) break/, '超时/鉴权等非输出结构错误不重试，二次仍失败即停')
  assert.match(panel, /const questionCall = await requestQuestionDetailWithRetry\(docs, set, roles, skeleton\)/, '逐题整理改走带重试的调用')
  assert.match(panel, /已自动重试并成功整理参考答案与采分点/, '重试成功后写入说明留痕')
  assert.match(panel, /已自动重试 \$\{questionCall\.attempts - 1\} 次仍失败/, '二次仍失败时在说明里标明已重试')
  const directCalls = panel.match(/standardizePaperQuestion\(docs, set, roles, skeleton\)/g) || []
  assert.equal(directCalls.length, 1, '单题调用只在带重试的封装里出现一次，主流程统一走封装')

  const prompt = paperLayout.buildStandardizeQuestionPrompt([DOC_PAPER], { set_label: 'A 卷' }, [], {
    question_no: 'Q2',
    title: '原因分析',
    question_type: 'analysis',
    total_score: 15,
    stem: '谈谈为什么……'
  })
  assert.match(prompt.system, /不得出现未转义的英文双引号/, '单题提示词应约束英文双引号，降低不可解析 JSON 的概率')
  assert.match(prompt.system, /引用原文请改用「」/, '引用原文改用中文引号')
  assert.match(prompt.system, /不要有尾随逗号/, '禁止尾随逗号')
})

test('字数要求为区间时取上限：outline 漏填时从原文兜底并留痕，只有下限不当作上限', () => {
  const prompt = paperLayout.buildStandardizeOutlinePrompt([DOC_PAPER], { set_label: 'A 卷' }, [])
  assert.match(prompt.system, /区间字数/, 'outline 提示词应写明区间字数规则')
  assert.match(prompt.system, /取上限/, 'outline 提示词应写明取上限')
  assert.match(prompt.system, /只有下限/, 'outline 提示词应说明只有下限时不填')

  const outline = paperLayout.sanitizeStandardizeOutline({
    outline: {
      set_label: 'A 卷',
      paper: { title: '2024 山东申论 A 卷' },
      questions: [
        {
          question_no: 'Q5',
          title: '文章写作',
          question_type: 'essay',
          total_score: 35,
          word_limit: null,
          stem: '根据“给定资料5”自拟题目，写一篇文章。',
          requirements: ['字数 1000—1200 字']
        },
        {
          question_no: 'Q1',
          title: '归纳概括',
          question_type: 'summary',
          total_score: 15,
          word_limit: null,
          stem: '请概括主要做法。',
          requirements: ['不超过 250 字']
        },
        {
          question_no: 'Q2',
          title: '贯彻执行',
          question_type: 'execution',
          total_score: 20,
          word_limit: null,
          stem: '起草一份倡议书。',
          requirements: ['不少于 800 字']
        }
      ]
    }
  })
  const q5 = outline.outline.questions[0]
  const q1 = outline.outline.questions[1]
  const q2 = outline.outline.questions[2]
  assert.equal(q5.word_limit, 1200, '区间字数取更大的上限 1200 填入')
  assert.equal(q1.word_limit, 250, '单值上限漏填时兜底读取')
  assert.equal(q2.word_limit, null, '只有下限（不少于）不当作上限')
  assert.ok(
    outline.notes.some((n) => /「Q5」字数上限按原文区间\/上限取 1200 字/.test(n)),
    '兜底读取须写入说明提醒人工核对'
  )
  assert.equal(paperLayout.wordLimitUpperFromText('800-1000字'), 1000)
  assert.equal(paperLayout.wordLimitUpperFromText('字数要求：800～1000'), 1000)
  assert.equal(paperLayout.wordLimitUpperFromText('不少于 1000 字'), null)
  assert.equal(paperLayout.wordLimitUpperFromText('2024—2025 年'), null, '不得把年份区间误当字数')

  const panel = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminCleanPanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(panel, /wordLimitFromText/, '前端综合清洗也应对 outline 漏填的字数上限做原文兜底')
  assert.match(panel, /skeletonWordLimit/, '骨架组装时应先判空再兜底')
})

test('sanitizeStandardizedResult：强制全部采分点 pending、原样保留缺失字段、归类与说明收敛', () => {
  const raw = {
    doc_roles: [
      { name: 'A卷-题本.pdf', role: 'question_paper', note: '提供了 Q1 题干与要求' },
      { name: 'A卷-评分标准.docx', role: 'RUBRIC', note: '内容要点 12 分' },
      { name: 'unknown.pdf', role: 'weird', note: '' },
      { bad: true }
    ],
    packs: [
      {
        set_label: 'A 卷',
        paper: {
          title: '2024 年山东省考申论 A 卷',
          year: '2024',
          province: '山东',
          exam_type: '省考',
          source: '',
          material_text: '材料一：……'
        },
        materials: [{ title: '材料一', text: 'F 市推进政务服务改革……' }],
        questions: [
          {
            question_no: 'Q1',
            title: '归纳概括',
            question_type: 'SUMMARY',
            total_score: '15',
            word_limit: '250',
            stem: '请根据“给定资料 1”，概括 F 市的主要做法。',
            requirements: ['全面、准确', '', '不超过 250 字'],
            reference_answer: '一是业务打包办……',
            analysis: '按点给分。',
            intent_note: '',
            source: { file: 'A卷-评分标准.docx', raw_excerpt: ' 评分标准 一、内容要点（12 分） ' },
            rubric: {
              title: 'Q1 采分点',
              source: 'source_text',
              notes: ['合计 12 分，题目 15 分，请核对'],
              rules: [
                {
                  code: 'K1',
                  group: '内容要点',
                  max_score: '4',
                  criterion: '出现「打包办」即得分',
                  negative_example: '只写「优化服务」',
                  tags: ['打包办', '', '必答'],
                  origin: 'source_text',
                  review_status: 'confirmed'
                },
                {
                  code: '',
                  group: '',
                  max_score: null,
                  criterion: '数据共享',
                  negative_example: '未写数据共享',
                  origin: 'bogus'
                }
              ]
            }
          }
        ]
      }
    ],
    notes: ['B 卷题本未提交，未生成 B 卷标准包', '']
  }

  const standardized = paperLayout.sanitizeStandardizedResult(raw)
  assert.equal(standardized.doc_roles.length, 3, '非对象条目被过滤')
  assert.equal(standardized.doc_roles[0].role, 'question_paper')
  assert.equal(standardized.doc_roles[1].role, 'rubric', 'role 统一小写')
  assert.equal(standardized.doc_roles[2].role, 'other', '未知角色归 other')
  assert.deepEqual(standardized.notes, ['B 卷题本未提交，未生成 B 卷标准包'])

  assert.equal(standardized.packs.length, 1)
  const pack = standardized.packs[0]
  assert.equal(pack.set_label, 'A 卷')
  assert.equal(pack.paper.title, '2024 年山东省考申论 A 卷')
  const q = pack.questions[0]
  assert.equal(q.question_no, 'Q1')
  assert.equal(q.total_score, 15)
  assert.equal(q.word_limit, 250)
  assert.deepEqual(q.requirements, ['全面、准确', '不超过 250 字'])
  assert.equal(q.source.file, 'A卷-评分标准.docx')
  assert.equal(q.source.raw_excerpt, '评分标准 一、内容要点（12 分）')
  assert.equal(q.rubric.rules.length, 2)
  const [r1, r2] = q.rubric.rules
  assert.equal(r1.max_score, 4)
  assert.equal(r1.origin, 'source_text')
  assert.equal(r1.review_status, 'pending', '即使模型写 confirmed 也必须强制 pending')
  assert.deepEqual(r1.tags, ['打包办', '必答'])
  assert.equal(r2.code, 'K2', '缺编号补默认')
  assert.equal(r2.group, '内容要点')
  assert.equal(r2.max_score, null, '缺分值保持 null，不猜')
  assert.equal(r2.origin, 'ai_inferred', '未知 origin 归 ai_inferred')
  assert.equal(r2.review_status, 'pending')

  // 与前端标准包模型对接：校验器会把未确认视为阻断入库，且不闭合如实报出
  const normalized = normalizePaperPack(pack)
  const report = validatePaperPack(normalized)
  assert.equal(report.readyForImport, false)
  const codes = report.blockingIssues.map((i) => i.code)
  assert.ok(codes.includes(PACK_CODES.RUBRIC_PENDING_CONFIRM))
  assert.ok(codes.includes(PACK_CODES.RUBRIC_RULE_SCORE_INVALID), '缺分值规则应报分值无效，不带入猜测值')

  // 只保留有明确分值的规则时：4 分 vs 题目 15 分应如实报「不闭合」，不均分
  const scoredOnly = JSON.parse(JSON.stringify(normalized))
  scoredOnly.questions[0].rubric.rules = [scoredOnly.questions[0].rubric.rules[0]]
  const scoredReport = validatePaperPack(scoredOnly)
  assert.ok(
    scoredReport.blockingIssues.some((i) => i.code === PACK_CODES.RUBRIC_SCORE_NOT_CLOSED),
    '4 分与题目 15 分不闭合应如实报出，不均分'
  )

  // 数组形态的返回值也接受
  const asArray = paperLayout.sanitizeStandardizedResult([{ paper: { title: 'T' }, questions: [] }])
  assert.equal(asArray.packs.length, 1)
  assert.equal(asArray.doc_roles.length, 0)
  assert.equal(paperLayout.sanitizeStandardizedResult(null).packs.length, 0)
})

test('多步综合清洗：plan 归类拆套 → outline 骨架 → material 资料 → question 逐题答案/采分点', () => {
  // 阶段 1：只输出归类与 sets 规划（小 JSON）
  const planPrompt = paperLayout.buildStandardizePlanPrompt([DOC_PAPER, DOC_RUBRIC, DOC_ANSWER])
  assert.match(planPrompt.system, /doc_roles/)
  assert.match(planPrompt.system, /sets/)
  assert.match(planPrompt.system, /不要输出题干/)
  assert.match(planPrompt.user, /2024山东申论A卷-题本\.pdf/)
  assert.match(planPrompt.user, /2024山东申论A卷-评分标准\.docx/)

  const plan = paperLayout.sanitizeStandardizePlan({
    doc_roles: [
      { name: 'A卷-题本.pdf', role: 'question_paper', note: 'Q1-Q2 题干' },
      { name: 'A卷-评分标准.docx', role: 'RUBRIC', note: '' },
      { name: 'x.pdf', role: 'weird' },
      { role: 'answer' }
    ],
    sets: [
      { set_label: 'A 卷', question_nos: ['Q1', 'Q2'], files: ['A卷-题本.pdf'], note: '缺参考答案' },
      { set_label: 'B 卷', question_nos: 'Q1', files: 'bad' },
      'bad',
      {}
    ],
    notes: ['只识别到一套完整题目']
  })
  assert.equal(plan.doc_roles.length, 3)
  assert.equal(plan.doc_roles[1].role, 'rubric')
  assert.equal(plan.doc_roles[2].role, 'other')
  assert.equal(plan.sets.length, 2, '非对象/空 set 被过滤')
  assert.equal(plan.sets[0].set_label, 'A 卷')
  assert.deepEqual(plan.sets[0].question_nos, ['Q1', 'Q2'])
  assert.equal(plan.sets[1].set_label, 'B 卷')
  assert.deepEqual(plan.sets[1].question_nos, [])
  assert.deepEqual(plan.sets[1].files, [])
  assert.deepEqual(plan.notes, ['只识别到一套完整题目'])
  assert.equal(paperLayout.sanitizeStandardizePlan(null).sets.length, 0)

  // 阶段 2a：outline 只整理题目骨架（不输出答案/解析/采分点/给定资料）
  const outlinePrompt = paperLayout.buildStandardizeOutlinePrompt([DOC_PAPER, DOC_RUBRIC], plan.sets[0], plan.doc_roles)
  assert.match(outlinePrompt.system, /只整理其中「一套试卷」/)
  assert.match(outlinePrompt.system, /目标套别：A 卷；规划题号：Q1、Q2/)
  assert.match(outlinePrompt.system, /不要\*\*输出参考答案、解析、命题意图、采分点、给定资料原文/)
  assert.match(outlinePrompt.system, /不得猜测或计算分值，不得均分/)
  assert.match(outlinePrompt.system, /一级题型 question_type 只能是：summary \| analysis \| measure \| execution \| essay/)
  assert.match(outlinePrompt.system, /【标准类目（必须对应，只能取枚举值）】/)
  assert.match(outlinePrompt.system, /summary\.single_element=单一要素概括/)
  assert.match(outlinePrompt.system, /execution\.publicity=宣传评论类/)
  assert.match(outlinePrompt.system, /essay\.proposition=命题作文/)
  assert.match(outlinePrompt.system, /作答要素 elements/)
  // 单题整理：逐条输出原文全部采分点/关键词节点（不再限制 10 条）
  const questionPromptAll = paperLayout.buildStandardizeQuestionPrompt(
    [DOC_PAPER, DOC_RUBRIC, DOC_ANSWER],
    plan.sets[0],
    plan.doc_roles,
    {
      question_no: 'Q1',
      title: '归纳概括',
      question_type: 'summary',
      total_score: 10,
      word_limit: 250,
      stem: '根据给定资料，概括主要做法。',
      requirements: ['全面、准确']
    }
  )
  assert.match(questionPromptAll.system, /不得只输出前 10 条/, '必须明确禁止只输出前 10 条')
  assert.match(questionPromptAll.system, /每一个「关键词节点 N」都各自输出为一条 rule/, '关键词节点逐条输出')
  assert.match(questionPromptAll.system, /最多 60 条/, '规则上限提高到 60 条')
  assert.match(questionPromptAll.system, /不得略去分值小的节点（如 0\.5 分）/, '不得省略 0.5 分小节点')
  assert.match(questionPromptAll.system, /合计 X 分 \/ 满分 Y 分/, '不闭合时须在 notes 写明缺哪部分')
  assert.ok(!/最多 10 条/.test(questionPromptAll.system), '不得再保留 10 条上限')
  assert.match(outlinePrompt.user, /A卷-题本\.pdf：question_paper（Q1-Q2 题干）/)
  assert.match(outlinePrompt.user, /请只整理「A 卷」这一套试卷的题目骨架/)

  const outline = paperLayout.sanitizeStandardizeOutline({
    outline: {
      set_label: 'A 卷',
      paper: { title: '2024 山东申论 A 卷', year: '2024', province: '山东', exam_type: '省考', source: '', material_text: '不应出现' },
      questions: [
        { question_no: 'Q1', title: '归纳概括', question_type: 'SUMMARY', subtype: 'summary.single_element', elements: ['measure', 'nope', 'effect', 'measure'], material_scope: 'single', context: { doc_type: '', identity: '', audience: '', purpose: '' }, total_score: '15', word_limit: '250', stem: '概括主要做法。', requirements: ['全面', ''], reference_answer: '不应出现', rubric: { rules: [{ criterion: 'x' }] }, source: { file: '题本.pdf', raw_excerpt: '摘录' } }
      ]
    },
    notes: ['缺给定资料']
  })
  assert.equal(outline.outline.set_label, 'A 卷')
  assert.equal(outline.outline.paper.title, '2024 山东申论 A 卷')
  assert.equal(outline.outline.paper.material_text, undefined, '骨架不携带给定资料')
  assert.equal(outline.outline.questions.length, 1)
  const oq = outline.outline.questions[0]
  assert.equal(oq.total_score, 15)
  assert.equal(oq.word_limit, 250)
  assert.equal(oq.question_type, 'summary')
  assert.equal(oq.subtype, 'summary.single_element')
  assert.deepEqual(oq.elements, ['measure', 'effect'], '要素按枚举去重并保持顺序')
  assert.equal(oq.material_scope, 'single')
  assert.deepEqual(oq.context, {}, '非应用文题型的空 context 收敛为空对象')
  assert.deepEqual(oq.requirements, ['全面'])
  assert.equal(oq.reference_answer, undefined, '骨架不带参考答案')
  assert.equal(oq.rubric, undefined, '骨架不带采分点')
  assert.deepEqual(oq.source, { file: '题本.pdf', raw_excerpt: '摘录' })
  assert.deepEqual(outline.notes, ['缺给定资料'])
  assert.equal(paperLayout.sanitizeStandardizeOutline(null).outline, null)

  // 阶段 2b：material 抄录给定资料（上限 8000 字，覆盖一般 4–6 则材料；预算 8000 tokens）
  const materialPrompt = paperLayout.buildStandardizeMaterialPrompt([DOC_PAPER, DOC_RUBRIC], plan.sets[0])
  assert.match(materialPrompt.system, /只抄录其中「一套试卷」/)
  assert.match(materialPrompt.system, /material_text 最多输出前 8000 字/)
  assert.match(materialPrompt.system, /给定资料已截断/)
  assert.match(materialPrompt.system, /不要因为怕长就只输出第一则材料/)
  assert.match(materialPrompt.system, /换行写成 \\n 转义/)
  assert.match(materialPrompt.user, /2024山东申论A卷-题本\.pdf/)
  const material = paperLayout.sanitizeStandardizeMaterial({
    material_text: '  材料一：F 市推进政务服务改革……  ',
    notes: ['原文共 8 页，仅抄录前 2000 字']
  })
  assert.equal(material.material_text, '材料一：F 市推进政务服务改革……')
  assert.deepEqual(material.notes, ['原文共 8 页，仅抄录前 2000 字'])
  const materialFromList = paperLayout.sanitizeStandardizeMaterial({
    materials: [{ title: '材料一', text: 'F 市……' }, { title: '材料二', text: 'G 市……' }, { title: '空', text: '' }]
  })
  assert.equal(materialFromList.material_text, '材料一：F 市……\n\n材料二：G 市……')
  assert.equal(paperLayout.sanitizeStandardizeMaterial(null).material_text, '')

  // 阶段 2c：question 单题答案/解析/采分点（逐题调用，提示长度上限）
  const questionPrompt = paperLayout.buildStandardizeQuestionPrompt(
    [DOC_PAPER, DOC_RUBRIC, DOC_ANSWER],
    plan.sets[0],
    plan.doc_roles,
    outline.outline.questions[0]
  )
  assert.match(questionPrompt.system, /本题：Q1 归纳概括（题型 summary；满分 15 分；字数上限 250 字）/)
  assert.match(questionPrompt.system, /reference_answer 最多 1500 字、analysis 最多 1000 字/)
  assert.match(questionPrompt.system, /review_status 一律填 "pending"/)
  assert.match(questionPrompt.system, /不得用 AI 自己生成参考答案或解析/)
  assert.match(questionPrompt.user, /题干：概括主要做法。/)
  assert.match(questionPrompt.user, /请只为这道题整理参考答案、解析、命题意图与采分点/)
  const detailRes = paperLayout.sanitizeStandardizeQuestionDetail({
    question: {
      question_no: 'Q1',
      stem: '不应覆盖骨架题干',
      requirements: ['不应覆盖'],
      reference_answer: '一是业务打包办……',
      analysis: '按点给分。',
      intent_note: '考查归纳概括能力',
      rubric: {
        title: 'Q1 采分点',
        source: 'source_text',
        notes: ['合计 12 分 vs 满分 15 分，请核对'],
        rules: [
          { code: 'K1', max_score: 4, criterion: '出现「打包办」即得分', negative_example: '只写「优化服务」', origin: 'source_text', review_status: 'confirmed' },
          { code: '', max_score: null, criterion: '出现「数据共享」', negative_example: '未写', origin: 'bogus' }
        ]
      }
    },
    notes: ['参考答案原文较长，未截断']
  })
  assert.equal(detailRes.detail.question_no, 'Q1')
  assert.equal(detailRes.detail.reference_answer, '一是业务打包办……')
  assert.equal(detailRes.detail.analysis, '按点给分。')
  assert.equal(detailRes.detail.intent_note, '考查归纳概括能力')
  assert.equal(detailRes.detail.stem, undefined, '单题步骤不改写题干（骨架为准）')
  assert.equal(detailRes.detail.rubric.rules.length, 2)
  assert.equal(detailRes.detail.rubric.rules[0].review_status, 'pending', '即使模型写 confirmed 也必须强制 pending')
  assert.equal(detailRes.detail.rubric.rules[1].code, 'K2')
  assert.equal(detailRes.detail.rubric.rules[1].max_score, null, '缺分值保持 null，不猜')
  assert.equal(detailRes.detail.rubric.rules[1].origin, 'ai_inferred')
  assert.deepEqual(detailRes.detail.rubric.notes, ['合计 12 分 vs 满分 15 分，请核对'])
  assert.deepEqual(detailRes.notes, ['参考答案原文较长，未截断'])
  assert.equal(paperLayout.sanitizeStandardizeQuestionDetail(null).detail, null)
})

test('分值解析：0.5、"0.5分"、"（0.5 分）"、"1 分" 都识别为数字；不猜"约3分"等模糊写法', () => {
  const rules = [
    { code: 'K1', group: '内容要点', max_score: 0.5, criterion: '出现A即得分', negative_example: '未出现A不给分', origin: 'source_text' },
    { code: 'K2', group: '内容要点', max_score: '0.5 分', criterion: '出现B即得分', negative_example: '未出现B不给分', origin: 'source_text' },
    { code: 'K3', group: '内容要点', max_score: '（0.5 分）', criterion: '出现C即得分', negative_example: '未出现C不给分', origin: 'source_text' },
    { code: 'K4', group: '内容要点', max_score: '（1 分）', criterion: '出现D即得分', negative_example: '未出现D不给分', origin: 'source_text' },
    { code: 'K5', group: '内容要点', max_score: '约3分', criterion: '出现E即得分', negative_example: '未出现E不给分', origin: 'source_text' },
    { code: 'K6', group: '内容要点', max_score: 0, criterion: '出现F即得分', negative_example: '未出现F不给分', origin: 'source_text' }
  ]
  const result = paperLayout.sanitizeStandardizedResult({
    packs: [{ questions: [{ question_no: 'Q1', question_type: 'summary', total_score: 3, rubric: { rules } }] }]
  })
  const kept = result.packs[0].questions[0].rubric.rules
  assert.equal(kept[0].max_score, 0.5)
  assert.equal(kept[1].max_score, 0.5, '带「分」字的字符串分值应解析为 0.5，不能变成空')
  assert.equal(kept[2].max_score, 0.5, '带括号与空格的「（0.5 分）」应解析为 0.5')
  assert.equal(kept[3].max_score, 1)
  assert.equal(kept[4].max_score, null, '「约3分」属于猜测性描述，不解析为数字')
  assert.equal(kept[5].max_score, null, '0 不是有效分值')
})

test('单题归属过滤：from_question_no 标注为其他题的采分点被忽略并写入 notes', () => {
  const raw = {
    question: {
      question_no: 'Q2',
      reference_answer: '',
      analysis: '',
      intent_note: '',
      rubric: {
        title: 'Q2 采分点',
        source: 'source_text',
        notes: [],
        rules: [
          { code: 'K1', from_question_no: 'Q2', group: '原因', max_score: 1, criterion: '出现A即得分', negative_example: '不写A不给分' },
          { code: 'K2', from_question_no: 'Q3', group: '收束', max_score: 1, criterion: '出现B即得分', negative_example: '不写B不给分' },
          { code: 'K3', from_question_no: '3', group: '收束', max_score: 1, criterion: '出现C即得分', negative_example: '不写C不给分' },
          { code: 'K4', group: '作用', max_score: 0.5, criterion: '出现D即得分', negative_example: '不写D不给分' }
        ]
      }
    },
    notes: []
  }
  const res = paperLayout.sanitizeStandardizeQuestionDetail(raw, 'analysis', 'Q2')
  assert.equal(res.detail.question_no, 'Q2')
  const codes = res.detail.rubric.rules.map((r) => r.code)
  assert.deepEqual(codes, ['K1', 'K4'], '标注 Q3/3 的规则应被过滤；未标注的沿用并供人工核对')
  assert.ok(res.notes.some((n) => /已忽略 2 条.*Q3/.test(n)), '应写明忽略了其他题的规则及题号')
  assert.ok(res.detail.rubric.rules.every((r) => r.from_question_no === undefined), '返回给前端的规则不带 from_question_no 临时字段')
})

test('单题归属过滤兜底：全部规则被标成其他题时不能清空整题采分点，保留规则并给出提示', () => {
  const raw = {
    question: {
      question_no: 'Q4',
      rubric: {
        title: 'Q4 采分点',
        source: 'source_text',
        notes: [],
        rules: [
          { code: 'K1', from_question_no: 'Q3', group: '内容要点', max_score: 5, criterion: '出现A即得分', negative_example: '不写A不给分' },
          { code: 'K2', from_question_no: '3', group: '内容要点', max_score: 5, criterion: '出现B即得分', negative_example: '不写B不给分' }
        ]
      }
    },
    notes: []
  }
  const res = paperLayout.sanitizeStandardizeQuestionDetail(raw, 'essay', 'Q4')
  assert.equal(res.detail.rubric.rules.length, 2, '全部被标其他题时保留全部规则，不能整题清空')
  assert.match(res.notes.join('；'), /本题全部 2 条规则的来源题号被标为其他题（Q3）/, '顶层说明应写明原因')
  assert.match(res.detail.rubric.notes.join('；'), /已保留全部规则供人工核对/, '题目采分点说明里也要提示人工核对归属')
})

test('文章写作档位制提示：要求档位抄进 rubric.notes、不编造累加分值，rules 可留空', () => {
  const prompt = paperLayout.buildStandardizeQuestionPrompt(
    [DOC_PAPER, DOC_RUBRIC],
    { set_label: 'A 卷', question_nos: ['Q1', 'Q2', 'Q3', 'Q4', 'Q5'] },
    [],
    { question_no: 'Q4', title: '文章写作', question_type: 'essay', total_score: 40, word_limit: 1000, stem: '围绕……自拟题目写一篇文章。' }
  )
  assert.match(prompt.system, /文章写作（essay）特别说明/)
  assert.match(prompt.system, /档次\/档位 \+ 分数区间/)
  assert.match(prompt.system, /不要硬拆成累加采分点、也不要编造逐条分值/)
  assert.match(prompt.system, /抄录进 rubric\.notes（注明「档位制，非累加」）/)
})

test('单题提示词：明确限定只输出本题规则、要求 from_question_no、分值必须数字且识别「（0.5分）」', () => {
  const prompt = paperLayout.buildStandardizeQuestionPrompt(
    [DOC_PAPER, DOC_RUBRIC],
    { set_label: 'A 卷', question_nos: ['Q1', 'Q2', 'Q3'] },
    [],
    { question_no: 'Q2', title: '综合分析', question_type: 'analysis', total_score: 15, word_limit: 300, stem: '谈谈对……的理解。' }
  )
  assert.match(prompt.system, /严格限定归属本题（Q2）/)
  assert.match(prompt.system, /本套其他题（Q1、Q3）/, '应列出本套其他题号，禁止混入')
  assert.match(prompt.system, /from_question_no/)
  assert.match(prompt.system, /max_score 必须是 JSON 数字/, '分值要求数字')
  assert.match(prompt.system, /不要写成字符串 "0\.5分"/)
  assert.match(prompt.system, /原文写「0\.5 分」「0\.5分」就填 0\.5/)
  assert.match(prompt.system, /每个关键词节点旁括注的分值都必须填进该条 max_score/)
  assert.match(prompt.user, /本套其他题号（只作排除用/, 'user 侧也给出其他题号排除提示')
})

test('规则数量上限放宽：单题 50 条采分点不再被 40 条切片截断；0.5 分小节点原样保留', () => {
  const rules = Array.from({ length: 50 }, (_, i) => ({
    code: 'K' + (i + 1),
    group: i % 2 ? '内容要点' : '内容要点',
    max_score: i % 2 ? 0.5 : 0.5,
    criterion: '出现节点' + (i + 1) + '即得分',
    negative_example: '未出现节点' + (i + 1),
    origin: 'source_text'
  }))
  const result = paperLayout.sanitizeStandardizedResult({
    packs: [
      {
        questions: [
          {
            question_no: 'Q1',
            question_type: 'summary',
            total_score: 25,
            rubric: { rules: rules }
          }
        ]
      }
    ]
  })
  const kept = result.packs[0].questions[0].rubric.rules
  assert.equal(kept.length, 50, '50 条规则应完整保留（上限 80）')
  assert.ok(kept.every((r) => r.max_score === 0.5), '0.5 分小节点不得被过滤或改写')
  assert.ok(kept.every((r) => r.review_status === 'pending'), '仍全部 pending 待人工确认')
  const sum = kept.reduce((acc, r) => acc + r.max_score, 0)
  assert.equal(sum, 25, '不自动改分；合计来自原样保留的 0.5×50')
  assert.equal(result.packs[0].questions[0].rubric.rules.length, 50)
})

test('标准类目对齐：题型/子类/要素/材料范围/应用文四要素按枚举收敛；采分点分组按题型允许清单收敛', () => {
  // sanitizeTaxonomyProfile：合法值保留；未知值/错配子类/未知要素/未知范围丢弃
  const p1 = paperLayout.sanitizeTaxonomyProfile({
    question_type: 'EXECUTION',
    subtype: 'execution.publicity',
    elements: ['fact', 'viewpoint', 'bogus', 'fact'],
    material_scope: 'multiple',
    context: { doc_type: '短评', identity: ' 记者 ', audience: '', purpose: '评论赛事', hijack: 'x' }
  })
  assert.equal(p1.question_type, 'execution')
  assert.equal(p1.subtype, 'execution.publicity')
  assert.deepEqual(p1.elements, ['fact', 'viewpoint'])
  assert.equal(p1.material_scope, 'multiple')
  assert.deepEqual(p1.context, { doc_type: '短评', identity: '记者', purpose: '评论赛事' })

  const mismatch = paperLayout.sanitizeTaxonomyProfile({
    question_type: 'summary',
    subtype: 'execution.publicity',
    elements: ['nope'],
    material_scope: 'all_pages'
  })
  assert.equal(mismatch.question_type, 'summary')
  assert.equal(mismatch.subtype, '', '子类与题型不匹配必须丢弃')
  assert.deepEqual(mismatch.elements, [])
  assert.equal(mismatch.material_scope, '')

  const subtypeOnly = paperLayout.sanitizeTaxonomyProfile({ subtype: 'analysis.relationship' })
  assert.equal(subtypeOnly.question_type, 'analysis', '只有合法子类时按其前缀补全题型（枚举内）')

  // 分组收敛：按题型模板分组；未知/越界分组回落到该题型默认内容分组
  assert.deepEqual(paperLayout.taxonomyGroupsForType('summary'), ['内容要点', '结构与条理'])
  assert.deepEqual(paperLayout.taxonomyGroupsForType('analysis'), ['释义', '作用', '原因', '收束', '作答条理'])
  assert.deepEqual(paperLayout.taxonomyGroupsForType('measure'), ['对策要点', '作答语言'])
  assert.deepEqual(paperLayout.taxonomyGroupsForType('execution'), ['内容', '格式'])
  assert.equal(paperLayout.normalizeRuleGroup('结构与条理', 'summary'), '结构与条理')
  assert.equal(paperLayout.normalizeRuleGroup('自造分组', 'summary'), '内容要点')
  assert.equal(paperLayout.normalizeRuleGroup('现象', 'analysis'), '释义')
  assert.equal(paperLayout.normalizeRuleGroup('对策', 'measure'), '对策要点')
  assert.equal(paperLayout.normalizeRuleGroup('意义', 'execution'), '内容')
  assert.equal(paperLayout.normalizeRuleGroup('', ''), '内容要点')

  // 单题整理：prompt 告知本题允许分组；模型给错分组时收敛回默认分组，规则仍 pending
  const prompt = paperLayout.buildStandardizeQuestionPrompt([DOC_PAPER], { set_label: 'A 卷' }, [], {
    question_no: 'Q1',
    title: '词句理解',
    question_type: 'analysis',
    total_score: 20,
    stem: '谈谈对「星火」的理解。',
    requirements: []
  })
  assert.match(prompt.system, /group 只能取本题题型允许的评分分组（释义 \/ 作用 \/ 原因 \/ 收束 \/ 作答条理；不得自造分组名）/)
  const detail = paperLayout.sanitizeStandardizeQuestionDetail(
    {
      question: {
        question_no: 'Q1',
        rubric: {
          rules: [
            { code: 'K1', group: '自造分组', max_score: 10, criterion: '出现「星火」', negative_example: '未出现', origin: 'source_text' }
          ]
        }
      }
    },
    'analysis'
  )
  assert.equal(detail.detail.rubric.rules[0].group, '释义', '未知分组收敛为 analysis 默认内容分组')
  assert.equal(detail.detail.rubric.rules[0].review_status, 'pending')

  // 整体包清洗同为按题型收敛分组
  const result = paperLayout.sanitizeStandardizedResult({
    packs: [
      {
        questions: [
          { question_no: 'Q1', question_type: 'summary', rubric: { rules: [{ group: '越界组', criterion: 'x' }] } },
          { question_no: 'Q2', question_type: 'measure', rubric: { rules: [{ group: '对策要点', criterion: 'x' }] } }
        ]
      }
    ]
  })
  assert.equal(result.packs[0].questions[0].rubric.rules[0].group, '内容要点')
  assert.equal(result.packs[0].questions[1].rubric.rules[0].group, '对策要点')
})

test('paper.standardize 端点接线：仅管理员/老师、校验文档列表、四步模式、截断给出可操作提示、只读不写库', () => {
  const api = readFileSync(path.join(ROOT, 'functions', 'api', 'index.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'api', 'kernel.js'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'functions', 'api', 'handlers', 'grading.js'), 'utf8')
  assert.match(api, /'paper\.standardize': handlePaperStandardize/)
  const idx = api.indexOf('async function handlePaperStandardize')
  assert.ok(idx > 0, '缺少 handlePaperStandardize')
  const body = api.slice(idx, idx + 7000)
  assert.match(body, /ROLES\.ADMIN && role !== ROLES\.TEACHER/, '端点必须校验管理员/老师身份')
  assert.match(body, /MAX_STANDARDIZE_DOCS/, '应限制单次文档数量')
  assert.match(body, /MAX_SOURCE_CHARS/, '应限制总字数')
  assert.match(body, /mode === 'outline' \|\| mode === 'material' \|\| mode === 'question'/, '应支持 outline/material/question 小步模式')
  assert.match(body, /paperLayout\.buildStandardizeOutlinePrompt\(documents, set, docRoles\)/, 'outline 使用骨架 prompt')
  assert.match(body, /paperLayout\.buildStandardizeMaterialPrompt\(documents, set\)/, 'material 使用资料 prompt')
  assert.match(body, /paperLayout\.buildStandardizeQuestionPrompt\(documents, set, docRoles, question\)/, 'question 使用单题 prompt')
  assert.match(body, /paperLayout\.sanitizeStandardizeOutline\(parsed, fallbackTitles\)/, 'outline 清洗骨架结构（带标题回退候选）')
  assert.match(body, /paperLayout\.deriveTitleFromFile\(d\.name\)/, '标题回退应包含提交文档的文件名')
  assert.match(body, /paperLayout\.sanitizeStandardizeMaterial\(parsed\)/, 'material 清洗资料结构')
  assert.match(body, /paperLayout\.sanitizeStandardizeQuestionDetail\(\s*parsed/, 'question 清洗单题结构')
  assert.match(body, /maxTokens: 4000/, 'outline 输出上限')
  assert.match(body, /maxTokens: 8000/, 'question/material 输出上限放宽（采分点最多 60 条、资料 8000 字）')
  assert.ok(!/maxTokens: 3500/.test(body), 'material 输出预算已从 3500 提高到 8000')
  assert.match(body, /paperLayout\.buildStandardizePlanPrompt\(documents\)/, '阶段 1 使用归类规划 prompt')
  assert.match(body, /callAiJson\(prompt, \{ maxTokens: 2500, timeoutMs: 45000 \}\)/, '阶段 1 输出很小')
  assert.match(body, /paperLayout\.sanitizeStandardizePlan\(parsed\)/, '阶段 1 清洗规划结构')
  assert.match(body, /finish_reason === 'length'/, '输出被截断时应识别并提示')
  assert.match(body, /AI_EMPTY_PLAN/, '没识别出套别时明确报错')
  assert.match(body, /AI_EMPTY_PACK/, '没整理出题目时明确报错')
  assert.match(body, /缺少题目编号（question\.question_no）/, 'question 模式必须校验题号')
  assert.ok(!/insertRow|updateRow|writeAudit/.test(body), '综合清洗端点不得写库')
  assert.ok(!/buildStandardizePackPrompt|sanitizeStandardizedPack/.test(body), '单次大包旧模式已移除')
})

test('前端调用与面板契约：多步综合清洗、进度分步、强制待确认、与单文件清洗共用校对/入库界面', () => {
  const client = readFileSync(path.join(ROOT, 'src', 'lib', 'api.js'), 'utf8')
  assert.match(client, /export const planStandardizePaperDocs/)
  assert.match(client, /export const standardizePaperOutline/)
  assert.match(client, /export const standardizePaperMaterial/)
  assert.match(client, /export const standardizePaperQuestion/)
  assert.match(client, /mode: 'plan'/)
  assert.match(client, /mode: 'outline'/)
  assert.match(client, /mode: 'material'/)
  assert.match(client, /mode: 'question'/)
  assert.match(client, /timeoutMs: 70000/)
  assert.ok(!/export const standardizePaperDocs/.test(client), '旧的一次性调用应已移除')
  assert.ok(!/standardizePaperPack/.test(client), '旧的整包调用应已移除')

  const panel = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminCleanPanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(panel, /planStandardizePaperDocs,/)
  assert.match(panel, /standardizePaperOutline,/)
  assert.match(panel, /standardizePaperMaterial,/)
  assert.match(panel, /standardizePaperQuestion,/)
  assert.match(panel, /async function handleStandardize\(\)/)
  assert.match(panel, /const plan = await planStandardizePaperDocs\(docs\)/)
  assert.match(panel, /standardizePaperOutline\(docs, set, roles\)/)
  assert.match(panel, /standardizePaperMaterial\(docs, set\)/)
  assert.match(panel, /standardizePaperQuestion\(docs, set, roles, skeleton\)/, '应逐题整理答案与采分点')
  assert.match(panel, /第 1 步 \/ 3：AI 正在归类文档用途并按套拆分/)
  assert.match(panel, /第 2 步 \/ 3：正在识别「/)
  assert.match(panel, /第 3 步 \/ 3：正在整理「/)
  assert.match(panel, /Promise\.all\(\[/, '骨架与给定资料并行索取')
  assert.match(panel, /本次未抽出给定资料（0 字）/, '抽出 0 字时应明确提示并指引粘贴')
  assert.match(panel, /试卷库 → 进入试卷 → 给定资料原文/, '应说明资料入库后的查看位置')
  assert.match(panel, /const packs = \[\]/)
  assert.match(panel, /rawText: text/, '应保存每份文档原文供综合清洗使用')
  assert.match(panel, /综合清洗并归类（\$\{readableCount\} 份文档 → 标准包）/)
  assert.match(panel, /AI 归类：/)
  assert.match(panel, /DOC_ROLE_LABEL/, '应把模型返回的用途显示为中文（题本/评分标准/答案/解析）')
  // AI 汇总提示分条换行（归类逐份一行、AI 说明逐条一行），不再拼成一大段
  assert.match(panel, /noticeLines\.push\('AI 归类：'\)/, '归类标题单独一行')
  assert.match(panel, /noticeLines\.push\(`· \$\{r\.name\} → \$\{DOC_ROLE_LABEL\[r\.role\]/, '每份文档的归类单独一行')
  assert.match(panel, /noticeLines\.push\('AI 说明：'\)/, '说明标题单独一行')
  assert.match(panel, /notes\.forEach\(\(n\) => noticeLines\.push\(`· \$\{n\}`\)\)/, '每条 AI 说明单独一行')
  assert.match(panel, /notice: noticeLines\.join\('\\n'\)/, '提示保留换行')
  assert.match(panel, /whiteSpace: 'pre-line'/, '提示按换行展示（white-space: pre-line）')
  assert.match(panel, /review_status: PACK_REVIEW_STATUS\.PENDING/, '前端也要强制综合清洗产出的采分点为待确认')
  assert.match(panel, /function forcePendingPack/)
  assert.match(
    panel,
    /\[combined\]\.concat\(prev\.filter\(\(job\) => !\(job\.rawText && String\(job\.rawText\)\.trim\(\)\)\)\)/,
    '综合清洗成功后移除被归并的单文件原始卡片，只保留综合卡片'
  )
  assert.match(panel, /一次多选相关文档：题本、评分标准、答案、解析/)
})

test('待确认采分点有明确确认入口：逐条确认本条、本题确认、本卷一键确认', () => {
  const panel = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminCleanPanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(panel, /confirmPackAllRules,/, '应引入本卷一键确认函数')
  assert.match(panel, /confirmPackAllRules\(p\)/, '应可一键确认本卷全部采分点')
  assert.match(panel, /一键确认全部采分点（\$\{pendingRuleCount\} 条待确认）/, '应有本卷一键确认按钮并显示待确认条数')
  assert.match(panel, /还有 \{pendingRuleCount\} 条采分点「待确认」/, '顶部校验提示应明确待确认条数与操作指引')
  assert.match(panel, /确认本题全部采分点（\$\{pendingInQ\} 条待确认）/, '每题确认按钮应显示待确认条数')
  assert.match(panel, /确认本条/, '每条待确认规则应有「确认本条」按钮')
  assert.match(
    panel,
    /updatePackRule\(p, qIndex, rIndex, 'review_status', PACK_REVIEW_STATUS\.CONFIRMED\)/,
    '「确认本条」应将该规则置为已确认'
  )
  assert.match(panel, /改回待确认/, '已确认规则应可改回待确认（改判据后重新确认）')
  assert.match(
    panel,
    /updatePackRule\(p, qIndex, rIndex, 'review_status', PACK_REVIEW_STATUS\.PENDING\)/,
    '改回待确认应把状态置回 pending'
  )
})

test('提示文案：综合清洗后仍须人工确认采分点，不自动绑定入库', () => {
  const panel = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminCleanPanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(panel, /核对确认后才可入库/)
  assert.match(panel, /采分点均标「待确认」：请逐题核对后再点「确认本题全部采分点」才可入库/)
  assert.ok(!/自动确认|自动绑定采分点/.test(panel), '不得暗示综合清洗会自动确认或自动绑定')
})

test('试卷标题清洗：拒绝封面说明句/截断括号行，回退套别与文件名并补全可由标题确定的元信息', () => {
  // 噪声判定
  assert.equal(paperLayout.isNoisePaperTitle('申论（共 5 题，参考时限 150 分钟）'), true, '封面说明句不是卷名')
  assert.equal(paperLayout.isNoisePaperTitle('申论（共 5 题，参考时限'), true, '未闭合括号/截断行不是卷名')
  assert.equal(paperLayout.isNoisePaperTitle('满分 100 分'), true)
  assert.equal(paperLayout.isNoisePaperTitle('注意事项'), true)
  assert.equal(paperLayout.isNoisePaperTitle('申论真题（共 5 题）'), true)
  assert.equal(paperLayout.isNoisePaperTitle('2024 年山东省考申论 A 卷'), false, '正式卷名通过')
  assert.equal(paperLayout.isNoisePaperTitle('《公考摸底卷》卷五·申论'), false, '带书名号卷名通过（成对括号可）')

  // 结构化清洗：坏标题被拒绝，回退到套别 → 文件名候选
  const wrap = paperLayout.sanitizeStandardizedResult(
    {
      packs: [
        {
          set_label: '《公考摸底卷》卷五·申论',
          paper: { title: '申论（共 5 题，参考时限', year: '', province: '', exam_type: '', source: '' },
          questions: [{ question_no: 'Q1', title: '归纳概括', total_score: 10, stem: '题干', requirements: [] }]
        }
      ]
    },
    [paperLayout.deriveTitleFromFile('《公考摸底卷》卷五-申论-题本.pdf')]
  )
  const pack = wrap.packs[0]
  assert.equal(pack.paper.title, '《公考摸底卷》卷五·申论', '坏标题应回退到套别，而不是保留封面说明')
  assert.equal(pack.paper.year, '')
  assert.equal(pack.paper.province, '')

  // 套别也没有时回退到外部候选（文件名）
  const wrap2 = paperLayout.sanitizeStandardizedResult(
    {
      packs: [
        {
          set_label: '',
          paper: { title: '申论（共 5 题，参考时限 150 分钟）', year: '', province: '', exam_type: '', source: '' },
          questions: [{ question_no: 'Q1', title: '归纳概括', total_score: 10, stem: '题干', requirements: [] }]
        }
      ]
    },
    [paperLayout.deriveTitleFromFile('2024年山东省考申论A卷-题本.pdf')]
  )
  assert.equal(wrap2.packs[0].paper.title, '2024年山东省考申论A卷-题本')
  assert.equal(wrap2.packs[0].paper.year, '2024', '可由标题确定的年份应补全')
  assert.equal(wrap2.packs[0].paper.exam_type, '省考')

  // outline 清洗同样走标题回退
  const outline = paperLayout.sanitizeStandardizeOutline(
    {
      outline: {
        set_label: '卷五',
        paper: { title: '申论（共 5 题）' },
        questions: [{ question_no: 'Q1', title: '概括', question_type: 'summary', total_score: 10, stem: '题干' }]
      }
    },
    [paperLayout.deriveTitleFromFile('《公考摸底卷》卷五-申论-题本.pdf')]
  )
  assert.equal(outline.outline.paper.title, '卷五', '坏标题应先回退到有效套别，而不是保留封面说明')
  assert.equal(outline.outline.set_label, '卷五')

  // 标题 prompt 明确禁止封面说明句
  const outlinePrompt = paperLayout.buildStandardizeOutlinePrompt([DOC_PAPER], { set_label: 'A 卷' }, [])
  assert.match(outlinePrompt.system, /不得把封面\/说明句当标题/)
  assert.match(outlinePrompt.system, /共 5 题，参考时限 150 分钟/)
  assert.match(outlinePrompt.system, /找不到正式卷名时 title 填 null/)
})

