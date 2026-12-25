import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { splitMaterialSections, parseMaterialHeadingLine } from '../../../src/features/paper/paperMaterial.js'
import { pageText } from './_helpers/source.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

test('材料分段：按「资料 1 / 资料 2」「材料一 / 材料二」拆成并排标签，正文与冒号后内容保留', () => {
  const text = [
    '给定资料',
    '',
    '资料 1',
    'G省有40个工业门类、34万多家排污单位……',
    '',
    '第二段：执法人员不足。',
    '',
    '资料 2',
    '2023年4月，G省A市工作人员通过平台发现……',
    '',
    '材料三：某市做法',
    '第一段做法正文。'
  ].join('\n')
  const parsed = splitMaterialSections(text)
  assert.equal(parsed.preamble, '给定资料', '裸「给定资料」只做前置说明，不占一个空标签')
  assert.equal(parsed.sections.length, 3)
  assert.deepEqual(
    parsed.sections.map((s) => s.label),
    ['资料 1', '资料 2', '材料三'],
    '标签名保留原文标题'
  )
  assert.match(parsed.sections[0].text, /G省有40个工业门类/)
  assert.match(parsed.sections[0].text, /执法人员不足/)
  assert.match(parsed.sections[1].text, /2023年4月/)
  assert.match(parsed.sections[2].text, /某市做法/, '标题行冒号后的正文不能丢')
  assert.match(parsed.sections[2].text, /第一段做法正文/)
  assert.ok(!parsed.sections[0].text.includes('资料 2'), '后一则材料的标题不得混进前一则正文')
})

test('材料分段：中文数字、带括号、带注释的资料标题都能识别；正文里提到「根据给定资料 1」不会误判', () => {
  assert.equal(parseMaterialHeadingLine('材料一')?.label, '材料一')
  assert.equal(parseMaterialHeadingLine('材料二：')?.label, '材料二')
  assert.equal(parseMaterialHeadingLine('【给定资料 2】')?.label, '给定资料 2')
  assert.equal(parseMaterialHeadingLine('给定资料 3（生态环境）')?.label, '给定资料 3')
  assert.equal(parseMaterialHeadingLine('资料 4').label, '资料 4')
  assert.equal(parseMaterialHeadingLine('请根据给定资料 1，概括主要做法。'), null, '题干句子不是标题')
  assert.equal(parseMaterialHeadingLine('G省有40个工业门类'), null)
  assert.equal(parseMaterialHeadingLine('给定资料'), null, '裸章节名不单独成标签')

  const text = '资料一\n甲\n给定资料二\n乙\n材料三\n丙'
  const parsed = splitMaterialSections(text)
  assert.deepEqual(parsed.sections.map((s) => s.label), ['资料一', '给定资料二', '材料三'])
  assert.equal(parsed.sections[0].text, '甲')
  assert.equal(parsed.sections[1].text, '乙')
  assert.equal(parsed.sections[2].text, '丙')
})

test('材料分段：没有可识别标题或只有一则材料时不拆标签（组件退回整段展示）', () => {
  assert.deepEqual(splitMaterialSections('').sections, [])
  assert.equal(splitMaterialSections('一段没有标题的给定资料正文。').sections.length, 0)
  const single = splitMaterialSections('资料 1\n只有一则材料的正文')
  assert.equal(single.sections.length, 1, '只有一则会拆出 1 段，但组件按 1 段处理不显示标签栏')
  const raw = '资料 1\n只有一则材料的正文\n请根据给定资料 1 作答'
  assert.equal(splitMaterialSections(raw).sections.length, 1, '正文里引用「给定资料 1」不算新标题')
})

test('MaterialTabs 组件（Ant Design Tabs）：并排标签点击切换，单段退回纯文本', () => {
  const tabs = read('src/components/MaterialTabs.jsx')
  assert.match(tabs, /import \{ Tabs \} from 'antd'/, '应使用 Ant Design Tabs 组件')
  assert.match(tabs, /splitMaterialSections\(raw\)/, '应复用材料分段解析')
  assert.match(tabs, /const multi = sections\.length > 1/, '多则材料才显示标签栏')
  assert.match(tabs, /if \(!multi\) \{/, '单段/无标题退回整段展示')
  assert.match(tabs, /const items = sections\.map\(\(section\) =>/, '每个材料并排渲染一个标签')
  assert.match(tabs, /<Tabs items=\{items\} defaultActiveKey=\{items\[0\]\.key\} size="small" type="card" \/>/, '标签栏用 antd Tabs（卡片式、小尺寸）')
  assert.doesNotMatch(tabs, /useEffect/, '不得在文本变化时重置当前标签')
})

test('样式与页面接线：标题栏水平并排；试卷详情/题目详情/学员作业/清洗/导入预览都用 MaterialTabs', () => {
  const css = read('src/antd.css')
  assert.match(css, /\.material-tabs__body\s*\{/, '材料正文样式')
  assert.match(css, /\.ant-tabs-card > \.ant-tabs-nav \.ant-tabs-tab/, '卡片式 Tabs 视觉细调')

  assert.match(read('src/pages/admin/AdminPaperDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js'), /<MaterialTabs text=\{materialText\} \/>/, '试卷详情给定资料用标签展示')
  assert.match(read('src/pages/admin/AdminQuestionDetail.jsx') + '\n' + read('src/features/admin/adminPaperView.js'), /<MaterialTabs text=\{sharedMaterial\} \/>/, '题目详情材料原文用标签展示')
  assert.match(read('src/pages/student/StudentPaperDetail.jsx'), /<MaterialTabs text=\{materialText\} \/>/, '学员试卷详情页材料用标签展示')
  const clean = pageText('src/pages/admin/AdminCleanPanel.jsx') + '\n' + read('src/features/paper/paperCleanView.js')
  assert.match(clean, /<MaterialTabs text=\{pack\.paper\.material_text\} \/>/, '清洗面板提供材料标签预览')
  assert.match(clean, /已识别到 \{materialSections\.length\} 则材料/)
})
