#!/usr/bin/env node
/**
 * 形状检查（check-shape）：给「AI 写代码」用的轻量护栏。
 *
 * 口径（用户 2026-12-25 定稿）：
 * - **行数只报告不 fail**：按去注释/空行的代码行，分三档参考线
 *     A 编排层（functions/*\/actions/**、functions/*\/handlers/**）  ≤ 600
 *     B 纯逻辑层（shared/backend/**）                                ≤ 800，且单函数 ≤ 80
 *     C 前端（src/pages|components|features）                         ≤ 800，单组件 ≤ 500
 *   单函数代码行 ≤ 100 作为硬告警（仅提示）。
 * - 超过只标 ⚠，退出码 0；真正的 fail 只有「可机械判定且不该破」的规则（见下）。
 * - 包体预算（CloudBase 云应用 ≤ 500 文件 / ≤ 4 MiB）超了才 fail。
 *
 * 运行：node scripts/check-shape.mjs [--strict]   (--strict 时行数超线也 fail)
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimePackageStats } from './runtime-files.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STRICT = process.argv.includes('--strict')

const LIMITS = {
  backendService: 600, // A 编排层
  backendShared: 800, // B 纯逻辑层
  frontend: 800, // C 前端
  singleFunction: 100, // 单函数硬告警
  frontendComponent: 500
}

/** 豁免清单（写原因）：{ 路径前缀: 原因 } */
const EXEMPT = {
  'shared/backend/model/modelRegistry.js': '模型注册表 + 常量表，拆开反而要跨文件查表',
  'shared/model/modelRegistry.js': '模型注册表 + 常量表，拆开反而要跨文件查表',
  'shared/backend/report/gradeReport.js': '评分规则/模板拼装，纯逻辑 + 常量',
  'shared/backend/imaging/paperOrientation.js': '方向判定与旋转几何，纯算法',
  'shared/backend/imaging/paperAutoAssign.js': '题目归属与裁切规划，纯算法',
  'shared/backend/paper/docStandardize.js': '文档标准化（解析/归一化/输出）单文件实现，待批次 3 再拆'
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === '.git') continue
      walk(full, out)
    } else if (e.isFile() && /\.(js|jsx|mjs)$/.test(e.name)) {
      out.push(full)
    }
  }
  return out
}

/** 去掉注释与空行后的代码行数（与体检统计同口径） */
function codeStats(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
  let code = 0
  let inBlock = false
  for (const raw of lines) {
    const t = raw.trim()
    if (inBlock) {
      if (t.includes('*/')) inBlock = false
      continue
    }
    if (t === '') continue
    if (t.startsWith('//')) continue
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true
      continue
    }
    code += 1
  }
  return { total: lines.length, code }
}

function largestFunction(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
  // 只认「顶格」的 function 声明（JSX 组件内部缩进的 function 不当顶层分隔——否则会跨几百行）
  const starts = []
  lines.forEach((l, i) => {
    if (/^\S/.test(l) && /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/.test(l)) {
      const m = /function\s+([A-Za-z0-9_$]+)/.exec(l)
      starts.push({ i, name: m[1] })
    }
  })
  const stripComments = (i) => {
    const t = lines[i].trim()
    return !(t === '' || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*'))
  }
  let best = { name: '', code: 0 }
  for (let k = 0; k < starts.length; k += 1) {
    const start = starts[k].i
    const maxEnd = k + 1 < starts.length ? starts[k + 1].i : lines.length
    // 大括号配平：从函数声明行开始数 { 与 }，归零即函数结束（找不到就截到下一个顶层声明）
    let depth = 0
    let seenOpen = false
    let end = maxEnd
    let inBlock = false
    for (let i = start; i < maxEnd; i += 1) {
      const t = lines[i].trim()
      if (inBlock) {
        if (t.includes('*/')) inBlock = false
        continue
      }
      if (t.startsWith('/*')) {
        if (!t.includes('*/')) inBlock = true
        continue
      }
      if (t.startsWith('//')) continue
      const opens = (t.match(/{/g) || []).length
      const closes = (t.match(/}/g) || []).length
      if (opens > 0) seenOpen = true
      depth += opens - closes
      if (seenOpen && depth <= 0) {
        end = i + 1
        break
      }
    }
    let c = 0
    for (let i = start; i < end; i += 1) if (stripComments(i)) c += 1
    if (c > best.code) best = { name: starts[k].name, code: c }
  }
  return best
}

function classify(rel) {
  if (rel.startsWith('functions/') && /\/handlers\//.test(rel)) return 'A'
  if (rel.startsWith('functions/') && /\/actions\//.test(rel)) return 'A'
  if (rel.startsWith('functions/') && /\/actions\.js$/.test(rel)) return 'A'
  if (rel.startsWith('shared/backend/')) return 'B'
  if (rel.startsWith('src/')) return 'C'
  return ''
}

function tierLimit(rel) {
  const c = classify(rel)
  if (c === 'A') return LIMITS.backendService
  if (c === 'B') return LIMITS.backendShared
  if (c === 'C') return LIMITS.frontend
  return 0
}

function exemptReason(rel) {
  for (const key of Object.keys(EXEMPT)) if (rel === key || rel.startsWith(key)) return EXEMPT[key]
  return ''
}

const fail = []
const warn = []

// ---------- 1. 读源码：行数报告（只报告不 fail，除 --strict） ----------
const all = walk(ROOT).map((f) => path.relative(ROOT, f).split(path.sep).join('/')).sort()
const report = []
for (const rel of all) {
  const limit = tierLimit(rel)
  if (!limit) continue
  const { code } = codeStats(path.join(ROOT, rel))
  if (code <= limit) continue
  const reason = exemptReason(rel)
  const big = largestFunction(path.join(ROOT, rel))
  const line = { rel, code, limit, tier: classify(rel), exempt: Boolean(reason), reason, big }
  report.push(line)
  if (!reason && STRICT) fail.push(`行数超线 ${rel}：${code} > ${limit}（${line.tier} 档）`)
  warn.push(
    `⚠ 行数超线 ${rel}：${code} ${line.tier === 'A' ? '(编排)' : line.tier === 'B' ? '(纯逻辑)' : '(前端)'} 参考线 ${limit}` +
      (reason ? ` [豁免: ${reason}]` : '') +
      `；最大函数 ${big.name || '-'} ${big.code} 行`
  )
}

// 单函数硬告警（只提示）
for (const rel of all) {
  if (!/^(functions|shared\/backend|src\/features)\//.test(rel)) continue
  if (!/\.(js|jsx)$/.test(rel)) continue
  const big = largestFunction(path.join(ROOT, rel))
  if (big.code > LIMITS.singleFunction) {
    warn.push(`⚠ 单函数超 100 行 ${rel}：${big.name} ${big.code} 行（单函数参考线 ${LIMITS.singleFunction}）`)
  }
}

// ---------- 2. 机械规则（fail） ----------
// 2.1 handlers/ 顶层只能是 8 组（x.js 或 x/ 目录），子文件不得 require 其他组 / kernel / shared
const handlersDir = path.join(ROOT, 'functions/api/handlers')
const topEntries = fs.readdirSync(handlersDir, { withFileTypes: true })
const groups = topEntries
  .filter((e) => e.isFile() && e.name.endsWith('.js'))
  .map((e) => e.name.replace(/\.js$/, ''))
  .sort()
const expectedGroups = ['admin', 'grading', 'model', 'ops', 'paper', 'report', 'rubric', 'submission'].sort()
if (JSON.stringify(groups) !== JSON.stringify(expectedGroups)) {
  fail.push(`handlers 顶层组应为 8 组（${expectedGroups.join(',')}），实际：${groups.join(',') || '(空)'}`)
}
for (const e of topEntries) {
  if (!e.isDirectory()) continue
  if (!expectedGroups.includes(e.name)) {
    fail.push(`handlers 下出现非 8 组目录：${e.name}`)
    continue
  }
  for (const f of walk(path.join(handlersDir, e.name))) {
    const rel = f.split(path.sep).join('/')
    const src = fs.readFileSync(f, 'utf8')
    if (/require\(['"]\.\.\/\.\.\/(kernel|[^'"]*lib\/shared)/.test(src)) {
      fail.push(`${rel} 不得直接 require kernel 或 shared（依赖由 deps 注入）`)
    }
  }
}
// 2.2 shared/backend 不得反向 require functions/
for (const f of walk(path.join(ROOT, 'shared/backend'))) {
  const rel = f.split(path.sep).join('/')
  const src = fs.readFileSync(f, 'utf8')
  if (/require\(['"][^'"]*functions\//.test(src)) fail.push(`${rel} 不得反向 require functions/`)
}

// ---------- 3. 包体预算（fail） ----------
const pkg = runtimePackageStats(ROOT)
const FILE_LIMIT = 500
const BYTE_LIMIT = Math.min(4 * 1024 * 1024, 4_000_000)
if (pkg.count > FILE_LIMIT) fail.push(`运行时包文件数超 ${FILE_LIMIT}：${pkg.count}`)
if (pkg.bytes > BYTE_LIMIT) fail.push(`运行时包体积超 4MB：${pkg.bytes} > ${BYTE_LIMIT}`)
if (pkg.count >= 450) warn.push(`运行时包文件数接近上限：${pkg.count}/${FILE_LIMIT}`)
if (pkg.bytes >= BYTE_LIMIT * 0.9) warn.push(`运行时包体积接近上限：${(pkg.bytes / 1048576).toFixed(2)} MiB`)

// ---------- 输出 ----------
console.log(`[shape] 运行时包：files=${pkg.count}/${FILE_LIMIT}  bytes=${(pkg.bytes / 1048576).toFixed(3)}/${(BYTE_LIMIT / 1048576).toFixed(2)} MiB  max=${(pkg.maxBytes / 1024).toFixed(0)} KB (${pkg.maxFile})`)
console.log(`[shape] 行数报告（参考，不阻断；--strict 才 fail）：超线 ${report.length} 个文件`)
for (const w of warn.filter((w) => w.startsWith('⚠ 行数超线')).sort()) console.log('  ' + w)
const fnWarn = warn.filter((w) => w.startsWith('⚠ 单函数'))
if (fnWarn.length) {
  console.log(`[shape] 单函数告警：${fnWarn.length} 个`)
  for (const w of fnWarn.slice(0, 15)) console.log('  ' + w)
}
for (const w of warn.filter((w) => !w.startsWith('⚠ '))) console.log('  ' + w)

if (fail.length) {
  console.error(`[shape] FAIL ${fail.length} 条：`)
  for (const f of fail) console.error('  ✗ ' + f)
  process.exit(1)
}
console.log('[shape] 机械规则 + 包体预算：通过' + (STRICT ? '（strict 模式）' : ''))
