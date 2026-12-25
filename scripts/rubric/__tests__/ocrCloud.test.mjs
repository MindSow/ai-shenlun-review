import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { pageText } from './_helpers/source.mjs'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const ocr = require(path.join(ROOT, 'functions', 'api', 'lib', 'ocr', 'index.js'))
const vision = require(path.join(ROOT, 'functions', 'api', 'lib', 'ocr', 'vision.js'))
const tesseract = require(path.join(ROOT, 'functions', 'api', 'lib', 'ocr', 'tesseract.js'))
const registryLib = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'model', 'modelRegistry.js'))

const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/model.js')
const CLIENT = read('src/lib/api.js')
const SETTINGS = read('src/pages/admin/AdminSettings.jsx') + '\n' + read('src/features/admin/adminSettingsView.js')
const PDF_OCR = read('src/features/imaging/pdfOcr.js')
const ANSWER_OCR = read('src/features/imaging/answerOcr.js')
const PAPER_SUBMIT = read('src/pages/student/StudentPaperSubmit.jsx')
const GRADE_PAGE = pageText('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')
const CLEAN_PANEL = pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js')

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAFAAAAAoCAIAAADmAupWAAAAR0lEQVR4nO3PAQ0AIAzAsPs3DS5OMloF25zPzOuAbYbrDNcZrjNcZ7jOcJ3hOsN1husM1xmuM1xnuM5wneE6w3WG6wzXGa67T4NcrOV+4nwAAAAASUVORK5CYII='

test('OCR 模块：图片校验、文本归一、方案链选择与失败回退', async () => {
  const parsed = ocr.parseImageDataUrl(PNG_1PX)
  assert.equal(parsed.mime, 'image/png')
  assert.ok(Buffer.isBuffer(parsed.buffer) && parsed.buffer.length > 0)
  assert.throws(() => ocr.parseImageDataUrl('not-a-data-url'), (error) => error.code === 'OCR_INVALID_IMAGE')
  assert.throws(
    () => ocr.parseImageDataUrl('data:image/gif;base64,R0lGODlhAQABAIAAAAUEBA=='),
    (error) => error.code === 'OCR_INVALID_IMAGE'
  )

  assert.equal(ocr.normalizeOcrText('打 造 监 管 平 台 ， Hello world'), '打造监管平台， Hello world')
  assert.equal(ocr.normalizeOcrText('第 二 行\n\n\n\n第 三 行'), '第二行\n\n第三行')

  const settings = {
    mode: 'auto',
    vision: { endpoint: 'https://v.example', model: 'vl', apiKey: 'sk-test', configured: true }
  }
  assert.deepEqual(ocr.chooseOcrProviderChain('answer_image', settings), ['vision', 'tesseract'], '答题图片优先方案B并保留方案A兜底')
  assert.deepEqual(ocr.chooseOcrProviderChain('rubric_pdf', settings), ['tesseract', 'vision'], '印刷体/PDF 优先方案A并保留方案B兜底')
  assert.deepEqual(ocr.chooseOcrProviderChain('answer_image', { mode: 'tesseract' }), ['tesseract'])
  assert.throws(
    () => ocr.chooseOcrProviderChain('general', { mode: 'vision', vision: {} }),
    (error) => error.code === 'OCR_VISION_NOT_CONFIGURED'
  )

  const calls = []
  const result = await ocr.recognizeImages([PNG_1PX], {
    purpose: 'answer_image',
    settings,
    providers: {
      vision: async () => {
        calls.push('vision')
        throw new Error('视觉服务 500')
      },
      tesseract: async (image, ctx) => {
        calls.push('tesseract:' + ctx.purpose)
        return { text: '打 造 监 管 平 台' }
      }
    }
  })
  assert.deepEqual(calls, ['vision', 'tesseract:answer_image'], '方案B失败后自动回退方案A')
  assert.equal(result.provider, 'tesseract')
  assert.equal(result.text, '打造监管平台')
  assert.equal(result.pages.length, 1)
  assert.ok(result.warnings.length >= 1, '回退原因记入 warnings')

  await assert.rejects(
    () =>
      ocr.recognizeImages([PNG_1PX], {
        settings,
        providers: {
          vision: async () => {
            throw new Error('bad')
          },
          tesseract: async () => ({ text: '' })
        }
      }),
    (error) => error.code === 'OCR_FAILED' && Boolean(error.detail && error.detail.last_error)
  )

  await assert.rejects(
    () => ocr.recognizeImages([PNG_1PX, PNG_1PX, PNG_1PX, PNG_1PX], { settings }),
    (error) => error.code === 'OCR_TOO_MANY_IMAGES'
  )
})

test('方案B视觉模型：内容提取兼容字符串/数组/代码块；未配置时明确报错', async () => {
  assert.equal(vision.contentToText('```text\n识别结果\n```'), '识别结果')
  assert.equal(vision.contentToText([{ type: 'text', text: '第一行' }, { type: 'text', text: '第二行' }]), '第一行\n第二行')
  await assert.rejects(
    () => vision.recognizeWithVision(ocr.parseImageDataUrl(PNG_1PX), { settings: { vision: {} } }),
    (error) => error.code === 'OCR_VISION_NOT_CONFIGURED'
  )
  assert.ok(vision.TINY_PNG_DATA_URL.startsWith('data:image/png;base64,'))
  assert.match(vision.recognizeWithVision.toString(), /requestVision\(endpoint, apiKey/, '通过 OpenAI 兼容接口调用')
  assert.match(vision.readVisionMessage.toString(), /message/, '读取模型返回 message')
  assert.match(read('functions/api/lib/ocr/vision.js'), /fetch\(endpoint,/, '通过 OpenAI 兼容接口调用')
  assert.match(read('functions/api/lib/ocr/vision.js'), /image_url/, '以多模态 image_url 发送图片')
})

test('方案A：字库来自云函数依赖，本机 node_modules 可定位 4.0.0_best_int', () => {
  const dir = tesseract.resolveChiSimLangDir()
  assert.ok(dir.includes('4.0.0_best_int'), '应使用精简字库 best_int')
  assert.ok(existsSync(path.join(dir, 'chi_sim.traineddata.gz')))
  const fnPkg = JSON.parse(read('functions/api/package.json'))
  assert.equal(fnPkg.dependencies['tesseract.js'], '7.0.0')
  assert.equal(fnPkg.dependencies['tesseract.js-core'], '7.0.0')
  assert.ok(fnPkg.dependencies['@tesseract.js-data/chi_sim'], '云函数需声明中文字库依赖')
  assert.match(read('functions/api/lib/ocr/tesseract.js'), /createWorker\('chi_sim'/, '方案A使用 chi_sim')
  assert.match(read('functions/api/lib/ocr/tesseract.js'), /langPath: langDir/, '字库路径指向本地依赖，不走 CDN')
})

test('OCR 运行时设置来自模型注册表绑定与 OCR 模式，不再读取旧版 OCR 配置行', () => {
  const source = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/model.js')
  assert.ok(!/ocrConfigLib|readOcrConfigRow/.test(source), '旧版 OCR 配置逻辑已移除')
  assert.ok(!existsSync(path.join(ROOT, 'functions', 'api', 'lib', 'ocrConfig.js')), '旧版 ocrConfig 模块已删除')
  assert.match(source, /async function readOcrRuntimeSettings\(\)[\s\S]{0,600}modelRegistryLib\.resolveOcrRuntime\(/)

  const ocrRuntime = registryLib.resolveOcrRuntime(
    registryLib.newEmptyRegistry(),
    {
      OCR_VISION_ENDPOINT: 'https://vision.example/v1/chat/completions',
      OCR_VISION_MODEL: 'qwen3.8-flash',
      OCR_VISION_API_KEY: 'sk-' + 'v'.repeat(30)
    }
  )
  assert.equal(ocrRuntime.mode, 'auto')
  assert.equal(ocrRuntime.vision.configured, true)
  assert.equal(ocrRuntime.vision.source, 'env')

  const parsed = ocr.chooseOcrProviderChain('answer_image', ocrRuntime)
  assert.deepEqual(parsed, ['vision', 'tesseract'], '未绑定的 OCR 方案B 可用环境变量兜底')
})

test('前端接线：API 封装、应用设置模型管理页、扫描版 PDF 与作答图片均走云端 OCR', () => {
  assert.match(CLIENT, /export const ocrRecognize = \(images, options\) =>/, '前端统一 ocrRecognize')
  assert.match(CLIENT, /'ocr\.recognize'/)
  assert.match(CLIENT, /export const getModelConfig = \(\) => callRaw\('config\.model\.get'\)/)
  assert.match(CLIENT, /export const saveModelConfig = \(payload\) =>/)
  assert.match(CLIENT, /export const refreshModelConfig = \(serviceId\) =>/)
  assert.match(CLIENT, /export const testModelConfig = \(serviceId, modelId\) =>/)

  assert.match(SETTINGS, /模型 API 管理/, '应用设置页提供模型 API 管理区')
  assert.match(SETTINGS, /应用模型绑定/, '应用设置页支持模型绑定应用')
  assert.match(SETTINGS, /OCR_MODE_OPTIONS/, '应用设置页提供 OCR 模式选择')
  assert.match(SETTINGS, /方案B 使用上方「云端 OCR 方案B」绑定的视觉模型/, 'OCR 模式说明指向模型绑定')
  assert.ok(!/<(button|input|select|textarea)\b/.test(SETTINGS), ' 设置页仅用 antd 组件')

  assert.match(PDF_OCR, /ocrRecognize\(\[dataUrl\], \{ purpose: 'rubric_pdf' \}\)/, '扫描版 PDF 走云端 OCR')
  assert.match(CLEAN_PANEL, /recognizeScannedPdfToText/, '清洗面板继续调用 PDF OCR 入口')

  assert.match(ANSWER_OCR, /ocrRecognize\(\[list\[i\]\], \{ purpose: 'answer_image' \}\)/, '作答图片走云端 OCR')
  assert.match(PAPER_SUBMIT, /整份提交面板|提交整卷/, '学员端只负责上传整卷并提交')
  assert.ok(!/recognizeAnswerImages|ocrRecognize/.test(PAPER_SUBMIT), '学员上传流程不调用 OCR')
  assert.match(GRADE_PAGE, /answerPages\.map\(async \(p\) =>[\s\S]{0,600}loadPageImage\(p\.page_id\)[\s\S]{0,300}cropAnswerImageRegion\(source, crop\)[\s\S]{0,220}recognizeAnswerImages\(\s*ocrImages,/, '老师端 AI 初批页仍可触发作答图片识别（整卷切分页按页取图并先按本题区域裁切）')
  assert.ok(!/本机 OCR/.test(GRADE_PAGE), '页面不再宣称本机 OCR')
  assert.ok(!/本机 OCR/.test(CLEAN_PANEL), '清洗页不再宣称本机 OCR')
})
