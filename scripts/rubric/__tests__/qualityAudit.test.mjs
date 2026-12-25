import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

import { normalizeRuleCode as clientRuleCode } from '../../../src/lib/ruleCode.js'
import { normalizeCode as scriptRuleCode } from '../parse.mjs'
import { parseRubricBlock, cleanPaperSource } from '../../../src/features/paper/paperPackClean.js'
import { parsePaperDocument, validateStructuredPaper, inferQuestionTypeFromText } from '../../../src/features/paper/paperDocImport.js'
import { suggestMaterialScope } from '../../../src/features/rubric/taxonomy.js'
import * as paperPack from '../../../src/features/paper/paperPack.js'
import {tree, pageText } from './_helpers/source.mjs'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8')

const grading = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'grading', 'engine.js'))
const backendRuleCode = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'rubric', 'ruleCode.js')).normalizeRuleCode
const paperLayout = require(path.join(ROOT, 'functions', 'api', 'lib', 'shared', 'backend', 'paper', 'docStandardize.js'))

test('规则编号归一三端一致（K1/k1/K-1/全角）', () => {
  const samples = ['K1', 'k1', ' K-1 ', 'K_1', 'ｋ１', 'K—1', 'A2', '要点1']
  for (const sample of samples) {
    const a = clientRuleCode(sample)
    assert.equal(scriptRuleCode(sample), a, '脚本解析与浏览器归一不一致：' + sample)
    assert.equal(backendRuleCode(sample), a, '后端与浏览器归一不一致：' + sample)
  }
})

test('清洗解析回归：无冒号分值行不被吞、正文首行关键词不被截断、无题块 ok=false', () => {
  const parsed = parseRubricBlock(['1. 打包办 15 分'])
  assert.equal(parsed.rules.length, 1)
  assert.equal(parsed.rules[0].max_score, 15)
  assert.equal(parsed.rules[0].criterion, '打包办')

  const src = [
    '2024 山东省考 A 卷（15 分）',
    'Q1 归纳概括（15 分）',
    '题干: 请概括主要做法。',
    '要求: 全面、准确。',
    '参考答案',
    '要求各地要高度重视。',
    '这是参考答案正文。',
    '评分标准',
    '1. 打包办 15 分',
    '判据: 要写打包办'
  ].join('\n')
  const cleaned = cleanPaperSource(src, { file: 'a.txt' })
  assert.equal(cleaned.ok, true)
  const q = cleaned.packs[0].questions[0]
  assert.equal(q.reference_answer, '要求各地要高度重视。\n这是参考答案正文。')
  assert.equal(q.rubric.rules.length, 1)

  const noQuestions = cleanPaperSource('只有一段说明文字，没有题号，也没有题型。', { file: 'note.txt' })
  assert.equal(noQuestions.ok, false)
  assert.equal(noQuestions.error.code, 'NO_QUESTIONS')
})

test('文档导入回归：解析字段入 analysis、Markdown 资料序号标题可用、结构化保留类目档案', () => {
  const doc = [
    '# T',
    '## 给定资料 1',
    'F市材料正文。',
    '## 题目',
    '### Q1 归纳概括（15 分）',
    '题干: 请概括主要做法。',
    '解析: 这是解析正文，不应该进题干。',
    '参考答案: 参考答案正文。'
  ].join('\n')
  const parsed = parsePaperDocument(doc)
  assert.match(parsed.paper.material_text, /F市材料正文/)
  assert.equal(parsed.questions[0].stem, '请概括主要做法。')
  assert.equal(parsed.questions[0].analysis, '这是解析正文，不应该进题干。')
  assert.equal(parsed.questions[0].reference_answer, '参考答案正文。')

  const structured = validateStructuredPaper({
    paper: { title: 'T' },
    questions: [{
      question_no: 'Q1',
      title: 't',
      question_type: 'analysis',
      subtype: 'analysis.relationship',
      elements: ['cause'],
      material_scope: 'multiple',
      context: { audience: '市民' },
      total_score: 15,
      stem: '请分析关系'
    }]
  })
  assert.equal(structured.questions[0].subtype, 'analysis.relationship')
  assert.deepEqual(structured.questions[0].elements, ['cause'])
  assert.equal(structured.questions[0].material_scope, 'multiple')
  assert.equal(structured.questions[0].context.audience, '市民')

  assert.equal(inferQuestionTypeFromText('请概括某市政府工作报告中的主要做法'), 'summary')
})

test('材料范围推断支持中文序数/两位数/起止范围', () => {
  assert.equal(suggestMaterialScope('根据材料一至三'), 'multiple')
  assert.equal(suggestMaterialScope('根据给定资料2—4'), 'multiple')
  assert.equal(suggestMaterialScope('根据材料1-10'), 'multiple')
  assert.equal(suggestMaterialScope('根据材料二和三'), 'multiple')
  assert.equal(suggestMaterialScope('根据给定资料2'), 'single')
})

test('标准包编辑：改判据/分值需重新确认；改题型清空旧子类档案', () => {
  const src = [
    '试卷',
    'Q1 归纳概括（15 分）',
    '题干: 请概括主要做法。',
    '参考答案: x',
    '评分标准',
    '1. 打包办 15 分',
    '判据: 要写打包办'
  ].join('\n')
  let p = cleanPaperSource(src, { file: 'b.txt' }).packs[0]
  p = paperPack.confirmPackQuestionRules(p, 0)
  assert.equal(p.questions[0].rubric.rules[0].review_status, 'confirmed')
  p = paperPack.updatePackRule(p, 0, 0, 'criterion', '新的判据')
  assert.equal(p.questions[0].rubric.rules[0].review_status, 'pending')
  assert.equal(paperPack.validatePaperPack(p).readyForImport, false)
  p = paperPack.updatePackRule(p, 0, 0, 'max_score', '14')
  assert.equal(p.questions[0].rubric.rules[0].review_status, 'pending')

  let qPack = paperPack.normalizePaperPack({
    schema: 'shenlun.paper/1',
    paper: { title: 'T' },
    questions: [{
      question_no: 'Q1',
      title: 't',
      question_type: 'summary',
      subtype: 'summary.single_element',
      elements: ['做法'],
      material_scope: 'single',
      context: { audience: '市民' },
      total_score: 15,
      stem: '请概括',
      rubric: { rules: [{ code: 'K1', max_score: 15, criterion: 'c', negative_example: 'n' }] }
    }]
  })
  qPack = paperPack.updatePackQuestion(qPack, 0, 'question_type', 'analysis')
  assert.equal(qPack.questions[0].subtype, '')
  assert.deepEqual(qPack.questions[0].elements, [])
  assert.equal(qPack.questions[0].material_scope, '')
})

test('评分引擎对原型键返回 STRATEGY_UNKNOWN；类目清洗不回填非法值；rubric.source 缺省合法', () => {
  assert.throws(
    () => grading.getScoringEngine('constructor'),
    (error) => error && error.code === 'SCORING_STRATEGY_UNKNOWN'
  )
  assert.equal(paperLayout.sanitizeTaxonomyProfile({ question_type: 'hacked' }, '非法').question_type, '')
  assert.equal(paperLayout.sanitizeTaxonomyProfile({ question_type: '' }, 'summary').question_type, 'summary')

  const standardized = paperLayout.sanitizeStandardizedResult({
    packs: [{
      paper: { title: 'T' },
      questions: [{
        question_no: 'Q1',
        question_type: 'summary',
        total_score: 10,
        stem: '题干',
        rubric: {
          rules: [{ code: 'K1', max_score: 10, criterion: 'c', negative_example: 'n', origin: 'source_text' }]
        }
      }]
    }]
  })
  const q = standardized.packs[0].questions[0]
  assert.equal(q.rubric.source, 'source_text')
  assert.notEqual(q.rubric.source, 'text')
})

test('后端安全修复静态核对：审核鉴权、初始化管理员、密钥 owner、墓碑清理、快照冻结', () => {
  const api = read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/model.js') + '\n' + read('functions/api/handlers/rubric.js') + '\n' + read('functions/api/handlers/grading.js') + '\n' + read('functions/api/handlers/submission.js') + '\n' + read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper')
  assert.match(api, /async function handleReviewGet\(payload\) \{\n  const auth = await requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/)
  assert.match(api, /async function handleReviewSave\(payload\) \{\n  const auth = await requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/)
  assert.match(api, /async function handleRubricGet\(payload\) \{\n  await requireStaffRole\(\[ROLES\.ADMIN, ROLES\.TEACHER\]\)/)
  assert.match(api, /async function hasAnyAdmin\(\)[\s\S]{0,300}eq\('data->>role', ROLES\.ADMIN\)/)
  assert.match(api, /owner_id: appConfigLib\.SYSTEM_OWNER_ID/, '模型 API 密钥配置只写系统 owner 行')
  assert.match(api, /secret: true/, '密钥配置行标记 secret')
  assert.ok(!/config\.aiKey|config\.ocr\.(?!anchor\.)/.test(api), '旧版密钥 / OCR 配置接口与读取逻辑已移除（OCR 题号锚点 config.ocr.anchor.* 除外）')
  assert.match(api, /data\.purged = true/)
  assert.match(api, /ANSWER_SNAPSHOT_MISMATCH/)
  assert.match(api, /RUBRIC_SNAPSHOT_MISMATCH/)
  assert.match(api, /function teacherClassScopeError/)
  assert.match(api, /const totalInferred = force &&/)
  const server = read('functions/student-api/kernel.js') + '\n' + read('functions/student-api/actions.js') + '\n' + tree('functions/student-api/actions') + '\n' + read('functions/student-api/server.js')
  assert.match(server, /const TEACHER_ONLY_FIELDS = \[/)
  assert.match(server, /'rubric_draft'/)
  assert.match(server, /STUDENT_DISABLED/)
  assert.match(server, /eq\('data->>revision'/)
})

test('前端健壮性修复静态核对：导入互斥、AI 不覆盖、模板不跨题型兜底', () => {
  const cleanPanel = pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js')
  assert.match(cleanPanel, /importingRef/, '清洗导入应互斥防重入')
  assert.doesNotMatch(cleanPanel, /rules: \[\] \}/)
  assert.match(cleanPanel, /questionHasAiBusy/)
  assert.match(cleanPanel, /import \{[^}]*useState[^}]*\} from 'react'/)
  assert.doesNotMatch(cleanPanel, /useMemo/)
  const rubrics = pageText('src/pages/admin/AdminRubrics.jsx')
  assert.match(rubrics, /SUPPORTED_TEMPLATES\.find\(\(template\) => template\.question_type === questionType\) \|\| null/)
  assert.doesNotMatch(rubrics, /NOT_IMPLEMENTED/)
  assert.match(rubrics, /setBuilder\(\(prev\) =>\s*\n\s*Object\.assign\(\{\}, prev, \{ version: String\(Number\(instantiated\.rubric\.version\) \+ 1\) \}\)/)
  assert.match(pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js'), /await confirmAction\(/, '已有采分点时用 antd Modal 确认而不是 window.confirm')
})

test('清洗结果页临时「保存整页为图片」：整页 PNG、按钮自隐藏、按需加载 html2canvas', async () => {
  const pkg = JSON.parse(read('package.json'))
  assert.ok(pkg.dependencies && pkg.dependencies.html2canvas, '依赖应包含 html2canvas（临时测试的整页截图）')

  const panel = pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js')
  assert.match(panel, /import \{ savePageAsImage \} from '\.\.\/\.\.\/lib\/saveAsImage\.js'/, '清洗面板复用整页存图模块')
  assert.match(panel, /hasShotContent = jobs\.some\(\(job\) => \(job\.packs && job\.packs\.length > 0\) \|\| Boolean\(job\.notice\)\)/, '有清洗输出后才显示截图按钮')
  assert.match(panel, /\{hasShotContent \? \([\s\S]{0,500}保存整页为图片（测试）/, '清洗出标准包/结果后才出现「保存整页为图片（测试）」按钮')
  assert.match(panel, /data-shot-hide="true"/, '截图按钮自身带隐藏标记，不进入截图')
  assert.match(panel, /onClick=\{handleSaveImage\}/, '按钮调用整页存图处理函数')
  assert.match(panel, /async function handleSaveImage\(\)/, '缺少整页存图处理函数')
  assert.match(panel, /savePageAsImage\(\)/, '调用整页存图模块')
  assert.match(panel, /临时测试功能/, '界面标注这是临时测试功能')

  const mod = read('src/lib/saveAsImage.js')
  assert.match(mod, /await import\('html2canvas'\)/, 'html2canvas 按需动态加载')
  assert.match(mod, /handleDynamicImportFailure\(error\)/, '动态加载失败走统一刷新兜底')
  assert.match(mod, /html2canvas\(document\.body, \{/, '截取整页 document.body')
  assert.match(mod, /scrollWidth/, '按整页宽度生成画布')
  assert.match(mod, /scrollHeight/, '按整页高度生成画布')
  assert.match(mod, /visibility = 'hidden'/, '截取前临时隐藏测试按钮（保持布局不跳动）')
  assert.match(mod, /visibility = visibility/, '截取后恢复按钮显示')
  assert.match(mod, /onclone: \(clonedDoc\) => \{/, '截图克隆里修正 sticky 定位')
  assert.match(mod, /querySelectorAll\('\.app-sider, \.app-header'\)/, '侧栏与顶栏在整页截图里改为普通文档流')
  assert.match(mod, /toBlob\(/, '导出 PNG 用 canvas.toBlob')
  assert.match(mod, /link\.download = fileName/, '以 PNG 文件下载')
  assert.match(mod, /文档清洗结果-/, '文件名前缀为「文档清洗结果-」')

  const { imageFileName } = await import('../../../src/lib/saveAsImage.js')
  assert.equal(imageFileName(new Date(2026, 11, 20, 11, 5, 9)), '文档清洗结果-20261220-110509.png')
})

test('长文本提示统一分条换行：错误条、清洗提示、老师审核、生成违规与表格枚举', () => {
  const banner = read('src/components/ErrorBanner.jsx')
  assert.match(banner, /whiteSpace: 'pre-line'/, '通用错误条应按换行展示多条信息')

  const clean = pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js')
  assert.match(clean, /planNotes\.map\(\(n\) => '· ' \+ n\)\.join\('\\n'\)/, '未识别试卷套别时说明逐条换行')
  assert.match(clean, /setNotes\.map\(\(n\) => '· ' \+ n\)\.join\('\\n'\)/, '未归并出标准包时说明逐条换行')

  const review = pageText('src/pages/teacher/TeacherReview.jsx')
  assert.match(review, /setFormError\(errors\.map\(\(item\) => '· ' \+ item\)\.join\('\\n'\)\)/, '老师终审校验错误逐条换行，不再用分号拼成一段')

  const rubrics = pageText('src/pages/admin/AdminRubrics.jsx')
  assert.match(rubrics, /校验未通过（\$\{violations\.length\} 项，明细见下）/, '生成失败标题只给条数，明细交给列表')
  assert.match(rubrics, /genericRules[\s\S]{0,200}\.map\([\s\S]{0,200}\.join\('\\n'\)/, '模板通用规则在表格里逐条换行')

  const taxonomy = read('src/components/TaxonomyReference.jsx')
  assert.match(taxonomy, /sub\.prompt_markers\.map\(\(item\) => '· ' \+ item\)\.join\('\\n'\)/, '判定特征逐条换行')
  assert.match(taxonomy, /sub\.common_mistakes\.map\(\(item\) => '· ' \+ item\)\.join\('\\n'\)/, '常见失误逐条换行')
})

test('Ant Design 接入：Provider、主题、壳层与弹层反馈桥接完整', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.ok(pkg.dependencies && pkg.dependencies.antd, '依赖应包含 antd')
  assert.ok(pkg.dependencies['@ant-design/icons'], '依赖应包含 @ant-design/icons')
  const main = read('src/main.jsx')
  assert.match(main, /import 'antd\/dist\/reset.css'/, '应引入 antd reset 样式')
  assert.match(main, /<AntdProvider>/, '应用应包在 AntdProvider 内')
  assert.match(read('src/components/AntdProvider.jsx'), /ConfigProvider locale=\{zhCN\} theme=\{antdTheme\}/, 'ConfigProvider 应带中文语言包与主题')
  assert.match(read('src/components/AntdProvider.jsx'), /<AntdApp>/, '应挂 antd App 上下文供 message/modal 使用')
  const shell = read('src/components/AppShell.jsx')
  for (const token of ['Layout', 'Sider', 'Menu', 'Header', 'Drawer', 'Dropdown']) {
    assert.ok(shell.includes(token), '壳层缺少 antd 组件 ' + token)
  }
  const app = read('src/App.jsx')
  assert.match(app, /<Tag color="green"/, '学员顶栏用 antd Tag')
  assert.match(app, /<Result/, '403/404 用 antd Result')
  assert.match(app, /<Card className="app-boot__card"/, '未登录页用 antd Card')
  const feedback = read('src/lib/uiFeedback.js')
  assert.match(feedback, /bridge\.modal\.confirm/, '确认框走 antd Modal')
  assert.match(feedback, /bridge\.message\.success/, '提示走 antd message')
  const cleanRoot = pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js')
  assert.doesNotMatch(cleanRoot, /window\.confirm\(/, '不得再使用 window.confirm（iframe 下会被拦截）')

  // 外壳细节：折叠按钮在侧栏顶部（原品牌位），顶栏标题显示当前栏目名
  assert.match(shell, /app-sider__toggle/, '折叠/展开按钮应位于侧栏头部')
  assert.match(shell, /aria-label="收起侧边导航"/, '侧栏展开时提供收起按钮')
  assert.match(shell, /aria-label="展开侧边导航"/, '侧栏收起时提供展开按钮')
  assert.doesNotMatch(shell, /app-header__toggle"[\s\S]{0,160}collapsed/, '桌面端顶栏不应再放折叠按钮')
  assert.match(app, /title: '班级管理'/, '路由表应登记各栏目页面标题')
  assert.match(app, /title=\{matchedRoute && matchedRoute\.title \? matchedRoute\.title : undefined\}/, '顶栏标题应取当前路由栏目名')

  // 根地址 #/ 不是页面：按当前角色（或学员 token）落到各自首页，不得显示「页面不存在」
  assert.match(app, /const isRootHash = !hash \|\| hash === '#' \|\| hash === '#\/'/, '应识别根地址')
  assert.match(app, /window\.location\.hash !== roleHome\) window\.location\.hash = roleHome/, '根地址应改写为角色首页')
  assert.match(app, /if \(isRootHash && roleHome\) \{/, '重定向期间不渲染 404')
  assert.match(app, /hasStudentToken && !\(me && me\.signedIn\)\s*\?\s*ROLE_HOME\[ROLES\.STUDENT\]/, '仅持学员 token 的根地址应落到学员作业页')

  // 顶栏已有栏目标题后，内容区不再重复同名标题/副标题（副标题已整体去掉）
  const shellPages = [
    'src/pages/admin/AdminClasses.jsx',
    'src/pages/admin/AdminAssignments.jsx',
    'src/pages/admin/AdminStats.jsx',
    'src/pages/admin/AdminRubrics.jsx',
    'src/pages/admin/AdminQuestionDetail.jsx',
    'src/pages/AiGradePage.jsx',
    'src/pages/teacher/TeacherQueue.jsx',
    'src/pages/teacher/TeacherReview.jsx',
    'src/pages/ReportView.jsx',
    'src/pages/AccountPage.jsx'
  ]
  for (const rel of shellPages) {
    const source = read(rel)
    assert.doesNotMatch(source, /<h2 className="(card__title|page-head__title)">/, rel + ' 内容区不应再重复栏目标题')
    assert.doesNotMatch(source, /className="page-head"/, rel + ' 不应再保留旧 page-head 标题区')
  }
  assert.doesNotMatch(read('src/pages/admin/AdminSettings.jsx') + '\n' + read('src/features/admin/adminSettingsView.js'), /<h2 className="card__title">应用设置<\/h2>/, '应用设置页不应重复栏目标题（无权访问提示卡保留）')
  assert.doesNotMatch(app, /subtitle: '/, '路由表不应再登记栏目副标题')
  assert.doesNotMatch(app, /matchedRoute\.subtitle/, '顶栏不再传入副标题')
  assert.doesNotMatch(read('src/components/AppShell.jsx'), /subtitle,/, '外壳不应再接收 subtitle 属性')
  assert.doesNotMatch(read('src/components/AppShell.jsx'), /\{subtitle\}/, '顶栏标题下不应再渲染说明副标题')

  // 题库页管理顺序说明收进顶栏标题旁的蓝色提示图标（悬浮展示），不再占内容区顶部
  const assignmentsPage = read('src/pages/admin/AdminAssignments.jsx')
  assert.doesNotMatch(assignmentsPage, /<Alert[\s\S]{0,400}管理顺序/, '题库页内容区不应再放大段「管理顺序」提示条')

  // 原「题库」改称「试卷库」（页面按试卷组织）：左侧菜单、顶栏标题与各页文案同步改名
  assert.match(shell, /hash: '#\/admin\/assignments', label: '试卷库'/, '左侧菜单应叫「试卷库」')
  assert.match(app, /不是建试卷库的前提/, '管理顺序说明随栏目名改为「试卷库」')
  for (const rel of [
    'src/pages/admin/AdminAssignments.jsx',
    'src/pages/admin/AdminPaperDetail.jsx',
    'src/pages/admin/AdminQuestionDetail.jsx',
    'src/pages/admin/AdminRubrics.jsx',
    'src/pages/admin/AdminCleanPanel.jsx',
    'src/pages/admin/AdminComposePanel.jsx',
    'src/pages/admin/AdminOps.jsx',
    'src/components/DraftQuestionEditor.jsx'
  ]) {
    assert.doesNotMatch(read(rel), /题库/, rel + ' 不应残留旧名「题库」')
  }
  assert.match(read('src/pages/admin/AdminComposePanel.jsx') + '\n' + read('src/features/admin/adminPaperView.js'), /保存并入试卷库（\$\{editor\.questions\.length\} 题）/, '保存按钮文案同步为并入试卷库')
  assert.match(pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js'), /并入试卷库/, '清洗面板按钮与说明同步为并入试卷库')
  assert.match(read('functions/api/index.js') + '\n' + read('functions/api/kernel.js') + '\n' + read('functions/api/handlers/paper.js') + '\n' + tree('functions/api/handlers/paper'), /先在「试卷库」新建或进入一套试题/, '后端提示同步为试卷库')

  // 题库页重排为「添加试卷 / 管理试卷 / 回收站」三个页签；左侧导航已有采分点库，不再放重复链接
  assert.match(assignmentsPage, /import \{[^}]*Tabs[^}]*\} from 'antd'/, '题库页用 antd Tabs 分页签')
  assert.match(assignmentsPage, /key: 'add',[\s\S]{0,160}添加试卷/, '题库页应有「添加试卷」页签')
  assert.match(assignmentsPage, /key: 'manage',[\s\S]{0,160}管理试卷/, '题库页应有「管理试卷」页签')
  assert.match(assignmentsPage, /key: 'recycle',[\s\S]{0,160}回收站（\{recycle\.items\.length\}）/, '回收站应作为独立页签与管理试卷并列')
  assert.match(assignmentsPage, /const \[tab, setTab\] = useState\('add'\)/, '进入试卷库默认落在「添加试卷」页签')
  assert.match(assignmentsPage, /\{tab === 'add' \? \(/, '添加试卷页签内容按 tab 条件渲染')
  assert.match(assignmentsPage, /\{tab === 'manage' \? \(/, '管理试卷页签内容按 tab 条件渲染')
  assert.match(assignmentsPage, /\{tab === 'recycle' \? \(\s*<Card[\s\S]{0,200}回收站（\{recycle\.items\.length\}）/, '回收站内容在独立页签内渲染')

  // 试卷详情同样保留试卷库的三个页签（添加试卷 / 管理试卷 / 回收站），点击可回对应页签
  const detailPage = read('src/pages/admin/AdminPaperDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
  assert.match(detailPage, /import \{[^}]*Tabs[^}]*\} from 'antd'/, '试卷详情用 antd Tabs 展示试卷库页签')
  assert.match(detailPage, /<Tabs\s+className="page-tabs"\s+activeKey="manage"\s+onChange=\{\(key\) => onNavigate\('#\/admin\/assignments\?tab=' \+ key\)\}/, '试卷详情属「管理试卷」页，点页签回到试卷库对应页签')
  assert.match(detailPage, /key: 'add',[\s\S]{0,160}添加试卷/, '试卷详情页签含「添加试卷」')
  assert.match(detailPage, /key: 'manage',[\s\S]{0,160}管理试卷/, '试卷详情页签含「管理试卷」')
  assert.match(detailPage, /key: 'recycle',[\s\S]{0,200}回收站/, '试卷详情页签含「回收站」')
  assert.match(detailPage, /listRecyclePapers\(\)/, '试卷详情页签显示回收站数量需读取回收站列表')
  assert.match(detailPage, /onNavigate\('#\/admin\/assignments\?tab=manage'\)/, '「返回试卷库」回到管理试卷页签')
  // 路由解析支持 ?tab= 查询串；试卷库按 ?tab= 定位页签，没有则回默认「添加试卷」
  assert.match(app, /const queryIndex = body\.indexOf\('\?'\)/, '哈希路由解析查询串')
  assert.match(app, /return \{ name: route\.name, params, query \}/, '路由结果携带 query')
  assert.match(assignmentsPage, /const requestedTab = route && route\.query \? route\.query\.tab : ''/, '试卷库读取 ?tab= 参数')
  assert.match(assignmentsPage, /PAPER_TABS\.includes\(requestedTab\) \? requestedTab : 'add'/, '合法 ?tab= 定位页签，否则回到「添加试卷」')
  assert.match(assignmentsPage, /onNavigate\('#\/admin\/assignments' \+ \(key \? '\?tab=' \+ key : ''\)\)/, '切换页签同步到地址栏')
  assert.doesNotMatch(assignmentsPage, /打开采分点库|onNavigate\('#\/admin\/rubrics'\)/, '试卷库页不再放重复的采分点库链接（左侧导航已有）')
  // 添加方式收成两种：手动录入 / 文档录入（文档录入只保留文档清洗一个入口）
  assert.match(assignmentsPage, /const ADD_MODES = \[[\s\S]{0,900}key: 'compose',[\s\S]{0,400}title: '手动录入'/, '添加方式卡片一：手动录入')
  assert.match(assignmentsPage, /const ADD_MODES = \[[\s\S]{0,1400}key: 'doc',[\s\S]{0,300}title: '文档录入'/, '添加方式卡片二：文档录入')
  assert.doesNotMatch(assignmentsPage, /DOC_MODES|docMode|AdminDocImportPanel|上传文档导入/, '不再有「上传文档导入」面板与顶部子模式切换')
  assert.match(assignmentsPage, /\{addMode === 'doc' \? \(\s*<AdminCleanPanel/, '文档录入只渲染「文档清洗 → 标准包」入口')
  // 手动录入：不再用 Segmented 切换，改成上下堆叠的两张卡「新建试卷」与「AI 整理」，各自提交、互不依赖必填项
  assert.doesNotMatch(assignmentsPage, /COMPOSE_MODES|composeMode|composeHasEditor|onEditorChange/, '手动录入不再用顶部子模式切换或共享提交状态')
  assert.doesNotMatch(assignmentsPage, /<AdminComposePanel[\s\S]{0,200}paper=/, '成卷面板不再依赖外层新建试卷表单的字段')
  const composeStart = assignmentsPage.indexOf("addMode === 'compose'")
  const blankTitle = assignmentsPage.indexOf('新建试卷', composeStart)
  const composePanelAt = assignmentsPage.indexOf('<AdminComposePanel', composeStart)
  assert.ok(composeStart >= 0 && blankTitle > composeStart, '添加页「手动录入」第一张卡标题为「新建试卷」')
  assert.ok(composePanelAt > blankTitle, '「AI 整理」卡接在「新建试卷」卡下方（上下结构）')
  assert.match(assignmentsPage, /新建试卷[\s\S]{0,400}试卷名称 \*/, '第一张卡「新建试卷」含试卷名称必填项')
  assert.match(assignmentsPage, /给定资料原文（选填：整卷共享的阅读材料，学员端会展示）/, '给定资料原文应标明是整卷共享、学员可见的阅读材料')
  assert.match(assignmentsPage, /留空可稍后在试卷详情补录/, '给定资料原文提示留空可稍后补录')
  assert.match(assignmentsPage, /if \(event && typeof event\.preventDefault === 'function'\) event\.preventDefault\(\)/, 'handleCreate 兼容按钮点击与表单提交')
  assert.match(assignmentsPage, /onClick=\{\(\) => handleCreate\(\)\}/, '空白试卷表单底部按钮调用 handleCreate')
  assert.match(assignmentsPage, /actionLabel="去添加试卷"/, '管理试卷为空时引导去添加试卷')
  assert.match(read('src/antd.css'), /\.admin-papers__modes \{[\s\S]{0,160}repeat\(2, minmax\(0, 1fr\)\)/, '添加方式卡片网格两列')
  assert.match(read('src/antd.css'), /\.admin-papers__mode--active/, '添加方式选中态样式')
  assert.match(app, /title: '试卷库', tipTitle: '管理顺序', tip: '先建试卷，或用「手动录入（新建试卷 \/ AI 整理）\/ 文档录入（文档清洗标准包）」/, '管理顺序说明应在路由表登记为 tips')
  assert.match(app, /tip=\{matchedRoute && matchedRoute\.tip \? matchedRoute\.tip : undefined\}/, '外壳应收到路由提示文案')
  assert.match(app, /tipTitle=\{matchedRoute && matchedRoute\.tipTitle \? matchedRoute\.tipTitle : undefined\}/, '外壳应收到提示标题')
  const infoTip = read('src/components/InfoTip.jsx')
  assert.match(infoTip, /import \{ Popover \} from 'antd'/, '公共说明组件使用 antd Popover')
  assert.match(infoTip, /<InfoCircleFilled/, '公共说明组件为蓝色圆形 info 图标')
  assert.match(infoTip, /trigger="hover"/, '鼠标悬浮展示说明')
  assert.match(infoTip, /app-header__tip-text/, '说明气泡正文样式类')
  assert.match(shell, /import InfoTip from '\.\/InfoTip\.jsx'/, '外壳复用公共 InfoTip')
  assert.match(shell, /<InfoTip title=\{tipTitle \|\| '说明'\}>\{tip\}<\/InfoTip>/, '外壳提示由 InfoTip 渲染')
  assert.match(read('src/antd.css'), /\.app-header__tip-text/, '提示气泡正文样式')
  assert.match(read('src/antd.css'), /\.info-tip \{/, '公共说明图标样式')

  // 凡是「说明口径」形式的静态说明，统一收进标题后的 InfoTip，不再占内容区
  const rubricsPage = pageText('src/pages/admin/AdminRubrics.jsx')
  assert.match(rubricsPage, /import InfoTip from '\.\.\/\.\.\/components\/InfoTip\.jsx'/, '采分点库复用公共 InfoTip')
  assert.match(rubricsPage, /key: 'reusable',[\s\S]{0,120}可复用[\s\S]{0,80}<InfoTip title="评分标准两层模型"[\s\S]{0,300}可复用层（generic）/, '两层模型说明应放到「可复用」页签文字后的说明图标')
  assert.doesNotMatch(rubricsPage, /type="info"[\s\S]{0,260}可复用层（generic）/, '两层模型说明不应再以整块 Alert 展示')
  assert.doesNotMatch(rubricsPage, /一、可复用采分点：评分标准两层模型<\/*[\s\S]{0,20}InfoTip/, '两层模型说明不应再放在卡片标题上')
  assert.match(rubricsPage, /已入库采分点（数据库，\{rubrics\.length\} 条）[\s\S]{0,100}<InfoTip title="已入库逐题采分点">/, '已入库采分点列表说明应放到标题后')
  assert.match(rubricsPage, /不可复用采分点：选择题目[\s\S]{0,100}<InfoTip title="不可复用采分点">/, '选择题目说明应放到标题后')
  assert.match(rubricsPage, /为选中的题目生成不可复用采分点（逐题内容要点）[\s\S]{0,100}<InfoTip title="生成流程">/, '生成流程说明应放到标题后')

  const taxonomyPage = read('src/components/TaxonomyReference.jsx')
  assert.match(taxonomyPage, /import InfoTip from '\.\/InfoTip\.jsx'/, '标准类目页复用公共 InfoTip')
  assert.match(taxonomyPage, /<InfoTip title="三条硬规则">/, '三条硬规则收进标题后的说明图标')
  assert.doesNotMatch(taxonomyPage, /<Alert\b/, '标准类目页不应再放整块说明 Alert')
  assert.match(taxonomyPage, /三、采分点分组映射（rubric\.rules\[\]\.group → 维度）[\s\S]{0,140}<InfoTip title="分组映射">/, '分组映射说明收进标题后')
  assert.match(taxonomyPage, /五、文章写作档位（tiered）与要素\/范围标签[\s\S]{0,120}<InfoTip title="文章写作档位">/, '文章写作档位说明收进标题后')

  const aiGradePage = pageText('src/pages/AiGradePage.jsx') + '\n' + read('src/features/grading/gradingPresentation.jsx')
  assert.doesNotMatch(aiGradePage, /铁律：模型不产出任何分数/, '铁律说明不再占内容区')
  assert.match(app, /title: 'AI 初批', tipTitle: 'AI 初批口径', tip: '铁律：模型不产出任何分数/, '铁律说明进入路由提示')
  assert.match(aiGradePage, /2\. 作答文本[\s\S]{0,80}<InfoTip title="作答文本说明">/, '作答文本说明收进卡片标题后')
  assert.match(aiGradePage, /证据定位（后端在原文里算出来的字符区间）[\s\S]{0,80}<InfoTip title="证据定位口径">/, '证据定位说明收进卡片标题后')

  const submitPage = read('src/pages/student/StudentSubmit.jsx')
  assert.doesNotMatch(submitPage, /student-submit__warning/, '学员提交页不再放整块警告条')
  assert.match(submitPage, /上传作答[\s\S]{0,40}<InfoTip title="提交说明">[\s\S]{0,80}提交后不可物理删除/, '提交说明收进页面标题后')
  assert.match(submitPage, /2\. 作答内容（文本）[\s\S]{0,60}<InfoTip title="作答文本说明">/, '作答文本说明收进卡片标题后')
  assert.match(submitPage, /3\. 选择作答图片（多页，选填）[\s\S]{0,60}<InfoTip title="作答图片说明">/, '作答图片说明收进卡片标题后')

  const reportPage = read('src/pages/ReportView.jsx')
  assert.match(reportPage, /AI 初批 vs 老师终审[\s\S]{0,80}<InfoTip title="候选池口径">/, '候选池口径收进卡片标题后')
  assert.match(reportPage, /扣分点对应的原文批注[\s\S]{0,80}<InfoTip title="批注层说明">/, '批注层说明收进卡片标题后')

  const reviewPage = pageText('src/pages/teacher/TeacherReview.jsx')
  assert.match(reviewPage, /新增规则（\{newRules\.length\}）[\s\S]{0,80}<InfoTip title="新增规则说明">/, '新增规则说明收进标题后')
  assert.match(reviewPage, /<InfoTip title="保存流程"/, '保存流程说明收进提示图标')

  const composePage = read('src/pages/admin/AdminComposePanel.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
  assert.match(composePage, /<Card[\s\S]{0,160}title=\{\s*<Typography\.Title level=\{5\}[^>]*>\s*AI 整理\s*<InfoTip title="整理说明">/, '成卷面板独立卡片，标题「AI 整理」后挂整理说明')
  assert.match(composePage, /这里录入的是<strong>题目与赋分要点<\/strong>（不是试卷的「给定资料原文」）/, '整理说明应区分题目录入与给定资料原文')
  assert.match(composePage, /只建一份空白试卷（不整理题目）请在上方「新建试卷」里直接创建/, '整理说明指向「新建试卷」卡')
  assert.match(composePage, /一、试卷信息（可修改）[\s\S]{0,300}试卷标题 \*/, '整理出的试卷信息在面板内可改（不依赖外层必填项）')
  assert.match(composePage, /二、题目与赋分要点（可修改、可增删）/, '题目与赋分要点为第二节')
  assert.doesNotMatch(composePage, /paperDraft|onEditorChange|showPaperFields/, '成卷面板不再耦合外层新建试卷表单')
  const cleanPage = pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js')
  assert.match(cleanPage, /选择要清洗的原件（可一次多选相关文档：题本、评分标准、答案、解析…）[\s\S]{0,80}<InfoTip title="文档清洗说明">/, '清洗说明收进选择原件标签后')
  assert.ok(!/title=\{\s*<span>\s*文档清洗 → 标准试卷包/.test(cleanPage), '清洗面板不再单独放卡片标题')
  const questionDetail = read('src/pages/admin/AdminQuestionDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
  assert.match(questionDetail, /绑定的采分点[\s\S]{0,80}<InfoTip title="采分点版本冻结说明">/, '采分点冻结说明收进标题后')
  const paperDetail = read('src/pages/admin/AdminPaperDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js')
  assert.match(paperDetail, /本卷题目（\{questions\.length\}）[\s\S]{0,80}<InfoTip title="发题与计分依据">/, '发题计分说明收进标题后')

  // 采分点库「前后端契约」说明同样收进顶栏提示图标，不再占内容区
  assert.doesNotMatch(pageText('src/pages/admin/AdminRubrics.jsx'), /admin-rubrics__contract|前后端契约/, '采分点库内容区不应再渲染「前后端契约」卡片')
  assert.match(app, /const RUBRIC_CONTRACT_TIP = \[/, '契约说明应集中定义在路由表旁')
  assert.match(app, /title: '采分点库', tipTitle: '前后端契约', tip: RUBRIC_CONTRACT_TIP/, '采分点库路由应带契约提示')
  assert.match(app, /RUBRIC_CONTRACT_TIP = \[[\s\S]{0,600}rubric\.import 冻结入库并绑定题目/, '契约提示应保留接口说明要点')
  assert.match(app, /RUBRIC_CONTRACT_TIP = \[[\s\S]{0,900}scripts\/rubric\/import\.mjs/, '契约提示应保留命令行导入器说明')

  // 班级管理页改为 antd 组件，不再有未套样式的原生表单控件
  const classesPage = read('src/pages/admin/AdminClasses.jsx')
  assert.match(classesPage, /import \{[^}]*Form[^}]*Input[^}]*Table[^}]*\} from 'antd'/, '班级页应使用 antd Form/Input/Table')
  assert.doesNotMatch(classesPage, /<(input|select|textarea)\b/, '班级页不应再残留原生的无样式控件')
  const antdCss = read('src/antd.css')
  assert.match(antdCss, /\.app-content input:not\(\.ant-input\)/, '全局应兜底未加类名的原生表单控件样式')
  assert.match(antdCss, /\.app-content select:not\(\.ant-select-selector\)/, '全局应兜底下拉框样式')

  // 防回归：兜底规则必须排除 antd 组件内部控件（class 含 ant-），否则 antd Select 的
  // 内部搜索 input.ant-select-selection-search-input 会被加上边框/背景，叠成「虚影」双层框
  assert.match(antdCss, /\.app-content input:not\(\.ant-input\):not\(\[class\*='ant-'\]\)/, '输入兜底规则排除 antd 内部 input')
  assert.match(antdCss, /\.app-content select:not\(\.ant-select-selector\):not\(\[class\*='ant-'\]\)/, '下拉兜底规则排除 antd 内部控件')
  assert.match(antdCss, /\.app-content textarea:not\(\.ant-input\):not\(\[class\*='ant-'\]\)/, '文本域兜底规则排除 antd 内部 textarea')
  assert.match(antdCss, /\.app-student__main input:not\(\.ant-input\):not\(\[class\*='ant-'\]\)/, '学员端输入兜底同样排除 antd 内部 input')
  assert.match(antdCss, /ant-select-selection-search-input/, '注释应说明排除 Select 内部搜索输入框的原因')

  // 数据统计的刷新工具条与运行状态一致：置于内容顶部，不再塞进卡片标题行里
  const statsPage = read('src/pages/admin/AdminStats.jsx')
  assert.match(statsPage, /最近刷新 \$\{formatTime\(state\.loadedAt\)\}/, '统计页顶部显示最近刷新时间')
  assert.match(statsPage, /刷新统计/, '统计页刷新按钮文案')
  assert.ok(
    statsPage.indexOf('刷新统计') < statsPage.indexOf('按状态计数'),
    '刷新按钮应位于统计卡片之前的工具条中'
  )
  assert.match(statsPage, /import \{[^}]*Card[^}]*Progress[^}]*\} from 'antd'/, '统计页应用 antd Card/Progress')
  assert.doesNotMatch(statsPage, /条形长度只用于相对比较/, '统计口径说明不再作为脚注占内容区')
  assert.match(app, /title: '数据统计', tipTitle: '统计口径', tip: '条形长度只用于相对比较/, '统计口径说明进入路由提示')
  const opsPage = read('src/pages/admin/AdminOps.jsx')
  assert.match(opsPage, /<Checkbox/, '运行状态自动刷新改用 antd Checkbox')
  assert.match(opsPage, /刷新状态/, '运行状态刷新按钮文案保留')

  // 全站页面/组件：交互控件、表格、卡片统一为 antd 组件（仅隐藏的 file input 例外）
  const allPages = [
    'src/pages/admin/AdminAssignments.jsx',
    'src/pages/admin/AdminPaperDetail.jsx',
    'src/pages/admin/AdminQuestionDetail.jsx',
    'src/pages/admin/AdminRubrics.jsx',
    'src/pages/admin/AdminCleanPanel.jsx',
    'src/pages/admin/AdminComposePanel.jsx',
    'src/pages/admin/AdminOps.jsx',
    'src/pages/admin/AdminSettings.jsx',
    'src/pages/admin/AdminStats.jsx',
    'src/pages/admin/AdminClasses.jsx',
    'src/pages/AiGradePage.jsx',
    'src/pages/teacher/TeacherReview.jsx',
    'src/pages/teacher/TeacherQueue.jsx',
    'src/pages/student/StudentSubmit.jsx',
    'src/pages/student/StudentAssignments.jsx',
    'src/pages/student/StudentPaperDetail.jsx',
    'src/pages/student/StudentReports.jsx',
    'src/pages/ReportView.jsx',
    'src/components/PaperReports.jsx',
    'src/components/DraftQuestionEditor.jsx',
    'src/components/AnnotationStage.jsx',
    'src/components/TaxonomyReference.jsx'
  ]
  for (const rel of allPages) {
    const source = read(rel)
    assert.doesNotMatch(source, /<button\b/, rel + ' 仍有原生 button')
    assert.doesNotMatch(source, /<select\b/, rel + ' 仍有原生 select')
    assert.doesNotMatch(source, /<textarea\b/, rel + ' 仍有原生 textarea')
    assert.doesNotMatch(source, /<table\b/, rel + ' 仍有原生 table')
    assert.doesNotMatch(source, /<input\b/, rel + ' 仍有原生 input（文件选择也应改用 antd Upload）')
    assert.doesNotMatch(source, /window\.(confirm|alert|prompt)\(/, rel + ' 不得使用原生弹窗')
    assert.doesNotMatch(source, /bodyStyle=/, rel + ' 不得使用已废弃的 bodyStyle')
  }

  // 文件选择统一用 antd Upload（按钮触发），不再出现浏览器默认样式的原生 file input
  for (const rel of [
    'src/pages/admin/AdminCleanPanel.jsx',
    'src/pages/student/StudentSubmit.jsx',
    'src/pages/student/StudentPaperSubmit.jsx'
  ]) {
    const source = read(rel)
    assert.match(source, /import \{[^}]*Upload[^}]*\} from 'antd'/, rel + ' 应使用 antd Upload')
    assert.match(source, /<Upload\b/, rel + ' 应渲染 antd Upload')
    assert.match(source, /showUploadList=\{false\}/, rel + ' 不显示内置上传列表')
    assert.match(source, /beforeUpload=\{\(file, fileList\) => \{/, rel + ' 用 beforeUpload 拦截（本地上传/解析，不走默认上传）')
  }
  assert.match(pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js'), /<Button type="primary" icon=\{<UploadOutlined \/>\}>选择要清洗的原件（可多选）<\/Button>/, '清洗面板按钮走 antd 蓝色主按钮 + UploadOutlined')
  assert.match(read('src/pages/student/StudentSubmit.jsx'), /<Button type="primary" icon=\{<UploadOutlined \/>\}>选择作答图片（可多选）<\/Button>/, '学员选图按钮走 antd 蓝色主按钮 + UploadOutlined')
})
