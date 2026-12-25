/**
 * 学员 —— 我的报告列表（Ant Design 表格）。
 *
 * 数据只经 listSubmissions({ scope: 'mine' }) 取得。只有后端状态已进入
 * 报告阶段（hasReport）才给出报告入口，避免点进空报告页冒充已完成。
 */
import { useCallback, useEffect, useState } from 'react'
import { Button, Card, Space, Table, Tag, Typography } from 'antd'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import StudentFlowSteps from '../../components/StudentFlowSteps.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import { listSubmissions, readStudentToken } from '../../lib/api.js'
import { hasReport } from '../../lib/constants.js'

function pickList(data, keys) {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (let i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]]
    }
  }
  return []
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

function readText(item, keys) {
  if (!item) return ''
  for (let i = 0; i < keys.length; i += 1) {
    const value = item[keys[i]]
    if (typeof value === 'string' && value) return value
    if (typeof value === 'number') return String(value)
  }
  return ''
}

export default function StudentReports({ route, me, onNavigate }) {
  // 学员没有平台员工身份，但持有自建 token 也必须能进入本页
  const signedIn = Boolean((me && me.signedIn) || readStudentToken())
  const [state, setState] = useState({ loading: false, error: null, items: [] })

  const load = useCallback(async () => {
    setState({ loading: true, error: null, items: [] })
    try {
      const data = await listSubmissions({ scope: 'mine' })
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
    return <LoginRequired me={me} title="登录后查看我的报告" />
  }

  const items = state.items

  const columns = [
    {
      title: '作业',
      key: 'title',
      render: (_, item, index) => {
        const id = (item && (item._id || item.id || item.submission_id)) || ''
        return (
          <div>
            <Typography.Text strong>
              {readText(item, ['assignment_title', 'title', 'assignment_name']) || '未命名作业'}
            </Typography.Text>
            <Typography.Text
              type="secondary"
              className="student-reports__id"
              style={{ display: 'block', fontSize: 12 }}
            >
              {id || '提交 ID 未返回'}
            </Typography.Text>
          </div>
        )
      }
    },
    {
      title: '提交时间',
      key: 'submitted_at',
      render: (_, item) => formatTime(item && (item.submitted_at || item.created_at || item.updated_at))
    },
    {
      title: '状态',
      key: 'state',
      render: (_, item) => {
        const stateValue = item && (item.state || item.status)
        return <StatusBadge state={stateValue} />
      }
    },
    {
      title: '报告',
      key: 'report',
      render: (_, item) => {
        const id = (item && (item._id || item.id || item.submission_id)) || ''
        const stateValue = item && (item.state || item.status)
        const ready = hasReport(stateValue)
        return ready && id ? (
          <Button type="primary" size="small" onClick={() => onNavigate(`#/report/${id}`)}>
            查看报告
          </Button>
        ) : (
          <span className="muted student-reports__pending">
            报告未生成（当前状态：{stateValue || '未返回'}）
          </span>
        )
      }
    }
  ]

  return (
    <>
      <div className="page-head">
        <div className="page-head__main">
          <Typography.Title level={4} style={{ margin: 0 }}>
            我的报告
          </Typography.Title>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            按提交查看终审结果与原文批注
          </Typography.Text>
        </div>
        <Space className="page-head__extra">
          <Button onClick={load} loading={state.loading}>
            刷新报告
          </Button>
          <Button type="primary" onClick={() => onNavigate('#/student/submit')}>
            上传作答
          </Button>
        </Space>
      </div>
      <StudentFlowSteps current={3} />

      {state.error ? (
        <ErrorBanner error={state.error} title="报告列表加载失败" onRetry={load} />
      ) : null}

      {state.loading ? <LoadingBlock message="正在加载我的提交…" /> : null}

      {!state.loading && !state.error && items.length === 0 ? (
        <EmptyState
          message="还没有提交记录"
          hint="先上传作答并提交，批改完成后报告会出现在这里。"
          actionLabel="去上传作答"
          onAction={() => onNavigate('#/student/submit')}
        />
      ) : null}

      {!state.loading && !state.error && items.length > 0 ? (
        <Card styles={{ body: { padding: 0 } }}>
          <Table
            className="student-reports__table"
            size="small"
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
