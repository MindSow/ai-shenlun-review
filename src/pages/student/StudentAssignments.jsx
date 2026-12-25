/**
 * 学员 —— 我的作业列表（按试卷维度展示，Ant Design 卡片列表）。
 *
 * 为什么按试卷而不是逐题平铺：一套申论卷共享一份给定资料，题目按题号成套出现；
 * 数据量变大后逐题卡片无法分辨属于哪套卷。这里每张卡片对应一份试卷，
 * 点击「进入试卷」到 #/student/paper/<paper_id> 查看给定资料与按题号排列的各题。
 *
 * 数据只经 src/lib/api.js 的 listAssignments() 取得；未登录只展示登录引导，
 * 绝不在加载时自动跳转登录（登录必须由用户点击触发）。
 */
import { useCallback, useEffect, useState } from 'react'
import { Button, Card, Space, Tag, Typography } from 'antd'
import { FileTextOutlined, RightOutlined } from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import StudentFlowSteps from '../../components/StudentFlowSteps.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import { listAssignments, readStudentToken } from '../../lib/api.js'
import { groupStudentAssignments } from '../../lib/studentPaperView.js'

/** 后端可能返回数组或 { assignments | items | list }，这里只做形态归一，不造数据。 */
function pickList(data, keys) {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (let i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]]
    }
  }
  return []
}

export default function StudentAssignments({ route, me, onNavigate }) {
  // 学员没有平台员工身份，但持有自建 token 也必须能进入本页
  const signedIn = Boolean((me && me.signedIn) || readStudentToken())
  const [state, setState] = useState({ loading: false, error: null, items: [] })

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

  useEffect(() => {
    if (!signedIn) return
    load()
  }, [signedIn, load])

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后查看我的作业" />
  }

  const papers = groupStudentAssignments(state.items)

  return (
    <>
      <div className="page-head">
        <div className="page-head__main">
          <Typography.Title level={4} style={{ margin: 0 }}>
            我的作业
          </Typography.Title>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            按试卷查看作业；点击试卷进入给定资料与各题作答
          </Typography.Text>
        </div>
        <Space className="page-head__extra">
          <Button onClick={load} loading={state.loading}>
            刷新作业
          </Button>
          <Button type="primary" onClick={() => onNavigate('#/student/submit')}>
            上传作答
          </Button>
          <Button onClick={() => onNavigate('#/student/reports')}>
            我的报告
          </Button>
        </Space>
      </div>
      <StudentFlowSteps current={0} />

      {state.error ? (
        <ErrorBanner error={state.error} title="作业列表加载失败" onRetry={load} />
      ) : null}

      {state.loading ? <LoadingBlock message="正在加载作业…" /> : null}

      {!state.loading && !state.error && papers.length === 0 ? (
        <EmptyState
          message="暂无作业"
          hint="老师发布试卷后会出现在这里；进入试卷后可逐题拍照/选图上传作答。"
          actionLabel="刷新作业"
          onAction={load}
        />
      ) : null}

      {!state.loading && !state.error && papers.length > 0 ? (
        <Space direction="vertical" size={14} style={{ width: '100%' }}>
          {papers.map((paper) => (
            <Card
              key={paper.key}
              className="student-assignments__card student-papers__card"
              styles={{ body: { padding: 18 } }}
              title={
                <Space size={8} wrap>
                  <FileTextOutlined style={{ color: '#1677ff' }} />
                  <span>{paper.paperTitle}</span>
                  {!paper.paperId ? <Tag color="orange">未归入试卷</Tag> : null}
                </Space>
              }
              extra={
                <Space size={6} wrap>
                  <Tag>{paper.total} 题</Tag>
                  {paper.total > 0 && paper.submitted === paper.total ? (
                    <Tag color="green">已全部提交</Tag>
                  ) : paper.submitted > 0 ? (
                    <Tag color="blue">已提交 {paper.submitted} 题</Tag>
                  ) : paper.draft > 0 ? (
                    <Tag color="orange">有 {paper.draft} 题草稿未提交</Tag>
                  ) : (
                    <Tag>未提交</Tag>
                  )}
                </Space>
              }
            >
              <Space size={6} wrap style={{ marginBottom: 10 }}>
                <Typography.Text type="secondary">题号：</Typography.Text>
                {paper.questionLabels.length > 0 ? (
                  paper.questionLabels.map((label, idx) => <Tag key={`${label}-${idx}`}>{label}</Tag>)
                ) : (
                  <Tag>未编号</Tag>
                )}
              </Space>
              <div style={{ marginBottom: 12 }}>
                {paper.materialText ? (
                  <Tag color="blue">含给定资料</Tag>
                ) : (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    材料由老师线下提供（本题未在系统内附材料原文）。
                  </Typography.Text>
                )}
              </div>
              <Button
                type="primary"
                icon={<RightOutlined />}
                onClick={() => onNavigate('#/student/paper/' + encodeURIComponent(paper.key))}
              >
                进入试卷
              </Button>
            </Card>
          ))}
        </Space>
      ) : null}
    </>
  )
}
