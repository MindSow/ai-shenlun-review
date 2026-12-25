/**
 * 管理员 —— 试卷库（#/admin/assignments）。
 *
 * 按「一套试题（试卷）」组织试卷库：
 * - 本页 = 试卷列表 + 新建试卷
 * - 进入某套试卷后可加题、编辑给定资料，并在每道题后面「导入采分点」
 * - 发题是「某道题」的动作，在题目详情页完成
 *
 * 为什么按套题管理：申论一套卷的给定资料是共享的（Q1–Q4 用同一份材料），
 * 采分点又必须等教研拿到后逐题导入；先成套建题，再附采分点，才符合真实教研流程。
 * 未绑定采分点的题不能发布（后端 assignment.create 强制校验）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, Input, Space, Table, Tabs, Tag, Typography } from 'antd'
import { CheckCircleFilled, FormOutlined, UploadOutlined } from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import { createPaper, deletePaper, listPapers, listRecyclePapers, purgePaper, restorePaper } from '../../lib/api.js'
import AdminComposePanel from './AdminComposePanel.jsx'
import AdminCleanPanel from './AdminCleanPanel.jsx'

function pickList(data, keys) {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (let i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]]
    }
  }
  return []
}

function idOf(item) {
  if (!item) return ''
  return String(item._id || item.id || item.paper_id || '')
}

const EMPTY_PAPER = {
  title: '',
  year: '',
  province: '',
  examType: '',
  source: '',
  materialText: ''
}

function formatTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

/**
 * 「添加试卷」页签里的两大录入方式：
 * 1. 手动录入：上下两张卡「新建试卷」「AI 整理」；
 * 2. 文档录入：唯一入口「文档清洗 → 标准包（试卷库 + 采分点）」——
 *    支持 md / txt / docx / doc / pdf（扫描版自动 OCR），先清洗成标准包再逐题核对入库；
 *    没有采分点的题可「只导入题目」（不建采分点），稍后在试卷详情逐题补采分点。
 */
const ADD_MODES = [
  {
    key: 'compose',
    title: '手动录入',
    desc: '两类：新建试卷（只填试卷信息建一份空白卷）与 AI 整理（粘贴题目与赋分要点，AI 按原文整理成可编辑表单再入库）。',
    icon: <FormOutlined />
  },
  {
    key: 'doc',
    title: '文档录入',
    desc: '上传 md / txt / docx / doc / pdf（扫描件自动 OCR），先清洗成「标准包」再逐题核对入库；没有采分点的题可只导入题目、稍后在试卷里补采分点。',
    icon: <UploadOutlined />
  }
]

/** 试卷库三个页签的 key；也用于从试卷详情页的页签带 ?tab=... 回来时定位 */
const PAPER_TABS = ['add', 'manage', 'recycle']

export default function AdminPapers({ me, onNavigate, route }) {
  const signedIn = Boolean(me && me.signedIn)

  const [state, setState] = useState({ loading: false, error: null, items: [] })
  // 请求序号：连点刷新时只采用最后一次响应（避免旧响应后到覆盖新列表）
  const loadSeqRef = useRef(0)
  const recycleSeqRef = useRef(0)
  const [form, setForm] = useState(EMPTY_PAPER)
  const [create, setCreate] = useState({ busy: false, error: null, result: null })
  // 删除试卷（移入回收站）：先点「删除」→ 行内出现「移入回收站 / 取消」→ 再点才真正调用（不用 window.confirm，
  // 某些内嵌预览会禁用系统弹窗导致点击像没反应）；失败时显示后端原因
  const [deleting, setDeleting] = useState({ busyId: '', error: null })
  const [deleteConfirmId, setDeleteConfirmId] = useState('')
  const [deleteNotice, setDeleteNotice] = useState('')
  // 回收站：删除后的试卷可恢复，或彻底删除（物理删除，不可恢复）
  const [recycle, setRecycle] = useState({ loading: false, error: null, items: [] })
  const [recycleBusy, setRecycleBusy] = useState({ id: '', action: '' })
  const [recycleConfirmPurgeId, setRecycleConfirmPurgeId] = useState('')
  const [recycleMessage, setRecycleMessage] = useState(null)

  function requestDeletePaper(item) {
    const paperId = idOf(item)
    if (!paperId || deleting.busyId) return
    const published = Number(item.published_class_count) || 0
    if (published > 0) {
      setDeleting({
        busyId: '',
        error: {
          code: 'PAPER_HAS_ASSIGNMENTS',
          message: `本卷有题目已发布给 ${published} 个班级，不能删除（需保留历史成绩）`
        }
      })
      return
    }
    setDeleting({ busyId: '', error: null })
    setDeleteConfirmId(paperId)
  }

  async function handleDeletePaper(item) {
    const paperId = idOf(item)
    if (!paperId || deleting.busyId) return
    const title = String(item.title || '未命名试卷')
    const count = Number(item.question_count) || 0
    setDeleting({ busyId: paperId, error: null })
    setDeleteNotice('')
    setDeleteConfirmId('')
    try {
      await deletePaper(paperId)
      setDeleting({ busyId: '', error: null })
      setDeleteNotice(`已移入回收站：${title}（${count} 题）。可在「回收站」页签恢复或彻底删除。`)
      await Promise.all([load(), loadRecycle()])
    } catch (error) {
      setDeleting({
        busyId: '',
        error: {
          code: (error && error.code) || 'DELETE_FAILED',
          message: (error && error.message) || '删除试卷失败'
        }
      })
    }
  }

  function requestPurgePaper(item) {
    const paperId = idOf(item)
    if (!paperId || recycleBusy.id) return
    const locked =
      Number(item.assignment_count) > 0 || Number(item.submission_count) > 0
    if (locked) {
      setRecycleMessage({
        kind: 'error',
        code: 'PAPER_HAS_ASSIGNMENTS',
        text: `「${item.title || '未命名试卷'}」有班级作业或学员提交记录，不能彻底删除（可恢复后保留历史成绩）`
      })
      return
    }
    setRecycleMessage(null)
    setRecycleConfirmPurgeId(paperId)
  }

  async function handleRestorePaper(item) {
    const paperId = idOf(item)
    if (!paperId || recycleBusy.id) return
    setRecycleBusy({ id: paperId, action: 'restore' })
    setRecycleMessage(null)
    setRecycleConfirmPurgeId('')
    try {
      await restorePaper(paperId)
      setRecycleBusy({ id: '', action: '' })
      setRecycleMessage({
        kind: 'ok',
        text: `已恢复试卷「${item.title || '未命名试卷'}」到试卷库（题目与采分点一起恢复）。`
      })
      await Promise.all([load(), loadRecycle()])
    } catch (error) {
      setRecycleBusy({ id: '', action: '' })
      setRecycleMessage({
        kind: 'error',
        code: (error && error.code) || 'RESTORE_FAILED',
        text: (error && error.message) || '恢复试卷失败'
      })
    }
  }

  async function handlePurgePaper(item) {
    const paperId = idOf(item)
    if (!paperId || recycleBusy.id) return
    const title = String(item.title || '未命名试卷')
    const count = Number(item.question_count) || 0
    setRecycleBusy({ id: paperId, action: 'purge' })
    setRecycleMessage(null)
    setRecycleConfirmPurgeId('')
    try {
      await purgePaper(paperId)
      setRecycleBusy({ id: '', action: '' })
      setRecycleMessage({
        kind: 'ok',
        text: `已彻底删除试卷「${title}」（${count} 题及配套采分点已从数据库永久删除，不可恢复）。`
      })
      await Promise.all([load(), loadRecycle()])
    } catch (error) {
      setRecycleBusy({ id: '', action: '' })
      setRecycleMessage({
        kind: 'error',
        code: (error && error.code) || 'PURGE_FAILED',
        text: (error && error.message) || '彻底删除试卷失败'
      })
    }
  }

  // 试卷库页分三个页签：「添加试卷」「管理试卷」「回收站」；进页默认落在「添加试卷」
  const [tab, setTab] = useState('add')
  // 从试卷详情页点页签回来（#/admin/assignments?tab=manage 等）时定位到对应页签；没有 ?tab= 就回默认
  const requestedTab = route && route.query ? route.query.tab : ''
  useEffect(() => {
    setTab(PAPER_TABS.includes(requestedTab) ? requestedTab : 'add')
  }, [requestedTab])

  function changeTab(key) {
    setTab(key)
    if (typeof onNavigate === 'function') onNavigate('#/admin/assignments' + (key ? '?tab=' + key : ''))
  }
  // 添加方式：默认手动录入（AI 整理，主要录入方式）
  const [addMode, setAddMode] = useState('compose')

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setState({ loading: true, error: null, items: [] })
    try {
      const data = await listPapers()
      if (seq !== loadSeqRef.current) return
      setState({ loading: false, error: null, items: pickList(data, ['items', 'papers', 'list']) })
    } catch (error) {
      if (seq !== loadSeqRef.current) return
      setState({ loading: false, error, items: [] })
    }
  }, [])

  const loadRecycle = useCallback(async () => {
    const seq = ++recycleSeqRef.current
    setRecycle((prev) => ({ loading: true, error: null, items: prev.items }))
    try {
      const data = await listRecyclePapers()
      if (seq !== recycleSeqRef.current) return
      setRecycle({
        loading: false,
        error: null,
        items: pickList(data, ['items', 'papers', 'list'])
      })
    } catch (error) {
      if (seq !== recycleSeqRef.current) return
      setRecycle({ loading: false, error, items: [] })
    }
  }, [])

  useEffect(() => {
    if (!signedIn) return
    load()
    loadRecycle()
  }, [signedIn, load, loadRecycle])

  async function handleCreate(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
    setCreate({ busy: true, error: null, result: null })

    if (!form.title.trim()) {
      setCreate({
        busy: false,
        error: { code: 'BAD_ARGUMENT', message: '试卷名称不能为空（例如 2024 山东省考 A 卷）' },
        result: null
      })
      return
    }

    try {
      const created = await createPaper({
        title: form.title.trim(),
        year: form.year.trim(),
        province: form.province.trim(),
        exam_type: form.examType.trim(),
        source: form.source.trim(),
        material_text: form.materialText.trim()
      })
      setCreate({ busy: false, error: null, result: created })
      setForm(EMPTY_PAPER)
      await load()
      const newId = idOf(created)
      if (newId) onNavigate('#/admin/papers/' + newId)
    } catch (error) {
      setCreate({ busy: false, error, result: null })
    }
  }

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后管理试卷库" />
  }

  const items = state.items
  // 试卷库搜索（本地过滤：标题 / 年份 / 地区 / 考试类型 / 试卷 ID）
  const [paperKeyword, setPaperKeyword] = useState('')

  const paperRows = items.map((item) => {
    const paperId = idOf(item)
    const questionCount = Number(item.question_count) || 0
    const pendingCount = Number(item.pending_question_count) || 0
    const boundCount = Number(item.rubric_bound_count) || 0
    const missing = Math.max(questionCount - boundCount, 0)
    const virtual = item.virtual === true || !paperId
    return {
      key: paperId || 'unfiled',
      item,
      paperId,
      questionCount,
      pendingCount,
      boundCount,
      missing,
      virtual
    }
  })

  const visiblePaperRows = (() => {
    const kw = String(paperKeyword || '').trim().toLowerCase()
    if (!kw) return paperRows
    return paperRows.filter((row) => {
      const it = row.item || {}
      const hay = [it.title, it.year, it.province, it.exam_type, row.paperId].filter(Boolean).join(' ').toLowerCase()
      return hay.includes(kw)
    })
  })()

  const paperColumns = [
    {
      title: '试卷',
      key: 'title',
      render: (_, row) => {
        const { item, paperId, pendingCount, virtual } = row
        return (
          <>
            <div>
              {item.title || '未命名试卷'}{' '}
              {pendingCount > 0 ? (
                <Tag color="orange" style={{ marginLeft: 4 }}>
                  待修改 {pendingCount} 题
                </Tag>
              ) : null}
            </div>
            {virtual ? (
              <Tag color="orange">历史数据</Tag>
            ) : (
              <span className="muted mono">{paperId.slice(0, 8)}</span>
            )}
          </>
        )
      }
    },
    {
      title: '年份 / 地区',
      key: 'year',
      render: (_, row) =>
        [row.item.year, row.item.province, row.item.exam_type].filter(Boolean).join(' · ') || '—'
    },
    {
      title: '题目数',
      key: 'question_count',
      render: (_, row) => {
        const { pendingCount, questionCount } = row
        return (
          <span className="mono">
            {questionCount}
            {pendingCount > 0 ? (
              <div>
                <span className="muted">另有待修改 {pendingCount} 题（未入库）</span>
              </div>
            ) : null}
          </span>
        )
      }
    },
    {
      title: '已导入采分点',
      key: 'rubric_bound_count',
      render: (_, row) => {
        const { pendingCount, questionCount, boundCount, missing } = row
        return questionCount === 0 ? (
          pendingCount > 0 ? (
            <Tag color="orange">待修改 {pendingCount} 题未入库</Tag>
          ) : (
            <span className="muted">尚未录题</span>
          )
        ) : missing === 0 ? (
          <Tag color="green">
            {boundCount} / {questionCount} 已绑定
          </Tag>
        ) : (
          <Tag color="orange">
            {boundCount} / {questionCount}，还差 {missing} 题
          </Tag>
        )
      }
    },
    {
      title: '已发布班级',
      key: 'published_class_count',
      render: (_, row) => <span className="mono">{row.item.published_class_count || 0}</span>
    },
    {
      title: '更新时间',
      key: 'updated_at',
      render: (_, row) => (
        <span className="muted">{formatTime(row.item.updated_at || row.item.created_at)}</span>
      )
    },
    {
      title: '操作',
      key: 'actions',
      render: (_, row) => {
        const { item, paperId, questionCount, virtual } = row
        return (
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <Button
              size="small"
              onClick={() => onNavigate('#/admin/papers/' + (paperId || 'unfiled'))}
            >
              进入试卷
            </Button>
            {!virtual && deleteConfirmId === paperId ? (
              <>
                <Button
                  type="primary"
                  size="small"
                  onClick={() => handleDeletePaper(item)}
                  disabled={Boolean(deleting.busyId)}
                  title={`确认删除试卷「${item.title || '未命名试卷'}」及其 ${questionCount} 道题`}
                >
                  {deleting.busyId === paperId ? '删除中…' : '移入回收站'}
                </Button>
                <Button
                  size="small"
                  onClick={() => setDeleteConfirmId('')}
                  disabled={Boolean(deleting.busyId)}
                >
                  取消
                </Button>
              </>
            ) : !virtual ? (
              <Button
                size="small"
                onClick={() => requestDeletePaper(item)}
                disabled={Boolean(deleting.busyId)}
                title={
                  Number(item.published_class_count) > 0
                    ? '本卷有题目已发布给班级，不能删除（保留历史成绩）'
                    : '删除这套试卷（移入回收站，可恢复或彻底删除）'
                }
              >
                {deleting.busyId === paperId ? '删除中…' : '删除'}
              </Button>
            ) : null}
          </div>
        )
      }
    }
  ]

  const recycleRows = recycle.items.map((item) => {
    const paperId = idOf(item)
    const questionCount = Number(item.question_count) || 0
    const locked =
      Number(item.assignment_count) > 0 || Number(item.submission_count) > 0
    const busy = recycleBusy.id === paperId
    return {
      key: paperId || `trash-${item.title || ''}`,
      item,
      paperId,
      questionCount,
      locked,
      busy
    }
  })

  const recycleColumns = [
    {
      title: '试卷',
      key: 'title',
      render: (_, row) => {
        const { item, paperId, locked } = row
        return (
          <>
            <div>{item.title || '未命名试卷'}</div>
            <span className="muted mono">{paperId.slice(0, 8)}</span>
            {locked ? (
              <div>
                <Tag color="orange" style={{ marginTop: 4 }}>
                  有班级作业/提交，不可彻底删除
                </Tag>
              </div>
            ) : null}
          </>
        )
      }
    },
    {
      title: '题目数',
      key: 'question_count',
      render: (_, row) => <span className="mono">{row.questionCount}</span>
    },
    {
      title: '删除时间',
      key: 'deleted_at',
      render: (_, row) => (
        <span className="muted">{formatTime(row.item.deleted_at)}</span>
      )
    },
    {
      title: '操作',
      key: 'actions',
      render: (_, row) => {
        const { item, paperId, busy } = row
        return (
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {recycleConfirmPurgeId === paperId ? (
              <>
                <Button
                  type="primary"
                  size="small"
                  onClick={() => handlePurgePaper(item)}
                  disabled={Boolean(recycleBusy.id)}
                  title="永久删除这套试卷及其题目、采分点，不可恢复"
                >
                  {busy ? '彻底删除中…' : '确认彻底删除'}
                </Button>
                <Button
                  size="small"
                  onClick={() => setRecycleConfirmPurgeId('')}
                  disabled={Boolean(recycleBusy.id)}
                >
                  取消
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="small"
                  onClick={() => handleRestorePaper(item)}
                  disabled={Boolean(recycleBusy.id)}
                >
                  {busy && recycleBusy.action === 'restore' ? '恢复中…' : '恢复'}
                </Button>
                <Button
                  size="small"
                  onClick={() => requestPurgePaper(item)}
                  disabled={Boolean(recycleBusy.id)}
                  title={
                    row.locked
                      ? '有班级作业或学员提交记录，不能彻底删除'
                      : '永久删除，不可恢复'
                  }
                >
                  {busy && recycleBusy.action === 'purge' ? '彻底删除中…' : '彻底删除'}
                </Button>
              </>
            )}
          </div>
        )
      }
    }
  ]

  return (
    <>
      <Tabs
        className="page-tabs"
        activeKey={tab}
        onChange={changeTab}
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
            label: <span title="回收站：删除的试卷可恢复或彻底删除">回收站（{recycle.items.length}）</span>
          }
        ]}
      />

      {tab === 'add' ? (
        <>
      <div className="admin-papers__modes" role="group" aria-label="选择添加方式">
        {ADD_MODES.map((mode) => {
          const active = addMode === mode.key
          return (
            <Card
              key={mode.key}
              size="small"
              hoverable
              role="button"
              tabIndex={0}
              aria-pressed={active}
              className={`admin-papers__mode${active ? ' admin-papers__mode--active' : ''}`}
              onClick={() => setAddMode(mode.key)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  setAddMode(mode.key)
                }
              }}
            >
              <div className="admin-papers__mode-head">
                <span className="admin-papers__mode-icon">{mode.icon}</span>
                <span className="admin-papers__mode-title">{mode.title}</span>
                {active ? <CheckCircleFilled className="admin-papers__mode-check" /> : null}
              </div>
              <div className="admin-papers__mode-desc">{mode.desc}</div>
            </Card>
          )
        })}
      </div>

      {addMode === 'compose' ? (
        <>
      <Card
        style={{ marginBottom: 12 }}
        title={
          <Typography.Title level={5} style={{ margin: 0 }}>
            新建试卷
          </Typography.Title>
        }
      >
          <form onSubmit={handleCreate}>
            <div className="grid">
              <div className="field">
                <Typography.Text strong className="field__label">试卷名称 *</Typography.Text>
                <Input
                  value={form.title}
                  onChange={(event) => setForm({ ...form, title: event.target.value })}
                  placeholder="例如 2024 山东省考 A 卷"
                />
              </div>
              <div className="field">
                <Typography.Text strong className="field__label">年份</Typography.Text>
                <Input
                  value={form.year}
                  onChange={(event) => setForm({ ...form, year: event.target.value })}
                  placeholder="例如 2024"
                />
              </div>
              <div className="field">
                <Typography.Text strong className="field__label">省份 / 地区</Typography.Text>
                <Input
                  value={form.province}
                  onChange={(event) => setForm({ ...form, province: event.target.value })}
                  placeholder="例如 山东"
                />
              </div>
              <div className="field">
                <Typography.Text strong className="field__label">考试类型</Typography.Text>
                <Input
                  value={form.examType}
                  onChange={(event) => setForm({ ...form, examType: event.target.value })}
                  placeholder="例如 省考"
                />
              </div>
            </div>

            <div className="field">
              <Typography.Text strong className="field__label">来源说明（选填）</Typography.Text>
              <Input
                value={form.source}
                onChange={(event) => setForm({ ...form, source: event.target.value })}
                placeholder="例如 2024 山东省考 A 卷真题"
              />
            </div>

            <div className="field">
              <Typography.Text strong className="field__label">给定资料原文（选填：整卷共享的阅读材料，学员端会展示）</Typography.Text>
              <Input.TextArea
                rows={6}
                value={form.materialText}
                onChange={(event) => setForm({ ...form, materialText: event.target.value })}
                placeholder="整套试卷共享的给定资料。留空时学员端会提示「材料由老师线下提供」。"
              />
              <Typography.Text type="secondary" className="field__hint">
                填了会随试卷保存，并在学员作答页展示；留空可稍后在试卷详情补录。上限 100000 字，同一套题的所有小题共用这一份材料。
              </Typography.Text>
            </div>
          </form>

          {create.error ? (
            <ErrorBanner
              error={create.error}
              code={create.error.code}
              message={create.error.message}
              title="新建试卷失败"
            />
          ) : null}

          <div className="row" style={{ marginTop: 12 }}>
            <Button
              type="primary"
              onClick={() => handleCreate()}
              disabled={create.busy}
              loading={create.busy}
            >
              {create.busy ? '创建中…' : '创建并进入试卷'}
            </Button>
            <Button
              onClick={() => setForm(EMPTY_PAPER)}
              disabled={create.busy}
            >
              取消
            </Button>
          </div>
        </Card>

        <AdminComposePanel
          onSaved={(paperId) => {
            load()
            if (paperId) onNavigate('#/admin/papers/' + paperId)
          }}
        />
        </>
      ) : null}

      {addMode === 'doc' ? (
        <AdminCleanPanel
          onSaved={(paperId, options) => {
            load()
            // options.navigate === false：清洗导入还有待修改题时只刷新列表，不立刻跳走
            const navigate = !options || options.navigate !== false
            if (paperId && navigate) onNavigate('#/admin/papers/' + paperId)
          }}
        />
      ) : null}
        </>
      ) : null}

      {tab === 'manage' ? (
        <>
      {state.error ? <ErrorBanner error={state.error} title="试卷列表加载失败" onRetry={load} /> : null}
      {state.loading ? <LoadingBlock message="正在加载试卷库（试卷列表）…" /> : null}
      {deleting.error ? (
        <ErrorBanner
          error={deleting.error}
          code={deleting.error.code}
          message={deleting.error.message}
          title="删除试卷失败"
        />
      ) : null}
      {deleteNotice ? (
        <Alert type="info" showIcon message={deleteNotice} style={{ marginBottom: 12 }} />
      ) : null}

      {!state.loading && !state.error && items.length === 0 ? (
        <EmptyState
          message="还没有试卷"
          hint="到「添加试卷」选择一种方式建卷（手动录入：新建试卷 / AI 整理；文档录入：文档清洗），再在试卷内添加题目；题目录好后可在题后导入采分点。"
          actionLabel="去添加试卷"
          onAction={() => setTab('add')}
        />
      ) : null}

      {!state.loading && !state.error && items.length > 0 ? (
        <Card
          style={{ marginBottom: 12 }}
          title={
            <Typography.Title level={5} style={{ margin: 0 }}>
              全部试卷（{items.length}）
            </Typography.Title>
          }
          extra={
            <Space size={8}>
              <Input.Search
                allowClear
                size="small"
                style={{ width: 220 }}
                placeholder="搜索试卷 / 年份 / 地区"
                value={paperKeyword}
                onChange={(event) => setPaperKeyword(event.target.value)}
              />
              <Button onClick={load} loading={state.loading}>
                刷新
              </Button>
            </Space>
          }
        >
          <Table
            size="small"
            columns={paperColumns}
            dataSource={visiblePaperRows}
            rowKey="key"
            pagination={false}
            locale={{ emptyText: paperKeyword.trim() ? '没有匹配的试卷，清空搜索关键字试试' : '还没有试卷，先到「添加试卷」建一份' }}
            scroll={{ x: 'max-content' }}
          />
        </Card>
      ) : null}
        </>
      ) : null}

      {tab === 'recycle' ? (
        <Card
          title={
            <Typography.Title level={5} style={{ margin: 0 }}>
              回收站（{recycle.items.length}）
            </Typography.Title>
          }
          extra={
            <Button
              onClick={loadRecycle}
              disabled={recycle.loading || Boolean(recycleBusy.id)}
              loading={recycle.loading}
            >
              刷新
            </Button>
          }
        >
        <p className="muted">
          删除的试卷会先进入回收站：点「恢复」放回试卷库（题目与采分点一起恢复）；点「彻底删除」将永久删除试卷、题目及配套采分点，且不可恢复。已有班级作业或学员提交记录的试卷不能彻底删除。
        </p>

        {recycleMessage ? (
          recycleMessage.kind === 'error' ? (
            <ErrorBanner
              error={{ code: recycleMessage.code, message: recycleMessage.text }}
              code={recycleMessage.code}
              message={recycleMessage.text}
              title="回收站操作失败"
            />
          ) : (
            <Alert type="info" showIcon message={recycleMessage.text} style={{ marginBottom: 12 }} />
          )
        ) : null}
        {recycle.error ? (
          <ErrorBanner error={recycle.error} title="回收站加载失败" onRetry={loadRecycle} />
        ) : null}
        {recycle.loading ? <LoadingBlock message="正在加载回收站…" /> : null}
        {!recycle.loading && !recycle.error && recycle.items.length === 0 ? (
          <p className="muted">回收站是空的。</p>
        ) : null}

        {!recycle.loading && !recycle.error && recycle.items.length > 0 ? (
          <Table
            size="small"
            columns={recycleColumns}
            dataSource={recycleRows}
            rowKey="key"
            pagination={false}
            scroll={{ x: 'max-content' }}
          />
        ) : null}
        </Card>
      ) : null}
    </>
  )
}
