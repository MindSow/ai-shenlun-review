/**
 * 老师 —— 待审核队列（Ant Design 表格）。
 *
 * 数据只经 listSubmissions({ scope: 'review_queue' }) 取得。
 * 队列里的顺序与「可审核」判定都由后端决定；前端只展示，不自行放宽。
 * 表头常驻 KPI「3 分钟/份」，提醒审核节奏。
 */
import { useCallback, useEffect, useState } from 'react'
import { Button, Card, Space, Statistic, Table, Tag, Typography } from 'antd'
import { AuditOutlined, ReloadOutlined } from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import { listSubmissions } from '../../lib/api.js'
import {
  REVIEW_KPI_SECONDS,
  SUBMISSION_STATE,
  SUBMISSION_STATE_LABEL
} from '../../lib/constants.js'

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

  const load = useCallback(async () => {
    setState({ loading: true, error: null, items: [] })
    try {
      const data = await listSubmissions({ scope: 'review_queue' })
      setState({
        loading: false,
        error: null,
        items: pickList(data, ['submissions', 'items', 'list', 'records'])
      })
    } catch (error) {
      setState({ loading: false, error, items: [] })
    }
  }, [])

  useEffect(() => {
    if (!signedIn) return
    load()
  }, [signedIn, load])

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后查看待审核队列" />
  }

  const items = state.items
  const degradedCount = items.filter((item) => (item.state || item.status) === SUBMISSION_STATE.MANUAL_PENDING).length

  const columns = [
    {
      title: '提交',
      key: 'submission',
      width: 300,
      render: (_, item, index) => {
        const id = (item && (item._id || item.id || item.submission_id)) || ''
        return (
          <div>
            <Typography.Text strong>
              {readText(item, ['assignment_title', 'title', 'assignment_name']) || '未命名作业'}
            </Typography.Text>
            <Typography.Text type="secondary" className="mono" style={{ display: 'block', fontSize: 12 }}>
              {id || '提交 ID 未返回'}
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
      render: (_, item) => <StatusBadge state={item && (item.state || item.status)} />
    },
    {
      title: '降级',
      key: 'degraded',
      render: (_, item) => {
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
        return id ? (
          <Button
            type="primary"
            size="small"
            icon={<AuditOutlined />}
            onClick={() => onNavigate(`#/teacher/review/${id}`)}
          >
            开始审核
          </Button>
        ) : (
          <Typography.Text type="secondary">缺少提交 ID，无法进入审核</Typography.Text>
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
            <Tag color="blue">待审 {items.length} 份</Tag>
            <Tag color={degradedCount > 0 ? 'red' : 'default'}>
              降级待人工 {degradedCount} 份
            </Tag>
          </Space>
          <Button icon={<ReloadOutlined />} loading={state.loading} onClick={load}>
            刷新队列
          </Button>
        </Space>
      </Card>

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

      {!state.loading && !state.error && items.length > 0 ? (
        <Card styles={{ body: { padding: 0 } }}>
          <Table
            className="teacher-queue__table"
            rowKey={(item, index) =>
              String((item && (item._id || item.id || item.submission_id)) || `row-${index}`)
            }
            columns={columns}
            dataSource={items}
            pagination={false}
            scroll={{ x: 'max-content' }}
          />
        </Card>
      ) : null}
    </>
  )
}
