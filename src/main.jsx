import React from 'react'
import ReactDOM from 'react-dom/client'
import cloudbase from '@cloudbase/js-sdk'
import 'antd/dist/reset.css'
import App from './App.jsx'
import AntdProvider from './components/AntdProvider.jsx'
import './styles.css'
import './antd.css'
import { reloadOnceForStaleChunk } from './lib/staleChunk.js'

// 部署更新后，旧标签页里旧主包引用的懒加载分包（pdf-*.js / pdfOcr-*.js 等）随旧版本下线。
// Vite 在懒加载预取失败时派发 vite:preloadError：自动刷新一次页面拿最新版本；
// 冷却期内再次失败则交给业务代码报错，避免死循环刷新。
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    if (reloadOnceForStaleChunk(window)) {
      event.preventDefault()
    }
  })
}

// 平台登录约定：身份初始化前先把同源构建的官方 CloudBase JS SDK 挂到 window.cloudbase，
// 这样 ses.identity.ready() 会在同一次调用里一并建立数据面会话（me.app / ses.resources 可用）。
// 若只在调用云函数时才赋值，首次 ready() 拿不到 me.app，数据面能力会被误判为缺失。
if (typeof window !== 'undefined' && !window.cloudbase) {
  window.cloudbase = cloudbase
}

const container = document.getElementById('root')
if (!container) {
  throw new Error('缺少 #root 挂载点，检查 index.html')
}

ReactDOM.createRoot(container).render(
  <React.StrictMode>
    <AntdProvider>
      <App />
    </AntdProvider>
  </React.StrictMode>
)
