/**
 * 批改结果报告面板：根据批改结果（AI 初批 / 老师终审快照）一键生成报告并导出。
 *
 * 数据来自云函数 report.grade.generate（只读拼装，不重新判分、不写库）；
 * 有老师终审时以终审为最终结果并列出与 AI 初批的差异；只有 AI 初批时明确标注
 * 「未经老师终审」。本组件只用 antd 组件，不自行计算分数。
 */
import { useCallback, useEffect, useState } from 'react'
import { Alert, Button, Card, Space, Table, Tag, Typography } from 'antd'
import { CopyOutlined, DownloadOutlined, FileTextOutlined } from '@ant-design/icons'
import ErrorBanner from './ErrorBanner.jsx'
import InfoTip from './InfoTip.jsx'
import { generateAiReport, generateGradeReport } from '../lib/api.js'

function downloadMarkdown(filename, content) {
  try {
    const blob = new Blob([content || ''], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    return ''
  } catch (error) {
    return (error && error.message) || '下载失败'
  }
}

function copyMarkdown(content) {
  if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    return Promise.reject(new Error('当前浏览器不支持剪贴板复制，请使用「下载 Markdown」'))
  }
  return navigator.clipboard.writeText(content || '')
}

function statusColor(status) {
  if (status === 'appeared') return 'green'
  if (status === 'partial') return 'gold'
  if (status === 'not_appeared') return 'red'
  if (status === 'uncertain') return 'orange'
  if (status === 'removed') return 'default'
  return 'default'
}

function scoreText(value) {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return String(value)
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100)
}

export default function GradeReportPanel({ submissionId, autoGenerate = false, refreshKey = '', isAdmin = false }) {
  const [state, setState] = useState({ busy: false, error: null, report: null })
  const [feedback, setFeedback] = useState({ tone: '', message: '' })
  // AI 个性化报告（老师终审后可用；由管理员/老师手动触发，AI 只写个性化文字点评）
  const [aiState, setAiState] = useState({ busy: false, error: null, report: null })
  const [aiFeedback, setAiFeedback] = useState({ tone: '', message: '' })

  const handleGenerate = useCallback(async () => {
    if (!submissionId) return
    setState((prev) => ({ busy: true, error: null, report: prev.report }))
    setFeedback({ tone: '', message: '' })
    try {
      const report = await generateGradeReport(submissionId)
      setState({ busy: false, error: null, report: report })
    } catch (error) {
      setState((prev) => ({ busy: false, error: error, report: prev.report }))
    }
  }, [submissionId])

  // 切换提交时清空旧报告
  useEffect(() => {
    setState({ busy: false, error: null, report: null })
    setFeedback({ tone: '', message: '' })
    setAiState({ busy: false, error: null, report: null })
    setAiFeedback({ tone: '', message: '' })
  }, [submissionId])

  // AI 初批刚完成（或老师要求自动生成）时自动生成一份
  useEffect(() => {
    if (!autoGenerate || !submissionId) return
    handleGenerate()
  }, [autoGenerate, submissionId, refreshKey, handleGenerate])

  const handleDownload = useCallback(() => {
    const report = state.report
    if (!report) return
    const meta = report.meta || {}
    const filename = (meta.student_name || '考生') + '-' + (meta.question_no || '题目') + '-批改结果报告.md'
    const failure = downloadMarkdown(filename, report.markdown || '')
    setFeedback(
      failure
        ? { tone: 'danger', message: failure }
        : { tone: 'success', message: '已下载 Markdown 文件。' }
    )
  }, [state.report])

  const handleCopy = useCallback(async () => {
    const report = state.report
    if (!report) return
    try {
      await copyMarkdown(report.markdown || '')
      setFeedback({ tone: 'success', message: '已复制 Markdown，可粘贴到 WPS/Word。' })
    } catch (error) {
      setFeedback({ tone: 'danger', message: (error && error.message) || '复制失败' })
    }
  }, [state.report])

  const handleGenerateAi = useCallback(async () => {
    if (!submissionId || aiState.busy) return
    setAiState((prev) => ({ busy: true, error: null, report: prev.report }))
    setAiFeedback({ tone: '', message: '' })
    try {
      const result = await generateAiReport(submissionId)
      setAiState({ busy: false, error: null, report: result })
    } catch (error) {
      setAiState((prev) => ({ busy: false, error: error, report: prev.report }))
    }
  }, [submissionId, aiState.busy])

  const handleDownloadAi = useCallback(() => {
    const item = aiState.report
    if (!item) return
    const filename = (item.student_name || '考生') + '-' + (item.question_no || '题目') + '-AI个性化批改报告.md'
    const failure = downloadMarkdown(filename, item.markdown || '')
    setAiFeedback(
      failure
        ? { tone: 'danger', message: failure }
        : { tone: 'success', message: '已下载 AI 个性化报告 Markdown。' }
    )
  }, [aiState.report])

  const handleCopyAi = useCallback(async () => {
    const item = aiState.report
    if (!item) return
    try {
      await copyMarkdown(item.markdown || '')
      setAiFeedback({ tone: 'success', message: '已复制 AI 个性化报告 Markdown。' })
    } catch (error) {
      setAiFeedback({ tone: 'danger', message: (error && error.message) || '复制失败' })
    }
  }, [aiState.report])

  const report = state.report
  const meta = report && report.meta ? report.meta : null
  const summary = report && report.summary ? report.summary : null
  const aiReport = aiState.report
  const aiNarrative = aiReport && aiReport.narrative ? aiReport.narrative : null

  return (
    <>
    <Card
      title={
        <span>
          4. 批改结果报告
          <InfoTip title="报告生成说明">
            <div>
              <div>
                数据来源：AI 初批快照（findings + score_lines）与老师终审快照（rules）。有老师终审时以终审为最终结果，
                同时列出与 AI 初批的差异归因；只有 AI 初批时标注「未经老师终审」。
              </div>
              <div style={{ marginTop: 6 }}>
                本模块只读快照拼装报告（可下载 Markdown / 复制），不重新判分、不覆盖 AI 快照；分数缺失时显示「—」，不估算。
              </div>
            </div>
          </InfoTip>
        </span>
      }
      style={{ marginBottom: 16 }}
    >
      <Space wrap style={{ marginBottom: 12 }}>
        <Button
          type="primary"
          icon={<FileTextOutlined />}
          onClick={handleGenerate}
          loading={state.busy}
          disabled={!submissionId || state.busy}
        >
          {state.busy ? '正在生成批改结果报告…' : '根据批改结果生成报告'}
        </Button>
        {report ? (
          <>
            <Button icon={<DownloadOutlined />} onClick={handleDownload} disabled={state.busy}>
              下载 Markdown
            </Button>
            <Button icon={<CopyOutlined />} onClick={handleCopy} disabled={state.busy}>
              复制 Markdown
            </Button>
          </>
        ) : null}
        {!submissionId ? (
          <Typography.Text type="secondary">需先选择提交记录</Typography.Text>
        ) : !report && !state.busy && !state.error ? (
          <Typography.Text type="secondary">
            点击后读取该提交的 AI 初批 / 老师终审快照生成报告（只读，不改快照）。
          </Typography.Text>
        ) : null}
      </Space>

      {feedback.message ? (
        <Typography.Paragraph type={feedback.tone === 'danger' ? 'danger' : 'success'} style={{ marginBottom: 10 }}>
          {feedback.message}
        </Typography.Paragraph>
      ) : null}

      {state.error ? (
        <ErrorBanner
          error={state.error}
          code={state.error.code}
          message={state.error.message}
          title="生成批改结果报告失败"
        />
      ) : null}

      {report && meta && summary ? (
        <>
          {report.source_kind === 'teacher' ? (
            <Alert
              type="success"
              showIcon
              style={{ marginBottom: 12 }}
              message={<strong>报告已生成：数据来源为老师终审确认结果</strong>}
              description={
                <Typography.Text type="secondary">
                  生成时间 {meta.generated_at || report.generated_at || '—'} ｜ 终审老师{' '}
                  {meta.teacher_name || '—'} ｜ 模板 v{report.template_version}
                </Typography.Text>
              }
            />
          ) : (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message={<strong>报告已生成：目前只有 AI 初批结果（未经老师终审）</strong>}
              description={
                <Typography.Text type="secondary">
                  仅供老师核对参考，不构成最终成绩；老师终审后可再次生成报告，届时自动以终审结果为准。
                </Typography.Text>
              }
            />
          )}

          <Table
            size="small"
            pagination={false}
            showHeader={false}
            rowKey="key"
            style={{ marginBottom: 12 }}
            columns={[
              { title: '', key: 'label', dataIndex: 'label', width: 150 },
              { title: '', key: 'value', dataIndex: 'value' }
            ]}
            dataSource={[
              {
                key: 'student',
                label: '学员',
                value: (meta.student_name || '—') + (meta.student_no ? '（' + meta.student_no + '）' : '')
              },
              { key: 'paper', label: '试卷', value: meta.paper_title || '—' },
              {
                key: 'question',
                label: '题目',
                value: [meta.question_no, meta.question_title].filter(Boolean).join(' ') || '—'
              },
              { key: 'type', label: '题型', value: meta.question_type_label || '—' },
              {
                key: 'rubric',
                label: '冻结采分点',
                value: meta.rubric_key ? meta.rubric_key + (meta.rubric_title ? ' · ' + meta.rubric_title : '') : '—'
              },
              { key: 'state', label: '提交状态', value: meta.state_label || '—' },
              {
                key: 'score',
                label: '最终得分 / 满分',
                value: (
                  <strong>
                    {scoreText(summary.final_total)} / {scoreText(summary.max_total)}
                  </strong>
                )
              },
              {
                key: 'ai',
                label: 'AI 初批（只读）',
                value:
                  scoreText(meta.ai_total) +
                  ' 分' +
                  (meta.ai_model ? ' · ' + meta.ai_model : '') +
                  (meta.ai_time ? ' · ' + meta.ai_time : '')
              },
              {
                key: 'teacher',
                label: '老师终审',
                value: meta.teacher_name || meta.teacher_time
                  ? (meta.teacher_name || '—') + (meta.teacher_time ? ' · ' + meta.teacher_time : '')
                  : '—'
              },
              {
                key: 'counts',
                label: '逐条判定',
                value: (
                  <Space size={4} wrap>
                    <Tag color="green">已命中 {summary.counts.appeared}</Tag>
                    <Tag color="gold">部分命中 {summary.counts.partial}</Tag>
                    <Tag color="red">未命中 {summary.counts.not_appeared}</Tag>
                    <Tag color="orange">存疑 {summary.counts.uncertain}</Tag>
                    {summary.counts.removed ? <Tag>老师移除 {summary.counts.removed}</Tag> : null}
                  </Space>
                )
              }
            ]}
          />

          <Typography.Title level={5} style={{ marginTop: 4 }}>
            逐条规则批改结果
          </Typography.Title>
          <Table
            size="small"
            pagination={false}
            rowKey="code"
            scroll={{ x: 'max-content' }}
            style={{ marginBottom: 12 }}
            dataSource={report.rules || []}
            columns={[
              { title: '编号', key: 'code', width: 80, render: (_, row) => <span className="mono">{row.code}</span> },
              { title: '判据', key: 'criterion', dataIndex: 'criterion', width: 220 },
              { title: '满分', key: 'max_score', width: 64, render: (_, row) => scoreText(row.max_score) },
              {
                title: '判定',
                key: 'status',
                width: 96,
                render: (_, row) => <Tag color={statusColor(row.status)}>{row.status_label || '—'}</Tag>
              },
              { title: '得分', key: 'score', width: 64, render: (_, row) => row.score_text },
              {
                title: '证据摘句',
                key: 'quote',
                width: 240,
                render: (_, row) => (
                  <Typography.Text type={row.quote ? undefined : 'secondary'} style={{ whiteSpace: 'pre-wrap' }}>
                    {row.quote || '—'}
                  </Typography.Text>
                )
              },
              {
                title: '说明',
                key: 'reason',
                width: 220,
                render: (_, row) => (
                  <Typography.Text type="secondary" style={{ whiteSpace: 'pre-wrap' }}>
                    {row.reason || '—'}
                  </Typography.Text>
                )
              },
              {
                title: '老师动作 / 归因',
                key: 'teacher',
                width: 170,
                render: (_, row) =>
                  row.action_label || row.attribution_label ? (
                    <Space size={4} wrap>
                      {row.action_label ? <Tag>{row.action_label}</Tag> : null}
                      {row.attribution_label ? (
                        <Tag color={row.in_candidate_pool ? 'blue' : 'default'}>
                          {row.attribution_label}
                          {row.attribution ? (row.in_candidate_pool ? ' · 进候选池' : ' · 不进候选池') : ''}
                        </Tag>
                      ) : null}
                    </Space>
                  ) : (
                    <Typography.Text type="secondary">—</Typography.Text>
                  )
              }
            ]}
          />

          <Typography.Title level={5}>
            失分要点与改进建议（{Array.isArray(report.loss_rows) ? report.loss_rows.length : 0} 条）
          </Typography.Title>
          {Array.isArray(report.loss_rows) && report.loss_rows.length ? (
            <Table
              size="small"
              pagination={false}
              rowKey="code"
              scroll={{ x: 'max-content' }}
              style={{ marginBottom: 12 }}
              dataSource={report.loss_rows}
              columns={[
                { title: '编号', key: 'code', width: 80, render: (_, row) => <span className="mono">{row.code}</span> },
                { title: '失分类型', key: 'loss_type', dataIndex: 'loss_type', width: 110 },
                { title: '判据 / 要点', key: 'criterion', dataIndex: 'criterion', width: 220 },
                { title: '判定', key: 'status', width: 96, render: (_, row) => row.status_label || '—' },
                {
                  title: '证据摘句',
                  key: 'quote',
                  width: 220,
                  render: (_, row) => <Typography.Text type="secondary">{row.quote || '—'}</Typography.Text>
                },
                { title: '改进建议', key: 'suggestion', dataIndex: 'suggestion', width: 300 }
              ]}
            />
          ) : (
            <Typography.Paragraph type="secondary">本次未发现明显失分点。</Typography.Paragraph>
          )}

          {Array.isArray(report.diff_rows) && report.diff_rows.length ? (
            <>
              <Typography.Title level={5}>AI 初批与老师终审差异</Typography.Title>
              <Table
                size="small"
                pagination={false}
                rowKey="code"
                scroll={{ x: 'max-content' }}
                style={{ marginBottom: 12 }}
                dataSource={report.diff_rows}
                columns={[
                  { title: '编号', key: 'code', width: 80, render: (_, row) => <span className="mono">{row.code}</span> },
                  {
                    title: '差异字段',
                    key: 'fields',
                    width: 160,
                    render: (_, row) => (row.fields && row.fields.length ? row.fields.join('、') : '—')
                  },
                  {
                    title: 'AI 初批',
                    key: 'ai',
                    width: 150,
                    render: (_, row) => row.ai_status + ' / ' + row.ai_score + ' 分'
                  },
                  {
                    title: '老师终审',
                    key: 'teacher',
                    width: 150,
                    render: (_, row) => row.teacher_status + ' / ' + row.teacher_score + ' 分'
                  },
                  {
                    title: '五类归因',
                    key: 'attribution',
                    width: 120,
                    render: (_, row) => <Tag>{row.attribution_label || '—'}</Tag>
                  },
                  {
                    title: '候选池',
                    key: 'pool',
                    width: 120,
                    render: (_, row) => (row.in_candidate_pool ? 'A/B 进候选池' : 'C/D/E 不进候选池')
                  }
                ]}
              />
            </>
          ) : null}

          <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
            报告只读取已落库的 AI 初批快照与老师终审快照展示，不重新判分、不重新累加总分；
            分数由后端按冻结采分点版本机械计分，AI 快照只读不可覆盖。
          </Typography.Paragraph>
        </>
      ) : null}
    </Card>

    <Card
      size="small"
      title={
        <span>
          5. AI 个性化报告
          <InfoTip title="AI 个性化报告口径">
            <div>
              <div>
                仅在老师完成终审确认后可用：后端以「老师终审最终结果」为唯一事实来源，结合固定标准模板
                （总体评分与概述 / 分题型作答诊断 / 个性化诊断分析 / 靶向改进任务清单）调用 AI
                生成贴合本考生本次作答情况的个性化文字点评。
              </div>
              <div style={{ marginTop: 6 }}>
                分数、判定、失分类型与证据摘句全部取后端冻结结果，AI 不改写、不重新判分；
                仅 AI 初批（未经老师终审）的提交会被后端拒绝。
              </div>
            </div>
          </InfoTip>
        </span>
      }
      style={{ marginBottom: 16 }}
    >
      <Space wrap style={{ marginBottom: 10 }}>
        <Button
          type="primary"
          icon={<FileTextOutlined />}
          onClick={handleGenerateAi}
          loading={aiState.busy}
          disabled={!submissionId || aiState.busy}
        >
          {aiState.busy ? 'AI 正在生成个性化报告…' : '用 AI 生成个性化报告'}
        </Button>
        {aiReport ? (
          <>
            <Button icon={<DownloadOutlined />} onClick={handleDownloadAi} disabled={aiState.busy}>
              下载个性化报告 Markdown
            </Button>
            <Button icon={<CopyOutlined />} onClick={handleCopyAi} disabled={aiState.busy}>
              复制个性化报告
            </Button>
          </>
        ) : null}
        {isAdmin ? (
          <Button href="#/admin/reports">前往报告管理</Button>
        ) : null}
        {!aiReport && !aiState.busy && !aiState.error ? (
          <Typography.Text type="secondary">
            仅老师终审确认后可生成；报告会保存到管理员「报告管理」。
          </Typography.Text>
        ) : null}
      </Space>
      {aiFeedback.message ? (
        <Typography.Paragraph type={aiFeedback.tone === 'danger' ? 'danger' : 'success'} style={{ marginBottom: 8 }}>
          {aiFeedback.message}
        </Typography.Paragraph>
      ) : null}
      {aiState.error ? (
        <ErrorBanner
          error={aiState.error}
          code={aiState.error.code}
          message={aiState.error.message}
          title="生成 AI 个性化报告失败"
        />
      ) : null}
      {aiReport && aiNarrative ? (
        <>
          <Alert
            type="success"
            showIcon
            style={{ marginBottom: 10 }}
            message={<strong>{aiNarrative.headline || 'AI 个性化报告已生成'}</strong>}
            description={
              <Typography.Text type="secondary">
                基于老师终审确认结果与标准模板 v{aiReport.template_version || 1} 生成 ｜ 模型 {aiReport.model || '—'} ｜
                保存于 {aiReport.generated_at || '—'}（已生成 {Number(aiReport.generation_count) || 1} 次）
              </Typography.Text>
            }
          />
          <Typography.Paragraph style={{ whiteSpace: 'pre-wrap' }}>
            <Typography.Text strong>总体评价：</Typography.Text>
            {aiNarrative.overall_comment || '—'}
          </Typography.Paragraph>
          {Array.isArray(aiNarrative.action_plan) && aiNarrative.action_plan.length ? (
            <Table
              size="small"
              pagination={false}
              rowKey={(row, index) => String(index)}
              scroll={{ x: 'max-content' }}
              dataSource={aiNarrative.action_plan}
              columns={[
                {
                  title: '优先级',
                  key: 'priority',
                  width: 70,
                  render: (_, row) => <Tag>{row.priority || '中'}</Tag>
                },
                { title: '目标', key: 'goal', dataIndex: 'goal', width: 140 },
                { title: '具体行动', key: 'actions', dataIndex: 'actions', width: 320 },
                { title: '训练 / 自查方式', key: 'practice', dataIndex: 'practice', width: 220 }
              ]}
            />
          ) : null}
          <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
            完整报告（含逐条个性化点评与失分归因）可下载 Markdown，或在「报告管理」中查看。
          </Typography.Paragraph>
        </>
      ) : null}
    </Card>
    </>
  )
}
