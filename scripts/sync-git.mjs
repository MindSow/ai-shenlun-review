#!/usr/bin/env node
/**
 * 云端运行时目录 ↔ Git 完整仓库工作区 的同步脚本。
 *
 * 长期布局（平台按「工作区目录」打包源码，解压总量上限 4 MiB）：
 *   - Git 完整仓库工作区（默认 C:/github-export/ai-shenlun-review，可用 --repo 指定）：
 *       运行时代码 + 开发资料（scripts/rubric/__tests__、scripts/rubric/samples、docs、HANDOFF.md 等）。
 *       测试在完整仓库目录里跑（pnpm test / node --test）。
 *   - 云端运行时目录（默认本脚本所在工作区，如 C:/dshws）：
 *       只含运行时代码，不含测试/样例/文档，平台打包体积小。
 *
 * 用法：
 *   node scripts/sync-git.mjs push
 *       把云端工作区的运行时文件同步进 Git 完整仓库（保留仓库里的测试/样例/文档）。
 *   node scripts/sync-git.mjs pull
 *       把 Git 仓库的运行时文件同步回云端工作区，并删除工作区里的开发资料。
 *   node scripts/sync-git.mjs stage --src <完整仓库> --dest <输出目录>
 *       生成只含运行时代码的目录（CI 打包/平台上传用；会清空输出目录）。
 *
 * 选项：--workspace <dir>  --repo <dir>
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RUNTIME_ROOTS, RUNTIME_ROOT_FILES, SKIP_WALK, toPosix, isDevPath, isRuntimePath, walkFiles, runtimeFiles } from './runtime-files.mjs'

const SCRIPT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_REPO = 'C:/github-export/ai-shenlun-review'
const DEFAULT_WORKSPACE = SCRIPT_ROOT

function copyIfChanged(srcRoot, dstRoot, rel) {
  const from = path.join(srcRoot, rel)
  const to = path.join(dstRoot, rel)
  fs.mkdirSync(path.dirname(to), { recursive: true })
  const a = fs.readFileSync(from)
  if (fs.existsSync(to)) {
    try {
      if (Buffer.compare(a, fs.readFileSync(to)) === 0) return false
    } catch {
      /* ignore */
    }
  }
  fs.writeFileSync(to, a)
  return true
}

function pruneEmptyDirs(rootDir, relDir) {
  const full = path.join(rootDir, relDir)
  if (!fs.existsSync(full)) return
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (!entry.isDirectory() || SKIP_WALK.has(entry.name)) continue
    pruneEmptyDirs(rootDir, path.join(relDir, entry.name))
  }
  if (fs.readdirSync(full).length === 0) fs.rmdirSync(full)
}

function removeFile(rootDir, rel) {
  const full = path.join(rootDir, rel)
  if (fs.existsSync(full)) {
    fs.rmSync(full, { force: true })
    return true
  }
  return false
}

function syncRuntime(srcRoot, dstRoot, mode) {
  const want = new Set(runtimeFiles(srcRoot))
  let copied = 0
  let removed = 0
  for (const rel of want) if (copyIfChanged(srcRoot, dstRoot, rel)) copied += 1

  if (mode === 'mirror') {
    // pull/stage：目标只保留运行时文件（删除目标里的开发资料和已不存在的运行时文件）
    for (const rel of walkFiles(dstRoot)) {
      if (!want.has(rel)) if (removeFile(dstRoot, rel)) removed += 1
    }
    for (const root of RUNTIME_ROOTS) pruneEmptyDirs(dstRoot, root)
  } else {
    // push：只清理目标里「曾经是运行时文件但现在已删除」的文件；保留开发资料
    for (const rel of walkFiles(dstRoot)) {
      if (isRuntimePath(rel) && !want.has(rel)) if (removeFile(dstRoot, rel)) removed += 1
    }
    for (const root of RUNTIME_ROOTS) pruneEmptyDirs(dstRoot, root)
  }
  return { files: want.size, copied, removed }
}

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--repo' || a === '--workspace' || a === '--src' || a === '--dest') {
      args[a.slice(2)] = argv[i + 1]
      i += 1
    } else if (a.startsWith('--')) {
      args[a.slice(2)] = true
    } else {
      args._.push(a)
    }
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const cmd = args._[0]
const workspace = path.resolve(args.workspace || DEFAULT_WORKSPACE)
const repo = path.resolve(args.repo || process.env.SHENLUN_GIT_REPO || DEFAULT_REPO)

function assertDir(dir, label) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.error(`[sync-git] ${label} 目录不存在：${dir}`)
    process.exit(1)
  }
}

if (cmd === 'push') {
  assertDir(workspace, '云端工作区')
  assertDir(repo, 'Git 仓库')
  const r = syncRuntime(workspace, repo, 'push')
  console.log(`[sync-git] push 运行时文件 ${r.files} 个（更新 ${r.copied}，删除 ${r.removed}）→ ${repo}`)
} else if (cmd === 'pull') {
  assertDir(repo, 'Git 仓库')
  fs.mkdirSync(workspace, { recursive: true })
  const r = syncRuntime(repo, workspace, 'mirror')
  console.log(`[sync-git] pull 运行时文件 ${r.files} 个（更新 ${r.copied}，删除 ${r.removed}）→ ${workspace}`)
} else if (cmd === 'stage') {
  if (!args.src || !args.dest) {
    console.error('[sync-git] stage 需要 --src <完整仓库目录> --dest <输出目录>')
    process.exit(1)
  }
  const src = path.resolve(args.src)
  const dest = path.resolve(args.dest)
  assertDir(src, '源目录')
  if (dest === src || src.startsWith(dest + path.sep)) {
    console.error('[sync-git] --dest 不能等于或包含 --src')
    process.exit(1)
  }
  fs.rmSync(dest, { recursive: true, force: true })
  fs.mkdirSync(dest, { recursive: true })
  const r = syncRuntime(src, dest, 'mirror')
  console.log(`[sync-git] stage 运行时文件 ${r.files} 个（写入新目录）→ ${dest}`)
} else {
  console.error('用法：node scripts/sync-git.mjs <push|pull|stage> [--workspace <dir>] [--repo <dir>] [--src <dir> --dest <dir>]')
  process.exit(1)
}
