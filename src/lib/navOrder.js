/**
 * 侧边导航菜单拖拽排序 —— 纯逻辑（可单测，不依赖 React / DOM）。
 *
 * 设计：
 * - 默认顺序始终以 AppShell.NAV_ITEMS 为准（这里只存「角色 → hash 顺序」的覆盖值）；
 * - 顺序只影响展示，不影响路由与权限（越权仍由后端裁决）；
 * - 容错：存储里失效/重复/未知 hash 会被过滤，新增菜单自动按默认顺序追加；
 * - 存储按角色隔离（localStorage key 带角色），读取/写入失败均静默降级为默认顺序。
 */

export const NAV_ORDER_STORAGE_PREFIX = 'shenlun.navOrder.v1.'

export function navOrderStorageKey(role) {
  return NAV_ORDER_STORAGE_PREFIX + String(role || '')
}

/**
 * 把任意存储值归一成合法顺序：只保留 validHashes 中存在的 hash，去重，
 * 末尾按 defaultHashes 的顺序补齐缺失项。
 */
export function normalizeOrder(raw, defaultHashes) {
  const defaults = Array.isArray(defaultHashes)
    ? defaultHashes.filter((item) => typeof item === 'string' && item)
    : []
  const valid = {}
  defaults.forEach((hash) => {
    valid[hash] = true
  })
  let list = []
  if (Array.isArray(raw)) list = raw
  else if (typeof raw === 'string' && raw.trim()) {
    list = raw.split(',')
  }
  const out = []
  const seen = {}
  list.forEach((item) => {
    const hash = String(item || '').trim()
    if (!hash || !valid[hash] || seen[hash]) return
    seen[hash] = true
    out.push(hash)
  })
  defaults.forEach((hash) => {
    if (!seen[hash]) {
      seen[hash] = true
      out.push(hash)
    }
  })
  return out
}

/**
 * 拖拽重排：把 fromHash 移到 toHash 所在位置（目标项让位）。
 * 无效参数/相同项返回原顺序的拷贝（归一后）。
 */
export function reorderHashes(order, fromHash, toHash, defaultHashes) {
  const base = normalizeOrder(order, defaultHashes)
  const from = String(fromHash || '').trim()
  const to = String(toHash || '').trim()
  if (!from || !to || from === to) return base
  const fromIndex = base.indexOf(from)
  const toIndex = base.indexOf(to)
  if (fromIndex === -1 || toIndex === -1) return base
  const next = base.slice()
  next.splice(fromIndex, 1)
  // 向下拖：落在目标项之后；向上拖：落在目标项之前（与常见拖拽列表语义一致）
  const targetIndexAfterRemove = next.indexOf(to)
  if (targetIndexAfterRemove === -1) {
    next.push(from)
    return next
  }
  const insertAt = fromIndex < toIndex ? targetIndexAfterRemove + 1 : targetIndexAfterRemove
  next.splice(insertAt, 0, from)
  return next
}

/** 按顺序重排菜单项（items 里带 hash 字段）；未列出的项按原顺序追加。 */
export function applyNavOrder(items, order) {
  const list = Array.isArray(items) ? items.filter(Boolean) : []
  const defaults = list.map((item) => item.hash)
  const normalized = normalizeOrder(order, defaults)
  const byHash = {}
  list.forEach((item) => {
    byHash[item.hash] = item
  })
  return normalized.map((hash) => byHash[hash]).filter(Boolean)
}

/** 是否与默认顺序不同（用于决定是否显示「重置顺序」） */
export function isCustomOrder(order, defaultHashes) {
  const defaults = Array.isArray(defaultHashes) ? defaultHashes : []
  const normalized = normalizeOrder(order, defaults)
  if (normalized.length !== defaults.length) return false
  return normalized.some((hash, index) => hash !== defaults[index])
}

function defaultStorage() {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null
  } catch (error) {
    return null
  }
}

/** 读取已保存顺序（不存在/损坏都返回默认顺序，不抛错） */
export function readStoredOrder(role, defaultHashes, storage) {
  const store = storage === undefined ? defaultStorage() : storage
  if (!store) return normalizeOrder([], defaultHashes)
  try {
    const raw = store.getItem(navOrderStorageKey(role))
    if (!raw) return normalizeOrder([], defaultHashes)
    return normalizeOrder(JSON.parse(raw), defaultHashes)
  } catch (error) {
    return normalizeOrder([], defaultHashes)
  }
}

/** 保存顺序；失败返回 false（页面仍可用，只是刷新后不保留） */
export function writeStoredOrder(role, order, storage) {
  const store = storage === undefined ? defaultStorage() : storage
  if (!store) return false
  try {
    store.setItem(navOrderStorageKey(role), JSON.stringify(Array.isArray(order) ? order : []))
    return true
  } catch (error) {
    return false
  }
}

/** 清除自定义顺序（恢复默认） */
export function clearStoredOrder(role, storage) {
  const store = storage === undefined ? defaultStorage() : storage
  if (!store) return false
  try {
    store.removeItem(navOrderStorageKey(role))
    return true
  } catch (error) {
    return false
  }
}
