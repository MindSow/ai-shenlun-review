/**
 * 已入库采分点「修改」抽屉。
 *
 * 版本策略（append_only）：
 * - 已入库的 rubric_id@version 是冻结只读的，本抽屉不覆盖旧版本；
 * - 保存时生成同一 rubric_id 的下一个版本（vN+1），并把仍绑定旧版本的题目改绑到新版本；
 * - 已发布作业 / 已提交作答按当时冻结的快照计分，旧版本保持不变。
 *
 * 纯逻辑在 src/features/rubric/rubricRevision.js；这里负责表单、校验展示、入库与改绑。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Card, Drawer, Input, Select, Space, Tag, Typography } from 'antd'
import ErrorBanner from './ErrorBanner.jsx'
import InfoTip from './InfoTip.jsx'
import LoadingBlock from './LoadingBlock.jsx'
import { getRubric, importRubric, updateQuestion } from '../lib/api.js'
import { QUESTION_TYPE_LABEL } from '../lib/constants.js'
import {
  RUBRIC_REVISION_SOURCE,
  buildRevisionRubric,
  createBlankRevisionRule,
  revisionDraftFromRubric
} from '../features/rubric/rubricRevision.js'
import rubricTemplates from '../data/rubricTemplates.json'
import tagRules from '../../scripts/rubric/tag-rules.json'

function findTemplate(questionType) {
  return (
    (rubricTemplates.templates || []).find(
      (template) => template.supported === true && template.question_type === questionType
    ) || null
  )
}

function scoreText(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return Math.round(n * 1000) / 1000
}

export default function RubricRevisionDrawer({
  open,
  rubricId,
  rubricVersion,
  rubricListItems,
  questions,
  onClose,
  onSaved
}) {
  const [view, setView] = useState({ loading: false, error: null, base: null, draft: null, bound: [] })
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(null)
  const [saveResult, setSaveResult] = useState(null)
  const [retrying, setRetrying] = useState(false)

  const listRef = useRef(Array.isArray(rubricListItems) ? rubricListItems : [])
  const questionsRef = useRef(Array.isArray(questions) ? questions : [])
  useEffect(() => {
    listRef.current = Array.isArray(rubricListItems) ? rubricListItems : []
  }, [rubricListItems])
  useEffect(() => {
    questionsRef.current = Array.isArray(questions) ? questions : []
  }, [questions])

  const load = useCallback(async () => {
    if (!rubricId || !rubricVersion) return
    setView({ loading: true, error: null, base: null, draft: null, bound: [] })
    setSaveError(null)
    setSaveResult(null)
    try {
      const data = await getRubric(rubricId, rubricVersion)
      const base =
        data && typeof data === 'object' && data.rubric && typeof data.rubric === 'object'
          ? data.rubric
          : data
      if (!base || typeof base !== 'object' || !base.rubric_id || !Array.isArray(base.rules)) {
        const missing = new Error('没有读取到该采分点版本的完整内容')
        missing.code = 'RUBRIC_NOT_FOUND'
        throw missing
      }
      const draft = revisionDraftFromRubric(base, listRef.current)
      const bound = (questionsRef.current || []).filter(
        (q) =>
          q &&
          String(q.rubric_id || '') === String(rubricId) &&
          Number(q.rubric_version) === Number(rubricVersion)
      )
      setView({ loading: false, error: null, base: base, draft: draft, bound: bound })
    } catch (error) {
      setView({
        loading: false,
        error: error && error.message ? error : { code: 'LOAD_FAILED', message: '读取采分点失败' },
        base: null,
        draft: null,
        bound: []
      })
    }
  }, [rubricId, rubricVersion])

  useEffect(() => {
    if (!open) return
    load()
  }, [open, load])

  const draft = view.draft
  const base = view.base
  const bound = view.bound
  const template = draft ? findTemplate(draft.question_type) : null

  const groupOptions = useMemo(() => {
    const names = []
    const add = (value) => {
      const name = String(value || '').trim()
      if (name && !names.includes(name)) names.push(name)
    }
    if (template && Array.isArray(template.groups)) {
      template.groups.forEach((group) => add(group && group.name))
    }
    if (base && Array.isArray(base.groups)) {
      base.groups.forEach((group) => add(group && group.name))
    }
    if (draft && Array.isArray(draft.rules)) {
      draft.rules.forEach((rule) => add(rule && rule.group))
    }
    if (!names.length) add('内容要点')
    return names.map((name) => ({ value: name, label: name }))
  }, [template, base, draft])

  const defaultContentGroup = useMemo(() => {
    const groups = template && Array.isArray(template.groups) ? template.groups : []
    const content = groups.find((group) => group && group.layer === 'content' && group.name)
    if (content) return content.name
    const first = groupOptions.find((option) => option.value !== '结构与条理')
    return first ? first.value : '内容要点'
  }, [template, groupOptions])

  const rules = draft && Array.isArray(draft.rules) ? draft.rules : []
  const ruleSum = rules.reduce(
    (sum, rule) => sum + (Number.isFinite(Number(rule && rule.max_score)) ? Number(rule.max_score) : 0),
    0
  )
  const declaredTotal = draft ? Number(draft.total_score) : NaN
  const closed =
    Number.isFinite(declaredTotal) &&
    declaredTotal > 0 &&
    Math.abs(Math.round(ruleSum * 1000) / 1000 - Math.round(declaredTotal * 1000) / 1000) <= 1e-6

  function updateField(field, value) {
    setView((prev) =>
      prev.draft
        ? Object.assign({}, prev, { draft: Object.assign({}, prev.draft, { [field]: value }) })
        : prev
    )
    setSaveError(null)
  }

  function updateRule(index, field, value) {
    setView((prev) => {
      if (!prev.draft) return prev
      const nextRules = prev.draft.rules.slice()
      nextRules[index] = Object.assign({}, nextRules[index], { [field]: value })
      return Object.assign({}, prev, { draft: Object.assign({}, prev.draft, { rules: nextRules }) })
    })
    setSaveError(null)
  }

  function addRule() {
    setView((prev) => {
      if (!prev.draft) return prev
      const nextRules = prev.draft.rules.slice()
      nextRules.push(createBlankRevisionRule(nextRules, defaultContentGroup))
      return Object.assign({}, prev, { draft: Object.assign({}, prev.draft, { rules: nextRules }) })
    })
    setSaveError(null)
  }

  function removeRule(index) {
    setView((prev) => {
      if (!prev.draft) return prev
      const nextRules = prev.draft.rules.slice()
      nextRules.splice(index, 1)
      return Object.assign({}, prev, { draft: Object.assign({}, prev.draft, { rules: nextRules }) })
    })
    setSaveError(null)
  }

  const handleSave = useCallback(async () => {
    if (saving || saveResult || !view.base || !view.draft) return
    setSaveError(null)
    const built = buildRevisionRubric({
      baseRubric: view.base,
      draft: view.draft,
      tagRules: tagRules,
      boundQuestions: view.bound
    })
    if (!built.passed || !built.rubric) {
      setSaveError({
        code: (built.violations[0] && built.violations[0].code) || 'VALIDATION_FAILED',
        message: `校验未通过（${built.violations.length} 项），未写入新版本`,
        violations: built.violations
      })
      return
    }

    setSaving(true)
    let imported = null
    try {
      imported = await importRubric({ rubric: built.rubric, source: RUBRIC_REVISION_SOURCE })
    } catch (error) {
      setSaving(false)
      setSaveError({
        code: (error && error.code) || 'IMPORT_FAILED',
        message: (error && error.message) || '保存新版本失败',
        detail: error && error.detail,
        violations: Array.isArray(error && error.detail && error.detail.errors)
          ? error.detail.errors
          : []
      })
      return
    }

    const newVersion = Number((imported && imported.version) || built.rubric.version)
    const newRubricId = (imported && imported.rubric_id) || built.rubric.rubric_id
    const reboundIds = []
    const failed = []
    for (let i = 0; i < view.bound.length; i += 1) {
      const q = view.bound[i] || {}
      const qid = String(q._id || q.id || '')
      if (!qid) continue
      try {
        await updateQuestion(qid, { rubric_id: newRubricId, rubric_version: newVersion })
        reboundIds.push(qid)
      } catch (error) {
        failed.push({
          question_id: qid,
          title: String(q.title || q.question_no || qid),
          code: (error && error.code) || 'UPDATE_FAILED',
          message: (error && error.message) || '改绑失败'
        })
      }
    }

    const result = {
      rubric_id: newRubricId,
      version: newVersion,
      base_version: Number(view.draft.base_version) || null,
      rule_count: built.rubric.rule_count,
      checksum: (imported && imported.checksum) || built.rubric.checksum,
      rebound: reboundIds.length,
      rebound_question_ids: reboundIds,
      failed: failed
    }
    setSaving(false)
    setSaveResult(result)
    if (typeof onSaved === 'function') {
      try {
        await onSaved(result)
      } catch (error) {
        // 列表刷新失败不影响已保存结果展示
      }
    }
  }, [saving, saveResult, view, onSaved])

  const handleRetryBind = useCallback(async () => {
    if (!saveResult || retrying) return
    const failed = Array.isArray(saveResult.failed) ? saveResult.failed : []
    if (!failed.length) return
    setRetrying(true)
    const succeeded = []
    const still = []
    for (let i = 0; i < failed.length; i += 1) {
      const item = failed[i] || {}
      try {
        await updateQuestion(String(item.question_id), {
          rubric_id: saveResult.rubric_id,
          rubric_version: saveResult.version
        })
        succeeded.push(String(item.question_id))
      } catch (error) {
        still.push({
          question_id: item.question_id,
          title: item.title,
          code: (error && error.code) || 'UPDATE_FAILED',
          message: (error && error.message) || '改绑失败'
        })
      }
    }
    const nextResult = Object.assign({}, saveResult, {
      failed: still,
      rebound: (Number(saveResult.rebound) || 0) + succeeded.length,
      rebound_question_ids: (Array.isArray(saveResult.rebound_question_ids)
        ? saveResult.rebound_question_ids
        : []
      ).concat(succeeded)
    })
    setRetrying(false)
    setSaveResult(nextResult)
    if (typeof onSaved === 'function' && succeeded.length) {
      try {
        await onSaved(nextResult)
      } catch (error) {
        // 忽略刷新失败
      }
    }
  }, [saveResult, retrying, onSaved])

  function handleClose() {
    if (saving) return
    if (typeof onClose === 'function') onClose()
  }

  const violations = saveError && Array.isArray(saveError.violations) ? saveError.violations : []
  const failedBinds = saveResult && Array.isArray(saveResult.failed) ? saveResult.failed : []

  return (
    <Drawer
      open={Boolean(open)}
      onClose={handleClose}
      width={960}
      maskClosable={!saving}
      destroyOnClose
      title={
        <span>
          修改采分点：{draft ? draft.rubric_id : rubricId || '—'}
          <InfoTip title="修改已有采分点">
            <div>
              <div>
                已入库的采分点版本冻结只读：本次修改不会覆盖 v{base ? base.version : rubricVersion}，
                而是保存为同一 rubric_id 的下一个版本，并把仍绑定旧版本的题目改绑到新版本。
              </div>
              <div style={{ marginTop: 6 }}>
                已发布的作业和已提交的作答仍按当时冻结的版本快照计分，旧版本保持不变；可修改规则编号、分组、
                分值、判据、负面示例、标签与标题，四项校验通过后才会写入。
              </div>
            </div>
          </InfoTip>
        </span>
      }
      footer={
        <Space style={{ width: '100%', justifyContent: 'flex-end' }}>
          <Button onClick={handleClose} disabled={saving}>
            关闭
          </Button>
          <Button
            type="primary"
            onClick={handleSave}
            loading={saving}
            disabled={!draft || view.loading || saving || Boolean(saveResult)}
          >
            {saving ? '正在保存新版本…' : draft ? `保存为 v${draft.version} 并改绑题目` : '保存为新版本'}
          </Button>
        </Space>
      }
    >
      {view.loading ? <LoadingBlock message="正在读取采分点版本…" /> : null}
      {view.error ? (
        <ErrorBanner
          error={view.error}
          code={view.error.code}
          message={view.error.message}
          title="读取采分点版本失败"
          onRetry={load}
        />
      ) : null}

      {draft && !view.loading && !view.error ? (
        <form onSubmit={(event) => event.preventDefault()}>
          <p className="muted" style={{ marginBottom: 10 }}>
            原版本 <strong>v{draft.base_version}</strong> 保持不变（只读）→ 保存为新版本{' '}
            <strong>v{draft.version}</strong>。
            {bound.length
              ? `当前有 ${bound.length} 道题仍绑定 v${draft.base_version}，保存成功后会自动改绑到 v${draft.version}；已发布作业仍按原版本快照计分。`
              : '当前没有题目绑定这个旧版本，保存后可在题目详情里绑定新版本。'}
          </p>

          <div className="grid">
            <div className="field">
              <span className="field__label">rubric_id（不可修改）</span>
              <Input value={draft.rubric_id} disabled />
            </div>
            <div className="field">
              <span className="field__label">原版本 / 新版本</span>
              <div>
                <Tag>v{draft.base_version}</Tag>
                <Tag color="blue">新版本 v{draft.version}</Tag>
              </div>
            </div>
            <div className="field">
              <span className="field__label">题型（随原版本固定）</span>
              <Input
                value={QUESTION_TYPE_LABEL[draft.question_type] || draft.question_type || '—'}
                disabled
              />
            </div>
            <div className="field">
              <span className="field__label">题目满分 *</span>
              <Input
                type="number"
                min="0.5"
                step="0.5"
                value={draft.total_score}
                disabled={saving || Boolean(saveResult)}
                onChange={(event) => updateField('total_score', event.target.value)}
              />
            </div>
          </div>

          <div className="field">
            <span className="field__label">标题</span>
            <Input
              value={draft.title}
              disabled={saving || Boolean(saveResult)}
              onChange={(event) => updateField('title', event.target.value)}
              placeholder="例如 Q1 归纳概括采分点"
            />
          </div>

          <div className="field">
            <span className="field__label">
              规则列表（共 {rules.length} 条；可修改判据、分值、负面示例、标签等）
            </span>
            {rules.length === 0 ? (
              <p className="muted">还没有规则，请点下方「添加规则」。</p>
            ) : null}
            {rules.map((rule, index) => (
              <Card
                key={`revision-rule-${index}`}
                size="small"
                style={{ border: '1px solid #e5e7eb', borderRadius: 8, marginBottom: 12 }}
                styles={{ body: { padding: 12 } }}
                title={
                  <Space size={6} wrap>
                    <span>第 {index + 1} 条</span>
                    <span className="mono">{rule.code || '（未填编号）'}</span>
                    {rule.layer === 'generic' ? (
                      <Tag color="processing">通用规则（模板）</Tag>
                    ) : (
                      <Tag>逐题内容</Tag>
                    )}
                  </Space>
                }
              >
                <div className="grid">
                  <div className="field">
                    <span className="field__label">编号 *</span>
                    <Input
                      value={rule.code}
                      disabled={saving || Boolean(saveResult)}
                      onChange={(event) => updateRule(index, 'code', event.target.value)}
                      placeholder="K1"
                    />
                  </div>
                  <div className="field">
                    <span className="field__label">分组 *</span>
                    <Select
                      style={{ width: '100%' }}
                      value={rule.group || undefined}
                      disabled={saving || Boolean(saveResult)}
                      onChange={(value) => updateRule(index, 'group', value)}
                      options={groupOptions}
                    />
                  </div>
                  <div className="field">
                    <span className="field__label">序号</span>
                    <Input
                      value={rule.point_no}
                      disabled={saving || Boolean(saveResult)}
                      onChange={(event) => updateRule(index, 'point_no', event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <span className="field__label">分值 *</span>
                    <Input
                      type="number"
                      min="0.5"
                      step="0.5"
                      value={rule.max_score}
                      disabled={saving || Boolean(saveResult)}
                      onChange={(event) => updateRule(index, 'max_score', event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <span className="field__label">考点标签</span>
                    <Input
                      value={rule.tags}
                      disabled={saving || Boolean(saveResult)}
                      onChange={(event) => updateRule(index, 'tags', event.target.value)}
                      placeholder="必答点;业务打包"
                    />
                  </div>
                  <div className="field">
                    <span className="field__label">备注</span>
                    <Input
                      value={rule.note}
                      disabled={saving || Boolean(saveResult)}
                      onChange={(event) => updateRule(index, 'note', event.target.value)}
                      placeholder="可选"
                    />
                  </div>
                </div>
                <div className="field">
                  <span className="field__label">判据 *（必须是可检验条件）</span>
                  <Input.TextArea
                    rows={2}
                    value={rule.criterion}
                    disabled={saving || Boolean(saveResult)}
                    onChange={(event) => updateRule(index, 'criterion', event.target.value)}
                  />
                </div>
                <div className="field">
                  <span className="field__label">负面示例 *（明确写出什么样不给分）</span>
                  <Input.TextArea
                    rows={2}
                    value={rule.negative_example}
                    disabled={saving || Boolean(saveResult)}
                    onChange={(event) => updateRule(index, 'negative_example', event.target.value)}
                  />
                </div>
                <Button
                  size="small"
                  danger
                  disabled={saving || Boolean(saveResult)}
                  onClick={() => removeRule(index)}
                >
                  移除这条
                </Button>
              </Card>
            ))}
            <Button onClick={addRule} disabled={saving || Boolean(saveResult)}>
              ＋ 添加规则
            </Button>
          </div>

          <Alert
            type={closed ? 'info' : 'warning'}
            showIcon
            style={{ marginBottom: 12 }}
            message={
              <Typography.Text>
                当前规则合计 <strong>{scoreText(ruleSum)}</strong> 分 / 题目满分{' '}
                <strong>{Number.isFinite(declaredTotal) ? scoreText(declaredTotal) : '—'}</strong> 分
                {closed ? '（已闭合）' : '（未闭合：保存前会触发 SCORE_NOT_CLOSED）'}
              </Typography.Text>
            }
          />

          {saveError ? (
            <ErrorBanner
              error={saveError}
              code={saveError.code}
              message={saveError.message}
              title="保存新版本失败"
            >
              {violations.length > 0 ? (
                <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                  {violations.map((item, index) => (
                    <li key={`revision-violation-${index}`}>
                      <span className="mono">{item.code}</span> {item.message}
                    </li>
                  ))}
                </ul>
              ) : null}
            </ErrorBanner>
          ) : null}

          {saveResult ? (
            <Alert
              type={failedBinds.length ? 'warning' : 'success'}
              showIcon
              role="status"
              message={
                <strong>
                  {failedBinds.length
                    ? `已保存新版本 v${saveResult.version}，但有 ${failedBinds.length} 道题改绑失败`
                    : `已保存为 v${saveResult.version}${saveResult.rebound ? `，并已改绑 ${saveResult.rebound} 道题` : ''}`}
                </strong>
              }
              description={
                <div>
                  <p className="muted">
                    {saveResult.rubric_id} v{saveResult.base_version} 保持不变（只读）；新版本 v
                    {saveResult.version} 共 {saveResult.rule_count} 条规则，已发布作业仍按原版本快照计分。
                  </p>
                  <p className="muted">
                    checksum：<span className="mono">{saveResult.checksum || '—'}</span>
                  </p>
                  {failedBinds.length ? (
                    <>
                      <ul style={{ margin: '4px 0 8px', paddingLeft: 18 }}>
                        {failedBinds.map((item) => (
                          <li key={`failed-bind-${item.question_id}`}>
                            {item.title || item.question_id}：{item.code} {item.message}
                          </li>
                        ))}
                      </ul>
                      <Button size="small" loading={retrying} onClick={handleRetryBind}>
                        重试改绑
                      </Button>
                    </>
                  ) : null}
                </div>
              }
            />
          ) : null}
        </form>
      ) : null}
    </Drawer>
  )
}
