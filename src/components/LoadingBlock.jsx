/**
 * 加载态（Ant Design Spin）。
 */
import { Spin, Typography } from 'antd'

export default function LoadingBlock({ message, hint }) {
  return (
    <div className="loading" role="status" aria-live="polite">
      <Spin />
      <Typography.Text type="secondary">{message || '加载中…'}</Typography.Text>
      {hint ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {hint}
        </Typography.Text>
      ) : null}
    </div>
  )
}
