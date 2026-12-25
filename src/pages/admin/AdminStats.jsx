/**
 * 管理员 —— 数据统计。
 *
 * 数据只经 stats({ role: 'admin' }) 取得；本页只用纯 CSS 画条形，
 * 不引入任何图表库，也不在前端重算后端已给的计数。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, Progress, Space, Tag } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import { stats } from '../../lib/api.js'
import { ROLES, SUBMISSION_STATE_LABEL } from '../../lib/constants.js'

function formatTime(value) {
  const text = String(value || '').trim()
  if (!text) return '—'
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  return date.toLocaleString('zh-CN', { hour12: false })
}

function toRows(raw, labelMap) {
  const rows = []
  if (!raw) return rows
  if (Array.isArray(raw)) {
    raw.forEach((item) => {
      if (!item || typeof item !== 'object') return
      const key = item.status || item.key || item.state || item.class_id || item.class_name || item.name || ''
      // 后端后两处命名约定都认：count / total 是聚合数，value 是兼容写法
      const count = Number(item.count !== undefined ? item.count : item.total !== undefined ? item.total : item.value)
      if (!key) return
      rows.push({
        key: String(key),
        label: (labelMap && labelMap[key]) || String(item.label || item.name || item.class_name || key),
        count: Number.isFinite(count) ? count : 0
      })
    })
    return rows
  }
  if (typeof raw === 'object') {
    Object.keys(raw).forEach((key) => {
      const count = Number(raw[key])
      rows.push({
        key,
        label: (labelMap && labelMap[key]) || key,
        count: Number.isFinite(count) ? count : 0
      })
    })
  }
  return rows
}

function maxOf(rows) {
  let max = 0
  rows.forEach((row) => {
    if (row.count > max) max = row.count
  })
  return max
}

export default function AdminStats({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const [state, setState] = useState({ loading: false, error: null, data: null, loadedAt: '' })
  // 请求序号：连点「刷新」时只采用最后一次响应（避免旧响应后到覆盖新数据）
  const loadSeqRef = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setState((prev) => ({ loading: true, error: null, data: prev.data, loadedAt: prev.loadedAt }))
    try {
      const data = await stats({ role: ROLES.ADMIN })
      if (seq !== loadSeqRef.current) return
      setState({ loading: false, error: null, data, loadedAt: new Date().toISOString() })
    } catch (error) {
      if (seq !== loadSeqRef.current) return
      setState((prev) => ({ loading: false, error, data: prev.data, loadedAt: prev.loadedAt }))
    }
  }, [])

  useEffect(() => {
    if (!signedIn) return
    load()
  }, [signedIn, load])

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后查看数据统计" />
  }

  const data = state.data
  // 后端 stats 返回 by_state（见 functions/api/index.js 的 statsForAdmin）
  const statusRows = toRows(
    data && (data.by_state || data.by_status || data.status_counts || data.byStatus),
    SUBMISSION_STATE_LABEL
  )
  const classRows = toRows(data && (data.by_class || data.class_counts || data.byClass), null)
  const statusMax = maxOf(statusRows)
  const classMax = maxOf(classRows)
  const empty = !state.loading && !state.error && statusRows.length === 0 && classRows.length === 0
  const statusTotal = statusRows.reduce((sum, row) => sum + (Number(row.count) || 0), 0)

  return (
    <>
      {/* 与「运行状态」一致的刷新工具条：左侧最近刷新时间，右侧刷新按钮 */}
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
        <span className="muted">
          {state.loadedAt ? `最近刷新 ${formatTime(state.loadedAt)}` : '按提交状态与班级维度计数'}
        </span>
        <Button
          type="primary"
          icon={<ReloadOutlined />}
          loading={state.loading}
          onClick={load}
        >
          {state.loading ? '正在加载…' : '刷新统计'}
        </Button>
      </div>

      {state.error ? (
        <ErrorBanner error={state.error} title="统计数据加载失败" onRetry={load} />
      ) : null}

      {state.loading && !data ? <LoadingBlock message="正在加载统计数据…" /> : null}

      {data && data.sampled ? (
        <Alert
          style={{ marginBottom: 12 }}
          type="warning"
          showIcon
          message="数据量超过统计上限，当前计数可能不完整"
          description={`本次仅统计了 ${Number(data.sample_size) || 0} 条记录；请缩小范围或联系管理员排查。`}
        />
      ) : null}

      {data && data.counting_note ? (
        <div className="muted" style={{ marginBottom: 10 }}>
          统计口径：{data.counting_note}
        </div>
      ) : null}

      {empty ? (
        <EmptyState
          message="暂无统计数据"
          hint="后端返回的 by_status / by_class 均为空；产生提交后统计才会出现。"
          actionLabel="刷新"
          onAction={load}
        />
      ) : null}

      {!state.loading && !state.error && statusRows.length > 0 ? (
        <Card
          className="admin-stats__block"
          title={
            <Space size={8}>
              <span>按状态计数</span>
              <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                总计 {statusTotal}
              </Tag>
            </Space>
          }
          style={{ marginBottom: 16 }}
        >
          <ul className="admin-stats__bars" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {statusRows.map((row) => {
              const ratio = statusMax > 0 ? Math.round((row.count / statusMax) * 100) : 0
              return (
                <li
                  key={row.key}
                  className="admin-stats__bar-row"
                  style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10 }}
                >
                  <span className="admin-stats__bar-label" style={{ width: 120, flex: '0 0 120px' }}>
                    {row.label}
                  </span>
                  <Progress
                    percent={ratio}
                    showInfo={false}
                    strokeColor="#1677ff"
                    trailColor="#eef0f4"
                    size="small"
                    style={{ flex: 1, margin: 0 }}
                  />
                  <span
                    className="admin-stats__bar-value"
                    style={{ width: 44, textAlign: 'right', fontWeight: 600 }}
                  >
                    {row.count}
                  </span>
                </li>
              )
            })}
          </ul>
        </Card>
      ) : null}

      {!state.loading && !state.error && classRows.length > 0 ? (
        <Card
          className="admin-stats__block"
          title="按班级计数"
          style={{ marginBottom: 16 }}
        >
          <ul className="admin-stats__bars" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {classRows.map((row) => {
              const ratio = classMax > 0 ? Math.round((row.count / classMax) * 100) : 0
              return (
                <li
                  key={row.key}
                  className="admin-stats__bar-row"
                  style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10 }}
                >
                  <span className="admin-stats__bar-label" style={{ width: 120, flex: '0 0 120px' }}>
                    {row.label}
                  </span>
                  <Progress
                    percent={ratio}
                    showInfo={false}
                    strokeColor="#16a34a"
                    trailColor="#eef0f4"
                    size="small"
                    style={{ flex: 1, margin: 0 }}
                  />
                  <span
                    className="admin-stats__bar-value"
                    style={{ width: 44, textAlign: 'right', fontWeight: 600 }}
                  >
                    {row.count}
                  </span>
                </li>
              )
            })}
          </ul>
        </Card>
      ) : null}

    </>
  )
}
