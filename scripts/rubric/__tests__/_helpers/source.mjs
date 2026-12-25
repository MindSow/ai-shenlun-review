/**
 * 测试读源码的助手（批次 0 引入）：
 * - read(rel)       读文件 + 非空守卫（避免否定断言对空串恒真，静默通过）
 * - bundle(...files) 多文件拼接（替代手写 `a + '\n' + b`）
 * - tree(dir)       递归读目录内所有 .js 拼接（用于拆分后的子目录）
 * - fnSource(name, dirs) 按函数名找到所在文件并返回该函数文本（找不到就抛错）
 * - purgeRequireCache(rootDir) 清掉 rootDir 下的 require 缓存（替代手写 5 个路径）
 *
 * 这些函数都相对 ROOT（仓库根 = scripts/rubric/__tests__/../../..）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const require = createRequire(import.meta.url)

/** 读文件；文本为空或过短（< 50 字符）直接抛错，避免「对空串恒真」的否定断言静默通过 */
export function read(rel) {
  const full = path.join(ROOT, rel)
  const text = fs.readFileSync(full, 'utf8')
  if (text.length < 50) throw new Error('[source] 断言目标为空/过短：' + rel)
  return text
}

/** 多文件拼接（每个文件以换行分隔）；任一文件为空直接抛错 */
export function bundle(files) {
  const list = Array.isArray(files) ? files : [files]
  const parts = []
  for (const rel of list) {
    const full = path.join(ROOT, rel)
    if (!fs.existsSync(full)) continue
    const text = fs.readFileSync(full, 'utf8')
    if (text.length < 50) throw new Error('[source] 断言目标为空/过短：' + rel)
    parts.push(text)
  }
  if (!parts.length) throw new Error('[source] bundle 未找到任一文件：' + list.join(','))
  return parts.join('\n')
}

/** 递归读目录内所有 .js 拼接（目录不存在返回空串并由调用方断言） */
export function tree(dirRel, exts = ['.js', '.jsx', '.mjs']) {
  const dir = path.join(ROOT, dirRel)
  if (!fs.existsSync(dir)) return ''
  const out = []
  const visit = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name)
      if (e.isDirectory()) {
        if (e.name === 'node_modules') continue
        visit(full)
      } else if (e.isFile() && exts.some((x) => e.name.endsWith(x))) {
        out.push(fs.readFileSync(full, 'utf8'))
      }
    }
  }
  visit(dir)
  return out.join('\n')
}

/** 在候选目录里定位函数并返回其文本（按 { 配平找函数体）；找不到抛错（而不是返回空串） */
export function fnSource(name, dirs) {
  const list = Array.isArray(dirs) ? dirs : [dirs]
  const files = []
  for (const dirRel of list) {
    const dir = path.join(ROOT, dirRel)
    if (!fs.existsSync(dir)) continue
    if (fs.statSync(dir).isFile()) {
      // 允许直接传文件路径
      files.push(dir)
      continue
    }
    const visit = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name)
        if (e.isDirectory()) visit(full)
        else if (e.isFile() && /\.(js|jsx|mjs)$/.test(e.name)) files.push(full)
      }
    }
    visit(dir)
  }
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    const idx = lines.findIndex((l) => new RegExp('^(?:export\\s+)?(?:async\\s+)?function\\s+' + name + '\\b').test(l))
    if (idx < 0) continue
    let depth = 0
    let seen = false
    let end = lines.length
    for (let i = idx; i < lines.length; i += 1) {
      const t = lines[i]
      const opens = (t.match(/{/g) || []).length
      const closes = (t.match(/}/g) || []).length
      if (opens > 0) seen = true
      depth += opens - closes
      if (seen && depth <= 0) {
        end = i + 1
        break
      }
    }
    return lines.slice(idx, end).join('\n')
  }
  throw new Error('[source] 找不到函数：' + name + '（目录：' + list.join(',') + '）')
}

/** 清掉 rootDir（相对仓库根）下所有 require 缓存，避免子文件 require 到旧 kernel */
export function purgeRequireCache(rootRel) {
  const abs = path.join(ROOT, rootRel)
  const cache = require.cache
  for (const key of Object.keys(cache)) {
    if (key.startsWith(abs)) delete cache[key]
  }
}

/**
 * 页面/文件名 → 「该文件 + 同目录同名子目录（若有）」的拼接文本。
 *
 * 拆分后（如 src/pages/admin/AdminCleanPanel.jsx 拆到 src/pages/admin/cleanPanel/）：
 * 旧测试只读主文件会读不到搬走的函数/文案。用 pageText 代替 read(...) 即自动覆盖子目录，
 * 不要求调用方知道子目录叫什么（约定：子目录名 = 去掉 .jsx/.js 的文件名）。
 */
export function pageText(rel) {
  const full = path.join(ROOT, rel)
  const base = rel.replace(/\.(jsx|js|mjs)$/, '')
  const parts = []
  if (fs.existsSync(full)) parts.push(fs.readFileSync(full, 'utf8'))
  // 同名子目录（如 admin/AdminCleanPanel → admin/cleanPanel）—— 仅当存在时拼接
  const subDir = base
  if (fs.existsSync(path.join(ROOT, subDir))) parts.push(tree(subDir))
  // 也支持「小写去 Admin 前缀」约定：AdminCleanPanel → cleanPanel
  const shortName = path.basename(base).replace(/^Admin/, '')
  const shortDir = path.join(path.dirname(base), shortName)
  if (shortName && fs.existsSync(path.join(ROOT, shortDir))) parts.push(tree(shortDir))
  if (!parts.length) throw new Error('[source] pageText 未找到：' + rel)
  return parts.join('\n')
}
