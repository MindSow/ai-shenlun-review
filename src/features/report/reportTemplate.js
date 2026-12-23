/**
 * 标准化批改报告模板（能力诊断报告 / 批改分析报告）——纯逻辑层，前后端可测。
 *
 * 数据来源边界（铁律）：
 * - 只读取 teacher_snapshot（AI 初批 + 老师确认后的结果）；未确认的提交不生成报告；
 * - 分数取后端在 review.save 中按老师确认规则机械累加并落库的 final_score，
 *   缺失时只按老师确认的逐条 score 求和（后端权威，报告层不重新判分）；
 * - 报告文本只基于题目、采分点/规则、考生答案与老师确认结果拼装，不编造材料原文；
 *   材料出处缺失时写「对应给定资料」，避免虚构。
 *
 * 固定模板版本：REPORT_TEMPLATE_VERSION。所有改动必须同步更新模板版本与测试。
 */

export const REPORT_TEMPLATE_VERSION = 1

export const LOSS_TYPE = Object.freeze({
  KEY_MISSED: '要点遗漏',
  ARGUMENT_MISSED: '论点遗漏',
  LANGUAGE: '语言表达',
  FORMAT: '格式/文体',
  LOGIC: '逻辑结构'
})

export const LOSS_TYPES = Object.freeze([
  LOSS_TYPE.KEY_MISSED,
  LOSS_TYPE.ARGUMENT_MISSED,
  LOSS_TYPE.LANGUAGE,
  LOSS_TYPE.FORMAT,
  LOSS_TYPE.LOGIC
])

export const COMPETENCY_CATEGORY = Object.freeze({
  [LOSS_TYPE.KEY_MISSED]: '要点获取',
  [LOSS_TYPE.ARGUMENT_MISSED]: '要点获取',
  [LOSS_TYPE.LANGUAGE]: '语言表达',
  [LOSS_TYPE.FORMAT]: '文体格式',
  [LOSS_TYPE.LOGIC]: '逻辑结构'
})

/** 学习阶段固定五档（0–50 / 51–60 / 61–70 / 71–80 / 81–100） */
export const STAGE_BANDS = Object.freeze([
  { key: 'starter', label: '起步入门段', range: '0—50', min: 0, max: 50 },
  { key: 'foundation', label: '夯实基础段', range: '51—60', min: 50, max: 60 },
  { key: 'steady', label: '稳步提分段', range: '61—70', min: 60, max: 70 },
  { key: 'breakthrough', label: '突破进阶段', range: '71—80', min: 70, max: 80 },
  { key: 'sprint', label: '冲刺拔尖段', range: '81—100', min: 80, max: 100 }
])

export const QUESTION_TYPE_LABELS = Object.freeze({
  summary: '归纳概括',
  analysis: '综合分析',
  measure: '提出对策',
  execution: '公文实务',
  essay: '文章写作'
})

const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']

const CHECK_OPTIONS = Object.freeze({
  [LOSS_TYPE.KEY_MISSED]: ['跳读资料内容', '要点判断失误'],
  [LOSS_TYPE.ARGUMENT_MISSED]: ['立意把握不准', '分论点关键信息缺失'],
  [LOSS_TYPE.LANGUAGE]: ['语句啰嗦冗余', '口语化表述'],
  [LOSS_TYPE.LANGUAGE + '@essay']: ['案例大段摘抄', '论据素材不足'],
  [LOSS_TYPE.FORMAT]: ['缺少评论总观点', '文体混淆', '段落结构不合理'],
  [LOSS_TYPE.LOGIC]: ['没有分条作答', '要点层次混乱'],
  [LOSS_TYPE.LOGIC + '@essay']: ['总-分论点脱节', '论证只复述案例，缺少分析', '段落逻辑混乱']
})

const TASK_COURSE = Object.freeze({
  [LOSS_TYPE.KEY_MISSED]: '考点1 归纳概括找点训练',
  [LOSS_TYPE.ARGUMENT_MISSED]: '考点5 议论文论证专题',
  [LOSS_TYPE.LANGUAGE]: '考点3 提出对策规范表达',
  [LOSS_TYPE.FORMAT]: '考点4 观点主张类公文',
  [LOSS_TYPE.LOGIC]: '考点2 综合分析专题'
})

const TASK_COURSE_ESSAY = Object.freeze({
  [LOSS_TYPE.ARGUMENT_MISSED]: '考点5 议论文论证专题',
  [LOSS_TYPE.LANGUAGE]: '考点5 议论文论证专题',
  [LOSS_TYPE.LOGIC]: '考点5 议论文论证专题',
  [LOSS_TYPE.KEY_MISSED]: '考点5 议论文论证专题',
  [LOSS_TYPE.FORMAT]: '考点4 观点主张类公文'
})

const FOUR_LOSS_EXPLANATIONS = Object.freeze([
  '要点遗漏：采分点没有写出来；',
  '语言表达：口语化、啰嗦、复述故事、概括不到位；',
  '格式 / 文体：公文格式、文体风格不符合题目要求；',
  '逻辑结构：分条、因果推导、论证、问题 - 对策匹配存在缺陷。'
])

const TASK_REVIEW_FIXED = Object.freeze([
  {
    priority: '复盘回看（习惯类问题）',
    tier: 'review',
    task: '对照分题型失分项表格，回看试卷每一处失分对应的原文位置',
    course: '本套试卷解析课'
  },
  {
    priority: '复盘回看（习惯类问题）',
    tier: 'review',
    task: '整理错题笔记，统一格式：材料原句 - 个人作答 - 规范采分表达',
    course: '错题整理方法论'
  }
])

const LEARNING_PREVIEW =
  '完成以上训练后，能够有效弥补上述待提升点，释放小题、公文、作文得分潜力。'

function isObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function text(v) {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return ''
}

function num(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100
}

function round3(n) {
  return Math.round((Number(n) || 0) * 1000) / 1000
}

function cnNumber(index) {
  return CN_NUM[index] || String(index + 1)
}

/** 从题号（如「题目五」「第5题」）提取中文序号，取不到时按排序序号生成 */
function cnFromQuestionNo(questionNo, fallbackIndex) {
  const raw = text(questionNo)
  const m = /([一二三四五六七八九十]+|\d+)/.exec(raw)
  if (m) {
    if (/^\d+$/.test(m[1])) {
      const n = Number(m[1])
      if (n >= 1 && n <= 10) return CN_NUM[n - 1]
      return m[1]
    }
    return m[1]
  }
  return cnNumber(fallbackIndex)
}

function formatScore(value) {
  const n = round2(value)
  if (Number.isInteger(n)) return String(n)
  return String(n)
}

function toHalfWidth(s) {
  return String(s || '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
}

function normalizeLossType(raw) {
  const value = text(raw).replace(/\s+/g, '').replace(/／/g, '/')
  if (!value) return ''
  if (value.indexOf('语言') >= 0 || value.indexOf('表达') >= 0) return LOSS_TYPE.LANGUAGE
  if (value.indexOf('逻辑') >= 0 || value.indexOf('结构') >= 0) return LOSS_TYPE.LOGIC
  if (value.indexOf('格式') >= 0 || value.indexOf('文体') >= 0) return LOSS_TYPE.FORMAT
  if (value.indexOf('论点') >= 0) return LOSS_TYPE.ARGUMENT_MISSED
  if (value.indexOf('遗漏') >= 0 || value.indexOf('要点') >= 0) return LOSS_TYPE.KEY_MISSED
  return ''
}

function inferLossType(rule, ruleMeta, qType) {
  // 老师确认时对失分类型的显式标注优先于采分点元数据（老师可把同一采分点归入更合适的失分类型）
  const direct = normalizeLossType(
    (rule && rule.loss_type) || (ruleMeta && ruleMeta.loss_type)
  )
  if (direct) return direct

  const group = text((ruleMeta && ruleMeta.group) || (rule && rule.group))
  const tags = []
  if (ruleMeta && Array.isArray(ruleMeta.tags)) tags.push(...ruleMeta.tags)
  if (rule && Array.isArray(rule.tags)) tags.push(...rule.tags)
  const hay = [group].concat(tags).join(' ')
  if (hay.indexOf('语言') >= 0 || hay.indexOf('表达') >= 0) return LOSS_TYPE.LANGUAGE
  if (hay.indexOf('逻辑') >= 0 || hay.indexOf('结构') >= 0) return LOSS_TYPE.LOGIC
  if (hay.indexOf('格式') >= 0 || hay.indexOf('文体') >= 0) return LOSS_TYPE.FORMAT
  if (hay.indexOf('论点') >= 0) return LOSS_TYPE.ARGUMENT_MISSED
  if (qType === 'essay') return LOSS_TYPE.ARGUMENT_MISSED
  return LOSS_TYPE.KEY_MISSED
}

function questionTypeOf(item) {
  const q = isObject(item && item.question) ? item.question : {}
  const r = isObject(item && item.rubric) ? item.rubric : {}
  return text(q.question_type) || text(r.question_type)
}

function questionTypeLabel(qType) {
  return QUESTION_TYPE_LABELS[qType] || qType || '申论作答'
}

function questionRequirements(question) {
  if (!question) return ''
  if (Array.isArray(question.requirements)) {
    return question.requirements.map((item) => text(item)).filter(Boolean).join('；')
  }
  return text(question.requirements)
}

function rubricRuleMap(rubric) {
  const map = {}
  const rules = isObject(rubric) && Array.isArray(rubric.rules) ? rubric.rules : []
  rules.forEach((rule) => {
    if (!rule) return
    const code = text(rule.code)
    if (code) map[code] = rule
  })
  return map
}

function aiFindingMap(aiSnapshot) {
  const map = {}
  if (!isObject(aiSnapshot)) return map
  const findings = Array.isArray(aiSnapshot.findings) ? aiSnapshot.findings : []
  findings.forEach((f) => {
    if (!f) return
    const code = text(f.code)
    if (code) map[code] = f
  })
  return map
}

function inferPosition(answerText, quote) {
  const answer = String(answerText || '')
  const q = text(quote)
  if (!answer || !q) return ''
  const idx = answer.indexOf(q)
  if (idx < 0) return ''
  const before = answer.slice(0, idx)
  const lines = before.split(/\n+/).filter((line) => line.trim())
  if (lines.length >= 1) {
    const explicit = lines.length
    if (answer.indexOf('\n') >= 0 || /^\s*[（(]?[一二三四五六七八九十\d]+[）)、.．]/.test(answer)) {
      return `第${explicit}条`
    }
  }
  const sentences = before.split(/[。！？!?]+/).filter((s) => s.trim())
  if (sentences.length >= 1) return `第${sentences.length + 1}句`
  return ''
}

function toListText(raw) {
  if (Array.isArray(raw)) return raw.map((v) => text(v)).filter(Boolean).join('、')
  return text(raw)
}

/**
 * 学习档位：按区间上限归入该档（0–50 起步 / 51–60 夯实 / 61–70 稳步 / 71–80 突破 / 81–100 冲刺）。
 * 例如 60 → 夯实基础段、70 → 稳步提分段、74.5 → 突破进阶段；超过 100 记入最后一档。
 */
function stageForScore(totalScore) {
  const score = Number(totalScore) || 0
  if (score <= 50) return STAGE_BANDS[0]
  if (score <= 60) return STAGE_BANDS[1]
  if (score <= 70) return STAGE_BANDS[2]
  if (score <= 80) return STAGE_BANDS[3]
  return STAGE_BANDS[4]
}

function stageCheckboxLine(stage) {
  return STAGE_BANDS.map((band) => `${band.key === stage.key ? '☑' : '□'}${band.label}（${band.range}）`).join(' ')
}

function pipelineSelfCheck(lossType, qType) {
  const key = lossType === LOSS_TYPE.LANGUAGE && qType === 'essay'
    ? `${LOSS_TYPE.LANGUAGE}@essay`
    : lossType === LOSS_TYPE.LOGIC && qType === 'essay'
      ? `${LOSS_TYPE.LOGIC}@essay`
      : lossType
  const options = CHECK_OPTIONS[key] || CHECK_OPTIONS[lossType] || []
  return options.map((item) => `□${item}`).concat(['□其他：______']).join(' / ')
}

function buildLossAdvice(lossType, ruleMeta, keyNode, reason) {
  const configured = text(ruleMeta && ruleMeta.advice)
  if (configured) return configured
  const node = text(keyNode) || '核心要点'
  if (lossType === LOSS_TYPE.LANGUAGE) {
    return `应优化表述逻辑，提升语言精简度，围绕“${node}”提炼规范采分主题词，贴合申论概括书面表达要求。`
  }
  if (lossType === LOSS_TYPE.LOGIC) {
    return `应厘清核心概念边界，将“${node}”作为独立要点分条规范作答，保证每条要点主题单一清晰。`
  }
  if (lossType === LOSS_TYPE.FORMAT) {
    return '应严格按照题目要求的格式与文体规范作答，做到观点明确、结构完整、层次清晰。'
  }
  return '对照参考答案补齐该要点，遵循材料行文逻辑，分条规范呈现。'
}

function ensureAdvicePrefix(advice) {
  const t = text(advice)
  if (!t) return ''
  if (/^[①-⑳]?\s*作答优化方向[：:]/.test(t)) return t
  return '作答优化方向：' + t
}

function ensureNumbered(items) {
  return items.map((item, index) => {
    const t = text(item)
    if (!t) return ''
    if (/^[①-⑳]/.test(t)) return t
    return `${String.fromCharCode(0x2460 + (index % 20))}${t}`
  }).filter(Boolean)
}

function joinCheckboxOptions(row) {
  return row.selfCheckOptions.map((item) => `□${item}`).concat(['□其他：______']).join(' / ')
}

/**
 * 将老师确认后的逐条规则整理为报告条目（每条失分项/得分项单独一条，对应一个单元格）。
 */
function evaluateRules(item) {
  const question = isObject(item.question) ? item.question : {}
  const rubric = isObject(item.rubric) ? item.rubric : {}
  const submission = isObject(item.submission) ? item.submission : {}
  const review = isObject(item.review) ? item.review : {}
  const teacher = isObject(review.teacher_snapshot) ? review.teacher_snapshot : {}
  const qType = questionTypeOf(item)
  const rubricMap = rubricRuleMap(rubric)
  const aiMap = aiFindingMap(review.ai_snapshot)
  const answerText = text(submission.answer_text)
  const teacherRules = Array.isArray(teacher.rules) ? teacher.rules : []

  const evaluated = teacherRules.map((rule, index) => {
    if (!rule) return null
    const code = text(rule.code) || `rule-${index + 1}`
    const meta = rubricMap[code] || {}
    const aiFinding = aiMap[code] || {}
    const status =
      text(rule.status) ||
      (num(rule.score) > 0 ? 'appeared' : 'not_appeared')
    const maxScore = num(meta.max_score) !== null
      ? num(meta.max_score)
      : num(rule.max_score) !== undefined && num(rule.max_score) !== null
        ? num(rule.max_score)
        : num(aiFinding.max_score)
    const rawScore = num(rule.score)
    const awarded = rawScore !== null
      ? rawScore
      : status === 'appeared' && maxScore !== null
        ? maxScore
        : 0
    const max = maxScore !== null ? maxScore : Math.max(awarded, 0)
    const keyNode = text(rule.key_node) || text(meta.key_node) || text(meta.criterion) || text(rule.criterion) || code
    const quote = text(rule.quote) || text(meta.quote) || text(aiFinding.quote)
    const reason = text(rule.reason) || text(aiFinding.reason)
    const lossType = inferLossType(rule, meta, qType)
    const materialSource = text(rule.material_source) || text(meta.material_source)
    const isFullHit = status === 'appeared' && awarded >= max - 1e-6 && (max > 0 || awarded > 0)
    const isPartial = status === 'partial' || (!isFullHit && awarded > 0)
    const isLoss = !isFullHit
    return {
      code,
      status,
      action: text(rule.action),
      maxScore: max,
      awarded: round2(awarded),
      isFullHit: isFullHit && !isLoss,
      isPartial,
      isLoss,
      lossType,
      keyNode,
      quote,
      reason,
      materialSource,
      ruleMeta: meta,
      sourceQuote: quote,
      answerText,
      positionHint: inferPosition(answerText, quote)
    }
  }).filter(Boolean)

  return {
    answerText,
    qType,
    evaluated,
    hits: evaluated.filter((rule) => rule.isFullHit),
    partials: evaluated.filter((rule) => rule.isPartial && rule.isLoss),
    losses: evaluated.filter((rule) => rule.isLoss)
  }
}

function buildLossContent(rule, qType) {
  const meta = rule.ruleMeta || {}
  const configured = text(meta.loss_content) || text(meta.loss_content_template)
  const node = rule.keyNode || '核心要点'
  const quote = rule.quote && rule.answerText && rule.answerText.indexOf(rule.quote) >= 0
    ? rule.quote
    : ''
  const pos = rule.positionHint ? `您的答案${rule.positionHint}中` : '您的答案中'

  if (rule.lossType === LOSS_TYPE.KEY_MISSED) {
    // 要点遗漏：失分具体内容列直接描述遗漏的关键节点（不写材料出处）
    const base = node
    if (rule.isPartial) return `${base}（仅部分涉及，按酌情分计）`
    return base
  }
  if (rule.lossType === LOSS_TYPE.ARGUMENT_MISSED) {
    // 论点遗漏：存在问题列描述缺失的分论点维度（有老师确认理由时直接用其客观描述）
    const base = configured || rule.reason || `文章缺少“${node}”这一重要分论点维度`
    if (rule.isPartial) return `${base}（仅部分涉及，论证不完整）`
    return base
  }
  if (rule.lossType === LOSS_TYPE.LANGUAGE) {
    if (configured) return configured
    const subject = quote ? `${pos}“${quote}”` : `${pos}“${node}”`
    const why = rule.reason || '语言表述不够规范，概括性不足，缺少规范前置主题词'
    return `${subject}${why.replace(/[。；;]+$/, '')}。`
  }
  if (rule.lossType === LOSS_TYPE.LOGIC) {
    if (configured) return configured
    const subject = quote ? `${pos}“${quote}”` : `${pos}“${node}”`
    const why = rule.reason || '要点边界不清，未单独分条作答，层次不够清晰'
    return `${subject}${why.replace(/[。；;]+$/, '')}。`
  }
  if (rule.lossType === LOSS_TYPE.FORMAT) {
    return configured || rule.reason || text(meta.negative_example) || '格式 / 文体不符合题目要求，段落与结构安排需规范。'
  }
  return configured || node
}

function buildMaterialAnalysis(rule) {
  const meta = rule.ruleMeta || {}
  if (rule.lossType === LOSS_TYPE.KEY_MISSED || rule.lossType === LOSS_TYPE.ARGUMENT_MISSED) {
    return rule.materialSource || '对应给定资料'
  }
  const advice = buildLossAdvice(rule.lossType, meta, rule.keyNode, rule.reason)
  return ensureAdvicePrefix(advice)
}

function buildQuestionLossRows(evaluated) {
  const lossOrder = [LOSS_TYPE.KEY_MISSED, LOSS_TYPE.ARGUMENT_MISSED, LOSS_TYPE.LANGUAGE, LOSS_TYPE.FORMAT, LOSS_TYPE.LOGIC]
  const present = []
  evaluated.forEach((rule) => {
    if (present.indexOf(rule.lossType) === -1) present.push(rule.lossType)
  })
  present.sort((a, b) => lossOrder.indexOf(a) - lossOrder.indexOf(b))
  const seqOf = {}
  present.forEach((type, index) => {
    seqOf[type] = index + 1
  })
  return evaluated.map((rule) => ({
    seq: seqOf[rule.lossType] || 1,
    lossType: rule.lossType,
    lossContent: buildLossContent(rule, rule.qType),
    materialAnalysis: buildMaterialAnalysis(rule),
    reason: rule.reason || '',
    keyNode: rule.keyNode,
    code: rule.code,
    isPartial: rule.isPartial,
    awarded: rule.awarded,
    maxScore: rule.maxScore,
    quote: rule.quote,
    selfCheckOptions: (CHECK_OPTIONS[
      rule.lossType === LOSS_TYPE.LANGUAGE && rule.qType === 'essay'
        ? `${LOSS_TYPE.LANGUAGE}@essay`
        : rule.lossType === LOSS_TYPE.LOGIC && rule.qType === 'essay'
          ? `${LOSS_TYPE.LOGIC}@essay`
          : rule.lossType
    ] || CHECK_OPTIONS[rule.lossType] || []).slice()
  }))
}

function buildStrengths(evaluated, answerText, qType) {
  const hits = evaluated.filter((rule) => rule.isFullHit)
  const hitNodes = []
  hits.forEach((rule) => {
    if (rule.keyNode && hitNodes.indexOf(rule.keyNode) === -1) hitNodes.push(rule.keyNode)
  })
  const items = []
  if (hitNodes.length) {
    items.push(`能够抓住${hitNodes.slice(0, 3).map((n) => `“${n}”`).join('、')}等${hits.length}个核心采分点`)
  } else if (answerText) {
    items.push('已完成本题作答，能够围绕题目主题展开，具备进一步提取要点的意识')
  } else {
    items.push('已按题目要求提交作答，为后续要点梳理提供基础')
  }
  const answer = String(answerText || '')
  if (/^\s*[（(]?[一二三四五六七八九十\d]+[）)、.．]/m.test(answer) || answer.split(/\n+/).filter((x) => x.trim()).length >= 2) {
    items.push('作答有分条 / 分段意识，整体条理较清晰')
  } else if (hits.length > 0) {
    items.push('作答方向与材料核心一致，能贴合设问组织要点')
  } else {
    items.push('作答已围绕材料方向展开，具备继续完善的基础')
  }
  return ensureNumbered(items).join('')
}

function buildLossSummary(lossRows) {
  if (!lossRows.length) return '本题未发现明显失分项，建议保持当前作答状态。'
  const byType = {}
  lossRows.forEach((row) => {
    if (!byType[row.lossType]) byType[row.lossType] = []
    byType[row.lossType].push(row)
  })
  const parts = []
  if (byType[LOSS_TYPE.KEY_MISSED] || byType[LOSS_TYPE.ARGUMENT_MISSED]) {
    const nodes = (byType[LOSS_TYPE.KEY_MISSED] || []).concat(byType[LOSS_TYPE.ARGUMENT_MISSED] || [])
      .map((row) => row.keyNode)
      .filter(Boolean)
      .filter((node, i, arr) => arr.indexOf(node) === i)
    if (nodes.length) parts.push(`未完整命中${nodes.slice(0, 3).map((n) => `“${n}”`).join('、')}等要点`)
  }
  if (byType[LOSS_TYPE.LANGUAGE]) parts.push('部分表述概括性、规范性可进一步提升')
  if (byType[LOSS_TYPE.LOGIC]) parts.push('个别要点边界与分层结构需进一步厘清')
  if (byType[LOSS_TYPE.FORMAT]) parts.push('格式 / 文体需更贴合题目要求')
  return parts.join('；') + '。'
}

function buildQuestionReport(item, index, totalQuestions) {
  const question = isObject(item.question) ? item.question : {}
  const submission = isObject(item.submission) ? item.submission : {}
  const review = isObject(item.review) ? item.review : {}
  const teacher = isObject(review.teacher_snapshot) ? review.teacher_snapshot : {}
  const qType = questionTypeOf(item)
  const cnNo = cnFromQuestionNo(question.question_no, index)
  const evaluation = evaluateRules(item)
  const evaluated = evaluation.evaluated
  if (evaluated.length === 0) {
    return {
      index,
      noLabel: `题目${cnNo}`,
      cnNo,
      qType,
      typeLabel: questionTypeLabel(qType),
      title: text(question.title) || questionTypeLabel(qType),
      score: 0,
      maxScore: num(question.total_score) || 0,
      scoreRate: 0,
      strengths: '暂无可确认的采分点结果。',
      lossSummary: '老师尚未确认采分点或采分点为空。',
      lossRows: [],
      columns: buildColumns(qType),
      annotations: [],
      highlights: '暂无可确认的亮点。',
      suggestions: '请老师核对采分点与作答后重新确认。',
      answerText: evaluation.answerText,
      pages: Array.isArray(item.pages) ? item.pages : [],
      stemText: text(question.stem),
      requirements: questionRequirements(question),
      referenceAnswer: text(question.reference_answer) || text(item.rubric && item.rubric.reference_answer) || '',
      valid: false
    }
  }

  const teacherMax = num(teacher.max_score)
  const submissionMax = num(submission.max_score)
  const questionMax = num(question.total_score)
  const rubricMax = num(item.rubric && item.rubric.total_score)
  const maxScore = teacherMax !== null
    ? teacherMax
    : submissionMax !== null
      ? submissionMax
      : questionMax !== null
        ? questionMax
        : rubricMax !== null
          ? rubricMax
          : evaluated.reduce((sum, r) => sum + (Number(r.maxScore) || 0), 0)

  const computedScore = round3(evaluated.reduce((sum, r) => sum + (Number(r.awarded) || 0), 0))
  const storedFinal = num(review.final_score) !== null ? num(review.final_score) : num(teacher.final_score)
  const score = storedFinal !== null ? round3(Math.min(storedFinal, maxScore || storedFinal)) : computedScore
  const lossRows = buildQuestionLossRows(evaluated).map((row) => ({
    ...row,
    selfCheck: row.selfCheckOptions.map((x) => `□${x}`).concat(['□其他：______']).join(' / ')
  }))
  const strengths = buildStrengths(evaluated, evaluation.answerText, qType)
  const lossSummary = buildLossSummary(lossRows)

  const annotations = evaluated
    .filter((rule) => rule.awarded > 0 || rule.isFullHit || rule.isPartial)
    .map((rule) => ({
      code: rule.code,
      label: `【${rule.keyNode || rule.code}：${formatScore(rule.awarded)} 分】`,
      text: rule.isPartial
        ? `采到“${rule.keyNode}”部分要点，酌情给分（满分 ${formatScore(rule.maxScore)} 分）。`
        : `采到“${rule.keyNode}”等得分点。`,
      quote: rule.quote
    }))

  const suggestions = []
  lossRows.forEach((row) => {
    if (row.lossType === LOSS_TYPE.KEY_MISSED || row.lossType === LOSS_TYPE.ARGUMENT_MISSED) {
      suggestions.push(`补足“${row.keyNode}”等要点`)
    } else if (row.lossType === LOSS_TYPE.LANGUAGE) {
      suggestions.push(`优化“${row.keyNode}”等表述，提升语言精简度`)
    } else if (row.lossType === LOSS_TYPE.LOGIC) {
      suggestions.push(`厘清“${row.keyNode}”要点边界，分条规范作答`)
    } else {
      suggestions.push('规范格式 / 文体，做到观点明确、结构完整')
    }
  })
  const uniqueSuggestions = suggestions.filter((item, i, arr) => arr.indexOf(item) === i).slice(0, 4)
  if (!uniqueSuggestions.length) uniqueSuggestions.push('保持当前作答状态，注意核对字数与题目要求')
  else uniqueSuggestions.push('对照参考答案核对要点表述，保持卷面整洁')

  return {
    index,
    noLabel: `题目${cnNo}`,
    cnNo,
    qType,
    typeLabel: questionTypeLabel(qType),
    title: text(question.title) || questionTypeLabel(qType),
    score: round3(score),
    maxScore: round2(maxScore),
    scoreRate: maxScore > 0 ? Math.round((score / maxScore) * 1000) / 10 : 0,
    strengths,
    lossSummary,
    lossRows,
    columns: buildColumns(qType),
    annotations,
    highlights: strengths,
    suggestions: ensureNumbered(uniqueSuggestions).join(' '),
    answerText: evaluation.answerText,
    pages: Array.isArray(item.pages) ? item.pages.filter((p) => p && typeof p === 'object') : [],
    stemText: text(question.stem),
    requirements: questionRequirements(question),
    referenceAnswer: text(question.reference_answer) || text(item.rubric && item.rubric.reference_answer) || '',
    valid: true,
    totalQuestions
  }
}

function buildColumns(qType) {
  if (qType === 'essay') {
    return [
      { key: 'seq', title: '序号' },
      { key: 'lossType', title: '失分项类型' },
      { key: 'lossContent', title: '存在问题' },
      { key: 'materialAnalysis', title: '改进建议' },
      { key: 'selfCheck', title: '失分原因自查（可勾选）' }
    ]
  }
  return [
    { key: 'seq', title: '序号' },
    { key: 'lossType', title: '失分项类型' },
    { key: 'lossContent', title: '失分具体内容' },
    { key: 'materialAnalysis', title: '材料出处/对应解析' },
    { key: 'selfCheck', title: '失分原因自查（可勾选）' }
  ]
}

function buildDiagnosis(questionReports) {
  const buckets = {}
  questionReports.forEach((q) => {
    if (!q.lossRows || !q.lossRows.length) return
    q.lossRows.forEach((row) => {
      const category = COMPETENCY_CATEGORY[row.lossType] || '要点获取'
      if (!buckets[category]) buckets[category] = { category, lost: 0, questions: [], rows: [] }
      const bucket = buckets[category]
      const lost = Math.max(0, (Number(row.maxScore) || 0) - (Number(row.awarded) || 0))
      bucket.lost += lost
      if (bucket.questions.map((v) => v.cnNo).indexOf(q.cnNo) === -1) bucket.questions.push({ index: q.index, cnNo: q.cnNo })
      bucket.rows.push({ ...row, questionNo: q.noLabel, qType: q.qType, questionIndex: q.index })
    })
  })
  const rows = Object.values(buckets)
  const totalLost = rows.reduce((sum, r) => sum + r.lost, 0)
  rows.forEach((row) => {
    const share = totalLost > 0 ? row.lost / totalLost : 0
    row.risk = row.lost >= 15 || (rows.length > 1 && share >= 0.4) || (row.questions.length >= 3 && row.lost >= 5)
      ? '⭐⭐⭐'
      : row.lost >= 6 || (rows.length > 1 && share >= 0.2)
        ? '⭐⭐'
        : '⭐'
    row.riskLabel = row.risk === '⭐⭐⭐' ? '高风险' : row.risk === '⭐⭐' ? '中风险' : '轻微风险'
    const descriptions = []
    row.rows.forEach((item) => {
      if (row.category === '要点获取') {
        const node = item.keyNode || item.lossContent
        descriptions.push(item.lossType === LOSS_TYPE.ARGUMENT_MISSED ? `分论点/论据“${node}”缺失或展开不足` : `漏答或未完整写出“${node}”`)
      } else if (row.category === '语言表达') {
        descriptions.push(`“${item.keyNode}”等表述概括性、规范性不足`)
      } else if (row.category === '逻辑结构') {
        descriptions.push(`“${item.keyNode}”等要点边界与分层不清`)
      } else {
        descriptions.push('格式 / 文体与题目要求不匹配')
      }
    })
    row.description = descriptions.filter((d, i, arr) => arr.indexOf(d) === i).slice(0, 3).join('；')
    row.questionsText = row.questions.slice().sort((a, b) => a.index - b.index).map((q) => `第${q.cnNo}题`).join('、')
  })
  rows.sort((a, b) => {
    const rank = (r) => (r === '⭐⭐⭐' ? 3 : r === '⭐⭐' ? 2 : 1)
    const ra = rank(a.risk)
    const rb = rank(b.risk)
    if (ra !== rb) return rb - ra
    return b.lost - a.lost
  })
  return {
    rows: rows.map((row) => ({
      risk: row.risk,
      riskLabel: row.riskLabel,
      category: row.category,
      description: row.description,
      questionsText: row.questionsText,
      lost: round2(row.lost)
    })),
    coreSummary: buildCoreSummary(questionReports, rows)
  }
}

function buildCoreSummary(questionReports, diagnosisRows) {
  const hitNodes = []
  questionReports.forEach((q) => {
    q.lossRows.forEach(() => {})
  })
  questionReports.forEach((q) => {
    // 从亮点文本里提取已命中要点，避免再判一次分
    const match = /能够抓住(.+?)等/.exec(q.strengths || '')
    if (match) {
      const nodes = match[1].match(/“[^”]+”/g) || []
      nodes.forEach((n) => {
        const value = n.slice(1, -1)
        if (hitNodes.indexOf(value) === -1) hitNodes.push(value)
      })
    }
  })
  const positive = hitNodes.length
    ? `能够抓住${hitNodes.slice(0, 3).map((n) => `“${n}”`).join('、')}等核心要点，具备一定要点意识与作答基础。`
    : '已完成整卷作答，能够围绕题目主题展开，具备继续打磨的基础。'
  if (!diagnosisRows.length) {
    return `${positive}本次暂未发现明显共性短板，建议保持当前作答状态，继续打磨细节。`
  }
  const priority = diagnosisRows.slice(0, 2)
  return `${positive}核心短板集中在${priority.map((r) => `【${r.category}】${r.description}`).join('；')}，建议按改进任务清单逐项突破。`
}

function buildTasks(questionReports, diagnosisRows) {
  const rows = []
  diagnosisRows.forEach((row) => {
    const tier = row.risk === '⭐⭐⭐' ? 'urgent' : row.risk === '⭐⭐' ? 'train' : 'review'
    const priority = tier === 'urgent'
      ? '紧急修正（优先做高风险问题）'
      : tier === 'train'
        ? '强化训练（中风险问题）'
        : '复盘回看（习惯类问题）'
    const firstQuestion = questionReports.find((q) => row.questionsText.indexOf(`第${q.cnNo}题`) >= 0) || questionReports[0]
    const qType = firstQuestion ? firstQuestion.qType : ''
    const courseMap = qType === 'essay' ? TASK_COURSE_ESSAY : TASK_COURSE
    const subjectLoss = row.category === '要点获取' ? LOSS_TYPE.KEY_MISSED
      : row.category === '语言表达' ? LOSS_TYPE.LANGUAGE
        : row.category === '文体格式' ? LOSS_TYPE.FORMAT
          : LOSS_TYPE.LOGIC
    const course = courseMap[subjectLoss] || TASK_COURSE[subjectLoss] || '本套试卷解析课'
    const shortIssue = `${row.category}：${row.description.split('；')[0]}`
    let action
    if (row.category === '逻辑结构') {
      action = tier === 'urgent'
        ? '重做对应题目，吃透题型核心作答要求，厘清要点边界并分条规范作答'
        : '专项训练题型核心逻辑，纠正答题误区，强化要点分层与说理链条'
    } else if (row.category === '语言表达') {
      action = '积累规范表达，强化书面语言转化练习，压缩冗余口语表述'
    } else if (row.category === '文体格式') {
      action = '重做对应题目，对照参考答案梳理文体格式与结构框架'
    } else {
      action = '训练多案例材料扫读找点，提升隐性要点与细碎采分点识别能力'
    }
    rows.push({
      priority,
      tier,
      course,
      task: `针对【${shortIssue}】问题：${action}`
    })
  })
  TASK_REVIEW_FIXED.forEach((fixed) => rows.push({ ...fixed }))
  return {
    intro: '改进任务严格匹配上方【个性化诊断分析】里面梳理出来的问题；优先处理高风险问题。',
    rows: rows.map((row) => ({ ...row, check: '□' })),
    preview: `💡学习预期：${LEARNING_PREVIEW}`
  }
}

function buildOverall(meta, questionReports, diagnosis) {
  const { totalScore, totalMax, stage, studentName } = meta
  const hitNodes = []
  const gaps = []
  questionReports.forEach((q) => {
    const m = /能够抓住(.+?)等/.exec(q.strengths || '')
    if (m) {
      ;(m[1].match(/“[^”]+”/g) || []).forEach((s) => {
        const v = s.slice(1, -1)
        if (hitNodes.indexOf(v) === -1) hitNodes.push(v)
      })
    }
    q.lossRows.forEach((row) => {
      if ((row.lossType === LOSS_TYPE.KEY_MISSED || row.lossType === LOSS_TYPE.ARGUMENT_MISSED) && row.keyNode) {
        const piece = `“${row.keyNode}”等要点遗漏`
        if (gaps.indexOf(piece) === -1 && gaps.length < 2) gaps.push(piece)
      }
    })
  })
  if (!gaps.length) {
    diagnosis.rows.slice(0, 2).forEach((row) => {
      if (gaps.length < 2) gaps.push(`${row.category}方面仍有提升空间`)
    })
  }
  if (!gaps.length) gaps.push('个别表述仍需打磨')
  const strengthText = hitNodes.length
    ? `能够抓住${hitNodes.slice(0, 4).map((n) => `“${n}”`).join('、')}等核心采分点，整体作答方向明确`
    : '已按要求完成整卷作答，能够围绕题目主题展开，具备一定要点意识'
  const gapText = gaps.join('、')
  const comment = `亲爱的考生${studentName || '同学'}，您好！本次试卷作答您的总分是 ${formatScore(totalScore)}。您的优点是${strengthText}，但同时也存在${gapText}等不足。继续努力哦～加油！`
  return { strengthsText: strengthText, gapsText: gapText, comment }
}

function escapeMdCell(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/\|/g, '\\|')
    .replace(/\r?\n+/g, '<br>')
}

function mdTable(headers, rows) {
  const lines = []
  lines.push('| ' + headers.map(escapeMdCell).join(' | ') + ' |')
  lines.push('| ' + headers.map(() => '---').join(' | ') + ' |')
  rows.forEach((row) => {
    lines.push('| ' + row.map(escapeMdCell).join(' | ') + ' |')
  })
  return lines.join('\n')
}

function lossTableRows(question) {
  if (!question.lossRows.length) {
    return [['—', '—', '本题未发现明显失分项', '—', '—']]
  }
  return question.lossRows.map((row) => [
    String(row.seq),
    row.lossType,
    row.lossContent,
    row.materialAnalysis,
    row.selfCheck
  ])
}

function renderAbilityMarkdown(report) {
  const { meta, summary, ability, analysis } = report
  const lines = []
  lines.push(`# ${meta.paperTitle || '公考摸底卷'}｜考生作答诊断报告`)
  lines.push('')
  lines.push('## 一、总体评分与概述')
  lines.push('')
  lines.push(mdTable(['项目', '内容'], [
    ['试卷名称', meta.paperTitle || '—'],
    ['考生姓名', meta.studentName || '—'],
    ['作答时长', meta.duration || '待考生反馈｜参考时限：以试卷要求为准'],
    ['试卷总分', `${formatScore(summary.totalScore)}/${formatScore(summary.totalMax)} 分`],
    ['学习阶段', stageCheckboxLine(meta.stage)]
  ]))
  lines.push('')
  lines.push('>【此处插入WPS可编辑五边形雷达图】')
  lines.push('')
  lines.push('考生能力雷达图（各题型得分率对应能力维度）：' + summary.questionScores
    .map((q) => `${q.shortLabel} ${formatScore(q.score)}/${formatScore(q.max)}（${q.scoreRate}%）`)
    .join('、'))
  lines.push('')
  lines.push('**总评：**')
  lines.push('')
  lines.push(`► ${analysis.overall.comment}`)
  lines.push('')
  lines.push('## 二、分题型作答诊断')
  lines.push('')
  lines.push('**● 使用说明：**')
  lines.push('')
  lines.push('针对每个题目的作答情况详细剖析优点和问题，重点聚焦失分项，考生可对照表格自查失分原因。')
  lines.push('')
  lines.push('**× 失分项类型说明：**')
  lines.push('')
  FOUR_LOSS_EXPLANATIONS.forEach((line) => lines.push(`► ${line}`))
  lines.push('')
  ability.questions.forEach((q) => {
    lines.push(`### ${q.noLabel}：${q.typeLabel}（得分：${formatScore(q.score)} 分 / 总分：${formatScore(q.maxScore)} 分）`)
    lines.push('')
    lines.push(`√ 您的优点：${q.strengths}`)
    lines.push('')
    lines.push(`× 失分项汇总：${q.lossSummary}`)
    lines.push('')
    lines.push(mdTable(q.columns.map((c) => c.title), lossTableRows(q)))
    lines.push('')
  })
  lines.push('## 三、个性化诊断分析')
  lines.push('')
  lines.push('**风险星级说明：**')
  lines.push('')
  lines.push('► ⭐⭐⭐ 高风险（重点攻坚，会限制得分上限）；')
  lines.push('► ⭐⭐ 中风险（明显待提升，会造成部分失分）；')
  lines.push('► ⭐ 轻微风险（细小瑕疵，少量扣分）。')
  lines.push('')
  lines.push('**你的答题高频共性问题汇总**（由上面分题型失分项归纳得出）')
  lines.push('')
  lines.push(mdTable(['风险星级', '问题类别', '具体问题描述', '涉及哪些题目'], ability.diagnosis.rows.length
    ? ability.diagnosis.rows.map((row) => [row.risk, row.category, row.description, row.questionsText])
    : [['—', '—', '本次暂未发现明显共性问题', '—']]))
  lines.push('')
  lines.push(`√ 核心短板小结：${ability.diagnosis.coreSummary}`)
  lines.push('')
  lines.push('## 四、靶向改进任务清单')
  lines.push('')
  lines.push(ability.tasks.intro)
  lines.push('')
  lines.push(mdTable(['优先级', '任务内容（对应上面的共性问题）', '对应课程 / 考点手册', '完成'], ability.tasks.rows.map((row) => [
    row.priority,
    row.task,
    row.course,
    row.check
  ])))
  lines.push('')
  lines.push(ability.tasks.preview)
  lines.push('')
  return lines.join('\n')
}

function renderAnalysisMarkdown(report) {
  const { meta, analysis } = report
  const lines = []
  lines.push('申论批改分析报告')
  lines.push('')
  lines.push(`套卷：${meta.paperTitle || '—'}　姓名：${meta.studentName || '—'}`)
  lines.push('')
  lines.push('【本卷得分】')
  lines.push('')
  lines.push(`共计${formatScore(analysis.totalScore)}分`)
  lines.push('')
  lines.push(mdTable(
    ['', ...analysis.details.map((d) => `第${d.cnNo}题`)],
    [['得分', ...analysis.details.map((d) => formatScore(d.score))]]
  ))
  lines.push('')
  lines.push('一、【整体批改建议】')
  lines.push('')
  analysis.overallSuggestions.forEach((item, index) => {
    lines.push(`${index + 1}. ${item}`)
  })
  lines.push('')
  lines.push('二、【批改详情】')
  lines.push('')
  analysis.details.forEach((detail) => {
    lines.push(`### 题目${detail.cnNo}：${detail.typeLabel}`)
    lines.push('')
    lines.push(detail.stemText || '（题目正文未录入）')
    if (detail.requirements) {
      lines.push('')
      lines.push(`要求：${detail.requirements}`)
    }
    lines.push('')
    lines.push('同学作答：')
    lines.push('')
    lines.push(detail.studentAnswer || '（未提交作答文本）')
    if (detail.pages.length) {
      lines.push('')
      lines.push(`作答图片：共 ${detail.pages.length} 页（${detail.pages.map((p) => `第${p.page_no || '?'}页`).join('、')}）`)
    }
    lines.push('')
    lines.push(`【题目${detail.cnNo}：参考答案】`)
    lines.push('')
    lines.push(detail.referenceAnswer || '（参考答案未录入）')
    lines.push('')
    lines.push('批注：')
    lines.push('')
    if (detail.annotations.length) {
      detail.annotations.forEach((a, idx) => {
        lines.push(`${idx + 1}. 批注：${a.label}${a.text}`)
      })
    } else {
      lines.push('（无命中采分点批注）')
    }
    lines.push('')
    lines.push(`亮点：${detail.highlights}`)
    lines.push('')
    lines.push(`建议：${detail.suggestions}`)
    lines.push('')
    lines.push('【总结】')
    lines.push('')
    lines.push(`本题得分 ${formatScore(detail.score)} / ${formatScore(detail.maxScore)}。${detail.lossSummary}`)
    lines.push('')
  })
  return lines.join('\n')
}

function buildAnalysisOverallSuggestions(questionReports) {
  return questionReports.map((q) => {
    const scoreText = `得分 ${formatScore(q.score)}/${formatScore(q.maxScore)}`
    const strengths = q.strengths || '已围绕题目作答'
    const gaps = q.lossRows.length ? q.lossSummary : '未见明显失分项'
    return `${q.noLabel}（${q.typeLabel}，${scoreText}）：${strengths}；不足：${gaps}`
  })
}

/**
 * 主入口：从 report.paper.get 返回的数据包生成两份标准化报告。
 * 若数据包未就绪（缺提交或老师未确认），ready=false 并列出 missing。
 */
export function buildPaperReports(bundle) {
  const safeBundle = isObject(bundle) ? bundle : {}
  const rawQuestions = Array.isArray(safeBundle.questions) ? safeBundle.questions : []
  const missing = Array.isArray(safeBundle.missing) ? safeBundle.missing.slice() : []
  const ready = safeBundle.ready === true && missing.length === 0 &&
    rawQuestions.length > 0 &&
    rawQuestions.every((item) => isObject(item) && isObject(item.review) &&
      isObject(item.review.teacher_snapshot) &&
      Array.isArray(item.review.teacher_snapshot.rules) &&
      item.review.teacher_snapshot.rules.length > 0)

  const student = isObject(safeBundle.student) ? safeBundle.student : {}
  const paper = isObject(safeBundle.paper) ? safeBundle.paper : {}
  const questionReports = rawQuestions.map((item, index) => buildQuestionReport(item, index, rawQuestions.length))
  const totalScore = round3(questionReports.reduce((sum, q) => sum + (Number(q.score) || 0), 0))
  const totalMax = round3(questionReports.reduce((sum, q) => sum + (Number(q.maxScore) || 0), 0))
  const stage = stageForScore(totalScore)
  const meta = {
    templateVersion: REPORT_TEMPLATE_VERSION,
    paperTitle: text(paper.title) || text(paper.paper_id) || '公考摸底卷',
    studentName: text(student.name) || '同学',
    studentNo: text(student.student_no),
    className: text(student.class_name),
    duration: text(bundle && bundle.duration) || '',
    totalScore,
    totalMax,
    stage,
    ready
  }
  const diagnosis = buildDiagnosis(questionReports)
  const overall = buildOverall(meta, questionReports, diagnosis)
  const tasks = buildTasks(questionReports, diagnosis.rows)
  const summary = {
    totalScore,
    totalMax,
    totalScoreRate: totalMax > 0 ? Math.round((totalScore / totalMax) * 1000) / 10 : 0,
    stage,
    questionScores: questionReports.map((q) => ({
      index: q.index,
      noLabel: q.noLabel,
      shortLabel: `第${q.cnNo}题`,
      typeLabel: q.typeLabel,
      score: q.score,
      max: q.maxScore,
      scoreRate: q.scoreRate
    })),
    overallComment: overall.comment,
    strengthsText: overall.strengthsText,
    gapsText: overall.gapsText
  }
  const ability = {
    title: `${meta.paperTitle}｜考生作答诊断报告`,
    instructions: [],
    legend: FOUR_LOSS_EXPLANATIONS.slice(),
    overview: {
      paperTitle: meta.paperTitle,
      studentName: meta.studentName,
      duration: meta.duration,
      totalScore,
      totalMax,
      stage
    },
    radarPlaceholder: '此处插入 WPS 可编辑五边形雷达图',
    radarDimensions: summary.questionScores,
    questions: questionReports,
    diagnosis,
    tasks
  }
  const analysis = {
    title: '申论批改分析报告',
    paperTitle: meta.paperTitle,
    studentName: meta.studentName,
    totalScore,
    totalMax,
    scoreRows: questionReports.map((q) => ({ noLabel: q.shortLabel, score: q.score, max: q.maxScore })),
    overall: { comment: overall.comment },
    overallSuggestions: buildAnalysisOverallSuggestions(questionReports),
    details: questionReports.map((q) => ({
      index: q.index,
      noLabel: q.noLabel,
      cnNo: q.cnNo,
      typeLabel: q.typeLabel,
      questionTitle: q.title,
      stemText: q.stemText,
      requirements: q.requirements,
      score: q.score,
      maxScore: q.maxScore,
      studentAnswer: q.answerText,
      pages: q.pages,
      referenceAnswer: q.referenceAnswer,
      annotations: q.annotations,
      highlights: q.highlights,
      suggestions: q.suggestions,
      lossSummary: q.lossSummary
    }))
  }
  const report = {
    templateVersion: REPORT_TEMPLATE_VERSION,
    scope: text(safeBundle.scope) === 'question' ? 'question' : 'paper',
    ready,
    missing,
    meta,
    summary,
    ability,
    analysis,
    markdown: { ability: '', analysis: '' }
  }
  report.markdown.ability = renderAbilityMarkdown(report)
  report.markdown.analysis = renderAnalysisMarkdown(report)
  return report
}

export { stageForScore }

export const REPORT_HELPERS = Object.freeze({
  normalizeLossType,
  inferLossType,
  stageForScore,
  escapeMdCell,
  mdTable
})
