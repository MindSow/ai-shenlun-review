/**
 * 运行时文件的判定与枚举（云端源码包口径）。
 *
 * 被两处共用：
 * - scripts/sync-git.mjs（stage/push/pull 时决定哪些文件进包）
 * - scripts/check-shape.mjs（包体预算：files ≤ 500、bytes ≤ 4 MiB）
 *
 * 规则：放行目录（functions/shared/src/scripts）+ 根文件白名单，排除开发资料
 * （docs、md、测试、samples、临时脚本、node_modules/dist/.git）。
 */
import fs from 'node:fs'
import path from 'node:path'

export const RUNTIME_ROOTS = ['functions', 'shared', 'src', 'scripts']
export const RUNTIME_ROOT_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'cloudbaserc.json',
  'cloudbase.app.json',
  'index.html',
  'vite.config.js'
]
export const SKIP_WALK = new Set(['node_modules', 'dist', '.git'])

export function toPosix(rel) {
  return rel.split(path.sep).join('/')
}

/** 开发资料：不进云端源码包（只存在于 Git 仓库 / 本地） */
export function isDevPath(rel) {
  const r = toPosix(rel)
  if (/\.md$/i.test(r)) return true
  if (r.startsWith('.github/') || r.startsWith('docs/')) return true
  if (r === '.gitignore' || r === '.gitattributes' || r === '.gitmodules') return true
  if (r.startsWith('node_modules/') || r.startsWith('dist/')) return true
  if (r.startsWith('scripts/rubric/__tests__/')) return true
  if (r.startsWith('scripts/rubric/samples/')) return true
  if (r.startsWith('scripts/_')) return true // 临时脚本（_*.mjs/cjs）
  if (r === 'scripts/check-shape.mjs') return true // 开发期形状检查工具，不进云端包
  return false
}

/** 运行时文件：放行目录 + 排除开发资料 */
export function isRuntimePath(rel) {
  const r = toPosix(rel)
  if (isDevPath(r)) return false
  if (RUNTIME_ROOT_FILES.includes(r)) return true
  return RUNTIME_ROOTS.some((root) => r === root || r.startsWith(root + '/'))
}

export function walkFiles(rootDir) {
  const out = []
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_WALK.has(entry.name)) continue
        visit(path.join(dir, entry.name))
      } else if (entry.isFile()) {
        const full = path.join(dir, entry.name)
        out.push(toPosix(path.relative(rootDir, full)))
      }
    }
  }
  visit(rootDir)
  return out
}

export function runtimeFiles(rootDir) {
  return walkFiles(rootDir).filter(isRuntimePath).sort()
}

/** 统计运行时包：文件数、总字节、最大文件 */
export function runtimePackageStats(rootDir) {
  const files = runtimeFiles(rootDir)
  let bytes = 0
  let maxBytes = 0
  let maxFile = ''
  for (const rel of files) {
    const size = fs.statSync(path.join(rootDir, rel)).size
    bytes += size
    if (size > maxBytes) {
      maxBytes = size
      maxFile = rel
    }
  }
  return { files, count: files.length, bytes, maxBytes, maxFile }
}
