/**
 * 管理员 —— 题目详情（#/admin/questions/:id）。
 *
 * 为什么要有这个页面：试卷库列表只能放摘要，而「这道题问什么、怎么打分、发给了谁、
 * 交了多少份」必须在同一屏回答。此前这些散在四个区块里，要一直滚动才能拼起来。
 *
 * 数据来源：
 * - question.get 一次返回题目 + 绑定采分点全文 + 发布明细（含各班提交数）
 * - 发布动作在这里发起：发题天然属于某道题，脱离题目的「发题页」既看不到题也不知道发什么
 */
import { useCallback, useEffect, useState } from 'react'
import { Alert, Button, Card, Collapse, Input, Select, Table, Tag, Typography } from 'antd'
import { LoginRequired } from '../../components/AppShell.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import MaterialTabs from '../../components/MaterialTabs.jsx'
import InfoTip from '../../components/InfoTip.jsx'
import { createAssignment, getQuestion, listClasses, listRubrics, updateQuestion } from '../../lib/api.js'
import { QUESTION_TYPE_LABEL, QUESTION_TYPES } from '../../lib/constants.js'

function pickList(data, keys) {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (let i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]]
    }
  }
  return []
}

function idOf(item) {
  if (!item) return ''
  return String(item._id || item.id || '')
}

function formatTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

export default function AdminQuestionDetail({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const questionId = route && route.params ? route.params.id : ''

  const [state, setState] = useState({ loading: false, error: null, data: null })
  const [classes, setClasses] = useState({ loading: false, error: null, items: [] })
  const [rubrics, setRubrics] = useState({ loading: false, error: null, items: [] })
  const [publishForm, setPublishForm] = useState({ classId: '', deadline: '' })
  const [publishState, setPublishState] = useState({ busy: false, error: null, result: null })
  // 编辑题目：用于补录材料原文、修题干/答案或改绑采分点版本
  const [editing, setEditing] = useState(false)
  const [editForm, setEditForm] = useState(null)
  const [editState, setEditState] = useState({ busy: false, error: null, result: null })

  const load = useCallback(async () => {
    if (!signedIn || !questionId) return
    setState({ loading: true, error: null, data: null })
    try {
      const data = await getQuestion(questionId)
      setState({ loading: false, error: null, data })
    } catch (error) {
      setState({ loading: false, error, data: null })
    }
  }, [signedIn, questionId])

  const loadClasses = useCallback(async () => {
    setClasses({ loading: true, error: null, items: [] })
    try {
      const data = await listClasses()
      setClasses({ loading: false, error: null, items: pickList(data, ['classes', 'items', 'list']) })
    } catch (error) {
      setClasses({ loading: false, error, items: [] })
    }
  }, [])

  const loadRubrics = useCallback(async () => {
    setRubrics({ loading: true, error: null, items: [] })
    try {
      const data = await listRubrics()
      setRubrics({ loading: false, error: null, items: pickList(data, ['items', 'rubrics', 'list']) })
    } catch (error) {
      setRubrics({ loading: false, error, items: [] })
    }
  }, [])

  useEffect(() => {
    load()
    loadClasses()
    loadRubrics()
  }, [load, loadClasses, loadRubrics])

  function openEdit(item) {
    if (!item) return
    const rubricKey =
      item.rubric_id !== undefined && item.rubric_id !== null && item.rubric_id !== ''
        ? item.rubric_id + '@' + (item.rubric_version === undefined || item.rubric_version === null ? '' : item.rubric_version)
        : ''
    setEditForm({
      title: item.title || '',
      paper: item.paper || '',
      question_no: item.question_no || '',
      question_type: item.question_type || QUESTION_TYPES.SUMMARY,
      total_score: item.total_score === undefined || item.total_score === null ? '' : String(item.total_score),
      word_limit: item.word_limit === undefined || item.word_limit === null ? '' : String(item.word_limit),
      stem: item.stem || '',
      requirements: Array.isArray(item.requirements) ? item.requirements.join('\n') : String(item.requirements || ''),
      material_text: item.material_text || '',
      reference_answer: item.reference_answer || '',
      intent_note: item.intent_note || '',
      rubricKey: rubricKey
    })
    setEditState({ busy: false, error: null, result: null })
    setEditing(true)
  }

  async function handleUpdate(event) {
    event.preventDefault()
    if (!editForm) return
    setEditState({ busy: true, error: null, result: null })

    if (!editForm.stem.trim()) {
      setEditState({
        busy: false,
        error: { code: 'BAD_ARGUMENT', message: '题干不能为空：学员需要看到题目才能作答' },
        result: null
      })
      return
    }
    if (!editForm.rubricKey) {
      setEditState({
        busy: false,
        error: { code: 'BAD_ARGUMENT', message: '必须绑定采分点版本，否则无法计分' },
        result: null
      })
      return
    }

    const parts = editForm.rubricKey.split('@')
    try {
      const updated = await updateQuestion(questionId, {
        title: editForm.title.trim(),
        paper: editForm.paper.trim(),
        question_no: editForm.question_no.trim(),
        question_type: editForm.question_type,
        total_score: Number(editForm.total_score),
        word_limit: editForm.word_limit.trim() === '' ? null : Number(editForm.word_limit),
        stem: editForm.stem.trim(),
        requirements: editForm.requirements
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
        material_text: editForm.material_text.trim(),
        reference_answer: editForm.reference_answer.trim(),
        intent_note: editForm.intent_note.trim(),
        rubric_id: parts[0],
        rubric_version: parts[1] ? Number(parts[1]) : undefined
      })
      setEditState({ busy: false, error: null, result: updated })
      setEditing(false)
      await load()
    } catch (error) {
      setEditState({ busy: false, error, result: null })
    }
  }

  async function handlePublish(event) {
    event.preventDefault()
    setPublishState({ busy: true, error: null, result: null })

    if (!publishForm.classId) {
      setPublishState({
        busy: false,
        error: { code: 'BAD_ARGUMENT', message: '请选择要发布到的班级' },
        result: null
      })
      return
    }

    try {
      const created = await createAssignment({
        question_id: questionId,
        class_id: publishForm.classId,
        deadline: publishForm.deadline.trim()
      })
      setPublishState({ busy: false, error: null, result: created })
      setPublishForm({ classId: '', deadline: '' })
      await load()
    } catch (error) {
      setPublishState({ busy: false, error, result: null })
    }
  }

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后查看题目" />
  }

  const data = state.data
  const item = data ? data.item : null
  const paper = data ? data.paper : null
  const rubric = data ? data.rubric : null
  // 给定资料在试卷上共享（整套试卷一份）；题级 material_text 仅为历史兼容
  const sharedMaterial = item
    ? String(item.material_text || '').trim() || String((paper && paper.material_text) || '').trim()
    : ''
  const materialIsFromPaper = Boolean(
    item && !String(item.material_text || '').trim() && String((paper && paper.material_text) || '').trim()
  )
  const publications = data && Array.isArray(data.publications) ? data.publications : []
  const totalSubmissions = publications.reduce((sum, p) => sum + (p.submission_count || 0), 0)

  // 已发布的班级不再出现在下拉框里，避免重复发布被后端拦下后再来改
  const publishedClassIds = publications.map((p) => p.class_id)
  const availableClasses = classes.items.filter((c) => publishedClassIds.indexOf(idOf(c)) === -1)

  const rubricOptions = editForm
    ? [
        { value: '', label: '— 请选择 —' },
        ...(editForm.rubricKey &&
        !rubrics.items.some(
          (rub) => rub.rubric_id + '@' + rub.version === editForm.rubricKey
        )
          ? [
              {
                value: editForm.rubricKey,
                label: `当前绑定版本（保留）：${editForm.rubricKey.replace('@', ' v')}`
              }
            ]
          : []),
        ...rubrics.items.map((rub) => ({
          value: rub.rubric_id + '@' + rub.version,
          label: `${rub.rubric_id} v${rub.version} · ${(rub.title || '').slice(0, 40)} · 满分 ${rub.total_score}`
        }))
      ]
    : []

  const rubricRuleColumns = [
    {
      title: '编号',
      key: 'code',
      render: (_, rule) => <span className="mono">{rule.code}</span>
    },
    {
      title: '分组',
      key: 'group',
      render: (_, rule) => rule.group || '—'
    },
    {
      title: '层级',
      key: 'layer',
      render: (_, rule) =>
        rule.layer === 'generic' ? (
          <Tag color="blue" title={rule.template_rule_id || ''}>
            可复用（模板）
          </Tag>
        ) : rule.layer === 'content' ? (
          <Tag>逐题内容</Tag>
        ) : (
          <span className="muted">—</span>
        )
    },
    {
      title: '分值',
      key: 'max_score',
      render: (_, rule) => <span className="mono">{rule.max_score}</span>
    },
    {
      title: '判据',
      key: 'criterion',
      render: (_, rule) => (
        <>
          <div>{rule.criterion}</div>
          {rule.negative_example ? (
            <div className="muted" style={{ marginTop: 4 }}>
              不采分示例：{rule.negative_example}
            </div>
          ) : null}
        </>
      )
    }
  ]

  const publicationColumns = [
    {
      title: '班级',
      key: 'class_name',
      render: (_, pub) => pub.class_name
    },
    {
      title: '截止',
      key: 'deadline',
      render: (_, pub) => (
        <span className="muted">{pub.deadline ? formatTime(pub.deadline) : '不限'}</span>
      )
    },
    {
      title: '发布日期',
      key: 'published_at',
      render: (_, pub) => (
        <span className="muted">{formatTime(pub.published_at)}</span>
      )
    },
    {
      title: '提交数',
      key: 'submission_count',
      render: (_, pub) => <span className="mono">{pub.submission_count}</span>
    },
    {
      title: '采分点快照',
      key: 'rubric_version',
      render: (_, pub) => (
        <span className="mono muted">
          v{pub.rubric_version === null || pub.rubric_version === undefined ? '—' : pub.rubric_version}
        </span>
      )
    }
  ]

  return (
    <>
      <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 12 }}>
        <div className="row">
          {item ? (
            <Button
              type="primary"
              onClick={() => (editing ? setEditing(false) : openEdit(item))}
              disabled={editState.busy}
            >
              {editing ? '收起编辑' : '编辑题目'}
            </Button>
          ) : null}
          <Button onClick={() => onNavigate('#/admin/assignments')}>
            ← 返回试卷库
          </Button>
        </div>
      </div>

      {state.loading ? <LoadingBlock message="正在加载题目…" /> : null}
      {state.error ? (
        <ErrorBanner
          error={state.error}
          code={state.error.code}
          message={state.error.message}
          title="题目加载失败"
          onRetry={load}
        />
      ) : null}

      {item ? (
        <>
          {editState.result ? (
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 12 }}
              message={<strong>题目已保存</strong>}
              description={
                <span className="muted">
                  已回读并更新页面；已发布作业与历史提交的采分点版本快照保持不变，修改已记入 audit_logs。
                </span>
              }
            />
          ) : null}

          {editing && editForm ? (
            <Card
              style={{ marginBottom: 12 }}
              title={
                <Typography.Title level={5} style={{ margin: 0 }}>
                  编辑题目
                </Typography.Title>
              }
            >
              <form onSubmit={handleUpdate}>
                <div className="grid">
                  <div className="field">
                    <Typography.Text strong className="field__label">试卷</Typography.Text>
                    <Input
                      value={editForm.paper}
                      onChange={(event) => setEditForm({ ...editForm, paper: event.target.value })}
                    />
                  </div>
                  <div className="field">
                    <Typography.Text strong className="field__label">题号</Typography.Text>
                    <Input
                      value={editForm.question_no}
                      onChange={(event) => setEditForm({ ...editForm, question_no: event.target.value })}
                    />
                  </div>
                  <div className="field">
                    <Typography.Text strong className="field__label">题型</Typography.Text>
                    <Select
                      style={{ width: '100%' }}
                      value={editForm.question_type}
                      onChange={(value) => setEditForm({ ...editForm, question_type: value })}
                      options={Object.values(QUESTION_TYPES).map((type) => ({
                        value: type,
                        label: QUESTION_TYPE_LABEL[type] || type
                      }))}
                    />
                  </div>
                  <div className="field">
                    <Typography.Text strong className="field__label">满分 *</Typography.Text>
                    <Input
                      type="number"
                      min="0.5"
                      step="0.5"
                      value={editForm.total_score}
                      onChange={(event) => setEditForm({ ...editForm, total_score: event.target.value })}
                    />
                    <Typography.Text type="secondary" className="field__hint">必须与所绑采分点合计一致</Typography.Text>
                  </div>
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">标题 *</Typography.Text>
                  <Input
                    value={editForm.title}
                    onChange={(event) => setEditForm({ ...editForm, title: event.target.value })}
                  />
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">绑定采分点版本 *</Typography.Text>
                  <Select
                    style={{ width: '100%' }}
                    value={editForm.rubricKey}
                    onChange={(value) => setEditForm({ ...editForm, rubricKey: value })}
                    options={rubricOptions}
                  />
                  {rubrics.error ? (
                    <Typography.Text type="secondary" className="field__hint">
                      采分点列表加载失败，当前只能保留已绑定版本（已在下拉中列出）。
                    </Typography.Text>
                  ) : null}
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">题干 *（学员可见）</Typography.Text>
                  <Input.TextArea
                    rows={3}
                    value={editForm.stem}
                    onChange={(event) => setEditForm({ ...editForm, stem: event.target.value })}
                  />
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">作答要求（每行一条，学员可见）</Typography.Text>
                  <Input.TextArea
                    rows={3}
                    value={editForm.requirements}
                    onChange={(event) => setEditForm({ ...editForm, requirements: event.target.value })}
                  />
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">字数上限（学员可见）</Typography.Text>
                  <Input
                    type="number"
                    min="1"
                    max="5000"
                    value={editForm.word_limit}
                    onChange={(event) => setEditForm({ ...editForm, word_limit: event.target.value })}
                    placeholder="留空表示不限"
                  />
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">题目级材料原文（历史兼容，选填）</Typography.Text>
                  <Input.TextArea
                    rows={8}
                    value={editForm.material_text}
                    onChange={(event) => setEditForm({ ...editForm, material_text: event.target.value })}
                    placeholder="一般留空：给定资料请在「返回试卷库 → 进入试卷详情」统一补录（整套试卷共享一份）。"
                  />
                  <Typography.Text type="secondary" className="field__hint">
                    当前 {editForm.material_text.length} 字（上限 20000）。给定资料统一在试卷详情维护；
                    只有题目自带材料时才优先用这里，留空则使用试卷的给定资料。
                  </Typography.Text>
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">参考答案（仅老师可见）</Typography.Text>
                  <Input.TextArea
                    rows={5}
                    value={editForm.reference_answer}
                    onChange={(event) => setEditForm({ ...editForm, reference_answer: event.target.value })}
                  />
                </div>

                <div className="field">
                  <Typography.Text strong className="field__label">命题意图 / 批改提示（仅老师可见）</Typography.Text>
                  <Input.TextArea
                    rows={3}
                    value={editForm.intent_note}
                    onChange={(event) => setEditForm({ ...editForm, intent_note: event.target.value })}
                  />
                </div>

                {editState.error ? (
                  <ErrorBanner
                    error={editState.error}
                    code={editState.error.code}
                    message={editState.error.message}
                    title="保存失败"
                  />
                ) : null}

                <div className="row" style={{ marginTop: 12 }}>
                  <Button
                    type="primary"
                    htmlType="submit"
                    disabled={editState.busy}
                    loading={editState.busy}
                  >
                    {editState.busy ? '保存中…' : '保存修改'}
                  </Button>
                  <Button
                    onClick={() => setEditing(false)}
                    disabled={editState.busy}
                  >
                    取消
                  </Button>
                </div>
              </form>
            </Card>
          ) : null}

          <Card
            style={{ marginBottom: 12 }}
            title={
              <div className="row" style={{ alignItems: 'baseline' }}>
                <Typography.Title level={5} style={{ margin: 0 }}>
                  {item.title || '未命名题目'}
                </Typography.Title>
                <Typography.Text type="secondary">
                  {item.paper ? item.paper + ' · ' : ''}
                  {item.question_no || ''}
                </Typography.Text>
              </div>
            }
          >
            <div className="row" style={{ margin: '8px 0 12px' }}>
              {item.question_type ? (
                <Tag>{QUESTION_TYPE_LABEL[item.question_type] || item.question_type}</Tag>
              ) : null}
              <Tag>{item.total_score} 分</Tag>
              {item.word_limit ? <Tag>≤{item.word_limit} 字</Tag> : null}
              <Tag color="green">已发 {publications.length} 班</Tag>
              <Tag>收到 {totalSubmissions} 份提交</Tag>
            </div>

            <div className="field">
              <Typography.Text strong className="field__label">题干</Typography.Text>
              <p style={{ whiteSpace: 'pre-wrap', lineHeight: 1.8, margin: 0 }}>{item.stem}</p>
            </div>

            {Array.isArray(item.requirements) && item.requirements.length > 0 ? (
              <div className="field">
                <Typography.Text strong className="field__label">作答要求</Typography.Text>
                <ul style={{ margin: 0, paddingLeft: 20, lineHeight: 1.8 }}>
                  {item.requirements.map((line, i) => (
                    <li key={`req-${i}`}>{line}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {sharedMaterial ? (
              <Collapse
                className="field"
                items={[
                  {
                    key: 'material',
                    label: `查看材料原文（${sharedMaterial.length} 字${materialIsFromPaper ? '，来自试卷共享的给定资料' : '，题目自带'}）`,
                    children: <MaterialTabs text={sharedMaterial} />
                  }
                ]}
              />
            ) : (
              <p className="muted">
                未录入给定资料原文——学员端会提示「材料由老师线下提供」。
                {item.paper_id ? (
                  <Button
                    size="small"
                    style={{ marginLeft: 8 }}
                    onClick={() => onNavigate('#/admin/papers/' + item.paper_id)}
                  >
                    去试卷详情补录给定资料
                  </Button>
                ) : (
                  ' 请到所属试卷详情补录。'
                )}
              </p>
            )}

            {item.paper_id ? (
              <p className="muted">
                所属试卷：
                <Button
                  size="small"
                  onClick={() => onNavigate('#/admin/papers/' + item.paper_id)}
                >
                  {paper && paper.title ? paper.title : item.paper || item.paper_id}
                </Button>
              </p>
            ) : null}

            {item.reference_answer ? (
              <Collapse
                className="field"
                items={[
                  {
                    key: 'reference',
                    label: '查看参考答案（仅老师可见）',
                    children: (
                      <p style={{ whiteSpace: 'pre-wrap', lineHeight: 1.8, marginTop: 8 }}>
                        {item.reference_answer}
                      </p>
                    )
                  }
                ]}
              />
            ) : (
              <p className="muted">未录入参考答案。</p>
            )}

            {item.intent_note ? (
              <Collapse
                className="field"
                items={[
                  {
                    key: 'intent',
                    label: '查看命题意图 / 批改提示',
                    children: (
                      <p style={{ whiteSpace: 'pre-wrap', lineHeight: 1.8, marginTop: 8 }}>
                        {item.intent_note}
                      </p>
                    )
                  }
                ]}
              />
            ) : null}
          </Card>

          {/* ---------------- 采分点 ---------------- */}
          <Card
            style={{ marginBottom: 12 }}
            title={
              <Typography.Title level={5} style={{ margin: 0 }}>
                绑定的采分点
                <InfoTip title="采分点版本冻结说明">
                  采分点版本一旦被题目引用即冻结。要改判据请导入新版本，再让新题绑定新版本——
                  已发布的作业仍按旧版本计分。
                </InfoTip>
              </Typography.Title>
            }
          >
            {rubric ? (
              <>
                <p className="muted">
                  <Typography.Text code className="mono">
                    {rubric.rubric_id} v{rubric.version}
                  </Typography.Text>
                  ｜{rubric.rule_count} 条规则｜合计 {rubric.total_score} 分
                  {Number(rubric.total_score) === Number(item.total_score) ? (
                    <Tag color="green" style={{ marginLeft: 8 }}>
                      与题目满分一致
                    </Tag>
                  ) : (
                    <Tag color="red" style={{ marginLeft: 8 }}>
                      与题目满分不一致
                    </Tag>
                  )}
                  {rubric.template_ref && rubric.template_ref.template_id ? (
                    <Tag color="blue" style={{ marginLeft: 8 }}>
                      模板 {rubric.template_ref.template_id} v{rubric.template_ref.template_version}
                    </Tag>
                  ) : null}
                </p>

                <Table
                  size="small"
                  columns={rubricRuleColumns}
                  dataSource={rubric.rules || []}
                  rowKey={(rule) => rule.code}
                  pagination={false}
                  scroll={{ x: 'max-content' }}
                />
              </>
            ) : (
              <p className="muted">
                没有找到绑定的采分点（{item.rubric_id || '未绑定'}
                {item.rubric_version ? ' v' + item.rubric_version : ''}）。该题无法 AI 初批。
              </p>
            )}
          </Card>

          {/* ---------------- 发布 ---------------- */}
          <Card
            title={
              <Typography.Title level={5} style={{ margin: 0 }}>
                发布给班级（单题补发）
                <InfoTip title="发题口径">
                  发题以试卷为单位：整套试卷建议回到「试卷详情 → 发布整卷给班级」一次发布。
                  这里用于单独补发这道题。
                </InfoTip>
              </Typography.Title>
            }
            extra={
              item.paper_id ? (
                <Button
                  size="small"
                  onClick={() => onNavigate('#/admin/papers/' + item.paper_id)}
                >
                  去试卷详情整套发布
                </Button>
              ) : null
            }
          >
            {classes.error ? (
              <ErrorBanner error={classes.error} title="班级加载失败" onRetry={loadClasses} />
            ) : null}

            {availableClasses.length === 0 && !classes.loading ? (
              <p className="muted">
                {classes.items.length === 0
                  ? '还没有班级，请先到「班级管理」新建班级。'
                  : '这道题已经发给所有班级了。'}
              </p>
            ) : (
              <form onSubmit={handlePublish}>
                <div className="grid">
                  <div className="field">
                    <Typography.Text strong className="field__label">选择班级 *</Typography.Text>
                    <Select
                      style={{ width: '100%' }}
                      value={publishForm.classId}
                      onChange={(value) =>
                        setPublishForm({ ...publishForm, classId: value })
                      }
                      options={[
                        { value: '', label: '— 请选择 —' },
                        ...availableClasses.map((c) => ({
                          value: idOf(c),
                          label: c.name || c.title || idOf(c).slice(0, 8)
                        }))
                      ]}
                    />
                  </div>
                  <div className="field">
                    <Typography.Text strong className="field__label">截止时间（选填）</Typography.Text>
                    <Input
                      type="datetime-local"
                      value={publishForm.deadline}
                      onChange={(event) =>
                        setPublishForm({ ...publishForm, deadline: event.target.value })
                      }
                    />
                  </div>
                </div>
                <Button
                  type="primary"
                  htmlType="submit"
                  disabled={publishState.busy}
                  loading={publishState.busy}
                >
                  {publishState.busy ? '发布中…' : '发布'}
                </Button>
              </form>
            )}

            {publishState.error ? (
              <ErrorBanner
                error={publishState.error}
                code={publishState.error.code}
                message={publishState.error.message}
                title="发布失败"
              />
            ) : null}

            {publishState.result ? (
              <Alert
                type="info"
                showIcon
                style={{ marginTop: 12 }}
                message="已发布。学员端「我的作业」里现在可以看到这道题。"
              />
            ) : null}

            {publications.length > 0 ? (
              <Table
                style={{ marginTop: 12 }}
                size="small"
                columns={publicationColumns}
                dataSource={publications}
                rowKey={(pub) => pub.assignment_id}
                pagination={false}
                scroll={{ x: 'max-content' }}
              />
            ) : (
              <p className="muted" style={{ marginTop: 12 }}>
                还没有发布给任何班级。学员端目前看不到这道题。
              </p>
            )}
          </Card>
        </>
      ) : null}
    </>
  )
}
