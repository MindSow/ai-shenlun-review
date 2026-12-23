import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ANSWER_IMAGE_CODES,
  ANSWER_IMAGE_MAX_SIDE,
  ANSWER_IMAGE_QUALITY,
  isImageFileName,
  targetAnswerImageSize
} from '../../../src/features/imaging/answerImage.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const SERVER = read('functions/student-api/kernel.js') + '\n' + read('functions/student-api/actions.js') + '\n' + read('functions/student-api/server.js')
const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/submission.js')
const CLIENT = read('src/lib/api.js')
const ASSIGNMENTS = read('src/pages/student/StudentAssignments.jsx')
const ANSWER_BOX = read('src/pages/student/StudentAnswerBox.jsx')
const GRADE_PAGE = read('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')

/* ========================================================================== */
/* 学员拍照上传 → 作答图片落库 → AI 初批按图片识别批改                          */
/* ========================================================================== */

test('作答图片压缩纯函数：最长边按上限等比缩小、不放大、无效尺寸兜底', () => {
  assert.equal(ANSWER_IMAGE_MAX_SIDE, 1600)
  assert.ok(ANSWER_IMAGE_QUALITY > 0.5 && ANSWER_IMAGE_QUALITY <= 0.95)
  assert.deepEqual(targetAnswerImageSize(4000, 3000), { width: 1600, height: 1200 })
  assert.deepEqual(targetAnswerImageSize(3000, 4000), { width: 1200, height: 1600 })
  assert.deepEqual(targetAnswerImageSize(800, 600), { width: 800, height: 600 }, '小图不放大')
  assert.deepEqual(targetAnswerImageSize(4000, 1000), { width: 1600, height: 400 })
  assert.deepEqual(targetAnswerImageSize(0, 10), { width: 1, height: 1 })
  assert.deepEqual(targetAnswerImageSize(NaN, NaN), { width: 1, height: 1 })
  assert.ok(isImageFileName('answer.JPG'))
  assert.ok(isImageFileName('作答.PNG'))
  assert.ok(!isImageFileName('答卷.pdf'))
  assert.equal(ANSWER_IMAGE_CODES.INVALID_IMAGE, 'INVALID_IMAGE')
})

test('学员作业页：按试卷列表进入试卷详情，在题目卡片内显示作答图片上传区，支持拍照与选图', () => {
  const DETAIL = read('src/pages/student/StudentPaperDetail.jsx')
  assert.match(ASSIGNMENTS, /groupStudentAssignments/, '我的作业按试卷分组展示')
  assert.match(ASSIGNMENTS, /paperTitle/, '试卷卡片展示所属试卷标题')
  assert.match(ASSIGNMENTS, /#\/student\/paper\//, '点击进入试卷详情')
  assert.match(DETAIL, /import StudentAnswerBox from '\.\/StudentAnswerBox\.jsx'/, '学员试卷详情页引入作答上传组件')
  assert.match(DETAIL, /<StudentAnswerBox[\s\S]{0,80}item=\{item\}/, '在每道题的卡片里渲染作答上传区')
  assert.match(DETAIL, /submissionOverrides/, '上传/提交后即时刷新该题状态展示')
  assert.match(DETAIL, /paperTitle/, '试卷详情展示所属试卷标题')
  assert.match(DETAIL, /questionNo/, '题目卡片展示题号')

  assert.match(ANSWER_BOX, /export default function StudentAnswerBox/, '独立的作答图片上传组件')
  assert.match(ANSWER_BOX, /capture="environment"/, '「拍照上传」走手机后置摄像头')
  assert.match(ANSWER_BOX, /拍照上传/, '按钮文案明确为拍照上传')
  assert.match(ANSWER_BOX, /选图上传（可多选）/, '支持从相册一次选多张图片')
  assert.match(ANSWER_BOX, /MAX_ANSWER_PAGES = 6/, '每次提交最多 6 页')
  assert.match(ANSWER_BOX, /compressAnswerImage\(file\)/, '上传前在浏览器压缩图片')
  assert.match(ANSWER_BOX, /addSubmissionPage\(sid, \{/, '逐页调用 submission.page.add 落库')
  assert.match(ANSWER_BOX, /createSubmission\(assignmentId, answerText\.trim\(\)\)/, '首次上传时创建作答草稿提交')
  assert.ok(!/recognizeAnswerImages|ocrRecognize/.test(ANSWER_BOX), '学员端只传图，不再在上传时调用 OCR')
  assert.match(ANSWER_BOX, /学员只传图/, '说明学员端只传图')
  assert.match(ANSWER_BOX, /transition\(sid, SUBMISSION_STATE\.QUEUED_INITIAL,/, '点「提交批改」走状态机 draft → queued_initial')
  assert.match(ANSWER_BOX, /saveSubmissionAnswer\(sid, text\)/, '提交前保存最终修改后的作答文字')
  assert.match(ANSWER_BOX, /readonly = Boolean\(stateValue\) && stateValue !== SUBMISSION_STATE\.DRAFT/, '已提交后只读')
  assert.match(ANSWER_BOX, /SUBMISSION_DRAFT_EXISTS/, '已有草稿时复用后端返回的 submission_id')
  assert.ok(!/<textarea\b|<\/textarea>|<input\b|<button\b|<select\b/.test(ANSWER_BOX), '只用 antd 控件，不用原生表单元素')
  assert.match(ANSWER_BOX, /<Upload[\s\S]{0,300}beforeUpload=/, '文件选择用 antd Upload')
})

test('学员端 HTTP 接口：作答图片上传、作答文字保存与提交前非空校验', () => {
  assert.match(SERVER, /'submission\.page\.add': \{ handler: actionSubmissionPageAdd, anonymous: false \}/)
  assert.match(SERVER, /'submission\.answer\.save': \{ handler: actionSubmissionAnswerSave, anonymous: false \}/)
  assert.match(SERVER, /async function actionSubmissionPageAdd\(payload\)/, '新增作答页上传接口')
  assert.match(SERVER, /async function actionSubmissionAnswerSave\(payload\)/, '新增草稿作答文字保存接口')

  const pageFn = SERVER.slice(
    SERVER.indexOf('async function actionSubmissionPageAdd'),
    SERVER.indexOf('async function actionSubmissionAnswerSave')
  )
  assert.match(pageFn, /requireStudent\(payload\)/, '上传图片必须校验学员 token')
  assert.match(pageFn, /String\(data\.student_uid \|\| ''\) !== ctx\.uid/, '只能上传到自己的提交')
  assert.match(pageFn, /String\(data\.state \|\| ''\) !== 'draft'/, '只有草稿可追加作答图片')
  assert.match(pageFn, /SUBMISSION_NOT_DRAFT/, '提交后拒绝追加图片')
  assert.match(pageFn, /upload_id/, 'upload_id 幂等键')
  assert.match(pageFn, /already: true/, '重复 upload_id 返回已有页不重复插行')
  assert.match(pageFn, /MAX_SUBMISSION_PAGES/, '页数上限')
  assert.match(pageFn, /parseImageDataUrl\(payload\.image_data\)/, '图片 data URL 必须校验格式与魔数')
  assert.match(pageFn, /image_data: parsedImage\.dataUrl/, '图片内容写入 submission_pages.image_data')
  assert.match(pageFn, /ocr_text: ocrText/, '识别文字随页保存')
  assert.match(pageFn, /'student_photo'/, '记录图片来源')

  assert.match(SERVER, /function parseImageDataUrl\(raw\)/, '解析图片 data URL')
  assert.match(SERVER, /buffer\[0\] === 0xff && buffer\[1\] === 0xd8 && buffer\[2\] === 0xff/, '校验 JPEG 魔数')
  assert.match(SERVER, /'RIFF'[\s\S]{0,80}'WEBP'/, '校验 WEBP 魔数')
  assert.match(SERVER, /image\\\/\(\?:jpeg\|jpg\|png\|webp\)/, '只接受 jpeg/png/webp')

  const saveFn = SERVER.slice(
    SERVER.indexOf('async function actionSubmissionAnswerSave'),
    SERVER.indexOf('async function actionTransition')
  )
  assert.match(saveFn, /String\(data\.state \|\| ''\) !== 'draft'/, '作答文字只在草稿阶段可改')
  assert.match(saveFn, /answer_text: answerText/, '保存作答文本')
  assert.match(saveFn, /answer_length: answerText\.length/, '同步字数')

  assert.match(SERVER, /NO_ANSWER_PAGES/, '没有任何图片与文本时拒绝提交')
  assert.match(SERVER, /const pagesTable = await tableOf\('submission_pages'\)/, '提交前统计作答页数')

  // 作业列表返回我的提交摘要，卡片初始化可显示状态与已传页数
  assert.match(SERVER, /item\.my_submission = latestByAssignment\[aid\]/, '作业列表附带我的提交摘要')
  assert.match(SERVER, /'submission\.get': \{ handler: actionSubmissionGet, anonymous: false \}/)

  // 前端 API 封装
  assert.match(CLIENT, /export const addSubmissionPage = \(submissionId, page = \{\}\)/, '前端封装作答页上传')
  assert.match(CLIENT, /'submission\.page\.add'/, '调用学员端上传 action')
  assert.match(CLIENT, /export const saveSubmissionAnswer = \(submissionId, answerText\)/, '前端封装草稿作答文字保存')
  assert.match(CLIENT, /'submission\.answer\.save'/, '调用草稿作答文字保存 action')
  assert.match(CLIENT, /export const setSubmissionAnswer = \(submissionId, answerText\)/, '前端封装老师修正作答文本')
  assert.match(CLIENT, /'submission\.answer\.set'/, '调用老师端修正 action')
})

test('老师端修正作答文本：admin/teacher 权限、AI 快照后冻结、审计留痕', () => {
  assert.match(API, /'submission\.answer\.set': handleSubmissionAnswerSet/, '注册老师修正作答文本 action')
  const fnStart = API.indexOf('async function handleSubmissionAnswerSet')
  assert.ok(fnStart > 0, '缺少 handleSubmissionAnswerSet')
  const fn = API.slice(fnStart, fnStart + 5200)
  assert.match(fn, /requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/, '仅管理员/老师可改')
  assert.match(fn, /AI_SNAPSHOT_FROZEN/, '已有 AI 初批快照时拒绝修改评分依据')
  assert.match(fn, /data\.answer_source = 'teacher_edit'/, '记录来源')
  assert.match(fn, /writeAudit\(actor, 'submission\.answer\.set'/, '写审计')
  assert.match(fn, /AI_MAX_ANSWER_CHARS/, '字数上限与 AI 初批一致')
})

test('student-api 不得对 rdb 查询构造器链式调用 .catch（它只有 then，没有 catch）', () => {
  // node-sdk 的 rdb 查询构造器是自定义 thenable，只定义 then；链 .catch 会抛 TypeError → INTERNAL_ERROR
  const rawCatch = /\.(limit|order|select|insert|update)\([^)]*\)\s*\n\s*\.catch\(/
  assert.doesNotMatch(SERVER, rawCatch, 'rdb 构造器链式 .catch 会在运行时抛 TypeError，必须改用 try/catch await')
  assert.ok(!/\}\)\s*\n\s*\.catch\(function \(\) \{\s*\n\s*return null/.test(SERVER), '事件 insert 不得链式 .catch，用 insertEventBestEffort')
  assert.match(SERVER, /async function queryRowsOrEmpty\(builder, scope\)/, '提供 try/catch await 的查询兜底封装')
  assert.match(SERVER, /async function insertEventBestEffort\(db, eventsTable, row\)/, '提供事件写入尽力而为封装')
  assert.match(SERVER, /queryRowsOrEmpty\(\s*\n?\s*db\s*\n?\s*\.from\(submissions\)/, '作业列表的「我的提交」摘要经 queryRowsOrEmpty 查询')
  assert.match(SERVER, /queryRowsOrEmpty\(\s*\n?\s*db\s*\n?\s*\.from\(pagesTable\)/, '作答页读取经 queryRowsOrEmpty 查询')
  assert.match(SERVER, /insertEventBestEffort\(db, events, \{/, '事件写入统一走 insertEventBestEffort')
  // 仅保留真实 Promise 的 HTTP server 回调 .catch
  const catchLines = SERVER.split('\n').filter((line) => /\.catch\(/.test(line) && !/^\s*\*/.test(line))
  assert.equal(catchLines.length, 1, '仅允许 handleRequest(...).catch 一处：' + catchLines.join(' | '))
  assert.match(catchLines[0], /handleRequest\(req, res\)\.catch\(/, '仅顶层 handleRequest 是真实 Promise')
})

test('作答 OCR 改走云端模块：前端只调 ocr.recognize，不再加载浏览器 tesseract', () => {
  const OCR = read('src/features/imaging/answerOcr.js')
  assert.match(OCR, /import \{ ocrRecognize \} from '\.\.\/\.\.\/lib\/api\.js'/, '统一走云端 ocr.recognize（前端 api 客户端仍在 lib）')
  assert.match(OCR, /ocrRecognize\(\[list\[i\]\], \{ purpose: 'answer_image' \}\)/, '以作答图片 + answer_image 用途调用')
  assert.match(OCR, /export async function recognizeAnswerImages\(dataUrls, options = \{\}\)/)
  assert.match(OCR, /ANSWER_OCR_CODES\.OCR_NO_IMAGES/, '没有图片明确报错')
  assert.ok(!/tesseract/.test(OCR), '前端不再加载 tesseract.js')
  assert.ok(!/from ['"]node:/.test(OCR), '浏览器 OCR 封装不得 import node:*')
  assert.ok(!/https?:\/\//.test(OCR), '不得访问外链')
})

test('AI 初批页：显示学员上传的作答图片，可 OCR 转录并保存/回写后再运行', () => {
  assert.match(GRADE_PAGE, /import \{ aiGrade, getPaperSubmissionForTeacher, getSubmission, listRubrics, listSubmissions, reviseSubmission, setSubmissionAnswer \} from '\.\.\/lib\/api\.js'/)
  assert.match(GRADE_PAGE, /import \{ recognizeAnswerImages \} from '\.\.\/features\/imaging\/answerOcr\.js'/)
  assert.match(GRADE_PAGE, /const \[answerPages, setAnswerPages\] = useState\(\[\]\)/, '保存提交的作答页用于展示')
  assert.match(GRADE_PAGE, /data\.pages/, '从 submission.get 读取作答页')
  assert.match(GRADE_PAGE, /学员提交的作答图片（\{answerPages\.length\} 页）/, '展示作答图片数量')
  assert.match(GRADE_PAGE, /src=\{pageSrc\}/, '渲染学员上传的作答图片（整卷切分页按页懒加载）')
  assert.match(GRADE_PAGE, /handleTranscribeImages/, '提供图片 OCR 转录按钮')
  assert.match(GRADE_PAGE, /识别作答图片文字（云端 OCR）/, '按钮文案说明云端 OCR')
  assert.match(GRADE_PAGE, /const ocrImages = await Promise\.all\(answerPages\.map\([\s\S]{0,600}loadPageImage\(p\.page_id\)[\s\S]{0,300}cropAnswerImageRegion\(source, crop\)[\s\S]{0,200}recognizeAnswerImages\(\s*ocrImages,/, 'OCR 以作答图片（整卷切分页按页取图并先按本题区域裁切）为输入')
  assert.match(GRADE_PAGE, /保存作答文本（转录）/, '可将修正后的转录文字保存到提交记录')
  assert.match(GRADE_PAGE, /await setSubmissionAnswer\(submissionId, trimmed\)/, '运行 AI 初批前回写修改后的作答文本')
  assert.match(GRADE_PAGE, /page\.ocr_text/, '读取每页已有识别文字作为草稿')
  assert.match(GRADE_PAGE, /answer_length: trimmed\.length/, '回写后同步本地提交摘要')
  assert.match(GRADE_PAGE, /2\. 作答文本[\s\S]{0,80}<InfoTip title="作答文本说明">/, '保留作答文本说明提示位')
})

test('已有 AI 快照：AI 初批页可查看快照内容，并新建更正版本后重新初批（旧快照只读不覆盖）', () => {
  assert.match(API, /'submission\.revise': handleSubmissionRevise/, '注册新建更正版本 action')
  assert.match(API, /async function handleSubmissionRevise\(payload\)/, '新增 handleSubmissionRevise')
  assert.match(API, /parent_submission_id: oldId/, '记录父提交，形成版本链')
  assert.match(API, /version_no: maxVersion \+ 1/, '版本号递增')
  assert.match(API, /SUBMISSION_STATE\.QUEUED_INITIAL/, '更正版本经状态机进入待初批')
  assert.match(API, /data->>assignment_id[\s\S]{0,160}data->>student_uid/, '按同一学员同一作业统计版本')
  assert.match(API, /copiedPages/, '复制作答图片页')

  assert.match(CLIENT, /export const reviseSubmission = \(submissionId, reason\)/, '前端封装新建更正版本')
  assert.match(CLIENT, /'submission\.revise'/)

  assert.match(GRADE_PAGE, /已有 AI 初批快照内容（只读）/, '页面展示已有快照内容')
  assert.match(GRADE_PAGE, /existingAi\.findings/, '读取已有快照 findings')
  assert.match(GRADE_PAGE, /existingAi\.score_lines/, '读取已有快照 score_lines')
  assert.match(GRADE_PAGE, /新建更正版本并重新初批/, '提供新建更正版本并重跑按钮')
  assert.match(GRADE_PAGE, /handleReviseRerun[\s\S]{0,900}reviseSubmission\(submissionId,/, '调用 submission.revise')
  assert.match(GRADE_PAGE, /aiGrade\(\{ submission_id: newId \}\)/, '对更正版本重新运行 AI 初批')
  assert.match(GRADE_PAGE, /href=\{`#\/teacher\/review\/\$\{submissionId\}`\}/, '提供查看审核工作台入口')
  assert.match(GRADE_PAGE, /href=\{`#\/report\/\$\{submissionId\}`\}/, '提供查看报告页入口')
})
