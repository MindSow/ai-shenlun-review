import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { tree } from './_helpers/source.mjs'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

const anchor = require(path.join(ROOT, 'shared/backend/imaging/anchorLayout.js'))
const tc3 = require(path.join(ROOT, 'shared/backend/imaging/tc3.js'))
const tencentOcr = require(path.join(ROOT, 'functions/student-api/modules/ocr/tencentOcr.js'))

/* ========================================================================== */
/* 题号锚点几何切分（腾讯云 OCR 路线）纯逻辑                                    */
/* ========================================================================== */

// 实测样本（zzz 第 1 页，归一化后 997×1386）：第一题 y=415、第二题 y=1056、页脚「第1页」y=1318
const PAGE_W = 997
const PAGE_H = 1386

function det(text, x0, y0, width, height, confidence = 99) {
  return {
    DetectedText: text,
    Confidence: confidence,
    Polygon: [
      { X: x0, Y: y0 },
      { X: x0 + width, Y: y0 + 5 },
      { X: x0 + width, Y: y0 + height },
      { X: x0, Y: y0 + height - 5 }
    ]
  }
}

function sampleDetections() {
  return [
    det('综合应用能力诊断(卷五)', 302, 17, 394, 58),
    det('姓名', 130, 145, 84, 34),
    det('第一题', 83, 415, 120, 33),
    det('第二题', 77, 1056, 120, 37),
    det('第1页', 470, 1318, 60, 24)
  ]
}

test('题号文本解析：只认「第N题」形态，中文/阿拉伯数字都归一为序号与规范题号', () => {
  assert.equal(anchor.parseAnchorOrdinal('第一题'), 1)
  assert.equal(anchor.parseAnchorOrdinal('第1题'), 1)
  assert.equal(anchor.parseAnchorOrdinal(' 第 二 题 '), 2)
  assert.equal(anchor.parseAnchorOrdinal('第 十 题'), 10)
  assert.equal(anchor.parseAnchorOrdinal('第十二题'), 12)
  assert.equal(anchor.parseAnchorOrdinal('第二十三题'), 23)
  assert.equal(anchor.parseAnchorOrdinal('第五题：'), 5)
  assert.equal(anchor.parseAnchorOrdinal('（第三题）'), 3)
  // 不是题号形态：列表序号、题干引述、题号带说明文字都不算锚点
  assert.equal(anchor.parseAnchorOrdinal('一、'), null)
  assert.equal(anchor.parseAnchorOrdinal('1.'), null)
  assert.equal(anchor.parseAnchorOrdinal('第1题作答区'), null)
  assert.equal(anchor.parseAnchorOrdinal('第二题（20分）'), null)
  assert.equal(anchor.parseAnchorOrdinal(''), null)
  assert.equal(anchor.parseAnchorOrdinal(null), null)
  assert.equal(anchor.parseAnchorOrdinal('第0题'), null)
  assert.equal(anchor.anchorLabelOf(1), '第一题')
  assert.equal(anchor.anchorLabelOf(12), '第十二题')
})

test('检测框 → 归一化行：Polygon / ItemPolygon 都能取 bbox，空文本跳过', () => {
  const lines = anchor.detectionsToLines(
    [
      det('第一题', 83, 415, 120, 33),
      { DetectedText: '第二题', Confidence: 0, ItemPolygon: { X: 77, Y: 1056, Width: 120, Height: 37 } },
      { DetectedText: '   ', Confidence: 99, Polygon: [{ X: 0, Y: 0 }, { X: 10, Y: 0 }, { X: 10, Y: 10 }] }
    ],
    PAGE_W,
    PAGE_H
  )
  assert.equal(lines.length, 2)
  assert.equal(lines[0].text, '第一题')
  assert.equal(lines[0].y0, 415)
  assert.ok(Math.abs(lines[0].yRatio - 415 / PAGE_H) < 1e-9)
  assert.ok(Math.abs(lines[0].x0Ratio - 83 / PAGE_W) < 1e-9)
  assert.ok(Math.abs(lines[0].hRatio - 33 / PAGE_H) < 1e-9)
  assert.equal(lines[1].y0, 1056)
  assert.equal(lines[1].width, 120)
})

test('锚点提取：页眉/页脚/偏右/过宽/低置信度都会被剔除并记录原因', () => {
  const lines = anchor.detectionsToLines(
    [
      det('第一题', 83, 30, 120, 30), // 页眉带（y<0.06）
      det('第二题', 83, 1200, 120, 30), // 页脚带（y>0.85）
      det('第三题', 600, 500, 120, 30), // x0 0.60 > 0.35
      det('第四题', 80, 700, 500, 120), // 过宽/过高
      det('第五题', 80, 300, 120, 30, 30), // 低置信度
      det('第二题', 83, 1056, 120, 37) // 合法锚点
    ],
    PAGE_W,
    PAGE_H
  )
  const out = anchor.extractAnchors(lines)
  assert.deepEqual(out.anchors.map((a) => a.question_no), ['第二题'], '只剩 y=1056 的合法锚点')
  const reasons = out.dropped.map((d) => d.reasons.join('+')).sort()
  assert.ok(reasons.some((r) => r.includes('IN_HEADER')))
  assert.ok(reasons.some((r) => r.includes('IN_FOOTER')))
  assert.ok(reasons.some((r) => r.includes('X_TOO_RIGHT')))
  assert.ok(reasons.some((r) => r.includes('TOO_WIDE')))
  assert.ok(reasons.some((r) => r.includes('LOW_CONFIDENCE')))
})

test('锚点提取：同一题号重复出现只保留最靠上一条，其余记 DUPLICATE_ORDINAL', () => {
  const lines = anchor.detectionsToLines(
    [det('第一题', 83, 200, 120, 33), det('第一题', 83, 415, 120, 33)],
    PAGE_W,
    PAGE_H
  )
  const out = anchor.extractAnchors(lines)
  assert.equal(out.anchors.length, 1)
  assert.equal(out.anchors[0].y_px, 200)
  assert.ok(out.dropped.some((d) => d.reasons.includes('DUPLICATE_ORDINAL')))
})

test('切分几何（实测数值）：切点 = 下一题锚点 y - 0.006，末题下界 = 页脚上沿 - 8px', () => {
  const lines = anchor.detectionsToLines(sampleDetections(), PAGE_W, PAGE_H)
  const extracted = anchor.extractAnchors(lines)
  const footer = anchor.findFooter(lines)
  assert.ok(footer, '应识别出页脚「第1页」')
  assert.equal(footer.y_px, 1318)
  assert.equal(footer.page_no, 1)

  const geometry = anchor.computeCuts(extracted.anchors, { footer, pageHeight: PAGE_H })
  assert.equal(geometry.cuts.length, 2)
  assert.equal(geometry.cuts[0].question_no, '第一题')
  assert.equal(geometry.cuts[0].y0_ratio, 0.293423)
  assert.equal(geometry.cuts[0].y1_ratio, 0.755905)
  assert.equal(geometry.cuts[1].question_no, '第二题')
  assert.equal(geometry.cuts[1].y0_ratio, 0.755905)
  assert.equal(geometry.cuts[1].y1_ratio, 0.945166)
  assert.deepEqual(geometry.head, { y0_ratio: 0, y1_ratio: 0.293423 })
  assert.equal(geometry.problems.length, 0)
})

test('无页脚行时末题下界兜底为 1；首题之上残留区域记入 head', () => {
  const lines = anchor.detectionsToLines([det('第一题', 83, 100, 120, 33)], PAGE_W, PAGE_H)
  const extracted = anchor.extractAnchors(lines)
  const geometry = anchor.computeCuts(extracted.anchors, { footer: null, pageHeight: PAGE_H })
  assert.equal(geometry.cuts.length, 1)
  assert.equal(geometry.cuts[0].y0_ratio, 0.06615)
  assert.equal(geometry.cuts[0].y1_ratio, 1)
  assert.deepEqual(geometry.head, { y0_ratio: 0, y1_ratio: 0.06615 })
  assert.equal(geometry.content_bottom_ratio, 1)
})

test('页面探针：真实响应形态 → PASS，产出 2 个锚点与 2 个切段 item', () => {
  const probe = anchor.probePage({
    detections: sampleDetections(),
    pageWidth: PAGE_W,
    pageHeight: PAGE_H,
    angle: 357.88
  })
  assert.equal(probe.algo_version, 'anchor-v1')
  assert.equal(probe.verdict, 'PASS')
  assert.equal(probe.angle, 357.88)
  assert.equal(probe.anchors.length, 2)
  assert.equal(probe.anchors[0].y_px, 415)
  assert.equal(probe.anchors[1].y_px, 1056)
  assert.equal(probe.items.length, 2)
  assert.equal(probe.items[0].label, '第一题')
  assert.deepEqual(probe.items[0].crop, { x: 0, y: 0.293423, width: 1, height: 0.462482 })
  assert.deepEqual(probe.items[1].crop, { x: 0, y: 0.755905, width: 1, height: 0.189261 })
  assert.equal(probe.gates.length, 4)
  assert.ok(probe.gates.every((g) => g.ok && g.level === 'PASS'))
})

test('页面探针：一页没有题号 → REJECT（G5），不产出任何切段', () => {
  const probe = anchor.probePage({
    detections: [det('姓名', 130, 145, 84, 34), det('第2页', 470, 1318, 60, 24)],
    pageWidth: PAGE_W,
    pageHeight: PAGE_H
  })
  assert.equal(probe.verdict, 'REJECT')
  assert.equal(probe.anchors.length, 0)
  assert.equal(probe.items.length, 0)
  assert.equal(probe.gates.find((g) => g.id === 'G5').level, 'REJECT')
})

test('页面探针：题号顺序与 y 不单调 → G6 REVIEW（锚点可能来自引述/水印）', () => {
  const probe = anchor.probePage({
    detections: [det('第二题', 83, 415, 120, 33), det('第一题', 83, 1056, 120, 33)],
    pageWidth: PAGE_W,
    pageHeight: PAGE_H
  })
  assert.equal(probe.verdict, 'REVIEW')
  assert.equal(probe.gates.find((g) => g.id === 'G6').ok, false)
})

test('闸门：切段过短、锚点几何越界都会把结论拉到 REVIEW', () => {
  const anchors = [
    { ordinal: 1, question_no: '第一题', y_ratio: 0.3, x0_ratio: 0.5, confidence: 99 },
    { ordinal: 2, question_no: '第二题', y_ratio: 0.32, x0_ratio: 0.08, confidence: 99 }
  ]
  const gates = anchor.evaluateGates(anchors, [{ code: 'CUT_TOO_SHORT', ordinal: 1 }])
  assert.equal(anchor.verdictOf(gates), 'REVIEW')
  assert.equal(gates.find((g) => g.id === 'G7').ok, false)
  assert.equal(gates.find((g) => g.id === 'G7-CUT').ok, false)
})

test('diffVsVision：同题比 y0/y1 偏差；超容差标 mismatch；单边题目进 anchor_only / vision_only', () => {
  const anchorItems = [
    { label: 'q1', crop: { x: 0, y: 0.293423, width: 1, height: 0.462482 } },
    { label: 'q2', crop: { x: 0, y: 0.755905, width: 1, height: 0.189261 } },
    { label: 'q3', crop: { x: 0, y: 0.2, width: 1, height: 0.3 } }
  ]
  const visionItems = [
    { label: 'q1', crop: { x: 0.02, y: 0.3, width: 0.96, height: 0.45 } },
    { label: 'q2', crop: { x: 0.02, y: 0.85, width: 0.96, height: 0.1 } },
    { label: 'q4', crop: { x: 0.02, y: 0.1, width: 0.96, height: 0.2 } }
  ]
  const diff = anchor.diffVsVision(anchorItems, visionItems, { tolRatio: 0.02 })
  assert.equal(diff.matched, 2)
  assert.equal(diff.within_tol, 1)
  assert.deepEqual(diff.anchor_only, ['q3'])
  assert.deepEqual(diff.vision_only, ['q4'])
  const q1 = diff.rows.find((r) => r.label === 'q1')
  assert.equal(q1.y0_delta, -0.006577)
  assert.equal(q1.within_tol, true)
  const q2 = diff.rows.find((r) => r.label === 'q2')
  assert.equal(q2.within_tol, false)
  assert.equal(q2.abs_y0_delta, 0.094095)
  assert.equal(q2.abs_y1_delta, 0.004834)
  assert.equal(diff.max_abs_y0_delta, 0.094095)
  assert.equal(diff.max_abs_y1_delta, 0.005905)
})

/* ========================================================================== */
/* TC3 签名（与 Python 参考实现交叉验证过的固定向量）                            */
/* ========================================================================== */

test('TC3 签名：固定输入产出固定 Authorization（与 Python 参考实现逐字节一致）', () => {
  const signed = tc3.buildTc3Headers({
    secretId: 'AKIDtest',
    secretKey: 'testkey',
    action: 'GeneralHandwritingOCR',
    payload: { ImageBase64: 'AAAA' },
    timestamp: 1700000000
  })
  assert.equal(
    signed.headers.Authorization,
    'TC3-HMAC-SHA256 Credential=AKIDtest/2023-11-14/ocr/tc3_request, SignedHeaders=content-type;host, Signature=e011ec7f3dfb09f7b7f39d3bddeb208ae635636174e6c444520351762f9dd17d'
  )
  assert.equal(signed.headers['X-TC-Action'], 'GeneralHandwritingOCR')
  assert.equal(signed.headers['X-TC-Version'], '2018-11-19')
  assert.equal(signed.headers['X-TC-Timestamp'], '1700000000')
  assert.equal(signed.headers['X-TC-Region'], 'ap-guangzhou')
  assert.equal(signed.headers.Host, 'ocr.tencentcloudapi.com')
  assert.equal(signed.date, '2023-11-14')
  assert.equal(signed.scope, '2023-11-14/ocr/tc3_request')
})

test('TC3 签名：payload / 时间戳 / 密钥任一变化都会改变签名；action 只进请求头不参与签名；缺密钥明确报错', () => {
  const base = {
    secretId: 'AKIDtest',
    secretKey: 'testkey',
    action: 'GeneralHandwritingOCR',
    payload: { ImageBase64: 'AAAA' },
    timestamp: 1700000000
  }
  const a = tc3.buildTc3Headers(base).signature
  assert.notEqual(tc3.buildTc3Headers({ ...base, payload: { ImageBase64: 'BBBB' } }).signature, a)
  assert.notEqual(tc3.buildTc3Headers({ ...base, timestamp: 1700000001 }).signature, a)
  assert.notEqual(tc3.buildTc3Headers({ ...base, secretKey: 'other' }).signature, a)
  // TC3 只签 content-type/host/payload：action 走 X-TC-Action 头，不进签名
  const otherAction = tc3.buildTc3Headers({ ...base, action: 'GeneralAccurateOCR' })
  assert.equal(otherAction.signature, a)
  assert.equal(otherAction.headers['X-TC-Action'], 'GeneralAccurateOCR')
  // 同输入重复计算稳定
  assert.equal(tc3.buildTc3Headers(base).signature, a)
  assert.throws(() => tc3.buildTc3Headers({ secretId: 'AKIDtest', action: 'X' }), (e) => e.code === 'TC3_CREDENTIAL_MISSING')
  assert.throws(() => tc3.buildTc3Headers({ secretId: 'AKIDtest', secretKey: 'k' }), (e) => e.code === 'TC3_ACTION_MISSING')
  assert.equal(tc3.utcDateOf(1700000000), '2023-11-14')
})

/* ========================================================================== */
/* 腾讯云 OCR 客户端（只测不触网的分支）                                         */
/* ========================================================================== */

test('腾讯云 OCR 客户端：data URL / 纯 base64 提取，非法输入返回空', () => {
  assert.equal(tencentOcr.extractBase64('data:image/jpeg;base64,QUJD'), 'QUJD')
  assert.equal(tencentOcr.extractBase64('QUJD'), 'QUJD')
  assert.equal(tencentOcr.extractBase64(''), '')
  assert.equal(tencentOcr.extractBase64('not base64 !!'), '')
  assert.equal(tencentOcr.extractBase64(null), '')
})

test('腾讯云 OCR 客户端：未配置密钥 / 缺图片 / 超 7MB 在发请求前就明确报错（不产生调用费用）', async () => {
  await assert.rejects(
    () => tencentOcr.callTencentOcr({ action: 'GeneralHandwritingOCR', imageBase64: 'QUJD' }),
    (e) => e.code === 'OCR_TENCENT_NOT_CONFIGURED'
  )
  await assert.rejects(
    () => tencentOcr.callTencentOcr({ action: 'GeneralHandwritingOCR', imageBase64: '', secretId: 'a', secretKey: 'b' }),
    (e) => e.code === 'OCR_TENCENT_NO_IMAGE'
  )
  await assert.rejects(
    () =>
      tencentOcr.callTencentOcr({
        action: 'GeneralHandwritingOCR',
        imageBase64: 'A'.repeat(tencentOcr.MAX_IMAGE_BASE64_CHARS + 1),
        secretId: 'a',
        secretKey: 'b'
      }),
    (e) => e.code === 'OCR_TENCENT_IMAGE_TOO_LARGE'
  )
  assert.equal(tencentOcr.OCR_ACTIONS.generalHandwriting, 'GeneralHandwritingOCR')
  assert.equal(tencentOcr.OCR_ACTIONS.generalAccurate, 'GeneralAccurateOCR')
})

test('腾讯云 OCR 客户端：主引擎走 GeneralHandwritingOCR，副引擎带 WordsType=0（WordsType=1 会整页塌成 1 框）', () => {
  const src = read('functions/student-api/modules/ocr/tencentOcr.js')
  assert.match(src, /OCR_ACTIONS\.generalHandwriting/)
  assert.match(src, /WordsType: 0/)
  assert.ok(!/WordsType:\s*1/.test(src), '不得使用 WordsType=1')
})

/* ========================================================================== */
/* 学员端接入（静态契约：影子优先、失败不阻断、密钥不下发）                        */
/* ========================================================================== */

const ACTIONS = read('functions/student-api/actions.js') + '\n' + tree('functions/student-api/actions')
const KERNEL = read('functions/student-api/kernel.js')

test('接入契约：探针挂在视觉归属之后，mode 默认 off，失败只写审计不阻断视觉链路', () => {
  assert.match(ACTIONS, /async function readTencentAnchorRuntime\(\)/, '应有腾讯锚点运行时配置读取')
  assert.match(ACTIONS, /function stableSample\(id, rate\)/, '影子抽样按 pageId 稳定哈希')
  assert.match(ACTIONS, /async function runTencentAnchorProbe\(runtime, dataUrl, pageMeta, questions\)/)
  assert.match(ACTIONS, /const tencentAnchor = pending\.length \? await readTencentAnchorRuntime\(\) : null/)
  assert.match(ACTIONS, /stableSample\(pageId, tencentAnchor\.sampleRate\)/)
  assert.match(ACTIONS, /const anchorAudit = result\.anchor && typeof result\.anchor === 'object' \? result\.anchor : null/)
  assert.match(ACTIONS, /anchorAudit\.mode === 'commit' &&/)
  assert.match(ACTIONS, /anchorAudit\.verdict === 'PASS' &&/)
  assert.match(ACTIONS, /ocr_anchor: anchorAudit \|\| base\.ocr_anchor \|\| null/)
  // 失败只落审计：catch 后 verdict=ERROR，不 throw 出去打断视觉结果
  assert.match(ACTIONS, /verdict: 'ERROR',\s*\n\s*error: \(error && error\.code\) \|\| 'OCR_TENCENT_FAILED'/)
  // 默认 off：未配置或 mode 不是 shadow/commit 一律不调用
  assert.match(ACTIONS, /const mode = rawMode === 'shadow' \|\| rawMode === 'commit' \? rawMode : 'off'/)
  assert.match(ACTIONS, /if \(mode === 'off' \|\| !secretId \|\| !secretKey\) \{/)
  // 密钥只从服务端配置/环境变量读取，不下发前端
  assert.match(ACTIONS, /TENCENT_OCR_SECRET_ID/)
  assert.match(ACTIONS, /TENCENT_OCR_SECRET_KEY/)
  assert.match(ACTIONS, /ocr_tencent_config/)
  assert.match(KERNEL, /tencentOcrLib/)
  assert.match(KERNEL, /paperAnchorLib = studentModelModule\.paperAnchor/)
})

test('探针结果形状：items 用「第N题」文本标签并在写入前映射为 question_id（复用视觉同一套匹配）', () => {
  assert.match(ACTIONS, /paperAutoAssignLib\.matchQuestionLabel\(item\.label, questions\)/)
  assert.match(ACTIONS, /commitItems\.push\(\{ label: qid, crop: item\.crop, question_no: item\.label \}\)/)
  assert.match(ACTIONS, /paperAnchorLib\.diffVsVision\(commitItems, visionItems, \{ tolRatio: runtime\.diffTolRatio \}\)/)
  // 探针不改视觉的 auto_assign_source（保持 'vision'，否则二次进入会被判为未完成而报错）
  const start = ACTIONS.indexOf('async function runTencentAnchorProbe')
  const fnBody = ACTIONS.slice(start, ACTIONS.indexOf('\n}\n', start))
  assert.ok(!/auto_assign_source\s*:/.test(fnBody), 'runTencentAnchorProbe 不得写入 auto_assign_source 字段')
})

test('共享副本：anchorLayout / tc3 已同步到两个云函数，内容与 shared 单一来源一致', () => {
  for (const rel of ['shared/backend/imaging/anchorLayout.js', 'shared/backend/imaging/tc3.js']) {
    const canonical = read(rel)
    const name = path.basename(rel)
    for (const fn of ['api', 'student-api']) {
      const copy = read('functions/' + fn + '/lib/shared/backend/imaging/' + name)
      assert.equal(copy, canonical, fn + ' 副本与 shared 不一致：' + name)
    }
  }
})

/* ========================================================================== */
/* 并发 B：anchor-first（commit 模式锚点 PASS 时跳过视觉）+ 方向/归属合并调用        */
/* ========================================================================== */

test('并发 B：合并提示词（方向+归属一次调用）与解析同形', () => {
  const autoAssign = require(path.join(ROOT, 'shared', 'backend', 'imaging', 'paperAutoAssign.js'))
  assert.equal(typeof autoAssign.buildCombinedVisionPrompt, 'function', 'shared 导出合并提示词')
  const prompt = autoAssign.buildCombinedVisionPrompt([
    { question_no: '第一题', title: '概括' },
    { question_no: '第二题', title: '分析' }
  ])
  // 方向要求进入提示词；归属清单仍在；不再写死「rotate 固定输出 0」
  assert.match(prompt, /可能是倒置\/侧倒的/)
  assert.ok(!/rotate 固定输出 0/.test(prompt), '合并提示词不再声称已转正 rotate 固定 0')
  assert.match(prompt, /顺时针旋转多少度/)
  assert.match(prompt, /"no":"第一题"/)
  assert.match(prompt, /"no":"第二题"/)
  // 解析器能同时拿到 rotate 与 items（同一套 parseAutoAssignModelText）
  const parsed = autoAssign.parseAutoAssignModelText(
    '{"rotate":90,"confidence":0.9,"questions":[{"no":"第一题","crops":[{"x":0,"y":0,"width":1,"height":0.4}]}]}'
  )
  assert.equal(parsed.rotate, 90)
  assert.equal(parsed.items.length, 1)
  assert.equal(parsed.items[0].label, '第一题')
})

test('并发 B：autoAnalyze 合并路径可开关、失败回退、坐标按最终 rotate/trim 重算', () => {
  const src = read('functions/student-api/actions/paper/autoAnalyze.js')
  assert.match(src, /async function requestCombinedVision\(runtime, dataUrl, questions\)/, '合并调用函数')
  assert.match(src, /async function readMergedVisionFlag\(\)/, '合并开关（app_config.vision_merge_config 优先 + MERGED_VISION_MODE 环境变量）')
  assert.match(src, /if \(!orientationDone && mergedVision\)/, '只在未判方向时走合并')
  assert.match(src, /catch \(mergedError\) \{\s*\n\s*mergedAssign = null/, '合并失败回退到原「先方向后归属」路径')
  assert.match(src, /let assign = mergedAssign \|\| \(await requestAutoAnalyzeFromVision\(runtime, assignImage, publishedQuestions\)\)/, '合并成功不再单独调用归属视觉')
  assert.match(src, /rebaseCropAfterTrimAndRotation\(item\.crop, rotate, rotatedWidth, rotatedHeight, trim\)/, '合并 crop 按最终 rotate（含复核追加）+ 实际 trim 重算')
  assert.match(src, /const orientationDone =\s*\n?\s*base\.orientation_checked === true && base\.orientation_source === 'vision' && base\.orientation_source !== 'dimension_heuristic'/, 'dimension_heuristic 不算已确认方向')
})

test('并发 B：commit 模式 anchor-first —— 锚点 PASS 时跳过本页全部视觉调用，未 PASS 回落视觉并保留审计', () => {
  const src = read('functions/student-api/actions/paper/autoAnalyze.js')
  const at = src.indexOf('并发 B（anchor-first）')
  assert.ok(at > 0, '存在 anchor-first 分支')
  const head = src.slice(at, at + 4000)
  assert.match(head, /if \(orientationDone && tencentAnchor && tencentAnchor\.mode === 'commit' && stableSample\(pageId, tencentAnchor\.sampleRate\)\)/, '只在已转正页 + commit + 抽样命中时先跑锚点')
  assert.match(head, /const anchorAudit = await runTencentAnchorProbe\(\s*\n\s*tencentAnchor,\s*\n\s*pristineImage,/, '用原图（未转正）在已确认方向后跑探针')
  assert.match(head, /anchorAudit\.commit_applied = true/, 'anchor-first 成功标记 commit_applied')
  assert.match(head, /return\s*\n\s*\}\s*\n\s*anchorAuditCache = anchorAudit/, 'PASS 且映射到题目时直接返回，不再调用视觉')
  assert.match(head, /catch \(anchorError\) \{\s*\n\s*anchorAuditCache = null/, '锚点失败回落视觉（不抛错）')
  // 未 PASS 的页带回探针结果：按最终图坐标重算，并按真实视觉 items 重算 diff
  assert.match(src, /let anchorAudit = anchorAuditCache \|\| null/)
  assert.match(src, /anchorAudit\.diff = paperAnchorLib\.diffVsVision\(anchorAudit\.commit_items, assign\.items, \{ tolRatio: tencentAnchor\.diffTolRatio \}\)/)
})

test('并发 B：PAPER_BG_PAGE_CONCURRENCY 2→3（页并发影响 256MB 内存，需压测后观察）', () => {
  const bg = read('functions/student-api/actions/paper/background.js')
  assert.match(bg, /const PAPER_BG_PAGE_CONCURRENCY = 3/, '页并发 3')
})
