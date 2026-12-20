/**
 * 直接输入题目与赋分要点 → AI 整理成结构 → 管理员可在页面上逐项修改 → 确认入库。
 *
 * 分工：
 * 1. 管理员粘贴/输入题目与赋分要点（可多题），点「整理」；
 * 2. 后端 paper.compose 用已配置模型按版式抄录为 试卷 + 题目 + 采分点规则
 *    （不编造题干/材料，不猜分值；缺分值时留空，由管理员填）；
 * 3. 页面把结构渲染成可编辑表单（试卷信息、每题题干/要求/参考答案、每条赋分要点分值/判据/不采分示例）；
 * 4. 校验全部通过（尤其是每题要点合计 = 题目满分）才允许「保存并入试卷库」：
 *    createPaper → 逐题 createQuestion → buildAssignedRubric → importRubric → updateQuestion 绑定。
 * 5. 任一步失败都如实列明，不自动重试、不伪造成功。
 */
import { useMemo, useRef, useState } from 'react'
import { Alert, Button, Card, Checkbox, Input, Select, Tag, Typography } from 'antd'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import InfoTip from '../../components/InfoTip.jsx'
import { QUESTION_TYPES, QUESTION_TYPE_LABEL } from '../../lib/constants.js'
import {
  composePaperText,
  createPaper,
  createQuestion,
  getRubric,
  importRubric,
  updateQuestion
} from '../../lib/api.js'
import {
  COMPOSE_SAMPLE_TEXT,
  buildRubricFromComposeEditor,
  editorFromComposed,
  emptyComposeQuestion,
  emptyComposeRule,
  paperPayloadFromEditor,
  questionPayloadFromEditor,
  validateComposeEditor
} from '../../lib/paperCompose.js'

const TYPE_OPTIONS = Object.values(QUESTION_TYPES)

function idOf(item) {
  if (!item) return ''
  return String(item._id || item.id || '')
}

function sanitizeRubricId(paperId, question, index) {
  const qNo = String((question && question.question_no) || '').trim()
  const raw = `RQ-${String(paperId || '').slice(0, 8)}-${qNo || 'Q' + (index + 1)}`
  const cleaned = raw.replace(/[^\w-]/g, '').replace(/-+$/g, '')
  return cleaned || `RQ-${String(paperId || '').slice(0, 8)}-${index + 1}`
}

async function nextRubricVersion(rubricId) {
  try {
    const existing = await getRubric(rubricId)
    return (Number(existing && existing.version) || 0) + 1
  } catch (error) {
    if (error && error.code === 'RUBRIC_NOT_FOUND') return 1
    throw error
  }
}

export default function AdminComposePanel({ onSaved }) {
  const [rawText, setRawText] = useState('')
  const [composing, setComposing] = useState(false)
  const [composeError, setComposeError] = useState(null)
  const [editor, setEditor] = useState(null)
  const [saving, setSaving] = useState(false)
  const [progress, setProgress] = useState('')
  const [saveError, setSaveError] = useState(null)
  const [saveResult, setSaveResult] = useState(null)
  // 轻量人工确认：管理员须勾选「已逐条核对全部采分点」才允许保存；任何重新整理/编辑都会复位
  const [confirmed, setConfirmed] = useState(false)
  // 部分失败后重试：复用已创建的试卷与题目，不再重复建卷/建题（按题目序号记录已完成进度）
  const saveProgressRef = useRef({ paperId: '', questions: {} })

  const validation = useMemo(() => (editor ? validateComposeEditor(editor) : null), [editor])

  async function handleCompose() {
    const text = String(rawText || '').trim()
    if (!text) {
      setComposeError({ code: 'EMPTY_INPUT', message: '请先输入或粘贴题目与赋分要点' })
      return
    }
    setComposing(true)
    setComposeError(null)
    setSaveError(null)
    setSaveResult(null)
    try {
      const data = await composePaperText(text)
      const structured = data && data.structured ? data.structured : null
      if (!structured) {
        setComposeError({ code: 'EMPTY_RESULT', message: '整理结果为空，请重试或检查输入' })
        return
      }
      saveProgressRef.current = { paperId: '', questions: {} }
      setConfirmed(false)
      setEditor(editorFromComposed(structured))
    } catch (error) {
      setComposeError({
        code: (error && error.code) || 'COMPOSE_FAILED',
        message: (error && error.message) || '整理失败'
      })
    } finally {
      setComposing(false)
    }
  }

  // 任何一处编辑都说明管理员在核对：复位「已逐条核对」勾选，改完需重新勾选再保存
  function patchPaper(field, value) {
    setConfirmed(false)
    setEditor((prev) => (prev ? Object.assign({}, prev, { paper: Object.assign({}, prev.paper, { [field]: value }) }) : prev))
  }

  function patchQuestion(qIndex, field, value) {
    setConfirmed(false)
    setEditor((prev) => {
      if (!prev) return prev
      const questions = prev.questions.map((q, i) => (i === qIndex ? Object.assign({}, q, { [field]: value }) : q))
      return Object.assign({}, prev, { questions })
    })
  }

  function patchRule(qIndex, rIndex, field, value) {
    setConfirmed(false)
    setEditor((prev) => {
      if (!prev) return prev
      const questions = prev.questions.map((q, i) => {
        if (i !== qIndex) return q
        const rules = (q.rubric.rules || []).map((r, ri) =>
          ri === rIndex ? Object.assign({}, r, { [field]: value, ai_draft: false, human_edited: true }) : r
        )
        return Object.assign({}, q, { rubric: Object.assign({}, q.rubric, { rules }) })
      })
      return Object.assign({}, prev, { questions })
    })
  }

  function patchRubricTitle(qIndex, value) {
    setConfirmed(false)
    setEditor((prev) => {
      if (!prev) return prev
      const questions = prev.questions.map((q, i) =>
        i === qIndex ? Object.assign({}, q, { rubric: Object.assign({}, q.rubric, { title: value }) }) : q
      )
      return Object.assign({}, prev, { questions })
    })
  }

  function addQuestion() {
    setConfirmed(false)
    setEditor((prev) => {
      if (!prev) return prev
      return Object.assign({}, prev, {
        questions: prev.questions.concat([emptyComposeQuestion(prev.questions.length)])
      })
    })
  }

  function removeQuestion(qIndex) {
    setConfirmed(false)
    setEditor((prev) => {
      if (!prev) return prev
      return Object.assign({}, prev, { questions: prev.questions.filter((_, i) => i !== qIndex) })
    })
  }

  function addRule(qIndex) {
    setConfirmed(false)
    setEditor((prev) => {
      if (!prev) return prev
      const questions = prev.questions.map((q, i) => {
        if (i !== qIndex) return q
        const rules = (q.rubric.rules || []).concat([emptyComposeRule(q, (q.rubric.rules || []).length)])
        return Object.assign({}, q, { rubric: Object.assign({}, q.rubric, { rules }) })
      })
      return Object.assign({}, prev, { questions })
    })
  }

  function removeRule(qIndex, rIndex) {
    setConfirmed(false)
    setEditor((prev) => {
      if (!prev) return prev
      const questions = prev.questions.map((q, i) => {
        if (i !== qIndex) return q
        const rules = (q.rubric.rules || []).filter((_, ri) => ri !== rIndex)
        return Object.assign({}, q, { rubric: Object.assign({}, q.rubric, { rules }) })
      })
      return Object.assign({}, prev, { questions })
    })
  }

  async function handleSave() {
    if (!editor || !validation || saving) return
    if (!validation.ok) {
      setSaveError({
        code: 'VALIDATION_FAILED',
        message: `还有 ${validation.errors.length} 处未通过校验，请先按下方提示修改后再保存`
      })
      return
    }
    if (!confirmed) {
      setSaveError({
        code: 'HUMAN_CONFIRM_REQUIRED',
        message: '请先逐条核对本卷采分点（判据 / 分值 / 负面示例），并勾选「我已逐条核对本卷全部采分点」后再保存'
      })
      return
    }
    setSaving(true)
    setSaveError(null)
    setProgress('正在创建试卷…')

    const progressState = saveProgressRef.current
    let paperId = progressState.paperId || ''
    if (!paperId) {
      try {
        const paper = await createPaper(paperPayloadFromEditor(editor))
        paperId = idOf(paper)
        if (!paperId) {
          throw Object.assign(new Error('试卷创建成功但未返回试卷 ID，为避免建出无所属的题目已中止'), {
            code: 'PAPER_ID_MISSING'
          })
        }
        progressState.paperId = paperId
      } catch (error) {
        setSaving(false)
        setProgress('')
        setSaveError({
          code: (error && error.code) || 'PAPER_CREATE_FAILED',
          message: (error && error.message) || '创建试卷失败'
        })
        return
      }
    }

    const results = []
    for (let i = 0; i < editor.questions.length; i += 1) {
      const q = editor.questions[i]
      const qNo = String(q.question_no || '').trim() || 'Q' + (i + 1)
      const done = progressState.questions[i] || {}
      if (done.status === 'created') {
        results.push({
          question_no: qNo,
          question_id: done.question_id,
          status: 'created',
          rubric_id: done.rubric_id || '',
          rubric_version: done.rubric_version || null
        })
        continue
      }
      let qid = done.question_id || ''
      if (!qid) {
        setProgress(`正在保存题目 ${qNo}（${i + 1} / ${editor.questions.length}）…`)
        try {
          const created = await createQuestion(Object.assign({ paper_id: paperId }, questionPayloadFromEditor(q)))
          qid = idOf(created)
          if (!qid) throw new Error('题目创建成功但未返回题目 ID')
          done.question_id = qid
          progressState.questions[i] = done
        } catch (error) {
          results.push({
            question_no: qNo,
            status: 'failed',
            code: (error && error.code) || 'QUESTION_CREATE_FAILED',
            message: (error && error.message) || '创建题目失败'
          })
          continue
        }
      }
      const entry = { question_no: qNo, question_id: qid, status: 'created', rubric_id: '', rubric_version: null }

      // 题目已建：接着建该题采分点并绑定。失败不影响已创建的试卷/题目，如实记录。
      try {
        setProgress(`正在为 ${qNo} 保存赋分要点并绑定…`)
        const rubricId = sanitizeRubricId(paperId, q, i)
        const version = await nextRubricVersion(rubricId)
        const built = buildRubricFromComposeEditor(q, { rubric_id: rubricId, version })
        if (!built.passed || !built.rubric) {
          throw Object.assign(new Error((built.violations[0] && built.violations[0].message) || '采分点校验未通过'), {
            code: (built.violations[0] && built.violations[0].code) || 'RUBRIC_INVALID'
          })
        }
        const imported = await importRubric({ rubric: built.rubric, source: 'direct-input', confirmed: true })
        await updateQuestion(entry.question_id, {
          rubric_id: rubricId,
          rubric_version: (imported && imported.version) || version
        })
        entry.rubric_id = rubricId
        entry.rubric_version = (imported && imported.version) || version
        done.status = 'created'
        done.rubric_id = entry.rubric_id
        done.rubric_version = entry.rubric_version
        progressState.questions[i] = done
      } catch (error) {
        entry.status = 'failed'
        entry.code = (error && error.code) || 'RUBRIC_SAVE_FAILED'
        entry.message = (error && error.message) || '采分点保存或绑定失败'
      }
      results.push(entry)
    }

    const failed = results.filter((r) => r.status !== 'created')
    setSaving(false)
    setProgress('')
    setSaveResult({ paperId, paperTitle: editor.paper.title, results, failed })
    if (failed.length === 0) {
      setSaveError(null)
      if (typeof onSaved === 'function') onSaved(paperId)
    }
  }

  return (
    <Card
      style={{ marginBottom: 12 }}
      title={
        <Typography.Title level={5} style={{ margin: 0 }}>
          AI 整理
          <InfoTip title="整理说明">
            <p style={{ marginBottom: 6 }}>
              这里录入的是<strong>题目与赋分要点</strong>（不是试卷的「给定资料原文」）：把草稿粘贴进来，后台模型只按原文整理成
              「试卷信息 + 题目 + 每条采分点（判据 / 分值 / 不采分示例）」，<strong>不编造题干、不猜分值</strong>；
              整理结果会在下方展开成可编辑表单，逐项核对修改（可增删要点）后再保存。
            </p>
            <p style={{ marginBottom: 0 }}>
              保存会一次完成：建试卷 → 建题目 → 导入采分点 → 绑定题目；整理出的试卷信息在下方「一、试卷信息」里可再改。
              只建一份空白试卷（不整理题目）请在上方「新建试卷」里直接创建。
            </p>
          </InfoTip>
        </Typography.Title>
      }
    >

      <div className="field">
        <label className="field__label">题目与赋分要点文本 *</label>
        <Input.TextArea
          rows={9}
          value={rawText}
          onChange={(event) => setRawText(event.target.value)}
          disabled={composing || saving}
          placeholder={'每道题写清：题目 / 要求 / 满分；赋分要点逐条列出，能写分值就写分值。\n' + COMPOSE_SAMPLE_TEXT}
        />
        <Typography.Text type="secondary" className="field__hint">
          可粘贴多道题；每道题写「题目：」「赋分要点：」等字样更好识别。若无分值，整理后会留空并提示你补填（不会自动均分）。
        </Typography.Text>
      </div>

      <div className="row" style={{ marginBottom: 8 }}>
        <Button
          type="primary"
          onClick={handleCompose}
          disabled={composing || saving || !String(rawText || '').trim()}
          loading={composing}
        >
          {composing ? 'AI 正在整理（最长约 1 分钟）…' : '整理题目与赋分要点'}
        </Button>
        <Button
          type="default"
          onClick={() => setRawText(COMPOSE_SAMPLE_TEXT)}
          disabled={composing || saving}
        >
          填入示例文本
        </Button>
        {editor ? (
          <Button
            type="default"
            onClick={() => {
              saveProgressRef.current = { paperId: '', questions: {} }
              setEditor(null)
              setConfirmed(false)
              setSaveResult(null)
              setSaveError(null)
            }}
            disabled={saving}
          >
            清空整理结果
          </Button>
        ) : null}
      </div>

      {composeError ? (
        <ErrorBanner
          error={composeError}
          code={composeError.code}
          message={composeError.message}
          title="整理失败"
        />
      ) : null}

      {editor ? (
        <div>
          {editor.notes && editor.notes.length > 0 ? (
            <Alert
              type="info"
              showIcon
              role="note"
              style={{ marginBottom: 8 }}
              message={<strong>整理提示（请核对）：</strong>}
              description={
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {editor.notes.map((note, index) => (
                    <li key={`compose-note-${index}`}>{note}</li>
                  ))}
                </ul>
              }
            />
          ) : null}

          {validation && validation.warnings.length > 0 ? (
            <Alert
              type="info"
              showIcon
              role="note"
              style={{ marginBottom: 8 }}
              message={<strong>提醒：</strong>}
              description={
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {validation.warnings.map((item, index) => (
                    <li key={`compose-warn-${index}`}>{item.message}</li>
                  ))}
                </ul>
              }
            />
          ) : null}

          {validation && validation.errors.length > 0 ? (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 8 }}
              message={<strong>还不能保存（{validation.errors.length} 处待修改）</strong>}
              description={
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {validation.errors.slice(0, 30).map((item, index) => (
                    <li key={`compose-err-${index}`}>
                      <span className="mono">{item.code}</span> {item.message}
                    </li>
                  ))}
                  {validation.errors.length > 30 ? <li>…另有 {validation.errors.length - 30} 条</li> : null}
                </ul>
              }
            />
          ) : (
            <Alert
              type="info"
              showIcon
              role="status"
              style={{ marginBottom: 8 }}
              message={
                <span>
                  <strong>校验通过</strong>：{editor.questions.length} 道题，每题赋分要点合计与满分一致，可保存入库。
                </span>
              }
            />
          )}

          <Typography.Title level={5} style={{ margin: '8px 0' }}>一、试卷信息（可修改）</Typography.Title>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
                <div className="field">
                  <label className="field__label">试卷标题 *</label>
                  <Input
                    value={editor.paper.title}
                    onChange={(event) => patchPaper('title', event.target.value)}
                    disabled={saving}
                  />
                </div>
                <div className="field">
                  <label className="field__label">年份</label>
                  <Input
                    value={editor.paper.year}
                    onChange={(event) => patchPaper('year', event.target.value)}
                    disabled={saving}
                  />
                </div>
                <div className="field">
                  <label className="field__label">省份</label>
                  <Input
                    value={editor.paper.province}
                    onChange={(event) => patchPaper('province', event.target.value)}
                    disabled={saving}
                  />
                </div>
                <div className="field">
                  <label className="field__label">考试类型</label>
                  <Input
                    value={editor.paper.exam_type}
                    onChange={(event) => patchPaper('exam_type', event.target.value)}
                    disabled={saving}
                  />
                </div>
              </div>
              <div className="field">
                <label className="field__label">来源</label>
                <Input
                  value={editor.paper.source}
                  onChange={(event) => patchPaper('source', event.target.value)}
                  disabled={saving}
                />
              </div>
              <div className="field">
                <label className="field__label">给定资料（整套试卷共享，可留空）</label>
                <Input.TextArea
                  rows={4}
                  value={editor.paper.material_text}
                  onChange={(event) => patchPaper('material_text', event.target.value)}
                  disabled={saving}
                />
              </div>

          <Typography.Title level={5} style={{ margin: '12px 0 8px' }}>二、题目与赋分要点（可修改、可增删）</Typography.Title>
          {editor.questions.map((q, qIndex) => {
            const rules = (q.rubric && q.rubric.rules) || []
            const sum = (validation && validation.questionSums[qIndex]) || 0
            const totalNum = Number(q.total_score)
            const closed = Number.isFinite(totalNum) && totalNum > 0 && Math.abs(sum - totalNum) <= 0.001
            return (
              <Card
                key={`compose-q-${qIndex}`}
                size="small"
                style={{ borderColor: '#e2e8f0', marginBottom: 12 }}
                styles={{ body: { padding: 10 } }}
              >
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>第 {qIndex + 1} 题</strong>
                  <Button
                    type="default"
                    size="small"
                    onClick={() => removeQuestion(qIndex)}
                    disabled={saving || editor.questions.length <= 1}
                  >
                    删除本题
                  </Button>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8 }}>
                  <div className="field">
                    <label className="field__label">题号 *</label>
                    <Input
                      value={q.question_no}
                      onChange={(event) => patchQuestion(qIndex, 'question_no', event.target.value)}
                      disabled={saving}
                    />
                  </div>
                  <div className="field">
                    <label className="field__label">短标题 *</label>
                    <Input
                      value={q.title}
                      onChange={(event) => patchQuestion(qIndex, 'title', event.target.value)}
                      disabled={saving}
                    />
                  </div>
                  <div className="field">
                    <label className="field__label">题型 *</label>
                    <Select
                      style={{ width: '100%' }}
                      value={q.question_type}
                      onChange={(value) => patchQuestion(qIndex, 'question_type', value)}
                      disabled={saving}
                      options={TYPE_OPTIONS.map((type) => ({
                        value: type,
                        label: QUESTION_TYPE_LABEL[type] || type
                      }))}
                    />
                  </div>
                  <div className="field">
                    <label className="field__label">满分 *</label>
                    <Input
                      type="number"
                      min="0.5"
                      step="0.5"
                      value={q.total_score}
                      onChange={(event) => patchQuestion(qIndex, 'total_score', event.target.value)}
                      disabled={saving}
                    />
                  </div>
                </div>

                <div className="field">
                  <label className="field__label">字数上限（留空表示不限制）</label>
                  <Input
                    type="number"
                    min="1"
                    step="1"
                    value={q.word_limit}
                    onChange={(event) => patchQuestion(qIndex, 'word_limit', event.target.value)}
                    disabled={saving}
                    style={{ maxWidth: 180 }}
                  />
                </div>

                <div className="field">
                  <label className="field__label">题干 *</label>
                  <Input.TextArea
                    rows={3}
                    value={q.stem}
                    onChange={(event) => patchQuestion(qIndex, 'stem', event.target.value)}
                    disabled={saving}
                  />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
                  <div className="field">
                    <label className="field__label">要求（每行一条）</label>
                    <Input.TextArea
                      rows={3}
                      value={q.requirements_text}
                      onChange={(event) => patchQuestion(qIndex, 'requirements_text', event.target.value)}
                      disabled={saving}
                    />
                  </div>
                  <div className="field">
                    <label className="field__label">参考答案（可选，仅老师可见）</label>
                    <Input.TextArea
                      rows={3}
                      value={q.reference_answer}
                      onChange={(event) => patchQuestion(qIndex, 'reference_answer', event.target.value)}
                      disabled={saving}
                    />
                  </div>
                </div>

                <div className="field">
                  <label className="field__label">命题意图 / 批改提示（可选）</label>
                  <Input.TextArea
                    rows={2}
                    value={q.intent_note}
                    onChange={(event) => patchQuestion(qIndex, 'intent_note', event.target.value)}
                    disabled={saving}
                  />
                </div>

                <div className="field">
                  <label className="field__label">采分点标题</label>
                  <Input
                    value={q.rubric.title}
                    onChange={(event) => patchRubricTitle(qIndex, event.target.value)}
                    disabled={saving}
                    placeholder="例如：归纳概括采分点"
                  />
                </div>

                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', margin: '8px 0 4px' }}>
                  <strong>赋分要点（{rules.length} 条）</strong>
                  <Tag color={closed ? 'success' : 'warning'}>
                    合计 {sum} 分 / 题目满分 {Number.isFinite(totalNum) && totalNum > 0 ? totalNum : '—'} 分
                    {closed ? ' · 已闭合' : ' · 未闭合'}
                  </Tag>
                </div>

                {rules.map((rule, rIndex) => (
                  <Card
                    key={`compose-rule-${qIndex}-${rIndex}`}
                    size="small"
                    style={{ borderStyle: 'dashed', borderColor: '#cbd5e1', marginBottom: 8 }}
                    styles={{ body: { padding: 8 } }}
                  >
                    <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                      <strong>第 {rIndex + 1} 条</strong>
                      {rule.ai_draft ? (
                        <Tag color="orange">AI 整理 · 待核对</Tag>
                      ) : rule.human_edited ? (
                        <Tag color="green">人工已改</Tag>
                      ) : (
                        <Tag>人工录入</Tag>
                      )}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '90px 120px 100px 90px 90px auto', gap: 8, alignItems: 'end' }}>
                      <div className="field">
                        <label className="field__label">编号 *</label>
                        <Input
                          value={rule.code}
                          onChange={(event) => patchRule(qIndex, rIndex, 'code', event.target.value)}
                          disabled={saving}
                        />
                      </div>
                      <div className="field">
                        <label className="field__label">分组</label>
                        <Input
                          value={rule.group}
                          onChange={(event) => patchRule(qIndex, rIndex, 'group', event.target.value)}
                          disabled={saving}
                        />
                      </div>
                      <div className="field">
                        <label className="field__label">序号</label>
                        <Input
                          value={rule.point_no}
                          onChange={(event) => patchRule(qIndex, rIndex, 'point_no', event.target.value)}
                          disabled={saving}
                        />
                      </div>
                      <div className="field">
                        <label className="field__label">分值 *</label>
                        <Input
                          type="number"
                          min="0.5"
                          step="0.5"
                          value={rule.max_score}
                          onChange={(event) => patchRule(qIndex, rIndex, 'max_score', event.target.value)}
                          disabled={saving}
                        />
                      </div>
                      <div className="field">
                        <label className="field__label">标签</label>
                        <Input
                          value={rule.tags_text}
                          onChange={(event) => patchRule(qIndex, rIndex, 'tags_text', event.target.value)}
                          disabled={saving}
                          placeholder="必答点"
                        />
                      </div>
                      <Button
                        type="default"
                        size="small"
                        onClick={() => removeRule(qIndex, rIndex)}
                        disabled={saving || rules.length <= 1}
                      >
                        删除要点
                      </Button>
                    </div>
                    <div className="field">
                      <label className="field__label">判据（采分点内容，出现即得分）*</label>
                      <Input.TextArea
                        rows={2}
                        value={rule.criterion}
                        onChange={(event) => patchRule(qIndex, rIndex, 'criterion', event.target.value)}
                        disabled={saving}
                      />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
                      <div className="field">
                        <label className="field__label">不采分示例（什么写法不给分）*</label>
                        <Input.TextArea
                          rows={2}
                          value={rule.negative_example}
                          onChange={(event) => patchRule(qIndex, rIndex, 'negative_example', event.target.value)}
                          disabled={saving}
                        />
                      </div>
                      <div className="field">
                        <label className="field__label">备注（可选）</label>
                        <Input.TextArea
                          rows={2}
                          value={rule.note}
                          onChange={(event) => patchRule(qIndex, rIndex, 'note', event.target.value)}
                          disabled={saving}
                        />
                      </div>
                    </div>
                  </Card>
                ))}
                <Button
                  type="default"
                  size="small"
                  onClick={() => addRule(qIndex)}
                  disabled={saving}
                >
                  ＋ 添加赋分要点
                </Button>
              </Card>
            )
          })}

          <div className="row" style={{ marginBottom: 8 }}>
            <Button type="default" onClick={addQuestion} disabled={saving}>
              ＋ 添加题目
            </Button>
          </div>

          {saveError ? (
            <ErrorBanner error={saveError} code={saveError.code} message={saveError.message} title="保存失败" />
          ) : null}

          {saveResult ? (
            <Alert
              type={saveResult.failed.length === 0 ? 'info' : 'error'}
              showIcon
              role="status"
              style={{ marginBottom: 8 }}
              message={
                <span>
                  <strong>
                    {saveResult.failed.length === 0 ? '已保存并绑定' : '部分保存失败'}
                  </strong>
                  ：试卷「{saveResult.paperTitle}」
                  {saveResult.failed.length === 0
                    ? ' 已建好，题目与采分点均已绑定，可到题目详情发布。'
                    : ` 已创建，但有 ${saveResult.failed.length} 道题未完成，请查看明细（不会自动重试）。`}
                </span>
              }
              description={
                <div>
                  <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                    {saveResult.results.map((r, index) => (
                      <li key={`compose-result-${index}`}>
                        {r.question_no}：{r.status === 'created' ? '已保存并绑定' : `失败 ${r.code || ''} ${r.message || ''}`}
                        {r.rubric_id ? `（采分点 ${r.rubric_id} v${r.rubric_version}）` : ''}
                      </li>
                    ))}
                  </ul>
                  {saveResult.failed.length > 0 ? (
                    <Button
                      type="default"
                      size="small"
                      style={{ marginTop: 6 }}
                      onClick={() => {
                        if (typeof onSaved === 'function') onSaved(saveResult.paperId)
                      }}
                    >
                      进入已创建的试卷，手动补录未完成题目
                    </Button>
                  ) : null}
                </div>
              }
            />
          ) : null}

          {saving && progress ? (
            <Alert
              type="info"
              showIcon
              role="status"
              style={{ marginBottom: 8 }}
              message={
                <span>
                  <strong>正在保存：</strong>
                  <span className="muted">{progress}</span>
                </span>
              }
            />
          ) : null}

          <div className="field" style={{ marginTop: 8 }}>
            <Checkbox
              checked={confirmed}
              disabled={saving}
              onChange={(event) => setConfirmed(event.target.checked)}
            >
              我已逐条核对本卷全部采分点（判据 / 分值 / 负面示例）
            </Checkbox>
            {!confirmed ? (
              <Typography.Text type="secondary" className="field__hint">
                AI 整理出的采分点默认标「AI 整理 · 待核对」；核对修改后勾选此项才能保存入库。
              </Typography.Text>
            ) : null}
          </div>

          <div className="row">
            <Button
              type="primary"
              onClick={handleSave}
              disabled={saving || !validation || !validation.ok || !confirmed}
              loading={saving}
            >
              {saving ? '正在保存…' : `保存并入试卷库（${editor.questions.length} 题）`}
            </Button>
            <InfoTip title="保存说明">
              保存时若采分点编号已存在，会自动升为新版本（不覆盖历史版本）。
            </InfoTip>
          </div>
        </div>
      ) : null}
    </Card>
  )
}
