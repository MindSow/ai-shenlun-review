/**
 * 学员 —— 试卷详情（#/student/paper/<paper_id 或 unfiled>）。
 *
 * 信息架构（v0.1.182 起）：我的作业按「试卷」列表 → 点击进入本页：
 * 1. 最上方展示整套试卷共享的给定资料（MaterialTabs）；
 * 2. 按题号顺序排列本卷各题（题干、要求、分值、字数上限）——学员端只查看题目，不显示逐题作答/切片；
 * 3. 整份提交面板（选择整卷图片先缓存在浏览器，点击「提交整卷」后才写库并由视觉模型处理）；
 * 4. 提交记录：该试卷的整卷提交记录列表（状态/时间/页数/得分），支持查看报告与删除。
 *
 * 数据只经 src/lib/api.js 的 listAssignments()/getPaperSubmissionView()/removePaperSubmission()；未登录只展示登录引导。
 */
import { useCallback, useEffect, useState } from 'react'
import { Alert, Button, Card, Popconfirm, Space, Tag, Typography } from 'antd'
import { ArrowLeftOutlined, DeleteOutlined, FileTextOutlined } from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import MaterialTabs from '../../components/MaterialTabs.jsx'
import StudentFlowSteps from '../../components/StudentFlowSteps.jsx'
import StudentPaperSubmit from './StudentPaperSubmit.jsx'
import { getPaperSubmissionView, listAssignments, readStudentToken, removePaperSubmission } from '../../lib/api.js'
import { QUESTION_TYPE_LABEL, SUBMISSION_STATE_LABEL, hasReport } from '../../lib/constants.js'
import {
  UNFILED_KEY,
  findStudentPaperGroup
} from '../../lib/studentPaperView.js'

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

function assignmentKeyOf(item, index) {
  if (!item) return `row-${index}`
  return String(item.assignment_id || item._id || item.id || `row-${index}`)
}

function formatDateTime(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  return date.toLocaleString('zh-CN', { hour12: false })
}

export default function StudentPaperDetail({ route, me, onNavigate }) {
  // 学员没有平台员工身份，但持有自建 token 也必须能进入本页
  const signedIn = Boolean((me && me.signedIn) || readStudentToken())
  const paperKey = route && route.params && route.params.id ? String(route.params.id) : ''
  const [state, setState] = useState({ loading: false, error: null, items: [] })
  // 整卷提交视图：提交记录 + 最新整卷提交（供提交面板识别历史草稿）
  const [paperView, setPaperView] = useState({ loading: false, error: null, data: null })
  const [recordAction, setRecordAction] = useState({ busyId: '', error: null })

  const load = useCallback(async () => {
    setState({ loading: true, error: null, items: [] })
    try {
      const data = await listAssignments()
      setState({
        loading: false,
        error: null,
        items: pickList(data, ['assignments', 'items', 'list', 'records'])
      })
    } catch (error) {
      setState({ loading: false, error, items: [] })
    }
  }, [])

  const loadPaperView = useCallback(async () => {
    if (!paperKey || paperKey === UNFILED_KEY) {
      setPaperView({ loading: false, error: null, data: null })
      return
    }
    setPaperView((prev) => ({ loading: true, error: null, data: prev.data }))
    try {
      const data = await getPaperSubmissionView(paperKey)
      setPaperView({ loading: false, error: null, data: data || null })
    } catch (error) {
      setPaperView({ loading: false, error, data: null })
    }
  }, [paperKey])

  useEffect(() => {
    if (!signedIn) return
    load()
    loadPaperView()
  }, [signedIn, load, loadPaperView, paperKey])

  async function handleRemoveRecord(record) {
    const submissionId = String((record && (record.submission_id || record.id)) || '')
    if (!submissionId || recordAction.busyId) return
    setRecordAction({ busyId: submissionId, error: null })
    try {
      await removePaperSubmission(submissionId)
      await loadPaperView()
      setRecordAction({ busyId: '', error: null })
    } catch (error) {
      setRecordAction({
        busyId: '',
        error: {
          code: (error && error.code) || 'PAPER_REMOVE_FAILED',
          message: (error && error.message) || '删除提交记录失败，请重试'
        }
      })
    }
  }

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后查看试卷" />
  }

  const group = findStudentPaperGroup(state.items, paperKey)
  const questions = group ? group.items : []
  // 给定资料：试卷共享（group.materialText 由作业补全）；历史题自带题级 material_text 时兜底
  const materialText = group
    ? group.materialText ||
      (questions.find((q) => q && typeof q.material_text === 'string' && q.material_text.trim()) || {})
        .material_text ||
      ''
    : ''
  const records =
    paperView.data && Array.isArray(paperView.data.records)
      ? paperView.data.records.filter((item) => item && item.submission_id)
      : []

  return (
    <>
      <div className="page-head">
        <div className="page-head__main">
          <Typography.Title level={4} style={{ margin: 0 }}>
            {group ? group.paperTitle : '试卷详情'}
          </Typography.Title>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            先阅读给定资料与题目；需要作答时上传整卷作答图片并提交（提交时自动检查清晰度），可在「提交记录」查看或删除。
          </Typography.Text>
        </div>
        <Space className="page-head__extra">
          <Button
            icon={<ArrowLeftOutlined />}
            onClick={() => onNavigate('#/student/assignments')}
          >
            返回我的作业
          </Button>
          <Button
            onClick={() => {
              load()
              loadPaperView()
            }}
          >
            刷新试卷
          </Button>
          {paperKey && paperKey !== UNFILED_KEY ? (
            <Button
              type="primary"
              onClick={() => onNavigate('#/student/paper/' + encodeURIComponent(paperKey) + '#submit')}
            >
              下一步：上传作答
            </Button>
          ) : null}
        </Space>
      </div>
      <StudentFlowSteps current={1} />

      {state.error ? (
        <ErrorBanner error={state.error} title="试卷加载失败" onRetry={load} />
      ) : null}

      {state.loading ? <LoadingBlock message="正在加载试卷…" /> : null}

      {!state.loading && !state.error && !group ? (
        <EmptyState
          message="未找到该试卷的作业"
          hint="可能老师已撤回发布或试卷未归入；请返回「我的作业」重新选择。"
          actionLabel="返回我的作业"
          onAction={() => onNavigate('#/student/assignments')}
        />
      ) : null}

      {!state.loading && !state.error && group ? (
        <Space direction="vertical" size={14} style={{ width: '100%' }}>
          <Card
            className="student-paper__material"
            title={
              <Space size={8} wrap>
                <FileTextOutlined style={{ color: '#1677ff' }} />
                <span>给定资料</span>
                <Tag>整套试卷共享</Tag>
              </Space>
            }
            extra={
              <Space size={6} wrap>
                <Tag>{group.total} 题</Tag>
              </Space>
            }
          >
            {materialText ? (
              <MaterialTabs text={materialText} />
            ) : (
              <Typography.Text type="secondary">
                材料由老师线下提供（本题未在系统内附材料原文）。
              </Typography.Text>
            )}
          </Card>

          {questions.map((item, index) => {
            const keyText = assignmentKeyOf(item, index)
            const questionNo = readText(item, ['question_no'])
            const title = readText(item, ['title', 'name', 'subject']) || '未命名题目'
            const stem = readText(item, ['stem', 'question_stem', 'prompt'])
            const wordLimit = item && item.word_limit ? Number(item.word_limit) : 0
            const requirements = Array.isArray(item && item.requirements)
              ? item.requirements.filter(Boolean)
              : []
            const qType = readText(item, ['question_type'])
            const qTypeLabel = QUESTION_TYPE_LABEL[qType] || qType

            return (
              <Card
                key={keyText}
                className="student-paper__question"
                title={
                  <Space size={8} wrap>
                    <span className="student-paper__no">
                      {questionNo || `第 ${index + 1} 题`}
                    </span>
                    <span>{title}</span>
                  </Space>
                }
                extra={
                  <Space size={6} wrap>
                    {qTypeLabel ? <Tag color="blue">{qTypeLabel}</Tag> : null}
                    {item && item.total_score ? <Tag>{item.total_score} 分</Tag> : null}
                    {wordLimit ? <Tag>≤{wordLimit} 字</Tag> : null}
                  </Space>
                }
              >
                {stem ? (
                  <div className="student-paper__stem">
                    <div className="student-assignments__label">题目</div>
                    <Typography.Paragraph style={{ marginBottom: 0, whiteSpace: 'pre-wrap', fontSize: 15 }}>
                      {stem}
                    </Typography.Paragraph>
                  </div>
                ) : (
                  <Typography.Paragraph type="secondary">
                    这道题没有录入题干，请联系老师补充。缺题干时无法确定作答要求。
                  </Typography.Paragraph>
                )}

                {requirements.length > 0 ? (
                  <div className="student-paper__req" style={{ marginTop: 12 }}>
                    <div className="student-assignments__label">要求</div>
                    <ul style={{ margin: 0, paddingLeft: 20 }}>
                      {requirements.map((line, i) => (
                        <li key={`req-${i}`}>{line}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </Card>
            )
          })}

          {paperKey && paperKey !== UNFILED_KEY ? (
            <StudentPaperSubmit
              paperKey={paperKey}
              paperTitle={group.paperTitle}
              fallbackQuestions={questions}
              view={paperView.data}
              loading={paperView.loading}
              error={paperView.error}
              onReload={loadPaperView}
              onNavigate={onNavigate}
            />
          ) : null}

          {paperKey && paperKey !== UNFILED_KEY ? (
            <Card
              className="student-paper__records"
              title={
                <Space size={8} wrap>
                  <span>提交记录</span>
                  <Tag>{records.length} 条</Tag>
                </Space>
              }
              extra={
                <Button size="small" onClick={loadPaperView} loading={paperView.loading}>
                  刷新记录
                </Button>
              }
            >
              {recordAction.error ? (
                <Alert
                  type="error"
                  showIcon
                  style={{ marginBottom: 10 }}
                  message={recordAction.error.message}
                  description={recordAction.error.code ? `错误码：${recordAction.error.code}` : undefined}
                  closable
                  onClose={() => setRecordAction({ busyId: '', error: null })}
                />
              ) : null}
              {paperView.loading && !paperView.data ? (
                <LoadingBlock message="正在读取提交记录…" />
              ) : paperView.error && !paperView.data ? (
                <ErrorBanner error={paperView.error} title="提交记录加载失败" onRetry={loadPaperView} />
              ) : records.length === 0 ? (
                <Typography.Text type="secondary">
                  还没有提交记录。选择整卷作答图片并点击「提交整卷」后，会在这里显示。
                </Typography.Text>
              ) : (
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  {records.map((record) => {
                    const stateValue = String(record.state || 'draft')
                    const reportAvailable = hasReport(stateValue)
                    const timeText = formatDateTime(record.submitted_at || record.created_at || record.updated_at)
                    const scoreText =
                      record.final_score !== null && record.final_score !== undefined && record.final_score !== ''
                        ? `${record.final_score}${record.final_max_score !== null && record.final_max_score !== undefined ? ' / ' + record.final_max_score : ''} 分`
                        : ''
                    const canDelete = record.can_delete !== false
                    return (
                      <div
                        key={record.submission_id}
                        style={{
                          border: '1px solid #f0f0f0',
                          borderRadius: 8,
                          padding: '10px 12px',
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: 8,
                          alignItems: 'center',
                          justifyContent: 'space-between'
                        }}
                      >
                        <Space size={6} wrap>
                          <Tag color={reportAvailable ? 'green' : 'blue'}>
                            {SUBMISSION_STATE_LABEL[stateValue] || stateValue}
                          </Tag>
                          <Typography.Text>{timeText || '时间未知'}</Typography.Text>
                          <Typography.Text type="secondary">
                            {Number(record.page_count) || 0} 页 · {Number(record.question_count) || 0} 题
                          </Typography.Text>
                          {scoreText ? <Tag color="green">{scoreText}</Tag> : null}
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            记录 ID：{record.submission_id}
                          </Typography.Text>
                        </Space>
                        <Space size={6} wrap>
                          {reportAvailable ? (
                            <Button
                              size="small"
                              type="primary"
                              onClick={() => onNavigate(`#/report/${record.submission_id}`)}
                            >
                              查看报告
                            </Button>
                          ) : null}
                          {canDelete ? (
                            <Popconfirm
                              title="删除这条提交记录？"
                              description="会一并删除该次提交的图片与各题切片，删除后不可恢复。"
                              okText="确认删除"
                              cancelText="取消"
                              onConfirm={() => handleRemoveRecord(record)}
                            >
                              <Button
                                size="small"
                                danger
                                icon={<DeleteOutlined />}
                                loading={recordAction.busyId === record.submission_id}
                                disabled={Boolean(recordAction.busyId)}
                              >
                                删除
                              </Button>
                            </Popconfirm>
                          ) : (
                            <Tag>已终审/出报告，不可删除</Tag>
                          )}
                        </Space>
                      </div>
                    )
                  })}
                </Space>
              )}
            </Card>
          ) : null}

        </Space>
      ) : null}
    </>
  )
}
