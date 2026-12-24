/**
 * AI 初批工作台（#/ai-grade）。
 *
 * 这是「模型只取证、后端算分」这条铁律的可操作入口：
 * 提交作答文本 + 选采分点版本 → 调 ai.grade → 展示逐条取证与机械计分明细。
 *
 * 本页刻意把「模型判定」与「后端计分」分两栏展示，方便核对：
 * 模型给的是 status + quote，分数列是后端按 assign 引擎算出来的。
 * 若模型报的 quote 在原文找不到，后端会自动降级 uncertain 并在 downgrade_reason 里说明。
 */
import { useCallback, useEffect, useState } from 'react'
import { Alert, Button, Card, Input, Select, Space, Table, Tag, Typography } from 'antd'
import { LoginRequired } from '../components/AppShell.jsx'
import ErrorBanner from '../components/ErrorBanner.jsx'
import LoadingBlock from '../components/LoadingBlock.jsx'
import { aiGrade, getPaperSubmissionForTeacher, getSubmission, listRubrics, listSubmissions, reviseSubmission, setSubmissionAnswer } from '../lib/api.js'
import InfoTip from '../components/InfoTip.jsx'
import GradeReportPanel from '../components/GradeReportPanel.jsx'
import {
  sampleFor,
  statusTagClass,
  statusTagColor,
  formatOptionTime,
  submissionOptionLabel,
  displaySubmissionItems,
  SlicePageThumb,
  frozenRubricKeyOf
} from '../features/grading/gradingPresentation.jsx'
import { FINDING_STATUS_LABEL, SUBMISSION_STATE_LABEL } from '../lib/constants.js'
import { recognizeAnswerImages } from '../features/imaging/answerOcr.js'
import { cropAnswerImageRegion } from '../features/imaging/answerImage.js'
import { loadPageImage } from '../features/imaging/pageImages.js'
import { compareAnswerPages, pageCropOf } from '../features/submission/paperSubmissionView.js'

export default function AiGradePage({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const [rubrics, setRubrics] = useState({ loading: false, error: null, items: [] })
  const [submissions, setSubmissions] = useState({ loading: false, error: null, items: [] })
  const [submissionId, setSubmissionId] = useState('')
  // 按学员筛选提交记录（老师操作初批时按学生维度选择）
  const [studentUid, setStudentUid] = useState('')
  const [rubricKey, setRubricKey] = useState('')
  const [answerText, setAnswerText] = useState('')
  const [run, setRun] = useState({ busy: false, error: null, result: null })
  const [detail, setDetail] = useState(null)
  // 学员拍照上传的作答图片（submission_pages）与云端 OCR 转录状态
  const [answerPages, setAnswerPages] = useState([])
  // 整卷切分子提交页面不下发图片本体：按页懒加载（page.image）后用于预览与 OCR
  const [pageImageMap, setPageImageMap] = useState({})
  const [pageImageErrors, setPageImageErrors] = useState({})
  // 选中整卷提交汇总记录时：读取按题切分后的切片清单（题目/切片页/裁切区域/状态）
  const [paperBundle, setPaperBundle] = useState({ loading: false, error: null, data: null })
  const [ocrState, setOcrState] = useState({
    busy: false,
    progress: '',
    error: null,
    warnings: [],
    pageChars: []
  })
  const [answerSave, setAnswerSave] = useState({ busy: false, error: null, savedAt: '' })
  // 已有快照时：新建更正版本并重新初批
  const [revise, setRevise] = useState({ busy: false, error: null, newId: '' })

  const load = useCallback(async () => {
    setRubrics({ loading: true, error: null, items: [] })
    setSubmissions({ loading: true, error: null, items: [] })

    await Promise.all([
      (async () => {
        try {
          const data = await listRubrics()
          setRubrics({ loading: false, error: null, items: data && data.items ? data.items : [] })
        } catch (error) {
          setRubrics({ loading: false, error, items: [] })
        }
      })(),
      (async () => {
        try {
          const data = await listSubmissions({ scope: 'all', limit: 200 })
          const items = data && data.items ? data.items : []
          setSubmissions({ loading: false, error: null, items })
        } catch (error) {
          setSubmissions({ loading: false, error, items: [] })
        }
      })()
    ])
  }, [])

  useEffect(() => {
    if (!signedIn) return
    load()
  }, [signedIn, load])

  // 选中提交后，带出已存在的作答文本与学员上传的作答图片（submission_pages）
  useEffect(() => {
    setPageImageMap({})
    setPageImageErrors({})
    if (!submissionId) {
      setDetail(null)
      setAnswerPages([])
      return
    }
    let cancelled = false
    ;(async () => {
      try {
        const data = await getSubmission(submissionId)
        if (cancelled) return
        setDetail(data)
        const sub = data && data.submission ? data.submission : null
        // 采分点版本按提交记录冻结快照自动匹配（评分依据不可换用其它 rubric）
        const frozenKey = frozenRubricKeyOf(sub)
        setRubricKey(frozenKey)
        if (sub && sub.student_uid) setStudentUid(String(sub.student_uid))
        const rawPages = data && Array.isArray(data.pages) ? data.pages : []
        const pages = rawPages
          .filter((p) => p && p.is_deleted !== true && (p.image_data || p.has_image !== false || p.source_page_id))
          .map((p) => ({
            page_id: p._id || p.id || p.page_id || '',
            page_no: Number(p.page_no) || 0,
            image_data: String(p.image_data || ''),
            has_image: p.has_image !== false,
            ocr_text: String(p.ocr_text || ''),
            name: String(p.name || ''),
            width: Number(p.width) || 0,
            height: Number(p.height) || 0,
            crop: p.crop || null,
            source_page_no: Number(p.source_page_no) || 0
          }))
          .sort((a, b) => a.page_no - b.page_no)
        setAnswerPages(pages)
        // 整卷切分页接口只下发 has_image 元数据：按页懒加载原图（用于预览与 OCR）
        const missingImagePages = pages.filter((p) => !p.image_data && p.page_id && p.has_image !== false)
        if (missingImagePages.length) {
          const loaded = await Promise.all(
            missingImagePages.map(async (p) => {
              try {
                const dataUrl = await loadPageImage(p.page_id)
                if (!dataUrl) return { pageId: p.page_id, dataUrl: '', error: '该页没有可显示的图片' }
                return { pageId: p.page_id, dataUrl, error: '' }
              } catch (loadError) {
                return {
                  pageId: p.page_id,
                  dataUrl: '',
                  error: (loadError && loadError.message) || '图片加载失败'
                }
              }
            })
          )
          if (cancelled) return
          const patch = {}
          const errors = {}
          loaded.forEach((item) => {
            if (!item.pageId) return
            if (item.dataUrl) patch[item.pageId] = item.dataUrl
            else if (item.error) errors[item.pageId] = item.error
          })
          if (Object.keys(patch).length) setPageImageMap((prev) => Object.assign({}, prev, patch))
          if (Object.keys(errors).length) setPageImageErrors((prev) => Object.assign({}, prev, errors))
        }
        setOcrState({ busy: false, progress: '', error: null, warnings: [], pageChars: [] })
        setAnswerSave({ busy: false, error: null, savedAt: '' })
        const storedText = sub && typeof sub.answer_text === 'string' ? sub.answer_text : ''
        if (storedText && storedText.trim()) {
          setAnswerText(storedText)
        } else {
          // 学生端未保存 OCR 文字时，用各页已存的识别文字拼出可编辑草稿（没有就留空，由老师识别或手录）
          const fromPages = pages
            .map((p) => p.ocr_text.trim())
            .filter(Boolean)
            .join('\n\n')
          setAnswerText(fromPages)
        }
      } catch (error) {
        if (!cancelled) setDetail({ error })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [submissionId])

  const detailSubmission = detail && detail.submission ? detail.submission : null
  const paperRootId =
    detailSubmission && (detailSubmission.is_paper_submission || detailSubmission.submission_mode === 'paper')
      ? String(detailSubmission.id || detailSubmission._id || '')
      : ''
  // 整卷提交汇总记录：读取按题切片清单（每道题的切片页、裁切区域、批改状态）
  useEffect(() => {
    if (!signedIn || !paperRootId) {
      setPaperBundle({ loading: false, error: null, data: null })
      return undefined
    }
    let alive = true
    setPaperBundle({ loading: true, error: null, data: null })
    getPaperSubmissionForTeacher(paperRootId)
      .then((data) => {
        if (alive) setPaperBundle({ loading: false, error: null, data: data || null })
      })
      .catch((error) => {
        if (alive) setPaperBundle({ loading: false, error, data: null })
      })
    return () => {
      alive = false
    }
  }, [signedIn, paperRootId])

  // 整卷后台处理中（尚未切分）：自动轮询，读取时会由服务端代为推进后台处理，完成后展示切片
  const paperBundlePending = Boolean(
    paperBundle.data &&
      paperBundle.data.parent &&
      String(paperBundle.data.parent.state || '') === 'queued_initial' &&
      paperBundle.data.parent.split_done !== true
  )
  useEffect(() => {
    if (!signedIn || !paperRootId || !paperBundlePending) return undefined
    let alive = true
    let timer = null
    const schedule = () => {
      timer = setTimeout(() => {
        if (!alive) return
        getPaperSubmissionForTeacher(paperRootId)
          .then((data) => {
            if (!alive) return
            setPaperBundle({ loading: false, error: null, data: data || null })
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
  }, [signedIn, paperRootId, paperBundlePending])

  const retryAnswerPageImage = useCallback(async (pageId) => {
    if (!pageId) return
    setPageImageErrors((prev) => {
      const next = Object.assign({}, prev)
      delete next[pageId]
      return next
    })
    try {
      const dataUrl = await loadPageImage(pageId)
      if (!dataUrl) throw new Error('该页没有可显示的图片')
      setPageImageMap((prev) => Object.assign({}, prev, { [pageId]: dataUrl }))
    } catch (error) {
      setPageImageErrors((prev) =>
        Object.assign({}, prev, { [pageId]: (error && error.message) || '图片加载失败' })
      )
    }
  }, [])

  // 用云端 OCR 把学员上传的作答图片转录成文字，填入作答文本（可再修改）
  const handleTranscribeImages = useCallback(async () => {
    if (!answerPages.length) return
    setOcrState({
      busy: true,
      progress: '正在加载云端 OCR 引擎…',
      error: null,
      warnings: [],
      pageChars: []
    })
    try {
      // 整卷切分的题目页可能带按题裁切区域：先裁出本题区域再 OCR，避免把其它题读进来
      const ocrImages = await Promise.all(answerPages.map(async (p) => {
        const crop = pageCropOf(p)
        let source = String(p.image_data || pageImageMap[p.page_id] || '')
        if (!source && p.page_id) {
          try {
            source = await loadPageImage(p.page_id)
          } catch (loadError) {
            source = ''
          }
        }
        if (!source) {
          throw Object.assign(new Error(`第 ${p.page_no || 1} 页作答图片加载失败，请刷新后重试`), {
            code: 'PAGE_IMAGE_LOAD_FAILED'
          })
        }
        return crop ? await cropAnswerImageRegion(source, crop) : source
      }))
      const result = await recognizeAnswerImages(
        ocrImages,
        {
          onProgress: (info) => {
            if (!info) return
            if (info.page && info.total) {
              setOcrState((prev) =>
                Object.assign({}, prev, {
                  progress:
                    info.status === 'done'
                      ? `第 ${info.page} / ${info.total} 页识别完成`
                      : `正在识别第 ${info.page} / ${info.total} 页作答图片（云端 OCR）…`
                })
              )
            }
          }
        }
      )
      setAnswerText(String((result && result.text) || ''))
      setOcrState({
        busy: false,
        progress: '',
        error: null,
        warnings: Array.isArray(result && result.warnings) ? result.warnings.map((item) => String(item)) : [],
        pageChars: Array.isArray(result && result.page_chars) ? result.page_chars.slice() : []
      })
    } catch (error) {
      setOcrState({ busy: false, progress: '', error, warnings: [], pageChars: [] })
    }
  }, [answerPages, pageImageMap])

  // 保存修正后的作答文本到提交记录（老师端；已有 AI 快照时后端会拒绝）
  const handleSaveAnswerText = useCallback(async () => {
    if (!submissionId) return
    setAnswerSave({ busy: true, error: null, savedAt: '' })
    try {
      await setSubmissionAnswer(submissionId, answerText)
      setAnswerSave({
        busy: false,
        error: null,
        savedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false })
      })
      setDetail((prev) =>
        prev && prev.submission
          ? Object.assign({}, prev, {
              submission: Object.assign({}, prev.submission, {
                answer_text: answerText,
                answer_length: answerText.trim().length
              })
            })
          : prev
      )
    } catch (error) {
      setAnswerSave({ busy: false, error, savedAt: '' })
    }
  }, [submissionId, answerText])

  const handleRun = useCallback(async () => {
    setRun({ busy: true, error: null, result: null })
    try {
      const trimmed = answerText.trim()
      const stored =
        detail && detail.submission && typeof detail.submission.answer_text === 'string'
          ? detail.submission.answer_text.trim()
          : ''
      // 老师可能修改了 OCR 转录文字但没点保存：运行时先写回提交记录，避免快照与提交文本不一致
      if (submissionId && trimmed && trimmed !== stored) {
        await setSubmissionAnswer(submissionId, trimmed)
        setDetail((prev) =>
          prev && prev.submission
            ? Object.assign({}, prev, {
                submission: Object.assign({}, prev.submission, {
                  answer_text: trimmed,
                  answer_length: trimmed.length
                })
              })
            : prev
        )
      }
      const parsedKey = rubricKey ? rubricKey.split('@') : []
      const payload = {
        submission_id: submissionId,
        rubric_id: parsedKey[0] || '',
        answer_text: trimmed
      }
      if (parsedKey[1]) payload.version = Number(parsedKey[1])
      const result = await aiGrade(payload)
      setRun({ busy: false, error: null, result })
    } catch (error) {
      setRun({ busy: false, error, result: null })
    }
  }, [submissionId, rubricKey, answerText, detail])

  // 基于旧提交新建更正版本（不覆盖旧快照）并立即对新提交运行 AI 初批
  const handleReviseRerun = useCallback(async () => {
    if (!submissionId) return
    setRevise({ busy: true, error: null, newId: '' })
    setRun({ busy: false, error: null, result: null })
    let newId = ''
    try {
      const created = await reviseSubmission(submissionId, '新建更正版本并重新 AI 初批')
      newId = String((created && (created.submission_id || created._id)) || '')
      if (!newId) {
        throw Object.assign(new Error('新建更正版本成功但未返回提交 ID'), { code: 'REVISE_ID_MISSING' })
      }
      setRevise({ busy: true, error: null, newId })
      setSubmissionId(newId)
      await load()
      const result = await aiGrade({ submission_id: newId })
      setRun({ busy: false, error: null, result })
      setRevise({ busy: false, error: null, newId })
    } catch (error) {
      setRevise({ busy: false, error, newId })
      if (newId) setRun({ busy: false, error, result: null })
    }
  }, [submissionId, load])

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后使用 AI 初批" />
  }

  const rubricItems = rubrics.items
  // 整卷提交（1 次上传 → 父提交 + 各题切片）按 1 份提交展示，不把切片当多份独立提交
  const submissionItems = displaySubmissionItems(submissions.items)
  const result = run.result
  const existingAi = detail && detail.review && detail.review.ai_snapshot
  const selectedSubmission = detail && detail.submission ? detail.submission : null
  const frozenKey = frozenRubricKeyOf(selectedSubmission || submissionItems.find((it) => String(it._id || it.id || '') === submissionId))
  const frozenRubricInList = frozenKey && rubricItems.some((item) => item.rubric_id + '@' + item.version === frozenKey)

  // 学员维度筛选：按 student_uid 聚合选项（显示姓名、学号与提交份数）
  const studentMap = {}
  const studentOptions = []
  submissionItems.forEach((item) => {
    const uid = String(item.student_uid || '')
    if (!uid) return
    if (!studentMap[uid]) {
      const label = `${item.student_name || '未知学员'}${item.student_no ? '（' + item.student_no + '）' : ''}`
      studentMap[uid] = { value: uid, label, count: 0 }
      studentOptions.push(studentMap[uid])
    }
    studentMap[uid].count += 1
  })
  const studentSelectOptions = [
    { value: '', label: `全部学员（${submissionItems.length} 份提交）` },
    ...studentOptions.map((opt) => ({ value: opt.value, label: `${opt.label} · ${opt.count} 份` }))
  ]
  const visibleSubmissionItems = studentUid
    ? submissionItems.filter((item) => String(item.student_uid || '') === studentUid)
    : submissionItems
  const selectableSubmissionItems = visibleSubmissionItems
  const selectedPaperParentId =
    selectedSubmission && selectedSubmission.paper_submission_id
      ? String(selectedSubmission.paper_submission_id)
      : selectedSubmission && selectedSubmission.is_paper_submission
        ? String(selectedSubmission.id || selectedSubmission._id || '')
        : ''
  const selectedIsPaperParent = Boolean(selectedSubmission && selectedSubmission.is_paper_submission)

  return (
    <>
      {rubrics.error ? <ErrorBanner error={rubrics.error} title="采分点列表加载失败" /> : null}
      {submissions.error ? <ErrorBanner error={submissions.error} title="提交列表加载失败" /> : null}
      {rubrics.loading || submissions.loading ? <LoadingBlock message="正在加载…" /> : null}

      <Card title="1. 选择对象" style={{ marginBottom: 16 }}>
        <div className="field">
          <label className="field__label">学员</label>
          <Select
            style={{ width: '100%' }}
            value={studentUid}
            onChange={(value) => {
              setStudentUid(value)
              // 切换学员后清空不属于该学员的已选提交
              if (value) {
                const current = submissionItems.find((it) => String(it._id || it.id || '') === submissionId)
                if (current && String(current.student_uid || '') !== value) setSubmissionId('')
              }
            }}
            showSearch
            optionFilterProp="label"
            options={studentSelectOptions}
          />
        </div>

        <div className="field">
          <label className="field__label">提交记录</label>
          <Select
            style={{ width: '100%' }}
            value={submissionId}
            onChange={(value) => {
              setSubmissionId(value)
              const picked = submissionItems.find((it) => String(it._id || it.id || '') === value)
              if (picked && picked.student_uid) setStudentUid(String(picked.student_uid))
            }}
            showSearch
            optionFilterProp="label"
            options={[
              { value: '', label: '— 请选择 —' },
              ...selectableSubmissionItems.map((item) => {
                const id = item._id || item.id
                return { value: id, label: submissionOptionLabel(item) }
              })
            ]}
          />
          {submissionItems.length === 0 && !submissions.loading ? (
            <Typography.Text type="secondary" className="field__hint">
              还没有提交记录。请先用学员账号上传作答，或直接在下方手工粘贴答案文本（本页支持绕过提交直接用文本批改）。
            </Typography.Text>
          ) : (
            <Typography.Text type="secondary" className="field__hint">
              当前学员有 {visibleSubmissionItems.length} 份提交；可按学员姓名 / 学号搜索，列表按提交时间倒序。
            </Typography.Text>
          )}
        </div>

        <div className="field">
          <label className="field__label">采分点版本（按提交记录自动匹配）</label>
          <Select
            style={{ width: '100%' }}
            value={rubricKey}
            disabled={Boolean(frozenKey)}
            onChange={(value) => setRubricKey(value)}
            options={[
              ...(frozenKey && !frozenRubricInList
                ? [{ value: frozenKey, label: `提交冻结版本：${frozenKey.replace('@', ' v')}` }]
                : []),
              { value: '', label: '— 默认取该 rubric 的最新版本 —' },
              ...rubricItems.map((item) => ({
                value: item.rubric_id + '@' + item.version,
                label: item.rubric_id + ' v' + item.version + ' · ' + (item.title || '') + ' · 满分 ' + item.total_score
              }))
            ]}
          />
          <Typography.Text type="secondary" className="field__hint">
            {frozenKey
              ? `已根据提交记录冻结的采分点快照自动匹配：${frozenKey.replace('@', ' v')}${selectedSubmission && selectedSubmission.rubric_title ? ' · ' + selectedSubmission.rubric_title : ''}（评分依据不可换用其它版本）。`
              : submissionId
                ? '该提交未冻结采分点版本（历史提交），请手动选择；新提交会自动带出并锁定。'
                : '选择提交记录后自动带出该提交冻结的采分点版本。'}
          </Typography.Text>
        </div>

        {existingAi ? (
          <div>
            <Alert
              type="warning"
              showIcon
              role="alert"
              message={<strong>该提交已有 AI 初批快照，不能覆盖（基线只读）</strong>}
              description={
                <div>
                  <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
                    初批基线创建于 {existingAi.created_at || '未知'}，模型：
                    {existingAi.model || '—'}，初批总分：{existingAi.ai_total_score ?? '—'} /{' '}
                    {existingAi.max_score ?? '—'}。旧快照保留作审计与老师确认基线；
                    如需用当前文本/新版本采分点重跑，请点「新建更正版本并重新初批」，会克隆一份新提交再运行。
                  </Typography.Paragraph>
                  <Space wrap>
                    <Button
                      type="primary"
                      onClick={handleReviseRerun}
                      loading={revise.busy}
                      disabled={revise.busy || run.busy}
                    >
                      {revise.busy ? '正在新建并重新初批…' : '新建更正版本并重新初批'}
                    </Button>
                    <Button href={`#/teacher/review/${submissionId}`}>查看审核工作台（AI 基线与老师终审）</Button>
                    <Button href={`#/report/${submissionId}`}>查看报告页（逐条规则）</Button>
                  </Space>
                  {revise.error ? (
                    <div style={{ marginTop: 8 }}>
                      <ErrorBanner
                        error={revise.error}
                        code={revise.error.code}
                        message={revise.error.message}
                        title="新建更正版本并重新初批失败"
                      />
                    </div>
                  ) : null}
                  {revise.newId && !revise.busy && !revise.error ? (
                    <Typography.Paragraph type="success" style={{ marginTop: 8, marginBottom: 0 }}>
                      已新建更正版本 {revise.newId} 并完成重新初批（旧快照保持不变）。
                    </Typography.Paragraph>
                  ) : null}
                </div>
              }
            />
            <Card
              size="small"
              title="已有 AI 初批快照内容（只读）"
              style={{ marginTop: 10 }}
            >
              <Table
                size="small"
                pagination={false}
                rowKey="code"
                scroll={{ x: 'max-content' }}
                dataSource={(Array.isArray(existingAi.findings) ? existingAi.findings : []).map((f) => {
                  const line = (Array.isArray(existingAi.score_lines) ? existingAi.score_lines : []).find(
                    (item) => item && item.code === f.code
                  ) || {}
                  return {
                    code: f.code,
                    status: f.status,
                    max_score: f.max_score,
                    awarded: line.awarded !== undefined ? line.awarded : null,
                    quote: f.quote || '',
                    reason: f.reason || '',
                    downgrade_reason: f.downgrade_reason || ''
                  }
                })}
                columns={[
                  { title: '编号', key: 'code', render: (_, row) => <span className="mono">{row.code}</span> },
                  {
                    title: '状态',
                    key: 'status',
                    render: (_, row) => (
                      <Tag color={statusTagColor(row.status)}>
                        {FINDING_STATUS_LABEL[row.status] || row.status || '—'}
                      </Tag>
                    )
                  },
                  {
                    title: '得分 / 满分',
                    key: 'score',
                    render: (_, row) => (
                      <span>
                        <strong>{row.awarded === null ? '—' : row.awarded}</strong> / {row.max_score ?? '—'}
                      </span>
                    )
                  },
                  {
                    title: '证据摘句',
                    key: 'quote',
                    render: (_, row) => (
                      <div style={{ maxWidth: 280 }}>{row.quote || <Typography.Text type="secondary">（无）</Typography.Text>}</div>
                    )
                  },
                  {
                    title: '判定说明',
                    key: 'reason',
                    render: (_, row) => (
                      <Typography.Text type="secondary">
                        {row.reason || '—'}
                        {row.downgrade_reason ? `（降级：${row.downgrade_reason}）` : ''}
                      </Typography.Text>
                    )
                  }
                ]}
              />
            </Card>
          </div>
        ) : null}
      </Card>

      <Card
        title={
          <span>
            2. 作答文本
            <InfoTip title="作答文本说明">
              学员在「我的作业」里按题拍照/选图上传后，图片保存在提交的作答页（submission_pages）。
              这里的作答文本可用云端 OCR 从作答图片识别出来，再对照图片修改；点「保存作答文本」写回提交记录后，
              再运行 AI 初批（模型只取证、后端机械算分）。「填入样例答案」会按所选采分点自动匹配对应题材。
            </InfoTip>
          </span>
        }
        style={{ marginBottom: 16 }}
      >
        {selectedIsPaperParent ? (
          <>
            <Alert
              style={{ marginBottom: 12 }}
              type="info"
              showIcon
              message="这是整卷提交的汇总记录（不是单题提交）"
              description="学员一次上传整卷图片后，系统自动判断方向并转正，再按题切分出各题切片，形成「1 份整卷提交 + 每题切片」；下方按题列出切片页与裁切区域，请进入「整卷批阅」逐题 OCR 转写、AI 初批与老师终审，全部题目终审后生成整卷报告。"
              action={
                <Button size="small" href={`#/teacher/paper-review/${selectedPaperParentId}`}>
                  进入整卷批阅
                </Button>
              }
            />
            <Typography.Text strong style={{ display: 'block', marginBottom: 6 }}>
              整卷提交切片（按题目）
            </Typography.Text>
            {paperBundle.loading ? (
              <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
                正在读取按题切片清单…
              </Typography.Text>
            ) : null}
            {paperBundle.error ? (
              <ErrorBanner error={paperBundle.error} title="整卷切片清单加载失败" />
            ) : null}
            {paperBundle.data ? (
              <div>
                <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 8 }}>
                  共 {Array.isArray(paperBundle.data.questions) ? paperBundle.data.questions.length : 0} 题：按题展示每题的切片页（原图已自动转正，不裁切页面边缘；派生页不复制原图，按来源整卷页读取后按裁切区域展示）。
                </Typography.Text>
                {(Array.isArray(paperBundle.data.questions) ? paperBundle.data.questions : []).map((entry, index) => {
                  const q = entry && entry.question ? entry.question : {}
                  const child = entry && entry.child ? entry.child : null
                  const childState = child ? String(child.state || '') : ''
                  const slicePages = (Array.isArray(entry.pages) ? entry.pages : [])
                    .filter((page) => page && page.is_deleted !== true)
                    .slice()
                    .sort(compareAnswerPages)
                  return (
                    <Card
                      key={q.id || q._id || `slice-q-${index}`}
                      size="small"
                      style={{ marginBottom: 10 }}
                      title={
                        <Space size={6} wrap>
                          <Tag>{entry.question_no || `第 ${index + 1} 题`}</Tag>
                          <span>{q.title || '未命名题目'}</span>
                        </Space>
                      }
                      extra={
                        <Space size={4} wrap>
                          <Tag color={childState === 'final_reviewed' ? 'green' : childState ? 'blue' : 'orange'}>
                            {childState ? SUBMISSION_STATE_LABEL[childState] || childState : '未生成切片'}
                          </Tag>
                          <Tag>{slicePages.length} 页切片</Tag>
                        </Space>
                      }
                    >
                      {slicePages.length ? (
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))',
                            gap: 10
                          }}
                        >
                          {slicePages.map((page, pageIndex) => {
                            const crop = page.crop && typeof page.crop === 'object' ? page.crop : null
                            const cropText = crop
                              ? ` · 裁切 x${Math.round((Number(crop.x) || 0) * 100)}% y${Math.round((Number(crop.y) || 0) * 100)}% ${Math.round((Number(crop.width) || 0) * 100)}%×${Math.round((Number(crop.height) || 0) * 100)}%`
                              : ' · 整页'
                            return (
                              <SlicePageThumb
                                key={String(page._id || page.id || page.page_id || pageIndex)}
                                page={page}
                                label={`本题第 ${pageIndex + 1} 页${page.source_page_no ? `（整卷第 ${page.source_page_no} 页）` : ''}${cropText}`}
                              />
                            )
                          })}
                        </div>
                      ) : (
                        <Typography.Text type="secondary">
                          本题尚未生成切片页（可能该题未发布给班级或切分缺失）。
                        </Typography.Text>
                      )}
                    </Card>
                  )
                })}
              </div>
            ) : null}
          </>
        ) : null}
        {!selectedIsPaperParent ? (
          <>
            {selectedPaperParentId ? (
              <Alert
                style={{ marginBottom: 12 }}
                type="info"
                showIcon
                message="该提交属于学员整卷提交（整份提交）的本题切片"
                description="建议在「整卷批阅」页按整份试卷逐题完成 OCR 转写、AI 初批与终审；全部题目终审后即可生成整卷报告。本页仍可单独处理本题。"
                action={
                  <Button size="small" href={`#/teacher/paper-review/${selectedPaperParentId}`}>
                    进入整卷批阅
                  </Button>
                }
              />
            ) : null}
            {answerPages.length > 0 ? (
              <div style={{ marginBottom: 12 }}>
                <Typography.Text strong style={{ display: 'block', marginBottom: 6 }}>
                  学员提交的作答图片（{answerPages.length} 页）
                </Typography.Text>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
                    gap: 10,
                    marginBottom: 10
                  }}
                >
                  {answerPages.map((page, pageIndex) => {
                    const pageSrc = page.image_data || pageImageMap[page.page_id] || ''
                    const pageError = pageImageErrors[page.page_id] || ''
                    return (
                      <div key={`grade-page-${page.page_id || page.page_no}`}>
                        {pageSrc ? (
                          <a href={pageSrc} target="_blank" rel="noreferrer" title="点击查看原图">
                            <img
                              src={pageSrc}
                              alt={`学员作答图片 第 ${page.page_no} 页`}
                              style={{
                                display: 'block',
                                width: '100%',
                                height: 'auto',
                                maxHeight: 300,
                                objectFit: 'contain',
                                border: '1px solid #f0f0f0',
                                borderRadius: 8,
                                background: '#fff'
                              }}
                            />
                          </a>
                        ) : pageError ? (
                          <div
                            style={{
                              border: '1px dashed #ffccc7',
                              borderRadius: 8,
                              padding: '10px 8px'
                            }}
                          >
                            <Typography.Text type="danger" style={{ fontSize: 12, display: 'block' }}>
                              第 {page.page_no} 页图片读取失败：{pageError}
                            </Typography.Text>
                            <Button
                              size="small"
                              style={{ marginTop: 6 }}
                              onClick={() => retryAnswerPageImage(page.page_id)}
                            >
                              重试加载
                            </Button>
                          </div>
                        ) : (
                          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', padding: '24px 0', textAlign: 'center', border: '1px solid #f0f0f0', borderRadius: 8 }}>
                            第 {page.page_no} 页图片加载中…
                          </Typography.Text>
                        )}
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          第 {page.page_no} 页{page.width && page.height ? ` · ${page.width}×${page.height}` : ''}
                          {Array.isArray(ocrState.pageChars) && ocrState.pageChars[pageIndex] !== undefined
                            ? ` · 已识别 ${ocrState.pageChars[pageIndex]} 字`
                            : page.ocr_text
                              ? ' · 已有识别文字'
                              : ' · 尚无识别文字'}
                        </Typography.Text>
                      </div>
                    )
                  })}
                </div>
                <Space wrap>
                  <Button
                    onClick={handleTranscribeImages}
                    loading={ocrState.busy}
                    disabled={!answerPages.length || ocrState.busy || run.busy}
                  >
                    {ocrState.busy ? '正在识别作答图片…' : '识别作答图片文字（云端 OCR）'}
                  </Button>
                  {ocrState.progress ? (
                    <Typography.Text type="secondary">{ocrState.progress}</Typography.Text>
                  ) : null}
                </Space>
                {ocrState.error ? (
                  <div style={{ marginTop: 8 }}>
                    <ErrorBanner
                      error={ocrState.error}
                      code={ocrState.error.code}
                      message={ocrState.error.message}
                      title="识别作答图片文字失败"
                    />
                  </div>
                ) : null}
                {Array.isArray(ocrState.warnings) && ocrState.warnings.length ? (
                  <Alert
                    style={{ marginTop: 8 }}
                    type="warning"
                    showIcon
                    message="OCR 识别结果可能不完整，请对照图片核对后再运行 AI 初批"
                    description={
                      <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                        {ocrState.warnings.map((item, index) => (
                          <li key={`ocr-warning-${index}`}>{item}</li>
                        ))}
                      </ul>
                    }
                  />
                ) : null}
              </div>
            ) : (
              <Typography.Paragraph type="secondary" style={{ marginBottom: 10 }}>
                {submissionId
                  ? '该提交没有上传作答图片（学员可能只填写了文本，或使用了下方的样例答案）。'
                  : '选择提交记录后，这里会显示学员拍照上传的作答图片。'}
              </Typography.Paragraph>
            )}

            <div className="row" style={{ marginBottom: 8 }}>
              <Button
                onClick={() => {
                  const matched = sampleFor(rubricKey)
                  setAnswerText(matched ? matched.answer_text : '')
                }}
                disabled={!sampleFor(rubricKey)}
              >
                {sampleFor(rubricKey) ? `填入样例答案（${sampleFor(rubricKey).title}）` : '填入样例答案'}
              </Button>
              <Typography.Text type="secondary">{answerText.length} 字</Typography.Text>
              {!sampleFor(rubricKey) ? (
                <Typography.Text type="secondary">（所选采分点暂无内置样例答案，请手工粘贴）</Typography.Text>
              ) : null}
            </div>
            <Input.TextArea
              rows={10}
              value={answerText}
              onChange={(event) => setAnswerText(event.target.value)}
              placeholder="识别出的作答文字会出现在这里；请对照上方学员作答图片核对并修改，或直接粘贴考生作答原文…"
            />
            <Space wrap style={{ marginTop: 8 }}>
              <Button
                onClick={handleSaveAnswerText}
                loading={answerSave.busy}
                disabled={!submissionId || answerSave.busy || Boolean(existingAi) || run.busy}
              >
                {answerSave.busy ? '保存中…' : '保存作答文本（转录）'}
              </Button>
              {answerPages.length > 0 && !answerText.trim() && !ocrState.busy ? (
                <Typography.Text type="warning">
                  还没有可批改的文本：请先点「识别作答图片文字」或手动录入，再运行 AI 初批。
                </Typography.Text>
              ) : null}
              {answerSave.savedAt ? (
                <Typography.Text type="secondary">作答文本已保存（{answerSave.savedAt}）。</Typography.Text>
              ) : null}
            </Space>
            {answerSave.error ? (
              <div style={{ marginTop: 8 }}>
                <ErrorBanner
                  error={answerSave.error}
                  code={answerSave.error.code}
                  message={answerSave.error.message}
                  title="保存作答文本失败"
                />
              </div>
            ) : null}
          </>
        ) : null}
      </Card>

      <Card title="3. 执行" style={{ marginBottom: 16 }}>
        {selectedIsPaperParent ? (
          <Space wrap>
            <Typography.Text type="secondary">
              整卷提交不能在这里按单题运行 AI 初批：请进入整卷批阅，逐题完成 OCR 转写、AI 初批与终审。
            </Typography.Text>
            <Button size="small" href={`#/teacher/paper-review/${selectedPaperParentId}`}>
              进入整卷批阅
            </Button>
          </Space>
        ) : (
          <>
            <Button
              type="primary"
              onClick={handleRun}
              disabled={run.busy || revise.busy || !submissionId || !answerText.trim() || Boolean(existingAi)}
              loading={run.busy}
            >
              {run.busy ? 'AI 取证中…' : '运行 AI 初批'}
            </Button>
            {!submissionId ? <Typography.Text type="secondary" style={{ marginLeft: 10 }}>需先选择提交记录</Typography.Text> : null}
            {existingAi ? (
              <Typography.Text type="secondary" style={{ marginLeft: 10 }}>
                该提交已有只读快照；重跑请用上方「新建更正版本并重新初批」。
              </Typography.Text>
            ) : null}
          </>
        )}
      </Card>

      {run.error ? (
        <ErrorBanner error={run.error} code={run.error.code} message={run.error.message} title="AI 初批失败" />
      ) : null}

      {run.error && run.error.detail && run.error.detail.problems ? (
        <Card title="Schema 校验问题（已降级为待人工批改）">
          <ul className="muted" style={{ paddingLeft: 18 }}>
            {run.error.detail.problems.map((item, index) => (
              <li key={index}>
                <code className="mono">{item.code}</code>：{item.message}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      {result ? (
        <>
          <Card title="计分结果（后端机械累加）" style={{ marginBottom: 16 }}>
            <p className="kpi">
              <span className="kpi__value">
                {result.ai_total_score} / {result.max_score}
              </span>
              <span>
                策略 {result.scoring_strategy} · 模型 {result.model} · 耗时{' '}
                {Math.round((result.elapsed_ms || 0) / 100) / 10}s
              </span>
            </p>
            <Typography.Paragraph type="secondary">{result.note}</Typography.Paragraph>
            <Table
              size="small"
              style={{ marginTop: 10 }}
              pagination={false}
              scroll={{ x: 'max-content' }}
              rowKey="code"
              dataSource={result.score_lines}
              columns={[
                {
                  title: '编号',
                  key: 'code',
                  render: (_, line) => <span className="mono">{line.code}</span>
                },
                {
                  title: '状态',
                  key: 'status',
                  render: (_, line) => (
                    <Tag color={statusTagColor(line.status)}>
                      {FINDING_STATUS_LABEL[line.status] || line.status}
                    </Tag>
                  )
                },
                {
                  title: '状态',
                  key: 'awarded',
                  render: (_, line) => (
                    <>
                      <strong>{line.awarded}</strong> / {line.max_score}
                    </>
                  )
                },
                {
                  title: '模型判定',
                  key: 'reason',
                  render: (_, line) => <Typography.Text type="secondary">{line.reason}</Typography.Text>
                },
                {
                  title: '置信度',
                  key: 'confidence',
                  render: (_, line) => {
                    const finding = result.findings.find((f) => f.code === line.code) || {}
                    return (
                      <span className="mono">
                        {typeof finding.confidence === 'number' ? finding.confidence.toFixed(2) : '—'}
                      </span>
                    )
                  }
                },
                {
                  title: '判定说明',
                  key: 'finding_reason',
                  render: (_, line) => {
                    const finding = result.findings.find((f) => f.code === line.code) || {}
                    return <Typography.Text type="secondary">{finding.reason || ''}</Typography.Text>
                  }
                }
              ]}
            />
          </Card>

          <Card
            title={
              <span>
                证据定位（后端在原文里算出来的字符区间）
                <InfoTip title="证据定位口径">
                  位置由后端 indexOf 定位，不是模型报的坐标。若 quote 找不到或无法唯一确定，
                  该条已被降级为存疑，不计分。
                </InfoTip>
              </span>
            }
            style={{ marginBottom: 16 }}
          >
            <Table
              size="small"
              style={{ marginTop: 10 }}
              pagination={false}
              scroll={{ x: 'max-content' }}
              rowKey="code"
              dataSource={result.findings}
              columns={[
                {
                  title: '编号',
                  key: 'code',
                  render: (_, f) => <span className="mono">{f.code}</span>
                },
                {
                  title: '证据摘句',
                  key: 'quote',
                  render: (_, f) => (
                    <div style={{ maxWidth: 320 }}>
                      {f.quote || <Typography.Text type="secondary">（无）</Typography.Text>}
                    </div>
                  )
                },
                {
                  title: '字符区间',
                  key: 'range',
                  render: (_, f) => (
                    <span className="mono">
                      {f.start === null || f.end === null ? (
                        <Tag color="orange">未定位</Tag>
                      ) : (
                        `${f.start}–${f.end}`
                      )}
                    </span>
                  )
                },
                {
                  title: '出现次数',
                  key: 'occurrences',
                  render: (_, f) => <span className="mono">{f.occurrences || 0}</span>
                },
                {
                  title: '降级原因',
                  key: 'downgrade_reason',
                  render: (_, f) => (
                    <Typography.Text type="secondary">{f.downgrade_reason || '—'}</Typography.Text>
                  )
                }
              ]}
            />
          </Card>

          <Card title="状态推进">
            {result.transition ? (
              <Typography.Paragraph type="secondary">
                已从「{result.transition.from}」迁移到「{result.transition.to}」
                （事件留痕：{result.transition.event_recorded ? '已写入' : '未写入'}）
              </Typography.Paragraph>
            ) : (
              <Typography.Paragraph type="secondary">
                未发生状态迁移：当前状态不允许推进到「已初批」，或状态已是目标态。
              </Typography.Paragraph>
            )}
            {submissionId ? (
              <Space wrap>
                <Button href={`#/teacher/review/${submissionId}`}>进入审核工作台（老师确认）</Button>
                <Button href={`#/report/${submissionId}`}>查看报告页</Button>
              </Space>
            ) : null}
          </Card>
        </>
      ) : null}

      <GradeReportPanel
        submissionId={submissionId}
        autoGenerate={Boolean(result)}
        refreshKey={result ? String(result.elapsed_ms || '') + ':' + String(result.ai_total_score ?? '') : ''}
        isAdmin={Boolean(me && me.role === 'admin')}
      />
    </>
  )
}
