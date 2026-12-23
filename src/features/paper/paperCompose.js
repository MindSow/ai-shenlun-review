/**
 * 「直接输入题目与赋分要点」编辑器的纯逻辑（浏览器/Node 均可用）：
 * - editorFromComposed：AI 整理结果 → 可编辑草稿（数字转字符串、要求转多行文本）；
 * - validateComposeEditor：入库前的完整校验（与后端 rubric 校验同一套底线）；
 * - questionPayloadFromEditor / rubricInputFromEditor：组装入库需要的对象。
 *
 * 绝不自动推断分值：缺分值、要点合计与题目满分不闭合都会明确报错，
 * 由管理员在页面上修改（可增删要点、改分值）后再保存。
 */
import { buildAssignedRubric } from '../rubric/rubricTemplate.js'
import { QUESTION_TYPES, QUESTION_TYPE_LABEL } from '../../lib/constants.js'
import { normalizeRuleCode } from '../../lib/ruleCode.js'

const QUESTION_TYPE_VALUES = Object.values(QUESTION_TYPES)

function str(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function numberToInput(value) {
  if (value === null || value === undefined || value === '') return ''
  const n = Number(value)
  return Number.isFinite(n) ? String(n) : ''
}

function parsePositiveNumber(value) {
  const raw = String(value === null || value === undefined ? '' : value).trim()
  if (!raw) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : NaN
}

/** AI 整理后的结构 → 编辑器草稿 */
export function editorFromComposed(structured) {
  const data = structured && typeof structured === 'object' ? structured : {}
  const paperRaw = data.paper && typeof data.paper === 'object' ? data.paper : {}
  const questionsRaw = Array.isArray(data.questions) ? data.questions : []
  return {
    paper: {
      title: str(paperRaw.title).trim(),
      year: str(paperRaw.year).trim(),
      province: str(paperRaw.province).trim(),
      exam_type: str(paperRaw.exam_type).trim(),
      source: str(paperRaw.source).trim(),
      material_text: str(paperRaw.material_text).trim()
    },
    questions: questionsRaw.map((q, index) => {
      const item = q && typeof q === 'object' ? q : {}
      const rubricRaw = item.rubric && typeof item.rubric === 'object' ? item.rubric : {}
      const rulesRaw = Array.isArray(rubricRaw.rules) ? rubricRaw.rules : []
      const requirements = Array.isArray(item.requirements) ? item.requirements.map((r) => str(r)).filter(Boolean) : []
      return {
        question_no: str(item.question_no).trim() || 'Q' + (index + 1),
        title: str(item.title).trim(),
        question_type: QUESTION_TYPE_VALUES.includes(str(item.question_type).trim().toLowerCase())
          ? str(item.question_type).trim().toLowerCase()
          : 'summary',
        subtype: str(item.subtype).trim(),
        elements: Array.isArray(item.elements) ? item.elements.map((x) => str(x).trim()).filter(Boolean) : [],
        material_scope: str(item.material_scope).trim(),
        context: item.context && typeof item.context === 'object' ? item.context : {},
        total_score: numberToInput(item.total_score),
        word_limit: numberToInput(item.word_limit),
        stem: str(item.stem).trim(),
        requirements_text: requirements.join('\n'),
        reference_answer: str(item.reference_answer).trim(),
        intent_note: str(item.intent_note).trim(),
        rubric: {
          title: str(rubricRaw.title).trim(),
          rules: rulesRaw.map((r, rIndex) => {
            const rule = r && typeof r === 'object' ? r : {}
            return {
              code: str(rule.code).trim() || 'K' + (rIndex + 1),
              group: str(rule.group).trim() || '内容要点',
              point_no: str(rule.point_no).trim() || String(rIndex + 1),
              max_score: numberToInput(rule.max_score),
              criterion: str(rule.criterion).trim(),
              negative_example: str(rule.negative_example).trim(),
              tags_text: Array.isArray(rule.tags) ? rule.tags.map((t) => str(t).trim()).filter(Boolean).join('、') : '',
              note: str(rule.note).trim(),
              // AI 整理出来的要点先标「待核对」；管理员改过任一字后变「人工已改」
              ai_draft: true,
              human_edited: false
            }
          })
        }
      }
    }),
    notes: Array.isArray(data.notes) ? data.notes.map((n) => str(n).trim()).filter(Boolean) : []
  }
}

/** 编辑器里的空题目草稿 */
export function emptyComposeQuestion(index) {
  return {
    question_no: 'Q' + (index + 1),
    title: '',
    question_type: 'summary',
    subtype: '',
    elements: [],
    material_scope: '',
    context: {},
    total_score: '',
    word_limit: '',
    stem: '',
    requirements_text: '',
    reference_answer: '',
    intent_note: '',
    rubric: {
      title: '',
      rules: [
        {
          code: 'K1',
          group: '内容要点',
          point_no: '1',
          max_score: '',
          criterion: '',
          negative_example: '',
          tags_text: '',
          note: '',
          ai_draft: false,
          human_edited: false
        }
      ]
    }
  }
}

/** 编辑器里的空要点行 */
export function emptyComposeRule(question, index) {
  return {
    code: 'K' + (index + 1),
    group: '内容要点',
    point_no: String(index + 1),
    max_score: '',
    criterion: '',
    negative_example: '',
    tags_text: '',
    note: '',
    ai_draft: false,
    human_edited: false
  }
}

function questionRules(question) {
  return (question && question.rubric && Array.isArray(question.rubric.rules) ? question.rubric.rules : [])
}

function ruleSum(question) {
  let sum = 0
  for (const rule of questionRules(question)) {
    const n = parsePositiveNumber(rule.max_score)
    if (n !== null && Number.isFinite(n) && n > 0) sum += n
  }
  return Math.round(sum * 1000) / 1000
}

/**
 * 校验整份草稿（另存为「可入库」的规范对象）。
 * @returns {{ ok:boolean, errors:{code:string,message:string,questionIndex?:number,ruleIndex?:number}[], warnings:{message:string}[], questionSums:number[] }}
 */
export function validateComposeEditor(editor) {
  const errors = []
  const warnings = []
  const questionSums = []
  if (!editor || typeof editor !== 'object') {
    return { ok: false, errors: [{ code: 'EMPTY_EDITOR', message: '没有可保存的内容' }], warnings, questionSums }
  }
  const paper = editor.paper || {}
  const title = str(paper.title).trim()
  if (!title) {
    errors.push({ code: 'PAPER_TITLE_MISSING', message: '试卷标题不能为空：请在「试卷信息」里填写标题' })
  }

  const questions = Array.isArray(editor.questions) ? editor.questions : []
  if (!questions.length) {
    errors.push({ code: 'NO_QUESTIONS', message: '至少需要一道题目：请点「＋ 添加题目」或重新整理' })
  }

  questions.forEach((q, qIndex) => {
    const question = q || {}
    const qNo = str(question.question_no).trim() || 'Q' + (qIndex + 1)
    const label = `第 ${qIndex + 1} 题（${qNo}）`
    if (!str(question.question_no).trim()) {
      errors.push({ code: 'QUESTION_NO_MISSING', message: `${label} 缺少题号`, questionIndex: qIndex })
    }
    const qTitle = str(question.title).trim()
    if (!qTitle) {
      errors.push({ code: 'QUESTION_TITLE_MISSING', message: `${label} 缺少题目短标题`, questionIndex: qIndex })
    }
    const qType = str(question.question_type).trim()
    if (!QUESTION_TYPE_VALUES.includes(qType)) {
      errors.push({ code: 'QUESTION_TYPE_INVALID', message: `${label} 题型无效：请选择有效题型`, questionIndex: qIndex })
    }
    const totalScore = parsePositiveNumber(question.total_score)
    const totalScoreOk = totalScore !== null && Number.isFinite(totalScore) && totalScore > 0 && totalScore <= 150
    if (!totalScoreOk) {
      errors.push({
        code: 'QUESTION_SCORE_INVALID',
        message: `${label} 满分必须是 0–150 之间的正数（请填写原文写明的分值）`,
        questionIndex: qIndex
      })
    }
    const wordLimit = parsePositiveNumber(question.word_limit)
    if (wordLimit !== null && (!Number.isFinite(wordLimit) || wordLimit <= 0 || wordLimit > 50000)) {
      errors.push({
        code: 'WORD_LIMIT_INVALID',
        message: `${label} 字数上限必须是 1–50000 之间的数字，或留空`,
        questionIndex: qIndex
      })
    }
    const stem = str(question.stem).trim()
    if (!stem) {
      errors.push({ code: 'QUESTION_STEM_MISSING', message: `${label} 缺少题干`, questionIndex: qIndex })
    }
    if (qType === QUESTION_TYPES.ESSAY) {
      warnings.push({
        message: `${label} 是文章写作题：本系统按要点式「assign」计分（没有分档策略），请确认赋分要点覆盖立意/结构/论证等维度。`
      })
    }

    const rules = questionRules(question)
    if (!rules.length) {
      errors.push({ code: 'RUBRIC_EMPTY', message: `${label} 至少需要一条赋分要点`, questionIndex: qIndex })
    }
    const seenCodes = {}
    rules.forEach((r, rIndex) => {
      const rule = r || {}
      const code = str(rule.code).trim()
      const ruleLabel = `${label} 要点 ${code || rIndex + 1}`
      if (!code) {
        errors.push({ code: 'RULE_CODE_MISSING', message: `${ruleLabel} 缺少编号`, questionIndex: qIndex, ruleIndex: rIndex })
      } else if (seenCodes[normalizeRuleCode(code)]) {
        errors.push({ code: 'CODE_DUPLICATED', message: `${ruleLabel} 编号重复`, questionIndex: qIndex, ruleIndex: rIndex })
      }
      if (code) seenCodes[normalizeRuleCode(code)] = true
      const score = parsePositiveNumber(rule.max_score)
      if (score === null || !Number.isFinite(score) || score <= 0) {
        errors.push({
          code: 'RULE_SCORE_INVALID',
          message: `${ruleLabel} 分值无效：必须是大于 0 的数字（原文没给分值时请补填）`,
          questionIndex: qIndex,
          ruleIndex: rIndex
        })
      }
      if (!str(rule.criterion).trim()) {
        errors.push({ code: 'CRITERION_EMPTY', message: `${ruleLabel} 缺少判据（采分点内容）`, questionIndex: qIndex, ruleIndex: rIndex })
      }
      if (!str(rule.negative_example).trim()) {
        errors.push({
          code: 'NEGATIVE_EXAMPLE_EMPTY',
          message: `${ruleLabel} 缺少「不采分示例」（什么写法不给分）`,
          questionIndex: qIndex,
          ruleIndex: rIndex
        })
      }
    })

    const sum = ruleSum(question)
    questionSums.push(sum)
    if (totalScoreOk && rules.length && Math.abs(sum - totalScore) > 0.001) {
      errors.push({
        code: 'SCORE_NOT_CLOSED',
        message: `${label} 赋分要点合计 ${sum} 分，与题目满分 ${totalScore} 分不一致，请调整要点分值或题目满分`,
        questionIndex: qIndex
      })
    }
  })

  return { ok: errors.length === 0, errors, warnings, questionSums }
}

/** 编辑器草稿 → createPaper payload */
export function paperPayloadFromEditor(editor) {
  const paper = (editor && editor.paper) || {}
  return {
    title: str(paper.title).trim(),
    year: str(paper.year).trim(),
    province: str(paper.province).trim(),
    exam_type: str(paper.exam_type).trim(),
    source: str(paper.source).trim(),
    material_text: str(paper.material_text || '').trim()
  }
}

/** 编辑器草稿 → createQuestion payload（不带 rubric，绑定随后单独做） */
export function questionPayloadFromEditor(question) {
  const q = question || {}
  const requirements = str(q.requirements_text)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const wordLimit = parsePositiveNumber(q.word_limit)
  const totalScore = parsePositiveNumber(q.total_score)
  const wordLimitValue =
    wordLimit === null || !Number.isFinite(wordLimit) || wordLimit <= 0
      ? null
      : Math.floor(Math.min(wordLimit, 50000))
  return {
    question_no: str(q.question_no).trim(),
    title: str(q.title).trim(),
    question_type: str(q.question_type).trim(),
    subtype: str(q.subtype).trim(),
    elements: Array.isArray(q.elements) ? q.elements : [],
    material_scope: str(q.material_scope).trim(),
    context: q.context && typeof q.context === 'object' ? q.context : {},
    total_score: totalScore,
    word_limit: wordLimitValue,
    stem: str(q.stem).trim(),
    requirements: requirements,
    reference_answer: str(q.reference_answer).trim(),
    intent_note: str(q.intent_note).trim()
  }
}

/** 编辑器草稿 → buildAssignedRubric 输入（rubric_id 与 version 由调用方决定） */
export function rubricInputFromEditor(question, meta) {
  const q = question || {}
  const rules = questionRules(q).map((r, index) => ({
    code: str(r.code).trim() || 'K' + (index + 1),
    group: str(r.group).trim() || '内容要点',
    point_no: str(r.point_no).trim() || String(index + 1),
    max_score: parsePositiveNumber(r.max_score),
    criterion: str(r.criterion).trim(),
    negative_example: str(r.negative_example).trim(),
    tags: str(r.tags_text)
      .split(/[、,，;；\s]+/)
      .map((t) => t.trim())
      .filter(Boolean),
    note: str(r.note).trim()
  }))
  const totalScore = parsePositiveNumber(q.total_score)
  return {
    rubric: {
      rubric_id: str(meta && meta.rubric_id).trim(),
      version: Number(meta && meta.version),
      title: str((q.rubric && q.rubric.title) || '').trim() || str(q.title).trim() + '采分点',
      question_type: str(q.question_type).trim() || 'summary',
      total_score: totalScore
    },
    rules: rules
  }
}

/** 生成一份可入库的 rubric 文档（不通过时返回 violations，不编造） */
export function buildRubricFromComposeEditor(question, meta) {
  const prepared = buildAssignedRubric(rubricInputFromEditor(question, meta))
  return prepared
}

export const COMPOSE_SAMPLE_TEXT = [
  '2024 年山东省考申论 A 卷第 1 题',
  '题目：请根据“给定资料 1”，概括 F 市如何实现从“能办”到“方便办”“高效办”。（15 分）',
  '要求：全面、准确、有条理，不超过 250 字。',
  '',
  '赋分要点：',
  '1. 业务打包办：出现“打包办”或“一件事”整合做法（3 分）',
  '2. 数据共享主动办：出现“数据共享/数据比对”和“主动提醒/主动办理”（3 分）',
  '3. 流程压缩与一窗办理：出现压缩后的时限/份数和一个窗口（3 分）',
  '4. 平台制度支撑：出现平台或制度保障（3 分）',
  '5. 满意度评价反馈：出现好差评/反馈机制（3 分）'
].join('\n')

export { QUESTION_TYPE_LABEL }
