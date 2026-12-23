import { Empty, Typography } from 'antd'
import { buildRadarSpec } from '../../lib/shared/report/radarSpec.js'

/**
 * 能力雷达图（纯展示组件）。
 *
 * 只接收数据 props，不请求接口、不持有业务状态；几何与刻度由共享纯函数
 * shared/backend/report/radarSpec.js 计算（与报告导出共用同一份规格）。
 */
export default function RadarChart({ questionScores, size = 280, title = '' }) {
  const spec = buildRadarSpec(questionScores)
  if (spec.empty) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无可绘制的题型得分数据" />
  }
  const sizePx = Math.max(200, Math.min(520, Number(size) || 280))
  return (
    <div style={{ display: 'inline-block', textAlign: 'center' }}>
      <svg
        width={sizePx}
        height={sizePx}
        viewBox="0 0 100 100"
        role="img"
        aria-label={title || '考生能力雷达图'}
        style={{ display: 'block', overflow: 'visible' }}
      >
        {spec.rings.map((ring) => (
          <polygon
            key={`ring-${ring.level}`}
            points={ring.polygon}
            fill={ring.level === 100 ? '#fafafa' : 'none'}
            stroke={ring.level % 50 === 0 || ring.level === 100 ? '#bfbfbf' : '#e8e8e8'}
            strokeWidth={ring.level === 100 ? 0.4 : 0.25}
          />
        ))}
        {spec.axes.map((axis) => (
          <line
            key={`axis-${axis.key}`}
            x1={axis.x1}
            y1={axis.y1}
            x2={axis.x2}
            y2={axis.y2}
            stroke="#d9d9d9"
            strokeWidth={0.25}
          />
        ))}
        <polygon
          points={spec.polygon}
          fill="rgba(22, 119, 255, 0.22)"
          stroke="#1677ff"
          strokeWidth={0.7}
          strokeLinejoin="round"
        />
        {spec.valuePoints.map((point) => (
          <circle key={`point-${point.key}`} cx={point.x} cy={point.y} r={0.9} fill="#1677ff" />
        ))}
        {spec.axes.map((axis, index) => {
          const dim = spec.dimensions[index]
          const textAnchor = axis.textAnchor
          const dx = textAnchor === 'start' ? 0.8 : textAnchor === 'end' ? -0.8 : 0
          const dy = axis.labelY < 50 ? -0.6 : 2.4
          return (
            <text
              key={`label-${axis.key}`}
              x={axis.labelX + dx}
              y={axis.labelY + dy}
              textAnchor={textAnchor}
              fontSize={2.9}
              fill="#262626"
            >
              <tspan x={axis.labelX + dx}>{dim.label}</tspan>
              <tspan x={axis.labelX + dx} dy={3.2} fontSize={2.4} fill="#8c8c8c">
                {`${dim.rate}%`}
              </tspan>
            </text>
          )
        })}
      </svg>
      <div style={{ marginTop: 4 }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {title || '能力雷达图（得分率 %）'}
        </Typography.Text>
      </div>
    </div>
  )
}
