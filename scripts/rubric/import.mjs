/**
 * 采分点导入器 CLI
 *
 * 用法：
 *   node scripts/rubric/import.mjs --in scripts/rubric/samples/healthy.md
 *   node scripts/rubric/import.mjs --in xxx.txt --out rubric-out
 *
 * 行为：
 *   - 四项校验任一失败 → 不产出 rubric.json，只产出校验报告，退出码 1
 *   - 解析/读文件失败 → 退出码 2
 *   - 全过 → 产出 rubric.json（含 checksum，供版本冻结比对）与报告，退出码 0
 *
 * 本脚本只做"清单 → 冻结版本文件"，不写云数据库：入库是第 2 项 rubric.import 的事，
 * 由云函数校验 rubric_id + version 不可变后写入。
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseRubric, RubricParseError } from './parse.mjs'
import { validateRubric } from './validate.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_OUT = 'rubric-out'

function parseArgs(argv) {
  const args = { input: '', out: DEFAULT_OUT, quiet: false }
  const rest = []
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (item === '--in' || item === '-i') {
      args.input = argv[i + 1] || ''
      i += 1
    } else if (item === '--out' || item === '-o') {
      args.out = argv[i + 1] || DEFAULT_OUT
      i += 1
    } else if (item === '--quiet' || item === '-q') {
      args.quiet = true
    } else if (item === '--help' || item === '-h') {
      args.help = true
    } else if (!item.startsWith('-')) {
      rest.push(item)
    }
  }
  if (!args.input && rest.length) args.input = rest[0]
  return args
}

async function loadRules() {
  const raw = await readFile(path.join(HERE, 'tag-rules.json'), 'utf8')
  return JSON.parse(raw)
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key])
    return out
  }
  return value
}

/**
 * 生成冻结版本对象。checksum 只覆盖"决定分数的内容"（含分值、判据、标签顺序），
 * 不覆盖生成时间与文件路径，因此同一份清单重复导入得到相同 checksum。
 */
export function buildRubric({ meta, rows, sourceFile = '' }) {
  const ruleRows = rows.map((row) => ({
    code: row.code,
    group: row.group,
    point_no: row.point_no,
    max_score: row.max_score,
    criterion: row.criterion,
    negative_example: row.negative_example,
    tags: row.tags,
    note: row.note,
    source_line: row.line_no
  }))

  const groupMap = new Map()
  for (const row of ruleRows) {
    const name = row.group || '未分组'
    const current = groupMap.get(name) || { name, max_score: 0, rule_count: 0 }
    current.max_score = Math.round((current.max_score + row.max_score) * 1000) / 1000
    current.rule_count += 1
    groupMap.set(name, current)
  }

  const contentForChecksum = {
    rubric_id: meta.rubric_id,
    version: meta.version,
    question_type: meta.question_type,
    total_score: meta.total_score,
    scoring_strategy: meta.scoring_strategy,
    rules: ruleRows.map((row) => ({
      code: row.code,
      group: row.group,
      max_score: row.max_score,
      criterion: row.criterion,
      negative_example: row.negative_example,
      tags: row.tags
    }))
  }
  const checksum = createHash('sha256').update(JSON.stringify(sortKeysDeep(contentForChecksum))).digest('hex')

  return {
    schema_version: 1,
    rubric_id: meta.rubric_id,
    version: meta.version,
    title: meta.title,
    question_type: meta.question_type,
    total_score: meta.total_score,
    scoring_strategy: meta.scoring_strategy,
    version_policy: 'append_only',
    rule_count: ruleRows.length,
    groups: [...groupMap.values()],
    rules: ruleRows,
    checksum,
    source: {
      file: sourceFile,
      total_score_inferred: Boolean(meta.total_score_inferred)
    },
    generated_at: new Date().toISOString()
  }
}

function renderReport({ meta, rows, result, warnings, sourceFile, rubric, written }) {
  const lines = []
  lines.push(`# 采分点校验报告`)
  lines.push('')
  lines.push(`- 源文件：\`${sourceFile}\``)
  lines.push(`- rubric_id：\`${meta.rubric_id}\`（version ${meta.version}）`)
  lines.push(`- 题型：${meta.question_type || '未声明'}｜声明满分：${meta.total_score}｜采分点数：${rows.length}`)
  lines.push(`- 评分策略：${meta.scoring_strategy}`)
  lines.push(`- 结论：**${result.passed ? 'PASS，可入库' : 'FAIL，禁止入库'}**`)
  lines.push(`- rubric.json：${written ? '已产出' : '未产出（校验未通过）'}`)
  lines.push('')
  lines.push('## 四项校验')
  lines.push('')
  lines.push('| 校验项 | 错误码 | 结果 | 问题数 |')
  lines.push('| --- | --- | --- | --- |')
  for (const check of result.checks) {
    lines.push(`| ${check.label} | \`${check.code}\` | ${check.status} | ${check.count} |`)
  }
  lines.push('')

  if (result.violations.length) {
    lines.push('## 问题明细')
    lines.push('')
    for (const item of result.violations) {
      const rowsText = item.rows.length ? `（第 ${item.rows.join('、')} 条采分点）` : ''
      lines.push(`- \`${item.code}\` ${rowsText}：${item.message}`)
      const reason = item.detail && item.detail.reason ? item.detail.reason : ''
      if (reason) lines.push(`  - 原因：\`${reason}\``)
    }
    lines.push('')
  }

  if (warnings && warnings.length) {
    lines.push('## 解析提醒')
    lines.push('')
    for (const warn of warnings) {
      const where = warn.line_no ? `第 ${warn.line_no} 行` : ''
      lines.push(`- \`${warn.code}\` ${where}：${warn.message}`)
    }
    lines.push('')
  }

  if (written && rubric) {
    lines.push('## 冻结版本信息')
    lines.push('')
    lines.push(`- checksum：\`${rubric.checksum}\``)
    lines.push(`- 分组：${rubric.groups.map((g) => `${g.name}=${g.max_score}(${g.rule_count} 条)`).join('，')}`)
    lines.push('')
    lines.push('> checksum 只覆盖影响计分的内容，同一份清单重复导入应得到相同值；')
    lines.push('> 一旦入库，同一 rubric_id + version 不允许覆盖，只能升 version。')
    lines.push('')
  }

  return lines.join('\n')
}

function printSummary({ meta, result, outDir, files }) {
  const head = `${result.passed ? '[PASS]' : '[FAIL]'} ${meta.rubric_id} v${meta.version} · 满分 ${meta.total_score}`
  const rows = result.checks.map((check) => `  ${check.status === 'PASS' ? '  ok ' : '  !! '} ${check.code} ${check.label}（${check.count}）`)
  const tail = result.passed
    ? [`  产出 rubric.json：${files.rubric}`, `  产出报告：${files.report}`]
    : [`  已阻止入库，仅产出报告：${files.report}`]
  console.log([head, ...rows, ...tail].join('\n'))
  if (!result.passed) {
    console.log('  问题：')
    for (const item of result.violations) {
      console.log(`   - ${item.code}: ${item.message}`)
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))

  if (args.help || !args.input) {
    console.log('用法：node scripts/rubric/import.mjs --in <清单.md|清单.txt> [--out rubric-out]')
    return args.help ? 0 : 2
  }

  let text
  try {
    text = await readFile(args.input, 'utf8')
  } catch (error) {
    console.error(`[ERROR] 读取输入失败：${args.input}\n${error.message}`)
    return 2
  }

  const rules = await loadRules()

  let parsed
  try {
    parsed = parseRubric({ text, filename: args.input })
  } catch (error) {
    if (error instanceof RubricParseError) {
      console.error(`[ERROR] 解析失败（${error.code}）：${error.message}`)
      if (error.detail && Object.keys(error.detail).length) {
        console.error(JSON.stringify(error.detail, null, 2))
      }
      return 2
    }
    throw error
  }

  const { meta, rows, warnings } = parsed
  const result = validateRubric({ meta, rows, rules })

  const rubric = result.passed ? buildRubric({ meta, rows, sourceFile: args.input }) : null

  await mkdir(args.out, { recursive: true })
  const safeId = String(meta.rubric_id).replace(/[^\w.-]+/g, '_')
  const reportPath = path.join(args.out, `validation-report.${safeId}.v${meta.version}.md`)
  const rubricPath = path.join(args.out, `rubric.${safeId}.v${meta.version}.json`)

  if (result.passed && rubric) {
    await writeFile(rubricPath, `${JSON.stringify(rubric, null, 2)}\n`, 'utf8')
  }

  const report = renderReport({
    meta,
    rows,
    result,
    warnings,
    sourceFile: args.input,
    rubric,
    written: Boolean(rubric)
  })
  await writeFile(reportPath, `${report}\n`, 'utf8')

  if (!args.quiet) {
    printSummary({
      meta,
      result,
      outDir: args.out,
      files: { rubric: rubricPath, report: reportPath }
    })
  }

  return result.passed ? 0 : 1
}

// 只有被直接 `node scripts/rubric/import.mjs` 执行时才跑 CLI；被测试 import 时只取 buildRubric。
//
// 注意：不能用 path.resolve(process.argv[1]) 直接和 fileURLToPath(import.meta.url) 比较——
// 工作区可能经 junction / 符号链接进入（例如 C:\dshws -> 真实长路径），两者字面量不等，
// 会导致 main() 静默不执行且退出码为 0（CI 会误判为通过）。这里统一 realpath 后再比。
function isDirectRun() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch (error) {
    return false
  }
}

if (isDirectRun()) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(`[ERROR] 导入器内部异常：${error && error.stack ? error.stack : error}`)
      process.exitCode = 2
    })
}
