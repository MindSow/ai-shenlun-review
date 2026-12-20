/**
 * 平台注入的官方员工登录 SDK 包装。
 *
 * 铁律：登录统一走平台注入的 ./sesapp.js 暴露的 window.ses，
 * 源码内不得自备 sesapp.js / cloudbase-config.json / 凭据。
 * ready() 已含票据剥离、换身份、会话恢复，应用不要自己再实现一遍。
 */

let cachedPromise = null

function getSes() {
  if (typeof window === 'undefined' || !window.ses) {
    const err = new Error('SES_SDK_MISSING')
    err.code = 'SES_SDK_MISSING'
    err.userMessage = '登录 SDK 未注入，请在平台内打开本应用'
    throw err
  }
  return window.ses
}

/**
 * 读取员工身份（带缓存）。失败不抛给调用方渲染崩溃，而是返回结构化状态。
 * @returns {Promise<{signedIn:boolean, uid?:string, name?:string, picture?:string,
 *   app?:object, auth?:object, login_error?:string, error?:string}>}
 */
export function getIdentity(force = false) {
  if (force) cachedPromise = null
  if (cachedPromise) return cachedPromise

  cachedPromise = (async () => {
    try {
      const ses = getSes()
      const me = await ses.identity.ready()
      return me || { signedIn: false }
    } catch (error) {
      cachedPromise = null
      return {
        signedIn: false,
        error: error.code || 'IDENTITY_FAILED',
        login_error: error.userMessage || error.message || '登录状态读取失败'
      }
    }
  })()

  return cachedPromise
}

/** 仅在用户点击里调用，不在加载时自动跳转 */
export function login() {
  const ses = getSes()
  if (ses.identity && typeof ses.identity.login === 'function') {
    return ses.identity.login()
  }
  throw new Error('SES_LOGIN_UNAVAILABLE')
}

