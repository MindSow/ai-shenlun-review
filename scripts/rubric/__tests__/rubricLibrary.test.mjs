import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync, existsSync } from 'node:fs'
import { pageText } from './_helpers/source.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const RUBRICS = pageText('src/pages/admin/AdminRubrics.jsx')
const API = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/rubric.js')

test('采分点库不再内置样例/内置真题题库：数据文件与页面入口一并移除', () => {
  assert.equal(existsSync(path.join(ROOT, 'src', 'data', 'rubricLibrary.json')), false, '内置真题采分点数据应已移除')
  assert.equal(existsSync(path.join(ROOT, 'src', 'data', 'rubricSample.json')), false, '内置样例采分点数据应已移除')
  assert.ok(!/import rubricSample|import rubricLibrary/.test(RUBRICS), '页面不得再引入内置采分点数据')
  assert.ok(!/内置真题题库|导入内置样例|handleImportLibrary|handleImportSample|libraryState/.test(RUBRICS), '页面不得再提供内置内容入口')
  assert.ok(!/rubricLibrary|rubricSample/.test(RUBRICS), '页面不得残留内置采分点引用')
})

test('已入库采分点（逐题）只在「不可复用」页展示，不混入可复用与标准类目页', () => {
  const nonreusableBranch = RUBRICS.indexOf("{tab === 'nonreusable' ? (")
  const listHeading = RUBRICS.indexOf('已入库采分点（数据库')
  const reusableBranch = RUBRICS.indexOf("{tab === 'reusable' ? (")
  const taxonomyRender = RUBRICS.indexOf("{tab === 'taxonomy' ? <TaxonomyReference /> : null}")
  assert.ok(listHeading > 0, '缺少已入库采分点列表标题')
  assert.ok(nonreusableBranch > 0, '缺少不可复用分支')
  assert.ok(listHeading > nonreusableBranch, '已入库逐题采分点列表应放在「不可复用」页签分支内')
  assert.ok(listHeading < RUBRICS.indexOf('不可复用采分点：选择题目', nonreusableBranch), '列表应在不可复用页顶部（选择题目之前）')
  assert.ok(listHeading > reusableBranch && reusableBranch < nonreusableBranch, '可复用分支在前且不包含该列表')
  assert.ok(listHeading > taxonomyRender && taxonomyRender < nonreusableBranch, '标准类目渲染不包含该列表')
  // 页签之后到可复用分支之间只能有页签本身，不能残留共享列表
  const tabsStart = RUBRICS.indexOf('className="page-tabs"')
  const betweenTabsAndReusable = RUBRICS.slice(tabsStart, reusableBranch)
  assert.ok(tabsStart > 0 && betweenTabsAndReusable.length > 0, '页签之后应紧接可复用页分支')
  assert.ok(!/已入库采分点（数据库/.test(betweenTabsAndReusable), '页签与可复用页之间不得再放共享的已入库列表')
  assert.match(RUBRICS, /listRubrics\(\{ limit: 200 \}\)/, '应取足量采分点（默认 50 条可能被旧数据挤掉）')
  assert.match(RUBRICS, /已入库采分点加载失败/)
  assert.match(RUBRICS, /清洗入库/, '应标出清洗/综合清洗入库来源')
  assert.match(RUBRICS, /RQ-试卷ID前8位-Q1/, '应说明清洗入库的 rubric_id 命名，方便核对')
  assert.match(RUBRICS, /formatTime\(item && \(item\.updated_at/, '列表应显示导入/更新时间')
  assert.match(RUBRICS, /referenced_question_count/, '列表应显示被哪些题引用')
  assert.match(RUBRICS, /逐题采分点（不可复用层）/, '列表说明应标明属于不可复用层')
})

test('rubric.import 记录来源并写审计，rubric.list 返回来源/规则数供页面区分清洗入库', () => {
  const importStart = API.indexOf('async function handleRubricImport')
  const importEnd = API.indexOf('async function handleRubricList', importStart)
  const importBody = API.slice(importStart, importEnd)
  assert.match(importBody, /const importSource = asString\(payload && payload\.source/, '应读取导入来源')
  assert.match(importBody, /source: importSource,/, '应保存导入来源')
  assert.match(importBody, /writeAudit\(actor, 'rubric\.import'/, '导入采分点必须留审计')
  assert.match(importBody, /rubric_id: rubricId,\s*\n\s*version: version/, '审计应带 rubric_id/version')

  const listStart = API.indexOf('async function handleRubricList')
  const listEnd = API.indexOf('async function handleRubricGet', listStart)
  const listBody = API.slice(listStart, listEnd)
  assert.match(listBody, /source: asString\(item\.source, ''\)/, '列表应返回导入来源')
  assert.match(listBody, /referenced_question_count:/, '列表应返回被引用题数')
  assert.match(listBody, /limit: pickLimit\(payload\.limit, 50\)|pickLimit\(payload\.limit, 50\)/)
})

test('清洗标准包入库路径：确认规则后 importRubric 写库并在建题时直接绑定版本', () => {
  const clean = pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js')
  assert.match(clean, /importRubric\(\{ rubric: built\.rubric, source: 'pack_clean' \}\)/, '清洗入库应带来源 pack_clean')
  assert.match(
    clean,
    /Object\.assign\(\{ paper_id: paperId, rubric_id: rubricId, rubric_version: actualVersion \}, questionPayloadFromPack\(pack, qi\)\)/,
    '建题时直接带入 rubric_id/version 完成绑定（不会留下未绑定的正式题）'
  )
  assert.match(clean, /const created = await createPaper\(paperPayloadFromPack\(pack\)\)/, '清洗入库先建试卷')
  assert.match(clean, /const createdQuestion = await createQuestion\(/, '逐题建题')
  assert.match(clean, /questionIssues\(pack, i\)\.blocking/, '只有确认齐全的题才入库')
  assert.match(clean, /const readyStates = questionStates\.filter\(\(s\) => s\.ready && !s\.already\)/, '已就绪且未入库的题走正式入库')
  assert.match(clean, /const pendingStates = questionStates\.filter\(\(s\) => !s\.ready && !s\.already && !questionOnlyStates\.includes\(s\)\)/, '未就绪题改为记录待修改草稿，不再静默跳过')
})
