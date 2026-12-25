/**
 * 管理员 —— 运行状态 / 运营自检（只读）。
 *
 * 数据来自后端 `ops.status`（仅管理员）：各表行数、最近写入审计（audit_logs）、
 * 最近 AI 调用（ai_usage）、数据一致性提醒。用于开发/运维时确认：
 * - 云函数是否还能连上数据库；
 * - 刚才的「建试卷 / 建题 / 导入采分点 / 清洗入库」到底有没有落库（看行数与 audit_logs 最新记录）；
 * - 哪些题还没绑采分点、哪些试卷还是空的。
 * 本页不写库、不重放任何写操作。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, Checkbox, Popconfirm, Space, Table, Tag, Typography } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import { getPaperProcessingIssues, opsStatus, restoreDeletedPaperSubmissions, retryPaperProcessingIssue } from '../../lib/api.js'

const TABLE_LABELS = {
  papers: '试卷 papers',
  questions: '题目 questions',
  rubrics: '采分点 rubrics',
  assignments: '作业 assignments',
  submissions: '提交 submissions',
  reviews: '批改记录 reviews',
  classes: '班级 classes',
  students: '学员 students',
  users: '员工 users',
  submission_pages: '作答页 submission_pages',
  submission_events: '提交事件 submission_events',
  class_members: '班级成员 class_members',
  audit_logs: '审计日志 audit_logs',
  ai_usage: 'AI 调用 ai_usage',
  ai_reports: 'AI 个性化报告 ai_reports'
}

function formatTime(value) {
  const text = String(value || '').trim()
  if (!text) return '—'
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  return date.toLocaleString('zh-CN', { hour12: false })
}

const AUDIT_LABELS = {
  'paper.create': '新建试卷',
  'paper.update': '修改试卷',
  'question.create': '新建题目',
  'question.update': '修改题目',
  'rubric.import': '导入采分点',
  'assignment.create': '发布作业',
  'review.save': '保存审核',
  'ai.grade': 'AI 初批',
  'config.model.service.save': '保存模型 API 服务',
  'config.model.refresh': '刷新模型列表',
  'config.model.remove': '删除模型 API 服务',
  'config.model.bind': '保存应用模型绑定',
  'config.model.test': '测试模型连通性',
  'config.model.convert': '转换旧模型配置',
  'config.legacy.purge': '清空旧版设置',
  'report.ai.generate': '生成 AI 个性化报告',
  'report.ai.remove': '删除 AI 个性化报告',
  'class.create': '新建班级',
  'student.add': '添加学员',
  'user.setRole': '设置角色',
  'transition': '状态迁移'
}

export default function AdminOps({ me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const [state, setState] = useState({ loading: false, error: null, data: null, loadedAt: '' })
  const [auto, setAuto] = useState(false)
  const [failures, setFailures] = useState({ loading: false, items: [], error: null, busyId: '' })
  const [restore, setRestore] = useState({ busy: false, message: '', error: null })
  const timerRef = useRef(null)

  const loadFailures = useCallback(async () => {
    setFailures((prev) => ({ loading: true, items: prev.items, error: null, busyId: prev.busyId }))
    try {
      const data = await getPaperProcessingIssues()
      setFailures({ loading: false, items: (data && Array.isArray(data.failures) ? data.failures : []), error: null, busyId: '' })
    } catch (error) {
      setFailures((prev) => ({ loading: false, items: prev.items, error, busyId: '' }))
    }
  }, [])

  const load = useCallback(async () => {
    setState((prev) => ({ loading: true, error: null, data: prev.data, loadedAt: prev.loadedAt }))
    loadFailures()
    try {
      const data = await opsStatus()
      setState({
        loading: false,
        error: null,
        data,
        loadedAt: new Date().toISOString()
      })
    } catch (error) {
      setState((prev) => ({ loading: false, error, data: prev.data, loadedAt: prev.loadedAt }))
    }
  }, [loadFailures])

  async function handleRestoreDeleted() {
    if (restore.busy) return
    setRestore({ busy: true, message: '', error: null })
    try {
      const data = await restoreDeletedPaperSubmissions()
      const total = Number(data && data.restored_total) || 0
      const pages = Number(data && data.restored_pages) || 0
      setRestore({
        busy: false,
        message: total
          ? `已恢复 ${total} 份误删整卷提交（${pages} 张原图页），正在后台按新规则重新切分；稍后到「AI 初批」/「整卷批阅」查看`
          : '没有发现被旧版删除整卷提交误删的记录（可能已恢复或不存在）',
        error: null
      })
      await load()
    } catch (error) {
      setRestore({ busy: false, message: '', error: (error && error.message) || '恢复误删整卷提交失败，请重试' })
    }
  }

  async function handleRetryFailure(submissionId) {
    if (!submissionId || failures.busyId) return
    setFailures((prev) => Object.assign({}, prev, { busyId: submissionId, error: null }))
    try {
      await retryPaperProcessingIssue(submissionId)
    } catch (error) {
      /* 失败原因由列表刷新后的 error 字段展示 */
    }
    await loadFailures()
  }

  useEffect(() => {
    if (!signedIn) return
    load()
  }, [signedIn, load])

  useEffect(() => {
    if (!auto || !signedIn) return undefined
    timerRef.current = setInterval(() => {
      if (!state.loading) load()
    }, 10000)
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
      timerRef.current = null
    }
  }, [auto, signedIn, load, state.loading])

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后查看运行状态" />
  }

  const data = state.data
  const db = data && data.database ? data.database : null
  const tables = db && db.tables ? db.tables : {}
  const tableErrors = db && Array.isArray(db.table_errors) ? db.table_errors : []
  const audits = data && Array.isArray(data.recent_audits) ? data.recent_audits : []
  const ai = data && Array.isArray(data.recent_ai) ? data.recent_ai : []
  const integrity = data && data.integrity ? data.integrity : null
  const issues = integrity && Array.isArray(integrity.issues) ? integrity.issues : []
  const tableRows = Object.keys(TABLE_LABELS).map((name) => ({
    name,
    count: tables[name],
    failed: tableErrors.some((e) => e.table === name)
  }))

  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
        <Typography.Text type="secondary">
          {state.loadedAt ? `最近刷新 ${formatTime(state.loadedAt)}` : '运营自检（只读）'}
        </Typography.Text>
        <div className="row" style={{ alignItems: 'center' }}>
          <Checkbox
            checked={auto}
            onChange={(event) => setAuto(event.target.checked)}
            style={{ marginRight: 12 }}
          >
            <Typography.Text type="secondary">自动刷新（10 秒）</Typography.Text>
          </Checkbox>
          <Button
            type="primary"
            icon={<ReloadOutlined />}
            loading={state.loading}
            onClick={load}
          >
            {state.loading ? '正在检查…' : '刷新状态'}
          </Button>
        </div>
      </div>

      {state.error ? <ErrorBanner error={state.error} title="运行状态加载失败" onRetry={load} /> : null}
      {state.loading && !data ? <LoadingBlock message="正在检查服务与数据库状态…" /> : null}

      {data ? (
        <>
          <Card title="一、服务与数据库" style={{ marginTop: 12 }}>
            <Typography.Paragraph type="secondary" style={{ marginTop: 4 }}>
              服务端时间 {formatTime(data.server_time)} · 接口版本 {data.api_version || '—'} · Node {data.node_version || '—'}
            </Typography.Paragraph>
            <p style={{ marginTop: 8 }}>
              数据库读取：
              {db && db.ok ? (
                <Tag style={{ marginLeft: 6 }}>正常（{Object.keys(tables).length} 张表可读）</Tag>
              ) : (
                <Tag color="orange" style={{ marginLeft: 6 }}>有异常（{tableErrors.length} 项）</Tag>
              )}
            </p>
            {tableErrors.length ? (
              <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                {tableErrors.map((item) => (
                  <li key={`tbl-err-${item.table}`}>
                    <span className="mono">{item.table}</span>：{item.code} {item.message}
                  </li>
                ))}
              </ul>
            ) : null}
            <Table
              size="small"
              style={{ marginTop: 10 }}
              pagination={false}
              scroll={{ x: 'max-content' }}
              rowKey="name"
              dataSource={tableRows}
              locale={{ emptyText: '没有可读的数据表' }}
              columns={[
                {
                  title: '数据表',
                  key: 'name',
                  render: (_, item) => <span className="mono">{item.name}</span>
                },
                {
                  title: '行数',
                  key: 'count',
                  render: (_, item) => {
                    const count = item.count
                    const failed = item.failed
                    return count === null || count === undefined ? (
                      failed ? <Tag color="orange">读取失败</Tag> : '—'
                    ) : (
                      <strong>{count}</strong>
                    )
                  }
                },
                {
                  title: '说明',
                  key: 'label',
                  render: (_, item) => TABLE_LABELS[item.name]
                }
              ]}
            />
            <Typography.Paragraph type="secondary" style={{ marginTop: 6 }}>
              提示：行数直接来自数据库计数；写入后回到本页刷新即可确认是否落库（每次写操作还会记入下面的审计）。
            </Typography.Paragraph>
          </Card>

          <Card title="二、最近写入审计（audit_logs 最新 30 条）" style={{ marginTop: 12 }}>
            {audits.length === 0 ? (
              <Typography.Paragraph type="secondary" style={{ marginTop: 6 }}>
                还没有写操作记录。新建试卷、新建/修改题目、导入采分点、发布作业等都会自动写入审计；
                如果刚刚操作过却这里为空，说明写操作没有成功落库，请到浏览器 Network 面板看接口返回的错误码。
              </Typography.Paragraph>
            ) : (
              <Table
                size="small"
                style={{ marginTop: 6 }}
                pagination={false}
                scroll={{ x: 'max-content' }}
                rowKey={(item) => item.id || `${item.action}-${item.at}`}
                dataSource={audits}
                columns={[
                  {
                    title: '时间',
                    key: 'at',
                    render: (_, item) => formatTime(item.at)
                  },
                  {
                    title: '操作',
                    key: 'action',
                    render: (_, item) => (
                      <>
                        {(AUDIT_LABELS[item.action] || item.action || '—') + ' '}
                        <Typography.Text type="secondary" className="mono">
                          {item.action}
                        </Typography.Text>
                      </>
                    )
                  },
                  {
                    title: '操作者',
                    key: 'actor_uid',
                    render: (_, item) => (
                      <span className="mono">{item.actor_uid || '—'}</span>
                    )
                  },
                  {
                    title: '摘要',
                    key: 'summary',
                    render: (_, item) => (
                      <span className="mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                        {item.summary || '—'}
                      </span>
                    )
                  }
                ]}
              />
            )}
            <Typography.Paragraph type="secondary" style={{ marginTop: 6 }}>
              如果刚点完某个写按钮（例如「新建试卷」）而这里没有新记录、行数也没变化 →
              该操作没有成功入库；先看页面红色错误提示或浏览器 Network 面板中对应 <code>api</code> 请求返回的 <code>code</code>。
            </Typography.Paragraph>
          </Card>

          <Card title="三、最近 AI 调用（ai_usage 最新 15 条）" style={{ marginTop: 12 }}>
            {ai.length === 0 ? (
              <Typography.Paragraph type="secondary" style={{ marginTop: 6 }}>
                暂无 AI 初批调用记录（课堂 AI 批改才会写入 ai_usage；paper.structure / paper.compose / paper.rubric / paper.standardize
                等整理接口不写这张表，它们在 Network 面板里看返回即可）。
              </Typography.Paragraph>
            ) : (
              <Table
                size="small"
                style={{ marginTop: 6 }}
                pagination={false}
                scroll={{ x: 'max-content' }}
                rowKey={(item) => item.id || `${item.at}-${item.submission_id}`}
                dataSource={ai}
                columns={[
                  {
                    title: '时间',
                    key: 'at',
                    render: (_, item) => formatTime(item.at)
                  },
                  {
                    title: '提交',
                    key: 'submission_id',
                    render: (_, item) => (
                      <span className="mono">{item.submission_id || '—'}</span>
                    )
                  },
                  {
                    title: '结果',
                    key: 'outcome',
                    render: (_, item) => item.outcome || '—'
                  },
                  {
                    title: '模型',
                    key: 'model',
                    render: (_, item) => <span className="mono">{item.model || '—'}</span>
                  },
                  {
                    title: '耗时',
                    key: 'elapsed_ms',
                    render: (_, item) =>
                      item.elapsed_ms === null || item.elapsed_ms === undefined ? '—' : `${item.elapsed_ms} ms`
                  },
                  {
                    title: 'tokens',
                    key: 'total_tokens',
                    render: (_, item) =>
                      item.total_tokens === null || item.total_tokens === undefined ? '—' : item.total_tokens
                  }
                ]}
              />
            )}
          </Card>

          <Card title="恢复误删的整卷提交" style={{ marginTop: 12 }}>
            <Typography.Paragraph type="secondary" style={{ marginTop: 4 }}>
              旧版「删除整卷提交」曾把整卷父提交、原始作答图片与切片一起软删（仅打删除标记，数据未物理删除）。
              此操作仅恢复被该版本误删的整卷提交与来源原图页，清空软删标记并重新进入后台切分；旧切片/审核记录保持作废。
            </Typography.Paragraph>
            {restore.error ? (
              <Alert type="error" showIcon style={{ marginBottom: 10 }} message="恢复失败" description={restore.error} />
            ) : null}
            {restore.message ? (
              <Alert type="success" showIcon style={{ marginBottom: 10 }} message={restore.message} />
            ) : null}
            <Popconfirm
              title="恢复被旧版误删的整卷提交？"
              description="找回父提交与原始作答图片并重新切分；不会恢复旧切片上的 OCR 文字与审核记录。"
              okText="恢复并重新切分"
              cancelText="取消"
              onConfirm={handleRestoreDeleted}
            >
              <Button loading={restore.busy} icon={<ReloadOutlined />}>
                恢复误删的整卷提交
              </Button>
            </Popconfirm>
          </Card>

          <Card
            title={
              <Space size={8} wrap>
                <span>整卷后台处理失败提醒</span>
                <Tag color={failures.items.length ? 'red' : 'green'}>{failures.items.length} 条</Tag>
              </Space>
            }
            extra={
              <Button size="small" onClick={loadFailures} loading={failures.loading}>
                刷新
              </Button>
            }
            style={{ marginTop: 12 }}
          >
            {failures.error ? (
              <Alert
                type="error"
                showIcon
                style={{ marginBottom: 10 }}
                message="后台处理失败列表加载失败"
                description={(failures.error && failures.error.message) || '请稍后刷新重试'}
              />
            ) : null}
            {failures.items.length === 0 ? (
              <Typography.Text type="secondary">当前没有整卷后台处理失败记录。</Typography.Text>
            ) : (
              <Space direction="vertical" size={8} style={{ width: '100%' }}>
                {failures.items.map((item) => (
                  <div
                    key={item.submission_id}
                    style={{
                      border: '1px solid #ffccc7',
                      background: '#fff2f0',
                      borderRadius: 8,
                      padding: '10px 12px'
                    }}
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
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        失败时间：{formatTime(item.failed_at)}
                      </Typography.Text>
                    </Space>
                    <Typography.Paragraph type="danger" style={{ marginBottom: 6 }}>
                      原因：{item.error || '后台处理失败'}
                    </Typography.Paragraph>
                    <Space size={8} wrap>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }} className="mono">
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
            )}
            <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0, fontSize: 12 }}>
              后台处理失败只通知管理员/老师，不提示学员；学员端只显示「已提交成功」。重试会重置失败次数并由服务端重新识别/切图。
            </Typography.Paragraph>
          </Card>

          <Card title="四、数据一致性提醒" style={{ marginTop: 12 }}>
            {issues.length === 0 ? (
              <Typography.Paragraph type="secondary" style={{ marginTop: 6 }}>
                未发现明显问题（{integrity && integrity.sample_size ? `采样：题目 ${integrity.sample_size.questions} / 试卷 ${integrity.sample_size.papers}` : '无数据'}
                {integrity && integrity.sampled ? '，数据量超过单页 200 条，仅检查了样本' : ''}）。
              </Typography.Paragraph>
            ) : (
              <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                {issues.map((issue) => (
                  <li key={issue.code} style={{ marginBottom: 8 }}>
                    <strong>{issue.message}</strong>
                    <Typography.Text type="secondary" className="mono"> [{issue.code}]</Typography.Text>
                    {Array.isArray(issue.samples) && issue.samples.length ? (
                      <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                        {issue.samples.map((s, idx) => (
                          <li key={`${issue.code}-${idx}`} className="mono" style={{ fontSize: 12 }}>
                            {s.question_no || ''}{' '}
                            {s.title || ''}{' '}
                            {s.paper_id ? `（试卷 ${String(s.paper_id).slice(0, 8)}…）` : ''}
                            {s.id && !s.title ? `（${String(s.id).slice(0, 8)}…）` : ''}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            <Typography.Paragraph type="secondary" style={{ marginTop: 6 }}>
              本页只读，不修改任何数据；发现问题请到「试卷库 / 采分点库」按提示处理。
            </Typography.Paragraph>
          </Card>
        </>
      ) : null}
    </>
  )
}
