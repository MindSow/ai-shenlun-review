'use strict'

import { useCallback, useState } from 'react'
import { Alert, Button, Drawer, Space, Table, Tag, Typography } from 'antd'
import { CopyOutlined, DownloadOutlined } from '@ant-design/icons'
import { copyMarkdown, downloadMarkdown } from '../report/reportExport.js'
import { SUBMISSION_STATE_LABEL } from '../../lib/constants.js'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'

/**
 * 管理员报告管理页展示辅助与报告详情抽屉（格式化函数 + 纯展示组件：
 * 不直接请求数据，不持有业务状态；页面负责数据加载与编排）。
 */

/** 可生成报告的提交状态：老师终审完成后（含后续批注/报告/已读阶段） */
const FINAL_REVIEWED_STATES = ['final_reviewed', 'annotating', 'reporting', 'read']

function formatTime(value) {
  const text = String(value || '').trim()
  if (!text) return '—'
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  return date.toLocaleString('zh-CN', { hour12: false })
}

function scoreText(value) {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return String(value)
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100)
}

function safeFilename(text) {
  return String(text || '报告').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80)
}

function submissionLabel(item) {
  if (!item) return ''
  const id = String(item._id || item.id || '')
  const name = item.student_name || '未知学员'
  const no = item.student_no ? `（${item.student_no}）` : ''
  const subject =
    [item.paper_title, [item.question_no, item.question_title].filter(Boolean).join(' ')]
      .filter(Boolean)
      .join(' · ') || '未命名题目'
  const state = SUBMISSION_STATE_LABEL[item.state] || item.state || ''
  return [name + no, subject, state, id.slice(0, 12)].filter(Boolean).join(' · ')
}

function ReportDetail({ detail, onRetry, onClose }) {
  const [feedback, setFeedback] = useState({ tone: '', message: '' })

  const handleDownload = useCallback(() => {
    const data = detail.data
    if (!data) return
    const filename = safeFilename(
      `${data.student_name || '考生'}-${data.paper_title || '试卷'}-${data.question_no || ''}-个性化批改报告.md`
    )
    const failure = downloadMarkdown(filename, data.markdown || '')
    setFeedback(
      failure
        ? { tone: 'danger', message: failure }
        : { tone: 'success', message: '已下载 Markdown 文件。' }
    )
  }, [detail.data])

  const handleCopy = useCallback(async () => {
    const data = detail.data
    if (!data) return
    try {
      await copyMarkdown(data.markdown || '')
      setFeedback({ tone: 'success', message: '已复制 Markdown，可粘贴到 WPS/Word。' })
    } catch (error) {
      setFeedback({ tone: 'danger', message: (error && error.message) || '复制失败' })
    }
  }, [detail.data])

  const data = detail.data
  const meta = data && data.base && data.base.meta ? data.base.meta : {}
  const summary = data && data.base && data.base.summary ? data.base.summary : {}
  const rules = data && data.base && Array.isArray(data.base.rules) ? data.base.rules : []
  const narrative = data && data.narrative && typeof data.narrative === 'object' ? data.narrative : {}
  const commentMap = {}
  ;(Array.isArray(narrative.rule_comments) ? narrative.rule_comments : []).forEach((item) => {
    if (item && item.code) commentMap[item.code] = item.comment || ''
  })

  return (
    <Drawer
      open={detail.open}
      onClose={onClose}
      width={920}
      title={data ? data.paper_title + '｜' + (data.student_name || '考生') + ' 个性化批改报告' : 'AI 个性化报告'}
      destroyOnClose
    >
      {detail.loading ? <LoadingBlock message="正在读取报告内容…" /> : null}
      {detail.error ? (
        <ErrorBanner
          error={detail.error}
          code={detail.error.code}
          message={detail.error.message}
          title="读取 AI 个性化报告失败"
          onRetry={onRetry}
        />
      ) : null}
      {data && !detail.loading && !detail.error ? (
        <>
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message={<strong>AI 个性化报告（老师终审确认后生成）</strong>}
            description={
              <Typography.Text type="secondary">
                模板 v{data.template_version || 1}（{data.template_name || '申论个性化批改报告'}）｜
                生成时间 {formatTime(data.generated_at)}｜ AI 模型 {data.model || '—'}｜
                生成 {Number(data.generation_count) || 1} 次。分数、判定与证据均取自后端老师终审冻结结果，AI 只生成个性化文字点评。
              </Typography.Text>
            }
          />
          <Space wrap style={{ marginBottom: 12 }}>
            <Button type="primary" icon={<DownloadOutlined />} onClick={handleDownload}>
              下载 Markdown
            </Button>
            <Button icon={<CopyOutlined />} onClick={handleCopy}>
              复制 Markdown
            </Button>
            {feedback.message ? (
              <Typography.Text type={feedback.tone === 'danger' ? 'danger' : 'success'}>
                {feedback.message}
              </Typography.Text>
            ) : null}
          </Space>

          {narrative.headline ? (
            <Typography.Title level={4} style={{ marginTop: 4 }}>
              {narrative.headline}
            </Typography.Title>
          ) : null}

          <Table
            size="small"
            pagination={false}
            showHeader={false}
            rowKey="key"
            style={{ marginBottom: 14 }}
            columns={[
              { title: '', key: 'label', dataIndex: 'label', width: 140 },
              { title: '', key: 'value', dataIndex: 'value' }
            ]}
            dataSource={[
              {
                key: 'student',
                label: '学员',
                value:
                  (data.student_name || '—') +
                  (data.student_no ? '（' + data.student_no + '）' : '') +
                  (data.class_name ? ' · ' + data.class_name : '')
              },
              {
                key: 'paper',
                label: '试卷 / 题目',
                value:
                  [data.paper_title, [data.question_no, data.question_title].filter(Boolean).join(' ')]
                    .filter(Boolean)
                    .join(' · ') || '—'
              },
              { key: 'type', label: '题型', value: data.question_type_label || '—' },
              {
                key: 'rubric',
                label: '冻结采分点',
                value: data.rubric_key
                  ? data.rubric_key + (data.rubric_title ? ' · ' + data.rubric_title : '')
                  : '—'
              },
              {
                key: 'score',
                label: '最终得分（老师终审）',
                value: (
                  <strong>
                    {scoreText(data.final_total)} / {scoreText(data.max_total)}
                  </strong>
                )
              },
              {
                key: 'teacher',
                label: '终审老师 / 时间',
                value: (data.teacher_name || '—') + ' · ' + formatTime(data.teacher_time)
              }
            ]}
          />

          <Typography.Title level={5}>一、总体评分与概述</Typography.Title>
          <Typography.Paragraph style={{ whiteSpace: 'pre-wrap' }}>
            {narrative.overall_comment || '—'}
          </Typography.Paragraph>
          {Array.isArray(narrative.strengths) && narrative.strengths.length ? (
            <>
              <Typography.Text strong>作答亮点：</Typography.Text>
              <ul style={{ paddingLeft: 20, marginTop: 6 }}>
                {narrative.strengths.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </>
          ) : null}

          <Typography.Title level={5}>二、分题型作答诊断（逐条规则 + AI 个性化点评）</Typography.Title>
          <Table
            size="small"
            pagination={false}
            rowKey="code"
            scroll={{ x: 'max-content' }}
            style={{ marginBottom: 14 }}
            dataSource={rules}
            locale={{ emptyText: '本次报告没有逐条规则结果（base.rules 为空）' }}
            columns={[
              { title: '编号', key: 'code', width: 74, render: (_, row) => <span className="mono">{row.code}</span> },
              { title: '判据 / 要点', key: 'criterion', width: 200, render: (_, row) => row.criterion || row.key_node || '—' },
              {
                title: '判定',
                key: 'status',
                width: 88,
                render: (_, row) => (
                  <Tag color={row.status === 'appeared' ? 'green' : row.status === 'not_appeared' ? 'red' : 'orange'}>
                    {row.status_label || '—'}
                  </Tag>
                )
              },
              {
                title: '得分 / 满分',
                key: 'score',
                width: 92,
                render: (_, row) => row.score_text + ' / ' + scoreText(row.max_score)
              },
              {
                title: '证据摘句',
                key: 'quote',
                width: 170,
                render: (_, row) => <Typography.Text type="secondary">{row.quote || '—'}</Typography.Text>
              },
              {
                title: 'AI 个性化点评',
                key: 'comment',
                width: 240,
                render: (_, row) => commentMap[row.code] || '—'
              }
            ]}
          />

          <Typography.Title level={5}>三、个性化诊断分析</Typography.Title>
          {Array.isArray(narrative.weaknesses) && narrative.weaknesses.length ? (
            <ul style={{ paddingLeft: 20, marginTop: 0 }}>
              {narrative.weaknesses.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          ) : (
            <Typography.Paragraph type="secondary">未被 AI 归纳出额外薄弱点。</Typography.Paragraph>
          )}
          <Typography.Paragraph type="secondary" style={{ marginBottom: 4 }}>
            最终得分 {scoreText(summary.final_total)} / {scoreText(summary.max_total)}；失分要点{' '}
            {Array.isArray(data.base && data.base.loss_rows) ? data.base.loss_rows.length : 0} 条（明细见下方 Markdown 或报告页）。
          </Typography.Paragraph>

          <Typography.Title level={5}>四、靶向改进任务清单</Typography.Title>
          <Table
            size="small"
            pagination={false}
            rowKey={(row, index) => String(index)}
            scroll={{ x: 'max-content' }}
            style={{ marginBottom: 12 }}
            dataSource={Array.isArray(narrative.action_plan) ? narrative.action_plan : []}
            locale={{ emptyText: 'AI 未返回任务清单' }}
            columns={[
              {
                title: '优先级',
                key: 'priority',
                width: 72,
                render: (_, row) => (
                  <Tag color={row.priority === '高' ? 'red' : row.priority === '中' ? 'gold' : 'default'}>
                    {row.priority || '中'}
                  </Tag>
                )
              },
              { title: '目标', key: 'goal', width: 130, dataIndex: 'goal' },
              { title: '具体行动', key: 'actions', width: 320, dataIndex: 'actions' },
              { title: '训练 / 自查方式', key: 'practice', width: 220, dataIndex: 'practice' }
            ]}
          />
          {narrative.encouragement ? (
            <Typography.Paragraph>
              <Typography.Text strong>老师寄语：</Typography.Text>
              {narrative.encouragement}
            </Typography.Paragraph>
          ) : null}

          <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
            本报告由 AI 基于老师终审确认结果与固定标准模板生成；AI 不改变分数、判定与证据摘句。
          </Typography.Paragraph>
        </>
      ) : null}
    </Drawer>
  )
}

export {
  FINAL_REVIEWED_STATES,
  formatTime,
  scoreText,
  safeFilename,
  submissionLabel,
  ReportDetail
}
