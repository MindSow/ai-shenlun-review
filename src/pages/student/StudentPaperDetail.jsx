/**
 * 学员 —— 试卷详情（#/student/paper/<paper_id 或 unfiled>）。
 *
 * 信息架构：我的作业按「试卷」列表 → 点击进入本页：
 * 1. 最上方先展示整套试卷共享的给定资料（MaterialTabs）；
 * 2. 下方按题号顺序排列本卷各题（题干、要求、分值、字数上限），每题内嵌作答上传区。
 *
 * 数据只经 src/lib/api.js 的 listAssignments()；未登录只展示登录引导。
 */
import { useCallback, useEffect, useState } from 'react'
import { Button, Card, Space, Tag, Typography } from 'antd'
import { ArrowLeftOutlined, FileTextOutlined } from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import MaterialTabs from '../../components/MaterialTabs.jsx'
import StudentAnswerBox from './StudentAnswerBox.jsx'
import StudentPaperSubmit from './StudentPaperSubmit.jsx'
import StudentPaperSlice from './StudentPaperSlice.jsx'
import { getPaperSubmissionView, listAssignments, readStudentToken } from '../../lib/api.js'
import { QUESTION_TYPE_LABEL } from '../../lib/constants.js'
import {
  UNFILED_KEY,
  findStudentPaperGroup,
  submissionStateOf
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

export default function StudentPaperDetail({ route, me, onNavigate }) {
  // 学员没有平台员工身份，但持有自建 token 也必须能进入本页
  const signedIn = Boolean((me && me.signedIn) || readStudentToken())
  const paperKey = route && route.params && route.params.id ? String(route.params.id) : ''
  const [state, setState] = useState({ loading: false, error: null, items: [] })
  // 卡片内上传/提交后即时更新该题状态（不改写后端返回，只覆盖展示）
  const [submissionOverrides, setSubmissionOverrides] = useState({})
  // 整卷提交视图：父提交（整份提交草稿/已提交）+ 各题切分子提交与图片
  const [paperView, setPaperView] = useState({ loading: false, error: null, data: null })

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
    setSubmissionOverrides({})
    load()
    loadPaperView()
  }, [signedIn, load, loadPaperView, paperKey])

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
  // 整卷提交按题切分后：各题子提交与本题切片图片，加载到对应题目卡片内（待老师逐题 OCR 转写）
  const paperChildren = paperView.data && Array.isArray(paperView.data.children) ? paperView.data.children : []
  const paperChildByQuestion = {}
  paperChildren.forEach((child) => {
    const qid = child ? String(child.question_id || '') : ''
    if (qid && !paperChildByQuestion[qid]) paperChildByQuestion[qid] = child
  })

  return (
    <>
      <div className="page-head">
        <div className="page-head__main">
          <Typography.Title level={4} style={{ margin: 0 }}>
            {group ? group.paperTitle : '试卷详情'}
          </Typography.Title>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            先阅读给定资料；可整份提交（只上传整卷图片，方向/题目归属/切分由系统自动处理），也可逐题提交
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
        </Space>
      </div>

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
                <Tag color={group.submitted === group.total && group.total > 0 ? 'green' : 'blue'}>
                  已提交 {group.submitted} / {group.total}
                </Tag>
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

          {questions.map((item, index) => {
            const keyText = assignmentKeyOf(item, index)
            const override = submissionOverrides[keyText] || null
            const questionId = String(item.question_id || item.id || item._id || '')
            const paperChild = paperChildByQuestion[questionId] || null
            const stateValue =
              (paperChild && String(paperChild.state || '')) ||
              (override && override.state) ||
              submissionStateOf(item)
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
                    {stateValue ? <StatusBadge state={stateValue} /> : <Tag>未提交</Tag>}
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

                {paperChild ? (
                  <StudentPaperSlice child={paperChild} />
                ) : (
                  <StudentAnswerBox
                    item={item}
                    onSubmissionChange={(patch) =>
                      setSubmissionOverrides((prev) =>
                        Object.assign({}, prev, {
                          [keyText]: Object.assign({}, prev[keyText] || {}, patch)
                        })
                      )
                    }
                  />
                )}
                {paperChild && paperView.data && String((paperView.data.parent || {}).state || '') === 'draft' ? (
                  <Typography.Paragraph type="secondary" style={{ margin: '10px 0 0', fontSize: 12 }}>
                    本题图片来自整卷切分草稿；上传完整卷图片后，请在页面上方「整份提交」里保存切分并提交整卷。
                  </Typography.Paragraph>
                ) : null}
              </Card>
            )
          })}
        </Space>
      ) : null}
    </>
  )
}
