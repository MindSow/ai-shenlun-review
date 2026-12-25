/**
 * 老师 —— 待审核队列（Ant Design 表格）。
 *
 * 数据只经 listSubmissions({ scope: 'review_queue' }) 取得。
 * 队列里的顺序与「可审核」判定都由后端决定；前端只展示，不自行放宽。
 * 整份提交（整卷上传后按题切分）的逐题子提交合并成一行，点「整卷批阅」按整份试卷逐题处理；
 * 普通逐题提交仍是一行一份，点「开始审核」进入单题审核工作台。
 * 表头常驻 KPI「3 分钟/份」，提醒审核节奏。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Card, Input, Space, Statistic, Table, Tag, Typography } from 'antd'
import { AuditOutlined, ReloadOutlined } from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import { getPaperProcessingIssues, listSubmissions, retryPaperProcessingIssue } from '../../lib/api.js'
import {
  REVIEW_KPI_SECONDS,
  SUBMISSION_STATE,
  SUBMISSION_STATE_LABEL
} from '../../lib/constants.js'
import { groupReviewQueueItems } from '../../features/submission/paperSubmissionView.js'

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
    if (value && typeof value === 'object') {
      const nested = value.name || value.title || value.nickname
      if (nested) return String(nested)
    }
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

function initialStateOf(item) {
  if (!item) return ''
  return item.ai_state || item.initial_state || item.initial_review_state || item.ai_status || ''
}

function estimateOf(item) {
  const raw = item && (item.estimate_seconds || item.estimate_minutes)
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return `≈ ${Math.round(REVIEW_KPI_SECONDS / 60)} 分钟`
  }
  if (item.estimate_minutes) return `≈ ${Math.round(Number(item.estimate_minutes))} 分钟`
  return `≈ ${(seconds / 60).toFixed(1)} 分钟`
}

export default function TeacherQueue({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const [state, setState] = useState({ loading: false, error: null, items: [] })
  // 请求序号：连点「刷新队列」时只采用最后一次响应
  const loadSeqRef = useRef(0)
  const [failures, setFailures] = useState({ loading: false, items: [], error: null, busyId: '' })
  // 队列筛选（前端本地过滤，不改变后端返回与可审核判定）：全部 / 整卷 / 降级 + 关键字（学员/学号/标题/ID）
  const [queueFilter, setQueueFilter] = useState('all')
  const [queueKeyword, setQueueKeyword] = useState('')

  const loadFailures = useCallback(async () => {
    try {
      const data = await getPaperProcessingIssues()
      setFailures({ loading: false, items: data && Array.isArray(data.failures) ? data.failures : [], error: null, busyId: '' })
    } catch (error) {
      setFailures((prev) => Object.assign({}, prev, { loading: false, error: error }))
    }
  }, [])

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setState({ loading: true, error: null, items: [] })
    loadFailures()
    try {
      const data = await listSubmissions({ scope: 'review_queue' })
      if (seq !== loadSeqRef.current) return
      setState({
        loading: false,
        error: null,
        items: pickList(data, ['submissions', 'items', 'list', 'records'])
      })
    } catch (error) {
      if (seq !== loadSeqRef.current) return
      setState({ loading: false, error, items: [] })
    }
  }, [loadFailures])

  async function handleRetryFailure(submissionId) {
    if (!submissionId || failures.busyId) return
    setFailures((prev) => Object.assign({}, prev, { busyId: submissionId }))
    try {
      await retryPaperProcessingIssue(submissionId)
    } catch (error) {
      /* 由列表刷新后的 error 字段提示 */
    }
    await loadFailures()
  }

  useEffect(() => {
    if (!signedIn) return
    load()
  }, [signedIn, load])

  // 同一整卷父提交下的逐题待审子提交合并为一行「整卷批阅」；普通逐题提交保持一行一份
  const rows = useMemo(() => {
    const groups = groupReviewQueueItems(state.items)
    return groups.map((group) => {
      if (group.kind !== 'paper') return Object.assign({}, group.item, { is_paper_group: false, group })
      const children = group.items
      const degraded = children.some((it) => (it.state || it.status) === SUBMISSION_STATE.MANUAL_PENDING)
      return Object.assign({}, children[0], {
        _id: group.id,
        id: group.id,
        paper_parent_id: group.id,
        is_paper_group: true,
        group,
        title: group.title,
        assignment_title: group.title,
        paper_title: group.title,
        student_name: group.student_name,
        student_no: group.student_no,
        state: degraded ? SUBMISSION_STATE.MANUAL_PENDING : (children[0].state || children[0].status || ''),
        paper_pending_count: group.pending_count,
        paper_degraded_count: group.degraded_count,
        updated_at: children.reduce((latest, it) => {
          const time = it && (it.updated_at || it.submitted_at || it.created_at)
          if (!latest) return time
          if (!time) return latest
          return Date.parse(time) > Date.parse(latest) ? time : latest
        }, '')
      })
    })
  }, [state.items])

  // 可见行：按筛选态 + 关键字过滤（关键字匹配学员、学号、标题、提交 ID）
  const visibleRows = useMemo(() => {
    const kw = String(queueKeyword || '').trim().toLowerCase()
    return rows.filter((row) => {
      if (queueFilter === 'paper' && !(row && row.is_paper_group)) return false
      if (queueFilter === 'degraded') {
        const degraded = row && row.is_paper_group
          ? Number(row.paper_degraded_count) > 0
          : (row && (row.state || row.status)) === SUBMISSION_STATE.MANUAL_PENDING
        if (!degraded) return false
      }
      if (!kw) return true
      const id = String((row && (row._id || row.id || row.submission_id)) || '')
      const hay = [row && row.student_name, row && row.student_no, row && row.title, row && row.paper_title, id].filter(Boolean).join(' ').toLowerCase()
      return hay.includes(kw)
    })
  }, [rows, queueFilter, queueKeyword])

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后查看待审核队列" />
  }

  const items = rows
  const paperGroupCount = rows.filter((row) => row && row.is_paper_group).length
  const degradedCount = state.items.filter((item) => (item.state || item.status) === SUBMISSION_STATE.MANUAL_PENDING).length

  const columns = [
    {
      title: '提交',
      key: 'submission',
      width: 320,
      render: (_, item) => {
        const id = (item && (item._id || item.id || item.submission_id)) || ''
        const isPaperGroup = Boolean(item && item.is_paper_group)
        const title = isPaperGroup
          ? readText(item, ['title', 'assignment_title', 'paper_title'])
          : readText(item, ['assignment_title', 'title', 'assignment_name'])
        return (
          <div>
            <Typography.Text strong>
              {title || (isPaperGroup ? '整卷提交' : '未命名作业')}
            </Typography.Text>
            {isPaperGroup ? (
              <Tag color="purple" style={{ marginLeft: 6 }}>
                整份提交 · 全卷批阅
              </Tag>
            ) : null}
            <Typography.Text type="secondary" className="mono" style={{ display: 'block', fontSize: 12 }}>
              {isPaperGroup ? `整卷提交 ID：${id}` : id || '提交 ID 未返回'}
            </Typography.Text>
            <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
              进入队列：{formatTime(item && (item.updated_at || item.submitted_at || item.created_at))}
            </Typography.Text>
          </div>
        )
      }
    },
    {
      title: '学员',
      key: 'student',
      render: (_, item) => readText(item, ['student_name', 'student', 'user_name', 'name']) || '—'
    },
    {
      title: 'AI 初批状态',
      key: 'ai_state',
      render: (_, item) => {
        const aiState = initialStateOf(item)
        if (!aiState) return <Typography.Text type="secondary">未返回</Typography.Text>
        return SUBMISSION_STATE_LABEL[aiState] ? (
          <StatusBadge state={aiState} />
        ) : (
          <Tag>{String(aiState)}</Tag>
        )
      }
    },
    {
      title: '队列状态',
      key: 'queue_state',
      render: (_, item) => {
        if (item && item.is_paper_group) {
          return (
            <Space size={4} wrap>
              <Tag color="purple">整卷待审 {item.paper_pending_count} 题</Tag>
              {item.paper_total_count ? <Tag>共 {item.paper_total_count} 题</Tag> : null}
              {item.paper_degraded_count > 0 ? (
                <Tag color="red">待人工 {item.paper_degraded_count} 题</Tag>
              ) : null}
            </Space>
          )
        }
        return <StatusBadge state={item && (item.state || item.status)} />
      }
    },
    {
      title: '降级',
      key: 'degraded',
      render: (_, item) => {
        if (item && item.is_paper_group) {
          return item.paper_degraded_count > 0 ? (
            <Tag color="red">已降级 {item.paper_degraded_count} 题</Tag>
          ) : (
            <Typography.Text type="secondary">否</Typography.Text>
          )
        }
        const queueState = item && (item.state || item.status)
        return queueState === SUBMISSION_STATE.MANUAL_PENDING ? (
          <Tag color="red">已降级 · 待人工批改</Tag>
        ) : (
          <Typography.Text type="secondary">否</Typography.Text>
        )
      }
    },
    {
      title: '预估审核耗时',
      key: 'estimate',
      render: (_, item) => estimateOf(item)
    },
    {
      title: '操作',
      key: 'action',
      fixed: 'right',
      render: (_, item) => {
        const id = (item && (item._id || item.id || item.submission_id)) || ''
        if (!id) return <Typography.Text type="secondary">缺少提交 ID，无法进入审核</Typography.Text>
        if (item && item.is_paper_group) {
          return (
            <Button
              type="primary"
              size="small"
              icon={<AuditOutlined />}
              onClick={() => onNavigate(`#/teacher/paper-review/${id}`)}
            >
              整卷批阅
            </Button>
          )
        }
        return (
          <Button
            type="primary"
            size="small"
            icon={<AuditOutlined />}
            onClick={() => onNavigate(`#/teacher/review/${id}`)}
          >
            开始审核
          </Button>
        )
      }
    }
  ]

  return (
    <>
      <Card style={{ marginBottom: 16 }} styles={{ body: { padding: '14px 20px' } }}>
        <Space size={28} wrap align="center">
          <Statistic
            title="审核 KPI（超时不阻断，仅提醒）"
            value={Math.round(REVIEW_KPI_SECONDS / 60)}
            suffix="分钟/份"
            valueStyle={{ fontSize: 22, color: '#1677ff' }}
          />
          <Space size={8} wrap>
            <Tag
              color={queueFilter === 'all' ? 'blue' : 'default'}
              style={{ cursor: 'pointer' }}
              onClick={() => setQueueFilter('all')}
            >
              待审 {items.length} 份
            </Tag>
            {paperGroupCount > 0 ? (
              <Tag
                color={queueFilter === 'paper' ? 'purple' : 'default'}
                style={{ cursor: 'pointer' }}
                onClick={() => setQueueFilter('paper')}
              >
                其中整卷 {paperGroupCount} 份
              </Tag>
            ) : null}
            <Tag
              color={queueFilter === 'degraded' ? 'red' : degradedCount > 0 ? 'red' : 'default'}
              style={{ cursor: 'pointer' }}
              onClick={() => setQueueFilter('degraded')}
            >
              降级待人工 {degradedCount} 份
            </Tag>
            <Input.Search
              allowClear
              size="small"
              style={{ width: 240 }}
              placeholder="搜索学员 / 学号 / 标题 / ID"
              value={queueKeyword}
              onChange={(event) => setQueueKeyword(event.target.value)}
            />
          </Space>
          <Button icon={<ReloadOutlined />} loading={state.loading} onClick={load}>
            刷新队列
          </Button>
        </Space>
      </Card>

      {failures.error ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="整卷后台处理失败列表加载失败"
          description={(failures.error && failures.error.message) || '请稍后刷新重试'}
        />
      ) : null}
      {failures.items.length > 0 ? (
        <Card
          style={{ marginBottom: 16 }}
          title={`整卷后台处理失败提醒（${failures.items.length} 条）`}
          extra={
            <Button size="small" icon={<ReloadOutlined />} loading={failures.loading} onClick={loadFailures}>
              刷新提醒
            </Button>
          }
        >
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            {failures.items.map((item) => (
              <div
                key={item.submission_id}
                style={{ border: '1px solid #ffccc7', background: '#fff2f0', borderRadius: 8, padding: '10px 12px' }}
              >
                <Space size={6} wrap style={{ marginBottom: 4 }}>
                  <Tag color="red">后台处理失败</Tag>
                  <Typography.Text strong>{item.paper_title || '整卷提交'}</Typography.Text>
                  <Typography.Text>
                    {item.student_name || '学员'}
                    {item.student_no ? '（' + item.student_no + '）' : ''}
                  </Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    已处理 {item.done_pages || 0} / {item.page_count || 0} 页 · 尝试 {item.attempts || 0} 次
                  </Typography.Text>
                </Space>
                <Typography.Paragraph type="danger" style={{ marginBottom: 6 }}>
                  原因：{item.error || '后台处理失败'}
                </Typography.Paragraph>
                <Space size={8} wrap>
                  <Typography.Text type="secondary" className="mono" style={{ fontSize: 12 }}>
                    提交 ID：{item.submission_id}
                  </Typography.Text>
                  <Button
                    size="small"
                    type="primary"
                    loading={failures.busyId === item.submission_id}
                    disabled={Boolean(failures.busyId)}
                    onClick={() => handleRetryFailure(item.submission_id)}
                  >
                    重试后台处理
                  </Button>
                </Space>
              </div>
            ))}
          </Space>
          <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0, fontSize: 12 }}>
            后台处理失败只提醒老师和管理员，学员端只显示提交成功；重试会重置失败次数并由服务端重新识别与切图。
          </Typography.Paragraph>
        </Card>
      ) : null}

      {state.error ? (
        <ErrorBanner error={state.error} title="待审核队列加载失败" onRetry={load} />
      ) : null}

      {state.loading ? <LoadingBlock message="正在加载待审核队列…" /> : null}

      {!state.loading && !state.error && items.length === 0 ? (
        <EmptyState
          message="当前没有待审核提交"
          hint="AI 初批完成并进入待审核的提交会出现在这里；降级提交会标记为「待人工批改」。"
          actionLabel="刷新队列"
          onAction={load}
        />
      ) : null}

      {!state.loading && !state.error && items.length > 0 && visibleRows.length === 0 ? (
        <EmptyState
          message="没有符合筛选条件的提交"
          hint="请调整筛选或清空搜索关键字；筛选只影响当前列表展示，不改变队列。"
          action={<Button onClick={() => { setQueueFilter('all'); setQueueKeyword('') }}>清空筛选</Button>}
        />
      ) : null}

      {!state.loading && !state.error && items.length > 0 && visibleRows.length > 0 ? (
        <Card styles={{ body: { padding: 0 } }}>
          <Table
            className="teacher-queue__table"
            rowKey={(item, index) =>
              String((item && (item._id || item.id || item.submission_id)) || `row-${index}`)
            }
            columns={columns}
            dataSource={visibleRows}
            pagination={false}
            scroll={{ x: 'max-content' }}
          />
        </Card>
      ) : null}
    </>
  )
}
