/**
 * AI 初批「结果展示」块（自 AiGradePage.jsx 的 result ? (...) : null 块抽出，渲染不变）。
 * 只依赖 result 与 submissionId。
 */
import { Button, Card, Space, Table, Tag, Typography } from 'antd'
import InfoTip from '../../components/InfoTip.jsx'
import { FINDING_STATUS_LABEL } from '../../lib/constants.js'
import { statusTagColor } from '../../features/grading/gradingPresentation.jsx'

export default function AiGradeResult({ result, submissionId }) {
  return (
    result ? (
  <>
    <Card title="计分结果（后端机械累加）" style={{ marginBottom: 16 }}>
      <p className="kpi">
        <span className="kpi__value">
          {result.ai_total_score} / {result.max_score}
        </span>
        <span>
          策略 {result.scoring_strategy} · 模型 {result.model} · 耗时{' '}
          {Math.round((result.elapsed_ms || 0) / 100) / 10}s
        </span>
      </p>
      <Typography.Paragraph type="secondary">{result.note}</Typography.Paragraph>
      <Table
        size="small"
        style={{ marginTop: 10 }}
        pagination={false}
        scroll={{ x: 'max-content' }}
        rowKey="code"
        dataSource={result.score_lines}
        locale={{ emptyText: '本次没有计分行（逐条规则未产生可计分结果）' }}
        columns={[
          {
            title: '编号',
            key: 'code',
            render: (_, line) => <span className="mono">{line.code}</span>
          },
          {
            title: '状态',
            key: 'status',
            render: (_, line) => (
              <Tag color={statusTagColor(line.status)}>
                {FINDING_STATUS_LABEL[line.status] || line.status}
              </Tag>
            )
          },
          {
            title: '状态',
            key: 'awarded',
            render: (_, line) => (
              <>
                <strong>{line.awarded}</strong> / {line.max_score}
              </>
            )
          },
          {
            title: '模型判定',
            key: 'reason',
            render: (_, line) => <Typography.Text type="secondary">{line.reason}</Typography.Text>
          },
          {
            title: '置信度',
            key: 'confidence',
            render: (_, line) => {
              const finding = result.findings.find((f) => f.code === line.code) || {}
              return (
                <span className="mono">
                  {typeof finding.confidence === 'number' ? finding.confidence.toFixed(2) : '—'}
                </span>
              )
            }
          },
          {
            title: '判定说明',
            key: 'finding_reason',
            render: (_, line) => {
              const finding = result.findings.find((f) => f.code === line.code) || {}
              return <Typography.Text type="secondary">{finding.reason || ''}</Typography.Text>
            }
          }
        ]}
      />
    </Card>

    <Card
      title={
        <span>
          证据定位（后端在原文里算出来的字符区间）
          <InfoTip title="证据定位口径">
            位置由后端 indexOf 定位，不是模型报的坐标。若 quote 找不到或无法唯一确定，
            该条已被降级为存疑，不计分。
          </InfoTip>
        </span>
      }
      style={{ marginBottom: 16 }}
    >
      <Table
        size="small"
        style={{ marginTop: 10 }}
        pagination={false}
        scroll={{ x: 'max-content' }}
        rowKey="code"
        dataSource={result.findings}
        locale={{ emptyText: '本次没有取证行（模型未返回逐条取证）' }}
        columns={[
          {
            title: '编号',
            key: 'code',
            render: (_, f) => <span className="mono">{f.code}</span>
          },
          {
            title: '证据摘句',
            key: 'quote',
            render: (_, f) => (
              <div style={{ maxWidth: 320 }}>
                {f.quote || <Typography.Text type="secondary">（无）</Typography.Text>}
              </div>
            )
          },
          {
            title: '字符区间',
            key: 'range',
            render: (_, f) => (
              <span className="mono">
                {f.start === null || f.end === null ? (
                  <Tag color="orange">未定位</Tag>
                ) : (
                  `${f.start}–${f.end}`
                )}
              </span>
            )
          },
          {
            title: '出现次数',
            key: 'occurrences',
            render: (_, f) => <span className="mono">{f.occurrences || 0}</span>
          },
          {
            title: '降级原因',
            key: 'downgrade_reason',
            render: (_, f) => (
              <Typography.Text type="secondary">{f.downgrade_reason || '—'}</Typography.Text>
            )
          }
        ]}
      />
    </Card>

    <Card title="状态推进">
      {result.transition ? (
        <Typography.Paragraph type="secondary">
          已从「{result.transition.from}」迁移到「{result.transition.to}」
          （事件留痕：{result.transition.event_recorded ? '已写入' : '未写入'}）
        </Typography.Paragraph>
      ) : (
        <Typography.Paragraph type="secondary">
          未发生状态迁移：当前状态不允许推进到「已初批」，或状态已是目标态。
        </Typography.Paragraph>
      )}
      {submissionId ? (
        <Space wrap>
          <Button href={`#/teacher/review/${submissionId}`}>进入审核工作台（老师确认）</Button>
          <Button href={`#/report/${submissionId}`}>查看报告页</Button>
        </Space>
      ) : null}
    </Card>
  </>
    ) : null
  )
}
