/**
 * 标准化报告展示：能力诊断报告 / 批改分析报告。
 *
 * 报告内容由 features/report/reportTemplate.js（旧 src/lib/report.js 兼容出口）按固定模板从
 * 「AI 初批 + 老师确认结果」拼装；本组件只决定未就绪/维度提示，具体展示子组件在
 * features/report/paperReportsView.jsx，不重新计算分数。
 */
import { Card, Tabs } from 'antd'
import EmptyState from './EmptyState.jsx'
import { AbilityView, AnalysisView } from '../features/report/paperReportsView.jsx'

export default function PaperReports({ report, error, scope }) {
  if (error) {
    return <EmptyState message="标准化报告生成失败" hint={(error && error.message) || '请稍后重试'} />
  }
  if (!report) return null
  const activeScope = scope === 'question' || (report && report.scope === 'question') ? 'question' : 'paper'
  if (!report.ready) {
    const missing = Array.isArray(report.missing) ? report.missing : []
    return (
      <Card title="标准化批改报告" size="small" style={{ marginBottom: 16 }}>
        <EmptyState
          message={
            activeScope === 'question'
              ? '报告尚未生成：需要老师确认本题结果'
              : '报告尚未生成：需要老师确认整卷各题结果'
          }
          hint={
            missing.length
              ? `待完成：${missing.map((item) => `题目${item.question_no || '?'}（${item.reason === 'NO_SUBMISSION' ? '未提交' : '待老师确认'}）`).join('、')}`
              : '请先完成 AI 初批与老师终审确认。'
          }
        />
      </Card>
    )
  }
  return (
    <Card title="标准化批改报告" size="small" style={{ marginBottom: 16 }}>
      <Tabs
        defaultActiveKey="ability"
        items={[
          { key: 'ability', label: '能力诊断报告', children: <AbilityView report={report} /> },
          { key: 'analysis', label: '批改分析报告', children: <AnalysisView report={report} /> }
        ]}
      />
    </Card>
  )
}
