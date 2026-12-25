import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { tree } from './_helpers/source.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const PANEL = read('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js')
const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/ops.js') + '\n' + read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
const PAPER = read('src/pages/admin/AdminPaperDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
const EDITOR = read('src/components/DraftQuestionEditor.jsx')
const LIST = read('src/pages/admin/AdminAssignments.jsx')
const CLIENT = read('src/lib/api.js')

/* ========================================================================== */
/* 清洗导入：未就绪题不跳过也不删除 → 以「待修改」草稿记录到所属试卷，         */
/* 在进入试卷里修改；管理员审核后可直接写入                                    */
/* ========================================================================== */

test('清洗面板点并入题库：满足条件的入库，不满足条件的以「待修改」草稿记录到同一试卷（不静默跳过）', () => {
  const start = PANEL.indexOf('async function importPack(')
  const end = PANEL.indexOf('function openPaperForEdit(', start)
  const body = PANEL.slice(start, end)
  assert.ok(body.length > 0, '缺少 importPack')

  // 试卷维度：只建一次试卷，所有题沿用
  assert.match(body, /const created = await createPaper\(paperPayloadFromPack\(pack\)\)/, '首次点击创建所属试卷')
  assert.match(body, /if \(!paperId\) \{/, '已建过试卷则沿用，不重复建卷')

  // 就绪题：正式入库并绑定
  assert.match(body, /const readyStates = questionStates\.filter\(\(s\) => s\.ready && !s\.already\)/, '就绪且未入库的题走正式入库')
  assert.match(body, /const createdQuestion = await createQuestion\(/, '入库路径建题')
  assert.match(body, /importRubric\(\{ rubric: built\.rubric, source: 'pack_clean' \}\)/, '写入采分点')
  assert.match(body, /rubric_id: rubricId, rubric_version: actualVersion/, '建题时绑定采分点版本')

  // 未就绪题：记录为草稿，而非跳过/删除
  assert.match(
    body,
    /const pendingStates = questionStates\.filter\(\(s\) => !s\.ready && !s\.already && !questionOnlyStates\.includes\(s\)\)/,
    '未就绪题（除「只导入题目」外的）走草稿记录'
  )
  assert.match(body, /await saveQuestionDraft\(Object\.assign\(\{ question_id: existingRef\.question_id \}, payload\)\)/, '已记录过的待修改题更新草稿')
  assert.match(body, /await saveQuestionDraft\(payload\)/, '首次未就绪题新建草稿')
  assert.match(body, /status: 'draft'/, '结果区分待修改草稿')
  assert.match(body, /pending_note = blockingText\(state\.blocking\)/, '草稿保存未满足原因供进入试卷后提示')
  assert.ok(!/removePackQuestion/.test(body), '导入过程不得删除题目')
  assert.ok(!/\.filter\(\(s\) => !s\.ready \&\& !s\.already\)\.length\);?\s*return/.test(body), '未就绪题不再直接 return 跳过')

  // 入库中途失败的题也转存草稿，不丢题
  assert.match(body, /入库未通过，已记录为待修改/, '正式入库异常时转存待修改草稿')
  assert.match(body, /importedRefOf\(/, '题号记录含 state=created/draft')

  // 全部入库才自动进入试卷；仍有待修改则刷新列表留在本页，并给出「进入试卷修改」
  assert.match(body, /if \(failed\.length === 0 && !remaining\) onSaved\(paperId\)/, '全部题入库后自动进入试卷')
  assert.match(body, /else onSaved\(paperId, \{ navigate: false \}\)/, '仍有待修改题时只刷新列表不跳转')
  assert.match(PANEL, /进入试卷修改（\{job\.importResults\.drafts\.length\} 道待修改）/, '结果区提供进入试卷修改按钮')
  assert.match(PANEL, /已作为「待修改」记录到这份试卷（全部试卷里可进入试卷修改）/, '结果文案说明记录位置')
  assert.match(PANEL, /入库 \$\{readyToImportCount\} 题 \+ 记录 \$\{pendingToRecordCount\} 题待修改/, '按钮文案区分入库与待修改记录')
  assert.match(PANEL, /已记录为待修改/, '题目卡片角标显示已记录为待修改')
})

test('全部试卷列表：以试卷维度展示「待修改 N 题」，并区分正式题目数与草稿', () => {
  assert.match(LIST, /pendingCount = Number\(item\.pending_question_count\) \|\| 0/, '全部试卷读取待修改题数')
  assert.match(LIST, /待修改 \{pendingCount\} 题/, '试卷行标出待修改题数')
  assert.match(LIST, /另有待修改 \{pendingCount\} 题（未入库）/, '题目数列注明待修改题不计入正式题目')
  assert.match(LIST, /const navigate = !options \|\| options\.navigate !== false/, '清洗面板回调支持不跳转只刷新')
  assert.match(LIST, /if \(paperId && navigate\) onNavigate\(/, '仅在需要跳转时进入试卷')

  assert.match(API, /pending_question_count: counts\.pending_question_count/, 'paper.list 返回每卷待修改题数')
  assert.match(API, /if \(pending\) \{\s*\n\s*byPaper\[pid\]\.pending_question_count \+= 1/, '待修改草稿不计入正式题目数')
})

test('进入试卷：展示待修改题编辑器，保存并入库 / 审核后直接写入', () => {
  assert.match(PAPER, /const pendingQuestions = allQuestions\.filter\(\(q\) => q && q\.pending_import === true\)/, '区分待修改草稿题')
  assert.match(PAPER, /const questions = allQuestions\.filter\(\(q\) => !\(q && q\.pending_import === true\)\)/, '正式题目列表不含草稿题')
  assert.match(PAPER, /本卷有 \{pendingQuestions\.length\} 道题在清洗\/综合清洗导入时未满足入库条件/, '进入试卷给出待修改提示')
  assert.match(PAPER, /待修改题目（清洗导入未完成，\{pendingQuestions\.length\} 道）/, '有独立待修改分区')
  assert.match(PAPER, /<DraftQuestionEditor key=\{idOf\(q\)\} question=\{q\} isAdmin=\{isAdmin\} onChanged=\{load\} \/>/, '逐题渲染编辑器')
  assert.match(PAPER, /const isAdmin = Boolean\(me && me\.role === 'admin'\)/, '只有管理员可见审核后直接写入')

  assert.match(CLIENT, /export const saveQuestionDraft/, '前端有保存草稿接口')
  assert.match(CLIENT, /export const finalizeDraftQuestion/, '前端有草稿正式入库接口')
  assert.match(EDITOR, /saveQuestionDraft\(Object\.assign\(\{ question_id: questionId \}, buildPayload\(form, question\)\)\)/, '编辑器保存草稿')
  assert.match(EDITOR, /finalizeDraftQuestion\(questionId, \{ mode: 'strict' \}\)/, '保存并入库走严格校验')
  assert.match(EDITOR, /finalizeDraftQuestion\(questionId, \{ mode: 'reviewed', confirm_reviewed: true \}\)/, '管理员审核后直接写入')
  assert.match(EDITOR, /审核后直接写入（放宽校验）/, '编辑器提供审核后直接写入按钮')
  assert.match(EDITOR, /仅管理员可用/, '非管理员说明仅管理员可审核写入')
  assert.match(EDITOR, /清洗\/模型对本题采分点的说明/, '编辑器应展示采分点说明（档位制/过滤提示等），避免误以为采分点缺失')
  assert.match(EDITOR, /data-rubric-notes="true"/, '采分点说明区块有稳定标记')
  assert.match(EDITOR, /inferRubricForQuestion/, '编辑器提供「AI 归纳采分点」补全缺失采分点')
  assert.match(EDITOR, /origin: 'ai_inferred'/, 'AI 归纳结果标 AI 来源')
  assert.match(EDITOR, /review_status: 'pending'/, 'AI 归纳结果一律待确认')
})

test('后端草稿保存 + 最终入库接口：严格/审核强制、底线不可放宽、记录审计', () => {
  assert.match(API, /'question\.draftSave': handleQuestionDraftSave/)
  assert.match(API, /'question\.finalize': handleQuestionFinalize/)
  assert.match(API, /pending_import: true/, '草稿题标记 pending_import')
  assert.match(API, /draftIssueReport\(/, '未满足条件清单由后端统一计算')

  const draftStart = API.indexOf('async function handleQuestionDraftSave')
  const draftEnd = API.indexOf('async function handleQuestionFinalize', draftStart)
  const draftBody = API.slice(draftStart, draftEnd)
  assert.match(draftBody, /pending_issues: report\.issues/, '保存草稿返回未满足条件清单')
  assert.match(draftBody, /pending_can_force: report\.canForce/, '保存草稿返回是否可强制写入')
  assert.match(draftBody, /NOT_A_DRAFT/, '非草稿题不得用草稿入口保存')

  const finStart = API.indexOf('async function handleQuestionFinalize')
  const finEnd = API.indexOf('async function handleQuestionCreate', finStart)
  const finBody = API.slice(finStart, finEnd)
  assert.match(finBody, /payload === undefined|const mode = payload && payload\.mode === 'reviewed' \? 'reviewed' : 'strict'/, '默认严格模式')
  assert.match(finBody, /只有管理员可以「审核后直接写入」/, '审核后直接写入仅管理员')
  assert.match(finBody, /REVIEW_CONFIRM_REQUIRED/, '强制写入必须二次确认')
  assert.match(finBody, /if \(!force && report\.issues\.length\)/, '严格模式存在未满足条件就拒绝')
  assert.match(finBody, /const hard = report\.issues\.filter\(function \(item\) \{ return item\.hard \}\)/, '强制写入仍检查底线项')
  assert.match(finBody, /DRAFT_FORCE_BLOCKED/, '底线不满足时拒绝直接写入')
  assert.match(finBody, /reviewed_override: force/, '采分点记录是否审核放宽')
  assert.match(finBody, /override_issues: force \? issueCodes : \[\]/, '记录被放宽的条件')
  assert.match(finBody, /bypassed_issues: issueCodes/, '审计记录放宽项')
  assert.match(finBody, /writeAudit\(actor, force \? 'question\.reviewedForceImport' : 'question\.finalizeImport'/, '写入审计区分严格/审核强制')
  assert.match(finBody, /d\.pending_import = false/, '正式入库后清除待修改标记')
  assert.match(finBody, /d\.rubric_id = rubricId/, '正式入库后绑定采分点')
})

test('只导入题目（采分点后补）：清洗面板与后端都允许不建采分点直接建正式题，草稿可转正', () => {
  const clean = readFileSync(path.join(ROOT, 'src', 'pages', 'admin', 'AdminCleanPanel.jsx'), 'utf8') + '\n' + readFileSync(path.join(ROOT, 'src', 'features', 'paper', 'paperCleanView.js'), 'utf8')
  assert.match(clean, /只导入题目（\{questionOnlyToImportCount\} 题，采分点后补）/, '清洗面板提供「只导入题目」按钮')
  assert.match(clean, /importPack\(job\.key, job\.active, \{ questionOnly: true \}\)/, '按钮以只建题模式调用导入')
  assert.match(clean, /rubricOnlyBlocking\(/, '只对仅剩采分点阻塞的题走只建题')
  assert.match(clean, /questionPayloadFromPack\(pack, qi\)/, '只建题复用同一份题目载荷')
  assert.match(clean, /finalizeDraftQuestion\(existingRef\.question_id, \{ mode: 'question_only' \}\)/, '待修改草稿可按只建题模式转正')

  // 后端 question.finalize 支持 question_only：要求题干与满分，不插入采分点，清草稿标记并审计
  const finStart = API.indexOf('async function handleQuestionFinalize')
  const finEnd = API.indexOf('async function handleQuestionCreate', finStart)
  const fin = API.slice(finStart, finEnd)
  assert.match(fin, /payload\.mode === 'question_only'/, 'finalize 接受 question_only 模式')
  assert.match(fin, /仍缺少题干，无法只导入题目/, '缺题干不可只导入题目')
  assert.match(fin, /仍缺少题目满分，无法只导入题目/, '缺满分不可只导入题目')
  assert.match(fin, /d\.import_mode = 'question_only'/, '记录只导入题目模式')
  assert.match(fin, /writeAudit\(actor, 'question\.questionOnlyImport'/, '写入只导入题目审计')
  const onlyStart = fin.indexOf("payload.mode === 'question_only'")
  const onlyEnd = fin.indexOf('const mode = payload && payload.mode ===', onlyStart)
  const onlyBody = fin.slice(onlyStart, onlyEnd)
  assert.ok(!/insertRow\(\s*'rubrics'/.test(onlyBody), '只导入题目分支不得写采分点表')
  assert.match(onlyBody, /d\.pending_import = false/, '转正后清除待修改标记')
})

test('草稿题防护：草稿不出现在题库题列表/学员可见内容，不能发布作业，不误报未绑定；自检说明', () => {
  const listStart = API.indexOf('async function handleQuestionList')
  const listEnd = API.indexOf('async function handleQuestionGet', listStart)
  const listBody = API.slice(listStart, listEnd)
  assert.match(listBody, /!draftIsPending\(d\)/, 'question.list 排除待修改草稿')

  const getStart = API.indexOf('async function handleQuestionGet')
  const getEnd = API.indexOf('async function handleQuestionCreate', getStart)
  const getBody = API.slice(getStart, getEnd)
  assert.match(getBody, /if \(isStudent && draftIsPending\(data\)\)/, '学员不可查看草稿题')

  const assignStart = API.indexOf('async function handleAssignmentCreate')
  const assignEnd = API.indexOf('async function handleAssignmentList', assignStart)
  const assignBody = API.slice(assignStart, assignEnd)
  assert.match(assignBody, /QUESTION_PENDING_IMPORT/, '待修改草稿题不能发布')
  assert.match(assignBody, /if \(draftIsPending\(qData\)\)/, '发布前检查草稿标记')

  const opsStart = API.indexOf('async function handleOpsStatus')
  const opsBody = API.slice(opsStart, opsStart + 20000)
  assert.match(opsBody, /if \(draftIsPending\(data\)\) return/, '运营自检不把草稿题报成未绑定题')
})
