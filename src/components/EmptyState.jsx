/**
 * 空态（Ant Design Empty）。action 传 React 节点（可含多个按钮）；也可用 actionLabel + onAction。
 */
import { Button, Empty, Typography } from 'antd'

export default function EmptyState({ message, hint, action, actionLabel, onAction }) {
  return (
    <div className="empty empty-state" role="status">
      <Empty
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={
          <span>
            <Typography.Text>{message || '暂无数据'}</Typography.Text>
            {hint ? (
              <Typography.Paragraph type="secondary" style={{ margin: '6px 0 0', fontSize: 12 }}>
                {hint}
              </Typography.Paragraph>
            ) : null}
          </span>
        }
      >
        {action ? <div className="empty__action">{action}</div> : null}
        {!action && actionLabel ? (
          <div className="empty__action">
            <Button type="primary" onClick={onAction}>
              {actionLabel}
            </Button>
          </div>
        ) : null}
      </Empty>
    </div>
  )
}
