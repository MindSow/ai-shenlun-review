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
import { Button, Card, Checkbox, Table, Tag, Typography } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import { opsStatus } from '../../lib/api.js'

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
  const timerRef = useRef(null)

  const load = useCallback(async () => {
    setState((prev) => ({ loading: true, error: null, data: prev.data, loadedAt: prev.loadedAt }))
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
  }, [])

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
