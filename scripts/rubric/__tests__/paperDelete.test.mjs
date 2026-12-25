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

const API_INDEX = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
const OPS_SRC = read('functions/api/handlers/ops.js')
const CLIENT_API = read('src/lib/api.js')
const ASSIGNMENTS = read('src/pages/admin/AdminAssignments.jsx')

function handlerBody() {
  const start = API_INDEX.indexOf('async function handlePaperDelete')
  let end = API_INDEX.indexOf('async function handlePaperRecycleList', start)
  if (end < 0) end = API_INDEX.indexOf('async function handleQuestionCreate', start)
  assert.ok(start > 0, '缺少 handlePaperDelete')
  assert.ok(end > start, '找不到 handlePaperDelete 边界')
  return API_INDEX.slice(start, end)
}

function recycleListBody() {
  const start = API_INDEX.indexOf('async function handlePaperRecycleList')
  const end = API_INDEX.indexOf('async function handlePaperRestore', start)
  assert.ok(start > 0, '缺少 handlePaperRecycleList')
  assert.ok(end > start, '找不到 handlePaperRecycleList 边界')
  return API_INDEX.slice(start, end)
}

function restoreBody() {
  const start = API_INDEX.indexOf('async function handlePaperRestore')
  const end = API_INDEX.indexOf('async function handlePaperPurge', start)
  assert.ok(start > 0, '缺少 handlePaperRestore')
  assert.ok(end > start, '找不到 handlePaperRestore 边界')
  return API_INDEX.slice(start, end)
}

function purgeBody() {
  const start = API_INDEX.indexOf('async function handlePaperPurge')
  const end = API_INDEX.indexOf('function draftRound3', start)
  assert.ok(start > 0, '缺少 handlePaperPurge')
  assert.ok(end > start, '找不到 handlePaperPurge 边界')
  return API_INDEX.slice(start, end)
}

test('paper.delete 端点：仅管理员/老师、软删除试卷与卷内题目、写审计、不物理删行', () => {
  assert.match(API_INDEX, /'paper\.delete':\s*handlePaperDelete/, 'HANDLERS 缺少 paper.delete')
  const body = handlerBody()
  assert.match(body, /ROLES\.ADMIN && role !== ROLES\.TEACHER/, '必须校验管理员/老师权限')
  assert.match(body, /is_deleted = true/, '试卷必须标记 is_deleted（软删除）')
  assert.match(body, /deleted_at = at/, '应记录 deleted_at')
  assert.match(body, /deleted_by = actor\.uid/, '应记录 deleted_by')
  assert.match(body, /patchData\('questions'/, '应级联软删除卷内题目')
  assert.match(body, /writeAudit\(actor, 'paper\.delete'/, '删除必须写审计')
  assert.match(body, /PAPER_HAS_ASSIGNMENTS/, '已发布作业的试卷应拒绝删除')
  assert.match(body, /PAPER_HAS_SUBMISSIONS/, '已有提交的试卷应拒绝删除')
  assert.match(body, /PAPER_ALREADY_DELETED/, '重复删除应明确报错')
  assert.ok(!/\.delete\s*\(|deleteRow|rdb\(\)\.from\([^)]*\)\.delete/.test(body), '不得物理删除数据库行')
})

test('软删除过滤：题库列表/试卷详情/题目列表/题目详情/更新/新建均已排除已删除数据', () => {
  const listStart = API_INDEX.indexOf('async function handlePaperList')
  const listEnd = API_INDEX.indexOf('async function handlePaperGet', listStart)
  const listBody = API_INDEX.slice(listStart, listEnd)
  assert.match(listBody, /d\.is_deleted !== true/, '试卷列表应排除软删除试卷')
  assert.match(listBody, /if \(d\.is_deleted === true\) continue/, '题目计数应排除软删除题目')

  const getStart = API_INDEX.indexOf('async function handlePaperGet')
  const getEnd = API_INDEX.indexOf('async function handlePaperCreate', getStart)
  const getBody = API_INDEX.slice(getStart, getEnd)
  assert.match(getBody, /data\.is_deleted === true/, '试卷详情应拒绝已删除试卷')
  assert.match(getBody, /d\.is_deleted !== true/, '试卷详情题目应排除已删除题目')

  const qListStart = API_INDEX.indexOf('async function handleQuestionList')
  const qListEnd = API_INDEX.indexOf('/**\n * 汇总每题的发班数与提交数', qListStart)
  assert.match(API_INDEX.slice(qListStart, qListEnd), /d\.is_deleted !== true/, '题目列表应排除软删除题目')

  const qGetStart = API_INDEX.indexOf('async function handleQuestionGet')
  const qGetEnd = API_INDEX.indexOf('function mergeAssignmentWithQuestion', qGetStart)
  const qGetBody = API_INDEX.slice(qGetStart, qGetEnd)
  assert.match(qGetBody, /is_deleted === true/, '题目详情应拒绝已删除题目')

  const qUpdateStart = API_INDEX.indexOf('async function handleQuestionUpdate')
  const qUpdateEnd = API_INDEX.indexOf('async function handleQuestionGet', qUpdateStart)
  assert.match(API_INDEX.slice(qUpdateStart, qUpdateEnd), /existingData\.is_deleted === true/, '题目更新应拒绝已删除题目')

  const qCreateStart = API_INDEX.indexOf('async function handleQuestionCreate')
  const qCreateEnd = API_INDEX.indexOf('async function handleQuestionUpdate', qCreateStart)
  assert.match(API_INDEX.slice(qCreateStart, qCreateEnd), /paperData\.is_deleted === true/, '已删除试卷不能继续加题')

  const opsStart = OPS_SRC.indexOf('async function handleOpsStatus')
  assert.ok(opsStart > 0, '缺少 handleOpsStatus')
  assert.match(OPS_SRC.slice(opsStart, opsStart + 12000), /d\.is_deleted !== true/, '运行状态一致性检查应排除软删除数据')
})

test('回收站端点：列表/恢复/彻底删除（仅管理员/老师、恢复清标记、彻底删除物理删行且写审计、有作业/提交拒绝）', () => {
  assert.match(API_INDEX, /'paper\.recycleList':\s*handlePaperRecycleList/, 'HANDLERS 缺少 paper.recycleList')
  assert.match(API_INDEX, /'paper\.restore':\s*handlePaperRestore/, 'HANDLERS 缺少 paper.restore')
  assert.match(API_INDEX, /'paper\.purge':\s*handlePaperPurge/, 'HANDLERS 缺少 paper.purge')

  const list = recycleListBody()
  assert.match(list, /ROLES\.ADMIN && role !== ROLES\.TEACHER/, '回收站列表必须校验管理员/老师')
  assert.match(list, /d\.is_deleted === true/, '只列出已删除（回收站）试卷')
  assert.match(list, /deleted_at: asString\(data\.deleted_at/, '应返回删除时间')
  assert.match(list, /assignment_count:/, '应返回关联作业数供前端提示')
  assert.match(list, /submission_count:/, '应返回关联提交数供前端提示')

  const restore = restoreBody()
  assert.match(restore, /ROLES\.ADMIN && role !== ROLES\.TEACHER/, '恢复必须校验管理员/老师')
  assert.match(restore, /PAPER_NOT_DELETED/, '非回收站试卷不执行恢复')
  assert.match(restore, /delete data\.is_deleted/, '恢复应清除 is_deleted 标记')
  assert.match(restore, /delete data\.deleted_at/, '恢复应清除 deleted_at')
  assert.match(restore, /delete data\.deleted_by/, '恢复应清除 deleted_by')
  assert.match(restore, /patchData\('questions'/, '恢复应连同卷内题目一起恢复')
  assert.match(restore, /writeAudit\(actor, 'paper\.restore'/, '恢复必须写审计')

  const purge = purgeBody()
  assert.match(purge, /ROLES\.ADMIN && role !== ROLES\.TEACHER/, '彻底删除必须校验管理员/老师')
  assert.match(purge, /PAPER_NOT_IN_RECYCLE/, '只能彻底删除回收站内的试卷')
  assert.match(purge, /PAPER_HAS_ASSIGNMENTS/, '有作业的试卷不能彻底删除')
  assert.match(purge, /PAPER_HAS_SUBMISSIONS/, '有提交的试卷不能彻底删除')
  assert.match(purge, /patchData\('rubrics'/, '彻底删除应对配套采分点打不可逆墓碑（保留版本账本）')
  assert.match(purge, /data\.purged = true/, '采分点墓碑应标记 purged')
  assert.match(purge, /deleteRowsByIds\('questions'/, '彻底删除应物理删除本卷题目')
  assert.match(purge, /deleteRowsByIds\('papers'/, '彻底删除应物理删除试卷')
  assert.match(purge, /writeAudit\(actor, 'paper\.purge'/, '彻底删除必须写审计留痕')
  // 物理删除原语确实发 DELETE
  assert.match(API_INDEX, /\.delete\(\)\.in\('id', unique\)\.select\('id'\)/, 'deleteRowsByIds 应调用 PostgREST DELETE')
})

test('前端调用与页面：题库「全部试卷」每行有删除按钮、行内二次确认（不用 window.confirm）、失败显示后端原因', () => {
  assert.match(CLIENT_API, /export const deletePaper = \(paperId\) => callRaw\('paper\.delete', \{ paper_id: paperId \}\)/)

  assert.match(ASSIGNMENTS, /import \{ createPaper, deletePaper, listPapers, listRecyclePapers, purgePaper, restorePaper \} from '\.\.\/\.\.\/lib\/api\.js'/)
  assert.match(ASSIGNMENTS, /async function handleDeletePaper\(item\)/)
  assert.match(ASSIGNMENTS, /function requestDeletePaper\(item\)/, '第一次点击只进入待确认状态')
  assert.match(ASSIGNMENTS, /setDeleteConfirmId\(paperId\)/, '应进入行内待确认')
  assert.ok(!/window\.confirm\(/.test(ASSIGNMENTS), '不得使用 window.confirm（内嵌预览里会被禁用导致点击无反应）')
  assert.match(ASSIGNMENTS, /deleteConfirmId === paperId/, '待确认行应切换为确认/取消')
  assert.match(ASSIGNMENTS, /'移入回收站'/, '应有行内确认移入回收站按钮')
  assert.match(ASSIGNMENTS, /setDeleteConfirmId\(''\)/, '应有取消按钮清掉确认态')
  assert.match(ASSIGNMENTS, /^\s*取消\s*$/m, '应显示「取消」按钮文案')
  assert.match(ASSIGNMENTS, /await deletePaper\(paperId\)/)
  assert.match(ASSIGNMENTS, /await load\(\)/, '删除成功后应刷新列表')
  assert.match(ASSIGNMENTS, /删除试卷失败/, '失败应显示 ErrorBanner')
  assert.match(ASSIGNMENTS, /删除中…/, '删除进行中应有状态')
  assert.match(ASSIGNMENTS, /deleting\.busyId === paperId \? '删除中…' : '删除'/, '每行删除按钮')
  // 已发布班级的试卷不再用 disabled（点了没反应），而是点击后显示原因
  assert.match(ASSIGNMENTS, /const published = Number\(item\.published_class_count\) \|\| 0/, '应读取已发布班级数')
  assert.match(ASSIGNMENTS, /if \(published > 0\) \{/, '已发布班级应点击后给出原因')
  assert.match(ASSIGNMENTS, /PAPER_HAS_ASSIGNMENTS/, '应提示已发布不能删除')
  assert.ok(!/disabled=\{Boolean\(deleting\.busyId\) \|\| Number\(item\.published_class_count\) > 0\}/.test(ASSIGNMENTS), '删除按钮不应因已发布而静默禁用')
  assert.ok(!/\.filter\([^)]*\)\s*\.delete/.test(ASSIGNMENTS))
})

test('前端回收站：展示已删试卷，提供「恢复」与行内二次确认的「彻底删除」', () => {
  assert.match(CLIENT_API, /export const listRecyclePapers = \(\) => callRaw\('paper\.recycleList', \{\}\)/)
  assert.match(CLIENT_API, /export const restorePaper = \(paperId\) => callRaw\('paper\.restore', \{ paper_id: paperId \}\)/)
  assert.match(CLIENT_API, /export const purgePaper = \(paperId\) => callRaw\('paper\.purge', \{ paper_id: paperId \}\)/)

  assert.match(ASSIGNMENTS, /回收站（\{recycle\.items\.length\}）/, '应有回收站标题与数量')
  assert.match(ASSIGNMENTS, /const loadRecycle = useCallback/, '应加载回收站列表')
  assert.match(ASSIGNMENTS, /await listRecyclePapers\(\)/)
  assert.match(ASSIGNMENTS, /async function handleRestorePaper\(item\)/)
  assert.match(ASSIGNMENTS, /await restorePaper\(paperId\)/)
  assert.match(ASSIGNMENTS, /async function handlePurgePaper\(item\)/)
  assert.match(ASSIGNMENTS, /await purgePaper\(paperId\)/)
  assert.match(ASSIGNMENTS, /function requestPurgePaper\(item\)/, '彻底删除必须先进入待确认')
  assert.match(ASSIGNMENTS, /setRecycleConfirmPurgeId\(paperId\)/)
  assert.match(ASSIGNMENTS, /recycleConfirmPurgeId === paperId/, '回收站行内二次确认')
  assert.match(ASSIGNMENTS, /'确认彻底删除'/, '应有确认彻底删除按钮')
  assert.match(ASSIGNMENTS, /'恢复'/, '应有恢复按钮')
  assert.match(ASSIGNMENTS, /'彻底删除'/, '应有彻底删除按钮')
  assert.match(ASSIGNMENTS, /已移入回收站/, '删除成功应提示已进入回收站')
  assert.match(ASSIGNMENTS, /有班级作业或学员提交记录，不能彻底删除/, '有作业/提交时应明确提示不能彻底删除')
  assert.match(ASSIGNMENTS, /已彻底删除试卷/, '彻底删除成功提示不可恢复')
  assert.ok(!/window\.confirm\(/.test(ASSIGNMENTS), '回收站也不得使用 window.confirm')
})
