import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { pageText } from './_helpers/source.mjs'
import {
  normalizeOcrText,
  parsePaperDocument
} from '../../../src/features/paper/paperDocImport.js'
import {
  MAX_OCR_PAGES,
  PDF_OCR_CODES,
  PDF_OCR_JPEG_QUALITY,
  TARGET_PDF_RASTER_WIDTH
} from '../../../src/features/imaging/pdfOcr.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

test('normalizeOcrText：删除紧邻中文的空格与标点前空格，保留英文词间空格与换行', () => {
  const raw = '题 干 : 请 根据 给 定 资料 1， 概 括 F 市 如 何 实现\n参考 答案 : Hello world 中文 内容 。\n\n第 二 行'
  const out = normalizeOcrText(raw)
  assert.match(out, /题干:请根据给定资料1，概括F市如何实现/)
  assert.match(out, /参考答案:\s*Hello world中文内容。/)
  assert.match(out, /\n\n/)
  assert.match(out, /第二行/)
})

test('OCR 文本（带字间空格 + 〈15 分) 误形括号）归一后能通过结构解析', () => {
  const ocrRaw = [
    '2024 山东 省 考 A 卷',
    '',
    'Q1 归纳 概括 〈15 分 )',
    '题 干 : 请 根据 给 定 资料 1， 概 括 F 市 如 何 实 现 从 能 办 到 方 便 办 。',
    '要求 :',
    '- 全面 准确 有条理',
    '- 不超过 250 字',
    '参 考 答 案 : 一 是 业务 打包 办 ， 二 是 数据 共享 主动 办 。',
    ''
  ].join('\n')
  const result = parsePaperDocument(normalizeOcrText(ocrRaw))
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.paper.title, '2024山东省考A卷')
  assert.equal(result.questions.length, 1)
  assert.equal(result.questions[0].question_no, 'Q1')
  assert.equal(result.questions[0].question_type, 'summary')
  assert.equal(result.questions[0].total_score, 15)
  assert.equal(result.questions[0].word_limit, 250)
  assert.ok(result.warnings.some((w) => /字数上限/.test(w.message)))
  assert.match(result.questions[0].stem, /请根据给定资料1/)
  assert.match(result.questions[0].reference_answer, /业务打包办/)
})

test('OCR 文本仍走同一套解析：缺标题/缺题干/缺分值/无题目只提醒不拦解析，确认导入前才校验', () => {
  const noTitle = parsePaperDocument(normalizeOcrText('题 干 : 只有一道题的题干'))
  assert.equal(noTitle.ok, true, JSON.stringify(noTitle.errors))
  assert.ok(noTitle.warnings.some((e) => e.code === 'NO_QUESTIONS'))
  assert.ok(!noTitle.errors.some((e) => e.code === 'NO_QUESTIONS'))
})

test('pdfOcr 常量：不设页数上限、渲染宽度与 JPEG 质量在合理范围', () => {
  assert.equal(MAX_OCR_PAGES, null, '解析阶段不设 OCR 页数上限')
  assert.equal(PDF_OCR_CODES.OCR_UNSUPPORTED, 'OCR_UNSUPPORTED')
  assert.ok(TARGET_PDF_RASTER_WIDTH >= 1200 && TARGET_PDF_RASTER_WIDTH <= 2000)
  assert.ok(PDF_OCR_JPEG_QUALITY > 0.6 && PDF_OCR_JPEG_QUALITY <= 0.95)
})

test('扫描版 PDF 路径：只做本机页面渲染 + 云端 OCR，不再内置 tesseract/外链/密钥', () => {
  const source = readFileSync(path.join(ROOT, 'src', 'features', 'imaging', 'pdfOcr.js'), 'utf8')
  assert.ok(!/from ['"]node:/.test(source), '浏览器 OCR 模块不得 import node:*')
  assert.ok(!/https?:\/\//.test(source), 'OCR 不得访问外链/CDN')
  assert.ok(!/api[_-]?key|secret|token/i.test(source), 'OCR 路径不应包含任何密钥/凭据')
  assert.ok(!/tesseract\.js/.test(source), '浏览器端不再加载 tesseract.js')
  assert.match(source, /import \{ ocrRecognize \} from '\.\.\/\.\.\/lib\/api\.js'/, 'OCR 调用云端统一接口（前端 api 客户端仍在 lib）')
  assert.match(source, /ocrRecognize\(\[dataUrl\], \{ purpose: 'rubric_pdf' \}\)/, '扫描页以 rubric_pdf 用途上传云端识别')
  assert.match(source, /toDataURL\('image\/jpeg', PDF_OCR_JPEG_QUALITY\)/, '页面渲染为 JPEG data URL 供云端识别')
  assert.match(source, /pdfjs\.getDocument/, '仍使用 pdfjs 渲染扫描页')
})

test('vite.config 不再输出 tessdata 浏览器 OCR 运行文件', () => {
  const config = readFileSync(path.join(ROOT, 'vite.config.js'), 'utf8')
  assert.ok(!/tessdata/.test(config), '前端构建不再输出 tessdata')
  assert.ok(!/tesseractStaticAssets|emitFile/.test(config), '不再复制浏览器 OCR 运行文件')
  assert.match(config, /plugins: \[react\(\)\]/, '仅保留 react 插件')
})

test('文档录入页：PDF_NO_TEXT 自动转云端 OCR，清洗后仍要逐题核对才入库', () => {
  const source = pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(source, /PDF_NO_TEXT/, '应识别无文字层 PDF 错误码')
  assert.match(source, /import\('\.\.\/\.\.\/features\/imaging\/pdfOcr\.js'\)/, '应按需动态加载 OCR 模块')
  assert.match(source, /recognizeScannedPdfToText/, '应调用扫描版 PDF OCR 入口')
  assert.match(source, /progress: info\.text/, 'OCR 识别进度应写回任务进度')
  assert.match(source, /云端 OCR/, '界面文案说明云端 OCR')
  // OCR 结果只是进入规则清洗 → 标准包预览，仍要管理员确认「并入试卷库」才写库
  assert.match(source, /cleanPaperSource\(text, \{ file: file\.name/, 'OCR 文本走同一套清洗流程')
  assert.match(source, /async function importPack/, '仍需管理员确认并入试卷库才写库')
  // 解析阶段不设页数上限
  assert.ok(!/最多识别前\s*30\s*页|最多\s*30\s*页/.test(source), '界面不应再宣称 30 页上限')
})

test('扫描版 PDF OCR 循环覆盖全部页面（无页数上限）', () => {
  const source = readFileSync(path.join(ROOT, 'src', 'features', 'imaging', 'pdfOcr.js'), 'utf8')
  assert.match(source, /export const MAX_OCR_PAGES = null/)
  assert.match(source, /maxPages === null \? totalPages : Math\.min\(totalPages, maxPages\)/)
  assert.match(source, /for \(let pageNo = 1; pageNo <= pageCount; pageNo \+= 1\)/, '应逐页识别全部页面')
  const pdf = readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperDocImport.js'), 'utf8')
  assert.match(pdf, /const totalPages = doc\.numPages/, 'PDF 文字层提取也不应限制页数')
})
