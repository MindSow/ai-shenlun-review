/**
 * Ant Design 全局上下文：中文语言包 + 主题 token + App（message/modal/notification 容器）。
 * 反馈桥只在这一处绑定，页面通过 src/lib/uiFeedback.js 调用，确保主题与弹层一致。
 */
import { useEffect } from 'react'
import { App as AntdApp, ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { antdTheme } from '../theme.js'
import { setFeedbackBridge } from '../lib/uiFeedback.js'

function FeedbackBridge() {
  const app = AntdApp.useApp()
  useEffect(() => {
    setFeedbackBridge(app)
    return () => setFeedbackBridge(null)
  }, [app])
  return null
}

export default function AntdProvider({ children }) {
  return (
    <ConfigProvider locale={zhCN} theme={antdTheme}>
      <AntdApp>
        <FeedbackBridge />
        {children}
      </AntdApp>
    </ConfigProvider>
  )
}
