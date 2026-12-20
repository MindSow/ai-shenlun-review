/**
 * 试卷详情 —— 清洗导入未就绪的「待修改」题目编辑器。
 *
 * 背景：文档清洗点「并入试卷库」时，满足条件的题直接入库；不满足条件的题以
 * questions.pending_import=true 的草稿记录在所属试卷上，进入试卷页在这里修改。
 *
 * 三个出口：
 * 1. 保存草稿：只更新草稿内容，不入库；
 * 2. 保存并入库：先保存草稿，再走后端严格校验（规则全确认 / 分值闭合 / 判据与负面示例齐全）；
 * 3. 审核后直接写入（仅管理员，二次确认）：人工审核后放宽待确认/缺负面示例/分值未闭合等条件直接写入，
 *    自动把采分点标为已审核确认，放宽项写进 rubric.override_issues 与审计；题干/判据/每题分值仍是底线。
 */
import { useEffect, useState } from 'react'
import { Alert, Button, Card, Input, Select, Table, Tag, Typography } from 'antd'
import ErrorBanner from './ErrorBanner.jsx'
import { finalizeDraftQuestion, inferRubricForQuestion, saveQuestionDraft } from '../lib/api.js'
import { QUESTION_TYPES, QUESTION_TYPE_LABEL } from '../lib/constants.js'

const PACK_REVIEW_CONFIRMED = 'confirmed'
const ORIGIN_LABEL = {
  source_text: '原文抽取',
  ai_inferred: 'AI 归纳',
  manual: '人工'
}

function idOf(item) {
  if (!item) return ''
  return String(item._id || item.id || '')
}

function numText(value) {
  if (value === null || value === undefined || value === '') return ''
  return String(value)
}

function draftToForm(question) {
  const q = question && typeof question === 'object' ? question : {}
  const rd = q.rubric_draft && typeof q.rubric_draft === 'object' ? q.rubric_draft : {}
  const rules = Array.isArray(rd.rules) ? rd.rules : []
  return {
    question_no: q.question_no || '',
    title: q.title || '',
    question_type: q.question_type || QUESTION_TYPES.SUMMARY,
    total_score: numText(q.total_score),
    word_limit: numText(q.word_limit),
    stem: q.stem || '',
    requirements: Array.isArray(q.requirements) ? q.requirements.join('\n') : '',
    reference_answer: q.reference_answer || '',
    analysis: q.analysis || '',
    intent_note: q.intent_note || '',
    rubric_title: rd.title || '',
    rubric_source: rd.source || 'source_text',
    rubric_notes: Array.isArray(rd.notes) ? rd.notes : [],
    rules: rules.map((r) => ({
      code: (r && r.code) || '',
      group: (r && r.group) || '内容要点',
      point_no: (r && r.point_no) || '',
      max_score: numText(r && r.max_score),
      criterion: (r && r.criterion) || '',
      negative_example: (r && r.negative_example) || '',
      tags: Array.isArray(r && r.tags) ? r.tags : [],
      note: (r && r.note) || '',
      origin: (r && r.origin) || 'source_text',
      review_status: r && r.review_status === PACK_REVIEW_CONFIRMED ? PACK_REVIEW_CONFIRMED : 'pending'
    }))
  }
}

function parseNumber(text) {
  const raw = String(text === null || text === undefined ? '' : text).trim()
  if (!raw) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function buildPayload(form, question) {
  return {
    paper_id: question.paper_id,
    question_no: String(form.question_no || '').trim(),
    title: String(form.title || '').trim(),
    question_type: form.question_type,
    subtype: question.subtype || '',
    elements: Array.isArray(question.elements) ? question.elements : [],
    material_scope: question.material_scope || '',
    context: question.context && typeof question.context === 'object' ? question.context : {},
    total_score: parseNumber(form.total_score),
    word_limit: parseNumber(form.word_limit),
    stem: String(form.stem || '').trim(),
    requirements: String(form.requirements || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
    reference_answer: String(form.reference_answer || '').trim(),
    analysis: String(form.analysis || '').trim(),
    intent_note: String(form.intent_note || '').trim(),
    source: question.source || '',
    pending_source: question.pending_source || 'pack_clean',
    rubric_draft: {
      title: String(form.rubric_title || '').trim(),
      source: form.rubric_source || 'source_text',
      notes: Array.isArray(form.rubric_notes) ? form.rubric_notes : [],
      rules: (form.rules || []).map((rule, index) => ({
        code: String(rule.code || '').trim(),
        group: String(rule.group || '').trim() || '内容要点',
        point_no: String(rule.point_no || '').trim() || String(index + 1),
        max_score: parseNumber(rule.max_score),
        criterion: String(rule.criterion || '').trim(),
        negative_example: String(rule.negative_example || '').trim(),
        tags: Array.isArray(rule.tags) ? rule.tags : [],
        note: String(rule.note || '').trim(),
        origin: rule.origin || 'source_text',
        review_status: rule.review_status === PACK_REVIEW_CONFIRMED ? PACK_REVIEW_CONFIRMED : 'pending'
      }))
    }
  }
}

export default function DraftQuestionEditor({ question, isAdmin, onChanged }) {
  const questionId = idOf(question)
  const [form, setForm] = useState(() => draftToForm(question))
  const [issues, setIssues] = useState(Array.isArray(question && question.pending_issues) ? question.pending_issues : [])
  const [canForceNow, setCanForceNow] = useState(Boolean(question && question.pending_can_force))
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState('')
  const [forceConfirm, setForceConfirm] = useState(false)

  // 重新加载试卷后同步最新字段（例如保存草稿后后台重算的待修改原因）
  useEffect(() => {
    setForm(draftToForm(question))
    setIssues(Array.isArray(question && question.pending_issues) ? question.pending_issues : [])
    setCanForceNow(Boolean(question && question.pending_can_force))
  }, [question])

  if (!question) return null

  function setField(key, value) {
    setForm((prev) => Object.assign({}, prev, { [key]: value }))
    setNotice('')
  }

  function updateRule(index, field, value) {
    setForm((prev) => {
      const rules = prev.rules.map((rule, i) => (i === index ? Object.assign({}, rule, { [field]: value }) : rule))
      return Object.assign({}, prev, { rules })
    })
    setNotice('')
  }

  function addRule() {
    setForm((prev) => {
      // 按已有编号最大数字 +1 生成，删除中间行后再添加不会重号
      const maxCode = prev.rules.reduce((max, item) => {
        const m = String(item.code || '').match(/(\d+)\s*$/)
        const n = m ? Number(m[1]) : 0
        return n > max ? n : max
      }, 0)
      const maxPoint = prev.rules.reduce((max, item) => {
        const n = Number(item.point_no) || 0
        return n > max ? n : max
      }, 0)
      const rule = {
        code: 'K' + (Math.max(maxCode, prev.rules.length) + 1),
        group: '内容要点',
        point_no: String(Math.max(maxPoint, prev.rules.length) + 1),
        max_score: '',
        criterion: '',
        negative_example: '',
        tags: [],
        note: '',
        origin: 'manual',
        review_status: PACK_REVIEW_CONFIRMED
      }
      return Object.assign({}, prev, { rules: prev.rules.concat([rule]) })
    })
    setNotice('')
  }

  function removeRule(index) {
    setForm((prev) => Object.assign({}, prev, { rules: prev.rules.filter((_, i) => i !== index) }))
    setNotice('')
  }

  function confirmAllRules() {
    setForm((prev) =>
      Object.assign({}, prev, {
        rules: prev.rules.map((rule) => Object.assign({}, rule, { review_status: PACK_REVIEW_CONFIRMED }))
      })
    )
    setNotice('')
  }

  function applyError(err) {
    if (err && err.detail && Array.isArray(err.detail.issues)) {
      setIssues(err.detail.issues)
      setCanForceNow(err.detail.issues.every((item) => !item.hard))
    }
    setError(err)
  }

  async function handleAiInfer() {
    setBusy('ai')
    setError(null)
    setNotice('')
    try {
      const data = await inferRubricForQuestion({
        question_no: form.question_no,
        title: form.title,
        question_type: form.question_type,
        total_score: parseNumber(form.total_score),
        word_limit: parseNumber(form.word_limit),
        stem: String(form.stem || '').trim(),
        requirements: String(form.requirements || '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
        reference_answer: String(form.reference_answer || '').trim(),
        analysis: String(form.analysis || '').trim(),
        intent_note: String(form.intent_note || '').trim()
      })
      const got = Array.isArray(data && data.rules) ? data.rules : []
      const startLen = form.rules.length
      const mapped = got.map((r, i) => ({
        code: 'A' + (startLen + i + 1),
        group: (r && r.group) || '内容要点',
        point_no: (r && r.point_no) || String(startLen + i + 1),
        max_score: r && r.max_score !== null && r.max_score !== undefined ? String(r.max_score) : '',
        criterion: (r && r.criterion) || '',
        negative_example: (r && r.negative_example) || '',
        tags: Array.isArray(r && r.tags) ? r.tags : [],
        note: (r && r.note) || 'AI 归纳，待人工确认',
        origin: 'ai_inferred',
        // 模型归纳一律待确认：必须人工核对确认后才能入库
        review_status: 'pending'
      }))
      const aiNotes = (Array.isArray(data && data.notes) ? data.notes : []).filter((n) => String(n || '').trim())
      setForm((prev) =>
        Object.assign({}, prev, {
          rules: prev.rules.concat(mapped),
          rubric_notes: aiNotes.length ? prev.rubric_notes.concat(aiNotes) : prev.rubric_notes
        })
      )
      setNotice(
        mapped.length
          ? `AI 归纳出 ${mapped.length} 条采分点（全部标「待确认」，请逐条核对后再确认/入库）`
          : 'AI 没有归纳出采分点，请手工添加'
      )
    } catch (err) {
      applyError(err)
    } finally {
      setBusy('')
    }
  }

  async function saveDraftOnly() {
    const saved = await saveQuestionDraft(Object.assign({ question_id: questionId }, buildPayload(form, question)))
    setIssues(Array.isArray(saved && saved.pending_issues) ? saved.pending_issues : [])
    setCanForceNow(Boolean(saved && saved.pending_can_force))
    return saved
  }

  async function handleSaveDraft() {
    setBusy('save')
    setError(null)
    setNotice('')
    try {
      await saveDraftOnly()
      setNotice('草稿已保存（仍未入库）')
      if (typeof onChanged === 'function') await onChanged()
    } catch (err) {
      applyError(err)
    } finally {
      setBusy('')
    }
  }

  async function handleStrictImport() {
    setBusy('strict')
    setError(null)
    setNotice('')
    try {
      await saveDraftOnly()
      await finalizeDraftQuestion(questionId, { mode: 'strict' })
      setNotice('已保存并正式入库')
      if (typeof onChanged === 'function') await onChanged()
    } catch (err) {
      applyError(err)
    } finally {
      setBusy('')
    }
  }

  async function handleForceImport() {
    setBusy('force')
    setError(null)
    setNotice('')
    try {
      await saveDraftOnly()
      await finalizeDraftQuestion(questionId, { mode: 'reviewed', confirm_reviewed: true })
      setForceConfirm(false)
      setNotice('已按管理员审核直接写入（放宽项已记录到采分点与审计）')
      if (typeof onChanged === 'function') await onChanged()
    } catch (err) {
      applyError(err)
    } finally {
      setBusy('')
    }
  }

  const pendingCount = form.rules.filter((rule) => rule.review_status !== PACK_REVIEW_CONFIRMED).length
  const ruleSum = form.rules.reduce((acc, rule) => acc + (parseNumber(rule.max_score) || 0), 0)
  const totalScoreValue = parseNumber(form.total_score)
  const closed = Boolean(totalScoreValue > 0) && Math.abs(Math.round(ruleSum * 1000) - Math.round(totalScoreValue * 1000)) < 1
  const blocking = Boolean(busy)

  const ruleColumns = [
    {
      title: '编号',
      key: 'code',
      render: (_, rule, rIndex) => (
        <Input
          style={{ width: 64 }}
          value={rule.code}
          onChange={(event) => updateRule(rIndex, 'code', event.target.value)}
          disabled={blocking}
        />
      )
    },
    {
      title: '分组',
      key: 'group',
      render: (_, rule, rIndex) => (
        <Input
          style={{ width: 92 }}
          value={rule.group}
          onChange={(event) => updateRule(rIndex, 'group', event.target.value)}
          disabled={blocking}
        />
      )
    },
    {
      title: '分值',
      key: 'max_score',
      render: (_, rule, rIndex) => (
        <Input
          inputMode="decimal"
          style={{ width: 56 }}
          value={rule.max_score}
          onChange={(event) => updateRule(rIndex, 'max_score', event.target.value)}
          disabled={blocking}
        />
      )
    },
    {
      title: '判据',
      key: 'criterion',
      render: (_, rule, rIndex) => (
        <Input.TextArea
          rows={2}
          value={rule.criterion}
          onChange={(event) => updateRule(rIndex, 'criterion', event.target.value)}
          disabled={blocking}
        />
      )
    },
    {
      title: '负面示例',
      key: 'negative_example',
      render: (_, rule, rIndex) => (
        <Input.TextArea
          rows={2}
          value={rule.negative_example}
          onChange={(event) => updateRule(rIndex, 'negative_example', event.target.value)}
          disabled={blocking}
        />
      )
    },
    {
      title: '来源 / 状态',
      key: 'status',
      render: (_, rule, rIndex) => (
        <div style={{ fontSize: 12 }}>
          <Typography.Text type="secondary">{ORIGIN_LABEL[rule.origin] || rule.origin}</Typography.Text>
          {rule.review_status === PACK_REVIEW_CONFIRMED ? (
            <>
              <div style={{ marginTop: 4 }}>
                <Tag color="success">已确认</Tag>
              </div>
              <Button
                type="default"
                size="small"
                style={{ marginTop: 4 }}
                onClick={() => updateRule(rIndex, 'review_status', 'pending')}
                disabled={blocking}
              >
                改回待确认
              </Button>
            </>
          ) : (
            <>
              <div style={{ marginTop: 4 }}>
                <Tag color="warning">待确认</Tag>
              </div>
              <Button
                type="primary"
                size="small"
                style={{ marginTop: 4 }}
                onClick={() => updateRule(rIndex, 'review_status', PACK_REVIEW_CONFIRMED)}
                disabled={blocking}
              >
                确认本条
              </Button>
            </>
          )}
        </div>
      )
    },
    {
      title: '',
      key: 'remove',
      render: (_, rule, rIndex) => (
        <Button
          type="default"
          size="small"
          onClick={() => removeRule(rIndex)}
          disabled={blocking}
        >
          删
        </Button>
      )
    }
  ]

  return (
    <Card
      id={'pending-question-' + questionId}
      data-draft-question={questionId}
      size="small"
      style={{ border: '1px solid #f59e0b', background: '#fffbeb', marginBottom: 12 }}
      styles={{ body: { padding: 12 } }}
    >
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
        <strong>
          待修改题：{form.question_no || '未编号'}{' '}
          <Tag color="warning">清洗导入未入库</Tag>
          {(question.pending_issues || []).length ? (
            <Tag color="warning" style={{ marginLeft: 6 }}>
              {issueList(issues).length} 项待处理
            </Tag>
          ) : (
            <Tag color="success" style={{ marginLeft: 6 }}>条件已满足</Tag>
          )}
        </strong>
        <Typography.Text type="secondary">
          {question.pending_saved_at ? `上次记录：${formatTime(question.pending_saved_at)}` : ''}
        </Typography.Text>
      </div>

      {question.pending_note ? (
        <Typography.Paragraph type="secondary" style={{ margin: '0 0 8px' }}>
          清洗导入时的提示：{question.pending_note}
        </Typography.Paragraph>
      ) : null}

      {issues.length ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 8 }}
          message={<strong>还需要处理（保存草稿不会丢；修改后点「保存并入库」）：</strong>}
          description={
            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
              {issueList(issues).map((item, i) => (
                <li key={`draft-issue-${questionId}-${i}`}>
                  <span className="mono">{item.code}</span> {item.message}
                  {item.hard ? <span className="muted">（不可放宽，须补填）</span> : null}
                </li>
              ))}
            </ul>
          }
        />
      ) : (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 8 }}
          message="本题已满足入库条件：点下方「保存并入库」即可正式写入试卷库并绑定采分点。"
        />
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8 }}>
        <div className="field">
          <label className="field__label">题号</label>
          <Input
            value={form.question_no}
            onChange={(event) => setField('question_no', event.target.value)}
            disabled={blocking}
          />
        </div>
        <div className="field">
          <label className="field__label">短标题</label>
          <Input
            value={form.title}
            onChange={(event) => setField('title', event.target.value)}
            disabled={blocking}
          />
        </div>
        <div className="field">
          <label className="field__label">题型</label>
          <Select
            style={{ width: '100%' }}
            value={form.question_type}
            onChange={(value) => setField('question_type', value)}
            disabled={blocking}
            options={Object.values(QUESTION_TYPES).map((type) => ({
              value: type,
              label: QUESTION_TYPE_LABEL[type] || type
            }))}
          />
        </div>
        <div className="field">
          <label className="field__label">题目满分 *</label>
          <Input
            inputMode="decimal"
            value={form.total_score}
            onChange={(event) => setField('total_score', event.target.value)}
            placeholder="原文写明才填，不猜"
            disabled={blocking}
          />
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8 }}>
        <div className="field">
          <label className="field__label">字数上限</label>
          <Input
            inputMode="numeric"
            value={form.word_limit}
            onChange={(event) => setField('word_limit', event.target.value)}
            disabled={blocking}
          />
        </div>
        <div className="field" style={{ gridColumn: 'span 3' }}>
          <label className="field__label">标准类目（清洗时识别，只读）</label>
          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', paddingTop: 6 }}>
            {[question.question_type, question.subtype, question.material_scope].filter(Boolean).join(' / ') || '—'}
          </Typography.Text>
        </div>
      </div>

      <div className="field">
        <label className="field__label">题干 *（学员可见）</label>
        <Input.TextArea
          rows={3}
          value={form.stem}
          onChange={(event) => setField('stem', event.target.value)}
          disabled={blocking}
        />
      </div>
      <div className="field">
        <label className="field__label">作答要求（每行一条，学员可见）</label>
        <Input.TextArea
          rows={2}
          value={form.requirements}
          onChange={(event) => setField('requirements', event.target.value)}
          disabled={blocking}
        />
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
        <div className="field">
          <label className="field__label">参考答案（仅老师可见）</label>
          <Input.TextArea
            rows={3}
            value={form.reference_answer}
            onChange={(event) => setField('reference_answer', event.target.value)}
            disabled={blocking}
          />
        </div>
        <div className="field">
          <label className="field__label">解析 / 命题意图（仅老师可见）</label>
          <Input.TextArea
            rows={3}
            value={form.analysis}
            onChange={(event) => setField('analysis', event.target.value)}
            disabled={blocking}
          />
          <Input.TextArea
            rows={2}
            style={{ marginTop: 6 }}
            value={form.intent_note}
            onChange={(event) => setField('intent_note', event.target.value)}
            placeholder="命题意图 / 批改提示"
            disabled={blocking}
          />
        </div>
      </div>

      <div style={{ marginTop: 8 }}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 4, flexWrap: 'wrap' }}>
          <strong>
            采分点（{form.rules.length} 条，合计 {Math.round(ruleSum * 1000) / 1000} 分 / 题目满分{' '}
            {totalScoreValue === null ? '待填' : totalScoreValue + ' 分'}
            {closed ? ' · 已闭合' : ' · 未闭合或待填'}）
          </strong>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <Button
              type="default"
              size="small"
              onClick={handleAiInfer}
              disabled={blocking || !String(form.stem || '').trim()}
              loading={busy === 'ai'}
              title="依据题干/参考答案/解析由 AI 归纳采分点；结果一律标「待确认」，需人工核对"
            >
              {busy === 'ai' ? 'AI 归纳中…' : 'AI 归纳采分点（标待确认）'}
            </Button>
            <Button type="default" size="small" onClick={addRule} disabled={blocking}>
              ＋ 添加采分点
            </Button>
            <Button
              type={pendingCount > 0 ? 'primary' : 'default'}
              size="small"
              onClick={confirmAllRules}
              disabled={blocking || pendingCount === 0}
            >
              {pendingCount > 0 ? `确认本题全部采分点（${pendingCount} 条待确认）` : '本题采分点已确认'}
            </Button>
          </div>
        </div>

        <Input
          value={form.rubric_title}
          onChange={(event) => setField('rubric_title', event.target.value)}
          placeholder="采分点标题"
          disabled={blocking}
          style={{ marginBottom: 6 }}
        />

        {Array.isArray(form.rubric_notes) && form.rubric_notes.length ? (
          <Alert
            type="info"
            showIcon
            role="note"
            style={{ marginBottom: 6 }}
            data-rubric-notes="true"
            message={<strong>清洗/模型对本题采分点的说明（原文按档给分等提示会写在这里）：</strong>}
            description={
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {form.rubric_notes.map((note, i) => (
                  <li key={`draft-note-${questionId}-${i}`}>{note}</li>
                ))}
              </ul>
            }
          />
        ) : null}

        {form.rules.length === 0 ? (
          <Typography.Text type="secondary">
            还没有采分点：点「＋ 添加采分点」补录（每条需编号、分值、判据和负面示例）。
          </Typography.Text>
        ) : (
          <Table
            size="small"
            columns={ruleColumns}
            dataSource={form.rules}
            rowKey={(rule, index) => `draft-rule-${questionId}-${index}`}
            pagination={false}
            scroll={{ x: 'max-content' }}
          />
        )}
      </div>

      {error ? (
        <div style={{ marginTop: 8 }}>
          <ErrorBanner
            error={error}
            code={error.code}
            message={error.message}
            title="待修改题操作失败"
          />
          {error.detail && Array.isArray(error.detail.issues) ? (
            <ul style={{ margin: '4px 0 0', paddingLeft: 18, color: '#b91c1c' }}>
              {error.detail.issues.slice(0, 12).map((item, i) => (
                <li key={`force-err-${questionId}-${i}`}>{item.message}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {notice ? (
        <Alert type="info" showIcon role="status" style={{ marginTop: 8 }} message={notice} />
      ) : null}

      <div className="row" style={{ marginTop: 10, flexWrap: 'wrap', gap: 8 }}>
        <Button
          type="primary"
          size="small"
          onClick={handleStrictImport}
          disabled={blocking}
          loading={busy === 'strict'}
        >
          {busy === 'strict' ? '保存并校验入库中…' : '保存并入库（校验齐全）'}
        </Button>
        <Button
          type="default"
          size="small"
          onClick={handleSaveDraft}
          disabled={blocking}
          loading={busy === 'save'}
        >
          {busy === 'save' ? '保存草稿中…' : '仅保存草稿'}
        </Button>
        {isAdmin && issues.length > 0 ? (
          <Button
            type="default"
            size="small"
            onClick={() => setForceConfirm(true)}
            disabled={blocking || forceConfirm || !canForceNow}
            loading={busy === 'force'}
            title={
              canForceNow
                ? '管理员人工审核后，放宽待确认 / 缺负面示例 / 分值未闭合等条件直接写入；题干、采分点判据与每题分值仍必须存在'
                : '存在不可放宽的硬性条件（题干 / 采分点判据 / 每题分值），请先补全后才能审核写入'
            }
          >
            {busy === 'force' ? '审核写入中…' : '审核后直接写入（放宽校验）'}
          </Button>
        ) : null}
      </div>

      {isAdmin && issues.length > 0 && !canForceNow ? (
        <Typography.Paragraph type="secondary" style={{ marginTop: 6 }}>
          「审核后直接写入」当前不可用：存在不可放宽的硬性条件（题干、采分点判据或每题分值缺失/无效），请先补全后再保存入库。
        </Typography.Paragraph>
      ) : null}

      {isAdmin && forceConfirm ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 8 }}
          message={<strong>确认已人工审核本题内容与采分点，并直接写入试卷库？</strong>}
          description={
            <div>
              <Typography.Paragraph type="secondary">
                将放宽校验并写入：待确认采分点自动标为已审核确认；缺少负面示例、采分点合计与满分不一致、题目满分为空（可由采分点合计推导）
                等仍会照原样写入；被放宽的项会记录在采分点与审计日志中。题干、采分点判据与每条分值不能为空。
              </Typography.Paragraph>
              <div className="row" style={{ marginTop: 6 }}>
                <Button
                  type="primary"
                  size="small"
                  onClick={handleForceImport}
                  disabled={blocking}
                  loading={busy === 'force'}
                >
                  {busy === 'force' ? '审核写入中…' : '确认审核并直接写入'}
                </Button>
                <Button
                  type="default"
                  size="small"
                  onClick={() => setForceConfirm(false)}
                  disabled={blocking}
                >
                  取消
                </Button>
              </div>
            </div>
          }
        />
      ) : null}

      {!isAdmin && issues.length > 0 ? (
        <Typography.Paragraph type="secondary" style={{ marginTop: 6 }}>
          说明：本题还有未满足的入库条件，请按提示补全后「保存并入库」；「审核后直接写入」仅管理员可用。
        </Typography.Paragraph>
      ) : null}
    </Card>
  )
}

function issueList(issues) {
  return Array.isArray(issues) ? issues : []
}

function formatTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}
