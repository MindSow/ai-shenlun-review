/**
 * 学员主流程步骤条（2026-12-25, P3）：把「我的作业 → 试卷详情 → 上传作答 → 我的报告」
 * 四个页面串成一条线。放在页面标题下方，告诉学员「现在在哪」；
 * 返回/前进交给页面头部的按钮（每页只保留一组，避免重复入口）。
 */
import { Steps } from 'antd'

const FLOW_ITEMS = [
  { title: '我的作业', description: '选试卷' },
  { title: '试卷详情', description: '看材料与题目' },
  { title: '上传作答', description: '提交整卷图片' },
  { title: '我的报告', description: '看批改结果' }
]

export default function StudentFlowSteps({ current }) {
  const idx = Math.max(0, Math.min(FLOW_ITEMS.length - 1, Number(current) || 0))
  return (
    <div className="student-flow" style={{ marginBottom: 14 }}>
      <Steps size="small" current={idx} className="student-flow__steps" items={FLOW_ITEMS} />
    </div>
  )
}
