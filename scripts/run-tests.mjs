#!/usr/bin/env node
/**
 * 测试入口：显式列出 scripts/rubric/__tests__/*.test.mjs（Node 24 下不支持直接传目录）。
 *
 * - 在 Git 完整仓库里（含 scripts/rubric/__tests__）直接运行；
 * - 云端运行时工作区不含测试文件，会自动到本地完整仓库执行
 *   （取 --repo、环境变量 SHENLUN_GIT_REPO 或默认 C:/github-export/ai-shenlun-review）。
 *
 * 用法：node scripts/run-tests.mjs [文件名前缀过滤...] [--repo <完整仓库>]
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 本机 node 可能是 Electron 桌面端的 node shim（process.execPath 为桌面 exe）；
// 所有子进程必须带 ELECTRON_RUN_AS_NODE=1 才会以 Node 模式运行，否则会拉起 GUI 失败。
process.env.ELECTRON_RUN_AS_NODE = '1'

const WORKSPACE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
let explicitRepo = process.env.SHENLUN_GIT_REPO || ''
const repoIdx = args.indexOf('--repo')
if (repoIdx >= 0) {
  explicitRepo = args[repoIdx + 1] || ''
  args.splice(repoIdx, 2)
}
const filters = args.filter((a) => !a.startsWith('-'))

function hasTests(root) {
  return fs.existsSync(path.join(root, 'scripts', 'rubric', '__tests__'))
}
const candidates = [WORKSPACE_ROOT, explicitRepo, 'C:/github-export/ai-shenlun-review'].filter(Boolean)
const root = candidates.find(hasTests)
if (!root) {
  console.error('[run-tests] 找不到测试目录 scripts/rubric/__tests__：请在 Git 完整仓库运行，或设置 SHENLUN_GIT_REPO')
  process.exit(1)
}
// 云端工作区里没有测试：先把工作区最新运行时代码同步进 Git 完整仓库，再在仓库里跑测试，
// 这样在对话里改工作区代码后直接 `pnpm test` 测的就是最新代码（同步只动仓库工作树，不改测试/文档）。
if (root !== WORKSPACE_ROOT) {
  const syncer = path.join(WORKSPACE_ROOT, 'scripts', 'sync-git.mjs')
  if (fs.existsSync(syncer)) {
    const sync = spawnSync(process.execPath, [syncer, 'push', '--workspace', WORKSPACE_ROOT, '--repo', root], { stdio: 'inherit' })
    if (sync.status !== 0) process.exit(sync.status === null ? 1 : sync.status)
  }
}
let files = fs.readdirSync(path.join(root, 'scripts', 'rubric', '__tests__')).filter((f) => f.endsWith('.test.mjs')).sort()
if (filters.length) files = files.filter((f) => filters.some((k) => f.startsWith(k)))
if (!files.length) {
  console.error('[run-tests] 没有匹配的测试文件：' + filters.join(','))
  process.exit(1)
}
// 本机 node 可能是 Electron 桌面端的 node shim（process.execPath 为桌面 exe）；
// 子进程必须显式带 ELECTRON_RUN_AS_NODE=1 才会以 Node 模式运行，否则会拉起 GUI 失败。
const result = spawnSync(process.execPath, ['--test', ...files.map((f) => path.join(root, 'scripts', 'rubric', '__tests__', f))], {
  cwd: root,
  stdio: 'inherit',
  env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' })
})
process.exit(result.status === null ? 1 : result.status)
