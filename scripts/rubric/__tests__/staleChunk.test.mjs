import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { pageText } from './_helpers/source.mjs'
import {
  STALE_CHUNK_NOTICE_KEY,
  STALE_CHUNK_RELOAD_COOLDOWN_MS,
  STALE_CHUNK_RELOAD_KEY,
  consumeStaleChunkNotice,
  handleDynamicImportFailure,
  isDynamicImportFailure,
  markStaleChunkReload,
  reloadOnceForStaleChunk,
  shouldReloadForStaleChunk
} from '../../../src/lib/staleChunk.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function memoryStorage() {
  const map = {}
  return {
    getItem: (k) => (k in map ? map[k] : null),
    setItem: (k, v) => {
      map[k] = String(v)
    },
    removeItem: (k) => {
      delete map[k]
    }
  }
}

function fakeWindow(storage) {
  let reloads = 0
  return {
    sessionStorage: storage,
    location: {
      reload: () => {
        reloads += 1
      }
    },
    get reloads() {
      return reloads
    }
  }
}

test('isDynamicImportFailure：识别部署更新导致的「动态模块加载失败」与旧分包 404', () => {
  assert.equal(
    isDynamicImportFailure(
      new TypeError(
        'Failed to fetch dynamically imported module: https://pre-x.cloudbase.xiaoe-ai.com/assets/pdf-FAYh_lyM.js'
      )
    ),
    true
  )
  assert.equal(isDynamicImportFailure(new Error('Importing a module script failed.')), true)
  assert.equal(isDynamicImportFailure(new Error('error loading dynamically imported module')), true)
  assert.equal(isDynamicImportFailure(new Error('Loading chunk 12 failed.')), true)
  assert.equal(isDynamicImportFailure(new Error('PDF 读取失败（文件可能损坏或加密）')), false)
  assert.equal(isDynamicImportFailure(null), false)
  assert.equal(isDynamicImportFailure(undefined), false)
})

test('reloadOnceForStaleChunk：首次失败自动刷新一次，并留下刷新提示标记', () => {
  const storage = memoryStorage()
  const win = fakeWindow(storage)
  assert.equal(reloadOnceForStaleChunk(win), true)
  assert.equal(win.reloads, 1)
  assert.equal(storage.getItem(STALE_CHUNK_NOTICE_KEY), '1')
  assert.ok(Number(storage.getItem(STALE_CHUNK_RELOAD_KEY)) > 0)
  assert.equal(consumeStaleChunkNotice(storage), true, '刷新后应能消费提示标记')
  assert.equal(consumeStaleChunkNotice(storage), false, '提示只消费一次')

  // 冷却期内不重复刷新，避免死循环
  assert.equal(reloadOnceForStaleChunk(win), false)
  assert.equal(win.reloads, 1)
  assert.equal(
    shouldReloadForStaleChunk(storage, Number(storage.getItem(STALE_CHUNK_RELOAD_KEY)) + STALE_CHUNK_RELOAD_COOLDOWN_MS + 1),
    true,
    '冷却期过后允许再次刷新（例如很久以后再次更新）'
  )
})

test('handleDynamicImportFailure：触发刷新时抛出说明错误（不再显示模糊的 Failed to fetch）', () => {
  const storage = memoryStorage()
  const win = fakeWindow(storage)
  const wrapped = handleDynamicImportFailure(new Error('Failed to fetch dynamically imported module: x'), win)
  assert.equal(win.reloads, 1)
  assert.equal(wrapped.code, 'STALE_CHUNK_REFRESH_REQUIRED')
  assert.match(wrapped.message, /应用已更新/)
  assert.match(wrapped.message, /正在自动刷新页面/)

  // 冷却期内不刷新：返回带说明的错误提示用户手动刷新
  const wrapped2 = handleDynamicImportFailure(new Error('Failed to fetch dynamically imported module: x'), win)
  assert.equal(win.reloads, 1, '冷却期内不能刷新')
  assert.equal(wrapped2.code, 'STALE_CHUNK_REFRESH_REQUIRED')
  assert.match(wrapped2.message, /请刷新页面/)

  // 不是动态加载失败：原样返回，不刷新
  const storage2 = memoryStorage()
  const win2 = fakeWindow(storage2)
  const other = new Error('不是动态加载问题')
  assert.equal(handleDynamicImportFailure(other, win2), other)
  assert.equal(win2.reloads, 0)
})

test('接线：main.jsx 监听 vite:preloadError；pdfjs / tesseract / OCR 动态加载失败均走自动刷新兜底', () => {
  const main = readFileSync(path.join(ROOT, 'src', 'main.jsx'), 'utf8')
  assert.match(main, /vite:preloadError/)
  assert.match(main, /reloadOnceForStaleChunk\(window\)/)

  const paper = readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperDocImport.js'), 'utf8')
  assert.match(paper, /handleDynamicImportFailure\(error\)/, 'pdfjs 动态加载失败应兜底刷新')
  assert.match(paper, /pdfjsPromise = null/, '失败后应清空缓存以便重试')

  const ocr = readFileSync(path.join(ROOT, 'src', 'features', 'imaging', 'pdfOcr.js'), 'utf8')
  assert.ok(!/tesseract/.test(ocr), 'pdfOcr 已改为云端 OCR，不再动态加载浏览器 tesseract')
  assert.match(ocr, /import \{ loadPdfJs/, 'PDF 渲染沿用带动态加载兜底的 pdfjs')

  const panel = pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(panel, /consumeStaleChunkNotice\(window\.sessionStorage\)/, '自动刷新后应提示重新选择文件')
  assert.match(panel, /应用刚刚更新过，页面已自动刷新/)
  assert.match(panel, /isDynamicImportFailure\(error\)/)
  assert.match(panel, /handleDynamicImportFailure\(error\)/, 'OCR 动态加载失败应走统一兜底')
})
