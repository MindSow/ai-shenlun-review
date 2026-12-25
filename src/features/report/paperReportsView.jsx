'use strict'

import { useCallback, useEffect, useState } from 'react'
import { Button, Card, Space, Table, Tag, Typography } from 'antd'
import { CopyOutlined, DownloadOutlined } from '@ant-design/icons'
import CroppedAnswerImage from '../../components/CroppedAnswerImage.jsx'
import RadarChart from '../../components/charts/RadarChart.jsx'
import { loadPageImage } from '../imaging/pageImages.js'
import { copyMarkdown, downloadMarkdown } from './reportExport.js'

/**
 * 标准化报告展示子组件与纯展示辅助（自 components/PaperReports.jsx 抽出）：
 * 作答页图片懒加载、分数文本、失分项列、Markdown 导出/复制操作、能力诊断视图与分析视图。
 * 只接收 props 渲染与触发导出交互，不直接请求业务数据；报告内容由 features/report/reportTemplate.js
 * 固定模板拼装，本层不重新计算分数。
 */

/** 报告中的作答页图片：报告数据包只带页面元数据，按页懒加载图片 */
function ReportAnswerImage({ page, index }) {
  const pageKey = String((page && (page._id || page.id || page.page_id)) || '')
  const [src, setSrc] = useState(String((page && page.image_data) || ''))
  useEffect(() => {
    let alive = true
    if (src || !pageKey || (page && page.has_image === false)) return undefined
    loadPageImage(pageKey)
      .then((dataUrl) => {
        if (alive && dataUrl) setSrc(dataUrl)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [pageKey])
  if (!src) {
    return (
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        第 {page.page_no || index + 1} 页图片加载中…
      </Typography.Text>
    )
  }
  return (
    <div>
      <div style={{ maxHeight: 220, overflow: 'auto' }}>
        <CroppedAnswerImage
          page={Object.assign({}, page, { image_data: src })}
          alt={`作答第 ${page.page_no || index + 1} 页`}
          style={{ border: '1px solid #f0f0f0' }}
        />
      </div>
      <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
        第 {page.page_no || index + 1} 页
      </Typography.Text>
    </div>
  )
}

function scoreText(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100)
}

function lossTableColumns(question) {
  const cols = Array.isArray(question.columns) && question.columns.length
    ? question.columns
    : [
        { key: 'seq', title: '序号' },
        { key: 'lossType', title: '失分项类型' },
        { key: 'lossContent', title: '失分具体内容' },
        { key: 'materialAnalysis', title: '材料出处/对应解析' },
        { key: 'selfCheck', title: '失分原因自查（可勾选）' }
      ]
  return cols.map((col) => ({
    title: col.title,
    key: col.key,
    width: col.key === 'seq' ? 54 : col.key === 'lossType' ? 92 : undefined,
    render: (_, row) => {
      if (col.key === 'lossType') return <Tag color="orange">{row.lossType || '—'}</Tag>
      if (col.key === 'selfCheck') {
        return <Typography.Text type="secondary" style={{ fontSize: 12 }}>{row.selfCheck || '—'}</Typography.Text>
      }
      return <span style={{ whiteSpace: 'pre-wrap' }}>{row[col.key] || '—'}</span>
    }
  }))
}

function MarkdownActions({ label, markdown, filename }) {
  const [state, setState] = useState({ busy: '', error: '', message: '' })

  const handleCopy = useCallback(async () => {
    setState({ busy: 'copy', error: '', message: '' })
    try {
      await copyMarkdown(markdown)
      setState({ busy: '', error: '', message: '已复制 Markdown，可粘贴到 WPS/Word。' })
    } catch (error) {
      setState({ busy: '', error: (error && error.message) || '复制失败', message: '' })
    }
  }, [markdown])

  const handleDownload = useCallback(() => {
    const failure = downloadMarkdown(filename, markdown)
    setState({ busy: '', error: failure, message: failure ? '' : '已下载 Markdown 文件。' })
  }, [filename, markdown])

  return (
    <div style={{ marginBottom: 12 }}>
      <Space wrap>
        <Button type="primary" icon={<DownloadOutlined />} onClick={handleDownload}>
          下载{label}（Markdown）
        </Button>
        <Button icon={<CopyOutlined />} loading={state.busy === 'copy'} onClick={handleCopy}>
          复制 Markdown
        </Button>
        {state.message ? <Typography.Text type="success">{state.message}</Typography.Text> : null}
        {state.error ? <Typography.Text type="danger">{state.error}</Typography.Text> : null}
      </Space>
    </div>
  )
}

function AbilityView({ report }) {
  const { meta, summary, ability } = report
  return (
    <>
      <MarkdownActions
        label="能力诊断报告"
        markdown={report.markdown.ability}
        filename={`${meta.studentName || '考生'}-能力诊断报告.md`}
      />

      <Card title="一、总体评分与概述" size="small" style={{ marginBottom: 12 }}>
        <Table
          size="small"
          pagination={false}
          showHeader={false}
          rowKey="key"
          columns={[
            { title: '', key: 'label', dataIndex: 'label', width: 130 },
            { title: '', key: 'value', dataIndex: 'value' }
          ]}
          dataSource={[
            { key: 'paper', label: '试卷名称', value: meta.paperTitle || '—' },
            { key: 'student', label: '考生姓名', value: meta.studentName || '—' },
            { key: 'duration', label: '作答时长', value: meta.duration || '待考生反馈｜参考时限：以试卷要求为准' },
            {
              key: 'total',
              label: '试卷总分',
              value: `${scoreText(summary.totalScore)}/${scoreText(summary.totalMax)} 分`
            },
            {
              key: 'stage',
              label: '学习阶段',
              value: (
                <Space size={4} wrap>
                  {['起步入门段（0—50）', '夯实基础段（51—60）', '稳步提分段（61—70）', '突破进阶段（71—80）', '冲刺拔尖段（81—100）'].map((text) => (
                    <Tag key={text} color={meta.stage && text.indexOf(meta.stage.label) === 0 ? 'blue' : 'default'}>
                      {text.indexOf(meta.stage && meta.stage.label) === 0 ? '☑ ' : '□ '}
                      {text}
                    </Tag>
                  ))}
                </Space>
              )
            }
          ]}
        />
        <div style={{ marginTop: 12 }}>
          <Typography.Text type="secondary">考生能力雷达图（各题型得分率对应能力维度）：</Typography.Text>
          <Space size={6} wrap style={{ marginTop: 6 }}>
            {summary.questionScores.map((q) => (
              <Tag key={q.index}>
                {q.shortLabel} {q.typeLabel} {scoreText(q.score)}/{scoreText(q.max)}（{q.scoreRate}%）
              </Tag>
            ))}
          </Space>
          <div style={{ marginTop: 10 }}>
            <RadarChart
              questionScores={summary.questionScores}
              size={300}
              title="考生能力雷达图（各题型得分率，%）"
            />
          </div>
          <Typography.Paragraph type="secondary" style={{ marginTop: 4, marginBottom: 0, fontSize: 12 }}>
            图表由共享规格函数计算顶点（与导出数据同源）；Markdown 导出仍保留「WPS 可编辑雷达图」占位以便在 Word 中重建图表。
          </Typography.Paragraph>
        </div>
        <Typography.Paragraph style={{ marginTop: 12, marginBottom: 0, whiteSpace: 'pre-wrap' }}>
          <Typography.Text strong>总评：</Typography.Text>
          {summary.overallComment}
        </Typography.Paragraph>
      </Card>

      <Card title="二、分题型作答诊断" size="small" style={{ marginBottom: 12 }}>
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          针对每个题目的作答情况详细剖析优点和问题，重点聚焦失分项，考生可对照表格自查失分原因。
        </Typography.Paragraph>
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          × 失分项类型说明：要点遗漏（采分点没有写出来）；语言表达（口语化、啰嗦、复述故事、概括不到位）；
          格式 / 文体（公文格式、文体风格不符合题目要求）；逻辑结构（分条、因果推导、论证、问题-对策匹配存在缺陷）。
        </Typography.Paragraph>
        {ability.questions.map((q) => (
          <Card
            key={q.index}
            size="small"
            style={{ marginTop: 12 }}
            title={
              <span>
                {q.noLabel}：{q.typeLabel}（得分：{scoreText(q.score)} 分 / 总分：{scoreText(q.maxScore)} 分）
              </span>
            }
          >
            <Typography.Paragraph style={{ marginBottom: 6 }}>
              <Typography.Text strong style={{ color: '#389e0d' }}>√ 您的优点：</Typography.Text>
              {q.strengths}
            </Typography.Paragraph>
            <Typography.Paragraph style={{ marginBottom: 8 }}>
              <Typography.Text strong style={{ color: '#cf1322' }}>× 失分项汇总：</Typography.Text>
              {q.lossSummary}
            </Typography.Paragraph>
            {q.lossRows.length ? (
              <Table
                size="small"
                pagination={false}
                rowKey={(row, index) => `${row.code || 'r'}-${index}`}
                columns={lossTableColumns(q)}
                dataSource={q.lossRows}
                scroll={{ x: 'max-content' }}
              />
            ) : (
              <Typography.Text type="secondary">本题未发现明显失分项。</Typography.Text>
            )}
          </Card>
        ))}
      </Card>

      <Card title="三、个性化诊断分析" size="small" style={{ marginBottom: 12 }}>
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          风险星级说明：⭐⭐⭐高风险（重点攻坚，会限制得分上限）；⭐⭐中风险（明显待提升，会造成部分失分）；⭐轻微风险（细小瑕疵，少量扣分）。
        </Typography.Paragraph>
        <Typography.Paragraph strong style={{ marginTop: 6 }}>
          你的答题高频共性问题汇总（由上面分题型失分项归纳得出）
        </Typography.Paragraph>
        <Table
          size="small"
          pagination={false}
          rowKey={(row, index) => `${row.category}-${index}`}
          columns={[
            {
              title: '风险星级',
              key: 'risk',
              render: (_, row) => (
                <span>
                  {row.risk} <Typography.Text type="secondary">{row.riskLabel}</Typography.Text>
                </span>
              )
            },
            { title: '问题类别', key: 'category', dataIndex: 'category' },
            { title: '具体问题描述', key: 'description', dataIndex: 'description' },
            { title: '涉及哪些题目', key: 'questions', dataIndex: 'questionsText' }
          ]}
          dataSource={ability.diagnosis.rows}
          locale={{ emptyText: '本次暂未发现明显共性问题' }}
          scroll={{ x: 'max-content' }}
        />
        <Typography.Paragraph style={{ marginTop: 10, marginBottom: 0 }}>
          <Typography.Text strong style={{ color: '#389e0d' }}>√ 核心短板小结：</Typography.Text>
          {ability.diagnosis.coreSummary}
        </Typography.Paragraph>
      </Card>

      <Card title="四、靶向改进任务清单" size="small">
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          {ability.tasks.intro}
        </Typography.Paragraph>
        <Table
          size="small"
          pagination={false}
          rowKey={(row, index) => `${row.priority}-${index}`}
          columns={[
            { title: '优先级', key: 'priority', dataIndex: 'priority', width: 170 },
            { title: '任务内容（对应上面的共性问题）', key: 'task', dataIndex: 'task' },
            { title: '对应课程 / 考点手册', key: 'course', dataIndex: 'course', width: 180 },
            { title: '完成', key: 'check', dataIndex: 'check', width: 60 }
          ]}
          dataSource={ability.tasks.rows}
          locale={{ emptyText: '本次未生成靶向改进任务' }}
          scroll={{ x: 'max-content' }}
        />
        <Typography.Paragraph type="success" style={{ marginTop: 10, marginBottom: 0 }}>
          {ability.tasks.preview}
        </Typography.Paragraph>
      </Card>
    </>
  )
}

function AnalysisView({ report }) {
  const { meta, analysis } = report
  const scoreColumns = [
    { title: '', key: 'label', dataIndex: 'label', width: 80 },
    ...analysis.details.map((detail) => ({
      title: `第${detail.cnNo}题`,
      key: `score-${detail.index}`,
      render: (_, row) => scoreText(row.scores[detail.index])
    }))
  ]
  const scoreRows = [
    {
      key: 'score',
      label: '得分',
      scores: analysis.details.map((detail) => detail.score)
    }
  ]

  return (
    <>
      <MarkdownActions
        label="批改分析报告"
        markdown={report.markdown.analysis}
        filename={`${meta.studentName || '考生'}-批改分析报告.md`}
      />

      <Card size="small" style={{ marginBottom: 12 }}>
        <Typography.Title level={4} style={{ marginTop: 0 }}>
          申论批改分析报告
        </Typography.Title>
        <Typography.Paragraph>
          套卷：{meta.paperTitle || '—'}　姓名：{meta.studentName || '—'}
        </Typography.Paragraph>
        <Typography.Paragraph strong>【本卷得分】</Typography.Paragraph>
        <Typography.Paragraph>共计 {scoreText(analysis.totalScore)} 分</Typography.Paragraph>
        <Table
          size="small"
          pagination={false}
          rowKey="key"
          columns={scoreColumns}
          dataSource={scoreRows}
          locale={{ emptyText: '本次没有题目得分明细' }}
        />
      </Card>

      <Card title="一、【整体批改建议】" size="small" style={{ marginBottom: 12 }}>
        {analysis.overallSuggestions.map((item, index) => (
          <Typography.Paragraph key={index} style={{ marginBottom: 6 }}>
            {index + 1}. {item}
          </Typography.Paragraph>
        ))}
      </Card>

      <Card title="二、【批改详情】" size="small">
        {analysis.details.map((detail) => (
          <Card
            key={detail.index}
            type="inner"
            title={`题目${detail.cnNo}：${detail.typeLabel}（得分：${scoreText(detail.score)} / ${scoreText(detail.maxScore)}）`}
            style={{ marginBottom: 12 }}
          >
            <Typography.Paragraph style={{ whiteSpace: 'pre-wrap' }}>
              {detail.stemText || '（题目正文未录入）'}
            </Typography.Paragraph>
            {detail.requirements ? (
              <Typography.Paragraph type="secondary" style={{ whiteSpace: 'pre-wrap' }}>
                要求：{detail.requirements}
              </Typography.Paragraph>
            ) : null}

            <Typography.Title level={5}>同学作答：</Typography.Title>
            {detail.studentAnswer ? (
              <Typography.Paragraph style={{ whiteSpace: 'pre-wrap' }}>{detail.studentAnswer}</Typography.Paragraph>
            ) : (
              <Typography.Paragraph type="secondary">（未提交作答文本）</Typography.Paragraph>
            )}
            {detail.pages.length ? (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))',
                  gap: 8,
                  marginBottom: 10
                }}
              >
                {detail.pages.filter((page) => page && (page.image_data || page.has_image !== false)).map((page, idx) => (
                  <div key={page._id || page.id || idx}>
                    <ReportAnswerImage page={page} index={idx} />
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      第 {page.page_no || idx + 1} 页{page.crop ? '（按题裁切）' : ''}
                    </Typography.Text>
                  </div>
                ))}
              </div>
            ) : null}

            <Typography.Title level={5}>【题目{detail.cnNo}：参考答案】</Typography.Title>
            <Typography.Paragraph style={{ whiteSpace: 'pre-wrap' }}>
              {detail.referenceAnswer || '（参考答案未录入）'}
            </Typography.Paragraph>

            <Typography.Title level={5}>批注</Typography.Title>
            {detail.annotations.length ? (
              detail.annotations.map((item, idx) => (
                <Typography.Paragraph key={idx} style={{ marginBottom: 4 }}>
                  {idx + 1}. {item.label}
                  {item.text}
                </Typography.Paragraph>
              ))
            ) : (
              <Typography.Paragraph type="secondary">（无命中采分点批注）</Typography.Paragraph>
            )}

            <Typography.Paragraph style={{ marginTop: 8 }}>
              <Typography.Text strong style={{ color: '#389e0d' }}>亮点：</Typography.Text>
              {detail.highlights || '—'}
            </Typography.Paragraph>
            <Typography.Paragraph>
              <Typography.Text strong style={{ color: '#d46b08' }}>建议：</Typography.Text>
              {detail.suggestions || '—'}
            </Typography.Paragraph>
            <Typography.Paragraph style={{ marginBottom: 0 }}>
              <Typography.Text strong>【总结】</Typography.Text>
              本题得分 {scoreText(detail.score)} / {scoreText(detail.maxScore)}。{detail.lossSummary}
            </Typography.Paragraph>
          </Card>
        ))}
      </Card>
    </>
  )
}

export {
  ReportAnswerImage,
  scoreText,
  lossTableColumns,
  MarkdownActions,
  AbilityView,
  AnalysisView
}
