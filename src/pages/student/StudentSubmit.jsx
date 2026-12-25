/**
 * 学员 —— 上传作答（本地预览 + 加入草稿 + 提交草稿到待初批）。
 *
 * 铁律依据：
 * - 状态机由后端裁决：本页只在用户点击时调用 transition(draft → queued_initial)，
 *   不做任何「前端直接改状态」；后端拒绝时如实展示错误码。
 * - 提交后不可物理删除：界面常驻提示，只能走更正版本（后端保留历史版本）。
 * - 本阶段不做真实上传：图片只做本地预览并标记为草稿页，submission_pages 写入留 TODO。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Button, Card, Input, Select, Tag, Typography, Upload } from 'antd'
import { UploadOutlined } from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import StudentFlowSteps from '../../components/StudentFlowSteps.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import InfoTip from '../../components/InfoTip.jsx'
import { createSubmission, listAssignments, listSubmissions, transition, readStudentToken } from '../../lib/api.js'
import {
  STATE_FLOW,
  SUBMISSION_STATE,
  SUBMISSION_STATE_LABEL
} from '../../lib/constants.js'

function pickList(data, keys) {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (let i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]]
    }
  }
  return []
}

function readText(item, keys) {
  if (!item) return ''
  for (let i = 0; i < keys.length; i += 1) {
    const value = item[keys[i]]
    if (typeof value === 'string' && value) return value
    if (typeof value === 'number') return String(value)
  }
  return ''
}

function idOf(item) {
  if (!item) return ''
  // 只认提交自身的 ID；绝不把 assignment_id 当 submission_id 去迁移状态。
  return String(item._id || item.id || item.submission_id || '')
}

function assignmentOptionValue(item) {
  if (!item) return ''
  return String(item._id || item.id || item.assignment_id || '')
}

function assignmentIdOf(submission) {
  if (!submission) return ''
  if (submission.assignment_id) return String(submission.assignment_id)
  const assignment = submission.assignment
  if (assignment && (assignment._id || assignment.id)) return String(assignment._id || assignment.id)
  return ''
}

function stateOf(submission) {
  if (!submission) return ''
  return submission.state || submission.status || ''
}

function formatSize(size) {
  const n = Number(size)
  if (!Number.isFinite(n) || n <= 0) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export default function StudentSubmit({ route, me, onNavigate }) {
  // 学员没有平台员工身份，但持有自建 token 也必须能进入本页
  const signedIn = Boolean((me && me.signedIn) || readStudentToken())
  const [assignmentsState, setAssignmentsState] = useState({ loading: false, error: null, items: [] })
  const [mineState, setMineState] = useState({ loading: false, error: null, items: [] })
  const [assignmentId, setAssignmentId] = useState('')
  const [draftId, setDraftId] = useState('')
  const [localPages, setLocalPages] = useState([])
  const [draftPages, setDraftPages] = useState([])
  const [notice, setNotice] = useState(null)
  const [submitState, setSubmitState] = useState({ busy: false, error: null, result: null })
  // 作答文本：OCR 尚未接入，学员先粘贴/输入文本，AI 初批需要它才能取证
  const [answerText, setAnswerText] = useState('')

  const load = useCallback(async () => {
    setAssignmentsState({ loading: true, error: null, items: [] })
    setMineState({ loading: true, error: null, items: [] })

    // 两路请求各自失败各自展示，不互相掩盖。
    await Promise.all([
      (async () => {
        try {
          const data = await listAssignments()
          setAssignmentsState({
            loading: false,
            error: null,
            items: pickList(data, ['assignments', 'items', 'list'])
          })
        } catch (error) {
          setAssignmentsState({ loading: false, error, items: [] })
        }
      })(),
      (async () => {
        try {
          const data = await listSubmissions({ scope: 'mine' })
          setMineState({
            loading: false,
            error: null,
            items: pickList(data, ['submissions', 'items', 'list'])
          })
        } catch (error) {
          setMineState({ loading: false, error, items: [] })
        }
      })()
    ])
  }, [])

  useEffect(() => {
    if (!signedIn) return
    load()
  }, [signedIn, load])

  // 只有后端已存在的草稿才能被 transition；前端无法凭空创建 submission。
  const draftOptions = useMemo(
    () => mineState.items.filter((item) => stateOf(item) === SUBMISSION_STATE.DRAFT && idOf(item)),
    [mineState.items]
  )

  useEffect(() => {
    if (!assignmentId) return
    const matched = draftOptions.find((item) => assignmentIdOf(item) === assignmentId)
    if (!matched) return
    const next = idOf(matched)
    if (next && next !== draftId) setDraftId(next)
  }, [assignmentId, draftOptions, draftId])

  const selectedDraft = useMemo(
    () => draftOptions.find((item) => idOf(item) === draftId) || null,
    [draftOptions, draftId]
  )

  const handledTransition = submitState.result && typeof submitState.result === 'object'
    ? submitState.result.to || submitState.result.state || ''
    : ''
  const currentState = handledTransition || stateOf(selectedDraft)
  const currentIndex = currentState ? STATE_FLOW.indexOf(currentState) : -1

  function handleFiles(fileList) {
    const files = Array.from(fileList || [])
    if (files.length === 0) return
    const accepted = []
    const skipped = []
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]
      if (!file.type || file.type.indexOf('image/') !== 0) {
        skipped.push(file.name)
        continue
      }
      let previewUrl = ''
      try {
        previewUrl = window.URL.createObjectURL(file)
      } catch (error) {
        previewUrl = ''
      }
      accepted.push({
        key: `${file.name}-${file.size}-${i}`,
        name: file.name,
        size: file.size,
        previewUrl,
        // TODO（第 2 项 · 真实上传）：保留原始 File 供上传用；上传后必须由后端写入
        // submission_pages（含 page_no 与 width/height），前端不得自行编造 page_no。
        file
      })
    }
    if (accepted.length > 0) setLocalPages((prev) => prev.concat(accepted))
    if (skipped.length > 0) {
      setNotice({
        tone: 'warn',
        text: `已忽略非图片文件：${skipped.join('、')}`
      })
    }
  }

  function joinDraft(page) {
    setLocalPages((prev) => prev.filter((item) => item.key !== page.key))
    setDraftPages((prev) => prev.concat([page]))
    setNotice({
      tone: 'info',
      text: '已加入本地草稿队列（仅界面状态，尚未上传；submission_pages 写入待第 2 项实现）。'
    })
  }

  function removeDraftPage(page) {
    setDraftPages((prev) => prev.filter((item) => item.key !== page.key))
    setLocalPages((prev) => (prev.some((item) => item.key === page.key) ? prev : prev.concat([page])))
  }

  async function handleSubmit() {
    setNotice(null)
    setSubmitState({ busy: true, error: null, result: null })

    // 以文本为主：图片本阶段只是留档预览，不再强制要求
    if (!answerText.trim()) {
      setSubmitState({
        busy: false,
        error: {
          code: 'NO_ANSWER_TEXT',
          message: '请先填写作答内容（文本）。没有文本，AI 无法取证批改。'
        },
        result: null
      })
      return
    }

    if (!assignmentId) {
      setSubmitState({
        busy: false,
        error: { code: 'NO_ASSIGNMENT', message: '尚未选择作业，无法提交。请先在上方选择要提交的作业。' },
        result: null
      })
      return
    }

    try {
      // 提交 ID 一律由后端生成，前端不臆造。
      let targetId = selectedDraft ? idOf(selectedDraft) : ''

      if (!targetId) {
        const created = await createSubmission(assignmentId, answerText)
        targetId = created ? created._id || created.id || '' : ''
        if (!targetId) {
          setSubmitState({
            busy: false,
            error: {
              code: 'NO_SUBMISSION_ID',
              message: '后端创建草稿未返回提交 ID，无法发起状态迁移。'
            },
            result: null
          })
          return
        }
        setDraftId(targetId)
      }

      const result = await transition(targetId, SUBMISSION_STATE.QUEUED_INITIAL, '学员提交草稿进入待初批')
      setSubmitState({ busy: false, error: null, result })
      setNotice({
        tone: 'info',
        text: '后端已受理草稿 → 待初批的迁移请求；最终状态以后端返回与列表刷新为准。'
      })
    } catch (error) {
      // 写操作结果未知时不重试、不假装成功，原样交给用户。
      setSubmitState({ busy: false, error, result: null })
    }
  }

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后上传作答" />
  }

  const assignments = assignmentsState.items

  return (
    <>
      <header className="row">
        <Typography.Title level={4} style={{ margin: 0 }}>
          上传作答
          <InfoTip title="提交说明">
            提交后不可物理删除，只能走更正版本：历史提交会按版本保留，用于审计与差异归因。
          </InfoTip>
        </Typography.Title>
        <Typography.Text type="secondary">
          多页图片 → 草稿 → 待初批（状态推进由后端裁决）
        </Typography.Text>
      </header>
      <StudentFlowSteps current={2} />
      <Space wrap style={{ marginBottom: 12 }}>
        <Button onClick={() => onNavigate('#/student/assignments')}>← 上一步：我的作业</Button>
        <Button type="primary" onClick={() => onNavigate('#/student/reports')}>
          下一步：我的报告
        </Button>
      </Space>

      {assignmentsState.error ? (
        <ErrorBanner error={assignmentsState.error} title="作业列表加载失败" onRetry={load} />
      ) : null}
      {mineState.error ? (
        <ErrorBanner error={mineState.error} title="我的提交加载失败" onRetry={load} />
      ) : null}
      {assignmentsState.loading || mineState.loading ? (
        <LoadingBlock message="正在加载作业与我的提交…" />
      ) : null}

      {notice ? (
        <Alert
          type={notice.tone === 'warn' ? 'warning' : 'info'}
          showIcon
          role="status"
          message={notice.text}
          style={{ marginBottom: 12 }}
        />
      ) : null}

      {submitState.error ? (
        <Alert
          type="error"
          showIcon
          role="alert"
          message={<span className="banner__title">提交未成功</span>}
          description={
            <div>
              <div className="banner__detail">
                <Tag>{submitState.error.code || 'SUBMIT_FAILED'}</Tag>
                <span className="banner__message">{submitState.error.message || '后端未返回原因'}</span>
              </div>
              <Typography.Paragraph type="secondary" className="muted" style={{ marginBottom: 0 }}>
                如为超时，状态可能已在后端变更；请勿重复提交，先刷新「我的报告」核对真实状态。
              </Typography.Paragraph>
            </div>
          }
        />
      ) : null}

      {submitState.result ? (
        <Alert
          type="info"
          showIcon
          role="status"
          className="student-submit__success"
          message={<span className="banner__title">后端已受理迁移请求</span>}
          description={
            <Typography.Paragraph type="secondary" className="muted" style={{ marginBottom: 0 }}>
              目标状态：{SUBMISSION_STATE_LABEL[SUBMISSION_STATE.QUEUED_INITIAL]}；
              后端返回 {handledTransition ? SUBMISSION_STATE_LABEL[handledTransition] || handledTransition : '未返回新状态'}。
            </Typography.Paragraph>
          }
        />
      ) : null}

      {!assignmentsState.loading && !assignmentsState.error && assignments.length === 0 ? (
        <EmptyState
          message="暂无可提交的作业"
          hint="作业由老师或管理员发布；没有作业时无法选择提交对象。"
        />
      ) : null}

      {assignments.length > 0 ? (
        <Card
          className="student-submit__section"
          style={{ marginBottom: 16 }}
          title={
            <Typography.Title level={5} className="student-submit__heading" style={{ margin: 0 }}>
              1. 选择作业
            </Typography.Title>
          }
        >
          <label className="student-submit__field">
            <span>作业</span>
            <Select
              style={{ width: '100%' }}
              value={assignmentId}
              onChange={(value) => {
                setAssignmentId(value)
                setDraftId('')
              }}
              options={[
                { value: '', label: '请选择作业' },
                ...assignments.map((item, index) => {
                  const value = assignmentOptionValue(item)
                  const title = readText(item, ['title', 'name', 'subject']) || `未命名作业 ${index + 1}`
                  return { value, label: title }
                })
              ]}
            />
          </label>

          {draftOptions.length > 0 ? (
            <label className="student-submit__field">
              <span>选择已有的服务端草稿</span>
              <Select
                style={{ width: '100%' }}
                value={draftId}
                onChange={(value) => setDraftId(value)}
                options={[
                  { value: '', label: '请选择草稿' },
                  ...draftOptions.map((item) => {
                    const value = idOf(item)
                    return {
                      value,
                      label: `${value} · 状态 ${SUBMISSION_STATE_LABEL[stateOf(item)] || stateOf(item)}`
                    }
                  })
                ]}
              />
            </label>
          ) : (
            <Typography.Paragraph type="secondary" className="muted student-submit__hint">
              当前没有可用的服务端草稿（draft）。创建提交的接口尚未在 src/lib/api.js 暴露，
              因此前端不能生成 submission_id；详情见下方提交失败时的提示。
            </Typography.Paragraph>
          )}

          <div className="student-submit__flow-wrap">
            <Typography.Paragraph type="secondary" className="muted">状态链路（参考展示，真值在后端状态机）：</Typography.Paragraph>
            <ol className="state-flow student-submit__flow">
              {STATE_FLOW.map((step, index) => {
                const done = currentIndex >= 0 && index < currentIndex
                const current = index === currentIndex
                const classes = ['state-flow__step']
                if (done) classes.push('state-flow__step--done')
                if (current) classes.push('state-flow__step--current')
                return (
                  <li key={step} className={classes.join(' ')}>
                    {SUBMISSION_STATE_LABEL[step]}
                  </li>
                )
              })}
            </ol>
            {currentState ? (
              <p className="student-submit__current">
                当前状态：<StatusBadge state={currentState} />
                {currentIndex < 0 ? (
                  <span className="muted">（该状态为降级态/未在展示链路中）</span>
                ) : null}
              </p>
            ) : (
              <p className="muted student-submit__current">
                尚未选定草稿，因此没有可展示的当前状态。
              </p>
            )}
          </div>
        </Card>
      ) : null}

      <Card
        className="student-submit__section"
        style={{ marginBottom: 16 }}
        title={
          <Typography.Title level={5} className="student-submit__heading" style={{ margin: 0 }}>
            2. 作答内容（文本）
            <InfoTip title="作答文本说明">
              推荐在「我的作业」每道题下方拍照/选图上传作答（图片会保存并可用本机 OCR 识别文字）；
              本页用于直接粘贴/输入作答文本后提交。<strong>没有作答内容，AI 无法取证批改</strong>。
            </InfoTip>
          </Typography.Title>
        }
      >
        <label className="student-submit__field">
          <span>作答原文</span>
          <Input.TextArea
            rows={10}
            value={answerText}
            onChange={(event) => setAnswerText(event.target.value)}
            placeholder="把申论作答全文粘贴到这里（含标点）。字数与采分点要求以作业说明为准。"
          />
        </label>
        <Typography.Paragraph type="secondary" className="muted">
          当前 {answerText.length} 字
          {answerText.trim() ? '' : '（还没有内容，提交后将被判为无可批改内容）'}
        </Typography.Paragraph>
      </Card>

      <Card
        className="student-submit__section"
        style={{ marginBottom: 16 }}
        title={
          <Typography.Title level={5} className="student-submit__heading" style={{ margin: 0 }}>
            3. 选择作答图片（多页，选填）
            <InfoTip title="作答图片说明">
              这里的图片仅作本页预览，不会上传保存；要拍照上传作答图片，请到「我的作业」对应题目卡片下方使用
              「拍照上传 / 选图上传」。
            </InfoTip>
          </Typography.Title>
        }
      >
        <div className="student-submit__field">
          <span>页面图片（可多选）</span>
          <Upload
            multiple
            accept="image/*"
            showUploadList={false}
            beforeUpload={(file, fileList) => {
              // 一次多选时 beforeUpload 会按文件逐个回调；只在最后一条触发一次批量处理
              if (file === fileList[fileList.length - 1]) handleFiles(fileList)
              return false
            }}
          >
            <Button type="primary" icon={<UploadOutlined />}>选择作答图片（可多选）</Button>
          </Upload>
        </div>

        {localPages.length === 0 && draftPages.length === 0 ? (
          <EmptyState
            message="还没有选择图片"
            hint="支持一次选择多页图片，页面顺序即为上传顺序（page_no 最终以后端写入为准）。"
          />
        ) : null}

        {localPages.length > 0 ? (
          <>
            <Typography.Title level={5} className="student-submit__subheading">
              待加入草稿（{localPages.length}）
            </Typography.Title>
            <ul className="grid student-submit__previews">
              {localPages.map((page) => (
                <li key={page.key}>
                  <Card className="student-submit__preview" size="small">
                    <div className="student-submit__thumb">
                      {page.previewUrl ? (
                        <img
                          src={page.previewUrl}
                          alt={`预览 ${page.name}`}
                          style={{ display: 'block', width: '100%', height: 'auto' }}
                        />
                      ) : (
                        <Typography.Text type="secondary">本地预览不可用</Typography.Text>
                      )}
                    </div>
                    <p className="student-submit__file-name">{page.name}</p>
                    <Typography.Paragraph type="secondary" className="muted student-submit__file-meta">
                      {formatSize(page.size)}
                    </Typography.Paragraph>
                    <Button type="primary" onClick={() => joinDraft(page)}>
                      加入草稿
                    </Button>
                  </Card>
                </li>
              ))}
            </ul>
          </>
        ) : null}

        {draftPages.length > 0 ? (
          <>
            <Typography.Title level={5} className="student-submit__subheading">
              已加入草稿（{draftPages.length} 页，未上传）
            </Typography.Title>
            <ul className="grid student-submit__previews">
              {draftPages.map((page) => (
                <li key={page.key}>
                  <Card className="student-submit__preview" size="small">
                    <div className="student-submit__thumb">
                      {page.previewUrl ? (
                        <img
                          src={page.previewUrl}
                          alt={`草稿页 ${page.name}`}
                          style={{ display: 'block', width: '100%', height: 'auto' }}
                        />
                      ) : (
                        <Typography.Text type="secondary">本地预览不可用</Typography.Text>
                      )}
                    </div>
                    <p className="student-submit__file-name">{page.name}</p>
                    <Typography.Paragraph type="secondary" className="muted student-submit__file-meta">
                      草稿页 · 待上传
                    </Typography.Paragraph>
                    <Button onClick={() => removeDraftPage(page)}>
                      移出草稿
                    </Button>
                  </Card>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </Card>

      <Card
        className="student-submit__section"
        style={{ marginBottom: 16 }}
        title={
          <Typography.Title level={5} className="student-submit__heading" style={{ margin: 0 }}>
            3. 提交
          </Typography.Title>
        }
      >
        <Typography.Paragraph type="secondary" className="muted">
          提交仅把已有草稿迁移到「{SUBMISSION_STATE_LABEL[SUBMISSION_STATE.QUEUED_INITIAL]}」；
          是否放行由后端状态机裁决。
        </Typography.Paragraph>
        <div className="student-submit__actions row">
          <Button
            type="primary"
            onClick={handleSubmit}
            disabled={submitState.busy}
            loading={submitState.busy}
          >
            {submitState.busy ? '提交中…' : '提交草稿到待初批'}
          </Button>
          <Button
            onClick={() => onNavigate('#/student/reports')}
          >
            查看我的报告
          </Button>
        </div>
        {selectedDraft ? (
          <Typography.Paragraph type="secondary" className="muted student-submit__hint">
            将要迁移的草稿 ID：{idOf(selectedDraft)}
          </Typography.Paragraph>
        ) : null}
      </Card>

      {/* TODO（第 2 项 · 上传落库）：
        1) 用后端签发的上传凭证把 draftPages[].file 上传到对象存储；
        2) 由后端写 submission_pages（page_no / image_url / width / height / ocr_text）；
        3) 前端只提交「页序意图」，page_no 与宽高必须以后端写入结果为准，禁止前端编造；
        4) 上传成功后才能调用 transition(draft → queued_initial)，失败不得提前迁移状态。 */}
    </>
  )
}
