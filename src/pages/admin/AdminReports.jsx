/**
 * 管理员 —— 报告管理（#/admin/reports）。
 *
 * 流程：选择一份已完成「老师终审确认」的提交 → AI 结合标准模板（四段结构）
 * 与老师终审最终结果生成贴合该生本次考试情况的个性化批改报告 → 落库 ai_reports。
 *
 * 口径（与后端 report.ai.* 一致）：
 * - 前提：必须有老师终审快照（teacher_snapshot.rules），仅 AI 初批的提交会被后端拒绝；
 * - 分数、判定、失分类型、证据摘句全部取后端老师终审冻结结果，AI 只写个性化文字点评；
 * - 每份提交保留一份当前报告，重新生成会覆盖并递增生成次数；删除为软删；
 * - 所有列表/删除/生成操作均经云函数接口，页面不直接读写数据库。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Button, Card, Drawer, Input, Select, Space, Table, Tag, Typography } from 'antd'
import {
  CopyOutlined,
  DownloadOutlined,
  FileTextOutlined,
  ReloadOutlined
} from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import InfoTip from '../../components/InfoTip.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import { confirmAction, notifyError, notifySuccess } from '../../lib/uiFeedback.js'
import { copyMarkdown, downloadMarkdown } from '../../features/report/reportExport.js'
import {
  generateAiReport,
  getAiReport,
  listAiReports,
  listSubmissions,
  removeAiReport
} from '../../lib/api.js'
import { SUBMISSION_STATE_LABEL } from '../../lib/constants.js'

import {
  FINAL_REVIEWED_STATES,
  formatTime,
  scoreText,
  safeFilename,
  submissionLabel,
  ReportDetail
} from '../../features/admin/adminReportsView.jsx'

export default function AdminReports({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const isAdmin = Boolean(me && me.role === 'admin')

  const [reports, setReports] = useState({ loading: false, error: null, items: [], loadedAt: '' })
  const [candidates, setCandidates] = useState({ loading: false, error: null, items: [] })
  const [keyword, setKeyword] = useState('')
  const [appliedKeyword, setAppliedKeyword] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [generating, setGenerating] = useState({ busy: false, error: null })
  const [removing, setRemoving] = useState({ id: '', busy: false, error: null })
  const [detail, setDetail] = useState({ open: false, loading: false, error: null, data: null, reportId: '' })

  const loadReports = useCallback(async () => {
    if (!signedIn || !isAdmin) return
    setReports((prev) => ({ loading: true, error: null, items: prev.items, loadedAt: prev.loadedAt }))
    try {
      const data = await listAiReports({ keyword: appliedKeyword })
      setReports({
        loading: false,
        error: null,
        items: data && Array.isArray(data.items) ? data.items : [],
        loadedAt: new Date().toISOString()
      })
    } catch (error) {
      setReports((prev) => ({ loading: false, error: error, items: prev.items, loadedAt: prev.loadedAt }))
    }
  }, [signedIn, isAdmin, appliedKeyword])

  const loadCandidates = useCallback(async () => {
    if (!signedIn || !isAdmin) return
    setCandidates((prev) => ({ loading: true, error: null, items: prev.items }))
    try {
      const data = await listSubmissions({ scope: 'all', limit: 200 })
      const items = (data && Array.isArray(data.items) ? data.items : []).filter(
        (item) => item && FINAL_REVIEWED_STATES.indexOf(item.state) !== -1
      )
      setCandidates({ loading: false, error: null, items: items })
    } catch (error) {
      setCandidates({ loading: false, error: error, items: [] })
    }
  }, [signedIn, isAdmin])

  useEffect(() => {
    loadReports()
  }, [loadReports])

  useEffect(() => {
    loadCandidates()
  }, [loadCandidates])

  const candidateOptions = useMemo(
    () =>
      candidates.items.map((item) => ({
        value: String(item._id || item.id || ''),
        label: submissionLabel(item)
      })),
    [candidates.items]
  )

  const existingForSelected = useMemo(
    () => reports.items.find((item) => item.submission_id === selectedId) || null,
    [reports.items, selectedId]
  )

  const runGenerate = useCallback(
    async (submissionId, options) => {
      const targetId = String(submissionId || '').trim()
      if (!targetId || generating.busy) return
      const opts = options || {}
      if (opts.confirmOverwrite) {
        const ok = await confirmAction({
          title: '重新生成 AI 个性化报告？',
          content:
            '将基于该提交当前老师终审结果重新调用 AI，并覆盖已有的个性化报告（生成次数 +1，首次生成时间保留）。',
          okText: '重新生成'
        })
        if (!ok) return
      }
      setGenerating({ busy: true, error: null })
      try {
        const result = await generateAiReport(targetId)
        setGenerating({ busy: false, error: null })
        notifySuccess(result && result.regenerated ? '已重新生成 AI 个性化报告' : '已生成 AI 个性化报告')
        setDetail({
          open: true,
          loading: false,
          error: null,
          data: result,
          reportId: (result && result.id) || ''
        })
        loadReports()
      } catch (error) {
        setGenerating({ busy: false, error: error })
      }
    },
    [generating.busy, loadReports]
  )

  const handleGenerateClick = useCallback(() => {
    if (!selectedId) return
    runGenerate(selectedId, { confirmOverwrite: Boolean(existingForSelected) })
  }, [selectedId, existingForSelected, runGenerate])

  const openDetail = useCallback(async (reportId) => {
    setDetail({ open: true, loading: true, error: null, data: null, reportId: reportId })
    try {
      const data = await getAiReport({ report_id: reportId })
      setDetail({ open: true, loading: false, error: null, data: data, reportId: reportId })
    } catch (error) {
      setDetail({ open: true, loading: false, error: error, data: null, reportId: reportId })
    }
  }, [])

  const handleRemove = useCallback(
    async (report) => {
      if (!report || !report.id || removing.busy) return
      const ok = await confirmAction({
        title: '删除这份 AI 个性化报告？',
        content: `将删除「${report.student_name || '考生'} · ${report.paper_title || '试卷'}」的个性化报告（软删除，列表不再显示；重新生成可恢复）。`,
        okText: '删除',
        danger: true
      })
      if (!ok) return
      setRemoving({ id: report.id, busy: true, error: null })
      try {
        await removeAiReport(report.id)
        setRemoving({ id: report.id, busy: false, error: null })
        notifySuccess('已删除该 AI 个性化报告')
        setDetail((prev) =>
          prev.open && prev.data && prev.data.id === report.id
            ? { open: false, loading: false, error: null, data: null, reportId: '' }
            : prev
        )
        loadReports()
      } catch (error) {
        setRemoving({ id: report.id, busy: false, error: error })
        notifyError((error && error.message) || '删除报告失败')
      }
    },
    [removing.busy, loadReports]
  )

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后管理报告" />
  }

  if (!isAdmin) {
    return (
      <Card title="无权访问">
        <Typography.Paragraph type="secondary">报告管理仅管理员可见。当前角色不是管理员。</Typography.Paragraph>
        <Button type="primary" onClick={() => onNavigate('#/')}>
          返回首页
        </Button>
      </Card>
    )
  }

  return (
    <>
      <Card
        title={
          <span>
            AI 个性化报告生成
            <InfoTip title="个性化报告口径">
              <div>
                <div>
                  前提：提交必须已完成「老师终审确认」（仅有 AI 初批的提交会被拒绝）。
                </div>
                <div style={{ marginTop: 6 }}>
                  数据来源：后端按老师终审最终结果拼装的标准报告（冻结采分点版本 + 逐条判定/得分/证据 +
                  五类归因）。AI 只生成个性化文字点评（总体评价、亮点、逐条点评、薄弱点、靶向任务、寄语），
                  不重新判分、不改写判定。
                </div>
                <div style={{ marginTop: 6 }}>
                  每份提交保留一份当前报告；重新生成会覆盖旧内容并递增生成次数；删除为软删除。
                </div>
              </div>
            </InfoTip>
          </span>
        }
        style={{ marginBottom: 16 }}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space wrap align="start">
            <Select
              showSearch
              allowClear
              optionFilterProp="label"
              value={selectedId || undefined}
              onChange={(value) => {
                setSelectedId(value ? String(value) : '')
                if (generating.error) setGenerating({ busy: false, error: null })
              }}
              options={candidateOptions}
              loading={candidates.loading}
              placeholder="选择已完成老师终审的提交（学员 / 试卷题目）"
              style={{ width: 620, maxWidth: '100%' }}
              notFoundContent={
                candidates.loading ? '正在加载…' : '暂无已完成老师终审的提交（请先在审核工作台确认终审）'
              }
            />
            <Button
              type="primary"
              icon={<FileTextOutlined />}
              onClick={handleGenerateClick}
              loading={generating.busy}
              disabled={!selectedId || generating.busy}
            >
              {generating.busy
                ? 'AI 正在生成个性化报告…'
                : existingForSelected
                  ? '重新生成 AI 个性化报告'
                  : '生成 AI 个性化报告'}
            </Button>
            <Button icon={<ReloadOutlined />} onClick={loadCandidates} disabled={candidates.loading}>
              刷新候选提交
            </Button>
          </Space>

          {existingForSelected ? (
            <Alert
              type="info"
              showIcon
              message={
                <span>
                  该提交已有 AI 个性化报告（生成于 {formatTime(existingForSelected.generated_at)}，已生成{' '}
                  {Number(existingForSelected.generation_count) || 1} 次）。可点击「查看」查看，或点击上方按钮基于当前终审结果重新生成。
                </span>
              }
            />
          ) : null}
          {candidates.error ? (
            <ErrorBanner
              error={candidates.error}
              code={candidates.error.code}
              message={candidates.error.message}
              title="读取可生成报告的提交失败"
              onRetry={loadCandidates}
            />
          ) : null}
          {generating.error ? (
            <ErrorBanner
              error={generating.error}
              code={generating.error.code}
              message={generating.error.message}
              title="生成 AI 个性化报告失败"
            />
          ) : null}
          {removing.error ? (
            <ErrorBanner
              error={removing.error}
              code={removing.error.code}
              message={removing.error.message}
              title="删除 AI 个性化报告失败"
            />
          ) : null}
          <Typography.Text type="secondary">
            生成会调用已绑定的「AI 个性化报告」应用模型（默认回退 AI 整理/清洗或环境变量模型）；请先在「应用设置 → 模型 API 管理」确认模型可用。
          </Typography.Text>
        </Space>
      </Card>

      <Card
        title={
          <span>
            报告列表
            <InfoTip title="报告管理说明">
              <div>
                列表只显示未删除的 AI 个性化报告（按最近更新时间排序，最多最近 200 份）。
                「查看」展示结构化报告并可下载 / 复制 Markdown；「重新生成」基于当前老师终审结果覆盖该提交的报告；
                「删除」为软删除，保留数据痕迹并写入审计日志。
              </div>
            </InfoTip>
          </span>
        }
        extra={
          <Space wrap>
            <Input.Search
              allowClear
              placeholder="搜索学员 / 学号 / 试卷 / 题目 / 老师"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              onSearch={(value) => setAppliedKeyword(String(value || '').trim())}
              enterButton="查询"
              style={{ width: 320 }}
            />
            <Button icon={<ReloadOutlined />} onClick={loadReports} loading={reports.loading}>
              刷新
            </Button>
          </Space>
        }
      >
        {reports.loading && !reports.items.length ? (
          <LoadingBlock message="正在读取 AI 个性化报告列表…" />
        ) : null}
        {reports.error ? (
          <div style={{ marginBottom: 12 }}>
            <ErrorBanner
              error={reports.error}
              code={reports.error.code}
              message={reports.error.message}
              title="读取 AI 个性化报告列表失败"
              onRetry={loadReports}
            />
          </div>
        ) : null}
        <Table
          size="middle"
          rowKey="id"
          loading={reports.loading}
          dataSource={reports.items}
          scroll={{ x: 'max-content' }}
          pagination={{ pageSize: 10, showTotal: (total) => `共 ${total} 份报告` }}
          locale={{
            emptyText: (
              <EmptyState
                message={appliedKeyword ? '没有匹配的 AI 个性化报告' : '还没有 AI 个性化报告'}
                hint={
                  appliedKeyword
                    ? '可清空搜索关键字后重试。'
                    : '在上方选择一份已完成老师终审的提交，点击「生成 AI 个性化报告」。'
                }
              />
            )
          }}
          columns={[
            {
              title: '学员',
              key: 'student',
              width: 160,
              render: (_, row) => (
                <div>
                  <div>
                    {row.student_name || '—'}
                    {row.student_no ? `（${row.student_no}）` : ''}
                  </div>
                  {row.class_name ? (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {row.class_name}
                    </Typography.Text>
                  ) : null}
                </div>
              )
            },
            {
              title: '试卷 / 题目',
              key: 'paper',
              width: 300,
              render: (_, row) => (
                <div>
                  <div>{row.paper_title || '—'}</div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {[row.question_no, row.question_title].filter(Boolean).join(' ') || '—'}
                  </Typography.Text>
                </div>
              )
            },
            {
              title: '最终得分 / 满分',
              key: 'score',
              width: 130,
              render: (_, row) => (
                <strong>
                  {scoreText(row.final_total)} / {scoreText(row.max_total)}
                </strong>
              )
            },
            {
              title: '老师终审',
              key: 'teacher',
              width: 190,
              render: (_, row) => (
                <div>
                  <div>{row.teacher_name || '—'}</div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {formatTime(row.teacher_time)}
                  </Typography.Text>
                </div>
              )
            },
            {
              title: '生成时间 / 次数',
              key: 'generated',
              width: 190,
              render: (_, row) => (
                <div>
                  <div>{formatTime(row.generated_at)}</div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    已生成 {Number(row.generation_count) || 1} 次
                  </Typography.Text>
                </div>
              )
            },
            {
              title: 'AI 模型 / 一句话总评',
              key: 'headline',
              width: 230,
              render: (_, row) => (
                <div>
                  <div>
                    <Tag>{row.model || '模型'}</Tag>
                  </div>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {row.headline || '—'}
                  </Typography.Text>
                </div>
              )
            },
            {
              title: '操作',
              key: 'actions',
              fixed: 'right',
              width: 230,
              render: (_, row) => (
                <Space wrap size={4}>
                  <Button size="small" type="link" onClick={() => openDetail(row.id)}>
                    查看
                  </Button>
                  <Button
                    size="small"
                    type="link"
                    loading={generating.busy && selectedId === row.submission_id}
                    onClick={() => runGenerate(row.submission_id, { confirmOverwrite: true })}
                    disabled={generating.busy}
                  >
                    重新生成
                  </Button>
                  <Button
                    size="small"
                    type="link"
                    danger
                    loading={removing.busy && removing.id === row.id}
                    onClick={() => handleRemove(row)}
                    disabled={removing.busy}
                  >
                    删除
                  </Button>
                </Space>
              )
            }
          ]}
        />
        <Typography.Paragraph type="secondary" style={{ marginTop: 10, marginBottom: 0 }}>
          {reports.loadedAt ? `上次刷新：${formatTime(reports.loadedAt)}` : ' '}
        </Typography.Paragraph>
      </Card>

      <ReportDetail
        detail={detail}
        onClose={() => setDetail({ open: false, loading: false, error: null, data: null, reportId: '' })}
        onRetry={() => {
          if (detail.reportId) openDetail(detail.reportId)
        }}
      />
    </>
  )
}
