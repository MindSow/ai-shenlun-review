/**
 * 标题旁的说明提示（公共组件）。
 *
 * 规则口径：凡是「解释规则 / 流程 / 口径」的静态说明（不是操作结果、不是错误反馈、
 * 也不是空态提示），统一收进相关标题后面的蓝色圆形 info 图标，鼠标悬浮或键盘聚焦时
 * 用 antd Popover 展示；内容区不再放整块 Alert 或大段说明段落。
 *
 * 用法：
 *   <Card title={<span>标题<InfoTip title="说明标题">说明正文</InfoTip></span>} />
 *   <Typography.Title level={4}>标题<InfoTip title="说明标题" content="说明正文" /></Typography.Title>
 */
import { Popover } from 'antd'
import { InfoCircleFilled } from '@ant-design/icons'

export default function InfoTip({
  title = '说明',
  children,
  content,
  placement = 'bottomLeft',
  maxWidth = 520,
  className = '',
  style
}) {
  const body = children !== undefined ? children : content
  if (body === undefined || body === null || body === '') return null
  return (
    <Popover
      trigger="hover"
      placement={placement}
      title={title}
      content={
        <div className="app-header__tip-text" style={{ maxWidth }}>
          {body}
        </div>
      }
    >
      <InfoCircleFilled
        className={className ? `info-tip ${className}` : 'info-tip'}
        role="img"
        aria-label={title}
        tabIndex={0}
        style={Object.assign(
          { color: '#1677ff', fontSize: 15, cursor: 'help', marginLeft: 6, verticalAlign: 'middle' },
          style || {}
        )}
      />
    </Popover>
  )
}
