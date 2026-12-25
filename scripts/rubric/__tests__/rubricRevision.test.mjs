import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pageText } from './_helpers/source.mjs'
import {
  instantiateTemplate,
  sha256Hex
} from '../../../src/features/rubric/rubricTemplate.js'
import {
  RUBRIC_REVISION_SOURCE,
  buildRevisionRubric,
  createBlankRevisionRule,
  maxKnownVersion,
  nextRevisionRuleCode,
  revisionDraftFromRubric,
  splitRevisionTags
} from '../../../src/features/rubric/rubricRevision.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..', '..')

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

const CATALOG = JSON.parse(read('src/data/rubricTemplates.json'))
const TAG_RULES = JSON.parse(read('scripts/rubric/tag-rules.json'))
const TPL_SUMMARY = CATALOG.templates.find((t) => t.template_id === 'TPL-SUMMARY')

function makeBaseRubric() {
  const result = instantiateTemplate({
    catalog: CATALOG,
    template_id: 'TPL-SUMMARY',
    template_version: TPL_SUMMARY.template_version,
    question: {
      rubric_id: 'RQ-TEST-Q1',
      version: 1,
      title: 'Q1 归纳概括采分点',
      question_type: 'summary',
      total_score: 10
    },
    contentRules: [
      {
        code: 'K1',
        group: '内容要点',
        point_no: '1',
        max_score: 5,
        criterion: '写出“打造监管平台”并说明平台作用',
        negative_example: '只写数字化未写平台',
        tags: ['必答点'],
        note: '要点1'
      },
      {
        code: 'K2',
        group: '内容要点',
        point_no: '2',
        max_score: 4,
        criterion: '写出“规范执法流程”至少两个环节',
        negative_example: '只写执法二字',
        tags: ['必答点'],
        note: '要点2'
      }
    ],
    variables: { word_min: 200, word_max: 250 },
    tagRules: TAG_RULES
  })
  assert.equal(result.passed, true, JSON.stringify(result.violations))
  return result.rubric
}

function canonicalChecksum(rubric) {
  const sortKeysDeep = (value) => {
    if (Array.isArray(value)) return value.map(sortKeysDeep)
    if (value && typeof value === 'object') {
      const out = {}
      for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key])
      return out
    }
    return value
  }
  const content = {
    rubric_id: rubric.rubric_id,
    version: rubric.version,
    question_type: rubric.question_type,
    total_score: rubric.total_score,
    scoring_strategy: rubric.scoring_strategy,
    rules: rubric.rules.map((rule) => ({
      code: rule.code,
      group: rule.group,
      max_score: rule.max_score,
      criterion: rule.criterion,
      negative_example: rule.negative_example,
      tags: rule.tags
    }))
  }
  return sha256Hex(JSON.stringify(sortKeysDeep(content)))
}

test('revisionDraftFromRubric：加载旧版本全文并计算下一版本号，保留层级与扩展字段', () => {
  const base = makeBaseRubric()
  base.rules[1].loss_type = '要点遗漏'
  base.rules[1].key_node = '规范执法流程'
  base.rules[1].material_source = '资料1'

  const draft = revisionDraftFromRubric(base, [{ rubric_id: 'RQ-TEST-Q1', version: 1 }])
  assert.equal(draft.rubric_id, 'RQ-TEST-Q1')
  assert.equal(draft.base_version, 1)
  assert.equal(draft.version, '2', '默认生成下一版本 v2')
  assert.equal(draft.title, base.title)
  assert.equal(draft.question_type, 'summary')
  assert.equal(draft.total_score, '10')
  assert.equal(draft.template_ref.template_id, 'TPL-SUMMARY')
  assert.equal(draft.rules.length, base.rules.length)

  const generic = draft.rules.find((rule) => rule.code === 'S1')
  assert.ok(generic, '模板通用规则应带入草稿')
  assert.equal(generic.layer, 'generic')
  assert.equal(generic.template_rule_id, 'SUMMARY-STRUCTURE-1')
  assert.equal(generic.template_id, 'TPL-SUMMARY')
  assert.equal(generic.template_version, TPL_SUMMARY.template_version)
  assert.equal(generic.max_score, '1')

  const k2 = draft.rules.find((rule) => rule.code === 'K2')
  assert.equal(k2.layer, 'content')
  assert.equal(k2.max_score, '4')
  assert.equal(k2.tags, '必答点')
  assert.equal(k2.extras.loss_type, '要点遗漏')
  assert.equal(k2.extras.key_node, '规范执法流程')
  assert.equal(k2.extras.material_source, '资料1')

  const withNewer = revisionDraftFromRubric(base, [
    { rubric_id: 'RQ-TEST-Q1', version: 1 },
    { rubric_id: 'RQ-TEST-Q1', version: 3 },
    { rubric_id: 'OTHER', version: 9 }
  ])
  assert.equal(withNewer.version, '4', '跳到已存在的最大版本之后')
  assert.equal(maxKnownVersion('RQ-TEST-Q1', [{ rubric_id: 'RQ-TEST-Q1', version: 5 }]), 5)
  assert.equal(maxKnownVersion('', []), 0)

  const noTemplate = revisionDraftFromRubric(
    { rubric_id: 'LEGACY', version: 2, title: '旧版', question_type: 'summary', total_score: 5, rules: [{ code: 'A', group: '内容要点', max_score: 5, criterion: 'c', negative_example: 'n', tags: ['x'] }] },
    []
  )
  assert.equal(noTemplate.version, '3', '以 base.version 为基准 +1')
  assert.equal(noTemplate.template_ref, null)
  assert.equal(noTemplate.rules[0].layer, 'content', '无 layer 字段的历史规则按 content 处理')
  assert.equal(noTemplate.rules[0].tags, 'x')
})

test('buildRevisionRubric：未修改内容也生成下一版本，checksum 与冻结算法一致，旧版本不被改动', () => {
  const base = makeBaseRubric()
  const before = JSON.stringify(base)
  const draft = revisionDraftFromRubric(base, [])
  const built = buildRevisionRubric({ baseRubric: base, draft, tagRules: TAG_RULES })
  assert.equal(built.passed, true, JSON.stringify(built.violations, null, 2))
  const rubric = built.rubric
  assert.equal(rubric.rubric_id, 'RQ-TEST-Q1')
  assert.equal(rubric.version, 2)
  assert.equal(rubric.version_policy, 'append_only')
  assert.equal(rubric.rule_count, base.rules.length)
  assert.equal(rubric.total_score, 10)
  assert.equal(rubric.source.kind, 'revision')
  assert.equal(rubric.source.base_version, 1)
  assert.equal(rubric.template_ref.template_id, 'TPL-SUMMARY')
  assert.equal(rubric.template_ref.template_version, TPL_SUMMARY.template_version)
  assert.deepEqual(rubric.layer_summary, { reusable_rule_count: 1, non_reusable_rule_count: 2 })
  const generic = rubric.rules.find((rule) => rule.code === 'S1')
  assert.equal(generic.layer, 'generic')
  assert.equal(generic.template_rule_id, 'SUMMARY-STRUCTURE-1')
  assert.equal(generic.template_id, 'TPL-SUMMARY')
  const k1 = rubric.rules.find((rule) => rule.code === 'K1')
  assert.equal(k1.layer, 'content')
  assert.deepEqual(k1.tags, ['必答点'])
  assert.equal(rubric.checksum, canonicalChecksum(rubric), 'checksum 使用与 buildFrozenRubric 相同的规范化算法')
  assert.notEqual(rubric.checksum, base.checksum, '版本不同 checksum 不同')
  assert.equal(rubric.groups.reduce((sum, group) => sum + group.max_score, 0), 10)
  assert.equal(rubric.groups.find((group) => group.name === '内容要点').rule_count, 2)
  assert.equal(JSON.stringify(base), before, '原版本对象保持不变（不就地修改）')
})

test('buildRevisionRubric：修改判据/分值/标签/标题，保留扩展字段并生成新 checksum', () => {
  const base = makeBaseRubric()
  base.rules[1].loss_type = '要点遗漏'
  base.rules[1].key_node = '规范执法流程'
  const draft = revisionDraftFromRubric(base, [])
  draft.title = 'Q1 归纳概括采分点（修订）'
  const k1 = draft.rules.find((rule) => rule.code === 'K1')
  k1.criterion = '写出“打造监管平台”并结合平台作用说明，至少提及一个功能'
  k1.max_score = '6'
  k1.tags = '必答点;业务打包'
  k1.note = '已修订'
  const k2 = draft.rules.find((rule) => rule.code === 'K2')
  k2.max_score = '3'
  k2.negative_example = '只写执法二字，没有写出流程环节'

  const built = buildRevisionRubric({ baseRubric: base, draft, tagRules: TAG_RULES })
  assert.equal(built.passed, true, JSON.stringify(built.violations, null, 2))
  const rubric = built.rubric
  assert.equal(rubric.title, 'Q1 归纳概括采分点（修订）')
  const newK1 = rubric.rules.find((rule) => rule.code === 'K1')
  assert.equal(newK1.max_score, 6)
  assert.deepEqual(newK1.tags, ['必答点', '业务打包'])
  assert.match(newK1.criterion, /至少提及一个功能/)
  assert.equal(newK1.note, '已修订')
  const newK2 = rubric.rules.find((rule) => rule.code === 'K2')
  assert.equal(newK2.max_score, 3)
  assert.equal(newK2.loss_type, '要点遗漏', '旧规则扩展字段保留')
  assert.equal(newK2.key_node, '规范执法流程')
  assert.notEqual(rubric.checksum, base.checksum)
  assert.equal(rubric.checksum, canonicalChecksum(rubric))
  assert.equal(base.rules.find((rule) => rule.code === 'K1').max_score, 5, '原版本分值未被覆盖')
})

test('buildRevisionRubric：四项校验（编号重复/判据空/负面示例空/分值不闭合/标签冲突）与版本约束', () => {
  const base = makeBaseRubric()

  const dup = revisionDraftFromRubric(base, [])
  dup.rules.find((rule) => rule.code === 'K2').code = 'Ｋ1'
  const dupBuilt = buildRevisionRubric({ baseRubric: base, draft: dup, tagRules: TAG_RULES })
  assert.equal(dupBuilt.passed, false)
  assert.ok(dupBuilt.violations.some((v) => v.code === 'CODE_DUPLICATED'), '全角编号归一后应检测重复')
  assert.equal(dupBuilt.rubric, null)

  const emptyCriterion = revisionDraftFromRubric(base, [])
  emptyCriterion.rules[0].criterion = '   '
  const cBuilt = buildRevisionRubric({ baseRubric: base, draft: emptyCriterion, tagRules: TAG_RULES })
  assert.equal(cBuilt.passed, false)
  assert.ok(cBuilt.violations.some((v) => v.code === 'CRITERION_EMPTY'))

  const emptyNegative = revisionDraftFromRubric(base, [])
  emptyNegative.rules[1].negative_example = ''
  const nBuilt = buildRevisionRubric({ baseRubric: base, draft: emptyNegative, tagRules: TAG_RULES })
  assert.equal(nBuilt.passed, false)
  assert.ok(nBuilt.violations.some((v) => v.code === 'CRITERION_EMPTY'))

  const notClosed = revisionDraftFromRubric(base, [])
  notClosed.rules.find((rule) => rule.code === 'K1').max_score = '8'
  const sBuilt = buildRevisionRubric({ baseRubric: base, draft: notClosed, tagRules: TAG_RULES })
  assert.equal(sBuilt.passed, false)
  assert.ok(sBuilt.violations.some((v) => v.code === 'SCORE_NOT_CLOSED' && /不闭合/.test(v.message)))

  const conflict = revisionDraftFromRubric(base, [])
  conflict.rules.find((rule) => rule.code === 'K1').tags = '必答点;可选加分点'
  const tBuilt = buildRevisionRubric({ baseRubric: base, draft: conflict, tagRules: TAG_RULES })
  assert.equal(tBuilt.passed, false)
  assert.ok(tBuilt.violations.some((v) => v.code === 'TAG_CONFLICT'))

  const badVersion = revisionDraftFromRubric(base, [])
  badVersion.version = '1'
  const vBuilt = buildRevisionRubric({ baseRubric: base, draft: badVersion, tagRules: TAG_RULES })
  assert.equal(vBuilt.passed, false)
  assert.ok(vBuilt.violations.some((v) => v.code === 'BAD_ARGUMENT' && /必须大于原版本号/.test(v.message)))

  const noRules = revisionDraftFromRubric(base, [])
  noRules.rules = []
  const rBuilt = buildRevisionRubric({ baseRubric: base, draft: noRules, tagRules: TAG_RULES })
  assert.equal(rBuilt.passed, false)
  assert.ok(rBuilt.violations.some((v) => /rules 为空/.test(v.message)))

  const invalidTotal = revisionDraftFromRubric(base, [])
  invalidTotal.total_score = '0'
  const totBuilt = buildRevisionRubric({ baseRubric: base, draft: invalidTotal, tagRules: TAG_RULES })
  assert.equal(totBuilt.passed, false)
  assert.ok(totBuilt.violations.some((v) => v.code === 'SCORE_NOT_CLOSED'))

  const noTemplateId = revisionDraftFromRubric(base, [])
  const genericRule = noTemplateId.rules.find((rule) => rule.layer === 'generic')
  assert.ok(genericRule, '草稿应包含模板展开的通用规则')
  genericRule.template_rule_id = ''
  const gBuilt = buildRevisionRubric({ baseRubric: base, draft: noTemplateId, tagRules: TAG_RULES })
  assert.equal(gBuilt.passed, false)
  assert.ok(gBuilt.violations.some((v) => v.code === 'BAD_ARGUMENT' && /template_rule_id/.test(v.message)))
})

test('buildRevisionRubric：绑定题目的满分不一致时拒绝保存，避免生成无法改绑的孤儿版本', () => {
  const base = makeBaseRubric()
  const draft = revisionDraftFromRubric(base, [])
  const mismatch = buildRevisionRubric({
    baseRubric: base,
    draft,
    tagRules: TAG_RULES,
    boundQuestions: [{ _id: 'q1', title: '题目一', total_score: 12 }]
  })
  assert.equal(mismatch.passed, false)
  assert.ok(
    mismatch.violations.some((v) => v.code === 'SCORE_NOT_CLOSED' && /题目「题目一」满分/.test(v.message)),
    '应明确提示题目满分与修改后的采分点合计不一致'
  )

  const ok = buildRevisionRubric({
    baseRubric: base,
    draft,
    tagRules: TAG_RULES,
    boundQuestions: [{ _id: 'q1', title: '题目一', total_score: 10 }]
  })
  assert.equal(ok.passed, true, JSON.stringify(ok.violations))
})

test('新增规则与标签工具：编号避让已有编号，新增规则默认 content 层', () => {
  assert.deepEqual(splitRevisionTags('必答点; 业务打包；必答点,其他'), ['必答点', '业务打包', '其他'])
  assert.equal(nextRevisionRuleCode([{ code: 'K1' }, { code: 'K3' }]), 'K4')
  assert.equal(nextRevisionRuleCode([{ code: 'S1' }]), 'K1')
  assert.equal(nextRevisionRuleCode([{ code: 'k1' }, { code: 'K2' }]), 'K3')
  const blank = createBlankRevisionRule([{ code: 'K1', point_no: '2' }, { code: 'K2', point_no: '5' }], '内容要点')
  assert.equal(blank.code, 'K3')
  assert.equal(blank.layer, 'content')
  assert.equal(blank.group, '内容要点')
  assert.equal(blank.point_no, '6')
  assert.equal(blank.max_score, '')
  assert.equal(RUBRIC_REVISION_SOURCE, 'admin-edit')
})

test('前端接线：AdminRubrics 提供修改入口与抽屉，RubricRevisionDrawer 走新版本 + 改绑，不覆盖旧版本', () => {
  const RUBRICS = pageText('src/pages/admin/AdminRubrics.jsx')
  const DRAWER = read('src/components/RubricRevisionDrawer.jsx')

  assert.match(RUBRICS, /import RubricRevisionDrawer from '\.\.\/\.\.\/components\/RubricRevisionDrawer\.jsx'/)
  assert.match(RUBRICS, /const \[editingRubric, setEditingRubric\] = useState\(null\)/)
  assert.match(RUBRICS, /function openRubricRevision\(item\) \{/)
  assert.match(RUBRICS, /setEditingRubric\(\{ rubricId: rid, version: version \}\)/)
  assert.match(RUBRICS, /onClick=\{\(\) => openRubricRevision\(item\)\}[\s\S]{0,40}修改/, '采分点列表提供「修改」按钮')
  assert.match(RUBRICS, /修改当前采分点/, '选择题目区提供修改当前采分点入口')
  assert.match(RUBRICS, /sourceRaw === 'admin-edit'/, '修订产生的版本来源标为修订')
  assert.match(RUBRICS, /fromRevision \? '修订'/, '来源列展示「修订」')
  assert.match(
    RUBRICS,
    /<RubricRevisionDrawer[\s\S]{0,260}rubricId=\{editingRubric \? editingRubric\.rubricId : ''\}[\s\S]{0,160}rubricVersion=\{editingRubric \? editingRubric\.version : 0\}[\s\S]{0,400}onSaved=\{handleRevisionSaved\}/,
    '挂载修改抽屉并传入 rubric_id / version / 保存回调'
  )
  assert.match(RUBRICS, /const handleRevisionSaved = useCallback\(/, '保存后刷新列表与题目并推进下一版本号')
  assert.match(RUBRICS, /version: String\(Number\(result\.version\) \+ 1\)/, '改绑后生成表单版本号同步推进')

  assert.match(DRAWER, /import \{[\s\S]{0,200}Drawer[\s\S]{0,200}\} from 'antd'/)
  assert.match(DRAWER, /import \{ getRubric, importRubric, updateQuestion \} from '\.\.\/lib\/api\.js'/)
  assert.match(DRAWER, /from '\.\.\/features\/rubric\/rubricRevision\.js'/)
  assert.match(DRAWER, /getRubric\(rubricId, rubricVersion\)/, '读取旧版本全文')
  assert.match(DRAWER, /revisionDraftFromRubric\(base, listRef\.current\)/, '由旧版本生成可编辑草稿')
  assert.match(DRAWER, /buildRevisionRubric\(\{[\s\S]{0,200}baseRubric: view\.base,[\s\S]{0,120}draft: view\.draft,[\s\S]{0,120}tagRules: tagRules,[\s\S]{0,120}boundQuestions: view\.bound/)
  assert.match(DRAWER, /importRubric\(\{ rubric: built\.rubric, source: RUBRIC_REVISION_SOURCE \}\)/, '通过 rubric.import 写入新版本')
  assert.equal(RUBRIC_REVISION_SOURCE, 'admin-edit')
  assert.match(DRAWER, /updateQuestion\(qid, \{ rubric_id: newRubricId, rubric_version: newVersion \}\)/, '保存后把旧题目改绑到新版本')
  assert.match(DRAWER, /handleRetryBind/, '改绑失败可重试改绑')
  assert.match(DRAWER, /保存为 v\$\{draft\.version\} 并改绑题目/, '保存按钮标明新版本号和改绑')
})

test('前端交互约束：抽屉只用 antd 组件，说明收进 InfoTip，不覆盖旧版本', () => {
  const DRAWER = read('src/components/RubricRevisionDrawer.jsx')
  assert.match(DRAWER, /<InfoTip title="修改已有采分点">/)
  assert.match(DRAWER, /<Drawer\b/, '使用 antd Drawer')
  assert.match(DRAWER, /<Input\.TextArea/, '判据/负面示例用 antd 输入框')
  assert.match(DRAWER, /<Select\b/, '分组选择用 antd Select')
  assert.ok(!/<(button|input|select|textarea|table)\b/.test(DRAWER), '不得使用原生表单控件')
  assert.ok(!/window\.(confirm|alert|prompt)\(/.test(DRAWER), '不得使用原生弹窗')
  assert.ok(!/bodyStyle=/.test(DRAWER), '不使用已废弃的 bodyStyle')
  assert.ok(!/http|fetch\(/.test(DRAWER), '组件不直接发起网络请求，统一走 api.js')
  assert.ok(!/patchData|insertRow|deleteRowsByIds/.test(DRAWER), '不直接写库/不覆盖旧版本')
  assert.match(DRAWER, /原版本 <strong>v\{draft\.base_version\}<\/strong> 保持不变（只读）/, '向用户说明旧版本只读')
  assert.match(DRAWER, /已发布作业仍按原版本快照计分/, '说明已发布作业不受影响')
})
