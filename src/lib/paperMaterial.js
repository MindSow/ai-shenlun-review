/**
 * 给定资料（材料）分段解析：把整段 "给定资料/材料一/材料二…" 原文按「则」拆成多份，
 * 供页面用并排的 tab 标签展示（资料 1 / 资料 2 / 材料一 …）。
 *
 * 规则：
 * - 只认「独立成行且是资料标题」的行（资料 1、资料1、资料一、材料二：xxx、给定资料 2、【给定资料 1】）；
 * - 标题行带「：正文」时，冒号后的正文并入该则材料；
 * - 正文里提到「根据给定资料 1」这类句子不会误判为标题（整行必须匹配标题模式）；
 * - 没有任何可识别标题时 sections 为空数组，调用方按原来的整段展示。
 */

const MATERIAL_HEADING_RE =
  /^[【\[（(]?\s*(?:给定资料|给定材料|材料原文|材料|资料)\s*([0-9０-９一二三四五六七八九十]+)?\s*[】\]）)]?\s*(?:[（(]([^）)]{0,30})[）)])?\s*(?:[:：]\s*(.*))?$/

/* 纯章节名（无编号也无正文）不单独成则，避免空标签页 */

function cleanLabel(value) {
  return String(value || '')
    .replace(/^[\s【\[（(]+|[\s】\]）)]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 解析某一行是否为材料标题行；不是返回 null。
 * 返回 { label, rest }：label 为 tab 标签，rest 为标题行冒号后的正文（可空）。
 */
export function parseMaterialHeadingLine(line) {
  const raw = String(line === undefined || line === null ? '' : line).trim()
  if (!raw || raw.length > 60) return null
  const m = raw.match(MATERIAL_HEADING_RE)
  if (!m) return null
  const hasNumber = Boolean(m[1])
  const hasRest = Boolean(m[3] && String(m[3]).trim())
  // 只有「给定资料」「材料：」这类无编号、无正文的纯章节名不做成一则 tab，避免空标签页
  if (!hasNumber && !hasRest) return null
  const base = raw
    .replace(/[:：].*$/, '')
    .replace(/[（(][^）)]*[）)]\s*$/, '')
    .trim()
  const label = cleanLabel(base) || '材料'
  const rest = String(m[3] || '').trim()
  const note = String(m[2] || '').trim()
  return { label: label, note: note, rest: rest }
}

/**
 * 把给定资料整段文本拆成：前置说明（preamble）+ 多则材料 sections。
 * @returns {{ preamble: string, sections: Array<{ key: string, label: string, note: string, text: string }> }}
 */
export function splitMaterialSections(text) {
  const raw = String(text === undefined || text === null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (!raw.trim()) return { preamble: '', sections: [] }

  const lines = raw.split('\n')
  const preambleLines = []
  const sections = []
  let current = null

  for (const line of lines) {
    const heading = parseMaterialHeadingLine(line)
    if (heading) {
      current = {
        key: 'material-' + sections.length,
        label: heading.label,
        note: heading.note,
        lines: heading.rest ? [heading.rest] : []
      }
      sections.push(current)
      continue
    }
    if (current) current.lines.push(line)
    else preambleLines.push(line)
  }

  const built = sections.map((s) => ({
    key: s.key,
    label: s.label,
    note: s.note,
    text: s.lines.join('\n').trim()
  }))

  return {
    preamble: preambleLines.join('\n').trim(),
    sections: built
  }
}
