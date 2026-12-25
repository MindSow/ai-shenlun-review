import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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

const grading = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'grading', 'engine.js'))
const ocr = require(path.join(ROOT, 'functions', 'api', 'lib', 'ocr', 'index.js'))
const tesseract = require(path.join(ROOT, 'functions', 'api', 'lib', 'ocr', 'tesseract.js'))
const vision = require(path.join(ROOT, 'functions', 'api', 'lib', 'ocr', 'vision.js'))

const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/model.js') + '\n' + read('functions/api/handlers/grading.js')
const CLIENT = read('src/lib/api.js')
const ANSWER_OCR = read('src/features/imaging/answerOcr.js')
const GRADE_PAGE = pageText('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAFAAAAAoCAIAAADmAupWAAAAR0lEQVR4nO3PAQ0AIAzAsPs3DS5OMloF25zPzOuAbYbrDNcZrjNcZ7jOcJ3hOsN1husM1xmuM1xnuM5wneE6w3WG6wzXGa67T4NcrOV+4nwAAAAASUVORK5CYII='

test('模型内容提取：兼容分段数组与推理内容字段，不把思考过程当答案', () => {
  assert.equal(grading.contentText('直接文本'), '直接文本')
  assert.equal(
    grading.contentText([{ type: 'text', text: '第一段' }, '第二段', { type: 'text', text: '第三段' }]),
    '第一段\n第二段\n第三段'
  )
  assert.equal(grading.contentText(null), '')
  assert.equal(grading.contentText({ text: '对象文本' }), '对象文本')

  assert.match(
    API,
    /sharedModelChat\.callChatCompletion\(/,
    '模型传输统一走共享底座'
  )
  const chatModule = read('functions/api/lib/shared/backend/model/chat.js')
  assert.match(chatModule, /contentText\(message\.content\)/, 'content 走统一分段文本提取')
  assert.match(chatModule, /message\.reasoning_content !== undefined \? message\.reasoning_content : message\.reasoning/, '读取推理内容字段')
  assert.match(chatModule, /reasoning: reasoning/, '返回 reasoning 供上层兜底解析')
  assert.match(chatModule, /clearTimeout\(timer\)/, '超时计时覆盖响应体读取')
})

test('JSON 提取：支持推理标签、多代码块、正文夹杂花括号与字符串转义', () => {
  const value = { findings: [{ code: 'K1', quote: '含 } 和 { 的原文', reason: '说明' }] }
  assert.deepEqual(
    grading.extractJsonObject('思考过程：先分析是否出现\n' + JSON.stringify(value)),
    value
  )
  assert.deepEqual(
    grading.extractJsonObject('思考：前半段\n```json\n{"findings":[]}\n```\n后面的说明'),
    { findings: [] }
  )
  assert.deepEqual(
    grading.extractJsonObject('说明 {不是JSON} 然后结果：{"findings":[],"note":"含 } 的字符串"} 结束'),
    { findings: [], note: '含 } 的字符串' }
  )
  assert.deepEqual(
    grading.extractJsonObject('第一段\n```text\n不是JSON\n```\n```json\n{"findings":[]}\n```'),
    { findings: [] }
  )
  assert.equal(grading.extractJsonObject('   '), null)
  assert.equal(grading.extractJsonObject('<think>只有思考过程没有答案</think>'), null)
  assert.equal(grading.extractJsonObject('完全不是 JSON'), null)
})

test('AI 初批容错：空输出/非 JSON 时放大 max_tokens 重试一次并保留诊断信息', () => {
  const gradeStart = API.indexOf('async function handleAiGrade')
  const body = API.slice(gradeStart, gradeStart + 9500)

  assert.match(API, /async function callGradingModel\(prompt\)[\s\S]{0,160}app: 'ai_grade'/, '保留 ai_grade 绑定')
  assert.match(API, /async function callGradingModelWithBudget\(prompt, maxTokens, timeoutMs\)/)
  assert.match(body, /let aiResult = await callGradingModel\(prompt\)/)
  assert.match(body, /callGradingModelWithBudget\(prompt, 9000, retryBudgetMs\)/, '截断/空输出时放大预算重试')
  assert.match(body, /Date\.now\(\) - gradeStartedAt < 22000/, '首轮过快返回才重试，避免撞函数 60s 超时')
  assert.match(body, /const readParsedFindings = function \(result\)[\s\S]{0,260}grading\.extractJsonObject\(result && result\.content\)[\s\S]{0,200}grading\.extractJsonObject\(result\.reasoning\)/, '优先解析 content，失败再解析 reasoning')
  assert.match(body, /已放大 max_tokens 重试一次仍失败/, '失败信息说明是否已重试')
  assert.match(body, /finish_reason=length/)
  assert.match(body, /diagnostics: diagnostics/)
  assert.match(body, /retried: retried/)
  assert.match(body, /raw_content: \(asString\(aiResult\.content, ''\) \|\| asString\(aiResult\.reasoning, ''\)\)\.slice\(0, 1200\)/, '失败时保留返回内容/推理内容片段')

  assert.match(CLIENT, /export const aiGrade = \(payload\) => callRaw\('ai\.grade', payload, \{ timeoutMs: 58000 \}\)/, '前端 AI 初批等待覆盖重试耗时')
})

test('方案A Tesseract：单块模式 + 稀疏模式复核，按字数与置信度择优', () => {
  assert.equal(tesseract.OCR_PRIMARY_PARAMS.tessedit_pageseg_mode, '6')
  assert.equal(tesseract.OCR_SPARSE_PARAMS.tessedit_pageseg_mode, '11')
  assert.equal(tesseract.OCR_PRIMARY_PARAMS.preserve_interword_spaces, '1')
  assert.equal(tesseract.shouldRetryRecognize('短文本', 80), true, '字数过少应复核')
  assert.equal(tesseract.shouldRetryRecognize('这是一段足够长的识别结果文本，超过二十五个有效字符用于测试。', 30), true, '置信度低应复核')
  assert.equal(tesseract.shouldRetryRecognize('这是一段足够长的识别结果文本，超过二十五个有效字符用于测试。', 85), false)
  assert.equal(tesseract.shouldRetryRecognize('', 90), true)

  const longerLowConf = tesseract.pickBetterRecognized(
    { text: '第二题 只识别两行', confidence: 50 },
    { text: '第二题 识别出很多行的作答内容并且补全了漏掉的部分', confidence: 30 }
  )
  assert.match(longerLowConf.text, /补全了漏掉的部分/, '低置信度但更完整的文本可被采用')
  const keepHighConf = tesseract.pickBetterRecognized(
    { text: '第二题 识别完整且清晰的整页作答内容共三十多个字符用于比较', confidence: 85 },
    { text: '乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码', confidence: 5 }
  )
  assert.match(keepHighConf.text, /识别完整且清晰/, '低质量长乱码不覆盖高置信度结果')

  const src = read('functions/api/lib/ocr/tesseract.js')
  assert.match(src, /await worker\.setParameters\(OCR_PRIMARY_PARAMS\)/)
  assert.match(src, /await worker\.setParameters\(OCR_SPARSE_PARAMS\)/)
  assert.match(src, /ctx\.purpose !== 'rubric_pdf'/, '印刷体 PDF 不重复耗时')
  assert.match(src, /return \{ text: best\.text, confidence: best\.confidence \}/)
})

test('方案B视觉模型：OCR 提示词要求完整逐行输出，减少漏行/概括', () => {
  assert.match(vision.OCR_PROMPT, /一行都不要漏/)
  assert.match(vision.OCR_PROMPT, /不要省略、总结或改写/)
  assert.match(vision.OCR_PROMPT, /保留原始换行与题号/)
  const src = read('functions/api/lib/ocr/vision.js')
  assert.match(src, /max_tokens: Number\(ctx\.maxTokens\) > 0 \? Number\(ctx\.maxTokens\) : 4096/, '默认 4096 输出预算，兼容多数视觉模型上限')
  assert.match(src, /{ max_tokens: 8192 }/, '被截断时可提高输出上限重试')
  assert.match(src, /truncated: hit\.finishReason === 'length'|truncated: first\.finishReason === 'length'/, '标记被截断结果供上层提示')

  const tess = read('functions/api/lib/ocr/tesseract.js')
  assert.match(tess, /budgetMs \* 0\.55/, '首轮太慢时不追加第二轮，避免撞函数超时')
  assert.match(tess, /&& retryBudgetLeft/)
})

test('OCR 链路：视觉模型成功即采用（不被低质量 Tesseract 覆盖）；视觉失败才回退 Tesseract', async () => {
  const calls = []
  const settings = {
    mode: 'auto',
    vision: { endpoint: 'https://v.example', model: 'vl', apiKey: 'sk-test', configured: true }
  }
  const result = await ocr.recognizeImages([PNG_1PX], {
    purpose: 'answer_image',
    settings,
    providers: {
      vision: async () => {
        calls.push('vision')
        return { text: '2.由国内市场变为支持海外' }
      },
      tesseract: async () => {
        calls.push('tesseract')
        return { text: '乱码乱码乱码乱码乱码乱码乱码乱码乱码乱码', confidence: 20 }
      }
    }
  })
  assert.deepEqual(calls, ['vision'], '视觉模型返回正文后不再调用 Tesseract')
  assert.equal(result.provider, 'vision')
  assert.match(result.text, /支持海外/)

  // 视觉模型被截断：不切到低质量 Tesseract，而是给出截断警告让老师核对
  const truncatedCalls = []
  const truncated = await ocr.recognizeImages([PNG_1PX], {
    purpose: 'answer_image',
    settings,
    providers: {
      vision: async () => {
        truncatedCalls.push('vision')
        return { text: '第一题 营商环境改善使市场主体更有信心，第二题 由国内市场', truncated: true }
      },
      tesseract: async () => {
        truncatedCalls.push('tesseract')
        return { text: '乱码文本', confidence: 15 }
      }
    }
  })
  assert.deepEqual(truncatedCalls, ['vision'], '截断时不再用 Tesseract 乱码覆盖')
  assert.match(truncated.text, /由国内市场/)
  assert.ok(truncated.warnings.some((item) => /截断/.test(item)))

  // 视觉模型失败（OCR_EMPTY）→ 回退 Tesseract（置信度足够时可用）
  const fallbackCalls = []
  const fallback = await ocr.recognizeImages([PNG_1PX], {
    purpose: 'answer_image',
    settings,
    providers: {
      vision: async () => {
        fallbackCalls.push('vision')
        const error = new Error('方案B视觉模型只输出了思考内容、正文为空')
        error.code = 'OCR_EMPTY'
        throw error
      },
      tesseract: async () => {
        fallbackCalls.push('tesseract')
        return { text: '第二题 由国内市场变为支持海外市场，完善跨境电商服务体系', confidence: 82 }
      }
    }
  })
  assert.deepEqual(fallbackCalls, ['vision', 'tesseract'])
  assert.equal(fallback.provider, 'tesseract')
  assert.ok(fallback.warnings.some((item) => /OCR_EMPTY/.test(item) && /思考内容/.test(item)), '警告里带出视觉模型失败原因')

  const callsPdf = []
  await ocr.recognizeImages([PNG_1PX], {
    purpose: 'rubric_pdf',
    settings,
    providers: {
      vision: async () => {
        callsPdf.push('vision')
        return { text: '不应调用' }
      },
      tesseract: async () => {
        callsPdf.push('tesseract')
        return { text: '短' }
      }
    }
  })
  assert.deepEqual(callsPdf, ['tesseract'], '非作答图片不在过短时切换方案')
})

test('方案B视觉模型：正文为空/被截断时关闭思考重试，仍无正文明确报原因（OCR_EMPTY）', async () => {
  const visionSrc = read('functions/api/lib/ocr/vision.js')
  assert.match(visionSrc, /buildThinkingDisabledPatch\(endpoint, model\)/)
  assert.match(visionSrc, /enable_thinking: false/)
  assert.match(visionSrc, /thinking: \{ type: 'disabled' \}/)
  assert.match(visionSrc, /方案B视觉模型只输出了思考内容、正文为空/)
  assert.match(visionSrc, /stage: 'disable_thinking'/)
  assert.match(visionSrc, /stage: 'expand_truncated'/)
  assert.match(visionSrc, /stage: 'expand_no_patch'/)

  assert.equal(vision.buildThinkingDisabledPatch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', 'qwen3.5-ocr').enable_thinking, false)
  assert.equal(vision.buildThinkingDisabledPatch('https://api.deepseek.com/chat/completions', 'deepseek-flash').thinking.type, 'disabled')
  assert.equal(vision.buildThinkingDisabledPatch('https://custom.example/v1/chat/completions', 'm'), null)

  assert.equal(
    vision.contentToText('思考中...最终文本'),
    '思考中...最终文本'
  )
  assert.equal(
    vision.contentToText('先分析图片\n...\n最终识别文字'),
    '先分析图片\n...\n最终识别文字'
  )
  assert.equal(
    vision.contentToText('<think>思考\n...</think>\n最终识别文字'),
    '最终识别文字'
  )
  assert.deepEqual(
    vision.readVisionMessage({ content: null, reasoning_content: '思考中，还没写正文' }),
    { content: '', reasoning: '思考中，还没写正文' },
    '思考内容只作诊断，不冒充 OCR 正文'
  )

  // 用 stub fetch 模拟视觉服务：第一次只返回 reasoning_content，第二次（带关闭思考字段）返回正文
  const originalFetch = globalThis.fetch
  const bodies = []
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    bodies.push({ url: String(url), body })
    const first = bodies.length === 1
    const payload = {
      model: body.model,
      choices: [
        {
          finish_reason: 'stop',
          message: first
            ? { role: 'assistant', content: null, reasoning_content: '正在思考图片内容' }
            : {
                role: 'assistant',
                content: '第一题 营商环境改善提振信心，第二题 由国内市场变为支持海外市场'
              }
        }
      ]
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) }
  }
  try {
    const result = await vision.recognizeWithVision(
      { dataUrl: PNG_1PX, mime: 'image/png' },
      {
        settings: {
          vision: {
            endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
            model: 'qwen3.5-ocr',
            apiKey: 'sk-test'
          }
        },
        timeoutMs: 10000
      }
    )
    assert.match(result.text, /支持海外市场/, '关闭思考重试后拿到正文')
    assert.equal(bodies.length, 2)
    assert.equal(bodies[0].url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
    assert.equal(bodies[0].body.max_tokens, 4096)
    assert.equal(bodies[0].body.enable_thinking, undefined, '首轮不附加私有字段')
    assert.equal(bodies[1].body.enable_thinking, false, '空正文重试时关闭思考')
    assert.equal(bodies[1].body.max_tokens >= 4096, true)

    // 两次都只有思考内容：必须报 OCR_EMPTY 并写明思考原因，绝不把思考过程当识别结果
    bodies.length = 0
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      bodies.push({ url: String(url), body })
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            model: body.model,
            choices: [
              { finish_reason: 'length', message: { role: 'assistant', content: '', reasoning_content: '思考内容'.repeat(50) } }
            ]
          })
      }
    }
    await assert.rejects(
      () =>
        vision.recognizeWithVision(
          { dataUrl: PNG_1PX, mime: 'image/png' },
          {
            settings: {
              vision: {
                endpoint: 'https://api.deepseek.com/chat/completions',
                model: 'deepseek-flash',
                apiKey: 'sk-test'
              }
            },
            timeoutMs: 10000
          }
        ),
      (error) =>
        error.code === 'OCR_EMPTY' &&
        /只输出了思考内容、正文为空/.test(error.message) &&
        /finish_reason=length/.test(error.message) &&
        error.detail &&
        error.detail.reasoning_length > 0 &&
        bodies[1].body.thinking.type === 'disabled'
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('OCR 链路：低置信度 Tesseract 结果不写入作答文本，明确提示配置视觉模型或手工录入', async () => {
  const settings = {
    mode: 'auto',
    vision: { endpoint: 'https://v.example', model: 'vl', apiKey: 'sk-test', configured: true }
  }
  await assert.rejects(
    () =>
      ocr.recognizeImages([PNG_1PX], {
        purpose: 'answer_image',
        settings,
        providers: {
          vision: async () => {
            const error = new Error('方案B视觉模型只输出了思考内容、正文为空')
            error.code = 'OCR_EMPTY'
            throw error
          },
          tesseract: async () => ({
            text: '第二是下码四 区调和天佐内政务……',
            confidence: 32
          })
        }
      }),
    (error) =>
      error.code === 'OCR_LOW_QUALITY' &&
      /置信度过低（32%）/.test(error.message) &&
      /视觉模型/.test(error.message) &&
      /手工录入/.test(error.message) &&
      error.detail &&
      error.detail.confidence === 32
  )

  // 视觉模型可用时不被低质量回退干扰
  const ok = await ocr.recognizeImages([PNG_1PX], {
    purpose: 'answer_image',
    settings,
    providers: {
      vision: async () => ({ text: '第二题 由国内市场变为支持海外市场，完善跨境电商服务体系' }),
      tesseract: async () => ({ text: '乱码', confidence: 10 })
    }
  })
  assert.equal(ok.provider, 'vision')
  assert.match(ok.text, /支持海外市场/)

  // 印刷体/PDF 场景 Tesseract 低置信度仍允许走原有结果（只对作答图片拒绝垃圾文本）
  const pdf = await ocr.recognizeImages([PNG_1PX], {
    purpose: 'rubric_pdf',
    settings: { mode: 'tesseract' },
    providers: {
      tesseract: async () => ({ text: '评分标准第一题', confidence: 30 })
    }
  })
  assert.equal(pdf.text, '评分标准第一题')
})

test('作答 OCR 排版：按图片宽度折出的句中断行接回连续段落，题号/分点前保留分段', () => {
  const raw = [
    '第二题',
    '营商环境的改善帮助市场经营主体不惧困难、以更',
    '强信心动力拥抱市场。具体体现为：人由自主贸易',
    '变提供平台加持；数字贸易平台帮助建站群、对接',
    '贸易，提升单量和吸引人才；AI服务智创平台解决翻译问',
    '',
    '顿、消除贸易痛点，提升知名度。2.由国内市场变',
    '为支持海外扩展：办行业境外展会、引导企业行业',
    '协会抱团出海，抢订单拓市场，打响品牌。3.由权',
    '限收做变权限下放：签证等事项当地签发；培育新',
    '（一）加强政策引导',
    '并做好落实'
  ].join('\n')
  const out = ocr.reflowAnswerOcrText(raw)
  const paras = out.split('\n')
  assert.equal(paras.length, 5, '第二题 / 正文 / 2. / 3. / （一）各起一段')
  assert.equal(paras[0], '第二题')
  assert.match(paras[1], /^营商环境的改善帮助市场经营主体不惧困难、以更强信心动力拥抱市场/)
  assert.match(paras[1], /翻译问顿、消除贸易痛点/, '跨行断词原样接合，不丢字；句中空行也接回')
  assert.match(paras[1], /提升知名度。$/)
  assert.match(paras[2], /^2\.由国内市场变为支持海外扩展/)
  assert.match(paras[2], /抢订单拓市场，打响品牌。$/)
  assert.match(paras[3], /^3\.由权限收做变权限下放/)
  assert.match(paras[3], /培育新$/)
  assert.match(paras[4], /^（一）加强政策引导并做好落实$/)
  assert.equal(paras.some((line) => line === ''), false, '空行仅用于分段，不在段落内残留回车')

  const noMarkers = ocr.reflowAnswerOcrText('第一行文字\n第二行文字\n第三行')
  assert.equal(noMarkers, '第一行文字第二行文字第三行')
  const ascii = ocr.reflowAnswerOcrText('Hello world\nfrom AI\n测试')
  assert.equal(ascii, 'Hello world from AI测试')
  assert.equal(ocr.reflowAnswerOcrText(''), '')

  // 仅作答图片走排版接续；印刷体 PDF 的原始换行保持不变
  const src = read('functions/api/lib/ocr/index.js')
  assert.match(src, /purpose === 'answer_image' \? reflowAnswerOcrText\(normalized\) : normalized/)
  assert.match(src, /reflowAnswerOcrText,/)
})

test('前端 OCR：提示字数偏少页面并逐页展示识别字数', () => {
  assert.match(ANSWER_OCR, /export const ANSWER_OCR_LOW_CHARS = 20/)
  assert.match(ANSWER_OCR, /page_chars: pageChars/)
  assert.match(ANSWER_OCR, /可能漏行或漏页，请对照原图核对补充/)
  assert.match(GRADE_PAGE, /warnings: Array\.isArray\(result && result\.warnings\)/)
  assert.match(GRADE_PAGE, /pageChars: Array\.isArray\(result && result\.page_chars\)/)
  assert.match(GRADE_PAGE, /OCR 识别结果可能不完整，请对照图片核对后再运行 AI 初批/)
  assert.match(GRADE_PAGE, /已识别 \$\{ocrState\.pageChars\[pageIndex\]\} 字/)
  assert.ok(!/<(button|input|select|textarea|table)\b/.test(GRADE_PAGE), 'AI 初批页只用 antd 组件')
})
