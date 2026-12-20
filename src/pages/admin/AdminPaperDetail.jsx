/**
 * 管理员 —— 试卷详情（#/admin/papers/:id）。
 *
 * 按「一套试题」管理试卷库：
 * 1. 试卷登记：标题 / 年份 / 地区 / 考试类型 / 来源；
 * 2. 给定资料：整套试卷共享一份材料，存在 papers.material_text，学员作答时可见；
 * 3. 题目列表：本卷 Q1..Qn，逐题录入题干 / 要求 / 参考答案 / 命题意图；
 * 4. 采分点：每道题后面「导入采分点」→ 进入采分点页为该题生成或导入并绑定；
 *    未绑定采分点的题不能发布（后端 assignment.create 强制校验）。
 */
import { useCallback, useEffect, useState } from 'react'
import { Alert, Button, Card, Collapse, Dropdown, Input, Select, Table, Tabs, Tag, Typography } from 'antd'
import InfoTip from '../../components/InfoTip.jsx'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import MaterialTabs from '../../components/MaterialTabs.jsx'
import DraftQuestionEditor from '../../components/DraftQuestionEditor.jsx'
import { createAssignment, createQuestion, getPaper, getRubric, listClasses, listRecyclePapers, updatePaper } from '../../lib/api.js'
import { QUESTION_TYPE_LABEL, QUESTION_TYPES } from '../../lib/constants.js'
import { packFromPaperDetail, packToJsonText, packToMarkdown } from '../../lib/paperPack.js'

const UNFILED_ID = 'unfiled'

const EMPTY_PAPER_FORM = {
  title: '',
  year: '',
  province: '',
  examType: '',
  source: '',
  materialText: ''
}

const EMPTY_QUESTION = {
  questionNo: '',
  title: '',
  questionType: QUESTION_TYPES.SUMMARY,
  totalScore: '15',
  wordLimit: '',
  stem: '',
  requirements: '',
  referenceAnswer: '',
  intentNote: ''
}

function idOf(item) {
  if (!item) return ''
  return String(item._id || item.id || '')
}

function pickList(data, keys) {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (let i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]]
    }
  }
  return []
}

function formatTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 触发浏览器下载文本文件（导出标准包 / 校对稿） */
function downloadText(fileName, text, mime) {
  try {
    const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    setTimeout(() => URL.revokeObjectURL(url), 3000)
  } catch (error) {
    throw Object.assign(new Error('浏览器未能开始下载：' + ((error && error.message) || '未知错误')), {
      code: 'DOWNLOAD_FAILED'
    })
  }
}

export default function AdminPaperDetail({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const paperId = route && route.params ? route.params.id : ''
  const isUnfiled = paperId === UNFILED_ID

  const [state, setState] = useState({ loading: false, error: null, data: null })
  const [showQuestionForm, setShowQuestionForm] = useState(false)
  const [qForm, setQForm] = useState(EMPTY_QUESTION)
  const [qCreate, setQCreate] = useState({ busy: false, error: null, result: null })

  const [editingPaper, setEditingPaper] = useState(false)
  const [paperForm, setPaperForm] = useState(EMPTY_PAPER_FORM)
  const [paperSave, setPaperSave] = useState({ busy: false, error: null, result: null })
  // 导出标准包（JSON）/ 校对稿（Markdown）：低频率操作，统一放到试卷详情
  const [exportState, setExportState] = useState({ busy: '', error: null })
  // 顶部「回收站（N）」页签的数量，与试卷库页保持一致
  const [recycleCount, setRecycleCount] = useState(null)
  // 按试卷维度整套发布：选择班级 + 截止时间，一次发出本卷全部正式题目
  const [classes, setClasses] = useState({ loading: false, error: null, items: [] })
  const [publishForm, setPublishForm] = useState({ classId: '', deadline: '' })
  const [publishState, setPublishState] = useState({ busy: false, error: null, result: null })

  useEffect(() => {
    if (!signedIn || !paperId) return undefined
    let cancelled = false
    listRecyclePapers()
      .then((data) => {
        if (cancelled) return
        const items = Array.isArray(data) ? data : (data && (data.items || data.papers || data.list)) || []
        setRecycleCount(Array.isArray(items) ? items.length : 0)
      })
      .catch(() => {
        if (!cancelled) setRecycleCount(null)
      })
    return () => {
      cancelled = true
    }
  }, [signedIn, paperId])

  const load = useCallback(async () => {
    if (!signedIn || !paperId) return
    setState({ loading: true, error: null, data: null })
    try {
      const data = isUnfiled ? await getPaper('', { unfiled: true }) : await getPaper(paperId)
      setState({ loading: false, error: null, data })
    } catch (error) {
      setState({ loading: false, error, data: null })
    }
  }, [signedIn, paperId, isUnfiled])

  useEffect(() => {
    load()
  }, [load])

  const loadClasses = useCallback(async () => {
    if (!signedIn || isUnfiled) return
    setClasses({ loading: true, error: null, items: [] })
    try {
      const data = await listClasses()
      setClasses({ loading: false, error: null, items: pickList(data, ['classes', 'items', 'list']) })
    } catch (error) {
      setClasses({ loading: false, error, items: [] })
    }
  }, [signedIn, isUnfiled])

  useEffect(() => {
    loadClasses()
  }, [loadClasses])

  async function handlePublishPaper(event) {
    event.preventDefault()
    if (isUnfiled || publishState.busy) return
    if (!publishForm.classId) {
      setPublishState({
        busy: false,
        error: { code: 'BAD_ARGUMENT', message: '请选择要发布到的班级' },
        result: null
      })
      return
    }
    setPublishState({ busy: true, error: null, result: null })
    try {
      const result = await createAssignment({
        paper_id: paperId,
        class_id: publishForm.classId,
        deadline: publishForm.deadline.trim()
      })
      setPublishState({ busy: false, error: null, result })
      setPublishForm({ classId: '', deadline: '' })
      await load()
    } catch (error) {
      setPublishState({ busy: false, error, result: null })
    }
  }

  function openPaperEdit(paper) {
    setPaperForm({
      title: paper.title || '',
      year: paper.year || '',
      province: paper.province || '',
      examType: paper.exam_type || '',
      source: paper.source || '',
      materialText: paper.material_text || ''
    })
    setPaperSave({ busy: false, error: null, result: null })
    setEditingPaper(true)
  }

  async function handlePaperSave(event) {
    event.preventDefault()
    if (isUnfiled) return
    if (!paperForm.title.trim()) {
      setPaperSave({
        busy: false,
        error: { code: 'BAD_ARGUMENT', message: '试卷名称不能为空' },
        result: null
      })
      return
    }
    setPaperSave({ busy: true, error: null, result: null })
    try {
      const updated = await updatePaper(paperId, {
        title: paperForm.title.trim(),
        year: paperForm.year.trim(),
        province: paperForm.province.trim(),
        exam_type: paperForm.examType.trim(),
        source: paperForm.source.trim(),
        material_text: paperForm.materialText.trim()
      })
      setPaperSave({ busy: false, error: null, result: updated })
      setEditingPaper(false)
      await load()
    } catch (error) {
      setPaperSave({ busy: false, error, result: null })
    }
  }

  /** 导出标准包（JSON）/ 校对稿（Markdown）：按当前已保存的正式题目与绑定采分点重建标准包 */
  async function handleExport(kind) {
    if (isUnfiled || exportState.busy) return
    const detail = state.data
    const currentPaper = detail ? detail.item || detail.paper || null : null
    const formalQuestions = detail && Array.isArray(detail.questions)
      ? detail.questions.filter((q) => q && q.pending_import !== true)
      : []
    if (!currentPaper) {
      setExportState({
        busy: '',
        error: { code: 'PAPER_NOT_LOADED', message: '试卷数据尚未加载，无法导出标准包' }
      })
      return
    }
    if (!formalQuestions.length) {
      setExportState({
        busy: '',
        error: { code: 'NO_QUESTIONS', message: '本卷还没有正式入库的题目，无法导出标准包' }
      })
      return
    }
    setExportState({ busy: kind, error: null })
    try {
      const needed = []
      const seen = {}
      formalQuestions.forEach((q) => {
        if (!q.rubric_bound || !q.rubric_id) return
        const versionText =
          q.rubric_version === undefined || q.rubric_version === null ? '' : String(q.rubric_version)
        const key = q.rubric_id + '@v' + versionText
        if (seen[key]) return
        seen[key] = true
        needed.push({ key: key, rubric_id: q.rubric_id, version: q.rubric_version })
      })
      const fetched = await Promise.all(
        needed.map(async (item) => {
          try {
            const rubric = await getRubric(item.rubric_id, item.version)
            return { key: item.key, rubric: rubric || null }
          } catch (error) {
            // 只有「版本不存在」才按缺采分点导出；网络/鉴权失败必须如实报错，不能悄悄导出空规则
            if (error && error.code === 'RUBRIC_NOT_FOUND') return { key: item.key, rubric: null }
            throw error
          }
        })
      )
      const rubricsByKey = {}
      fetched.forEach((item) => {
        if (item.rubric) rubricsByKey[item.key] = item.rubric
      })
      const pack = packFromPaperDetail(
        { item: currentPaper, questions: formalQuestions },
        rubricsByKey,
        { generated_at: new Date().toISOString() }
      )
      const baseName = String(currentPaper.title || '试卷标准包').replace(/[\\/:*?"<>|]/g, '_')
      if (kind === 'json') {
        downloadText(`${baseName}.paperpack.json`, packToJsonText(pack), 'application/json;charset=utf-8')
      } else {
        downloadText(`${baseName}.校对稿.md`, packToMarkdown(pack), 'text/markdown;charset=utf-8')
      }
      setExportState({ busy: '', error: null })
    } catch (error) {
      setExportState({
        busy: '',
        error: {
          code: (error && error.code) || 'EXPORT_FAILED',
          message: (error && error.message) || '导出标准包失败'
        }
      })
    }
  }

  async function handleCreateQuestion(event) {
    event.preventDefault()
    setQCreate({ busy: true, error: null, result: null })

    if (!qForm.stem.trim()) {
      setQCreate({
        busy: false,
        error: { code: 'BAD_ARGUMENT', message: '题干不能为空：学员需要看到题目才能作答' },
        result: null
      })
      return
    }
    if (!qForm.totalScore || !(Number(qForm.totalScore) > 0)) {
      setQCreate({
        busy: false,
        error: { code: 'BAD_ARGUMENT', message: '题目满分必须是正数' },
        result: null
      })
      return
    }

    try {
      const created = await createQuestion({
        paper_id: paperId,
        question_no: qForm.questionNo.trim(),
        title: qForm.title.trim(),
        question_type: qForm.questionType,
        total_score: Number(qForm.totalScore),
        word_limit: qForm.wordLimit.trim() === '' ? null : Number(qForm.wordLimit),
        stem: qForm.stem.trim(),
        requirements: qForm.requirements
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
        reference_answer: qForm.referenceAnswer.trim(),
        intent_note: qForm.intentNote.trim()
      })
      setQCreate({ busy: false, error: null, result: created })
      setQForm(EMPTY_QUESTION)
      setShowQuestionForm(false)
      await load()
    } catch (error) {
      setQCreate({ busy: false, error, result: null })
    }
  }

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后管理试卷" />
  }

  const data = state.data
  const paper = data ? data.item || data.paper || null : null
  const isAdmin = Boolean(me && me.role === 'admin')
  const allQuestions = data && Array.isArray(data.questions) ? data.questions : []
  // 待修改草稿题（清洗导入未就绪）单独分组：它们尚未正式入库，不能出现在正规题目/发题入口里
  const pendingQuestions = allQuestions.filter((q) => q && q.pending_import === true)
  const questions = allQuestions.filter((q) => !(q && q.pending_import === true))
  const totalScore =
    data && data.total_score !== undefined
      ? data.total_score
      : questions.reduce((sum, q) => sum + (Number(q.total_score) || 0), 0)
  const boundCount = questions.filter((q) => q.rubric_bound).length
  const unboundQuestions = questions.filter((q) => !q.rubric_bound)
  const brokenRubricQuestions = questions.filter((q) => q.rubric_bound && q.rubric_exists === false)
  const materialText = paper ? paper.material_text || '' : ''

  const questionTypeOptions = Object.values(QUESTION_TYPES).map((type) => ({
    value: type,
    label: QUESTION_TYPE_LABEL[type] || type
  }))

  const questionColumns = [
    {
      title: '题号',
      key: 'question_no',
      render: (_, q) => <span className="mono">{q.question_no || '—'}</span>
    },
    {
      title: '题目',
      key: 'title',
      render: (_, q) => (
        <>
          <div>{q.title || '未命名题目'}</div>
          <span className="muted">
            {String(q.stem || '').slice(0, 46)}
            {String(q.stem || '').length > 46 ? '…' : ''}
          </span>
        </>
      )
    },
    {
      title: '题型',
      key: 'question_type',
      render: (_, q) => QUESTION_TYPE_LABEL[q.question_type] || q.question_type || '—'
    },
    {
      title: '满分',
      key: 'total_score',
      render: (_, q) => <span className="mono">{q.total_score}</span>
    },
    {
      title: '采分点（逐题导入）',
      key: 'rubric',
      render: (_, q) => {
        const hasRubric = Boolean(q.rubric_bound && q.rubric_id)
        return hasRubric ? (
          <Tag color="green">
            {q.rubric_id} v{q.rubric_version}
            {q.rubric_exists === false ? '（版本缺失）' : ''}
          </Tag>
        ) : (
          <Tag color="orange">未导入采分点</Tag>
        )
      }
    },
    {
      title: '已发班级',
      key: 'published_class_count',
      render: (_, q) => <span className="mono">{q.published_class_count || 0}</span>
    },
    {
      title: '提交',
      key: 'submission_count',
      render: (_, q) => (
        <span className="mono">
          {q.submission_count || 0}
          {q.pending_review_count ? (
            <Tag color="orange" style={{ marginLeft: 6 }}>
              待审 {q.pending_review_count}
            </Tag>
          ) : null}
        </span>
      )
    },
    {
      title: '操作',
      key: 'actions',
      render: (_, q) => {
        const qid = idOf(q)
        const hasRubric = Boolean(q.rubric_bound && q.rubric_id)
        return (
          <div className="row">
            <Button
              size="small"
              onClick={() => onNavigate('#/admin/rubrics/' + qid)}
            >
              {hasRubric ? '查看 / 更新采分点' : '导入采分点'}
            </Button>
            <Button
              size="small"
              onClick={() => onNavigate('#/admin/questions/' + qid)}
            >
              题目详情 / 发题
            </Button>
          </div>
        )
      }
    }
  ]

  return (
    <>
      <Tabs
        className="page-tabs"
        activeKey="manage"
        onChange={(key) => onNavigate('#/admin/assignments?tab=' + key)}
        items={[
          {
            key: 'add',
            label: <span title="添加试卷：手动录入（新建试卷 / AI 整理）/ 文档录入（文档清洗）">添加试卷</span>
          },
          {
            key: 'manage',
            label: <span title="管理试卷：全部试卷列表与删除入口">管理试卷</span>
          },
          {
            key: 'recycle',
            label: (
              <span title="回收站：删除的试卷可恢复或彻底删除">
                回收站{typeof recycleCount === 'number' ? `（${recycleCount}）` : ''}
              </span>
            )
          }
        ]}
      />

      <header className="row">
        <div>
          <Typography.Title level={3} style={{ margin: 0 }}>
            {paper ? paper.title || '未命名试卷' : '试卷详情'}
          </Typography.Title>
          <Typography.Text type="secondary">
            {paper ? [paper.year, paper.province, paper.exam_type].filter(Boolean).join(' · ') : ''}
          </Typography.Text>
        </div>
        <div className="row">
          {!isUnfiled && paper ? (
            <>
              <Dropdown
                disabled={state.loading || Boolean(exportState.busy)}
                menu={{
                  items: [
                    {
                      key: 'json',
                      label: exportState.busy === 'json' ? '正在导出 JSON…' : '导出 JSON 标准包'
                    },
                    {
                      key: 'md',
                      label: exportState.busy === 'md' ? '正在导出 Markdown…' : '导出 Markdown 校对稿'
                    }
                  ],
                  onClick: ({ key }) => handleExport(key)
                }}
              >
                <Button loading={Boolean(exportState.busy)} disabled={state.loading}>
                  导出标准包 ▾
                </Button>
              </Dropdown>
              <InfoTip title="导出标准包">
                把本卷当前正式入库的题目与已绑定采分点导出为「JSON 标准包」（整包备份，供再导入）或「Markdown
                校对稿」（纯文字，便于人工校对）。待修改的草稿题不包含；未绑定采分点的题会在校对稿的待处理清单里列出。
              </InfoTip>
              <Button
                type="primary"
                onClick={() => (editingPaper ? setEditingPaper(false) : openPaperEdit(paper))}
                disabled={paperSave.busy}
              >
                {editingPaper ? '收起试卷信息' : '编辑试卷 / 给定资料'}
              </Button>
            </>
          ) : null}
          <Button
            onClick={() => onNavigate('#/admin/assignments?tab=manage')}
          >
            ← 返回试卷库
          </Button>
        </div>
      </header>

      {exportState.error ? (
        <ErrorBanner
          error={exportState.error}
          code={exportState.error.code}
          message={exportState.error.message}
          title="导出标准包失败"
        />
      ) : null}

      {state.loading ? <LoadingBlock message="正在加载试卷…" /> : null}
      {state.error ? (
        <ErrorBanner
          error={state.error}
          code={state.error.code}
          message={state.error.message}
          title="试卷加载失败"
          onRetry={load}
        />
      ) : null}

      {data ? (
        <>
          {!isUnfiled ? (
            <Card style={{ marginBottom: 12 }}>
              <div className="row" style={{ alignItems: 'baseline', marginBottom: 8 }}>
                <Typography.Title level={5} style={{ margin: 0 }}>
                  试卷概览
                </Typography.Title>
                <Tag>正式题目 {questions.length} 题</Tag>
                <Tag>合计 {totalScore} 分</Tag>
                <Tag color={boundCount === questions.length ? 'green' : 'orange'}>
                  已导入采分点 {boundCount} / {questions.length}
                </Tag>
                {pendingQuestions.length > 0 ? (
                  <Tag color="orange">待修改 {pendingQuestions.length} 题</Tag>
                ) : null}
                <Typography.Text type="secondary">
                  {paper && paper.source ? `来源：${paper.source}` : '未填写来源'}
                </Typography.Text>
              </div>

              {editingPaper ? (
                <form onSubmit={handlePaperSave}>
                  <fieldset
                    disabled={paperSave.busy}
                    style={{ border: 'none', margin: 0, padding: 0, minWidth: 0 }}
                  >
                  <div className="grid">
                    <div className="field">
                      <Typography.Text strong className="field__label">试卷名称 *</Typography.Text>
                      <Input
                        value={paperForm.title}
                        onChange={(event) => setPaperForm({ ...paperForm, title: event.target.value })}
                      />
                    </div>
                    <div className="field">
                      <Typography.Text strong className="field__label">年份</Typography.Text>
                      <Input
                        value={paperForm.year}
                        onChange={(event) => setPaperForm({ ...paperForm, year: event.target.value })}
                      />
                    </div>
                    <div className="field">
                      <Typography.Text strong className="field__label">省份 / 地区</Typography.Text>
                      <Input
                        value={paperForm.province}
                        onChange={(event) => setPaperForm({ ...paperForm, province: event.target.value })}
                      />
                    </div>
                    <div className="field">
                      <Typography.Text strong className="field__label">考试类型</Typography.Text>
                      <Input
                        value={paperForm.examType}
                        onChange={(event) => setPaperForm({ ...paperForm, examType: event.target.value })}
                      />
                    </div>
                  </div>
                  <div className="field">
                    <Typography.Text strong className="field__label">来源说明</Typography.Text>
                    <Input
                      value={paperForm.source}
                      onChange={(event) => setPaperForm({ ...paperForm, source: event.target.value })}
                    />
                  </div>
                  <div className="field">
                    <Typography.Text strong className="field__label">给定资料原文（学员可见，整套试卷共享）</Typography.Text>
                    <Input.TextArea
                      rows={10}
                      value={paperForm.materialText}
                      onChange={(event) => setPaperForm({ ...paperForm, materialText: event.target.value })}
                      placeholder="把本套卷的给定资料粘贴到这里；留空时学员端会提示「材料由老师线下提供」。"
                    />
                    <Typography.Text type="secondary" className="field__hint">
                      当前 {paperForm.materialText.length} 字（上限 100000 字）。题目本身不再单独存材料，统一用这里。
                    </Typography.Text>
                  </div>
                  {paperSave.error ? (
                    <ErrorBanner
                      error={paperSave.error}
                      code={paperSave.error.code}
                      message={paperSave.error.message}
                      title="试卷保存失败"
                    />
                  ) : null}
                  <div className="row" style={{ marginTop: 12 }}>
                    <Button
                      type="primary"
                      htmlType="submit"
                      disabled={paperSave.busy}
                      loading={paperSave.busy}
                    >
                      {paperSave.busy ? '保存中…' : '保存试卷信息'}
                    </Button>
                    <Button
                      onClick={() => setEditingPaper(false)}
                      disabled={paperSave.busy}
                    >
                      取消
                    </Button>
                  </div>
                  </fieldset>
                </form>
              ) : (
                <>
                  {paperSave.result ? (
                    <Alert
                      type="info"
                      showIcon
                      style={{ marginBottom: 8 }}
                      message="试卷信息已保存；已发布作业仍按其发布时的采分点版本快照计分。"
                    />
                  ) : null}
                  {materialText ? (
                    <Collapse
                      defaultActiveKey={['material']}
                      items={[
                        {
                          key: 'material',
                          label: `给定资料原文（${materialText.length} 字，整套试卷共享）`,
                          children: <MaterialTabs text={materialText} />
                        }
                      ]}
                    />
                  ) : (
                    <Alert
                      type="warning"
                      showIcon
                      message={<strong>还没有录入给定资料原文</strong>}
                      description={
                        <span className="muted">
                          学员端会提示「材料由老师线下提供」，实机作答会受影响。点上方「编辑试卷 / 给定资料」补录。
                        </span>
                      }
                    />
                  )}
                </>
              )}
            </Card>
          ) : null}

          {pendingQuestions.length > 0 ? (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message={
                <strong>
                  本卷有 {pendingQuestions.length} 道题在清洗/综合清洗导入时未满足入库条件，已先记录为「待修改」草稿（尚未入库）：
                </strong>
              }
              description={
                <span className="muted">
                  在下方「待修改题目」里补全题干/满分/采分点并「保存并入库」后会进入正式题目；管理员也可审核后「直接写入」。
                  待修改题不会在发题列表出现，也不能发布作业；全部试卷列表里这份试卷会标出「待修改 N 题」。
                </span>
              }
            />
          ) : null}

          {questions.length > 0 && boundCount < questions.length ? (
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 12 }}
              message={<strong>试卷库/题目已就绪，下一步：导入本卷采分点</strong>}
              description={
                <div>
                  <p className="muted">
                    本卷还有 {questions.length - boundCount} 道题尚未导入采分点（已绑定 {boundCount} /{' '}
                    {questions.length}）。采分点逐题编写、逐题绑定——点下方每道题后面的「导入采分点」即可。
                    未绑定采分点的题不能发布给班级。
                  </p>
                  {unboundQuestions.length > 0 ? (
                    <div className="row" style={{ marginTop: 8 }}>
                      {unboundQuestions.slice(0, 3).map((q) => {
                        const qid = idOf(q)
                        return (
                          <Button
                            key={`unbound-${qid}`}
                            type="primary"
                            size="small"
                            onClick={() => onNavigate('#/admin/rubrics/' + qid)}
                          >
                            为 {q.question_no || '未编号题'} 导入采分点
                          </Button>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              }
            />
          ) : null}

          {pendingQuestions.length > 0 ? (
            <Card
              style={{ borderColor: '#f59e0b', marginBottom: 12 }}
              title={
                <Typography.Title level={5} style={{ margin: 0 }}>
                  待修改题目（清洗导入未完成，{pendingQuestions.length} 道）
                </Typography.Title>
              }
              extra={
                <Typography.Text type="secondary">
                  已记录在本卷、尚未入库；处理完后自动进入下方正式题目
                </Typography.Text>
              }
            >
              {pendingQuestions.map((q) => (
                <DraftQuestionEditor key={idOf(q)} question={q} isAdmin={isAdmin} onChanged={load} />
              ))}
            </Card>
          ) : null}

          <Card
            style={{ marginBottom: 12 }}
            title={
              <Typography.Title level={5} style={{ margin: 0 }}>
                本卷题目（{questions.length}）
                <InfoTip title="发题与计分依据">
                  发题前必须先为题目导入并绑定采分点；原题已发布作业不会因后续改绑而改变计分依据。
                </InfoTip>
              </Typography.Title>
            }
            extra={
              !isUnfiled ? (
                <Button
                  type="primary"
                  onClick={() => setShowQuestionForm((v) => !v)}
                  disabled={state.loading}
                >
                  {showQuestionForm ? '收起添加表单' : '＋ 添加题目'}
                </Button>
              ) : (
                <Typography.Text type="secondary">历史遗留题目：尚未归入任何试卷</Typography.Text>
              )
            }
          >
            {!isUnfiled && showQuestionForm ? (
              <form onSubmit={handleCreateQuestion} style={{ marginBottom: 16 }}>
                <fieldset
                  disabled={qCreate.busy}
                  style={{ border: 'none', margin: 0, padding: 0, minWidth: 0 }}
                >
                <div className="grid">
                  <div className="field">
                    <Typography.Text strong className="field__label">题号</Typography.Text>
                    <Input
                      value={qForm.questionNo}
                      onChange={(event) => setQForm({ ...qForm, questionNo: event.target.value })}
                      placeholder="留空自动编号（Q1、Q2…）"
                    />
                  </div>
                  <div className="field">
                    <Typography.Text strong className="field__label">题型</Typography.Text>
                    <Select
                      style={{ width: '100%' }}
                      value={qForm.questionType}
                      onChange={(value) => setQForm({ ...qForm, questionType: value })}
                      options={questionTypeOptions}
                    />
                  </div>
                  <div className="field">
                    <Typography.Text strong className="field__label">满分 *</Typography.Text>
                    <Input
                      type="number"
                      min="0.5"
                      step="0.5"
                      value={qForm.totalScore}
                      onChange={(event) => setQForm({ ...qForm, totalScore: event.target.value })}
                    />
                    <Typography.Text type="secondary" className="field__hint">必须与稍后导入的采分点合计一致</Typography.Text>
                  </div>
                  <div className="field">
                    <Typography.Text strong className="field__label">字数上限</Typography.Text>
                    <Input
                      type="number"
                      min="1"
                      max="5000"
                      value={qForm.wordLimit}
                      onChange={(event) => setQForm({ ...qForm, wordLimit: event.target.value })}
                      placeholder="例如 250"
                    />
                  </div>
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">标题</Typography.Text>
                  <Input
                    value={qForm.title}
                    onChange={(event) => setQForm({ ...qForm, title: event.target.value })}
                    placeholder="留空则用题干前 40 字"
                  />
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">题干 *（学员可见）</Typography.Text>
                  <Input.TextArea
                    rows={3}
                    value={qForm.stem}
                    onChange={(event) => setQForm({ ...qForm, stem: event.target.value })}
                    placeholder="例如：请根据「给定资料 1」，概括 F 市如何实现「从过去的『能办』到现在的『方便办』『高效办』」。"
                  />
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">作答要求（每行一条，学员可见）</Typography.Text>
                  <Input.TextArea
                    rows={3}
                    value={qForm.requirements}
                    onChange={(event) => setQForm({ ...qForm, requirements: event.target.value })}
                    placeholder={'全面、准确、有条理\n不超过 250 字'}
                  />
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">参考答案（仅老师可见）</Typography.Text>
                  <Input.TextArea
                    rows={4}
                    value={qForm.referenceAnswer}
                    onChange={(event) => setQForm({ ...qForm, referenceAnswer: event.target.value })}
                    placeholder="供老师校对时对照；学员端不会下发"
                  />
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">命题意图 / 批改提示（仅老师可见）</Typography.Text>
                  <Input.TextArea
                    rows={3}
                    value={qForm.intentNote}
                    onChange={(event) => setQForm({ ...qForm, intentNote: event.target.value })}
                    placeholder="例如：问的是做法而非意义；易错点是照抄案例细节"
                  />
                </div>

                {qCreate.error ? (
                  <ErrorBanner
                    error={qCreate.error}
                    code={qCreate.error.code}
                    message={qCreate.error.message}
                    title="添加题目失败"
                  />
                ) : null}

                <div className="row" style={{ marginTop: 12 }}>
                  <Button
                    type="primary"
                    htmlType="submit"
                    disabled={qCreate.busy}
                    loading={qCreate.busy}
                  >
                    {qCreate.busy ? '添加中…' : '添加题目'}
                  </Button>
                  <Button
                    onClick={() => setShowQuestionForm(false)}
                    disabled={qCreate.busy}
                  >
                    取消
                  </Button>
                </div>
                </fieldset>
              </form>
            ) : null}

            {questions.length === 0 ? (
              <EmptyState
                message={pendingQuestions.length > 0 ? '本卷还没有正式入库的题目' : '本卷还没有题目'}
                hint={
                  pendingQuestions.length > 0
                    ? `上方有 ${pendingQuestions.length} 道「待修改」题，补全并「保存并入库」后会出现在这里。`
                    : isUnfiled
                      ? '没有未归入试卷的历史题目。'
                      : '点「添加题目」录入本卷 Q1、Q2…，录好后在每道题后面点「导入采分点」。'
                }
                actionLabel="刷新"
                onAction={load}
              />
            ) : (
              <Table
                size="small"
                columns={questionColumns}
                dataSource={questions}
                rowKey={(q) => idOf(q)}
                pagination={false}
                scroll={{ x: 'max-content' }}
              />
            )}
          </Card>

          {!isUnfiled ? (
            <Card
              style={{ marginBottom: 12 }}
              title={
                <Typography.Title level={5} style={{ margin: 0 }}>
                  发布整卷给班级
                  <InfoTip title="按试卷维度发布">
                    整套试卷一次发布：把本卷全部正式题目（每道题都必须已绑定采分点）发给所选班级；
                    已发布给该班的题目自动跳过。学员端「我的作业」会看到本卷各题。
                  </InfoTip>
                </Typography.Title>
              }
            >
              {classes.error ? (
                <ErrorBanner error={classes.error} title="班级加载失败" onRetry={loadClasses} />
              ) : null}
              {pendingQuestions.length > 0 ||
              unboundQuestions.length > 0 ||
              brokenRubricQuestions.length > 0 ? (
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginBottom: 12 }}
                  message={<strong>整卷尚未就绪，暂不能整套发布</strong>}
                  description={
                    <span className="muted">
                      {pendingQuestions.length > 0
                        ? `有 ${pendingQuestions.length} 道待修改草稿题尚未入库；`
                        : ''}
                      {unboundQuestions.length > 0
                        ? `有 ${unboundQuestions.length} 道题未绑定采分点（${unboundQuestions.map((q) => q.question_no || '未编号题').join('、')}）；`
                        : ''}
                      {brokenRubricQuestions.length > 0
                        ? `有 ${brokenRubricQuestions.length} 道题绑定的采分点版本缺失（${brokenRubricQuestions.map((q) => q.question_no || '未编号题').join('、')}）；`
                        : ''}
                      处理完后即可整套发布。
                    </span>
                  }
                />
              ) : null}
              {questions.length === 0 ? (
                <p className="muted">本卷还没有正式题目，无法发布。</p>
              ) : (
                <form onSubmit={handlePublishPaper}>
                  <fieldset
                    disabled={
                      publishState.busy ||
                      pendingQuestions.length > 0 ||
                      unboundQuestions.length > 0 ||
                      brokenRubricQuestions.length > 0 ||
                      classes.loading
                    }
                    style={{ border: 'none', margin: 0, padding: 0, minWidth: 0 }}
                  >
                    <div className="grid">
                      <div className="field">
                        <Typography.Text strong className="field__label">选择班级 *</Typography.Text>
                        <Select
                          style={{ width: '100%' }}
                          value={publishForm.classId}
                          onChange={(value) => setPublishForm({ ...publishForm, classId: value })}
                          options={[
                            { value: '', label: '— 请选择 —' },
                            ...classes.items.map((c) => ({
                              value: idOf(c),
                              label: c.name || c.title || idOf(c).slice(0, 8)
                            }))
                          ]}
                        />
                      </div>
                      <div className="field">
                        <Typography.Text strong className="field__label">截止时间（选填）</Typography.Text>
                        <Input
                          type="datetime-local"
                          value={publishForm.deadline}
                          onChange={(event) =>
                            setPublishForm({ ...publishForm, deadline: event.target.value })
                          }
                        />
                      </div>
                    </div>
                    <Button
                      type="primary"
                      htmlType="submit"
                      disabled={publishState.busy}
                      loading={publishState.busy}
                    >
                      {publishState.busy ? '整套发布中…' : `发布整卷（${questions.length} 题）`}
                    </Button>
                  </fieldset>
                </form>
              )}
              {publishState.error ? (
                <ErrorBanner
                  error={publishState.error}
                  code={publishState.error.code}
                  message={publishState.error.message}
                  title="整套发布失败"
                />
              ) : null}
              {publishState.result ? (
                <Alert
                  type="success"
                  showIcon
                  style={{ marginTop: 12 }}
                  message={`已发布整卷：新建 ${publishState.result.created_count || 0} 道题作业${
                    publishState.result.skipped_count
                      ? `，跳过 ${publishState.result.skipped_count} 道已发布题目`
                      : ''
                  }。`}
                  description="学员端「我的作业」现在可以看到本卷题目。"
                />
              ) : null}
            </Card>
          ) : null}

          <p className="muted">试卷更新于 {formatTime(paper && paper.updated_at)}。</p>
        </>
      ) : null}
    </>
  )
}
