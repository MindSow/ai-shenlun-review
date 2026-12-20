/**
 * 统一错误条（Ant Design Alert）：必须把 ApiError 的 code 与 message 原样给到用户。
 * 铁律：catch 之后禁止假装成功，也禁止把写失败的未知结果当作已完成。
 *
 * 兼容两种调用：error={apiError}，或直接 code/message（App.jsx 启动页用法）。
 */
import { Alert, Button, Space, Typography } from 'antd'

function normalizeError(error, code, message) {
  const hasProps = Boolean(code || message)
  if (!error && !hasProps) return null
  if (typeof error === 'string' && !hasProps) {
    return { code: 'UNKNOWN_ERROR', message: error }
  }
  return {
    code: code || (error && (error.code || error.error)) || 'UNKNOWN_ERROR',
    message:
      message ||
      (error && (error.message || error.userMessage)) ||
      '请求失败，后端未返回原因'
  }
}

export default function ErrorBanner({
  error,
  code,
  message,
  title,
  onRetry,
  retryLabel,
  children
}) {
  const text = normalizeError(error, code, message)
  if (!text) return null

  return (
    <Alert
      className="error-banner"
      type="error"
      showIcon
      role="alert"
      message={title || '请求失败'}
      description={
        <Space direction="vertical" size={6} style={{ width: '100%' }}>
          <span style={{ whiteSpace: 'pre-line', lineHeight: 1.75 }}>
            <Typography.Text code>[{text.code}]</Typography.Text> {text.message}
          </span>
          {children}
          {onRetry ? (
            <Button size="small" onClick={onRetry}>
              {retryLabel || '重试'}
            </Button>
          ) : null}
        </Space>
      }
    />
  )
}
