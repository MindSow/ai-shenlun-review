import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
// grading.js 是 CommonJS 云函数模块，用绝对路径 require 避免相对基准错误
const grading = require(path.join(HERE, '..', '..', '..', 'functions', 'api', 'lib', 'shared', 'backend', 'grading', 'engine.js'))

const { locateEvidence, resolveFindings, validateFindings, extractJsonObject, getScoringEngine, buildGradingPrompt, FINDING_STATUS } = grading

/* ========================================================================== */
/* 铁律 1：分数由后端机械累加，模型不参与                                       */
/* ========================================================================== */

test('assign 引擎：只有 appeared 计分，uncertain 一律 0 分', () => {
  const engine = getScoringEngine('assign')
  const findings = [
    { code: 'K1', status: 'appeared', max_score: 4 },
    { code: 'K2', status: 'uncertain', max_score: 4 }, // 存疑不得分，留老师裁决
    { code: 'K3', status: 'not_appeared', max_score: 4 }
  ]
  const result = engine.compute(findings)

  assert.equal(result.total, 4, '只有 K1 的 4 分计入')
  assert.equal(result.lines.length, 3)
  assert.equal(result.lines[0].awarded, 4)
  assert.equal(result.lines[1].awarded, 0)
  assert.match(result.lines[1].reason, /存疑/)
  assert.equal(result.lines[2].awarded, 0)
})

test('assign 引擎：累加是机械求和，不做任何加权或取整偏移', () => {
  const engine = getScoringEngine('assign')
  const findings = [
    { code: 'A', status: 'appeared', max_score: 2.5 },
    { code: 'B', status: 'appeared', max_score: 2.5 },
    { code: 'C', status: 'appeared', max_score: 5 }
  ]
  assert.equal(engine.compute(findings).total, 10)
})

test('deduct 引擎仅预留端口：调用明确报未实现，不偷偷按 assign 算', () => {
  const engine = getScoringEngine('deduct')
  assert.throws(
    () => engine.compute([]),
    (error) => {
      assert.equal(error.code, 'SCORING_NOT_IMPLEMENTED')
      return true
    }
  )
})

test('未知策略必须报错，不能静默回落到 assign', () => {
  assert.throws(
    () => getScoringEngine('weighted'),
    (error) => {
      assert.equal(error.code, 'SCORING_STRATEGY_UNKNOWN')
      assert.deepEqual(error.detail.allowed.sort(), ['assign', 'deduct'])
      return true
    }
  )
})

test('策略缺省时回落 assign（只对空值，不对未知值）', () => {
  assert.equal(getScoringEngine('').id, 'assign')
  assert.equal(getScoringEngine(undefined).id, 'assign')
})

/* ========================================================================== */
/* 铁律 1 的另一半：字符区间由后端定位，不采信模型                              */
/* ========================================================================== */

test('定位：唯一引句能算出真实字符区间', () => {
  const text = '前面一些话。发展农产品加工业与乡村旅游。后面一些话。'
  const quote = '发展农产品加工业与乡村旅游'
  const located = locateEvidence(text, quote, '', '')

  assert.ok(located)
  assert.equal(located.ambiguous, false)
  assert.equal(located.occurrences, 1)
  // 用 slice 回验：定位出的区间必须与引句逐字一致
  assert.equal(text.slice(located.start, located.end), quote)
})

test('定位：引句不存在时返回 null，而不是猜一个位置', () => {
  const text = '这段文字里没有那句话。'
  assert.equal(locateEvidence(text, '完全不存在的内容', '', ''), null)
  assert.equal(locateEvidence(text, '', '', ''), null)
  assert.equal(locateEvidence('', 'x', '', ''), null)
})

test('定位：同一引句出现多次时用锚点消歧', () => {
  const text = '第一处的关键词甲。第二处的关键词甲。'
  const quote = '关键词甲'

  // 不带锚点：两处打分相同 → 标记 ambiguous
  const noAnchor = locateEvidence(text, quote, '', '')
  assert.equal(noAnchor.occurrences, 2)
  assert.equal(noAnchor.ambiguous, true, '无法区分时必须标记模糊，不能随便选一处')

  // 带锚点：应稳定命中第二处
  const withAnchor = locateEvidence(text, quote, '第二处的', '')
  assert.equal(withAnchor.ambiguous, false)
  assert.equal(text.slice(withAnchor.start, withAnchor.end), quote)
  // 第二处的真实位置 = 首次出现之后再找一次
  const secondOccurrence = text.indexOf(quote, text.indexOf(quote) + 1)
  assert.equal(withAnchor.start, secondOccurrence, '应命中第二处而不是第一处')
  assert.notEqual(withAnchor.start, text.indexOf(quote), '不能退回第一处')
})

test('定位：引句无法在原文找到时降级为 uncertain（不承认 appeared）', () => {
  const rules = [{ code: 'K1', group: 'G', criterion: '必须提到产业融合', max_score: 4 }]
  const raw = [
    { code: 'K1', status: 'appeared', quote: '原文里根本没有这句', confidence: 0.9, reason: '编造的' }
  ]
  const answer = '考生写的是完全不同的内容。'
  const findings = resolveFindings(raw, rules, answer)

  assert.equal(findings[0].status, 'uncertain', '防幻觉：找不到证据就不能算命中')
  assert.equal(findings[0].model_status, 'appeared', '保留模型原始判定以便审计')
  assert.match(findings[0].downgrade_reason, /不存在/)
  assert.equal(findings[0].start, null)
})

test('定位：引句多处出现且无锚点时降级 uncertain', () => {
  const rules = [{ code: 'K1', group: 'G', criterion: 'c', max_score: 4 }]
  const answer = '甲提到了要点。乙也提到了要点。'
  const raw = [{ code: 'K1', status: 'appeared', quote: '提到了要点', confidence: 0.8 }]
  const findings = resolveFindings(raw, rules, answer)

  assert.equal(findings[0].status, 'uncertain')
  assert.match(findings[0].downgrade_reason, /无法唯一确定/)
})

test('定位：正常命中的会带上 max_score 与坐标', () => {
  const rules = [{ code: 'K1', group: '要点归纳', criterion: '必须提到产业融合', max_score: 4 }]
  const answer = '本案强调产业融合是抓手。'
  const raw = [{ code: 'K1', status: 'appeared', quote: '产业融合', confidence: 0.95, reason: '出现关键词' }]
  const findings = resolveFindings(raw, rules, answer)

  assert.equal(findings[0].status, 'appeared')
  assert.equal(findings[0].max_score, 4)
  assert.equal(findings[0].group, '要点归纳')
  assert.equal(answer.slice(findings[0].start, findings[0].end), '产业融合')
})

/* ========================================================================== */
/* schema 校验：不过就不入库、不出分                                            */
/* ========================================================================== */

const RULES = [
  { code: 'K1', criterion: 'c1', max_score: 4 },
  { code: 'K2', criterion: 'c2', max_score: 4 }
]

function validPayload() {
  return {
    findings: [
      { code: 'K1', status: 'appeared', quote: '证据一', confidence: 0.9 },
      { code: 'K2', status: 'not_appeared', quote: '', confidence: 0.95 }
    ]
  }
}

test('schema：合法输出零问题', () => {
  assert.deepEqual(validateFindings(validPayload(), RULES), [])
})

test('schema：不是对象 / 缺 findings 数组直接判失败', () => {
  assert.equal(validateFindings(null, RULES)[0].code, 'SCHEMA_INVALID')
  assert.equal(validateFindings({}, RULES)[0].message, '缺少 findings 数组')
})

test('schema：漏掉采分点判 SCHEMA_INCOMPLETE', () => {
  const payload = { findings: [{ code: 'K1', status: 'appeared', quote: 'x', confidence: 0.9 }] }
  const problems = validateFindings(payload, RULES)
  assert.equal(problems.length, 1)
  assert.equal(problems[0].code, 'SCHEMA_INCOMPLETE')
  assert.deepEqual(problems[0].missing, ['K2'])
})

test('schema：越界 code、重复 code、非法 status、非法 confidence 都能被拦下', () => {
  const payload = {
    findings: [
      { code: 'K9', status: 'appeared', quote: 'x', confidence: 0.9 }, // 越界
      { code: 'K1', status: 'maybe', quote: 'x', confidence: 2 }, // 非法 status + confidence
      { code: 'K1', status: 'appeared', quote: 'x', confidence: 0.5 }, // 重复
      { code: 'K2', status: 'not_appeared', quote: '', confidence: 0.5 }
    ]
  }
  const messages = validateFindings(payload, RULES).map((p) => p.message).join('\n')
  assert.match(messages, /不在采分点清单内/)
  assert.match(messages, /status 不合法/)
  assert.match(messages, /confidence 不在 0~1/)
  assert.match(messages, /code 重复/)
})

test('schema：appeared 必须带 quote，空 quote 判失败', () => {
  const payload = {
    findings: [
      { code: 'K1', status: 'appeared', quote: '', confidence: 0.9 },
      { code: 'K2', status: 'not_appeared', quote: '', confidence: 0.9 }
    ]
  }
  const problems = validateFindings(payload, RULES)
  assert.equal(problems.length, 1)
  assert.match(problems[0].message, /没有给出原文 quote/)
})

/* ========================================================================== */
/* JSON 提取：模型偶发包裹也要能救回来                                          */
/* ========================================================================== */

test('JSON 提取：纯 JSON / 代码块 / 前后带废话 三种都能解析', () => {
  const payload = '{"findings":[]}'

  assert.deepEqual(extractJsonObject(payload), { findings: [] })
  assert.deepEqual(extractJsonObject('```json\n{"findings":[]}\n```'), { findings: [] })
  assert.deepEqual(extractJsonObject('好的，结果如下：\n{"findings":[]}\n以上。'), { findings: [] })
  assert.equal(extractJsonObject('完全不是 JSON'), null)
  assert.equal(extractJsonObject(''), null)
})

/* ========================================================================== */
/* prompt 构造：绝不能诱导模型打分                                              */
/* ========================================================================== */

test('prompt 明确禁止模型输出分数，且要求覆盖全部采分点', () => {
  const rubric = {
    total_score: 20,
    rules: [
      { code: 'K1', group: '要点归纳', criterion: '必须点出产业融合', negative_example: '只写发展产业' },
      { code: 'K2', group: '结构表述', criterion: '分点不少于 3', negative_example: '一段到底' }
    ]
  }
  const prompt = buildGradingPrompt(rubric, '考生作答内容')

  assert.match(prompt.system, /禁止输出任何分数/)
  assert.match(prompt.system, /不负责评分/)
  assert.match(prompt.system, /禁止捏造原文/)
  assert.match(prompt.system, /全部 2 条采分点/)
  assert.match(prompt.system, /不要输出字符位置/)
  // 判据与负面示例都必须进 prompt，否则模型无法判断
  assert.match(prompt.user, /必须点出产业融合/)
  assert.match(prompt.user, /只写发展产业/)
  assert.match(prompt.user, /考生作答内容/)
})

test('FINDING_STATUS 四态（含 partial 酌情给分）与契约一致', () => {
  assert.equal(FINDING_STATUS.APPEARED, 'appeared')
  assert.equal(FINDING_STATUS.PARTIAL, 'partial')
  assert.equal(FINDING_STATUS.NOT_APPEARED, 'not_appeared')
  assert.equal(FINDING_STATUS.UNCERTAIN, 'uncertain')
  assert.deepEqual(grading.FINDING_STATUSES.slice().sort(), ['appeared', 'not_appeared', 'partial', 'uncertain'])
})
