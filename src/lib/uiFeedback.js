/**
 * Ant Design 反馈桥：把 App.useApp() 的 message / modal / notification 暴露成
 * 非 Hook 也能调用的函数（页面里的 async 流程、事件回调直接用）。
 *
 * 为什么不用 antd 的静态 message/Modal.confirm：静态方法拿不到 ConfigProvider
 * 的主题与语言上下文，而且平台 iframe 里 window.confirm 会被浏览器静默拦截。
 */

let bridge = null

export function setFeedbackBridge(next) {
  bridge = next || null
}

function fallbackMessage(type, content) {
  if (typeof console !== 'undefined' && console[type === 'error' ? 'error' : 'log']) {
    console[type === 'error' ? 'error' : 'log']('[ui] ' + (typeof content === 'string' ? content : ''))
  }
}

export function notifySuccess(content) {
  if (bridge && bridge.message) bridge.message.success(content)
  else fallbackMessage('info', content)
}

export function notifyError(content) {
  if (bridge && bridge.message) bridge.message.error(content)
  else fallbackMessage('error', content)
}

export function notifyInfo(content) {
  if (bridge && bridge.message) bridge.message.info(content)
  else fallbackMessage('info', content)
}

export function notifyWarning(content) {
  if (bridge && bridge.message) bridge.message.warning(content)
  else fallbackMessage('info', content)
}

/**
 * 应用内确认框（渲染在 React 树内，不用 window.confirm；iframe 下也能工作）。
 * @returns {Promise<boolean>} 用户确认才 resolve(true)
 */
export function confirmAction(options) {
  const opts = options || {}
  if (!bridge || !bridge.modal) return Promise.resolve(false)
  return new Promise(function (resolve) {
    bridge.modal.confirm({
      title: opts.title || '请确认',
      content: opts.content || '',
      okText: opts.okText || '确定',
      cancelText: opts.cancelText || '取消',
      okButtonProps: opts.danger ? { danger: true } : undefined,
      centered: true,
      onOk: function () {
        resolve(true)
        if (typeof opts.onOk === 'function') opts.onOk()
      },
      onCancel: function () {
        resolve(false)
      }
    })
  })
}
