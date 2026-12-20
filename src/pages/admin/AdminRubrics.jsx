/**
 * 管理员 —— 采分点（Rubric）管理。
 *
 * 数据只经 listRubrics() / importRubric() 取得。
 * 导入器在 scripts/rubric/import.mjs，产出 rubric.json + 校验报告；页面也支持
 * 按题型模板生成两层采分点实例（模板通用规则 + 逐题内容要点），核对后经
 * rubric.import 入库并绑定题目；四项校验失败码统一取自 constants 的 VALIDATION_CODE。
 */
import { useCallback, useEffect, useState } from 'react'
import { Tabs } from 'antd'
import { Alert, Button, Card, Checkbox, Collapse, Descriptions, Input, Select, Table, Tag, Upload } from 'antd'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import { getRubric, importRubric, listQuestions, listRubrics, updateQuestion } from '../../lib/api.js'
/* 采分点库只展示数据库里实际入库的采分点 + 题型模板骨架，不再提供内置题目采分点。 */
import { QUESTION_TYPE_LABEL, VALIDATION_CODE } from '../../lib/constants.js'
import rubricTemplates from '../../data/rubricTemplates.json'
import TaxonomyReference from '../../components/TaxonomyReference.jsx'
import InfoTip from '../../components/InfoTip.jsx'
import { declaredVariableNames, instantiateTemplate } from '../../lib/rubricTemplate.js'
import tagRules from '../../../scripts/rubric/tag-rules.json'

const SUPPORTED_TEMPLATES = (rubricTemplates.templates || []).filter((t) => t.supported === true)

function contentGroupsOf(template) {
  return template && Array.isArray(template.groups)
    ? template.groups.filter((group) => group.layer === 'content')
    : []
}

function genericRulesOf(template) {
  return template && Array.isArray(template.generic_rules) ? template.generic_rules : []
}

function emptyBuilderFor(template) {
  const contentGroups = contentGroupsOf(template)
  const rows = []
  for (const group of contentGroups) {
    const need = Number.isInteger(group.min_rules) && group.min_rules > 0 ? group.min_rules : 0
    for (let i = 0; i < need; i += 1) {
      rows.push({
        code: `K${rows.length + 1}`,
        group: group.name,
        point_no: String(rows.length + 1),
        max_score: '',
        criterion: '',
        negative_example: '',
        tags: '必答点'
      })
    }
  }
  return {
    question_id: '',
    rubric_id: '',
    version: '1',
    title: '',
    total_score: '',
    variables: {},
    contentRules: rows,
    includeOptional: []
  }
}

function splitTags(text) {
  return String(text || '')
    .split(/[;；,，、\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

const VALIDATION_ITEMS = [
  {
    code: VALIDATION_CODE.SCORE_NOT_CLOSED,
    label: '分值未闭合',
    detail: '各采分点分值之和与题目满分不一致时触发；校验器拒绝入库。'
  },
  {
    code: VALIDATION_CODE.CODE_DUPLICATED,
    label: '采分点 code 重复',
    detail: '同一套 rubric 内 code 必须唯一，否则批注与报告无法稳定对齐。'
  },
  {
    code: VALIDATION_CODE.CRITERION_EMPTY,
    label: 'criterion 为空',
    detail: '采分点必须给出可判定的判定标准文本，空 criterion 直接判失败。'
  },
  {
    code: VALIDATION_CODE.TAG_CONFLICT,
    label: '标签冲突',
    detail: '同一采分点的互斥标签同时出现时触发，需要人工确认后重新导入。'
  }
]

function pickList(data, keys) {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (let i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]]
    }
  }
  return []
}

function readText(item, keys) {
  if (!item) return ''
  for (let i = 0; i < keys.length; i += 1) {
    const value = item[keys[i]]
    if (typeof value === 'string' && value) return value
    if (typeof value === 'number') return String(value)
  }
  return ''
}

function rawTime(value) {
  if (value && typeof value === 'object') {
    if (value.$date) return value.$date
    if (value.seconds) return value.seconds * 1000
    if (value.time) return value.time
  }
  return value
}

function formatTime(value) {
  const raw = rawTime(value)
  if (!raw) return '—'
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return String(raw)
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 从后端错误 detail 里尽量提取校验码；提不到就原样展示，不臆造。 */
function collectValidationCodes(error) {
  if (!error) return []
  const found = []
  const detail = error.detail
  if (Array.isArray(detail)) {
    detail.forEach((item) => {
      const code = typeof item === 'string' ? item : item && item.code
      if (typeof code === 'string' && code) found.push(code)
    })
  } else if (detail && typeof detail === 'object' && Array.isArray(detail.errors)) {
    detail.errors.forEach((item) => {
      const code = typeof item === 'string' ? item : item && item.code
      if (typeof code === 'string' && code) found.push(code)
    })
  }
  const direct = error.code
  const known = Object.keys(VALIDATION_CODE).map((key) => VALIDATION_CODE[key])
  if (typeof direct === 'string' && known.indexOf(direct) >= 0) found.push(direct)
  return found.filter((code, index) => found.indexOf(code) === index)
}

export default function AdminRubrics({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const [rubricsState, setRubricsState] = useState({ loading: false, error: null, items: [] })
  const [importText, setImportText] = useState('')
  const [fileError, setFileError] = useState(null)
  const [parseError, setParseError] = useState(null)
  const [importState, setImportState] = useState({ busy: false, error: null, result: null })

  // 两层模型：按题型模板创建采分点（模板展开通用规则 + 逐题内容要点 → 冻结实例）
  const [builderTemplateId, setBuilderTemplateId] = useState(
    SUPPORTED_TEMPLATES.length ? SUPPORTED_TEMPLATES[0].template_id : ''
  )
  const [builder, setBuilder] = useState(() => emptyBuilderFor(SUPPORTED_TEMPLATES[0] || null))
  const [builderBusy, setBuilderBusy] = useState(false)
  const [builderError, setBuilderError] = useState(null)
  const [builderResult, setBuilderResult] = useState(null)

  // 采分点管理分两块：可复用（题型模板） / 不可复用（逐题采分点，绑定到某道题）
  const routeQuestionId =
    route && route.params && route.params.questionId ? String(route.params.questionId) : ''
  const [tab, setTab] = useState(routeQuestionId ? 'nonreusable' : 'reusable')
  const [questionsState, setQuestionsState] = useState({ loading: false, error: null, items: [] })
  const [selectedQuestionId, setSelectedQuestionId] = useState(routeQuestionId)

  const selectedQuestion =
    questionsState.items.find((q) => String(q._id || q.id || '') === String(selectedQuestionId || '')) ||
    null

  const builderTemplate = SUPPORTED_TEMPLATES.find((t) => t.template_id === builderTemplateId) || null
  const contentGroups = contentGroupsOf(builderTemplate)
  const genericRules = genericRulesOf(builderTemplate)
  const variableNames = declaredVariableNames(builderTemplate)

  function switchTemplate(templateId) {
    const next = SUPPORTED_TEMPLATES.find((t) => t.template_id === templateId) || null
    setBuilderTemplateId(templateId)
    setBuilder(emptyBuilderFor(next))
    setBuilderError(null)
    setBuilderResult(null)
  }

  const load = useCallback(async () => {
    setRubricsState({ loading: true, error: null, items: [] })
    try {
      const data = await listRubrics({ limit: 200 })
      setRubricsState({
        loading: false,
        error: null,
        items: pickList(data, ['rubrics', 'items', 'list'])
      })
    } catch (error) {
      setRubricsState({ loading: false, error, items: [] })
    }
  }, [])

  const loadQuestions = useCallback(async () => {
    setQuestionsState({ loading: true, error: null, items: [] })
    try {
      const data = await listQuestions({ limit: 200 })
      setQuestionsState({
        loading: false,
        error: null,
        items: pickList(data, ['items', 'questions', 'list'])
      })
    } catch (error) {
      setQuestionsState({ loading: false, error, items: [] })
    }
  }, [])

  useEffect(() => {
    if (!signedIn) return
    load()
    loadQuestions()
  }, [signedIn, load, loadQuestions])

  // 从试卷某道题「导入采分点」进入：自动切到不可复用 tab 并预选该题
  useEffect(() => {
    if (!routeQuestionId) return
    setTab('nonreusable')
    setSelectedQuestionId(routeQuestionId)
  }, [routeQuestionId])

  // 当预选了题目且题目列表已加载，用它初始化表单（总分、题型、标题）
  useEffect(() => {
    if (!selectedQuestion) return
    if (String(builder.question_id || '') === String(selectedQuestion._id || selectedQuestion.id || '')) return
    prefillBuilderFromQuestion(selectedQuestion)
  }, [selectedQuestion])

  function templateForQuestionType(questionType) {
    // 找不到匹配题型就返回 null，绝不跨题型兜底（否则作文题会预填归纳概括模板并生成按点采分点）
    return SUPPORTED_TEMPLATES.find((template) => template.question_type === questionType) || null
  }

  function prefillBuilderFromQuestion(question) {
    if (!question) return
    const template = templateForQuestionType(question.question_type)
    if (!template) {
      // 该题型没有可用模板（如文章写作 essay 档位制尚未支持模板化）：清空表单并如实说明
      setBuilderTemplateId('')
      setBuilder(emptyBuilderFor(null))
      setBuilderError({
        code: 'TEMPLATE_UNSUPPORTED',
        message: `题型「${QUESTION_TYPE_LABEL[question.question_type] || question.question_type || '未知'}」暂无可用的题型模板，不能按模板生成采分点；请改用手工补录或导入 rubric.json。`
      })
      setBuilderResult(null)
      return
    }
    setBuilderTemplateId(template.template_id)
    const next = emptyBuilderFor(template)
    const qid = String(question._id || question.id || '')
    const existingVersion = Number(question.rubric_version) || 0
    next.question_id = qid
    next.total_score = question.total_score === undefined ? '' : String(question.total_score)
    next.title = String(question.title || '')
    next.version = String(existingVersion > 0 ? existingVersion + 1 : 1)
    next.rubric_id =
      String(question.rubric_id || '').trim() ||
      `RQ-${(question.paper_id || qid || 'Q').slice(0, 8)}-${String(question.question_no || qid.slice(0, 4)).replace(/[^\w-]/g, '')}`
    setBuilder(next)
    setBuilderError(null)
    setBuilderResult(null)
  }

  function handleSelectQuestion(questionId) {
    setSelectedQuestionId(questionId)
    setBuilderError(null)
    setBuilderResult(null)
    const question = questionsState.items.find((q) => String(q._id || q.id || '') === questionId)
    if (question) {
      // 强制重填（清掉旧 rubric_id 判断）
      setBuilder(emptyBuilderFor(templateForQuestionType(question.question_type)))
      prefillBuilderFromQuestion(question)
    }
  }

  function handleFile(event) {
    const file = event.target.files && event.target.files[0]
    if (!file) return
    setFileError(null)
    try {
      const reader = new FileReader()
      reader.onload = () => {
        setImportText(String(reader.result || ''))
        setParseError(null)
      }
      reader.onerror = () => {
        setFileError({ code: 'FILE_READ_FAILED', message: '本地文件读取失败，请改用粘贴 JSON。' })
      }
      reader.readAsText(file, 'utf-8')
    } catch (error) {
      setFileError({ code: 'FILE_READ_FAILED', message: '本地文件读取失败，请改用粘贴 JSON。' })
    }
    event.target.value = ''
  }

  async function handleImport(event) {
    event.preventDefault()
    setParseError(null)
    setImportState({ busy: true, error: null, result: null })

    const text = importText.trim()
    if (!text) {
      setImportState({
        busy: false,
        error: { code: 'EMPTY_INPUT', message: '请先粘贴 rubric.json 内容或选择文件。' },
        result: null
      })
      return
    }

    let parsed = null
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      setImportState({ busy: false, error: null, result: null })
      setParseError({ code: 'JSON_PARSE_ERROR', message: error.message || 'JSON 解析失败' })
      return
    }

    try {
      const data = await importRubric({ rubric: parsed, source: 'admin-rubrics-ui' })
      setImportState({ busy: false, error: null, result: data })
      load()
    } catch (error) {
      setImportState({ busy: false, error, result: null })
    }
  }

  function updateBuilderField(field, value) {
    setBuilder((prev) => Object.assign({}, prev, { [field]: value }))
    setBuilderError(null)
    setBuilderResult(null)
  }

  function updateRow(index, field, value) {
    setBuilder((prev) => {
      const rows = prev.contentRules.slice()
      rows[index] = Object.assign({}, rows[index], { [field]: value })
      return Object.assign({}, prev, { contentRules: rows })
    })
    setBuilderError(null)
  }

  function addRow() {
    const defaultGroup = contentGroups.length ? contentGroups[0].name : ''
    setBuilder((prev) => {
      const rows = prev.contentRules.slice()
      // 按已有编号最大数字 +1 生成，删除中间行后再新增不会重号
      const maxNum = rows.reduce((max, row) => {
        const m = String(row.code || '').match(/(\d+)\s*$/)
        const n = m ? Number(m[1]) : 0
        return n > max ? n : max
      }, 0)
      const maxPoint = rows.reduce((max, row) => {
        const n = Number(row.point_no) || 0
        return n > max ? n : max
      }, 0)
      const n = Math.max(maxNum, rows.length) + 1
      rows.push({
        code: `K${n}`,
        group: defaultGroup,
        point_no: String(Math.max(maxPoint, rows.length) + 1),
        max_score: '',
        criterion: '',
        negative_example: '',
        tags: '必答点'
      })
      return Object.assign({}, prev, { contentRules: rows })
    })
    setBuilderError(null)
  }

  function removeRow(index) {
    setBuilder((prev) => {
      const rows = prev.contentRules.slice()
      rows.splice(index, 1)
      return Object.assign({}, prev, { contentRules: rows })
    })
    setBuilderError(null)
  }

  function toggleOptional(ruleId) {
    setBuilder((prev) => {
      const has = prev.includeOptional.includes(ruleId)
      const next = has
        ? prev.includeOptional.filter((id) => id !== ruleId)
        : prev.includeOptional.concat([ruleId])
      return Object.assign({}, prev, { includeOptional: next })
    })
    setBuilderError(null)
    setBuilderResult(null)
  }

  function setVariable(name, value) {
    setBuilder((prev) =>
      Object.assign({}, prev, { variables: Object.assign({}, prev.variables, { [name]: value }) })
    )
    setBuilderError(null)
  }

  async function handleTemplateInstantiate(event) {
    event.preventDefault()
    setBuilderError(null)
    setBuilderResult(null)

    if (!builderTemplate) {
      setBuilderError({ code: 'TEMPLATE_INVALID', message: '没有可用的题型模板' })
      return
    }
    if (!builder.rubric_id.trim()) {
      setBuilderError({ code: 'BAD_ARGUMENT', message: '请填写 rubric_id' })
      return
    }
    if (!builder.total_score || !(Number(builder.total_score) > 0)) {
      setBuilderError({ code: 'BAD_ARGUMENT', message: '题目满分必须是正数' })
      return
    }

    const contentRules = builder.contentRules.map((row) => ({
      code: row.code.trim(),
      group: row.group,
      point_no: row.point_no.trim() || undefined,
      max_score: Number(row.max_score),
      criterion: row.criterion.trim(),
      negative_example: row.negative_example.trim(),
      tags: splitTags(row.tags),
      note: ''
    }))

    const variables = {}
    for (const key of Object.keys(builder.variables || {})) {
      if (String(builder.variables[key] || '').trim() !== '') variables[key] = builder.variables[key]
    }

    const instantiated = instantiateTemplate({
      catalog: rubricTemplates,
      template_id: builderTemplate.template_id,
      template_version: builderTemplate.template_version,
      question: {
        rubric_id: builder.rubric_id.trim(),
        version: Number(builder.version),
        title: builder.title.trim(),
        question_type: builderTemplate.question_type,
        total_score: Number(builder.total_score)
      },
      contentRules,
      include_optional_generic: builder.includeOptional,
      variables,
      tagRules
    })

    if (!instantiated.passed) {
      const violations = instantiated.violations || []
      setBuilderError({
        code: (violations[0] && violations[0].code) || 'VALIDATION_FAILED',
        // 明细由下方逐条列表展示，标题只给条数，避免同一批错误在一行里重复拼成长段
        message: violations.length ? `校验未通过（${violations.length} 项，明细见下）` : '模板实例化失败',
        violations
      })
      return
    }

    const targetQuestionId = String(
      selectedQuestionId || (selectedQuestion && (selectedQuestion._id || selectedQuestion.id)) || ''
    ).trim()
    if (tab === 'nonreusable' && !targetQuestionId) {
      setBuilderError({
        code: 'QUESTION_REQUIRED',
        message: '不可复用采分点必须绑定到一道题：请先在上方选择题目（或从试卷某道题点「导入采分点」进入）'
      })
      return
    }

    setBuilderBusy(true)
    try {
      let imported = null
      let frozen = false
      try {
        imported = await importRubric({ rubric: instantiated.rubric, source: 'admin-template' })
      } catch (error) {
        if (error && error.code === 'RUBRIC_VERSION_FROZEN') {
          // 同版本已存在：确认它确实是同一份内容后，允许直接绑定，不算失败
          const existing = await getRubric(instantiated.rubric.rubric_id, instantiated.rubric.version)
          if (existing && existing.checksum && existing.checksum === instantiated.rubric.checksum) {
            imported = {
              rubric_id: existing.rubric_id,
              version: existing.version,
              rule_count: existing.rule_count,
              checksum: existing.checksum,
              already_existed: true
            }
            frozen = true
          } else {
            throw error
          }
        } else {
          throw error
        }
      }

      let bound = null
      if (targetQuestionId) {
        bound = await updateQuestion(targetQuestionId, {
          rubric_id: instantiated.rubric.rubric_id,
          rubric_version: instantiated.rubric.version
        })
        await loadQuestions()
        // 绑定成功后下一次生成必须用新版本，否则会用已冻结版本再次提交而报 RUBRIC_VERSION_FROZEN
        setBuilder((prev) =>
          Object.assign({}, prev, { version: String(Number(instantiated.rubric.version) + 1) })
        )
      }

      setBuilderResult({ rubric: instantiated.rubric, imported, bound, frozen })
      await load()
    } catch (error) {
      setBuilderError({
        code: (error && error.code) || 'IMPORT_FAILED',
        message: (error && error.message) || '采分点入库或绑定失败',
        detail: error && error.detail
      })
    } finally {
      setBuilderBusy(false)
    }
  }

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后管理采分点" />
  }

  const rubrics = rubricsState.items
  const validationCodes = collectValidationCodes(importState.error)
  const enabledGeneric = genericRules.filter(
    (rule) => rule.required === true || builder.includeOptional.includes(rule.template_rule_id)
  )
  const contentSum = builder.contentRules.reduce((sum, row) => sum + (Number(row.max_score) || 0), 0)
  const genericSum = enabledGeneric.reduce((sum, rule) => sum + (Number(rule.max_score) || 0), 0)
  const totalSum = Math.round((contentSum + genericSum) * 1000) / 1000
  const declaredTotal = Number(builder.total_score)

  const templateColumns = [
    {
      title: '题型',
      key: 'title',
      render: (_, template) => template.title
    },
    {
      title: '模板',
      key: 'template_id',
      render: (_, template) => (
        <span className="mono">
          {template.template_id} v{template.template_version}
        </span>
      )
    },
    {
      title: '可复用（generic 规则）',
      key: 'generic',
      render: (_, template) => {
        const genericRules = template.generic_rules || []
        if (!genericRules.length) return '—'
        return (
          <span style={{ whiteSpace: 'pre-line', lineHeight: 1.7 }}>
            {genericRules
              .map(
                (rule) =>
                  `· ${rule.required ? '必选' : '可选'} ${rule.code_hint} ${rule.max_score} 分（${rule.template_rule_id}）`
              )
              .join('\n')}
          </span>
        )
      }
    },
    {
      title: '不可复用（content 分组占位）',
      key: 'content',
      render: (_, template) => {
        const contentText =
          (template.groups || [])
            .filter((group) => group.layer === 'content')
            .map((group) => `${group.name}（${group.min_rules}–${group.max_rules} 条）`)
            .join('、') || '—'
        return contentText
      }
    },
    {
      title: '策略',
      key: 'strategy',
      render: (_, template) =>
        template.supported
          ? template.scoring_strategy
          : `${template.scoring_strategy}（本版未实现，不可实例化）`
    }
  ]

  const templateRuleRows = (rubricTemplates.templates || []).flatMap((template) =>
    (template.generic_rules || []).map((rule) =>
      Object.assign({}, rule, { template_id: template.template_id })
    )
  )

  const templateRuleColumns = [
    {
      title: '模板',
      key: 'template_id',
      render: (_, rule) => <span className="mono">{rule.template_id}</span>
    },
    {
      title: '规则 id',
      key: 'template_rule_id',
      render: (_, rule) => <span className="mono">{rule.template_rule_id}</span>
    },
    {
      title: '编号',
      key: 'code_hint',
      render: (_, rule) => <span className="mono">{rule.code_hint}</span>
    },
    {
      title: '分组',
      key: 'group',
      render: (_, rule) => rule.group
    },
    {
      title: '必选',
      key: 'required',
      render: (_, rule) => (rule.required ? '必选' : '可选')
    },
    {
      title: '分值',
      key: 'max_score',
      render: (_, rule) => <span className="mono">{rule.max_score}</span>
    },
    {
      title: '判据',
      key: 'criterion',
      render: (_, rule) => (
        <>
          {rule.criterion}
          <div className="muted">不采分示例：{rule.negative_example}</div>
        </>
      )
    }
  ]

  const rubricRows = rubrics.map((item, index) => {
    const id = readText(item, ['rubric_id', '_id', 'id', 'code']) || `rubric-${index}`
    return Object.assign({}, item || {}, { __rowKey: id })
  })

  const rubricColumns = [
    {
      title: '采分点（rubric_id）',
      key: 'rubric_id',
      render: (_, item) => (
        <>
          <div className="admin-rubrics__mono">{item.__rowKey}</div>
          <div className="muted">{readText(item, ['title', 'name']) || '—'}</div>
        </>
      )
    },
    {
      title: '版本',
      key: 'version',
      render: (_, item) => readText(item, ['version']) || '—'
    },
    {
      title: '题型',
      key: 'question_type',
      render: (_, item) => readText(item, ['question_type', 'type']) || '—'
    },
    {
      title: '规则数',
      key: 'rule_count',
      render: (_, item) => {
        const rules = item && (item.rules || item.rule_list)
        return Array.isArray(rules) ? rules.length : readText(item, ['rule_count']) || '—'
      }
    },
    {
      title: '满分',
      key: 'total_score',
      render: (_, item) => (
        <span className="admin-rubrics__mono">{readText(item, ['total_score']) || '—'}</span>
      )
    },
    {
      title: '来源',
      key: 'source',
      render: (_, item) => {
        const id = item.__rowKey
        const sourceRaw = String((item && item.source) || '').trim()
        const fromClean = sourceRaw === 'pack_clean' || id.startsWith('RQ-')
        return (
          <Tag color={fromClean ? 'success' : undefined}>
            {fromClean ? '清洗入库' : '手工生成'}
          </Tag>
        )
      }
    },
    {
      title: '被引用',
      key: 'referenced',
      // 被引用数是「能不能改它」的判断依据：
      // 被 3 道题引用的采分点，重导或改判据会同时影响那 3 道题的评分依据。
      render: (_, item) => {
        const refCount = Number(item && item.referenced_question_count) || 0
        return refCount > 0 ? (
          <Tag color="warning">{refCount} 道题</Tag>
        ) : (
          <span className="muted">未被引用</span>
        )
      }
    },
    {
      title: '更新时间',
      key: 'updated_at',
      render: (_, item) => formatTime(item && (item.updated_at || item.imported_at || item.created_at))
    }
  ]

  const questionOptions = questionsState.items.map((q) => {
    const qid = String(q._id || q.id || '')
    const bound = Boolean(q.rubric_id)
    const label = `${q.paper ? q.paper + ' · ' : ''}${q.question_no || '未编号'} · ${(q.title || q.stem || '').slice(0, 26)} · 满分 ${q.total_score}${bound ? ` · 已绑定 ${q.rubric_id} v${q.rubric_version}` : ' · 未绑定采分点'}`
    return { value: qid, label }
  })

  const templateOptions = SUPPORTED_TEMPLATES.map((template) => ({
    value: template.template_id,
    label: `${template.title}（${template.template_id} v${template.template_version}）`
  }))

  const genericRuleColumns = [
    {
      title: '启用',
      key: 'enabled',
      render: (_, rule) => {
        const locked = rule.required === true
        const checked = locked || builder.includeOptional.includes(rule.template_rule_id)
        return (
          <Checkbox
            checked={checked}
            disabled={locked}
            onChange={() => toggleOptional(rule.template_rule_id)}
          >
            {locked ? ' 必选' : ' 可选'}
          </Checkbox>
        )
      }
    },
    {
      title: '编号',
      key: 'code_hint',
      render: (_, rule) => <span className="mono">{rule.code_hint}</span>
    },
    {
      title: '分组',
      key: 'group',
      render: (_, rule) => rule.group
    },
    {
      title: '分值',
      key: 'max_score',
      render: (_, rule) => <span className="mono">{rule.max_score}</span>
    },
    {
      title: '判据',
      key: 'criterion',
      render: (_, rule) => (
        <>
          {rule.criterion}
          <div className="muted">不采分示例：{rule.negative_example}</div>
        </>
      )
    }
  ]

  const builderRuleColumns = [
    {
      title: '编号',
      key: 'code',
      render: (_, rule) => <span className="mono">{rule.code}</span>
    },
    {
      title: '分组',
      key: 'group',
      render: (_, rule) => rule.group
    },
    {
      title: '层',
      key: 'layer',
      render: (_, rule) =>
        rule.layer === 'generic' ? (
          <Tag color="processing">可复用（模板）</Tag>
        ) : (
          <Tag>逐题内容</Tag>
        )
    },
    {
      title: '分值',
      key: 'max_score',
      render: (_, rule) => <span className="mono">{rule.max_score}</span>
    },
    {
      title: '判据',
      key: 'criterion',
      render: (_, rule) => rule.criterion
    }
  ]

  const validationColumns = [
    {
      title: '失败码',
      key: 'code',
      render: (_, item) => <span className="admin-rubrics__mono">{item.code}</span>
    },
    {
      title: '含义',
      key: 'label',
      render: (_, item) => item.label
    },
    {
      title: '说明',
      key: 'detail',
      render: (_, item) => <span className="muted">{item.detail}</span>
    }
  ]

  return (
    <>
      <Tabs
        className="page-tabs"
        activeKey={tab}
        onChange={setTab}
        items={[
          {
            key: 'reusable',
            label: (
              <span title="可复用采分点（题型模板）">
                可复用
                <InfoTip title="评分标准两层模型" placement="topLeft">
                  <p style={{ marginBottom: 6 }}>
                    <strong>可复用层（generic）：</strong>题型骨架与通用维度规则（结构条理、文种格式、字数、针对性），一模板对多题；
                    <strong>只在出题实例化时展开</strong>，冻结后评分不再回读模板。
                  </p>
                  <p style={{ marginBottom: 6 }}>
                    不可复用层（content）：逐题编写的内容要点，一题一套，必须来自本题给定资料；
                    两层合成后冻结为 <code>rubric_id@version</code>，模板改版不会改动任何历史评分依据。
                  </p>
                  <p style={{ marginBottom: 0 }}>
                    实例化与四项校验由 <code>scripts/rubric/template.mjs</code> 完成；详细设计见{' '}
                    <code>scripts/rubric/layers.md</code>。
                    通用维度规则（结构/格式/字数/针对性）一模板对多题，逐题采分点请切到「不可复用」页。
                  </p>
                </InfoTip>
              </span>
            )
          },
          {
            key: 'nonreusable',
            label: <span title="不可复用采分点（逐题绑定题目）">不可复用</span>
          },
          {
            key: 'taxonomy',
            label: <span title="标准类目（题目 × 评分标准）">标准类目</span>
          }
        ]}
      />

      {tab === 'reusable' ? (
        <>
      <Card className="admin-rubrics__layers" title="一、可复用采分点：评分标准两层模型">
        <Table
          className="table"
          size="small"
          columns={templateColumns}
          dataSource={rubricTemplates.templates || []}
          rowKey={(template) => `${template.template_id}@v${template.template_version}`}
          pagination={false}
          scroll={{ x: 'max-content' }}
        />
        <Collapse
          className="field"
          style={{ marginTop: 8 }}
          items={[
            {
              key: 'generic-rules',
              label: '查看模板通用规则明细（可复用层原文）',
              children: (
                <Table
                  className="table"
                  size="small"
                  style={{ marginTop: 8 }}
                  columns={templateRuleColumns}
                  dataSource={templateRuleRows}
                  rowKey={(rule) => `${rule.template_id}-${rule.template_rule_id}`}
                  pagination={false}
                  scroll={{ x: 'max-content' }}
                />
              )
            }
          ]}
        />
      </Card>
        </>
      ) : null}

      {tab === 'taxonomy' ? <TaxonomyReference /> : null}

      {tab === 'nonreusable' ? (
        <>
      {/* 已入库的逐题采分点只属于「不可复用」页：清洗入库与手工/模板生成都绑定到具体某道题，不跨题复用 */}
      {rubricsState.error ? (
        <ErrorBanner error={rubricsState.error} title="已入库采分点加载失败" onRetry={load} />
      ) : null}
      {rubricsState.loading ? <LoadingBlock message="正在加载已入库采分点…" /> : null}
      {!rubricsState.loading && !rubricsState.error && rubrics.length === 0 ? (
        <Alert
          type="info"
          showIcon
          role="status"
          message={
            <p>
              <strong>还没有已入库的逐题采分点</strong>
            </p>
          }
          description={
            <p className="muted">
              清洗面板「并入试卷库」成功时会自动为每道题导入并绑定采分点（rubric_id 形如
              <code> RQ-试卷ID前8位-Q1 </code>），或在下方为本页题目生成/导入。
            </p>
          }
        />
      ) : null}
      {!rubricsState.loading && !rubricsState.error && rubrics.length > 0 ? (
        <Card
          className="card admin-rubrics"
          title={
            <span>
              已入库采分点（数据库，{rubrics.length} 条）
              <InfoTip title="已入库逐题采分点">
                这里列出数据库里实际存在的逐题采分点（不可复用层）：清洗/综合清洗「并入试卷库」时导入的采分点（来源会标「清洗入库」，
                rubric_id 形如 <code>RQ-试卷ID前8位-Q1</code>）与手工/模板生成并绑定的采分点，均随具体题目冻结版本。
              </InfoTip>
            </span>
          }
          extra={<Button onClick={load}>刷新</Button>}
        >
          <Table
            className="table admin-rubrics__table"
            size="small"
            columns={rubricColumns}
            dataSource={rubricRows}
            rowKey="__rowKey"
            pagination={false}
            scroll={{ x: 'max-content' }}
          />
        </Card>
      ) : null}

      <Card
        className="admin-rubrics__questions"
        title={
          <span>
            不可复用采分点：选择题目
            <InfoTip title="不可复用采分点">
              这层采分点一题一套，必须绑定到具体题目并随题目冻结版本；判据来自本题给定资料，不能跨题复制。
              从试卷某道题点「导入采分点」进入时会自动选中该题。
            </InfoTip>
          </span>
        }
      >
        {questionsState.error ? (
          <ErrorBanner error={questionsState.error} title="题目列表加载失败" onRetry={loadQuestions} />
        ) : null}
        {questionsState.loading ? <LoadingBlock message="正在加载题目列表…" /> : null}
        {!questionsState.loading && !questionsState.error && questionsState.items.length === 0 ? (
          <EmptyState
            message="还没有题目"
            hint="先到「试卷库」建一套试卷并添加题目，再回到这里为每道题导入采分点。"
            actionLabel="去试卷库"
            onAction={() => onNavigate && onNavigate('#/admin/assignments')}
          />
        ) : null}
        {!questionsState.loading && !questionsState.error && questionsState.items.length > 0 ? (
          <div className="field">
            <span className="field__label">选择要导入采分点的题目 *</span>
            <Select
              style={{ width: '100%' }}
              value={selectedQuestionId || ''}
              onChange={(value) => handleSelectQuestion(value)}
              options={[{ value: '', label: '— 请选择题目 —' }].concat(questionOptions)}
            />
          </div>
        ) : null}

        {selectedQuestion ? (
          <Alert
            type="info"
            showIcon
            role="status"
            style={{ marginTop: 12 }}
            message={
              <span>
                <strong>当前题目</strong>：{selectedQuestion.paper || ''} {selectedQuestion.question_no || ''} ·{' '}
                {QUESTION_TYPE_LABEL[selectedQuestion.question_type] || selectedQuestion.question_type || '—'} · 满分{' '}
                {selectedQuestion.total_score} 分
              </span>
            }
            description={
              <div>
                <p className="muted">
                  题干：{String(selectedQuestion.stem || '').slice(0, 80)}
                  {String(selectedQuestion.stem || '').length > 80 ? '…' : ''}
                </p>
                <p className="muted">
                  当前采分点：
                  {selectedQuestion.rubric_id ? (
                    <Tag color="success">
                      {selectedQuestion.rubric_id} v{selectedQuestion.rubric_version}
                    </Tag>
                  ) : (
                    <Tag color="warning">尚未导入</Tag>
                  )}
                  {selectedQuestion.rubric_id ? (
                    <Button
                      size="small"
                      style={{ marginLeft: 8 }}
                      onClick={() => onNavigate && onNavigate('#/admin/questions/' + String(selectedQuestion._id || selectedQuestion.id || ''))}
                    >
                      查看题目详情
                    </Button>
                  ) : null}
                </p>
                {selectedQuestion.rubric_id ? (
                  <p className="muted">
                    要修订判据请生成 v{Number(selectedQuestion.rubric_version || 0) + 1}（下方已按下一版本预填）；
                    已发布作业仍按发布时的版本快照计分。
                  </p>
                ) : null}
              </div>
            }
          />
        ) : null}
      </Card>

      {SUPPORTED_TEMPLATES.length > 0 ? (
        <Card
          className="admin-rubrics__builder"
          title={
            <span>
              为选中的题目生成不可复用采分点（逐题内容要点）
              <InfoTip title="生成流程">
                按题目题型自动选用对应模板 → 填逐题内容要点（来自本题给定资料）→ 模板自动展开可复用通用规则（结构/格式/字数等）→
                浏览器内跑四项校验生成冻结 rubric → 入库并绑定到该题。模板以后改版不会改动已冻结实例的评分依据。
              </InfoTip>
            </span>
          }
        >
          <form onSubmit={handleTemplateInstantiate}>
            <div className="grid">
              <div className="field">
                <span className="field__label">题型模板 *</span>
                <Select
                  style={{ width: '100%' }}
                  value={builderTemplateId}
                  onChange={(value) => switchTemplate(value)}
                  options={templateOptions}
                />
                {builderTemplate ? <span className="field__hint">{builderTemplate.note}</span> : null}
              </div>
              <div className="field">
                <span className="field__label">rubric_id *</span>
                <Input
                  value={builder.rubric_id}
                  onChange={(event) => updateBuilderField('rubric_id', event.target.value)}
                  placeholder="例如 SD-2024-A-Q1-GK"
                />
              </div>
              <div className="field">
                <span className="field__label">version *</span>
                <Input
                  type="number"
                  min="1"
                  step="1"
                  value={builder.version}
                  onChange={(event) => updateBuilderField('version', event.target.value)}
                />
              </div>
              <div className="field">
                <span className="field__label">题目满分 *</span>
                <Input
                  type="number"
                  min="0.5"
                  step="0.5"
                  value={builder.total_score}
                  onChange={(event) => updateBuilderField('total_score', event.target.value)}
                  placeholder="例如 15"
                />
              </div>
            </div>

            <div className="field">
              <span className="field__label">标题</span>
              <Input
                value={builder.title}
                onChange={(event) => updateBuilderField('title', event.target.value)}
                placeholder={builderTemplate ? builderTemplate.title : ''}
              />
            </div>

            {variableNames.length > 0 ? (
              <div className="field">
                <span className="field__label">模板变量（通用规则占位，必须填写）*</span>
                <div className="grid">
                  {variableNames.map((name) => (
                    <div className="field" key={name}>
                      <span className="field__label">
                        <span className="mono">{'{{' + name + '}}'}</span>
                      </span>
                      <Input
                        value={builder.variables[name] || ''}
                        onChange={(event) => setVariable(name, event.target.value)}
                        placeholder={
                          name === 'word_min'
                            ? '例如 220'
                            : name === 'word_max'
                              ? '例如 245'
                              : name === 'word_limit'
                                ? '例如 350'
                                : name === 'doc_type'
                                  ? '例如 新闻短评'
                                  : ''
                        }
                      />
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {genericRules.length > 0 ? (
              <div className="field">
                <span className="field__label">通用维度规则（可复用层，由模板展开）</span>
                <Table
                  className="table"
                  size="small"
                  columns={genericRuleColumns}
                  dataSource={genericRules}
                  rowKey={(rule) => rule.template_rule_id}
                  pagination={false}
                  scroll={{ x: 'max-content' }}
                />
              </div>
            ) : null}

            <div className="field">
              <span className="field__label">逐题内容要点（不可复用层，来自本题给定资料）*</span>
              {builder.contentRules.length === 0 ? (
                <p className="muted">还没有内容要点行，请点下方「添加内容要点」。</p>
              ) : null}
              {builder.contentRules.map((row, index) => (
                <Card
                  key={`content-rule-${index}`}
                  size="small"
                  style={{ border: '1px solid #e5e7eb', borderRadius: 8, marginBottom: 12 }}
                  styles={{ body: { padding: 12 } }}
                >
                  <div className="grid">
                    <div className="field">
                      <span className="field__label">编号 *</span>
                      <Input
                        value={row.code}
                        onChange={(event) => updateRow(index, 'code', event.target.value)}
                        placeholder="K1"
                      />
                    </div>
                    <div className="field">
                      <span className="field__label">分组 *</span>
                      <Select
                        style={{ width: '100%' }}
                        value={row.group}
                        onChange={(value) => updateRow(index, 'group', value)}
                        options={contentGroups.map((group) => ({
                          value: group.name,
                          label: group.name
                        }))}
                      />
                    </div>
                    <div className="field">
                      <span className="field__label">序号</span>
                      <Input
                        value={row.point_no}
                        onChange={(event) => updateRow(index, 'point_no', event.target.value)}
                      />
                    </div>
                    <div className="field">
                      <span className="field__label">分值 *</span>
                      <Input
                        type="number"
                        min="0.5"
                        step="0.5"
                        value={row.max_score}
                        onChange={(event) => updateRow(index, 'max_score', event.target.value)}
                      />
                    </div>
                    <div className="field">
                      <span className="field__label">考点标签</span>
                      <Input
                        value={row.tags}
                        onChange={(event) => updateRow(index, 'tags', event.target.value)}
                        placeholder="必答点;业务打包"
                      />
                    </div>
                  </div>
                  <div className="field">
                    <span className="field__label">判据 *（必须是可检验条件）</span>
                    <Input.TextArea
                      rows={2}
                      value={row.criterion}
                      onChange={(event) => updateRow(index, 'criterion', event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <span className="field__label">负面示例 *（明确写出什么样不给分）</span>
                    <Input.TextArea
                      rows={2}
                      value={row.negative_example}
                      onChange={(event) => updateRow(index, 'negative_example', event.target.value)}
                    />
                  </div>
                  <Button
                    size="small"
                    onClick={() => removeRow(index)}
                    disabled={builderBusy}
                  >
                    移除这条
                  </Button>
                </Card>
              ))}
              <Button onClick={addRow} disabled={builderBusy}>
                ＋ 添加内容要点
              </Button>
            </div>

            <Alert
              type="info"
              showIcon
              role="status"
              message={
                <p>
                  内容要点合计 <strong>{contentSum}</strong> 分；通用规则 {enabledGeneric.length} 条合计{' '}
                  <strong>{genericSum}</strong> 分；两项合计 <strong>{totalSum}</strong> 分
                  {builder.total_score ? ` / 声明满分 ${builder.total_score} 分` : '（请填写题目满分）'}
                </p>
              }
              description={
                builder.total_score && Math.abs(totalSum - declaredTotal) > 1e-6 ? (
                  <p>
                    <strong>分值不闭合</strong>：两项合计与声明满分相差{' '}
                    {Math.round((totalSum - declaredTotal) * 1000) / 1000} 分，入库时会被 SCORE_NOT_CLOSED 拦下。
                  </p>
                ) : undefined
              }
            />

            {builderError ? (
              <ErrorBanner
                code={builderError.code}
                message={builderError.message}
                title="生成 / 导入失败"
              >
                {Array.isArray(builderError.violations) && builderError.violations.length > 0 ? (
                  <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                    {builderError.violations.map((item, index) => (
                      <li key={`violation-${index}`}>
                        <span className="mono">{item.code}</span> {item.message}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </ErrorBanner>
            ) : null}

            {builderResult ? (
              <Alert
                type="info"
                showIcon
                role="status"
                message={
                  <p>
                    <strong>
                      {builderResult.frozen ? '版本已存在（同内容），已复用' : '已生成并入库'}
                      {builderResult.bound ? '，并已绑定到题目' : '（未绑定题目）'}
                    </strong>
                    ：{builderResult.rubric.rubric_id} v{builderResult.rubric.version}
                    ｜{builderResult.rubric.rule_count} 条｜合计 {builderResult.rubric.total_score} 分
                    ｜可复用（template）{builderResult.rubric.layer_summary.reusable_rule_count} 条 + 逐题内容{' '}
                    {builderResult.rubric.layer_summary.non_reusable_rule_count} 条
                  </p>
                }
                description={
                  <div>
                    {builderResult.bound ? (
                      <p className="muted">
                        已回读题目：满分 {builderResult.bound.total_score} 分、绑定的采分点{' '}
                        {builderResult.bound.rubric_id} v{builderResult.bound.rubric_version}；
                        该题现在可以到题目详情发布给班级。
                      </p>
                    ) : null}
                    <p className="muted">
                      模板 {builderResult.rubric.template_ref.template_id} v
                      {builderResult.rubric.template_ref.template_version}｜checksum{' '}
                      <span className="mono" style={{ wordBreak: 'break-all' }}>
                        {builderResult.rubric.checksum}
                      </span>
                    </p>
                    <Table
                      className="table"
                      size="small"
                      style={{ marginTop: 8 }}
                      columns={builderRuleColumns}
                      dataSource={builderResult.rubric.rules}
                      rowKey={(rule) => `built-${rule.code}`}
                      pagination={false}
                      scroll={{ x: 'max-content' }}
                    />
                  </div>
                }
              />
            ) : null}

            <div className="row" style={{ marginTop: 12 }}>
              <Button
                type="primary"
                htmlType="submit"
                disabled={builderBusy}
                loading={builderBusy}
              >
                {builderBusy ? '正在生成并入库…' : '生成并导入采分点'}
              </Button>
              <span className="muted">通过四项校验后调用 rubric.import 入库；同一版本重复导入会被冻结拒绝。</span>
            </div>
          </form>
        </Card>
      ) : null}

      <Card className="admin-rubrics__validation" title="四项校验失败码（VALIDATION_CODE）">
        <Table
          className="table admin-rubrics__validation-table"
          size="small"
          columns={validationColumns}
          dataSource={VALIDATION_ITEMS}
          rowKey={(item) => item.code}
          pagination={false}
          scroll={{ x: 'max-content' }}
        />
      </Card>

      <Card className="admin-rubrics__import" title="导入 rubric.json">
        <form onSubmit={handleImport}>
          <div className="admin-rubrics__field">
            <span>选择本地 rubric.json</span>
            <Upload
              accept="application/json,.json"
              showUploadList={false}
              beforeUpload={(file) => {
                handleFile({ target: { files: [file], value: '' } })
                return false
              }}
            >
              <Button>选择本地 rubric.json</Button>
            </Upload>
          </div>
          <div className="admin-rubrics__field">
            <span>或粘贴 JSON</span>
            <Input.TextArea
              rows={8}
              value={importText}
              onChange={(event) => setImportText(event.target.value)}
              placeholder='{"rubric_id": "...", "version": 1, "rules": [...]}'
            />
          </div>
          <Button
            type="primary"
            htmlType="submit"
            disabled={importState.busy}
            loading={importState.busy}
          >
            {importState.busy ? '导入中…' : '调用后端导入'}
          </Button>
        </form>

        {fileError ? <ErrorBanner error={fileError} title="文件读取失败" /> : null}
        {parseError ? <ErrorBanner error={parseError} title="JSON 解析失败（尚未调用后端）" /> : null}

        {importState.error ? (
          <ErrorBanner error={importState.error} title="导入失败">
            {validationCodes.length > 0 ? (
              <p className="banner__detail">
                校验失败码：
                {validationCodes.map((code) => (
                  <Tag key={code} className="admin-rubrics__code">
                    {code}
                  </Tag>
                ))}
              </p>
            ) : null}
          </ErrorBanner>
        ) : null}

        {importState.result ? (
          <Alert
            type="info"
            showIcon
            role="status"
            message={
              <p>
                <strong>导入成功</strong>
              </p>
            }
            description={
              <div>
                <Descriptions
                  size="small"
                  bordered
                  column={1}
                  style={{ marginTop: 6 }}
                  items={[
                    {
                      key: 'rubric_id',
                      label: 'rubric_id',
                      children: <span className="mono">{importState.result.rubric_id}</span>
                    },
                    {
                      key: 'version',
                      label: 'version',
                      children: <span className="mono">{importState.result.version}</span>
                    },
                    {
                      key: 'record_id',
                      label: '记录主键',
                      children: <span className="mono">{importState.result.record_id}</span>
                    },
                    {
                      key: 'rule_count',
                      label: '采分点数',
                      children: importState.result.rule_count
                    },
                    {
                      key: 'checksum',
                      label: 'checksum',
                      children: (
                        <span className="mono" style={{ wordBreak: 'break-all' }}>
                          {importState.result.checksum || '—'}
                        </span>
                      )
                    }
                  ]}
                />
                <p className="muted">
                  同一 rubric_id + version 已被冻结：再次导入会被拒绝，只能升 version 后重新导入。
                </p>
              </div>
            }
          />
        ) : null}
      </Card>

        </>
      ) : null}
    </>
  )
}
