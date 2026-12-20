import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  NAV_ORDER_STORAGE_PREFIX,
  applyNavOrder,
  clearStoredOrder,
  isCustomOrder,
  navOrderStorageKey,
  normalizeOrder,
  readStoredOrder,
  reorderHashes,
  writeStoredOrder
} from '../../../src/lib/navOrder.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}
const SHELL = read('src/components/AppShell.jsx')
const CSS = read('src/antd.css')

const DEFAULTS = ['#/a', '#/b', '#/c', '#/d']

test('normalizeOrder：过滤未知/重复项并按默认顺序补齐缺失项', () => {
  assert.deepEqual(normalizeOrder(['#/c', '#/x', '#/c', '#/a'], DEFAULTS), ['#/c', '#/a', '#/b', '#/d'])
  assert.deepEqual(normalizeOrder([], DEFAULTS), DEFAULTS)
  assert.deepEqual(normalizeOrder(null, DEFAULTS), DEFAULTS)
  assert.deepEqual(normalizeOrder('#/d,#/b', DEFAULTS), ['#/d', '#/b', '#/a', '#/c'], '支持逗号字符串')
  assert.deepEqual(normalizeOrder(['#/z'], DEFAULTS), DEFAULTS)
})

test('reorderHashes：把 from 移到 to 所在位置，其余保持相对顺序', () => {
  assert.deepEqual(reorderHashes(DEFAULTS, '#/d', '#/b', DEFAULTS), ['#/a', '#/d', '#/b', '#/c'])
  assert.deepEqual(reorderHashes(DEFAULTS, '#/a', '#/c', DEFAULTS), ['#/b', '#/c', '#/a', '#/d'])
  assert.deepEqual(reorderHashes(DEFAULTS, '#/b', '#/a', DEFAULTS), ['#/b', '#/a', '#/c', '#/d'])
  assert.deepEqual(reorderHashes(DEFAULTS, '#/b', '#/b', DEFAULTS), DEFAULTS, '相同项不变')
  assert.deepEqual(reorderHashes(DEFAULTS, '#/x', '#/a', DEFAULTS), DEFAULTS, '未知项不变')
  assert.deepEqual(reorderHashes(DEFAULTS, '', '#/a', DEFAULTS), DEFAULTS)
  assert.deepEqual(reorderHashes(['#/c', '#/a'], '#/a', '#/c', DEFAULTS), ['#/a', '#/c', '#/b', '#/d'], '基于归一后的顺序重排')
})

test('applyNavOrder 与 isCustomOrder：按保存顺序重排菜单项，新增项自动补齐', () => {
  const items = DEFAULTS.map((hash) => ({ hash: hash, label: hash.slice(2) }))
  const ordered = applyNavOrder(items, ['#/b', '#/a'])
  assert.deepEqual(ordered.map((item) => item.hash), ['#/b', '#/a', '#/c', '#/d'])
  assert.equal(isCustomOrder(['#/b', '#/a'], DEFAULTS), true)
  assert.equal(isCustomOrder(DEFAULTS, DEFAULTS), false)
  assert.equal(isCustomOrder(['#/a', '#/b', '#/c', '#/d', '#/new'], DEFAULTS), false, '多出的未知项忽略后等价默认')

  const itemsWithNew = items.concat([{ hash: '#/new', label: 'new' }])
  const saved = applyNavOrder(itemsWithNew, ['#/new', '#/a', '#/b', '#/c', '#/d'])
  assert.equal(saved[0].hash, '#/new')
  assert.deepEqual(applyNavOrder(itemsWithNew, ['#/b', '#/a', '#/c', '#/d']).map((i) => i.hash), [
    '#/b', '#/a', '#/c', '#/d', '#/new'
  ], '旧保存顺序里没有的新菜单按默认顺序追加在末尾')
})

function makeMemoryStorage() {
  const map = {}
  return {
    getItem: (key) => (Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null),
    setItem: (key, value) => { map[key] = String(value) },
    removeItem: (key) => { delete map[key] },
    _map: map
  }
}

test('本地存储读写：按角色隔离 key，损坏数据回退默认，可清除恢复', () => {
  const storage = makeMemoryStorage()
  assert.equal(navOrderStorageKey('admin'), NAV_ORDER_STORAGE_PREFIX + 'admin')
  assert.deepEqual(readStoredOrder('admin', DEFAULTS, storage), DEFAULTS)

  const next = ['#/d', '#/a', '#/b', '#/c']
  assert.equal(writeStoredOrder('admin', next, storage), true)
  assert.deepEqual(readStoredOrder('admin', DEFAULTS, storage), next)
  assert.deepEqual(readStoredOrder('teacher', DEFAULTS, storage), DEFAULTS, '不同角色互不影响')

  storage.setItem(navOrderStorageKey('admin'), '{bad json')
  assert.deepEqual(readStoredOrder('admin', DEFAULTS, storage), DEFAULTS, '损坏 JSON 回退默认')

  storage.setItem(navOrderStorageKey('admin'), JSON.stringify(['#/zzz', '#/c']))
  assert.deepEqual(readStoredOrder('admin', DEFAULTS, storage), ['#/c', '#/a', '#/b', '#/d'], '旧顺序中的未知项被过滤并补齐')

  assert.equal(clearStoredOrder('admin', storage), true)
  assert.deepEqual(readStoredOrder('admin', DEFAULTS, storage), DEFAULTS)

  const broken = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') }, removeItem() { throw new Error('denied') } }
  assert.deepEqual(readStoredOrder('admin', DEFAULTS, broken), DEFAULTS, '读取异常不抛出')
  assert.equal(writeStoredOrder('admin', next, broken), false, '写入异常静默降级')
  assert.equal(clearStoredOrder('admin', broken), false)
  assert.deepEqual(readStoredOrder('admin', DEFAULTS, null), DEFAULTS, '无存储时返回默认')
})

test('AppShell 接线：侧栏菜单支持拖拽排序并持久化，只影响顺序不影响路由权限', () => {
  assert.match(SHELL, /import \{[\s\S]{0,160}applyNavOrder,[\s\S]{0,160}readStoredOrder,[\s\S]{0,160}writeStoredOrder[\s\S]{0,80}\} from '\.\.\/lib\/navOrder\.js'/)
  assert.match(SHELL, /HolderOutlined/)
  assert.match(SHELL, /const orderedItems = useMemo\(\(\) => applyNavOrder\(items, navOrder\), \[items, navOrder\]\)/)
  assert.match(SHELL, /setNavOrder\(readStoredOrder\(role, defaultHashes\)\)/, '按角色读取已保存顺序')
  assert.match(SHELL, /const orderedItems = useMemo/, '菜单项按保存顺序重排')
  assert.match(SHELL, /selectedKey = useMemo\(\(\) => \{[\s\S]{0,240}orderedItems\[i\]\.hash/, '高亮按排序后的菜单定位')
  assert.match(SHELL, /dragEnabled = !collapsed/, '侧栏收起时禁用拖拽')
  assert.match(SHELL, /draggable=\{dragEnabled\}/, '菜单项可拖拽')
  assert.match(SHELL, /onDragStart=\{\(event\) => handleDragStart\(event, item\.hash\)\}/)
  assert.match(SHELL, /onDragOver=\{\(event\) => handleDragOver\(event, item\.hash\)\}/)
  assert.match(SHELL, /onDrop=\{\(event\) => handleDrop\(event, item\.hash\)\}/)
  assert.match(SHELL, /onDragEnd=\{handleDragEnd\}/)
  assert.match(SHELL, /reorderHashes\(navOrder, from, targetHash, defaultHashes\)/, '落点重排')
  assert.match(SHELL, /writeStoredOrder\(role, next\)/, '拖拽后保存顺序')
  assert.match(SHELL, /dataTransfer\.setData\('text\/plain', hash\)/, '拖拽携带菜单 hash')
  assert.match(SHELL, /suppressClickUntil = Date\.now\(\) \+ 220/, '松手后短暂拦截 click，避免拖拽误跳转')
  assert.match(SHELL, /Date\.now\(\) < dragMetaRef\.current\.suppressClickUntil/, 'go() 尊重拖拽抑制窗口')
  assert.match(SHELL, /app-nav-item--dragging/, '拖拽中样式')
  assert.match(SHELL, /app-nav-item--over/, '拖到目标上方样式')
  assert.match(SHELL, /重置菜单顺序/, '自定义顺序后可一键恢复默认')
  assert.match(SHELL, /clearStoredOrder\(role\)/)
  assert.match(SHELL, /拖拽菜单项可调整顺序/, '侧栏底部提示可拖拽')
  assert.ok(!/localStorage\./.test(SHELL), '组件不直接访问 localStorage，统一走 navOrder 工具')
  assert.ok(!/<(input|select|textarea)\b/.test(SHELL), '外壳只用 antd 组件')

  assert.match(CSS, /\.app-nav-label\s*\{[\s\S]{0,200}cursor: grab/, '菜单项显示可抓取光标')
  assert.match(CSS, /\.app-nav-handle/, '悬停拖拽手柄样式')
  assert.match(CSS, /\.app-nav-item--dragging\s*\{\s*opacity: 0\.45/, '拖拽项半透明')
  assert.match(CSS, /\.app-nav-item--over\s*\{\s*box-shadow: inset 0 2px 0 0 #1677ff/, '目标项顶部落点线')
  assert.match(CSS, /\.app-sider__reset-order/, '重置按钮样式')
})
