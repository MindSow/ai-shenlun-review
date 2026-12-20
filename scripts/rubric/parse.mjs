/**
 * 采分点清单解析器（零外部依赖）
 *
 * 把教研给的原始清单归一成 { meta, rows, warnings }。
 * 本文件只做「结构与取值归一」，不做任何业务校验——四项校验在 validate.mjs。
 *
 * 支持输入：
 * - Markdown 表格（含可选 front matter）
 * - 制表符 / 逗号 / 分号分隔文本（从 Excel 直接复制粘贴的 TSV）
 *
 * 解析层只抛 RubricParseError（结构性错误），不用业务校验码。
 */

export class RubricParseError extends Error {
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'RubricParseError'
    this.code = code
    this.detail = detail
  }
}

/** 表头别名表：列顺序任意，按名字识别。新增别名只改这里。 */
export const HEADER_ALIASES = Object.freeze({
  code: ['编号', 'code', '采分点编号', '规则编号', '采分点编码', '采分点'],
  group: ['分组', 'group', '模块', '题型模块', '类别', '分组名'],
  point_no: ['序号', 'point_no', 'pointno', '组内序号', '序'],
  max_score: ['分值', 'max_score', 'maxscore', 'score', '采分点分值', '小分'],
  criterion: ['判据', 'criterion', '评分要点', '检验条件', '判据条件', '采分点说明'],
  negative_example: ['负面示例', 'negative_example', 'negativeexample', '反面示例', '不采分示例', '不给分示例'],
  tags: ['考点标签', 'tags', '标签', '考点'],
  note: ['备注', 'note', '说明', '出处']
})

const REQUIRED_KEYS = ['code', 'group', 'max_score', 'criterion', 'negative_example']

/* ------------------------------------------------------------------ */
/* 基础归一                                                            */
/* ------------------------------------------------------------------ */

/** 全角转半角，并把全角空格归一成普通空格 */
export function toHalfWidth(input) {
  return String(input ?? '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
}

/** 表头比对用：去掉空白与常见标点，转小写 */
export function normalizeHeader(input) {
  return toHalfWidth(input)
    .replace(/[\s*_`"'（）()【】\[\]、,，.。:：/\\-]/g, '')
    .toLowerCase()
}

/** 采分点编号归一：全半角、大小写、内部空格与连字符都不影响唯一性判断 */
export function normalizeCode(input) {
  return toHalfWidth(input)
    .replace(/[\s\-_—–]/g, '')
    .toUpperCase()
}

/** 分值归一："4分" -> 4，"2.5 分" -> 2.5 */
export function parseScore(raw) {
  if (raw === undefined || raw === null) return Number.NaN
  const cleaned = toHalfWidth(raw)
    .replace(/[，,]/g, '')
    .replace(/[^\d.\-]/g, '')
  if (cleaned === '' || cleaned === '-' || cleaned === '.') return Number.NaN
  const value = Number(cleaned)
  return Number.isFinite(value) ? value : Number.NaN
}

/** 考点标签归一：支持 ; ， 、 空格 / 分隔，去重保序 */
export function parseTags(raw) {
  const parts = toHalfWidth(raw)
    .split(/[;,，、/\s|]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const seen = new Set()
  const out = []
  for (const tag of parts) {
    if (seen.has(tag)) continue
    seen.add(tag)
    out.push(tag)
  }
  return out
}

/* ------------------------------------------------------------------ */
/* 表格切分                                                            */
/* ------------------------------------------------------------------ */

function splitRowCells(text) {
  const trimmed = String(text).trim()
  const noEdges = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  // 支持转义的 \| 视为内容而非分隔符
  return noEdges.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'))
}

function isSeparatorRow(cells) {
  if (!cells.length) return false
  return cells.every((cell) => {
    const t = cell.replace(/\s/g, '')
    return t === '' || /^:?-{2,}:?$/.test(t)
  })
}

function collectBlocks(lines, startIdx) {
  const blocks = []
  let current = null
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim().startsWith('|')) {
      if (!current) current = { startLine: i + 1, lines: [] }
      current.lines.push({ lineNo: i + 1, text: line })
    } else if (current) {
      blocks.push(current)
      current = null
    }
  }
  if (current) blocks.push(current)
  return blocks
}

function resolveHeaderKey(cell) {
  const norm = normalizeHeader(cell)
  if (!norm) return null
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    if (aliases.some((alias) => normalizeHeader(alias) === norm)) return key
  }
  return null
}

function buildColumnMap(headerCells) {
  const colMap = {}
  headerCells.forEach((cell, index) => {
    const key = resolveHeaderKey(cell)
    if (key && colMap[key] === undefined) colMap[key] = index
  })
  return colMap
}

function pickCell(cells, colMap, key) {
  const index = colMap[key]
  if (index === undefined) return ''
  return String(cells[index] ?? '').trim()
}

function buildRows(dataEntries, colMap, warnings) {
  const rows = []
  let ordinal = 0
  for (const entry of dataEntries) {
    // 表格路径传 raw text 由 splitRowCells 切；分隔文本路径直接传已切好的 cells，
    // 避免用 '|' 重新拼装导致单元格内容含 | 时被二次切开。
    const cells = Array.isArray(entry.cells) ? entry.cells : splitRowCells(entry.text)
    if (cells.every((c) => c === '')) continue
    ordinal += 1

    const code = pickCell(cells, colMap, 'code')
    const maxScoreRaw = pickCell(cells, colMap, 'max_score')
    const maxScore = parseScore(maxScoreRaw)
    const tags = parseTags(pickCell(cells, colMap, 'tags'))
    if (tags.length === 0) {
      warnings.push({ code: 'TAGS_EMPTY', line_no: entry.lineNo, message: '该采分点没有考点标签，标签冲突校验对它无效' })
    }

    rows.push({
      row_no: ordinal,
      line_no: entry.lineNo,
      code,
      code_key: normalizeCode(code),
      group: pickCell(cells, colMap, 'group'),
      point_no: pickCell(cells, colMap, 'point_no'),
      max_score: maxScore,
      criterion: pickCell(cells, colMap, 'criterion'),
      negative_example: pickCell(cells, colMap, 'negative_example'),
      tags,
      note: pickCell(cells, colMap, 'note')
    })
  }
  return rows
}

/* ------------------------------------------------------------------ */
/* 文件头（front matter）                                              */
/* ------------------------------------------------------------------ */

function parseMetaValue(key, raw) {
  if (raw === '') return ''
  if (key === 'total_score' || key === 'version') {
    const num = parseScore(raw)
    return Number.isFinite(num) ? num : raw
  }
  if (key === 'group_scores') {
    const out = {}
    // 分组名保持原文（与表格里的 group 列同源比较），只对分隔符与小数点做容错
    for (const pair of String(raw).split(/[;,，；]/)) {
      const m = /^(.+?)\s*[=:：]\s*([\d.]+)$/.exec(pair.trim())
      if (m) out[m[1].trim()] = Number(m[2])
    }
    return out
  }
  return toHalfWidth(raw).trim()
}

function parseFrontMatter(lines) {
  if (!lines.length || lines[0].trim() !== '---') return { meta: {}, bodyStart: 0 }
  const meta = {}
  let i = 1
  for (; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      return { meta, bodyStart: i + 1 }
    }
    const m = /^\s*([A-Za-z_][\w-]*|[\u4e00-\u9fa5]+)\s*[:：]\s*(.*)$/.exec(lines[i])
    if (!m) continue
    const key = m[1].trim().toLowerCase().replace(/-/g, '_')
    meta[key] = parseMetaValue(key, m[2].trim())
  }
  // 未闭合的 --- 视为正文，不让用户的无心之举静默丢数据
  return { meta: {}, bodyStart: 0 }
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

function ensureRequiredColumns(colMap) {
  const missing = REQUIRED_KEYS.filter((key) => colMap[key] === undefined)
  if (missing.length) {
    throw new RubricParseError('HEADER_INVALID', `表头缺少必需列：${missing.join(', ')}`, {
      missing,
      expected_any_of: missing.map((key) => HEADER_ALIASES[key])
    })
  }
}

function ensureRowIntegrity(rows, startLine) {
  const problems = []
  for (const row of rows) {
    if (!row.code) problems.push({ row_no: row.row_no, line_no: row.line_no, reason: 'MISSING_CODE' })
    else if (!Number.isFinite(row.max_score)) {
      problems.push({ row_no: row.row_no, line_no: row.line_no, reason: 'INVALID_SCORE', code: row.code })
    }
  }
  if (problems.length) {
    throw new RubricParseError(
      'ROW_INVALID',
      `第 ${startLine} 行起的表格有 ${problems.length} 行缺少编号或分值无法解析`,
      { problems }
    )
  }
}

/**
 * 解析采分点清单文本。
 * @param {{ text: string, filename?: string }} input
 * @returns {{ meta: object, rows: object[], warnings: object[] }}
 */
export function parseRubric({ text, filename = '' } = {}) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new RubricParseError('EMPTY_INPUT', '输入内容为空')
  }

  const warnings = []
  // 只归一 BOM 与换行，**不**对整个文档做全角转半角：
  // 判据（criterion）与负面示例是模型取证的原文依据，有损改写会让证据与原文对不上。
  // 需要容错的字段（编号、分值、标签、表头）各自在归一函数里处理全角。
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')

  const lines = normalized.split('\n')
  const { meta, bodyStart } = parseFrontMatter(lines)
  const lowerName = String(filename).toLowerCase()

  let rows = []
  let headerLineNo = 0

  if (lowerName.endsWith('.txt')) {
    const parsed = parseDelimitedBody(lines, bodyStart, warnings)
    rows = parsed.rows
    headerLineNo = parsed.headerLineNo
  } else {
    const blocks = collectBlocks(lines, bodyStart)
    if (!blocks.length) {
      throw new RubricParseError('TABLE_NOT_FOUND', '未找到 Markdown 表格行（应以 | 开头）')
    }

    let used = null
    for (const block of blocks) {
      if (block.lines.length < 2) continue
      const colMap = buildColumnMap(splitRowCells(block.lines[0].text))
      const hasAll = REQUIRED_KEYS.every((key) => colMap[key] !== undefined)
      if (hasAll) {
        used = { block, colMap }
        break
      }
    }
    if (!used) {
      // 用第一块的表头报错，便于用户直接看到缺哪列
      const firstColMap = buildColumnMap(splitRowCells(blocks[0].lines[0].text))
      ensureRequiredColumns(firstColMap)
      throw new RubricParseError('HEADER_INVALID', '未找到含全部必需列的表头')
    }

    const { block, colMap } = used
    headerLineNo = block.startLine
    const dataStartIdx = isSeparatorRow(splitRowCells(block.lines[1].text)) ? 2 : 1
    if (dataStartIdx === 1) {
      warnings.push({
        code: 'SEPARATOR_MISSING',
        line_no: block.lines[1].lineNo,
        message: '表头下一行不是 --- 分隔行，已按数据行处理'
      })
    }
    rows = buildRows(block.lines.slice(dataStartIdx), colMap, warnings)
    if (blocks.length > 1) {
      warnings.push({
        code: 'EXTRA_TABLE_IGNORED',
        line_no: blocks[1].startLine,
        message: '输入含多个表格，仅解析第一个有效表'
      })
    }
  }

  if (!rows.length) {
    throw new RubricParseError('NO_ROWS', '表格里没有可解析的采分点数据行')
  }

  ensureRowIntegrity(rows, headerLineNo)

  const finalMeta = normalizeMeta(meta, rows, filename, warnings)
  return { meta: finalMeta, rows, warnings }
}

function parseDelimitedBody(lines, bodyStart, warnings) {
  const entries = []
  for (let i = bodyStart; i < lines.length; i += 1) {
    if (lines[i].trim() === '') continue
    entries.push({ lineNo: i + 1, text: lines[i] })
  }
  if (!entries.length) {
    throw new RubricParseError('TABLE_NOT_FOUND', '未找到以制表符或逗号分隔的数据行')
  }
  const headerEntry = entries[0]
  const delimiter = detectDelimiter(headerEntry.text)
  if (delimiter === ',' && entries.some((e) => e.text.includes('"'))) {
    warnings.push({
      code: 'CSV_QUOTING_UNSUPPORTED',
      line_no: headerEntry.lineNo,
      message: '逗号分隔且含引号的内容不做 CSV 引号解析，建议改用制表符（Excel 复制粘贴）'
    })
  }
  const headerCells = headerEntry.text.split(delimiter).map((c) => c.trim())
  const colMap = buildColumnMap(headerCells)
  ensureRequiredColumns(colMap)

  const dataEntries = entries.slice(1).map((entry) => ({
    lineNo: entry.lineNo,
    cells: entry.text.split(delimiter).map((c) => c.trim())
  }))
  const rows = buildRows(dataEntries, colMap, warnings)
  return { rows, headerLineNo: headerEntry.lineNo }
}

function detectDelimiter(sample) {
  if (sample.includes('\t')) return '\t'
  if (sample.includes(';')) return ';'
  return ','
}

function normalizeMeta(meta, rows, filename, warnings) {
  const out = {
    rubric_id: meta.rubric_id || '',
    version: Number.isFinite(meta.version) ? meta.version : Number(meta.version) || 1,
    title: meta.title || '',
    question_type: meta.question_type || '',
    total_score: Number.isFinite(meta.total_score) ? meta.total_score : Number.NaN,
    group_scores: meta.group_scores && typeof meta.group_scores === 'object' ? meta.group_scores : null,
    scoring_strategy: meta.scoring_strategy || 'assign',
    total_score_inferred: false
  }

  if (!out.rubric_id) {
    const base = String(filename).split(/[\\/]/).pop() || ''
    out.rubric_id = base.replace(/\.[^.]+$/, '') || 'UNNAMED_RUBRIC'
    warnings.push({ code: 'RUBRIC_ID_INFERRED', message: `未写 rubric_id，已用文件名推断为 ${out.rubric_id}` })
  }

  if (!Number.isFinite(out.total_score)) {
    out.total_score = rows.reduce((sum, row) => sum + (Number.isFinite(row.max_score) ? row.max_score : 0), 0)
    out.total_score_inferred = true
    warnings.push({
      code: 'TOTAL_SCORE_INFERRED',
      message: `未声明 total_score，已按分值列求和推断为 ${out.total_score}（分值闭合校验因此不会失败，请人工确认满分）`
    })
  }

  if (out.scoring_strategy !== 'assign') {
    warnings.push({
      code: 'STRATEGY_UNSUPPORTED',
      message: `scoring_strategy=${out.scoring_strategy} 本版未实现，导入器只接受 assign（deduct 仅预留端口）`
    })
  }

  return out
}
