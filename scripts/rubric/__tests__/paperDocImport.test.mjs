import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import {
  PAPER_DOC_CODES,
  PAPER_DOC_SAMPLE,
  detectMaterialHeading,
  detectQuestionHeading,
  inferQuestionTypeFromText,
  docxXmlToText,
  extractTextFromDoc,
  extractTextFromDocx,
  extractTextFromPdf,
  fileExtension,
  normalizeOcrText,
  parsePaperDocument,
  pdfItemsToText,
  readPaperDocumentFile,
  validateForImport,
  wordLimitFromText,
  validateStructuredPaper
} from '../../../src/features/paper/paperDocImport.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

/* ------------------------------------------------------------------ */
/* 构造最小 .docx（ZIP store/deflate）用于测试文档读取                    */
/* ------------------------------------------------------------------ */

function crc32(bytes) {
  let table = crc32.table
  if (!table) {
    table = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[n] = c >>> 0
    }
    crc32.table = table
  }
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function buildZip(entries, method = 8) {
  const encoder = new TextEncoder()
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = encoder.encode(entry.content)
    const data = method === 8 ? deflateRawSync(raw) : raw
    const compSize = data.length

    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(8, method, true)
    lv.setUint32(14, crc32(raw), true)
    lv.setUint32(18, compSize, true)
    lv.setUint32(22, raw.length, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    localParts.push(local, data)

    const central = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(10, method, true)
    cv.setUint32(16, crc32(raw), true)
    cv.setUint32(20, compSize, true)
    cv.setUint32(24, raw.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    central.set(nameBytes, 46)
    centralParts.push(central)

    offset += local.length + data.length
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)

  const total = offset + centralSize + 22
  const out = new Uint8Array(total)
  let cursor = 0
  for (const part of localParts) {
    out.set(part, cursor)
    cursor += part.length
  }
  for (const part of centralParts) {
    out.set(part, cursor)
    cursor += part.length
  }
  out.set(end, cursor)
  return out.buffer
}

function fakeFile(name, text) {
  return {
    name,
    size: text.length,
    async text() {
      return text
    },
    async arrayBuffer() {
      return new TextEncoder().encode(text).buffer
    }
  }
}

/* ------------------------------------------------------------------ */
/* 纯文本解析                                                           */
/* ------------------------------------------------------------------ */

test('约定结构的 Markdown 试卷文档能完整解析为 paper + questions', () => {
  const result = parsePaperDocument(PAPER_DOC_SAMPLE)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.paper.title, '2024 山东省考 A 卷')
  assert.equal(result.paper.year, '2024')
  assert.equal(result.paper.province, '山东')
  assert.equal(result.paper.exam_type, '省考')
  assert.match(result.paper.material_text, /给定资料 1/)
  assert.equal(result.questions.length, 2)

  const q1 = result.questions[0]
  assert.equal(q1.question_no, 'Q1')
  assert.equal(q1.question_type, 'summary')
  assert.equal(q1.total_score, 15)
  assert.equal(q1.word_limit, 250)
  assert.match(q1.stem, /请根据「给定资料 1」/)
  assert.deepEqual(q1.requirements, ['全面、准确、有条理', '不超过 250 字'])
  assert.match(q1.reference_answer, /仅老师可见的参考答案/)
  assert.match(q1.intent_note, /仅老师可见的命题意图/)

  const q2 = result.questions[1]
  assert.equal(q2.question_no, 'Q2')
  assert.equal(q2.question_type, 'analysis')
  assert.equal(q2.total_score, 20)
  assert.equal(q2.word_limit, 300)
})

test('无 Markdown 标记的纯文本也能解析（全角冒号/括号/题号）', () => {
  const text = [
    '试卷名称：2023 国考副省级',
    '年份：2023',
    '省份：全国',
    '考试类型：国考',
    '',
    '给定资料',
    '这是材料正文第一段。',
    '这是材料正文第二段。',
    '',
    'Q1 归纳概括（10 分）',
    '题型：归纳概括',
    '题干：请概括材料中的主要问题。',
    '要求：',
    '1. 准确全面',
    '2. 不超过 200 字',
    '字数：200',
    '参考答案：要点一；要点二',
    ''
  ].join('\n')

  const result = parsePaperDocument(text)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.paper.title, '2023 国考副省级')
  assert.match(result.paper.material_text, /材料正文第一段/)
  assert.equal(result.questions.length, 1)
  const q = result.questions[0]
  assert.equal(q.question_no, 'Q1')
  assert.equal(q.question_type, 'summary')
  assert.equal(q.total_score, 10)
  assert.equal(q.word_limit, 200)
  assert.equal(q.stem, '请概括材料中的主要问题。')
  assert.deepEqual(q.requirements, ['准确全面', '不超过 200 字'])
})

test('缺标题 / 缺题干 / 缺分值 / 无题目不拦截解析：照常预览并提醒，确认导入前才校验', () => {
  const noTitle = parsePaperDocument('## 题目\n### Q1 归纳概括（10 分）\n题干: 内容')
  assert.equal(noTitle.ok, true, JSON.stringify(noTitle.errors))
  assert.equal(noTitle.paper.title, '')
  assert.ok(noTitle.warnings.some((w) => w.code === PAPER_DOC_CODES.PAPER_TITLE_MISSING))
  assert.ok(validateForImport(noTitle).errors.some((e) => e.code === PAPER_DOC_CODES.PAPER_TITLE_MISSING))

  const noStem = parsePaperDocument('# 试卷\n### Q1 归纳概括（10 分）\n分值: 10\n')
  assert.equal(noStem.ok, true, JSON.stringify(noStem.errors))
  assert.equal(noStem.questions.length, 1)
  assert.equal(noStem.questions[0].stem, '')
  assert.ok(noStem.warnings.some((w) => w.code === PAPER_DOC_CODES.QUESTION_STEM_MISSING))
  assert.ok(validateForImport(noStem).errors.some((e) => e.code === PAPER_DOC_CODES.QUESTION_STEM_MISSING))

  // 解析阶段不因缺分值拦下整份试卷：照常预览并给出 QUESTION_SCORE_MISSING 提醒，确认导入前再补填
  const noScore = parsePaperDocument('# 试卷\n### Q1 归纳概括\n题干: 有题干')
  assert.equal(noScore.ok, true, JSON.stringify(noScore.errors))
  assert.equal(noScore.questions.length, 1)
  assert.equal(noScore.questions[0].total_score, null)
  assert.ok(noScore.warnings.some((w) => w.code === PAPER_DOC_CODES.QUESTION_SCORE_MISSING))
  assert.ok(validateForImport(noScore).errors.some((e) => e.code === PAPER_DOC_CODES.QUESTION_SCORE_MISSING))

  const empty = parsePaperDocument('   ')
  assert.equal(empty.ok, false)
  assert.equal(empty.errors[0].code, PAPER_DOC_CODES.EMPTY_DOCUMENT)

  const noQuestion = parsePaperDocument('# 试卷\n## 给定资料\n材料')
  assert.equal(noQuestion.ok, true, JSON.stringify(noQuestion.errors))
  assert.equal(noQuestion.questions.length, 0)
  assert.ok(noQuestion.warnings.some((w) => w.code === PAPER_DOC_CODES.NO_QUESTIONS))
  assert.ok(validateForImport(noQuestion).errors.some((e) => e.code === PAPER_DOC_CODES.NO_QUESTIONS))
})

test('题干多行与无「题干:」标签的写法都能识别（Word 复制常见）', () => {
  const text = [
    '# 试卷',
    '### Q1 归纳概括（15 分）',
    '请根据给定资料，概括主要做法。',
    '并说明理由。',
    '要求:',
    '- 条理清晰',
    '参考答案:',
    '第一段参考答案',
    '第二段参考答案',
    ''
  ].join('\n')
  const result = parsePaperDocument(text)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  const q = result.questions[0]
  assert.match(q.stem, /请根据给定资料，概括主要做法。/)
  assert.match(q.stem, /并说明理由。/)
  assert.deepEqual(q.requirements, ['条理清晰'])
  assert.match(q.reference_answer, /第一段参考答案/)
  assert.match(q.reference_answer, /第二段参考答案/)
})

test('文档里夹带 Markdown 采分点表格时跳过并告警，不会把表格当材料/题干', () => {
  const text = [
    '# 试卷',
    '## 题目',
    '### Q1 归纳概括（15 分）',
    '| 编号 | 分组 | 分值 | 判据 | 负面示例 |',
    '| --- | --- | --- | --- | --- |',
    '| K1 | 内容要点 | 8 | 必须写出打包办 | 只写优化服务 |',
    '题干: 概括做法',
    ''
  ].join('\n')
  const result = parsePaperDocument(text)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.questions[0].stem, '概括做法')
  assert.ok(result.warnings.some((w) => /Markdown 表格/.test(w.message)))
})

/* ------------------------------------------------------------------ */
/* DOCX 读取                                                            */
/* ------------------------------------------------------------------ */

test('docxXmlToText：段落、标题样式、换行与表格单元格可读', () => {
  const xml = [
    '<w:document><w:body>',
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>2024 山东省考 A 卷</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>年份: </w:t></w:r><w:r><w:t>2024</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>## 给定资料</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>第一段&lt;材料&gt;</w:t><w:br/><w:t>第二行</w:t></w:r></w:p>',
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>题干: 表格里的题干</w:t></w:r></w:p></w:tc>',
    '<w:tc><w:p><w:r><w:t>分值: 5</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    '</w:body></w:document>'
  ].join('')
  const text = docxXmlToText(xml)
  assert.match(text, /^# 2024 山东省考 A 卷$/m)
  assert.match(text, /年份: 2024/)
  assert.match(text, /第一段<材料>\n第二行/)
  assert.match(text, /题干: 表格里的题干/)
})

test('extractTextFromDocx：store 与 deflate 两种 ZIP 都能解出文档并解析出试卷', async () => {
  const documentXml =
    '<w:document><w:body>' +
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>2024 山东省考 A 卷</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>## 给定资料</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>给定资料 1 原文</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>## 题目</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>### Q1 归纳概括（15 分）</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>题干: 请概括主要做法。</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>要求:</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>- 全面准确</w:t></w:r></w:p>' +
    '</w:body></w:document>'

  for (const method of [0, 8]) {
    const buffer = buildZip(
      [
        { name: '[Content_Types].xml', content: '<Types/>' },
        { name: 'word/document.xml', content: documentXml }
      ],
      method
    )
    const text = await extractTextFromDocx(buffer)
    const parsed = parsePaperDocument(text)
    assert.equal(parsed.ok, true, `method=${method}: ` + JSON.stringify(parsed.errors))
    assert.equal(parsed.paper.title, '2024 山东省考 A 卷')
    assert.equal(parsed.questions.length, 1)
    assert.equal(parsed.questions[0].total_score, 15)
    assert.equal(parsed.questions[0].stem, '请概括主要做法。')
    assert.deepEqual(parsed.questions[0].requirements, ['全面准确'])
  }
})

test('非 docx 的压缩包（缺 word/document.xml）明确报 DOCX_NO_DOCUMENT', async () => {
  const buffer = buildZip([{ name: 'hello.txt', content: 'not a docx' }], 0)
  await assert.rejects(() => extractTextFromDocx(buffer), (error) => {
    assert.equal(error.code, PAPER_DOC_CODES.DOCX_NO_DOCUMENT)
    return true
  })
})

/* ------------------------------------------------------------------ */
/* 文件分派                                                             */
/* ------------------------------------------------------------------ */

test('fileExtension 与不支持格式的拒绝', async () => {
  assert.equal(fileExtension('2024山东A卷.DOCX'), '.docx')
  assert.equal(fileExtension('试卷.md'), '.md')
  assert.equal(fileExtension('试卷.PDF'), '.pdf')
  assert.equal(fileExtension('试卷.DOC'), '.doc')
  assert.equal(fileExtension('无扩展名'), '')

  const result = await readPaperDocumentFile(fakeFile('试卷.rtf', 'irrelevant'))
  assert.equal(result.ok, false)
  assert.equal(result.errors[0].code, PAPER_DOC_CODES.UNSUPPORTED_FILE)
  assert.match(result.errors[0].message, /\.docx \/ \.doc \/ \.pdf/)
})

test('readPaperDocumentFile：.md / .txt 走文本解析；.docx 走 ZIP 解压', async () => {
  const md = await readPaperDocumentFile(fakeFile('试卷.md', PAPER_DOC_SAMPLE))
  assert.equal(md.ok, true, JSON.stringify(md.errors))
  assert.equal(md.questions.length, 2)

  const txt = await readPaperDocumentFile(
    fakeFile('试卷.txt', '# 测试卷\n## 题目\n### Q1 综合分析（20 分）\n题干: 谈谈理解\n')
  )
  assert.equal(txt.ok, true, JSON.stringify(txt.errors))
  assert.equal(txt.questions[0].question_type, 'analysis')

  const xml = '<w:document><w:body><w:p><w:r><w:t># 测试卷</w:t></w:r></w:p><w:p><w:r><w:t>### Q1 归纳概括（10 分）</w:t></w:r></w:p><w:p><w:r><w:t>题干: 题干内容</w:t></w:r></w:p></w:body></w:document>'
  const buffer = buildZip([{ name: 'word/document.xml', content: xml }], 8)
  const file = {
    name: '试卷.docx',
    async arrayBuffer() {
      return buffer
    },
    async text() {
      throw new Error('docx 不应走 text()')
    }
  }
  const docx = await readPaperDocumentFile(file)
  assert.equal(docx.ok, true, JSON.stringify(docx.errors))
  assert.equal(docx.questions[0].total_score, 10)
})

/* ------------------------------------------------------------------ */
/* 页面与文档契约                                                       */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* PDF（文字版）：坐标重排 + 文本提取                                     */
/* ------------------------------------------------------------------ */

/** 构造最小带文字层的 PDF（Helvetica + ASCII 文本），用于验证 pdfjs 抽取 */
function buildSimplePdf(lines) {
  const escape = (text) =>
    String(text)
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)')
  const bodyLines = ['BT', '/F1 12 Tf', '72 720 Td']
  lines.forEach((line, index) => {
    if (index > 0) bodyLines.push('0 -18 Td')
    bodyLines.push(`(${escape(line)}) Tj`)
  })
  bodyLines.push('ET')
  const stream = bodyLines.join('\n')

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`
  ]

  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return new TextEncoder().encode(pdf).buffer
}

test('pdfItemsToText：按 y 降序分行、行内按 x 拼接，英文间距补空格、中文不加空格', () => {
  const items = [
    { str: '第二行', transform: [1, 0, 0, 1, 72, 700], width: 36, height: 12 },
    { str: '第一行', transform: [1, 0, 0, 1, 72, 720], width: 36, height: 12 },
    { str: 'Hello', transform: [1, 0, 0, 1, 72, 680], width: 30, height: 12 },
    { str: 'world', transform: [1, 0, 0, 1, 110, 680], width: 30, height: 12 }
  ]
  const text = pdfItemsToText(items)
  assert.equal(text, '第一行\n第二行\nHello world')
})

test('extractTextFromPdf：能从带文字层的 PDF 抽出全文文本', async () => {
  const buffer = buildSimplePdf(['Hello PDF Paper', 'Line two of the paper'])
  const text = await extractTextFromPdf(buffer)
  assert.match(text, /Hello PDF Paper/)
  assert.match(text, /Line two of the paper/)
})

test('extractTextFromPdf：没有文字层的 PDF（扫描/图片版）明确报 PDF_NO_TEXT', async () => {
  const buffer = buildSimplePdf([])
  await assert.rejects(() => extractTextFromPdf(buffer), (error) => {
    assert.equal(error.code, PAPER_DOC_CODES.PDF_NO_TEXT)
    assert.match(error.message, /扫描|图片|文字层/)
    return true
  })
})

test('readPaperDocumentFile：PDF 走文字抽取后进入同一解析器（不会报 UNSUPPORTED_FILE）', async () => {
  const buffer = buildSimplePdf(['My Paper Title', 'some content here'])
  const file = {
    name: '试卷.pdf',
    async arrayBuffer() {
      return buffer
    },
    async text() {
      throw new Error('PDF 不应走 text()')
    }
  }
  const result = await readPaperDocumentFile(file)
  assert.equal(result.format, '.pdf')
  assert.equal(result.parsed === undefined, true)
  // 第一行非空行作为试卷标题（PDF 常见写法）；无题目只提醒不拦解析，确认导入前才校验
  assert.equal(result.paper.title, 'My Paper Title')
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.ok(result.warnings.some((e) => e.code === PAPER_DOC_CODES.NO_QUESTIONS))
  assert.ok(validateForImport(result).errors.some((e) => e.code === PAPER_DOC_CODES.NO_QUESTIONS))
  assert.ok(!result.errors.some((e) => e.code === PAPER_DOC_CODES.UNSUPPORTED_FILE))
})

test('文档录入唯一入口：上传原件（含 .pdf）进规则清洗成标准包，不再有独立上传解析面板', () => {
  const page = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminAssignments.jsx'), 'utf8')
  assert.match(page, /import AdminCleanPanel from '\.\/AdminCleanPanel\.jsx'/, '试卷库文档录入应使用清洗面板')
  assert.ok(!/AdminDocImportPanel/.test(page), '不再保留与清洗重叠的上传文档导入面板')
  const source = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminCleanPanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(source, /extractPaperDocumentText/, '文档清洗应复用文档解析模块')
  assert.match(source, /PAPER_DOC_EXTENSIONS\.join\(','\)/, '文件选择按支持的扩展名过滤')
  assert.match(source, /<Upload[\s\S]{0,240}multiple/, '文件选择应使用 antd Upload 多选')
  assert.match(source, /ensurePdfWorker/, 'PDF 解析前应初始化同源 worker')
  assert.match(source, /cleanPaperSource\(text, \{ file: file\.name/, '读出的文本先按规则清洗成标准包')
  // 每个文件有独立的 job 状态（key），可单独移除/确认，不互相覆盖
  assert.match(source, /function newJob/)
  assert.match(source, /jobs\.map\(/)
  assert.match(source, /function removeJob\(/)
})

test('解析阶段不设长度/数量上限：长标题/长题干/长资料仍能解析预览', () => {
  const longTitle = '标'.repeat(400)
  const longMaterial = '材'.repeat(5000)
  const longStem = '请根据给定资料概括主要做法，'.repeat(200)
  const text = [
    '# ' + longTitle,
    '## 给定资料',
    longMaterial,
    '### Q1 归纳概括（15 分）',
    '题干: ' + longStem,
    ''
  ].join('\n')
  const parsed = parsePaperDocument(text)
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors))
  assert.equal(parsed.paper.title, longTitle)
  assert.equal(parsed.paper.material_text, longMaterial)
  assert.equal(parsed.questions[0].stem, longStem)

  // 很长的行若以题号起头也仍可识别为下一题（旧版 120 字截断守卫已移除）
  const longHeading = 'Q2 综合分析 谈谈对“先行后列”的理解。' + '补充说明'.repeat(40) + '（20 分）'
  assert.equal(detectQuestionHeading(longHeading).questionNo, 'Q2')
})

test('PDF/解析册版式：题号与分值分行、题目标题后直接跟「题 目」标签、分值粘在题干句尾都能提取', () => {
  const text = [
    '山东省考申论真题解析与判分标准',
    '',
    'Q1 归纳概括',
    'F市如何实现从“能办”到“方便办”“高效办” 15 分',
    '',
    '题 目',
    '',
    '请根据“给定资料 1”，概括 F 市如何实现“从过去的‘能办’到现在的‘方便办’‘高效办’”。',
    '',
    '要求：全面、准确、有条理，不超过 250 字。',
    '',
    'Q2 词句理解',
    '谈谈对“点燃了乡村文化振兴的星火”的理解20 分',
    '',
    '题 目',
    '',
    '请根据“给定资料 2”，谈谈对划线句子“点燃了乡村文化振兴的星火”的理解。',
    '',
    '要求：理解准确，分析透彻，条理清晰；不超过 300 字。',
    '',
    'Q3 应用文',
    '',
    '题目',
    '',
    '起草一份倡议书。（25分）',
    '',
    '要求：',
    '1. 内容具体',
    '2. 不超过 400 字',
    '',
    'Q4 文章论述',
    '',
    '题 目',
    '',
    '请结合全部给定资料，自拟题目，写一篇文章。',
    '',
    '要求：（1）观点明确；（4）字数 1000',
    '—1200 字。',
    ''
  ].join('\n')
  const result = parsePaperDocument(text)
  assert.equal(result.errors.length, 0, JSON.stringify(result.errors))
  assert.equal(result.ok, true)
  assert.ok(
    result.warnings.some((w) => w.code === PAPER_DOC_CODES.QUESTION_SCORE_MISSING && w.question_no === 'Q4'),
    'Q4 缺分值应作为提醒而非解析失败'
  )
  assert.equal(result.questions.length, 4)
  assert.equal(result.questions[3].total_score, null, '缺分值保持 null，不猜')
  const [q1, q2, q3, q4] = result.questions

  assert.equal(q1.total_score, 15)
  assert.equal(q1.question_type, 'summary')
  assert.equal(q1.word_limit, 250)
  assert.equal(q1.title, '归纳概括')
  assert.match(q1.stem, /^F市如何实现从“能办”/)
  assert.match(q1.stem, /请根据“给定资料 1”/)
  assert.ok(!/15\s*分/.test(q1.stem), '分值标记应从题干中移除')

  assert.equal(q2.total_score, 20)
  assert.equal(q2.question_type, 'analysis')
  assert.equal(q2.word_limit, 300)
  assert.match(q2.stem, /^谈谈对“点燃了乡村文化振兴的星火”的理解/)
  assert.ok(!/20\s*分/.test(q2.stem))

  assert.equal(q3.total_score, 25)
  assert.equal(q3.question_type, 'execution')
  assert.equal(q3.word_limit, 400)
  assert.deepEqual(q3.requirements, ['内容具体', '不超过 400 字'])
  assert.equal(q3.stem, '起草一份倡议书。')

  assert.equal(q4.word_limit, 1200, '字数 1000—1200 字跨行时取上限 1200')
  assert.equal(q4.question_type, 'essay')

  // 分值单独成行（紧跟题目标题）：也能收到题目上
  const scoreLine = parsePaperDocument(
    ['# 试卷', 'Q1 归纳概括', '（15 分）', '题干：请概括主要做法。', '要求：不超过 200 字。', ''].join('\n')
  )
  assert.equal(scoreLine.ok, true, JSON.stringify(scoreLine.errors))
  assert.equal(scoreLine.questions[0].total_score, 15)
  assert.equal(scoreLine.questions[0].word_limit, 200)

  // 全角数字（OCR/排版常见）：１５ 分也能识别
  const fullWidth = parsePaperDocument(
    ['# 试卷', 'Q1 归纳概括（１５ 分）', '题干：请概括主要做法。', ''].join('\n')
  )
  assert.equal(fullWidth.ok, true, JSON.stringify(fullWidth.errors))
  assert.equal(fullWidth.questions[0].total_score, 15)
})

test('分值只在明确写「N 分」时读取；描述性「丢 1 分 / 每题 2 分」不误判，也不猜', () => {
  const text = [
    '# 测试卷',
    'Q1 归纳概括',
    '题干：请谈谈对“先行后列”的理解。',
    '要求：不超过 200 字，写成三段的每题 2 分，漏点丢 1 分。',
    '参考答案：略',
    ''
  ].join('\n')
  const result = parsePaperDocument(text)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.ok(result.warnings.some((w) => w.code === PAPER_DOC_CODES.QUESTION_SCORE_MISSING))
  assert.equal(result.questions[0].total_score, null)
})

test('解析册非题目行过滤：章节号「1.3大作文…」、时间表「…分钟」、自评表「①…＋…」不当题目', () => {
  assert.equal(detectQuestionHeading('1.3大作文：先定档，再在档内浮动'), null)
  assert.equal(detectQuestionHeading('Q1 概括15 20 分钟读材料 8 分钟'), null)
  assert.equal(detectQuestionHeading('Q1 ①打包办②数据共享主动办③压缩一窗办'), null)
  assert.equal(detectQuestionHeading('Q4立意准度 ＋ 分论点递进 ＋ 论证密度'), null)
  assert.equal(detectQuestionHeading('Q1 归纳概括（15 分）').questionNo, 'Q1')
})

test('同一文档含多套试卷（Q1-Q4 重复）时明确提醒只保留一套', () => {
  const text = [
    '# 2024 山东申论真题解析',
    '## 材料一',
    '材料内容',
    'Q1 归纳概括（15 分）',
    '题干：第一套第一题',
    'Q1 归纳概括（15 分）',
    '题干：第二套第一题',
    ''
  ].join('\n')
  const result = parsePaperDocument(text)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.ok(result.warnings.some((w) => /重复题号/.test(w.message)))
})

test('解析册/扫描版常见版式：材料一/【题目一】交替出现，分值/题型/字数从题干与要求推断并留痕', () => {
  const text = [
    '2024年山东省考申论真题',
    '材料一',
    '“非现场执法”减少了无效执法和无差别检查，高效使用执法力量。',
    '【题目一】',
    '根据“给定资料1”，谈谈G省是如何通过非现场执法实现高效精准执法的。（15分）',
    '要求：',
    '（1）全面、准确、有条理；',
    '（2）不超过250字。',
    '材料二',
    'F市推进政务服务改革，群众办事从“能办”到“好办”。',
    '题目二：请根据“给定资料2”，概括F市政务服务改革的主要做法。（20分）',
    '要求：',
    '（1）全面准确；',
    '（2）不超过300字。',
    ''
  ].join('\n')
  const result = parsePaperDocument(text)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.questions.length, 2)

  const q1 = result.questions[0]
  assert.equal(q1.question_no, 'Q1')
  assert.equal(q1.question_type, 'analysis')
  assert.equal(q1.total_score, 15)
  assert.equal(q1.word_limit, 250)
  assert.match(q1.stem, /非现场执法/)
  assert.deepEqual(q1.requirements, ['全面、准确、有条理；', '不超过250字。'])

  const q2 = result.questions[1]
  assert.equal(q2.question_no, 'Q2')
  assert.equal(q2.question_type, 'summary')
  assert.equal(q2.total_score, 20)
  assert.equal(q2.word_limit, 300)

  // 两段材料都进入共享给定资料，而不是被题干吞掉
  assert.match(result.paper.material_text, /材料一/)
  assert.match(result.paper.material_text, /材料二/)
  assert.match(result.paper.material_text, /F市推进政务服务改革/)
  assert.ok(result.warnings.some((w) => /推断/.test(w.message)), '推断出的字段应有提醒')
})

test('材料标题与普通题干的区分：短行「材料二」才切段，题干里的「材料二……」不切段', () => {
  assert.equal(detectMaterialHeading('材料二'), '二')
  assert.equal(detectMaterialHeading('【材料三】'), '三')
  assert.equal(detectMaterialHeading('给定资料 2'), '2')
  assert.equal(detectMaterialHeading('材料二 F市……'), '')
  assert.equal(detectMaterialHeading('材料二 F市……', { allowInline: true }), '二')
  assert.equal(
    parsePaperDocument(
      ['# 卷', '材料一', '正文', '【题目一】', '阅读材料二后回答问题（10分）', '要求:', '- 准确'].join('\n')
    ).questions.length,
    1
  )
})

test('detectQuestionHeading：兼容 OCR 误形题号、中文序号与丢失题号（题型+分值）', () => {
  assert.equal(detectQuestionHeading('QT1 归纳概括〈15 分 )').questionNo, 'Q1')
  assert.equal(detectQuestionHeading('QT1 归纳概括〈15 分 )').headingScore, 15)
  assert.equal(detectQuestionHeading('QI 归纳概括（15 分）').questionNo, 'Q1')
  assert.equal(detectQuestionHeading('Q 2 综合分析（20 分）').questionNo, 'Q2')
  assert.equal(detectQuestionHeading('第二题 提出对策（25 分）').questionNo, 'Q2')

  const cn = detectQuestionHeading('一、归纳概括（15 分）')
  assert.equal(cn.questionNo, 'Q1')
  assert.equal(cn.type, 'summary')
  assert.equal(cn.headingScore, 15)

  const bare = detectQuestionHeading('归纳概括（15 分）', { requireEvidence: true })
  assert.equal(bare.questionNo, '')
  assert.equal(bare.autoNumber, true)
  assert.equal(bare.type, 'summary')

  // 误伤防护：要求列表 / 题干句 / 目录行 / 年份行都不算题目标题
  assert.equal(detectQuestionHeading('1. 全面准确有条理', { requireEvidence: true }), null)
  assert.equal(detectQuestionHeading('请分析材料中提到的做法（15 分）', { requireEvidence: true }), null)
  assert.equal(detectQuestionHeading('Q1 归纳概括 ｜ Q2 词句理解 ｜ Q3 应用文'), null)
  assert.equal(detectQuestionHeading('2024 年山东省公务员录用考试《申论》A 类'), null)
  // 题号式但无题型/分值证据时，不把编号列表当新题
  assert.equal(detectQuestionHeading('1. 全面准确', { requireEvidence: true }), null)
})

test('纯文本 OCR 形态：多个题目（无 ### 标记、QT1/Q2 混排、误形括号与空格）能逐题拆出', () => {
  const ocrText = [
    '2024 山东省考 A 卷申论真题',
    '给定资料',
    '材料一 F 市推进政务服务改革，' + '群众办事更方便。'.repeat(4),
    'Q2 归纳概括（15 分）',
    '题 干 : 请 根据 给 定 资 料 2， 概 括 有 效 做 法 。',
    '要 求 :',
    '1. 全 面 准 确 有 条 理',
    '2. 不 超 过 250 字',
    '参 考 答 案 : 一 是 业 务 打 包 办 ； 二 是 数 据 共 享 主 动 办 。',
    '',
    'QT2 综合分析 〈20 分 )',
    '题 干 : 谈 谈 对 " 先 行 后 列 " 的 理 解 。',
    '参 考 答 案 : 先 试 点 再 推 广 ， 降 低 风 险 。',
    ''
  ].join('\n')
  const result = parsePaperDocument(normalizeOcrText(ocrText))
  // 本题以「材料一…」作为材料；第一题题号是 Q2，最后应为两道题（第二题自动接续为 Q3）
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.paper.title, '2024山东省考A卷申论真题')
  assert.equal(result.questions.length, 2)
  assert.equal(result.questions[0].question_no, 'Q2')
  assert.equal(result.questions[0].total_score, 15)
  assert.equal(result.questions[0].question_type, 'summary')
  assert.match(result.questions[0].stem, /请根据给定资料2/)
  assert.deepEqual(result.questions[0].requirements, ['全面准确有条理', '不超过250字'])
  assert.equal(result.questions[1].question_type, 'analysis')
  assert.equal(result.questions[1].total_score, 20)
  assert.match(result.questions[1].stem, /谈谈对/)
})

test('纯文本多题：「要求列表里 1. xxx」不会被拆成新题目', () => {
  const text = [
    '# 试卷',
    '## 给定资料',
    '材料正文',
    'Q1 提出对策（20 分）',
    '题干: 就如何做好社区治理提出建议。',
    '要求:',
    '1. 针对性强',
    '2. 条理清晰（20 分）',
    '3. 不超过 400 字',
    'Q2 文章论述（40 分）',
    '题干: 围绕基层治理写一篇文章。'
  ].join('\n')
  const result = parsePaperDocument(text)
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.questions.length, 2)
  assert.equal(result.questions[0].question_no, 'Q1')
  assert.equal(result.questions[0].requirements.length, 3)
  assert.equal(result.questions[1].question_no, 'Q2')
})

test('扫描版 PDF 无文字层时自动本机 OCR，OCR 文本直接进入清洗', () => {
  const source = readFileSync(path.join(ROOT, 'src', 'features', 'imaging', 'pdfOcr.js'), 'utf8')
  assert.match(source, /text:\s*normalizedText/, 'OCR 结果应携带识别文字')
  const panel = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminCleanPanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(panel, /error\.code === 'PDF_NO_TEXT'/, '识别无文字层 PDF 后回退 OCR')
  assert.match(panel, /recognizeScannedPdfToText\(buffer/, '调用本机 OCR 识别扫描页')
  assert.match(panel, /progress: info\.text/, 'OCR 进度展示')
  assert.match(panel, /cleanPaperSource\(text, \{ file: file\.name/, 'OCR 文本仍走清洗后经人工确认入库')
})

test('paperDocImport 模块导出接口齐全且不依赖 node:* 模块（浏览器可用）', () => {
  const source = readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperDocImport.js'), 'utf8')
  assert.ok(!/from ['"]node:/.test(source), '浏览器端模块不得 import node:*')
  assert.ok(!/require\(/.test(source), '浏览器端模块不得使用 require')
  assert.match(source, /export function parsePaperDocument/)
  assert.match(source, /export async function extractTextFromDocx/)
  assert.match(source, /export async function extractTextFromDoc/)
  assert.match(source, /export async function extractTextFromPdf/)
  assert.match(source, /export async function readPaperDocumentFile/)
})

/* ------------------------------------------------------------------ */
/* .doc（Word 97-2003 二进制）：OLE 复合文档 + 分片表                   */
/* ------------------------------------------------------------------ */

/** 构造最小 OLE 复合文档 .doc（WordDocument + 1Table + Clx 分片表，UTF-16LE 正文） */
function buildMinimalDocBuffer(text) {
  const sectorSize = 512
  const textBytes = Buffer.from(text, 'utf16le')
  const textStart = 0x800
  const wordSize = 4096
  const word = Buffer.alloc(wordSize)
  word.writeUInt16LE(0xa5ec, 0) // wIdent
  word.writeUInt16LE(0x00c1, 2) // nFib
  word.writeUInt16LE(0x0200, 0x0a) // fWhichTblStm → 1Table
  word.writeUInt32LE(textStart, 0x18) // fcMin
  word.writeUInt32LE(textStart + textBytes.length, 0x1c) // fcMac
  textBytes.copy(word, textStart)

  // Clx: 0x02 + lcb + PlcPcd（CPs [0, charCount] + 1 个 PCD；未压缩 fc = textStart）
  const plc = Buffer.alloc(4 * 2 + 8)
  plc.writeUInt32LE(0, 0)
  plc.writeUInt32LE(text.length, 4)
  plc.writeUInt32LE(textStart, 8 + 2)
  const clx = Buffer.alloc(5 + plc.length)
  clx[0] = 0x02
  clx.writeUInt32LE(plc.length, 1)
  plc.copy(clx, 5)

  const table = Buffer.alloc(4096)
  clx.copy(table, 0)
  word.writeUInt32LE(0, 0x01a2) // fcClx
  word.writeUInt32LE(clx.length, 0x01a6) // lcbClx

  const sectorCount = 18
  const file = Buffer.alloc(sectorSize + sectorCount * sectorSize)
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(file, 0)
  file.writeUInt16LE(0x003e, 24)
  file.writeUInt16LE(3, 26)
  file.writeUInt16LE(0xfffe, 28)
  file.writeUInt16LE(9, 30)
  file.writeUInt16LE(6, 32)
  file.writeUInt32LE(1, 44) // numFatSectors
  file.writeUInt32LE(1, 48) // firstDirSector
  file.writeUInt32LE(4096, 56) // mini cutoff
  file.writeUInt32LE(0xfffffffe, 60)
  file.writeUInt32LE(0xfffffffe, 68)
  for (let i = 0; i < 109; i += 1) file.writeUInt32LE(i === 0 ? 0 : 0xffffffff, 76 + i * 4)

  const fatInit = new Array(128).fill(0xffffffff)
  fatInit[0] = 0xfffffffd
  fatInit[1] = 0xfffffffe
  for (let i = 2; i < 9; i += 1) fatInit[i] = i + 1
  fatInit[9] = 0xfffffffe
  for (let i = 10; i < 17; i += 1) fatInit[i] = i + 1
  fatInit[17] = 0xfffffffe
  fatInit.forEach((v, i) => file.writeUInt32LE(v, 512 + i * 4))

  const dirOff = 1024
  function writeDirEntry(index, name, type, start, size) {
    const off = dirOff + index * 128
    for (let i = 0; i < name.length; i += 1) file.writeUInt16LE(name.charCodeAt(i), off + i * 2)
    file.writeUInt16LE((name.length + 1) * 2, off + 64)
    file.writeUInt8(type, off + 66)
    file.writeUInt8(1, off + 67)
    file.writeUInt32LE(0xffffffff, off + 68)
    file.writeUInt32LE(0xffffffff, off + 72)
    file.writeUInt32LE(0xffffffff, off + 76)
    file.writeUInt32LE(start, off + 116)
    file.writeUInt32LE(size, off + 120)
    file.writeUInt32LE(0, off + 124)
  }
  writeDirEntry(0, 'Root Entry', 5, 0xfffffffe, 0)
  writeDirEntry(1, 'WordDocument', 2, 2, wordSize)
  writeDirEntry(2, '1Table', 2, 10, 4096)

  word.copy(file, 512 + 2 * 512)
  table.copy(file, 512 + 10 * 512)
  return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)
}

test('.doc（Word 97-2003 二进制）能抽取正文并走同一套试卷解析', async () => {
  const docText = '2024山东省考申论A卷\rQ1 归纳概括（15分）\r题干：请概括主要做法。\r要求：不超过250字。\r参考答案：略'
  const buffer = buildMinimalDocBuffer(docText)
  const text = await extractTextFromDoc(buffer)
  assert.match(text, /2024山东省考申论A卷/)
  assert.match(text, /Q1 归纳概括（15分）/)
  assert.match(text, /题干：请概括主要做法。/)
  assert.ok(!text.includes('\r'), 'Word 段落标记应转成换行')

  const file = {
    name: '试卷.doc',
    async arrayBuffer() {
      return buffer
    },
    async text() {
      throw new Error('.doc 不应走 text()')
    }
  }
  const parsed = await readPaperDocumentFile(file)
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors))
  assert.equal(parsed.format, '.doc')
  assert.equal(parsed.paper.title, '2024山东省考申论A卷')
  assert.equal(parsed.questions.length, 1)
  assert.equal(parsed.questions[0].question_no, 'Q1')
  assert.equal(parsed.questions[0].total_score, 15)
  assert.equal(parsed.questions[0].stem, '请概括主要做法。')
  assert.deepEqual(parsed.questions[0].requirements, ['不超过250字。'])
  assert.equal(parsed.questions[0].reference_answer, '略')
})

test('.doc 兼容改名的 RTF / HTML / docx，且非法文件明确报 DOC_INVALID', async () => {
  const rtf = '{\\rtf1\\ansi\\ansicpg936 \\u' + '题'.charCodeAt(0) + '?\\u' + '目'.charCodeAt(0) + '?\\par \\u' + '题'.charCodeAt(0) + '?\\u' + '干'.charCodeAt(0) + '?}'
  const rtfText = await extractTextFromDoc(new TextEncoder().encode(rtf).buffer)
  assert.match(rtfText, /题目/)
  assert.match(rtfText, /题干/)
  assert.ok(rtfText.includes('\n'))

  const html = '<html><body><p>试卷标题</p><p>Q1 归纳概括（15 分）</p></body></html>'
  const htmlText = await extractTextFromDoc(new TextEncoder().encode(html).buffer)
  assert.match(htmlText, /试卷标题/)
  assert.match(htmlText, /Q1 归纳概括/)

  const xml = '<w:document><w:body><w:p><w:r><w:t># 改名 docx</w:t></w:r></w:p></w:body></w:document>'
  const zip = buildZip([{ name: 'word/document.xml', content: xml }], 8)
  const zipText = await extractTextFromDoc(zip)
  assert.match(zipText, /改名 docx/)

  await assert.rejects(
    () => extractTextFromDoc(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer),
    (error) => error.code === PAPER_DOC_CODES.DOC_INVALID && /不是可识别的 \.doc/.test(error.message)
  )
})

test('.doc 扩展名纳入支持范围，清洗面板按统一扩展名列表展示支持格式', async () => {
  const { PAPER_DOC_EXTENSIONS } = await import('../../../src/features/paper/paperDocImport.js')
  assert.ok(PAPER_DOC_EXTENSIONS.includes('.doc'), '.doc 应在支持扩展名列表中')
  const panel = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminCleanPanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(panel, /支持 \{PAPER_DOC_EXTENSIONS\.join\(' \/ '\)\}/, '界面按统一扩展名列表展示支持格式')
})

test('pdfBrowser 用同源 ?url 资源提供 worker，不走 CDN', () => {
  const source = readFileSync(path.join(ROOT, 'src', 'features', 'imaging', 'pdfBrowser.js'), 'utf8')
  assert.match(source, /pdf\.worker\.min\.js\?url/, 'worker 应作为同源静态资源打包')
  assert.ok(!/https?:\/\//.test(source), '不得从外链/CDN 加载 worker')
})

test('字数要求为区间时取上限；只有下限不当作上限；年份区间不误判', () => {
  assert.equal(wordLimitFromText('字数 1000—1200 字'), 1200)
  assert.equal(wordLimitFromText('800-1000字'), 1000, '没有「字数」前缀的裸区间也取上限')
  assert.equal(wordLimitFromText('1000～1200字之间'), 1200)
  assert.equal(wordLimitFromText('不超过 250 字'), 250)
  assert.equal(wordLimitFromText('250字以内'), 250)
  assert.equal(wordLimitFromText('不少于 1000 字'), null, '只有下限时不当作上限')
  assert.equal(wordLimitFromText('2024—2025 年'), null, '不得把年份区间误当字数')

  const parsed = parsePaperDocument(
    ['# 试卷', 'Q5 文章写作', '题干：围绕……自拟题目，写一篇文章。', '要求：1000—1200字', ''].join('\n')
  )
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors))
  assert.equal(parsed.questions[0].word_limit, 1200)
})
