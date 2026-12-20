/**
 * 部署更新后的「旧分包 404」兜底（纯逻辑，浏览器 / Node 测试共用）。
 *
 * 背景：每次发布都会生成新的带 hash 懒加载分包（如 pdf-*.js、pdfOcr-*.js），
 * 旧部署的分包会随旧版本一起下线。如果用户一直开着旧标签页，旧主包里记录的懒加载
 * 分包地址就会 404，表现为「Failed to fetch dynamically imported module」。
 * 解决：检测到动态 import 失败时，自动刷新页面一次（拿最新 index.html 与新分包），
 * 刷新后在页面上提示「应用已更新，请重新选择文件」；短时间内只自动刷新一次，避免循环。
 */

export const STALE_CHUNK_RELOAD_KEY = 'dsh:stale-chunk-reload-at'
export const STALE_CHUNK_NOTICE_KEY = 'dsh:stale-chunk-reloaded'
export const STALE_CHUNK_RELOAD_COOLDOWN_MS = 30000

/** 是否属于「动态模块加载失败」（部署更新导致分包 404 / 网络中断） */
export function isDynamicImportFailure(error) {
  const message = String(
    (error && (error.message || error.reason || error)) || ''
  )
  return /dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError|Loading chunk \S+ failed|Failed to fetch|fetch for module/i.test(
    message
  )
}

/** 冷却期内不重复自动刷新（避免新版本本身有问题时死循环） */
export function shouldReloadForStaleChunk(storage, now) {
  const at = now === undefined ? Date.now() : Number(now)
  try {
    const last = Number((storage && storage.getItem(STALE_CHUNK_RELOAD_KEY)) || 0)
    if (!last) return true
    return !(Number.isFinite(last) && at - last < STALE_CHUNK_RELOAD_COOLDOWN_MS)
  } catch (error) {
    return false
  }
}

/** 记录本次自动刷新，并留下「请重新选择文件」提示标记 */
export function markStaleChunkReload(storage, now) {
  const at = now === undefined ? Date.now() : Number(now)
  try {
    storage.setItem(STALE_CHUNK_RELOAD_KEY, String(at))
    storage.setItem(STALE_CHUNK_NOTICE_KEY, '1')
  } catch (error) {
    /* 存储不可用时忽略 */
  }
}

/**
 * 尝试自动刷新一次页面。
 * @returns {boolean} 是否已触发刷新
 */
export function reloadOnceForStaleChunk(win) {
  const target = typeof win !== 'undefined' ? win : typeof window !== 'undefined' ? window : null
  if (!target || !target.location || typeof target.location.reload !== 'function') return false
  try {
    const storage = target.sessionStorage
    if (!shouldReloadForStaleChunk(storage)) return false
    markStaleChunkReload(storage)
    target.location.reload()
    return true
  } catch (error) {
    return false
  }
}

/** 页面加载后读取并清除「刚自动刷新过」提示标记 */
export function consumeStaleChunkNotice(storage) {
  try {
    if (storage && storage.getItem(STALE_CHUNK_NOTICE_KEY) === '1') {
      storage.removeItem(STALE_CHUNK_NOTICE_KEY)
      return true
    }
  } catch (error) {
    /* 忽略 */
  }
  return false
}

/** 动态 import 失败时统一兜底：触发一次自动刷新，并返回带说明的错误（刷新未触发时提示手动刷新） */
export function handleDynamicImportFailure(error, win) {
  if (!isDynamicImportFailure(error)) return error
  const target = typeof win !== 'undefined' ? win : typeof window !== 'undefined' ? window : null
  const reloaded = reloadOnceForStaleChunk(target)
  const detail = (error && error.message) || String(error)
  const wrapped = new Error(
    (reloaded ? '应用已更新，正在自动刷新页面；刷新后请重新选择文件上传（' : '应用已更新，当前页面引用的旧版文件已下线；请刷新页面后重新选择文件上传（') +
      detail +
      '）'
  )
  wrapped.code = 'STALE_CHUNK_REFRESH_REQUIRED'
  wrapped.cause = error
  return wrapped
}
