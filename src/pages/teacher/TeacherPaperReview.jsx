/**
 * 老师 —— 整卷批阅工作台（#/teacher/paper-review/:id）。
 *
 * 学员「整份提交」后，整卷图片已按题目切分并加载到各题下面；本页按整份试卷组织批阅：
 * 1. 逐题展示本题作答图片（整卷切分到本题）；
 * 2. 每题可点击「OCR 转写本题作答图片」生成转录文字（可修改保存）；
 * 3. 每题运行 AI 初批后进入审核工作台完成本题终审；
 * 4. 全部题目终审后生成 / 查看整卷报告（能力诊断报告 + 批改分析报告，可下载 Markdown）。
 *
 * 铁律不变：模型只取证、后端算分；老师终审在审核工作台逐条确认；本页不自行计算分数，
 * 汇总分只读取后端已落库的 final_score。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Card, Input, Popconfirm, Space, Tag, Typography } from 'antd'
import {
  ArrowDownOutlined,
  ArrowLeftOutlined,
  ArrowUpOutlined,
  DeleteOutlined,
  FileDoneOutlined,
  ReloadOutlined,
  ScanOutlined
} from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import { notifyError, notifyInfo, notifySuccess } from '../../lib/uiFeedback.js'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import InfoTip from '../../components/InfoTip.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import CroppedAnswerImage from '../../components/CroppedAnswerImage.jsx'
import SliceImagePreview from '../../components/SliceImagePreview.jsx'
import { getPaperSubmissionForTeacher, aiGrade, deletePaperSubmission, reorderPaperSlices, resplitPaperSubmission, retryPaperProcessingIssue, setSubmissionAnswer } from '../../lib/api.js'
import { recognizeAnswerImages } from '../../features/imaging/answerOcr.js'
import { cropAnswerImageRegion } from '../../features/imaging/answerImage.js'
import { loadPageImage, pageIdOf, usePageImages } from '../../features/imaging/pageImages.js'
import { QUESTION_TYPE_LABEL, SUBMISSION_STATE, SUBMISSION_STATE_LABEL } from '../../lib/constants.js'
import { compareAnswerPages, pageCropOf, summarizePaperView } from '../../features/submission/paperSubmissionView.js'

function questionIdOf(entry) {
  const q = entry && entry.question ? entry.question : {}
  return String(q.question_id || q._id || q.id || '')
}

function pagesOf(entry) {
  const pages = entry && Array.isArray(entry.pages) ? entry.pages : []
  return pages
    .filter((page) => page && (page.image_data || page.has_image !== false))
    .slice()
    .sort(compareAnswerPages)
}

function textFromPages(entry) {
  return pagesOf(entry)
    .map((page) => String(page.ocr_text || '').trim())
    .filter(Boolean)
    .join('\n\n')
}

function errorText(error, fallback) {
  return (error && error.message) || fallback || '操作失败，请重试'
}

function formatTime(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

export default function TeacherPaperReview({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const isAdmin = Boolean(me && me.role === 'admin')
  const submissionId = route && route.params && route.params.id ? String(route.params.id) : ''
  const [state, setState] = useState({ loading: false, error: null, data: null })
  const [answers, setAnswers] = useState({})
  const [ocrStates, setOcrStates] = useState({})
  const [runStates, setRunStates] = useState({})
  const [saveStates, setSaveStates] = useState({})
  const [retryBusy, setRetryBusy] = useState(false)
  const [resplitBusy, setResplitBusy] = useState(false)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [retryNotice, setRetryNotice] = useState(null)
  const [orderBusyId, setOrderBusyId] = useState('')
  const [previewSlice, setPreviewSlice] = useState(null)
  const [waitingReset, setWaitingReset] = useState(false)
  const answerOwnerRef = useRef({})
  const ocrBusyRef = useRef({})
  const runBusyRef = useRef({})
  const saveBusyRef = useRef({})
  const resplitWatchRef = useRef(false)
  // 点击「重新切分 / 删除切片与OCR文字」后，后台要先作废旧切片并把父提交 split_done 置回 false。
  // 这之前立刻刷新拿到的还是旧数据（split_done=true + 旧切片）：不能当成「已完成」，也不能停止轮询；
  // resetSeenRef 记录是否已观察到后端重置；resetWaitsRef 计数防止后台始终没开始重置时无限等待。
  const resetSeenRef = useRef(false)
  const resetWaitsRef = useRef(0)

  const notifyResplitState = useCallback((data) => {
    // resplitWatchRef: '' 未等待；'resplit' 重新切分（含清理切片后重切）；'retry' 重试后台处理
    if (!resplitWatchRef.current) return
    const parentData = data && data.parent ? data.parent : null
    if (!parentData) return
    const processingInfo = parentData.auto_processing && typeof parentData.auto_processing === 'object' ? parentData.auto_processing : {}
    if (parentData.split_done !== true) {
      // 后端已把旧切片作废/开始重新切分：此后才允许按 split_done=true 判定完成
      resetSeenRef.current = true
      resetWaitsRef.current = 0
      setWaitingReset(false)
    }
    if (parentData.split_done === true) {
      if (!resetSeenRef.current) {
        // 刚点「重新切分/清理切片」时后台可能还没提交 reset，刷新到的是旧的 split_done=true 数据：
        // 不能误报「重新切分完成」，继续轮询等后端重置后再按真正完成提示。
        resetWaitsRef.current += 1
        if (resetWaitsRef.current > 18) {
          resplitWatchRef.current = false
          setWaitingReset(false)
          setRetryNotice({ tone: 'error', text: '后台还没有开始重新切分（超过 1 分钟未重置旧切片），请再点一次「重新切分」' })
        }
        return
      }
      const mode = resplitWatchRef.current
      resplitWatchRef.current = false
      const count = Array.isArray(data.questions) ? data.questions.length : 0
      const uncoveredNos = Array.isArray(processingInfo.uncovered_question_nos) ? processingInfo.uncovered_question_nos : []
      const skipped = uncoveredNos.length > 0 ? `（${uncoveredNos.join('、')} 未识别到作答区域，未生成切片）` : ''
      const text = `${mode === 'retry' ? '后台处理完成' : '重新切分完成'}：已生成 ${count} 题切片${skipped}`
      notifySuccess(text)
      setRetryNotice({ tone: uncoveredNos.length > 0 ? 'warning' : 'success', text })
      return
    }
    if (String(processingInfo.status || '') === 'failed') {
      const prefix = resplitWatchRef.current === 'retry' ? '后台处理失败' : '重新切分失败'
      resplitWatchRef.current = false
      setWaitingReset(false)
      const text = `${prefix}：${String(processingInfo.error || '后台处理失败')}`
      notifyError(text)
      setRetryNotice({ tone: 'error', text })
    }
  }, [])

  const load = useCallback(async () => {
    if (!signedIn || !submissionId) return
    setState((prev) => ({ loading: true, error: null, data: prev.data }))
    try {
      const data = await getPaperSubmissionForTeacher(submissionId)
      setState({ loading: false, error: null, data: data || null })
      notifyResplitState(data)
      const entries = data && Array.isArray(data.questions) ? data.questions : []
      setAnswers((prev) => {
        const next = {}
        entries.forEach((entry) => {
          const qid = questionIdOf(entry)
          if (!qid) return
          const child = entry && entry.child ? entry.child : null
          const childId = child ? String(child.id || child._id || '') : ''
          const stored = child && typeof child.answer_text === 'string' ? child.answer_text : ''
          const prevText = typeof prev[qid] === 'string' ? prev[qid] : ''
          // 重新切分会生成新的子提交：子提交已换时不再沿用旧提交的作答文本（避免重切后仍显示旧切分的 OCR 文本）
          const sameChild = Boolean(childId) && answerOwnerRef.current[qid] === childId
          next[qid] = (sameChild ? prevText : '') || stored || textFromPages(entry)
          if (childId) answerOwnerRef.current[qid] = childId
          else delete answerOwnerRef.current[qid]
        })
        return next
      })
    } catch (error) {
      setState((prev) => ({ loading: false, error, data: prev.data }))
    }
  }, [signedIn, submissionId, notifyResplitState])

  useEffect(() => {
    if (!signedIn) return
    setState({ loading: false, error: null, data: null })
    setAnswers({})
    setOcrStates({})
    setRunStates({})
    setSaveStates({})
    load()
  }, [signedIn, submissionId, load])

  const data = state.data
  const progress = useMemo(() => summarizePaperView(data), [data])
  // 整卷批阅数据包不携带 base64 图片：汇总各题页面后按页懒加载并缓存
  const allPages = useMemo(() => {
    const out = []
    const entries = data && Array.isArray(data.questions) ? data.questions : []
    entries.forEach((entry) => {
      const list = entry && Array.isArray(entry.pages) ? entry.pages : []
      list.forEach((page) => {
        if (page && typeof page === 'object') out.push(page)
      })
    })
    return out
  }, [data])
  const pageImages = usePageImages(allPages)
  const parent = data && data.parent ? data.parent : null
  const paperId = parent ? String(parent.id || parent._id || '') : ''
  const reportHref = paperId ? `#/report/${paperId}` : ''

  const processing = parent && parent.auto_processing && typeof parent.auto_processing === 'object' ? parent.auto_processing : {}
  const processingFailed = String(processing.status || '') === 'failed'
  // 整卷尚未切分完成：自动轮询刷新（服务端会把推进请求发出去后立即返回，不等整批识别跑完），
  // 切片生成后自动显示；失败后停止轮询，等管理员/老师点「重试后台处理」
  const paperPending = Boolean(
    parent &&
      String(parent.state || '') === 'queued_initial' &&
      parent.split_done !== true &&
      !processingFailed
  )
  const pendingDonePages = Number(processing.done_pages) || 0
  const pendingTotalPages = Number(processing.total_pages) || Number(parent && parent.page_count) || 0
  // 后台按已识别题目先切分，个别题目没找到作答区域时在这里提示（不会再整卷失败卡住）
  const uncoveredNos = parent && parent.split_done === true && Array.isArray(processing.uncovered_question_nos)
    ? processing.uncovered_question_nos.map((no) => String(no || '')).filter(Boolean)
    : []
  useEffect(() => {
    if (!signedIn || !submissionId || !(paperPending || waitingReset)) return undefined
    let alive = true
    let timer = null
    const schedule = () => {
      timer = setTimeout(() => {
        if (!alive) return
        getPaperSubmissionForTeacher(submissionId)
          .then((data) => {
            if (!alive) return
            setState({ loading: false, error: null, data: data || null })
            notifyResplitState(data)
            schedule()
          })
          .catch(() => {
            if (alive) schedule()
          })
      }, 4000)
    }
    schedule()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [signedIn, submissionId, paperPending, waitingReset, notifyResplitState])
  async function handleRetryProcessing() {
    if (!submissionId || retryBusy) return
    setRetryBusy(true)
    setRetryNotice(null)
    resplitWatchRef.current = 'retry'
    // 失败记录本来就是 split_done=false，直接按「处理中 → 完成/失败」等待
    resetSeenRef.current = true
    resetWaitsRef.current = 0
    setWaitingReset(false)
    try {
      await retryPaperProcessingIssue(submissionId)
      notifyInfo('已重新启动后台处理，完成后会自动提示切片结果…')
      setRetryNotice({ tone: 'success', text: '已重新启动后台处理，页面每几秒自动刷新；处理完成后会自动提示' })
    } catch (error) {
      resplitWatchRef.current = false
      setRetryNotice({
        tone: 'error',
        text: (error && error.message) || '重试后台处理失败，请稍后再试'
      })
    } finally {
      setRetryBusy(false)
      await load()
    }
  }

  async function handleResplit() {
    if (!submissionId || resplitBusy) return
    setResplitBusy(true)
    setRetryNotice(null)
    resplitWatchRef.current = 'resplit'
    // 重新切分是异步重置：先等后端把 split_done 置回 false（期间页面轮询不中断，也不把旧数据误报成「已完成」）
    resetSeenRef.current = false
    resetWaitsRef.current = 0
    setWaitingReset(true)
    try {
      await resplitPaperSubmission(submissionId)
      // 重新切分会作废旧切片并新建子提交：清空旧 OCR 文本归属与逐页提示，避免残留旧切分的识别结果
      answerOwnerRef.current = {}
      setOcrStates({})
      setAnswers({})
      notifyInfo('已开始重新切分，完成后会自动提示新切片结果…')
      setRetryNotice({ tone: 'info', text: '已开始重新切分（重新判方向/转正并识别题目与裁切），页面每几秒自动刷新；切分成功后会自动提示' })
    } catch (error) {
      resplitWatchRef.current = false
      setWaitingReset(false)
      setRetryNotice({
        tone: 'error',
        text: (error && error.message) || '重新切分失败，请稍后再试'
      })
    } finally {
      setResplitBusy(false)
      await load()
    }
  }

  async function handleMoveSlice(childSubmissionId, pages, pageIndex, delta) {
    if (!childSubmissionId || orderBusyId) return
    const target = pageIndex + delta
    if (target < 0 || target >= pages.length) return
    const ids = pages.map((item) => String((item && (item._id || item.id || item.page_id)) || ''))
    if (ids.some((id) => !id)) return
    const moved = ids[pageIndex]
    ids[pageIndex] = ids[target]
    ids[target] = moved
    setOrderBusyId(childSubmissionId)
    setRetryNotice(null)
    try {
      await reorderPaperSlices(childSubmissionId, ids)
      await load()
    } catch (error) {
      setRetryNotice({ tone: 'error', text: (error && error.message) || '调整切片顺序失败，请重试' })
    } finally {
      setOrderBusyId('')
    }
  }

  async function handleDeleteSubmission() {
    if (!submissionId || deleteBusy) return
    setDeleteBusy(true)
    setRetryNotice(null)
    // 清理切片后会自动按新规则重新切分：同样监听切分完成/失败并给出明确提示
    resplitWatchRef.current = 'resplit'
    resetSeenRef.current = false
    resetWaitsRef.current = 0
    setWaitingReset(true)
    try {
      await deletePaperSubmission(submissionId)
      notifyInfo('已清理切片并开始重新切分，完成后会自动提示新切片结果…')
      setRetryNotice({ tone: 'success', text: '已清理切片与 OCR 识别文字，保留原始提交图片，正在按新规则重新切分…（切分完成后会自动提示）' })
      await load()
    } catch (error) {
      resplitWatchRef.current = false
      setWaitingReset(false)
      setRetryNotice({ tone: 'error', text: (error && error.message) || '清理切片失败，请重试' })
    } finally {
      setDeleteBusy(false)
    }
  }

  async function handleOcr(entry) {
    const qid = questionIdOf(entry)
    const pages = pagesOf(entry)
    if (!qid || !pages.length || ocrBusyRef.current[qid]) return
    ocrBusyRef.current[qid] = true
    setOcrStates((prev) => ({
      ...prev,
      [qid]: { busy: true, progress: '正在按本题区域裁切图片并加载云端 OCR 引擎…', summary: '', error: null, warnings: [] }
    }))
    try {
      // 一图多题时只把「本题裁切区域」送去 OCR，避免把其它题目/边缘水印一起读进来
      const ocrInputs = []
      for (let i = 0; i < pages.length; i += 1) {
        const page = pages[i]
        const crop = pageCropOf(page)
        let source = String(page.image_data || pageImages[pageIdOf(page)] || '')
        if (!source) {
          try {
            source = await loadPageImage(page)
          } catch (loadError) {
            source = ''
          }
        }
        if (!source) {
          throw Object.assign(new Error('第 ' + (i + 1) + ' 页作答图片加载失败，请刷新后重试'), {
            code: 'PAGE_IMAGE_LOAD_FAILED'
          })
        }
        if (crop && source) {
          try {
            ocrInputs.push(await cropAnswerImageRegion(source, crop))
          } catch (cropError) {
            ocrInputs.push(source)
          }
        } else {
          ocrInputs.push(source)
        }
      }
      const result = await recognizeAnswerImages(
        ocrInputs,
        {
          // 单页 OCR 失败不丢弃其它页：成功页照常写入文本，失败页在 warnings 里明确提示
          allowPartial: true,
          onProgress: (info) => {
            if (!info || !info.page || !info.total) return
            setOcrStates((prev) => {
              const cur = prev[qid] || { busy: true, error: null, warnings: [] }
              if (!cur.busy) return prev
              return {
                ...prev,
                [qid]: {
                  ...cur,
                  progress:
                    info.status === 'done'
                      ? `第 ${info.page} / ${info.total} 页识别完成`
                      : info.status === 'failed'
                        ? `第 ${info.page} / ${info.total} 页识别失败`
                        : `正在识别第 ${info.page} / ${info.total} 页作答图片（云端 OCR）…`
                }
              }
            })
          }
        }
      )
      const text = String((result && result.text) || '')
      const pageTexts = Array.isArray(result && result.page_texts) ? result.page_texts : []
      const pageChars = Array.isArray(result && result.page_chars) ? result.page_chars : []
      const pageErrors = Array.isArray(result && result.page_errors) ? result.page_errors : []
      const pageLabels = pages.map((item, index) => `本题第 ${index + 1} 页`).join(' / ')
      const summary =
        `已识别 ${pageTexts.filter((s) => String(s || '').trim()).length} / ${ocrInputs.length} 张切片（${pageLabels}）：` +
        pageChars
          .map((chars, index) => `第 ${index + 1} 页 ${Number(chars) || 0} 字`)
          .join('，')
      if (pageErrors.length && !text) {
        throw Object.assign(new Error(pageErrors.map((item) => item.message).join('；') || '全部切片识别失败'), {
          code: 'OCR_FAILED'
        })
      }
      setAnswers((prev) => ({ ...prev, [qid]: text }))
      setOcrStates((prev) => ({
        ...prev,
        [qid]: {
          busy: false,
          progress: '',
          summary: summary,
          error: null,
          warnings: Array.isArray(result && result.warnings) ? result.warnings.map((item) => String(item)) : []
        }
      }))
    } catch (error) {
      setOcrStates((prev) => ({
        ...prev,
        [qid]: { busy: false, progress: '', summary: '', error, warnings: [] }
      }))
    } finally {
      ocrBusyRef.current[qid] = false
    }
  }

  async function handleSaveAnswer(entry) {
    const qid = questionIdOf(entry)
    const childId = entry && entry.child ? String(entry.child.id || entry.child._id || '') : ''
    if (!childId || saveBusyRef.current[qid]) return
    saveBusyRef.current[qid] = true
    setSaveStates((prev) => ({ ...prev, [qid]: { busy: true, error: null, savedAt: '' } }))
    try {
      const text = String(answers[qid] || '').trim()
      await setSubmissionAnswer(childId, text)
      setSaveStates((prev) => ({
        ...prev,
        [qid]: { busy: false, error: null, savedAt: formatTime(new Date().toISOString()) }
      }))
      await load()
    } catch (error) {
      setSaveStates((prev) => ({ ...prev, [qid]: { busy: false, error, savedAt: '' } }))
    } finally {
      saveBusyRef.current[qid] = false
    }
  }

  async function handleRunAi(entry) {
    const qid = questionIdOf(entry)
    const child = entry && entry.child ? entry.child : null
    const childId = child ? String(child.id || child._id || '') : ''
    if (!childId || runBusyRef.current[qid]) return
    const trimmed = String(answers[qid] || '').trim()
    if (!trimmed) {
      setRunStates((prev) => ({
        ...prev,
        [qid]: { busy: false, error: { message: '没有可批改的作答文字：请先点击 OCR 转写或手工输入本题作答文字' }, result: null }
      }))
      return
    }
    runBusyRef.current[qid] = true
    setRunStates((prev) => ({ ...prev, [qid]: { busy: true, error: null, result: null } }))
    try {
      const stored = typeof child.answer_text === 'string' ? child.answer_text.trim() : ''
      // 运行时先回写修改后的转录文字，避免评分快照与提交文本不一致
      if (trimmed !== stored) await setSubmissionAnswer(childId, trimmed)
      const payload = { submission_id: childId, answer_text: trimmed }
      const rubricId = String(child.rubric_id || '').trim()
      const versionRaw = child.rubric_version
      if (rubricId) payload.rubric_id = rubricId
      if (versionRaw !== undefined && versionRaw !== null && versionRaw !== '') payload.version = Number(versionRaw)
      const result = await aiGrade(payload)
      setRunStates((prev) => ({ ...prev, [qid]: { busy: false, error: null, result } }))
      await load()
    } catch (error) {
      setRunStates((prev) => ({ ...prev, [qid]: { busy: false, error, result: null } }))
    } finally {
      runBusyRef.current[qid] = false
    }
  }

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后使用整卷批阅" />
  }

  const entries = data && Array.isArray(data.questions) ? data.questions : []
  const legacyNoOriginalPages = []
  entries.forEach((entry) => {
    const pages = entry && Array.isArray(entry.pages) ? entry.pages : []
    pages.forEach((page) => {
      if (page && page.source_has_original_image === false) legacyNoOriginalPages.push(page)
    })
  })

  return (
    <>
      {state.error ? <ErrorBanner error={state.error} title="整卷提交加载失败" onRetry={load} /> : null}
      {state.loading && !data ? <LoadingBlock message="正在加载整卷提交…" /> : null}
      {!state.loading && !state.error && !data ? (
        <EmptyState
          message="未找到整卷提交"
          hint="请从待审核队列进入，或确认该提交是否为学员的整份提交。"
          actionLabel="返回待审核队列"
          onAction={() => onNavigate('#/teacher/queue')}
        />
      ) : null}

      {data ? (
        <>
          <SliceImagePreview
            open={Boolean(previewSlice)}
            onClose={() => setPreviewSlice(null)}
            page={previewSlice && previewSlice.page ? previewSlice.page : null}
            title={previewSlice ? previewSlice.title : ''}
          />
          {paperPending ? (
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 16 }}
              message="正在后台切分整卷…"
              description={
                <span>
                  已识别 {pendingDonePages} / {pendingTotalPages || '…'} 页
                  {String(processing.status || '') === 'processing'
                    ? '（后台正在逐页识别题目与作答区域，每页需要多次模型调用，通常要 1~3 分钟）'
                    : '（已进入后台队列，稍后自动开始）'}
                  ；完成后本页会自动刷新并显示切片，保持页面打开即可。
                </span>
              }
            />
          ) : null}
          {waitingReset && !paperPending ? (
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 16 }}
              message="正在启动后台重新切分…"
              description="已提交重新切分请求，正在等待服务端重置旧切片（通常几秒）；随后会自动显示识别进度并刷新新切片，保持页面打开即可。"
            />
          ) : null}
          {uncoveredNos.length > 0 ? (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 16 }}
              message={`有 ${uncoveredNos.length} 题未识别到作答区域（${uncoveredNos.join('、')}），这些题没有生成切片`}
              description="其余题目已按识别结果正常切分，可以先批阅；如果这些题确实作答了，请检查学员上传的图片是否完整清晰，再点上方「重新切分」（管理员可用「删除切片与OCR文字」）重新识别。未生成切片的题目在下方显示「无作答切片」，整卷报告需要全部题目都有作答才能生成。"
            />
          ) : null}
          {processingFailed ? (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 16 }}
              message="该整卷的后台处理失败（仅提醒老师/管理员，学员端仅显示提交成功）"
              description={
                <div>
                  <Typography.Paragraph type="danger" style={{ marginBottom: 6 }}>
                    原因：{String(processing.error || '后台处理失败')}
                    {processing.attempts ? '（已尝试 ' + processing.attempts + ' 次）' : ''}
                  </Typography.Paragraph>
                  <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 8 }}>
                    可点击「重试后台处理」让服务端重新识别、转正与切图；若反复失败请检查「应用设置」中的视觉模型配置与配额。
                  </Typography.Text>
                  <Button size="small" type="primary" loading={retryBusy} onClick={handleRetryProcessing}>
                    重试后台处理
                  </Button>
                </div>
              }
            />
          ) : null}
          {legacyNoOriginalPages.length > 0 ? (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message="本整卷包含旧版上传的页面（未保存原始上传图）"
              description="旧版上传时系统曾自动裁边/去水印，可能已把作答框右侧或底部边缘裁掉；因为没有保存原始上传图，重新切分也只能基于已处理的图片，无法恢复缺失边缘。如仍显示不全，请让学员重新上传整卷提交一份新记录。"
            />
          ) : null}
          {retryNotice ? (
            <Alert
              type={retryNotice.tone === 'success' ? 'success' : retryNotice.tone === 'warning' ? 'warning' : 'error'}
              showIcon
              style={{ marginBottom: 12 }}
              message={retryNotice.text}
              closable
              onClose={() => setRetryNotice(null)}
            />
          ) : null}
          <Card
            className="teacher-paper-review__summary"
            style={{ marginBottom: 16 }}
            title={
              <Space size={8} wrap>
                <FileDoneOutlined style={{ color: '#1677ff' }} />
                <span>整卷批阅 · {data.paper && data.paper.title ? data.paper.title : '整份提交'}</span>
                <InfoTip title="整卷批阅说明">
                  {'老师按整份试卷批阅：学员只上传整卷图片并提交，系统在提交时自动逐页判断方向并转正（统一由视觉模型判断，不做尺寸猜测）、自动识别每页包含哪些题目（一图多题按题裁切区域、多图一题按上传顺序拼接），再按题切分并加载到各题下方；未配置视觉模型或模型识别失败时学员端会明确报错并阻止提交，不会按尺寸猜测或按页序强行分配。\n① 逐题点击「OCR 转写本题作答图片」生成转录文字（可修改后保存；OCR 提示词已要求忽略图片水印/时间戳/边框文字，如仍有残留请对照原图修改）；\n② 逐题点击「运行 AI 初批」，再到审核工作台完成本题老师终审；\n③ 全部题目终审后，即可生成并查看整卷报告（能力诊断报告 + 批改分析报告）。'}
                </InfoTip>
              </Space>
            }
            extra={
              <Space wrap>
                <Button icon={<ArrowLeftOutlined />} onClick={() => onNavigate('#/teacher/queue')}>
                  返回队列
                </Button>
                {isAdmin ? (
                  <Popconfirm
                    title="清理切片与 OCR 文字？"
                    description="只删除当前按题切片、切片上的 OCR 转写文字与审核记录，保留学员原始提交图片；随后自动按新规则重新判方向并切分。"
                    okText="清理并重新切分"
                    okButtonProps={{ danger: true }}
                    cancelText="取消"
                    onConfirm={handleDeleteSubmission}
                  >
                    <Button danger loading={deleteBusy} icon={<DeleteOutlined />}>
                      删除切片与OCR文字
                    </Button>
                  </Popconfirm>
                ) : null}
                {parent && parent.split_done === true && progress.initialDone === 0 && progress.reviewed === 0 ? (
                  <Popconfirm
                    title="重新切分整卷？"
                    description="会作废当前全部切片，重新判断方向并识别题目与裁切；已 OCR/初批/终审的整卷不允许重新切分"
                    okText="重新切分"
                    cancelText="取消"
                    onConfirm={handleResplit}
                  >
                    <Button loading={resplitBusy} icon={<ReloadOutlined />}>
                      重新切分
                    </Button>
                  </Popconfirm>
                ) : null}
                <Button icon={<ReloadOutlined />} loading={state.loading} onClick={load}>
                  刷新
                </Button>
                <Button
                  type="primary"
                  href={progress.allReviewed && reportHref ? reportHref : undefined}
                  disabled={!progress.allReviewed || !reportHref}
                  title={
                    progress.allReviewed
                      ? '查看整卷报告'
                      : '需全部题目完成老师终审后才能生成整卷报告'
                  }
                >
                  查看整卷报告
                </Button>
              </Space>
            }
          >
            <Space size={8} wrap>
              <Tag color="blue">
                学员：{data.student && data.student.name ? data.student.name : '—'}
                {data.student && data.student.student_no ? `（${data.student.student_no}）` : ''}
              </Tag>
              <Tag>
                共 {progress.total} 题 / {progress.submitted} 题有作答切片
              </Tag>
              <Tag color={progress.initialDone >= progress.total && progress.total > 0 ? 'green' : 'default'}>
                已初批 {progress.initialDone} / {progress.total}
              </Tag>
              <Tag color={progress.allReviewed ? 'green' : 'orange'}>
                已终审 {progress.reviewed} / {progress.total}
              </Tag>
              {progress.finalScore !== null ? (
                <Tag color="purple">
                  整卷已确认得分 {progress.finalScore} / {progress.maxScore}
                </Tag>
              ) : null}
              {parent ? <Tag>整卷提交 ID：{parent.id || parent._id || ''}</Tag> : null}
            </Space>
            {!progress.allReviewed ? (
              <Typography.Paragraph type="secondary" style={{ margin: '10px 0 0', fontSize: 12 }}>
                整卷报告需全部题目都完成老师终审；当前还差 {Math.max(progress.total - progress.reviewed, 0)} 题。
              </Typography.Paragraph>
            ) : (
              <Alert
                style={{ marginTop: 10 }}
                type="success"
                showIcon
                message="全部题目已完成老师终审，可生成并查看整卷报告"
                action={
                  reportHref ? (
                    <Button size="small" type="primary" href={reportHref}>
                      查看整卷报告
                    </Button>
                  ) : null
                }
              />
            )}
          </Card>

          {entries.map((entry, index) => {
            const q = entry && entry.question ? entry.question : {}
            const qid = questionIdOf(entry)
            const child = entry.child || null
            const childId = child ? String(child.id || child._id || '') : ''
            const pages = pagesOf(entry)
            const qNo = entry.question_no || `第 ${index + 1} 题`
            const qTitle = String(q.title || '')
            const qTypeLabel = QUESTION_TYPE_LABEL[String(q.question_type || '')] || String(q.question_type || '')
            const childState = child ? String(child.state || child.status || '') : ''
            const ocrState = ocrStates[qid] || { busy: false, progress: '', error: null, warnings: [] }
            const runState = runStates[qid] || { busy: false, error: null, result: null }
            const saveState = saveStates[qid] || { busy: false, error: null, savedAt: '' }
            const review = entry.review || null
            const teacherSnap = review && review.teacher_snapshot ? review.teacher_snapshot : null
            const confirmed = Boolean(teacherSnap && Array.isArray(teacherSnap.rules) && teacherSnap.rules.length > 0)
            const finalScore =
              review && review.final_score !== undefined && review.final_score !== null
                ? review.final_score
                : child && child.final_score !== undefined && child.final_score !== null
                  ? child.final_score
                  : null
            const maxScore =
              review && review.max_score !== undefined && review.max_score !== null
                ? review.max_score
                : child && (child.max_score || child.total_score)
                  ? child.max_score || child.total_score
                  : q.total_score || null
            const aiSnapshot = review && review.ai_snapshot ? review.ai_snapshot : null
            const hasAiSnapshot = Boolean(aiSnapshot)
            const editable = Boolean(child) && !confirmed

            return (
              <Card
                key={qid || `q-${index}`}
                className="teacher-paper-review__question"
                style={{ marginBottom: 16 }}
                title={
                  <Space size={8} wrap>
                    <span className="student-paper__no">{qNo}</span>
                    <span>{qTitle || '未命名题目'}</span>
                    {qTypeLabel ? <Tag color="blue">{qTypeLabel}</Tag> : null}
                    {q.total_score !== undefined && q.total_score !== null ? (
                      <Tag>本题 {q.total_score} 分</Tag>
                    ) : null}
                  </Space>
                }
                extra={
                  <Space size={6} wrap>
                    {child ? (
                      <StatusBadge state={childState} />
                    ) : (
                      <Tag color="orange">无作答切片</Tag>
                    )}
                    {confirmed ? (
                      <Tag color="green">
                        已终审 {finalScore !== null ? finalScore : '—'} / {maxScore !== null ? maxScore : '—'}
                      </Tag>
                    ) : hasAiSnapshot ? (
                      <Tag color="blue">已 AI 初批 · 待老师终审</Tag>
                    ) : null}
                  </Space>
                }
              >
                {!child ? (
                  <EmptyState
                    message="本题没有作答切片"
                    hint="学员整卷提交时未把作答图片分到本题；整卷报告需要全部题目都有作答并完成老师终审。可提醒学员重新切分或逐题提交。"
                  />
                ) : (
                  <>
                    <Space wrap style={{ marginBottom: 10 }}>
                      <Tag color="purple">整卷切分到本题 · {pages.length} 页</Tag>
                      <Tag>提交 ID：{childId}</Tag>
                      {child.submitted_at ? <Tag>提交时间：{formatTime(child.submitted_at)}</Tag> : null}
                      {childState ? <Tag>{SUBMISSION_STATE_LABEL[childState] || childState}</Tag> : null}
                    </Space>

                    {pages.length > 0 ? (
                      <div className="teacher-paper-review__pages" style={{ marginBottom: 12 }}>
                        {pages.map((page, pageIndex) => {
                          const pageKey = String(page._id || page.id || page.page_id || '')
                          const pageSrc = page.image_data || pageImages[pageKey] || ''
                          return (
                          <div className="teacher-paper-review__page" key={pageKey || pageIndex}>
                            <div
                              role="button"
                              tabIndex={0}
                              title="点击预览切片图"
                              onClick={() =>
                                pageSrc &&
                                setPreviewSlice({
                                  page: Object.assign({}, page, { image_data: pageSrc }),
                                  title: `${qNo} · 本题第 ${pageIndex + 1} 页切片`
                                })
                              }
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault()
                                  if (pageSrc) {
                                    setPreviewSlice({
                                      page: Object.assign({}, page, { image_data: pageSrc }),
                                      title: `${qNo} · 本题第 ${pageIndex + 1} 页切片`
                                    })
                                  }
                                }
                              }}
                              style={{ cursor: pageSrc ? 'zoom-in' : 'default', maxHeight: 280, overflow: 'auto', border: '1px solid #f0f0f0', borderRadius: 6, background: '#fff' }}
                            >
                              {pageSrc ? (
                                <CroppedAnswerImage
                                  page={Object.assign({}, page, { image_data: pageSrc })}
                                  alt={`${qNo} 本题第 ${pageIndex + 1} 页作答图片`}
                                />
                              ) : (
                                <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', padding: '24px 8px', textAlign: 'center' }}>
                                  本题第 {pageIndex + 1} 页图片加载中…
                                </Typography.Text>
                              )}
                            </div>
                            <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                              本题第 {pageIndex + 1} 页
                              {page.source_page_no ? ` · 整卷第 ${page.source_page_no} 页` : ''}
                              {pageCropOf(page) ? ' · 已按本题裁切' : ''}
                              {page.source_has_original_image === false ? ' · 原图缺失（旧版上传，此前裁掉的边缘无法恢复）' : ''}
                              {String(page.ocr_text || '').trim()
                                ? ` · 已存识别 ${String(page.ocr_text).length} 字`
                                : String(answers[qid] || '').trim()
                                  ? ' · 本题已转写'
                                  : ' · 待 OCR 转写'}
                              {pageSrc ? ' · 点击预览切片' : ''}
                            </Typography.Text>
                            {pages.length > 1 ? (
                              <Space size={4} style={{ marginTop: 4 }}>
                                <Button
                                  size="small"
                                  icon={<ArrowUpOutlined />}
                                  disabled={pageIndex === 0 || Boolean(orderBusyId)}
                                  loading={orderBusyId === childId}
                                  onClick={() => handleMoveSlice(childId, pages, pageIndex, -1)}
                                >
                                  上移
                                </Button>
                                <Button
                                  size="small"
                                  icon={<ArrowDownOutlined />}
                                  disabled={pageIndex === pages.length - 1 || Boolean(orderBusyId)}
                                  loading={orderBusyId === childId}
                                  onClick={() => handleMoveSlice(childId, pages, pageIndex, 1)}
                                >
                                  下移
                                </Button>
                              </Space>
                            ) : null}
                          </div>
                          )
                        })}
                      </div>
                    ) : (
                      <Alert
                        style={{ marginBottom: 12 }}
                        type="warning"
                        showIcon
                        message="本题没有作答图片"
                        description="学员切分到本题的图片为空，无法进行 OCR 转写与 AI 初批；可提醒学员重新上传或改用逐题提交。"
                      />
                    )}

                    <Space wrap style={{ marginBottom: 8 }}>
                      <Button
                        icon={<ScanOutlined />}
                        loading={ocrState.busy}
                        disabled={!pages.length || Boolean(runState.busy) || hasAiSnapshot}
                        onClick={() => handleOcr(entry)}
                      >
                        OCR 转写本题作答图片
                      </Button>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        老师逐题点击 OCR 转写；识别文字可修改后保存，再运行 AI 初批。
                      </Typography.Text>
                    </Space>

                    {ocrState.progress ? (
                      <Typography.Paragraph type="secondary" style={{ marginBottom: 6 }}>
                        {ocrState.progress}
                      </Typography.Paragraph>
                    ) : null}
                    {ocrState.summary ? (
                      <Typography.Paragraph type="secondary" style={{ marginBottom: 6 }}>
                        {ocrState.summary}
                      </Typography.Paragraph>
                    ) : null}
                    {ocrState.error ? (
                      <Alert
                        style={{ marginBottom: 8 }}
                        type="error"
                        showIcon
                        message={'OCR 转写失败：' + errorText(ocrState.error, '请重试')}
                      />
                    ) : null}
                    {ocrState.warnings && ocrState.warnings.length > 0 ? (
                      <Alert
                        style={{ marginBottom: 8 }}
                        type="warning"
                        showIcon
                        message="OCR 识别结果可能不完整，请对照图片核对后再运行 AI 初批"
                        description={
                          <ul style={{ margin: 0, paddingLeft: 18 }}>
                            {ocrState.warnings.map((line, i) => (
                              <li key={i}>{line}</li>
                            ))}
                          </ul>
                        }
                      />
                    ) : null}

                    <div style={{ marginBottom: 6 }}>
                      <Typography.Text strong>本题作答文字（可修改后保存）</Typography.Text>
                      {hasAiSnapshot ? (
                        <Tag color="blue" style={{ marginLeft: 8 }}>
                          AI 初批快照已冻结 · 文本只读
                        </Tag>
                      ) : null}
                    </div>
                    <Input.TextArea
                      rows={6}
                      value={answers[qid] !== undefined ? answers[qid] : ''}
                      disabled={!editable || hasAiSnapshot}
                      onChange={(event) => setAnswers((prev) => ({ ...prev, [qid]: event.target.value }))}
                      placeholder="点击「OCR 转写本题作答图片」生成转录文字，或在此手工录入 / 修改本题作答文字"
                    />

                    <Space wrap style={{ marginTop: 10 }}>
                      <Button
                        loading={saveState.busy}
                        disabled={!editable || hasAiSnapshot || Boolean(ocrState.busy)}
                        onClick={() => handleSaveAnswer(entry)}
                      >
                        保存作答文本（转录）
                      </Button>
                      <Button
                        type="primary"
                        loading={runState.busy}
                        disabled={
                          !editable ||
                          hasAiSnapshot ||
                          Boolean(ocrState.busy) ||
                          !String(answers[qid] || '').trim()
                        }
                        onClick={() => handleRunAi(entry)}
                      >
                        运行 AI 初批
                      </Button>
                      <Button href={`#/teacher/review/${childId}`} disabled={!childId}>
                        {confirmed ? '查看本题审核工作台' : '进入审核工作台（本题终审）'}
                      </Button>
                      {saveState.savedAt ? (
                        <Typography.Text type="success" style={{ fontSize: 12 }}>
                          作答文字已保存（{saveState.savedAt}）
                        </Typography.Text>
                      ) : null}
                    </Space>

                    {saveState.error ? (
                      <Alert
                        style={{ marginTop: 8 }}
                        type="error"
                        showIcon
                        message={'作答题文本保存失败：' + errorText(saveState.error)}
                      />
                    ) : null}
                    {runState.error ? (
                      <Alert
                        style={{ marginTop: 8 }}
                        type="error"
                        showIcon
                        message={'AI 初批失败：' + errorText(runState.error)}
                      />
                    ) : null}
                    {runState.result ? (
                      <Alert
                        style={{ marginTop: 8 }}
                        type="success"
                        showIcon
                        message={`AI 初批完成：AI 总分 ${runState.result.ai_total_score !== undefined ? runState.result.ai_total_score : '—'} / ${runState.result.max_score !== undefined ? runState.result.max_score : '—'}`}
                        description={
                          <span>
                            AI 初批只作为取证基线；请进入审核工作台逐条确认并保存老师终审。
                            <Button
                              type="link"
                              size="small"
                              href={`#/teacher/review/${childId}`}
                              style={{ padding: 0, marginLeft: 6 }}
                            >
                              进入审核工作台
                            </Button>
                          </span>
                        }
                      />
                    ) : null}
                    {hasAiSnapshot && !runState.result ? (
                      <Alert
                        style={{ marginTop: 8 }}
                        type="info"
                        showIcon
                        message="本题已有 AI 初批快照（只读）"
                        description={
                          <span>
                            AI 总分：
                            {aiSnapshot.ai_total_score !== undefined && aiSnapshot.ai_total_score !== null
                              ? aiSnapshot.ai_total_score
                              : '—'}{' '}
                            / {aiSnapshot.max_score !== undefined && aiSnapshot.max_score !== null ? aiSnapshot.max_score : maxScore}
                            ；如需重新初批，请到「AI 初批」页对该提交新建更正版本。
                          </span>
                        }
                      />
                    ) : null}
                    {!confirmed && childState && childState !== SUBMISSION_STATE.DRAFT ? (
                      <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0, fontSize: 12 }}>
                        当前状态：{SUBMISSION_STATE_LABEL[childState] || childState}。完成本题终审后会更新整卷进度与整卷报告生成条件。
                      </Typography.Paragraph>
                    ) : null}
                  </>
                )}
              </Card>
            )
          })}

          {entries.length === 0 ? (
            <EmptyState message="本卷没有正式题目" hint="无法按整卷批阅，请检查试卷题目是否已入库。" />
          ) : null}
        </>
      ) : null}
    </>
  )
}
