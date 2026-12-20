/**
 * 文档清洗 → 标准试卷包（`shenlun.paper/1`）→ 人工校对 → 按题入库。
 *
 * 流程：
 * 1. 上传任意文档（.md/.txt/.docx/.doc/.pdf，扫描版 PDF 自动云端 OCR，可多选）；
 * 2. 规则清洗：切题块 → 按重复题号自动分套 → 抽题干/要求/分值/字数/参考答案/解析/采分点与来源；
 * 3. 每个标准包可逐项校对：试卷信息、题目字段、逐条采分点（含来源：原文抽取 / AI 归纳 / 人工）；
 *    缺失或 AI 归纳的采分点会明确标「待确认」，确认前不能入库；
 * 4. 导出标准文件：JSON 标准包（可再导入）+ Markdown 校对稿；
 * 5. 按题入库：就绪题（校验齐全：题干/满分/采分点闭合/规则已确认）直接建题并绑定采分点；
 *    未就绪题不再丢弃，而是以「待修改」草稿记录到同一份试卷，进入试卷页人工补全或由管理员审核后写入。
 */
import { useRef, useState } from 'react'
import { Alert, Button, Card, Input, Select, Space, Table, Tag, Typography, Upload } from 'antd'
import { CameraOutlined, UploadOutlined } from '@ant-design/icons'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import MaterialTabs from '../../components/MaterialTabs.jsx'
import InfoTip from '../../components/InfoTip.jsx'
import { splitMaterialSections } from '../../lib/paperMaterial.js'
import {
  consumeStaleChunkNotice,
  handleDynamicImportFailure,
  isDynamicImportFailure
} from '../../lib/staleChunk.js'
import { confirmAction } from '../../lib/uiFeedback.js'
import { savePageAsImage } from '../../lib/saveAsImage.js'
import { QUESTION_TYPES, QUESTION_TYPE_LABEL } from '../../lib/constants.js'
import {
  createPaper,
  createQuestion,
  finalizeDraftQuestion,
  getRubric,
  importRubric,
  inferRubricForQuestion,
  saveQuestionDraft,
  planStandardizePaperDocs,
  standardizePaperMaterial,
  standardizePaperOutline,
  standardizePaperQuestion,
} from '../../lib/api.js'
import {
  PAPER_DOC_EXTENSIONS,
  extractPaperDocumentText,
  fileExtension,
  wordLimitFromText
} from '../../lib/paperDocImport.js'
import { ANSWER_ELEMENTS, MATERIAL_SCOPES, getSubtypeMeta } from '../../lib/taxonomy.js'
import { ensurePdfWorker } from '../../lib/pdfBrowser.js'
import { cleanPaperSource } from '../../lib/paperPackClean.js'
import {
  PACK_ORIGIN,
  PACK_REVIEW_STATUS,
  PACK_SCHEMA,
  addPackQuestion,
  normalizePaperPack,
  addPackRule,
  applyAiRules,
  confirmPackAllRules,
  confirmPackQuestionRules,
  emptyPackQuestion,
  paperPayloadFromPack,
  questionIssues,
  questionPayloadFromPack,
  removePackQuestion,
  removePackRule,
  requirementsToText,
  rubricFromPackQuestion,
  rubricOnlyBlocking,
  rubricSum,
  setPackMaterialText,
  updatePackPaper,
  updatePackQuestion,
  updatePackQuestionRequirements,
  updatePackRubricMeta,
  updatePackRule,
  validatePaperPack
} from '../../lib/paperPack.js'

const TYPE_OPTIONS = Object.values(QUESTION_TYPES)
const ORIGIN_LABEL = {
  [PACK_ORIGIN.SOURCE]: '原文抽取',
  [PACK_ORIGIN.AI]: 'AI 归纳',
  [PACK_ORIGIN.MANUAL]: '人工'
}

const DOC_ROLE_LABEL = {
  question_paper: '题本/试卷题目',
  rubric: '评分标准/采分点',
  answer: '参考答案',
  analysis: '答案解析',
  mixed: '混合（多种用途）',
  other: '其他'
}

function idOf(item) {
  if (!item) return ''
  return String(item._id || item.id || '')
}

function newJob(file) {
  return {
    key: file.name + '#' + Date.now() + '#' + Math.random().toString(36).slice(2, 8),
    fileName: file.name || '未命名文档',
    busy: true,
    progress: '正在读取文档…',
    error: null,
    rawText: '',
    notice: '',
    packs: [],
    active: 0,
    importing: false,
    importProgress: '',
    importResults: null,
    importError: null,
    // 入库状态：packIndex -> 已建试卷 ID；packIndex -> { 题号: 题目ID }
    // 未就绪的题留在本页修改后可「补导入」，沿用同一份试卷，不会重复建卷/重复建题
    importedPaperIds: {},
    importedQNos: {}
  }
}

/** 把某题阻塞校验项拼成一行提示（优先展示前 3 条，其余计数） */
function blockingText(blocking) {
  const list = Array.isArray(blocking) ? blocking : []
  if (!list.length) return ''
  const head = list.slice(0, 3).map((item) => item.message).join('；')
  return list.length > 3 ? head + '；…另有 ' + (list.length - 3) + ' 项' : head
}

/** 标准包一道题 → 待修改草稿载荷（允许缺题干/满分/采分点；规则保持原确认状态） */
function draftPayloadFromPackQuestion(pack, qIndex, paperId) {
  const q = (pack && pack.questions && pack.questions[qIndex]) || {}
  const rubric = q.rubric && typeof q.rubric === 'object' ? q.rubric : {}
  const numOrNull = (value) => {
    if (value === null || value === undefined || value === '') return null
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return {
    paper_id: paperId,
    question_no: String(q.question_no || 'Q' + (qIndex + 1)).trim(),
    title: String(q.title || '').trim(),
    question_type: q.question_type,
    subtype: q.subtype || '',
    elements: Array.isArray(q.elements) ? q.elements : [],
    material_scope: q.material_scope || '',
    context: q.context && typeof q.context === 'object' ? q.context : {},
    total_score: numOrNull(q.total_score),
    word_limit: numOrNull(q.word_limit),
    stem: String(q.stem || '').trim(),
    requirements: Array.isArray(q.requirements) ? q.requirements : [],
    reference_answer: String(q.reference_answer || '').trim(),
    analysis: String(q.analysis || '').trim(),
    intent_note: String(q.intent_note || '').trim(),
    source: String((q.source && q.source.file) || (pack && pack.source && pack.source.file) || '').trim(),
    pending_source: 'pack_clean',
    rubric_draft: {
      title: String(rubric.title || '').trim(),
      source: String(rubric.source || '').trim() || 'source_text',
      notes: Array.isArray(rubric.notes) ? rubric.notes : [],
      rules: (Array.isArray(rubric.rules) ? rubric.rules : []).map((r) => ({
        code: String((r && r.code) || '').trim(),
        group: String((r && r.group) || '').trim(),
        point_no: String((r && r.point_no) || '').trim(),
        max_score: numOrNull(r && r.max_score),
        criterion: String((r && r.criterion) || '').trim(),
        negative_example: String((r && r.negative_example) || '').trim(),
        tags: Array.isArray(r && r.tags) ? r.tags : [],
        note: String((r && r.note) || '').trim(),
        origin: (r && r.origin) || 'source_text',
        review_status:
          r && r.review_status === PACK_REVIEW_STATUS.CONFIRMED
            ? PACK_REVIEW_STATUS.CONFIRMED
            : PACK_REVIEW_STATUS.PENDING
      }))
    }
  }
}

/** 兼容旧会话里的 importedQNos（字符串=已入库题目ID）与新格式 { question_id, state } */
function importedRefOf(refs, qNo) {
  const value = refs && refs[qNo]
  if (!value) return null
  if (typeof value === 'string') return { question_id: value, state: 'created' }
  return value.question_id ? value : null
}

function sanitizeRubricId(paperId, questionNo) {
  const raw = `RQ-${String(paperId || '').slice(0, 8)}-${questionNo || 'Q'}`
  return raw.replace(/[^\w-]/g, '').replace(/-+$/g, '') || `RQ-${Date.now()}`
}

async function nextRubricVersion(rubricId) {
  try {
    const existing = await getRubric(rubricId)
    return (Number(existing && existing.version) || 0) + 1
  } catch (error) {
    if (error && error.code === 'RUBRIC_NOT_FOUND') return 1
    throw error
  }
}

export default function AdminCleanPanel({ onSaved }) {
  const [jobs, setJobs] = useState([])
  const [standardizing, setStandardizing] = useState({ busy: false, stage: '', error: null })
  // 临时测试功能：整页保存为 PNG（测试确认清洗输出布局用，非业务功能）
  const [savingImage, setSavingImage] = useState(false)
  const [imageResult, setImageResult] = useState(null)
  // 部署更新导致旧懒加载分包（pdfjs / OCR）404 时，main.jsx 会自动刷新一次；刷新后在这里提示重新选择文件
  const [reloadNotice] = useState(() =>
    typeof window !== 'undefined' && window.sessionStorage
      ? consumeStaleChunkNotice(window.sessionStorage)
      : false
  )
  function patchJob(key, patch) {
    setJobs((prev) =>
      prev.map((job) => (job.key === key ? Object.assign({}, job, typeof patch === 'function' ? patch(job) : patch) : job))
    )
  }

  /** 逐题整理里可自动重试的错误：模型返回结构无法解析 / 解析后缺题目结构（偶发未转义引号、截断等） */
function isRetriableQuestionAiError(error) {
  const code = error && error.code
  return code === 'AI_BAD_RESPONSE' || code === 'AI_EMPTY_PACK'
}

/**
 * 综合清洗第 3 步单题调用：模型偶发返回无法解析的结构时，自动重试一次，避免整题参考答案与采分点空白。
 * 不重试超时、鉴权、参数等非输出格式类错误。返回 { res, attempts, error }。
 */
async function requestQuestionDetailWithRetry(docs, set, roles, skeleton) {
  let lastError = null
  let attempts = 0
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    attempts = attempt
    try {
      const res = await standardizePaperQuestion(docs, set, roles, skeleton)
      return { res: res || null, attempts: attempt, error: null }
    } catch (error) {
      lastError = error
      if (!isRetriableQuestionAiError(error) || attempt >= 2) break
    }
  }
  return { res: null, attempts: attempts, error: lastError || new Error('答案/采分点整理失败') }
}

/** 滚动到某道待修改的题并短暂高亮边框 */
  function scrollToQuestion(jobKey, qIndex) {
    if (typeof document === 'undefined') return
    const node = document.getElementById('clean-question-' + encodeURIComponent(jobKey) + '-' + qIndex)
    if (!node) return
    if (typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
    const prev = node.style.boxShadow
    node.style.boxShadow = '0 0 0 3px rgba(220, 38, 38, 0.55)'
    setTimeout(() => {
      node.style.boxShadow = prev
    }, 1800)
  }

  function patchPack(key, jobKey, packIndex, updater) {
    patchJob(key, (prev) => {
      const packs = prev.packs.map((pack, i) => (i === packIndex ? updater(pack) : pack))
      return { packs, importError: null }
    })
  }

  async function readRawText(file, key) {
    try {
      const result = await extractPaperDocumentText(file)
      return result.text
    } catch (error) {
      const isPdfNoText =
        error &&
        error.code === 'PDF_NO_TEXT' &&
        /\.pdf$/i.test(String(file.name || ''))
      if (!isPdfNoText) throw error
      try {
        const buffer = await file.arrayBuffer()
        const { recognizeScannedPdfToText } = await import('../../lib/pdfOcr.js')
        const ocr = await recognizeScannedPdfToText(buffer, {
          onProgress: (info) => {
            if (info && info.text) patchJob(key, { progress: info.text })
          }
        })
        return ocr.text
      } catch (error) {
        throw isDynamicImportFailure(error) ? handleDynamicImportFailure(error) : error
      }
    }
  }

  async function handleFiles(fileList) {
    const files = Array.from(fileList || [])
    if (!files.length) return
    const created = files.map((file) => newJob(file))
    setJobs((prev) => prev.concat(created))
    // 顺序解析，避免多个大 PDF/OCR 同时占满内存；进度按 key 精确写回，不依赖共享 ref
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]
      const key = created[i].key
      try {
        if (/\.pdf$/i.test(file.name || '')) await ensurePdfWorker()
        patchJob(key, { progress: '正在读取文档…（扫描版 PDF 会用云端 OCR，不设页数上限）' })
        const text = await readRawText(file, key)
        patchJob(key, { progress: '正在清洗：切题块、分套、抽题干/要求/采分点…' })
        const cleaned = cleanPaperSource(text, { file: file.name, format: fileExtension(file.name) })
        const totalQ = cleaned.packs.reduce((acc, pack) => acc + pack.questions.length, 0)
        // 清洗未产出任何题块时，把错误透传到任务卡片，不再当普通成功静默显示 0 题
        if (!cleaned.ok) {
          patchJob(key, {
            busy: false,
            progress: '',
            rawText: text,
            packs: cleaned.packs || [],
            notice: '',
            error: {
              code: (cleaned.error && cleaned.error.code) || 'CLEAN_FAILED',
              message: (cleaned.error && cleaned.error.message) || '文档清洗失败：没有识别到任何题块'
            }
          })
          continue
        }
        patchJob(key, {
          busy: false,
          progress: '',
          rawText: text,
          packs: cleaned.packs,
          notice: `清洗出 ${cleaned.packs.length} 份标准包、${totalQ} 道题（原文 ${cleaned.report.lines} 行，题块 ${cleaned.report.questionBlocks} 个）`
        })
      } catch (error) {
        patchJob(key, {
          busy: false,
          progress: '',
          error: {
            code: (error && error.code) || 'CLEAN_FAILED',
            message: (error && error.message) || '文档清洗失败'
          }
        })
      }
    }
  }

  function removeJob(key) {
    setJobs((prev) => prev.filter((job) => job.key !== key || job.importing))
  }

  /** 规范化综合清洗产出的标准包，并强制全部采分点为「待确认」（确认前不能入库） */
  function forcePendingPack(pack, fallbackLabel) {
    const normalized = normalizePaperPack(
      Object.assign({}, pack, { schema: PACK_SCHEMA, set_label: pack.set_label || fallbackLabel || '' })
    )
    normalized.questions = normalized.questions.map((q) =>
      Object.assign({}, q, {
        rubric: Object.assign({}, q.rubric, {
          rules: (q.rubric.rules || []).map((r) =>
            Object.assign({}, r, { review_status: PACK_REVIEW_STATUS.PENDING })
          )
        })
      })
    )
    return normalized
  }

  /**
   * 多步综合清洗（每一步模型输出都很小，避免被 max_tokens 截断）：
   * 1. 归类文档用途 + 按套拆出 sets 规划；
   * 2. 每套：识别题目骨架（题号/题型/满分/字数/题干/要求）并抄录给定资料（并行）；
   * 3. 每套逐题：整理参考答案/解析/命题意图/采分点（逐题调用；单题失败只记该题）。
   * 结果全部强制「待确认」，与单文件清洗共用校对 / 导出 / 入库流程。
   */
  async function handleStandardize() {
    const docs = jobs
      .filter((job) => job.rawText && String(job.rawText).trim())
      .map((job) => ({ name: job.fileName, text: job.rawText }))
    if (!docs.length) {
      setStandardizing({ busy: false, stage: '', error: { code: 'NO_DOCUMENTS', message: '还没有已读取的文档：请先选择相关文档' } })
      return
    }
    setStandardizing({ busy: true, stage: '第 1 步 / 3：AI 正在归类文档用途并按套拆分…', error: null })
    try {
      const plan = await planStandardizePaperDocs(docs)
      const roles = plan && Array.isArray(plan.doc_roles) ? plan.doc_roles : []
      const sets = plan && Array.isArray(plan.sets) ? plan.sets : []
      const planNotes = plan && Array.isArray(plan.notes) ? plan.notes : []
      if (!sets.length) {
        setStandardizing({
          busy: false,
          stage: '',
          error: {
            code: 'NO_SETS',
            message:
              'AI 没有从这些文档里识别出任何试卷套别：请查看说明，或改用单文件规则清洗/手工录入。' +
              (planNotes.length ? '\n' + planNotes.map((n) => '· ' + n).join('\n') : '')
          }
        })
        return
      }

      const packs = []
      const setNotes = []
      for (let i = 0; i < sets.length; i += 1) {
        const set = sets[i]
        const label = set.set_label || '第 ' + (i + 1) + ' 套'
        setStandardizing({
          busy: true,
          stage: `第 2 步 / 3：正在识别「${label}」的题目骨架与给定资料（${i + 1} / ${sets.length}）…`,
          error: null
        })
        let outline = null
        let materialText = ''
        try {
          const [outlineRes, materialRes] = await Promise.all([
            standardizePaperOutline(docs, set, roles),
            standardizePaperMaterial(docs, set).catch((error) => ({
              material_text: '',
              notes: [`给定资料整理失败（${(error && error.code) || 'FAILED'}）：${(error && error.message) || '未知错误'}`]
            }))
          ])
          outline = outlineRes && outlineRes.outline ? outlineRes.outline : null
          materialText = (materialRes && materialRes.material_text) || ''
          ;(outlineRes && Array.isArray(outlineRes.notes) ? outlineRes.notes : []).forEach((n) => {
            if (String(n || '').trim()) setNotes.push(`【${label}】${n}`)
          })
          ;(materialRes && Array.isArray(materialRes.notes) ? materialRes.notes : []).forEach((n) => {
            if (String(n || '').trim()) setNotes.push(`【${label}】${n}`)
          })
        } catch (error) {
          setNotes.push(
            `【${label}】识别题目骨架失败（${(error && error.code) || 'FAILED'}）：${(error && error.message) || '综合清洗失败'}`
          )
          continue
        }
        if (!outline || !Array.isArray(outline.questions) || !outline.questions.length) {
          setNotes.push(`【${label}】没有识别出题目骨架，跳过了这一套`)
          continue
        }

        const questions = []
        const totalQ = outline.questions.length
        for (let qi = 0; qi < totalQ; qi += 1) {
          const q = outline.questions[qi] || {}
          const qNo = q.question_no || 'Q' + (qi + 1)
          // 字数上限：模型没填时从原文兜底读取；区间字数（如 1000—1200 字）取更大的上限 1200
          const outlineWordLimit = q.word_limit === undefined || q.word_limit === null ? NaN : Number(q.word_limit)
          let skeletonWordLimit = Number.isFinite(outlineWordLimit) && outlineWordLimit > 0 ? Math.floor(outlineWordLimit) : null
          if (!skeletonWordLimit) {
            const inferredLimit = wordLimitFromText(
              [q.title || '', q.stem || '', Array.isArray(q.requirements) ? q.requirements.join('\n') : ''].join('\n')
            )
            if (inferredLimit) {
              skeletonWordLimit = inferredLimit
              setNotes.push(`【${label}·${qNo}】字数上限按原文区间/上限取 ${inferredLimit} 字，请核对`)
            }
          }
          const skeleton = {
            question_no: qNo,
            title: q.title || '',
            question_type: q.question_type || '',
            subtype: q.subtype || '',
            elements: Array.isArray(q.elements) ? q.elements : [],
            material_scope: q.material_scope || '',
            context: q.context && typeof q.context === 'object' ? q.context : {},
            total_score: q.total_score === undefined ? null : q.total_score,
            word_limit: skeletonWordLimit,
            stem: q.stem || '',
            requirements: Array.isArray(q.requirements) ? q.requirements : []
          }
          setStandardizing({
            busy: true,
            stage: `第 3 步 / 3：正在整理「${label}」${skeleton.question_no}（${qi + 1} / ${totalQ}）的参考答案与采分点…`,
            error: null
          })
          let detail = null
          const questionCall = await requestQuestionDetailWithRetry(docs, set, roles, skeleton)
          if (questionCall.error) {
            const error = questionCall.error
            const retryNote = questionCall.attempts > 1 ? `，已自动重试 ${questionCall.attempts - 1} 次仍失败` : ''
            setNotes.push(
              `【${label}·${skeleton.question_no}】答案/采分点整理失败（${(error && error.code) || 'FAILED'}${retryNote}）：${
                (error && error.message) || '请手工录入或稍后点「AI 归纳采分点」'
              }`
            )
          } else {
            const res = questionCall.res
            detail = res && res.question ? res.question : null
            if (questionCall.attempts > 1) {
              setNotes.push(
                `【${label}·${skeleton.question_no}】AI 首次返回无法解析，已自动重试并成功整理参考答案与采分点`
              )
            }
            ;(res && Array.isArray(res.notes) ? res.notes : []).forEach((n) => {
              if (String(n || '').trim()) setNotes.push(`【${label}·${skeleton.question_no}】${n}`)
            })
          }
          const rules = detail && detail.rubric && Array.isArray(detail.rubric.rules) ? detail.rubric.rules : []
          const rubricNotes =
            detail && detail.rubric && Array.isArray(detail.rubric.notes) ? detail.rubric.notes.slice() : []
          questions.push({
            question_no: skeleton.question_no,
            title: skeleton.title,
            question_type: skeleton.question_type,
            subtype: skeleton.subtype,
            elements: skeleton.elements,
            material_scope: skeleton.material_scope,
            context: skeleton.context,
            total_score: skeleton.total_score,
            word_limit: skeleton.word_limit,
            stem: skeleton.stem,
            requirements: skeleton.requirements,
            reference_answer: (detail && detail.reference_answer) || '',
            analysis: (detail && detail.analysis) || '',
            intent_note: (detail && detail.intent_note) || '',
            source: Object.assign({ file: '', page: null, raw_excerpt: '' }, q.source || {}),
            rubric: {
              title: (detail && detail.rubric && detail.rubric.title) || '',
              source: (detail && detail.rubric && detail.rubric.source) || (rules.length ? 'text' : 'none'),
              notes: rubricNotes,
              rules: rules
            }
          })
        }
        const packRaw = {
          schema: PACK_SCHEMA,
          set_label: outline.set_label || label,
          paper: Object.assign(
            { title: '', year: '', province: '', exam_type: '', source: '' },
            outline.paper || {},
            { material_text: materialText }
          ),
          materials: [],
          questions: questions
        }
        packs.push(forcePendingPack(packRaw, label))
      }

      if (!packs.length) {
        setStandardizing({
          busy: false,
          stage: '',
          error: {
            code: 'NO_PACKS',
            message:
              'AI 没有归并出任何标准包：\n' +
              setNotes.map((n) => '· ' + n).join('\n') +
              '\n可改用单文件规则清洗/手工录入，或减少文档数量后重试。'
          }
        })
        return
      }

      // 汇总提示分条换行：AI 归类逐份一行、结果说明一行、AI 说明逐条一行（避免连成一大段）
      const notes = planNotes.concat(setNotes)
      const noticeLines = []
      if (roles.length) {
        noticeLines.push('AI 归类：')
        roles.forEach((r) => {
          noticeLines.push(`· ${r.name} → ${DOC_ROLE_LABEL[r.role] || r.role}${r.note ? '（' + r.note + '）' : ''}`)
        })
      }
      noticeLines.push(
        `综合清洗出 ${packs.length} / ${sets.length} 份标准包（采分点均标「待确认」：请逐题核对后再点「确认本题全部采分点」才可入库）`
      )
      if (notes.length) {
        noticeLines.push('AI 说明：')
        notes.forEach((n) => noticeLines.push(`· ${n}`))
      }
      const key = 'std#' + Date.now() + '#' + Math.random().toString(36).slice(2, 6)
      const combined = {
        key: key,
        fileName: `综合清洗（${docs.length} 份文档：${docs.map((d) => d.name).join('、')}）`.slice(0, 130),
        busy: false,
        progress: '',
        error: null,
        rawText: '',
        notice: noticeLines.join('\n'),
        packs: packs,
        active: 0,
        importing: false,
        importProgress: '',
        importResults: null,
        importError: null,
        importedPaperIds: {},
        importedQNos: {}
      }
      // 综合清洗已按套归并了这批文档：原来的单文件清洗卡片只是中间结果，会被组合卡完整覆盖；
      // 不保留展示，避免同一批题在综合卡片与各原始卡片里重复出现（综合失败时原卡片仍在）。
      setJobs((prev) =>
        [combined].concat(prev.filter((job) => !(job.rawText && String(job.rawText).trim())))
      )
      setStandardizing({ busy: false, stage: '', error: null })
    } catch (error) {
      setStandardizing({
        busy: false,
        stage: '',
        error: { code: (error && error.code) || 'STANDARDIZE_FAILED', message: (error && error.message) || '综合清洗失败' }
      })
    }
  }

  const importingRef = useRef(false)

  function questionHasAiBusy(job) {
    return (job.packs || []).some((pack) =>
      (pack.questions || []).some((q) => q.aiRubric && q.aiRubric.busy)
    )
  }

  async function handleAiRubric(key, packIndex, qIndex) {
    const job = jobs.find((item) => item.key === key)
    if (!job) return
    const pack = job.packs[packIndex]
    const question = pack && pack.questions[qIndex]
    if (!question) return
    if (job.importing) {
      patchJob(key, {
        importError: { code: 'IMPORT_BUSY', message: '正在入库，请等待完成后再用 AI 归纳采分点' }
      })
      return
    }
    // 已有采分点时先确认是否替换，且不静默清空原规则
    const existingRules = (question.rubric && Array.isArray(question.rubric.rules)) ? question.rubric.rules : []
    if (existingRules.length > 0) {
      const ok = await confirmAction({
        title: '本题已有采分点',
        content: `本题已有 ${existingRules.length} 条采分点。AI 归纳结果会新增为「待确认」并保留原规则；是否继续？`,
        okText: '继续归纳',
        cancelText: '取消'
      })
      if (!ok) return
    }
    patchJob(key, (prev) => {
      const packs = prev.packs.map((item, i) => {
        if (i !== packIndex) return item
        const questions = item.questions.map((q, qi) =>
          qi === qIndex
            ? Object.assign({}, q, { aiRubric: { busy: true, error: null } })
            : q
        )
        return Object.assign({}, item, { questions })
      })
      return { packs }
    })
    try {
      const data = await inferRubricForQuestion({
        question_no: question.question_no,
        title: question.title,
        question_type: question.question_type,
        total_score: question.total_score,
        word_limit: question.word_limit,
        stem: question.stem,
        requirements: question.requirements,
        reference_answer: question.reference_answer,
        analysis: question.analysis,
        intent_note: question.intent_note
      })
      patchPack(key, key, packIndex, (item) => {
        // 请求期间题目可能被删除/新增：按 question_no 定位，找不到就丢弃结果，避免写错题
        const targetIndex = item.questions.findIndex(
          (q) => String(q.question_no).trim() === String(question.question_no).trim()
        )
        if (targetIndex < 0) return item
        const applied = applyAiRules(item, targetIndex, {
          rules: (data && data.rules) || [],
          notes: (data && data.notes) || [],
          model: (data && data.model) || ''
        })
        const questions = applied.questions.map((q, qi) =>
          qi === targetIndex ? Object.assign({}, q, { aiRubric: { busy: false, error: null } }) : q
        )
        return Object.assign({}, applied, { questions })
      })
    } catch (error) {
      patchJob(key, (prev) => {
        const packs = prev.packs.map((item, i) => {
          if (i !== packIndex) return item
          const questions = item.questions.map((q, qi) =>
            qi === qIndex
              ? Object.assign({}, q, {
                  aiRubric: {
                    busy: false,
                    error: {
                      code: (error && error.code) || 'AI_RUBRIC_FAILED',
                      message: (error && error.message) || 'AI 归纳采分点失败'
                    }
                  }
                })
              : q
          )
          return Object.assign({}, item, { questions })
        })
        return { packs }
      })
    }
  }

  /**
   * 点「并入试卷库」——以试卷维度记录：
   * 1. 首次点击先创建试卷（之后所有题沿用同一份试卷，不重复建卷）；
   * 2. 满足入库条件的题照常 createQuestion + importRubric + 绑定题目；
   * 3. 不满足条件的题不再静默跳过：通过 question.draftSave 以「待修改」草稿存进
   *    questions 表并归属这份试卷，进入试卷页可修改；全部试卷列表会标出「待修改 N 题」；
   * 4. 本页已改齐并再次点击时：已入库题跳过；草稿题同步最新内容并走严格确认入库或更新草稿。
   */
  async function importPack(key, packIndex, options) {
    if (importingRef.current) return
    const job = jobs.find((item) => item.key === key)
    if (!job || job.importing) return
    if (questionHasAiBusy(job)) {
      patchJob(key, {
        importError: { code: 'AI_BUSY', message: '有 AI 归纳采分点尚未返回，请等待完成后再并入试卷库' }
      })
      return
    }
    const pack = job.packs[packIndex]
    if (!pack) return
    if (!String(pack.paper.title || '').trim()) {
      patchJob(key, {
        importError: { code: 'PAPER_TITLE_MISSING', message: '请先在标准包里填写试卷标题，再并入试卷库' }
      })
      return
    }
    if (!Array.isArray(pack.questions) || !pack.questions.length) {
      patchJob(key, {
        importError: { code: 'NO_QUESTIONS', message: '标准包里还没有题目：请先添加题目或重新清洗' }
      })
      return
    }

    const questionOnlyMode = Boolean(options && options.questionOnly)
    const paperIds = Object.assign({}, job.importedPaperIds || {})
    const qNosByPack = Object.assign({}, job.importedQNos || {})
    const refs = Object.assign({}, qNosByPack[packIndex] || {})

    const questionStates = pack.questions.map((q, i) => {
      const blocking = questionIssues(pack, i).blocking
      const qNo = String(q.question_no || 'Q' + (i + 1)).trim()
      const ref = importedRefOf(refs, qNo)
      return {
        qIndex: i,
        q,
        qNo,
        blocking,
        ready: blocking.length === 0,
        rubricOnly: rubricOnlyBlocking({ blocking }).length > 0,
        ref,
        already: Boolean(ref && ref.state === 'created')
      }
    })
    // 「只导入题目」：题面齐全、只差采分点的题直接建为正式题目（不建采分点，稍后在试卷详情补）；
    // 之前已录成「待修改」草稿的同类题也会同步最新内容后转正（不重复建题）。
    const questionOnlyStates = questionOnlyMode
      ? questionStates.filter((s) => !s.ready && !s.already && s.rubricOnly)
      : []
    const pendingStates = questionStates.filter((s) => !s.ready && !s.already && !questionOnlyStates.includes(s))
    const readyStates = questionStates.filter((s) => s.ready && !s.already)
    if (!pendingStates.length && !readyStates.length && !questionOnlyStates.length) {
      patchJob(key, {
        importError: {
          code: 'ALL_IMPORTED',
          message: '本包题目已全部入库，无需重复并入；可进入试卷页查看或继续修改。'
        }
      })
      return
    }

    patchJob(key, {
      importing: true,
      importError: null,
      importResults: null,
      importProgress: paperIds[packIndex] ? '正在沿用已建试卷写入题目…' : '正在创建试卷…'
    })

    importingRef.current = true
    try {
      await runImportPack(key, packIndex, pack, paperIds, qNosByPack, refs, readyStates, pendingStates, questionOnlyStates)
    } finally {
      importingRef.current = false
    }
  }

  async function runImportPack(key, packIndex, pack, paperIds, qNosByPack, refs, readyStates, pendingStates, questionOnlyStates) {
    let paperId = paperIds[packIndex] || ''
    if (!paperId) {
      try {
        const created = await createPaper(paperPayloadFromPack(pack))
        paperId = idOf(created)
        if (!paperId) throw Object.assign(new Error('试卷创建成功但未返回试卷 ID'), { code: 'PAPER_ID_MISSING' })
        paperIds[packIndex] = paperId
        patchJob(key, { importedPaperIds: paperIds })
      } catch (error) {
        patchJob(key, {
          importing: false,
          importProgress: '',
          importError: {
            code: (error && error.code) || 'PAPER_CREATE_FAILED',
            message: (error && error.message) || '创建试卷失败'
          }
        })
        return
      }
    }

    const results = []
    const updatedRefs = Object.assign({}, refs)
    const saveRef = (qNo, refValue) => {
      updatedRefs[qNo] = refValue
      qNosByPack[packIndex] = Object.assign({}, updatedRefs)
      patchJob(key, { importedQNos: qNosByPack })
    }

    // 1) 满足条件的题：正式入库（导向同一份试卷）
    for (let n = 0; n < readyStates.length; n += 1) {
      const state = readyStates[n]
      const qi = state.qIndex
      const qNo = state.qNo
      const existingRef = state.ref
      patchJob(key, { importProgress: `正在入库 ${qNo}（${n + 1} / ${readyStates.length}）…` })
      try {
        if (existingRef && existingRef.state === 'draft' && existingRef.question_id) {
          // 之前以草稿记录过，现在在标准包里改齐了：同步内容后走严格确认入库
          await saveQuestionDraft(
            Object.assign({ question_id: existingRef.question_id }, draftPayloadFromPackQuestion(pack, qi, paperId))
          )
          const finalized = await finalizeDraftQuestion(existingRef.question_id, { mode: 'strict' })
          saveRef(qNo, {
            question_id: existingRef.question_id,
            state: 'created',
            rubric_id: (finalized && finalized.rubric_id) || '',
            rubric_version: (finalized && finalized.rubric_version) || null
          })
          results.push({
            question_no: qNo,
            status: 'created',
            question_id: existingRef.question_id,
            rubric_id: (finalized && finalized.rubric_id) || '',
            rubric_version: (finalized && finalized.rubric_version) || null,
            from_draft: true
          })
          continue
        }
        // 先构建并写入采分点，再建题并直接绑定：建题失败也不会留下「未绑定采分点的正式题」
        const rubricId = sanitizeRubricId(paperId, qNo)
        const version = await nextRubricVersion(rubricId)
        const built = rubricFromPackQuestion(pack, qi, { rubric_id: rubricId, version })
        if (!built.passed || !built.rubric) {
          throw Object.assign(new Error((built.violations[0] && built.violations[0].message) || '采分点校验未通过'), {
            code: (built.violations[0] && built.violations[0].code) || 'RUBRIC_INVALID'
          })
        }
        const imported = await importRubric({ rubric: built.rubric, source: 'pack_clean' })
        const actualVersion = (imported && imported.version) || version
        const createdQuestion = await createQuestion(
          Object.assign({ paper_id: paperId, rubric_id: rubricId, rubric_version: actualVersion }, questionPayloadFromPack(pack, qi))
        )
        const qid = idOf(createdQuestion)
        if (!qid) throw Object.assign(new Error('题目创建成功但未返回题目 ID'), { code: 'QUESTION_ID_MISSING' })
        saveRef(qNo, { question_id: qid, state: 'created', rubric_id: rubricId, rubric_version: actualVersion })
        results.push({
          question_no: qNo,
          status: 'created',
          question_id: qid,
          rubric_id: rubricId,
          rubric_version: actualVersion
        })
      } catch (error) {
        // 入库中途失败（如采分点异常）：转存为「待修改」草稿，不丢题
        let draftId = existingRef && existingRef.question_id ? existingRef.question_id : ''
        let draftError = null
        try {
          const payload = draftPayloadFromPackQuestion(pack, qi, paperId)
          payload.pending_note =
            ((error && error.message) || '入库失败') + (error && error.code ? ' [' + error.code + ']' : '')
          const saved = draftId
            ? await saveQuestionDraft(Object.assign({ question_id: draftId }, payload))
            : await saveQuestionDraft(payload)
          draftId = idOf(saved) || draftId
          if (draftId) saveRef(qNo, { question_id: draftId, state: 'draft' })
        } catch (saveError) {
          draftError = saveError
        }
        results.push({
          question_no: qNo,
          status: draftId ? 'draft' : 'failed',
          question_id: draftId || undefined,
          code: draftId
            ? (error && error.code) || 'IMPORT_FAILED_DRAFTED'
            : (draftError && draftError.code) || (error && error.code) || 'QUESTION_IMPORT_FAILED',
          message: draftId
            ? '入库未通过，已记录为待修改：' + ((error && error.message) || '导入失败')
            : ((draftError || error) && (draftError || error).message) || '导入失败'
        })
      }
    }

    // 1.5) 「只导入题目」：题面齐全、只差采分点的题直接建为正式题目（不绑定采分点，稍后在试卷详情逐题补）
    for (let n = 0; n < questionOnlyStates.length; n += 1) {
      const state = questionOnlyStates[n]
      const qi = state.qIndex
      const qNo = state.qNo
      patchJob(key, { importProgress: `正在只建题 ${qNo}（${n + 1} / ${questionOnlyStates.length}）…` })
      try {
        const existingRef = state.ref
        if (existingRef && existingRef.state === 'draft' && existingRef.question_id) {
          // 之前以草稿记录过：同步最新内容后按「只导入题目」转正（不建采分点）
          await saveQuestionDraft(
            Object.assign({ question_id: existingRef.question_id }, draftPayloadFromPackQuestion(pack, qi, paperId))
          )
          await finalizeDraftQuestion(existingRef.question_id, { mode: 'question_only' })
          saveRef(qNo, {
            question_id: existingRef.question_id,
            state: 'created',
            rubric_id: '',
            rubric_version: null,
            question_only: true
          })
          results.push({
            question_no: qNo,
            status: 'created',
            question_id: existingRef.question_id,
            rubric_id: '',
            rubric_version: null,
            question_only: true,
            from_draft: true,
            message: '未建采分点：请到试卷详情逐题「导入采分点」后再发布作业'
          })
          continue
        }
        const createdQuestion = await createQuestion(Object.assign({ paper_id: paperId }, questionPayloadFromPack(pack, qi)))
        const qid = idOf(createdQuestion)
        if (!qid) throw Object.assign(new Error('题目创建成功但未返回题目 ID'), { code: 'QUESTION_ID_MISSING' })
        saveRef(qNo, { question_id: qid, state: 'created', rubric_id: '', rubric_version: null, question_only: true })
        results.push({
          question_no: qNo,
          status: 'created',
          question_id: qid,
          rubric_id: '',
          rubric_version: null,
          question_only: true,
          message: '未建采分点：请到试卷详情逐题「导入采分点」后再发布作业'
        })
      } catch (error) {
        // 只建题失败也不丢：转存为「待修改」草稿（复用同一份试卷）
        let draftId = ''
        let draftError = null
        try {
          const payload = draftPayloadFromPackQuestion(pack, qi, paperId)
          payload.pending_note =
            '只建题失败：' + ((error && error.message) || '导入失败') + (error && error.code ? ' [' + error.code + ']' : '')
          const saved = await saveQuestionDraft(payload)
          draftId = idOf(saved)
          if (draftId) saveRef(qNo, { question_id: draftId, state: 'draft' })
        } catch (saveError) {
          draftError = saveError
        }
        results.push({
          question_no: qNo,
          status: draftId ? 'draft' : 'failed',
          question_id: draftId || undefined,
          code: draftId
            ? (error && error.code) || 'QUESTION_ONLY_FAILED_DRAFTED'
            : (draftError && draftError.code) || (error && error.code) || 'QUESTION_IMPORT_FAILED',
          message: draftId
            ? '只建题未通过，已记录为待修改：' + ((error && error.message) || '导入失败')
            : ((draftError || error) && (draftError || error).message) || '只建题失败'
        })
      }
    }

    // 2) 不满足条件的题：以「待修改」草稿记录到同一份试卷
    for (let n = 0; n < pendingStates.length; n += 1) {
      const state = pendingStates[n]
      const qi = state.qIndex
      const qNo = state.qNo
      patchJob(key, { importProgress: `正在记录待修改 ${qNo}（${n + 1} / ${pendingStates.length}）…` })
      try {
        const payload = draftPayloadFromPackQuestion(pack, qi, paperId)
        payload.pending_note = blockingText(state.blocking).slice(0, 400)
        const existingRef = state.ref
        const saved =
          existingRef && existingRef.question_id
            ? await saveQuestionDraft(Object.assign({ question_id: existingRef.question_id }, payload))
            : await saveQuestionDraft(payload)
        const draftId = idOf(saved) || (existingRef && existingRef.question_id) || ''
        if (!draftId) throw Object.assign(new Error('草稿保存成功但未返回题目 ID'), { code: 'DRAFT_ID_MISSING' })
        saveRef(qNo, { question_id: draftId, state: 'draft' })
        results.push({
          question_no: qNo,
          status: 'draft',
          question_id: draftId,
          code: (state.blocking[0] && state.blocking[0].code) || 'NOT_READY',
          message: blockingText(state.blocking),
          issue_count: state.blocking.length
        })
      } catch (error) {
        results.push({
          question_no: qNo,
          status: 'failed',
          code: (error && error.code) || 'DRAFT_SAVE_FAILED',
          message: (error && error.message) || '记录待修改题失败'
        })
      }
    }

    const createdCount = results.filter((r) => r.status === 'created').length
    const questionOnlyRows = results.filter((r) => r.status === 'created' && r.question_only)
    const draftRows = results.filter((r) => r.status === 'draft')
    const failed = results.filter((r) => r.status === 'failed')
    const remaining = pack.questions.some((q, i) => {
      const qNo = String(q.question_no || 'Q' + (i + 1)).trim()
      const ref = importedRefOf(updatedRefs, qNo)
      return !(ref && ref.state === 'created')
    })
    patchJob(key, {
      importing: false,
      importProgress: '',
      importedPaperIds: paperIds,
      importedQNos: qNosByPack,
      importResults: {
        paperId,
        paperTitle: pack.paper.title,
        totalQuestions: pack.questions.length,
        created: createdCount,
        draftCount: draftRows.length,
        results,
        drafts: draftRows,
        questionOnly: questionOnlyRows,
        failed
      }
    })
    // 全部题都已入库：自动进入试卷页；仍有待修改题：留在本页展示结果并提示「进入试卷修改」，同时刷新全部试卷列表
    if (typeof onSaved === 'function') {
      if (failed.length === 0 && !remaining) onSaved(paperId)
      else onSaved(paperId, { navigate: false })
    }
  }

  function openPaperForEdit(paperId) {
    if (paperId && typeof onSaved === 'function') onSaved(paperId)
  }

  const readableCount = jobs.filter((job) => job.rawText && String(job.rawText).trim()).length
  // 有清洗输出（标准包或综合清洗提示）后，才显示「保存整页为图片」测试按钮
  const hasShotContent = jobs.some((job) => (job.packs && job.packs.length > 0) || Boolean(job.notice))

  /** 临时测试：把当前整个页面存成 PNG（截取前按钮自身会临时隐藏，截图完成后恢复） */
  async function handleSaveImage() {
    if (savingImage) return
    setSavingImage(true)
    setImageResult(null)
    try {
      const result = await savePageAsImage()
      setImageResult({
        ok: true,
        text: `已保存整页图片：${result.fileName}（${result.width} × ${result.height} 像素）`
      })
    } catch (error) {
      setImageResult({
        ok: false,
        code: (error && error.code) || 'SAVE_IMAGE_FAILED',
        text: '保存图片失败：' + ((error && error.message) || '未知错误')
      })
    } finally {
      setSavingImage(false)
    }
  }

  return (
    <Card className="admin-clean" style={{ marginBottom: 12 }}>
      {reloadNotice ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 8 }}
          message="应用刚刚更新过，页面已自动刷新；请重新选择文件上传（上传后仍会先清洗、逐题核对再入库）。"
        />
      ) : null}

      <div className="field">
        <Typography.Text className="field__label" strong style={{ display: 'block' }}>
          选择要清洗的原件（可一次多选相关文档：题本、评分标准、答案、解析…）
          <InfoTip title="文档清洗说明">
            非标准原件（解析册、真题合集、Word、扫描 PDF、以及配套的评分标准 / 答案 / 解析）先<strong>清洗成标准文件</strong>：
            支持<strong>一次提交多份相关文档</strong>——每份先按规则单独清洗预览；也可以点「综合清洗并归类」，
            由后台模型综合判断每份文档的用途（题本 / 评分标准 / 答案 / 解析），按「一套试卷＝一份标准包」归并，
            把题干 / 要求 / 分值 / 字数 / 参考答案 / 解析 / 采分点与来源各归其位。
            每个字段与采分点都能人工修改，采分点按原文抽不到的可以点「AI 归纳采分点」并标记<strong>待人工确认</strong>；
            可导出 <strong>JSON 标准包</strong>和 <strong>Markdown 校对稿</strong>；校验齐全的题可按题并入试卷库；
            没有采分点（或采分点待确认）但题面齐全的题，可点「只导入题目」先建正式题目、稍后在试卷详情逐题补采分点。
            <strong>不猜分值、不编题干；未确认的采分点不会入库。</strong>
          </InfoTip>
        </Typography.Text>
        <Upload
          multiple
          accept={PAPER_DOC_EXTENSIONS.join(',')}
          showUploadList={false}
          beforeUpload={(file, fileList) => {
            // 一次多选时 beforeUpload 会按文件逐个回调；只在最后一条触发一次批量处理
            if (file === fileList[fileList.length - 1]) handleFiles(fileList)
            return false
          }}
        >
          <Button type="primary" icon={<UploadOutlined />}>选择要清洗的原件（可多选）</Button>
        </Upload>
        <Typography.Text type="secondary" className="field__hint">
          支持 {PAPER_DOC_EXTENSIONS.join(' / ')}（扫描版 PDF 自动云端 OCR，不设页数上限）。
          清洗只读原件，不直接写库；入库发生在你逐项核对并点「并入试卷库」之后。
        </Typography.Text>
      </div>

      <div className="row" style={{ alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
        <Button
          type="primary"
          onClick={handleStandardize}
          loading={standardizing.busy}
          disabled={standardizing.busy || readableCount === 0}
        >
          {standardizing.busy
            ? standardizing.stage || 'AI 正在综合清洗（逐套逐题处理，题多时可能耗时数分钟）…'
            : `综合清洗并归类（${readableCount} 份文档 → 标准包）`}
        </Button>
        <InfoTip title="综合清洗并归类">
          把相关文档一次都选上后点这里：AI 会告诉你每份是什么用途、涉及哪几套卷，并把题本 + 评分标准 + 答案 +
          解析按套归并成标准包（采分点一律标「待确认」，核对确认后才可入库）。
        </InfoTip>
        {hasShotContent ? (
          <>
            <Button
              icon={<CameraOutlined />}
              onClick={handleSaveImage}
              loading={savingImage}
              disabled={standardizing.busy || savingImage}
              data-shot-hide="true"
            >
              {savingImage ? '正在生成图片…' : '保存整页为图片（测试）'}
            </Button>
            <InfoTip title="保存整页为图片（临时测试功能）">
              只是为了测试和调整页面方便而做的临时功能，不属于系统业务：把当前整个页面（侧栏、顶栏与清洗输出结果，含全部题目、
              采分点与校验/导入提示）保存为一张 PNG 图片。截图时这个按钮自身会隐藏。
            </InfoTip>
          </>
        ) : null}
      </div>

      {imageResult ? (
        <Alert
          type={imageResult.ok ? 'success' : 'error'}
          showIcon
          closable
          onClose={() => setImageResult(null)}
          style={{ marginBottom: 8 }}
          message={
            imageResult.ok ? (
              <span>{imageResult.text}</span>
            ) : (
              <span>
                <Typography.Text code>[{imageResult.code}]</Typography.Text> {imageResult.text}
              </span>
            )
          }
        />
      ) : null}

      {standardizing.error ? (
        <ErrorBanner
          error={standardizing.error}
          code={standardizing.error.code}
          message={standardizing.error.message}
          title="综合清洗失败"
        />
      ) : null}

      {jobs.length === 0 ? (
        <Typography.Paragraph type="secondary">
          还没有文件。上传解析册 PDF 或 Word 后，会生成「标准试卷包」预览：可校对、可导出、可按题入库。
        </Typography.Paragraph>
      ) : null}

      {jobs.map((job) => {
        const pack = job.packs[job.active] || null
        const report = pack ? validatePaperPack(pack) : null
        const importedRefs = (job.importedQNos || {})[job.active] || {}
        const questionRows = pack
          ? pack.questions.map((q, i) => {
              const qNo = String(q.question_no || 'Q' + (i + 1)).trim()
              const issues = questionIssues(pack, i)
              const ref = importedRefOf(importedRefs, qNo)
              return {
                qIndex: i,
                q,
                qNo,
                issues,
                ready: issues.ready,
                rubricOnly: rubricOnlyBlocking(issues).length > 0,
                ref,
                imported: Boolean(ref && ref.state === 'created'),
                drafted: Boolean(ref && ref.state === 'draft')
              }
            })
          : []
        const readyCount = questionRows.filter((row) => row.ready).length
        const readyToImportCount = questionRows.filter((row) => row.ready && !row.imported).length
        const pendingToRecordCount = questionRows.filter((row) => !row.ready && !row.imported).length
        const questionOnlyToImportCount = questionRows.filter((row) => row.rubricOnly && !row.imported).length
        const importedCount = questionRows.filter((row) => row.imported).length
        const draftedCount = questionRows.filter((row) => row.drafted && !row.imported).length
        const toFixRows = questionRows.filter((row) => !row.ready && !row.imported)
        const aiBusy = questionHasAiBusy(job)
        const packLevelIssues = report
          ? report.issues.filter((item) => !item.question_no)
          : []
        const pendingRuleCount = pack
          ? pack.questions.reduce(
              (acc, q) =>
                acc +
                (q.rubric && Array.isArray(q.rubric.rules)
                  ? q.rubric.rules.filter((r) => r.review_status !== PACK_REVIEW_STATUS.CONFIRMED).length
                  : 0),
              0
            )
          : 0
        const materialSections = pack ? splitMaterialSections(pack.paper.material_text).sections : []
        return (
          <Card
            key={job.key}
            size="small"
            title={<strong>文件：{job.fileName}</strong>}
            extra={
              <Button
                size="small"
                onClick={() => removeJob(job.key)}
                disabled={job.busy || job.importing || aiBusy}
              >
                移除
              </Button>
            }
            style={{ marginTop: 12 }}
          >
            {job.busy ? (
              <Alert
                type="info"
                showIcon
                role="status"
                style={{ marginBottom: 8 }}
                message={<strong>{job.progress || '正在处理…'}</strong>}
              />
            ) : null}

            {job.error ? (
              <ErrorBanner error={job.error} code={job.error.code} message={job.error.message} title="清洗失败" />
            ) : null}

            {job.notice && !job.busy ? (
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 8 }}
                message={<span style={{ whiteSpace: 'pre-line', lineHeight: 1.75 }}>{job.notice}</span>}
              />
            ) : null}

            {pack ? (
              <>
                {job.packs.length > 1 ? (
                  <Space wrap style={{ marginBottom: 8 }}>
                    {job.packs.map((item, index) => (
                      <Button
                        key={item.pack_id + '-' + index}
                        type={index === job.active ? 'primary' : 'default'}
                        size="small"
                        onClick={() =>
                          patchJob(job.key, { active: index, importError: null, importResults: null })
                        }
                        disabled={job.importing || aiBusy}
                      >
                        标准包 {index + 1}：{item.paper.title || '（未命名）'}（{item.questions.length} 题）
                      </Button>
                    ))}
                  </Space>
                ) : null}

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
                  <div className="field">
                    <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                      试卷标题 *
                    </Typography.Text>
                    <Input
                      value={pack.paper.title}
                      onChange={(event) => patchPack(job.key, job.key, job.active, (p) => updatePackPaper(p, 'title', event.target.value))}
                      disabled={job.importing}
                    />
                  </div>
                  <div className="field">
                    <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                      年份
                    </Typography.Text>
                    <Input
                      value={pack.paper.year}
                      onChange={(event) => patchPack(job.key, job.key, job.active, (p) => updatePackPaper(p, 'year', event.target.value))}
                      disabled={job.importing}
                    />
                  </div>
                  <div className="field">
                    <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                      省份
                    </Typography.Text>
                    <Input
                      value={pack.paper.province}
                      onChange={(event) => patchPack(job.key, job.key, job.active, (p) => updatePackPaper(p, 'province', event.target.value))}
                      disabled={job.importing}
                    />
                  </div>
                  <div className="field">
                    <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                      考试类型
                    </Typography.Text>
                    <Input
                      value={pack.paper.exam_type}
                      onChange={(event) => patchPack(job.key, job.key, job.active, (p) => updatePackPaper(p, 'exam_type', event.target.value))}
                      disabled={job.importing}
                    />
                  </div>
                  <div className="field">
                    <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                      来源
                    </Typography.Text>
                    <Input
                      value={pack.paper.source}
                      onChange={(event) => patchPack(job.key, job.key, job.active, (p) => updatePackPaper(p, 'source', event.target.value))}
                      disabled={job.importing}
                    />
                  </div>
                  <div className="field">
                    <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                      套别 / 分组
                    </Typography.Text>
                    <Input value={pack.set_label} readOnly />
                  </div>
                </div>

                <div className="field">
                  <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                    给定资料（清洗抽出 {report.stats.materialChars} 字；可修改/补录）
                  </Typography.Text>
                  <Input.TextArea
                    rows={6}
                    value={pack.paper.material_text}
                    placeholder="整套试卷共享的「给定资料 / 材料一、材料二…」原文；从上方上传的原件里复制粘贴到这里即可。"
                    onChange={(event) =>
                      patchPack(job.key, job.key, job.active, (p) => setPackMaterialText(p, event.target.value))
                    }
                    disabled={job.importing}
                  />
                  {materialSections.length > 1 ? (
                    <div style={{ marginTop: 8 }}>
                      <Typography.Text type="secondary" className="field__hint">
                        已识别到 {materialSections.length} 则材料：
                        {materialSections.map((s) => s.label).join(' / ')}
                        （入库后按这些标签并排展示；可在上方改标题或正文）
                      </Typography.Text>
                      <MaterialTabs text={pack.paper.material_text} />
                    </div>
                  ) : null}
                  {report.stats.materialChars === 0 ? (
                    <Typography.Text type="secondary" className="field__hint">
                      <strong style={{ color: '#b45309' }}>本次未抽出给定资料（0 字）。</strong>
                      请从上传文档里把「给定资料 / 材料一、材料二…」原文粘贴到上面（整套试卷共用一份）。
                    </Typography.Text>
                  ) : (
                    <Typography.Text type="secondary" className="field__hint">
                      这份资料会随试卷一起保存：点「并入试卷库」后，在「试卷库 → 进入试卷 → 给定资料原文」可查看和再修改；
                      发布作业后，学员在作业页题目上方也能看到。
                    </Typography.Text>
                  )}
                </div>

                <Alert
                  type={report.readyForImport ? 'info' : 'warning'}
                  showIcon
                  role="status"
                  style={{ marginBottom: 8 }}
                  message={
                    <strong>
                      标准包校验：{readyCount} / {pack.questions.length} 道题可入库
                      {report.blockingIssues.length ? `（还有 ${report.blockingIssues.length} 项待处理）` : '（全部齐全）'}
                    </strong>
                  }
                  description={
                    <>
                      {pendingRuleCount > 0 ? (
                        <p style={{ margin: '6px 0 0' }}>
                          <strong>还有 {pendingRuleCount} 条采分点「待确认」</strong>：逐条点「确认本条」，或点本题/本卷的
                          「确认全部采分点」按钮；确认前这些题不能并入试卷库。
                        </p>
                      ) : null}
                      {toFixRows.length ? (
                        <div style={{ margin: '6px 0 0' }}>
                          <strong style={{ color: '#b91c1c' }}>
                            有 {toFixRows.length} 道题未满足入库条件（点「并入试卷库」后会照常入库已就绪题，并把这几题作为「待修改」记录到试卷，不会丢失）：
                          </strong>
                          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                            {toFixRows.map((row) => (
                              <li key={`fix-${job.key}-${row.qIndex}`} style={{ marginBottom: 4 }}>
                                第 {row.qIndex + 1} 题 <Typography.Text className="mono">{row.qNo}</Typography.Text>：
                                {blockingText(row.issues.blocking)}{' '}
                                <Button
                                  size="small"
                                  onClick={() => scrollToQuestion(job.key, row.qIndex)}
                                >
                                  定位修改
                                </Button>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                      {packLevelIssues.length ? (
                        <ul className="muted" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                          {packLevelIssues.slice(0, 12).map((item, index) => (
                            <li key={`pack-issue-${job.key}-${index}`}>
                              <Typography.Text className="mono">{item.code}</Typography.Text> {item.message}
                            </li>
                          ))}
                          {packLevelIssues.length > 12 ? <li>…另有 {packLevelIssues.length - 12} 条</li> : null}
                        </ul>
                      ) : null}
                    </>
                  }
                />

                <Space wrap style={{ marginBottom: 8 }}>
                  <Button
                    size="small"
                    onClick={() =>
                      patchPack(job.key, job.key, job.active, (p) => addPackQuestion(p, emptyPackQuestion(p.questions.length)))
                    }
                    disabled={job.importing || aiBusy}
                  >
                    ＋ 添加题目
                  </Button>
                  <Button
                    type="primary"
                    size="small"
                    onClick={() => patchPack(job.key, job.key, job.active, (p) => confirmPackAllRules(p))}
                    disabled={job.importing || aiBusy || pendingRuleCount === 0}
                  >
                    {pendingRuleCount > 0
                      ? `一键确认全部采分点（${pendingRuleCount} 条待确认）`
                      : '全部采分点已确认'}
                  </Button>
                  <Button
                    type="primary"
                    size="small"
                    onClick={() => importPack(job.key, job.active)}
                    loading={job.importing}
                    disabled={
                      job.importing ||
                      aiBusy ||
                      !pack.paper.title.trim() ||
                      (readyToImportCount === 0 && pendingToRecordCount === 0)
                    }
                  >
                    {job.importing
                      ? job.importProgress || '正在导入…'
                      : readyToImportCount === 0 && pendingToRecordCount === 0
                        ? `本题已全部入库（${importedCount} 道）`
                        : readyToImportCount > 0 && pendingToRecordCount > 0
                          ? `并入试卷库（入库 ${readyToImportCount} 题 + 记录 ${pendingToRecordCount} 题待修改）`
                          : readyToImportCount > 0
                            ? `并入试卷库（导入 ${readyToImportCount} 道就绪题）`
                            : `记录 ${pendingToRecordCount} 道待修改题到试卷`}
                  </Button>
                  {questionOnlyToImportCount > 0 ? (
                    <Button
                      size="small"
                      onClick={() => importPack(job.key, job.active, { questionOnly: true })}
                      disabled={job.importing || aiBusy || !pack.paper.title.trim()}
                    >
                      只导入题目（{questionOnlyToImportCount} 题，采分点后补）
                    </Button>
                  ) : null}
                  {questionOnlyToImportCount > 0 ? (
                    <InfoTip title="只导入题目">
                      只差采分点（缺采分点 / 未确认 / 未闭合）的题，题面已齐全时可先建为正式题目（不绑定采分点）；
                      入库后到试卷详情逐题「导入采分点」，发布作业前必须绑定。仍需走「并入试卷库」核对采分点的题不会被跳过。
                    </InfoTip>
                  ) : null}
                </Space>

                {job.importError ? (
                  <ErrorBanner
                    error={job.importError}
                    code={job.importError.code}
                    message={job.importError.message}
                    title="并入试卷库失败"
                  />
                ) : null}

                {job.importResults ? (
                  <Alert
                    type={
                      job.importResults.failed.length || (job.importResults.drafts || []).length
                        ? 'warning'
                        : 'info'
                    }
                    showIcon
                    role="status"
                    style={{ marginBottom: 8 }}
                    message={
                      <div>
                        <p>
                          <strong>已写入试卷库</strong>：{job.importResults.paperTitle} 已入库{' '}
                          {job.importResults.created} / {job.importResults.totalQuestions} 道题
                          {(job.importResults.questionOnly || []).length > 0
                            ? `（其中 ${job.importResults.created - job.importResults.questionOnly.length} 道含采分点并已绑定，${
                                job.importResults.questionOnly.length
                              } 道只建了题目、未绑定采分点）。`
                            : '（含采分点并已绑定题目）。'}
                          {(job.importResults.drafts || []).length > 0
                            ? ` 另有 ${job.importResults.drafts.length} 道题未满足入库条件，已作为「待修改」记录到这份试卷（全部试卷里可进入试卷修改）。`
                            : job.importResults.failed.length === 0
                              ? ' 已全部入库。'
                              : ' 部分题目未能记录，请看下列明细（不自动重试）。'}
                          {(job.importResults.questionOnly || []).length > 0
                            ? ` 只建题的 ${job.importResults.questionOnly.length} 道题请到试卷详情逐题「导入采分点」（发布作业前必须绑定）。`
                            : ''}
                        </p>
                        {(job.importResults.drafts || []).length > 0 ? (
                          <div style={{ marginTop: 6 }}>
                            <strong>
                              待修改题目（{job.importResults.drafts.length} 道，归属同一试卷，未入库、可发题前必须处理）：
                            </strong>
                            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                              {job.importResults.drafts.map((r) => {
                                const row = questionRows.find((item) => item.qNo === r.question_no)
                                return (
                                  <li key={`imp-draft-${job.key}-${r.question_no}`} style={{ marginBottom: 4 }}>
                                    第 {row ? row.qIndex + 1 : '?'} 题 <Typography.Text className="mono">{r.question_no}</Typography.Text>：
                                    <Typography.Text className="mono">{r.code}</Typography.Text> {r.message}
                                  </li>
                                )
                              })}
                            </ul>
                            <div className="row" style={{ marginTop: 8 }}>
                              <Button
                                type="primary"
                                size="small"
                                onClick={() => openPaperForEdit(job.importResults.paperId)}
                              >
                                进入试卷修改（{job.importResults.drafts.length} 道待修改）
                              </Button>
                              <Typography.Text type="secondary">
                                也可点「试卷库 → 全部试卷」里这份试卷的「进入试卷」——列表中会标出待修改数量。
                              </Typography.Text>
                            </div>
                          </div>
                        ) : null}
                        {job.importResults.failed.length ? (
                          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                            {job.importResults.failed.map((r) => (
                              <li key={`imp-fail-${job.key}-${r.question_no}`}>
                                {r.question_no}：<Typography.Text className="mono">{r.code}</Typography.Text> {r.message}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                    }
                  />
                ) : null}

                {pack.questions.map((q, qIndex) => {
                  const issues = questionIssues(pack, qIndex)
                  const sum = rubricSum(q)
                  const closed = q.total_score > 0 && Math.abs(sum.sum - q.total_score) < 1e-6
                  const ai = q.aiRubric || { busy: false, error: null }
                  return (
                    <Card
                      key={`pack-q-${job.key}-${qIndex}`}
                      id={'clean-question-' + encodeURIComponent(job.key) + '-' + qIndex}
                      size="small"
                      style={{
                        border: '1px solid ' + (issues.ready ? '#cbd5e1' : '#f87171'),
                        background: issues.ready ? '#ffffff' : '#fff7f7',
                        marginTop: 10
                      }}
                      title={
                        <Space size={6} wrap>
                          <strong>
                            第 {qIndex + 1} 题：{q.question_no} {q.title || ''}
                          </strong>
                          {(() => {
                            const ref = importedRefOf(importedRefs, String(q.question_no || 'Q' + (qIndex + 1)).trim())
                            if (ref && ref.state === 'created') {
                              return (
                                <Tag color="green" style={{ marginLeft: 6 }}>
                                  {ref.question_only ? '已入库（采分点待补）' : '已入库'}
                                </Tag>
                              )
                            }
                            if (ref && ref.state === 'draft') {
                              return <Tag color="orange" style={{ marginLeft: 6 }}>已记录为待修改</Tag>
                            }
                            return issues.ready ? (
                              <Tag color="blue" style={{ marginLeft: 6 }}>可入库</Tag>
                            ) : (
                              <Tag color="orange" style={{ marginLeft: 6 }}>待补填/待确认</Tag>
                            )
                          })()}
                        </Space>
                      }
                      extra={
                        <Button
                          size="small"
                          onClick={() => patchPack(job.key, job.key, job.active, (p) => removePackQuestion(p, qIndex))}
                          disabled={job.importing || aiBusy}
                        >
                          删除本题
                        </Button>
                      }
                    >
                      {(() => {
                        const subMeta = q.subtype ? getSubtypeMeta(q.subtype) : null
                        const elementLabels = (q.elements || [])
                          .map((code) => (ANSWER_ELEMENTS.find((e) => e.code === code) || {}).label)
                          .filter(Boolean)
                        const scopeLabel = (MATERIAL_SCOPES.find((s) => s.code === q.material_scope) || {}).label
                        const ctx = q.context && typeof q.context === 'object' ? q.context : {}
                        const ctxParts = Object.entries(ctx)
                          .filter(([, v]) => String(v || '').trim())
                          .map(([k, v]) => ({ doc_type: '文种', identity: '身份', audience: '对象', purpose: '目的' }[k] + '：' + v))
                        if (!subMeta && !elementLabels.length && !scopeLabel && !ctxParts.length) return null
                        return (
                          <Typography.Paragraph type="secondary" style={{ margin: '4px 0 0', fontSize: 12 }}>
                            标准类目：
                            {subMeta ? `子类 ${subMeta.label}（${subMeta.code}）` : '子类未识别'}
                            {elementLabels.length ? ` · 要素 ${elementLabels.join('/')}` : ''}
                            {scopeLabel ? ` · 材料 ${scopeLabel}` : ''}
                            {ctxParts.length ? ` · ${ctxParts.join('；')}` : ''}
                          </Typography.Paragraph>
                        )
                      })()}

                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8, marginTop: 6 }}>
                        <div className="field">
                          <Typography.Text className="field__label" strong style={{ display: 'block' }}>题号 *</Typography.Text>
                          <Input
                            value={q.question_no}
                            onChange={(event) =>
                              patchPack(job.key, job.key, job.active, (p) =>
                                updatePackQuestion(p, qIndex, 'question_no', event.target.value)
                              )
                            }
                            disabled={job.importing}
                          />
                        </div>
                        <div className="field">
                          <Typography.Text className="field__label" strong style={{ display: 'block' }}>短标题</Typography.Text>
                          <Input
                            value={q.title}
                            onChange={(event) =>
                              patchPack(job.key, job.key, job.active, (p) =>
                                updatePackQuestion(p, qIndex, 'title', event.target.value)
                              )
                            }
                            disabled={job.importing}
                          />
                        </div>
                        <div className="field">
                          <Typography.Text className="field__label" strong style={{ display: 'block' }}>题型</Typography.Text>
                          <Select
                            style={{ width: '100%' }}
                            value={q.question_type}
                            onChange={(value) =>
                              patchPack(job.key, job.key, job.active, (p) =>
                                updatePackQuestion(p, qIndex, 'question_type', value)
                              )
                            }
                            disabled={job.importing}
                            options={TYPE_OPTIONS.map((type) => ({
                              value: type,
                              label: QUESTION_TYPE_LABEL[type] || type
                            }))}
                          />
                        </div>
                        <div className="field">
                          <Typography.Text className="field__label" strong style={{ display: 'block' }}>满分 *</Typography.Text>
                          <Input
                            inputMode="decimal"
                            value={q.total_score === null || q.total_score === undefined ? '' : String(q.total_score)}
                            onChange={(event) =>
                              patchPack(job.key, job.key, job.active, (p) =>
                                updatePackQuestion(p, qIndex, 'total_score', event.target.value)
                              )
                            }
                            placeholder="原文写明才自动填"
                            disabled={job.importing}
                          />
                        </div>
                      </div>

                      <div className="field" style={{ maxWidth: 200 }}>
                        <Typography.Text className="field__label" strong style={{ display: 'block' }}>字数上限</Typography.Text>
                        <Input
                          inputMode="numeric"
                          value={q.word_limit === null || q.word_limit === undefined ? '' : String(q.word_limit)}
                          onChange={(event) =>
                            patchPack(job.key, job.key, job.active, (p) =>
                              updatePackQuestion(p, qIndex, 'word_limit', event.target.value)
                            )
                          }
                          disabled={job.importing}
                        />
                      </div>

                      <div className="field">
                        <Typography.Text className="field__label" strong style={{ display: 'block' }}>题干 *</Typography.Text>
                        <Input.TextArea
                          rows={3}
                          value={q.stem}
                          onChange={(event) =>
                            patchPack(job.key, job.key, job.active, (p) =>
                              updatePackQuestion(p, qIndex, 'stem', event.target.value)
                            )
                          }
                          disabled={job.importing}
                        />
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
                        <div className="field">
                          <Typography.Text className="field__label" strong style={{ display: 'block' }}>要求（每行一条）</Typography.Text>
                          <Input.TextArea
                            rows={3}
                            value={requirementsToText(q)}
                            onChange={(event) =>
                              patchPack(job.key, job.key, job.active, (p) =>
                                updatePackQuestionRequirements(p, qIndex, event.target.value)
                              )
                            }
                            disabled={job.importing}
                          />
                        </div>
                        <div className="field">
                          <Typography.Text className="field__label" strong style={{ display: 'block' }}>参考答案</Typography.Text>
                          <Input.TextArea
                            rows={3}
                            value={q.reference_answer}
                            onChange={(event) =>
                              patchPack(job.key, job.key, job.active, (p) =>
                                updatePackQuestion(p, qIndex, 'reference_answer', event.target.value)
                              )
                            }
                            disabled={job.importing}
                          />
                        </div>
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
                        <div className="field">
                          <Typography.Text className="field__label" strong style={{ display: 'block' }}>解析</Typography.Text>
                          <Input.TextArea
                            rows={2}
                            value={q.analysis}
                            onChange={(event) =>
                              patchPack(job.key, job.key, job.active, (p) =>
                                updatePackQuestion(p, qIndex, 'analysis', event.target.value)
                              )
                            }
                            disabled={job.importing}
                          />
                        </div>
                        <div className="field">
                          <Typography.Text className="field__label" strong style={{ display: 'block' }}>命题意图 / 批改提示</Typography.Text>
                          <Input.TextArea
                            rows={2}
                            value={q.intent_note}
                            onChange={(event) =>
                              patchPack(job.key, job.key, job.active, (p) =>
                                updatePackQuestion(p, qIndex, 'intent_note', event.target.value)
                              )
                            }
                            disabled={job.importing}
                          />
                        </div>
                      </div>

                      {q.rubric.notes && q.rubric.notes.length ? (
                        <ul className="muted" style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                          {q.rubric.notes.map((note, ni) => (
                            <li key={`rn-${job.key}-${qIndex}-${ni}`}>{note}</li>
                          ))}
                        </ul>
                      ) : null}

                      <div style={{ marginTop: 8 }}>
                        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                          <strong>
                            采分点（{q.rubric.rules.length} 条，合计 {sum.sum} 分 / 题目满分{' '}
                            {q.total_score === null ? '待填' : q.total_score + ' 分'}
                            {closed ? ' · 已闭合' : ' · 未闭合或待填'}）
                          </strong>
                          <Space wrap>
                            <Button
                              size="small"
                              onClick={() => handleAiRubric(job.key, job.active, qIndex)}
                              disabled={ai.busy || job.importing || aiBusy}
                              loading={ai.busy}
                            >
                              {ai.busy ? 'AI 正在归纳采分点…' : 'AI 归纳采分点（标待确认）'}
                            </Button>
                            <Button
                              type={
                                q.rubric.rules.some((r) => r.review_status !== PACK_REVIEW_STATUS.CONFIRMED)
                                  ? 'primary'
                                  : 'default'
                              }
                              size="small"
                              onClick={() =>
                                patchPack(job.key, job.key, job.active, (p) => confirmPackQuestionRules(p, qIndex))
                              }
                              disabled={
                                job.importing ||
                                q.rubric.rules.length === 0 ||
                                !q.rubric.rules.some((r) => r.review_status !== PACK_REVIEW_STATUS.CONFIRMED)
                              }
                            >
                              {(() => {
                                const pendingInQ = q.rubric.rules.filter(
                                  (r) => r.review_status !== PACK_REVIEW_STATUS.CONFIRMED
                                ).length
                                return pendingInQ > 0
                                  ? `确认本题全部采分点（${pendingInQ} 条待确认）`
                                  : '本题采分点已确认'
                              })()}
                            </Button>
                            <Button
                              size="small"
                              onClick={() => patchPack(job.key, job.key, job.active, (p) => addPackRule(p, qIndex))}
                              disabled={job.importing}
                            >
                              ＋ 添加采分点
                            </Button>
                          </Space>
                        </div>

                        <Input
                          value={q.rubric.title}
                          onChange={(event) =>
                            patchPack(job.key, job.key, job.active, (p) =>
                              updatePackRubricMeta(p, qIndex, 'title', event.target.value)
                            )
                          }
                          placeholder="采分点标题"
                          disabled={job.importing}
                          style={{ marginBottom: 6 }}
                        />

                        {ai.error ? (
                          <ErrorBanner error={ai.error} code={ai.error.code} message={ai.error.message} title="AI 归纳采分点失败" />
                        ) : null}

                        {q.rubric.rules.length === 0 ? (
                          <Typography.Paragraph type="secondary">
                            还没有采分点：原文没有明确评分标准时可点「AI 归纳采分点」（结果标记为 AI 归纳、待人工确认），或点「＋ 添加采分点」手工填写。
                          </Typography.Paragraph>
                        ) : (
                          <Table
                            size="small"
                            rowKey={(rule, index) => `rule-${job.key}-${qIndex}-${index}`}
                            dataSource={q.rubric.rules}
                            pagination={false}
                            scroll={{ x: 'max-content' }}
                            columns={[
                              {
                                title: '编号',
                                key: 'code',
                                render: (_, rule, rIndex) => (
                                  <Input
                                    style={{ width: 62 }}
                                    value={rule.code}
                                    onChange={(event) =>
                                      patchPack(job.key, job.key, job.active, (p) =>
                                        updatePackRule(p, qIndex, rIndex, 'code', event.target.value)
                                      )
                                    }
                                    disabled={job.importing}
                                  />
                                )
                              },
                              {
                                title: '分组',
                                key: 'group',
                                render: (_, rule, rIndex) => (
                                  <Input
                                    style={{ width: 90 }}
                                    value={rule.group}
                                    onChange={(event) =>
                                      patchPack(job.key, job.key, job.active, (p) =>
                                        updatePackRule(p, qIndex, rIndex, 'group', event.target.value)
                                      )
                                    }
                                    disabled={job.importing}
                                  />
                                )
                              },
                              {
                                title: '分值',
                                key: 'max_score',
                                render: (_, rule, rIndex) => (
                                  <Input
                                    inputMode="decimal"
                                    style={{ width: 54 }}
                                    value={rule.max_score === null || rule.max_score === undefined ? '' : String(rule.max_score)}
                                    onChange={(event) =>
                                      patchPack(job.key, job.key, job.active, (p) =>
                                        updatePackRule(p, qIndex, rIndex, 'max_score', event.target.value)
                                      )
                                    }
                                    disabled={job.importing}
                                  />
                                )
                              },
                              {
                                title: '判据',
                                key: 'criterion',
                                render: (_, rule, rIndex) => (
                                  <Input.TextArea
                                    rows={2}
                                    value={rule.criterion}
                                    onChange={(event) =>
                                      patchPack(job.key, job.key, job.active, (p) =>
                                        updatePackRule(p, qIndex, rIndex, 'criterion', event.target.value)
                                      )
                                    }
                                    disabled={job.importing}
                                  />
                                )
                              },
                              {
                                title: '负面示例',
                                key: 'negative_example',
                                render: (_, rule, rIndex) => (
                                  <Input.TextArea
                                    rows={2}
                                    value={rule.negative_example}
                                    onChange={(event) =>
                                      patchPack(job.key, job.key, job.active, (p) =>
                                        updatePackRule(p, qIndex, rIndex, 'negative_example', event.target.value)
                                      )
                                    }
                                    disabled={job.importing}
                                  />
                                )
                              },
                              {
                                title: '来源 / 状态',
                                key: 'origin',
                                render: (_, rule, rIndex) => (
                                  <div style={{ fontSize: 12 }}>
                                    <Typography.Text type="secondary">
                                      {ORIGIN_LABEL[rule.origin] || rule.origin}
                                    </Typography.Text>
                                    {rule.review_status === PACK_REVIEW_STATUS.CONFIRMED ? (
                                      <>
                                        <Tag style={{ marginTop: 4 }}>已确认</Tag>
                                        <Button
                                          size="small"
                                          style={{ marginTop: 4, display: 'block' }}
                                          onClick={() =>
                                            patchPack(job.key, job.key, job.active, (p) =>
                                              updatePackRule(p, qIndex, rIndex, 'review_status', PACK_REVIEW_STATUS.PENDING)
                                            )
                                          }
                                          disabled={job.importing}
                                        >
                                          改回待确认
                                        </Button>
                                      </>
                                    ) : (
                                      <>
                                        <Tag color="orange" style={{ marginTop: 4 }}>待确认</Tag>
                                        <Button
                                          type="primary"
                                          size="small"
                                          style={{ marginTop: 4, display: 'block' }}
                                          onClick={() =>
                                            patchPack(job.key, job.key, job.active, (p) =>
                                              updatePackRule(p, qIndex, rIndex, 'review_status', PACK_REVIEW_STATUS.CONFIRMED)
                                            )
                                          }
                                          disabled={job.importing}
                                        >
                                          确认本条
                                        </Button>
                                      </>
                                    )}
                                  </div>
                                )
                              },
                              {
                                title: '',
                                key: 'remove',
                                render: (_, rule, rIndex) => (
                                  <Button
                                    size="small"
                                    onClick={() =>
                                      patchPack(job.key, job.key, job.active, (p) => removePackRule(p, qIndex, rIndex))
                                    }
                                    disabled={job.importing}
                                  >
                                    删
                                  </Button>
                                )
                              }
                            ]}
                          />
                        )}

                        {issues.blocking.length ? (
                          <ul className="muted" style={{ margin: '6px 0 0', paddingLeft: 18, color: '#b91c1c' }}>
                            {issues.blocking.slice(0, 8).map((item, index) => (
                              <li key={`q-issue-${job.key}-${qIndex}-${index}`}>
                                <Typography.Text className="mono">{item.code}</Typography.Text> {item.message}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <Typography.Paragraph type="secondary" style={{ margin: '6px 0 0' }}>
                            本题已齐全，可随「并入试卷库」导入并绑定采分点。
                          </Typography.Paragraph>
                        )}
                      </div>
                    </Card>
                  )
                })}
              </>
            ) : null}
          </Card>
        )
      })}
    </Card>
  )
}
