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
import { Alert, Button, Card, Input, Space, Tag, Typography } from 'antd'
import {
  ArrowLeftOutlined,
  FileDoneOutlined,
  ReloadOutlined,
  ScanOutlined
} from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import InfoTip from '../../components/InfoTip.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import CroppedAnswerImage from '../../components/CroppedAnswerImage.jsx'
import { getPaperSubmissionForTeacher, aiGrade, setSubmissionAnswer } from '../../lib/api.js'
import { recognizeAnswerImages } from '../../features/imaging/answerOcr.js'
import { cropAnswerImageRegion } from '../../features/imaging/answerImage.js'
import { loadPageImage, pageIdOf, usePageImages } from '../../features/imaging/pageImages.js'
import { QUESTION_TYPE_LABEL, SUBMISSION_STATE, SUBMISSION_STATE_LABEL } from '../../lib/constants.js'
import { pageCropOf, summarizePaperView } from '../../features/submission/paperSubmissionView.js'

function questionIdOf(entry) {
  const q = entry && entry.question ? entry.question : {}
  return String(q.question_id || q._id || q.id || '')
}

function pagesOf(entry) {
  const pages = entry && Array.isArray(entry.pages) ? entry.pages : []
  return pages
    .filter((page) => page && (page.image_data || page.has_image !== false))
    .slice()
    .sort((a, b) => (Number(a.page_no) || 0) - (Number(b.page_no) || 0))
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
  const submissionId = route && route.params && route.params.id ? String(route.params.id) : ''
  const [state, setState] = useState({ loading: false, error: null, data: null })
  const [answers, setAnswers] = useState({})
  const [ocrStates, setOcrStates] = useState({})
  const [runStates, setRunStates] = useState({})
  const [saveStates, setSaveStates] = useState({})
  const ocrBusyRef = useRef({})
  const runBusyRef = useRef({})
  const saveBusyRef = useRef({})

  const load = useCallback(async () => {
    if (!signedIn || !submissionId) return
    setState((prev) => ({ loading: true, error: null, data: prev.data }))
    try {
      const data = await getPaperSubmissionForTeacher(submissionId)
      setState({ loading: false, error: null, data: data || null })
      const entries = data && Array.isArray(data.questions) ? data.questions : []
      setAnswers((prev) => {
        const next = {}
        entries.forEach((entry) => {
          const qid = questionIdOf(entry)
          if (!qid) return
          const stored = entry.child && typeof entry.child.answer_text === 'string' ? entry.child.answer_text : ''
          const prevText = typeof prev[qid] === 'string' ? prev[qid] : ''
          next[qid] = prevText || stored || textFromPages(entry)
        })
        return next
      })
    } catch (error) {
      setState((prev) => ({ loading: false, error, data: prev.data }))
    }
  }, [signedIn, submissionId])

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

  async function handleOcr(entry) {
    const qid = questionIdOf(entry)
    const pages = pagesOf(entry)
    if (!qid || !pages.length || ocrBusyRef.current[qid]) return
    ocrBusyRef.current[qid] = true
    setOcrStates((prev) => ({
      ...prev,
      [qid]: { busy: true, progress: '正在按本题区域裁切图片并加载云端 OCR 引擎…', error: null, warnings: [] }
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
                      : `正在识别第 ${info.page} / ${info.total} 页作答图片（云端 OCR）…`
                }
              }
            })
          }
        }
      )
      const text = String((result && result.text) || '')
      setAnswers((prev) => ({ ...prev, [qid]: text }))
      setOcrStates((prev) => ({
        ...prev,
        [qid]: {
          busy: false,
          progress: '',
          error: null,
          warnings: Array.isArray(result && result.warnings) ? result.warnings.map((item) => String(item)) : []
        }
      }))
    } catch (error) {
      setOcrStates((prev) => ({
        ...prev,
        [qid]: { busy: false, progress: '', error, warnings: [] }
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
          <Card
            className="teacher-paper-review__summary"
            style={{ marginBottom: 16 }}
            title={
              <Space size={8} wrap>
                <FileDoneOutlined style={{ color: '#1677ff' }} />
                <span>整卷批阅 · {data.paper && data.paper.title ? data.paper.title : '整份提交'}</span>
                <InfoTip title="整卷批阅说明">
                  {'老师按整份试卷批阅：学员只上传整卷图片并提交，系统在提交时自动逐页判断方向并转正（视觉模型优先，按横竖尺寸兜底）、自动识别每页包含哪些题目（一图多题按题裁切区域、多图一题按上传顺序拼接），再按题切分并加载到各题下方；未配置视觉模型时按页序兜底并在批阅页提示核对。\n① 逐题点击「OCR 转写本题作答图片」生成转录文字（可修改后保存；OCR 提示词已要求忽略图片水印/时间戳/边框文字，如仍有残留请对照原图修改）；\n② 逐题点击「运行 AI 初批」，再到审核工作台完成本题老师终审；\n③ 全部题目终审后，即可生成并查看整卷报告（能力诊断报告 + 批改分析报告）。'}
                </InfoTip>
              </Space>
            }
            extra={
              <Space wrap>
                <Button icon={<ArrowLeftOutlined />} onClick={() => onNavigate('#/teacher/queue')}>
                  返回队列
                </Button>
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
                            <div style={{ maxHeight: 280, overflow: 'auto', border: '1px solid #f0f0f0', borderRadius: 6, background: '#fff' }}>
                              {pageSrc ? (
                                <CroppedAnswerImage
                                  page={Object.assign({}, page, { image_data: pageSrc })}
                                  alt={`${qNo} 第 ${page.page_no || pageIndex + 1} 页作答图片`}
                                  style={{ maxHeight: 280 }}
                                />
                              ) : (
                                <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', padding: '24px 8px', textAlign: 'center' }}>
                                  第 {page.page_no || pageIndex + 1} 页图片加载中…
                                </Typography.Text>
                              )}
                            </div>
                            <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                              本题第 {page.page_no || pageIndex + 1} 页
                              {page.source_page_no ? ` · 整卷第 ${page.source_page_no} 页` : ''}
                              {pageCropOf(page) ? ' · 已按本题裁切' : ''}
                              {page.ocr_text ? ` · 已存识别 ${String(page.ocr_text).length} 字` : ' · 待 OCR 转写'}
                            </Typography.Text>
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
