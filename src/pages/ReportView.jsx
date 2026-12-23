/**
 * 报告页（#/report/<id>）—— 角色不限。
 *
 * 只经 getSubmission 与 getReview 取数：
 * - 最终得分直接展示后端 final_score（按 assign 策略机械累加），本页不做任何加减分；
 * - 批注用 AnnotationStage 逐页做坐标叠加，不重绘原图；无 bbox 的扣分点明确标注无定位；
 * - 差异展示 AI 初批与老师终审的不同，并显示五类归因与「是否进规则候选池」；
 * - 底部回答两件事：分数从哪来（逐条规则取值明细）与由谁定的（AI 模型/时间、老师/时间）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Button, Card, Segmented, Space, Table, Tag, Typography } from 'antd'
import { LoginRequired } from '../components/AppShell.jsx'
import AnnotationStage, { buildAnnotations, normalizeBbox } from '../components/AnnotationStage.jsx'
import EmptyState from '../components/EmptyState.jsx'
import ErrorBanner from '../components/ErrorBanner.jsx'
import LoadingBlock from '../components/LoadingBlock.jsx'
import StatusBadge from '../components/StatusBadge.jsx'
import InfoTip from '../components/InfoTip.jsx'
import PaperReports from '../components/PaperReports.jsx'
import { getPaperReport, getReview, getSubmission } from '../lib/api.js'
import { loadPageImage } from '../features/imaging/pageImages.js'
import { buildPaperReports } from '../features/report/reportTemplate.js'
import { isPaperReportAnchor } from '../features/submission/paperSubmissionView.js'
import {
  normalizeReviewPages,
  pageImageUrl,
  pickReviewRules as pickRules,
  unwrapReview
} from '../features/review/reviewSnapshot.js'
import {
  DIFF_ATTRIBUTION_LABEL,
  FINDING_STATUS_LABEL,
  REVIEW_ACTION_LABEL,
  ROLES,
  canEnterCandidatePool
} from '../lib/constants.js'
import {
  readText,
  firstDefined,
  display,
  rawTime,
  formatTime,
  formatConfidence
} from '../features/report/reportViewPresentation.js'

export default function ReportView({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const submissionId = route && route.params && route.params.id ? String(route.params.id) : ''
  // 老师与管理员都可进入审核队列/工作台（与后端 review.get/save 允许的角色一致）
  const isTeacher = Boolean(me && (me.role === ROLES.TEACHER || me.role === ROLES.ADMIN))

  const [loading, setLoading] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState(null)
  const [reviewError, setReviewError] = useState(null)
  const [submission, setSubmission] = useState(null)
  const [pages, setPages] = useState([])
  // 整卷父提交/报告页的页面只带 has_image 元数据：逐页按 page.image 懒加载图片用于批注展示
  useEffect(() => {
    const missing = pages.filter((page) => {
      if (!page || pageImageUrl(page)) return false
      return Boolean(page._id || page.id || page.page_id)
    })
    if (!missing.length) return undefined
    let alive = true
    missing.forEach((page) => {
      const pageId = String(page._id || page.id || page.page_id)
      loadPageImage(pageId)
        .then((dataUrl) => {
          if (!alive || !dataUrl) return
          setPages((prev) =>
            prev.map((item) => {
              if (!item) return item
              const key = String(item._id || item.id || item.page_id || '')
              if (key !== pageId || pageImageUrl(item)) return item
              return Object.assign({}, item, { image_url: dataUrl })
            })
          )
        })
        .catch(() => {})
    })
    return () => {
      alive = false
    }
  }, [pages])
  const [reviewDoc, setReviewDoc] = useState(null)
  const [aiSnapshot, setAiSnapshot] = useState(null)
  const [teacherSnapshot, setTeacherSnapshot] = useState(null)
  // 标准化报告（能力诊断报告 / 批改分析报告）：由 report.paper.get 数据包 + 固定模板拼装
  // 整卷报告（scope=paper）与本题报告（scope=question）分别读取、独立生成
  const [paperReport, setPaperReport] = useState(null)
  const [questionReport, setQuestionReport] = useState(null)
  const [reportScope, setReportScope] = useState('paper')
  const [paperReportError, setPaperReportError] = useState(null)
  const initialScope = route && route.query && route.query.scope === 'question' ? 'question' : ''

  const load = useCallback(async () => {
    if (!signedIn) return
    setLoaded(false)
    if (!submissionId) {
      setLoadError({ code: 'BAD_ARGUMENT', message: '缺少提交 ID（#/report/<id>）。' })
      setLoading(false)
      setLoaded(true)
      return
    }

    setLoading(true)
    setLoadError(null)
    setReviewError(null)
    setPaperReport(null)
    setQuestionReport(null)
    setPaperReportError(null)

    let data = null
    try {
      data = await getSubmission(submissionId)
    } catch (error) {
      setLoadError(error)
      setLoading(false)
      setSubmission(null)
      setPages([])
      setReviewDoc(null)
      setLoaded(true)
      return
    }

    const sub = (data && data.submission) || data || null
    const pageList = data && Array.isArray(data.pages)
      ? data.pages
      : sub && Array.isArray(sub.pages)
        ? sub.pages
        : []
    setSubmission(sub)
    // 作答页图片字段兼容：学员端上传的 page.image_data 归一为 image_url
    setPages(normalizeReviewPages(pageList))
    setReviewDoc((data && data.review) || (sub && sub.review) || null)
    setLoaded(true)

    try {
      const reviewData = await getReview(submissionId)
      // review.get 可能返回 { review: {...} } 包装；顶层与包装字段都兼容
      const doc = unwrapReview(reviewData)
      setAiSnapshot(doc && (doc.ai_snapshot || doc.ai) ? doc.ai_snapshot || doc.ai : null)
      setTeacherSnapshot(doc && (doc.teacher_snapshot || doc.teacher) ? doc.teacher_snapshot || doc.teacher : null)
    } catch (error) {
      setAiSnapshot(null)
      setTeacherSnapshot(null)
      setReviewError(error)
    }

    // 标准化报告数据包：整卷（各题提交与老师确认快照）与单题（仅当前提交题目）分别读取；
    // 任一读取失败都不影响另一份与基础报告展示
    const paperAnchor = isPaperReportAnchor(sub, null)
    let paperBuilt = null
    let questionBuilt = null
    let reportError = null
    try {
      paperBuilt = buildPaperReports(await getPaperReport(submissionId))
      setPaperReport(paperBuilt)
    } catch (error) {
      reportError = error
    }
    if (paperAnchor) {
      // 整份提交（整卷上传按题切分）：批阅与报告都按整份试卷维度，只有整卷报告
      setQuestionReport(null)
      setReportScope('paper')
    } else {
      try {
        questionBuilt = buildPaperReports(
          await getPaperReport(submissionId, { scope: 'question' })
        )
        setQuestionReport(questionBuilt)
      } catch (error) {
        if (!reportError) reportError = error
      }
      if (!paperBuilt && !questionBuilt) setPaperReportError(reportError)
      // 默认展示：显式要求单题则单题；否则整卷已确认优先；整卷未就绪时优先展示本题报告（含「待本题确认」提示）
      if (initialScope === 'question' && questionBuilt) setReportScope('question')
      else if (paperBuilt && paperBuilt.ready) setReportScope('paper')
      else if (questionBuilt) setReportScope('question')
      else setReportScope('paper')
    }

    setLoading(false)
  }, [signedIn, submissionId, initialScope])

  useEffect(() => {
    if (!signedIn) return
    load()
  }, [signedIn, load])

  const aiRules = useMemo(() => pickRules(aiSnapshot), [aiSnapshot])
  const teacherRules = useMemo(() => pickRules(teacherSnapshot), [teacherSnapshot])

  const finalRules = useMemo(() => {
    if (teacherRules.length > 0) return teacherRules
    if (aiRules.length > 0) return aiRules
    const fromReview = pickRules(reviewDoc)
    if (fromReview.length > 0) return fromReview
    return pickRules(submission)
  }, [teacherRules, aiRules, reviewDoc, submission])

  const finalScore = firstDefined([
    submission && submission.final_score,
    reviewDoc && reviewDoc.final_score,
    teacherSnapshot && teacherSnapshot.final_score,
    teacherSnapshot && teacherSnapshot.total_score
  ])
  const maxScore = firstDefined([
    submission && submission.max_score,
    reviewDoc && reviewDoc.max_score,
    teacherSnapshot && teacherSnapshot.max_score
  ])
  const stateValue = submission && (submission.state || submission.status)
  // 整份提交（整卷上传后按题切分）：报告维度只有整卷，不提供单题报告切换
  const paperAnchor = isPaperReportAnchor(submission, null)
  const paperReportScore = paperAnchor
    ? firstDefined([
        paperReport && paperReport.summary && paperReport.summary.totalScore,
        paperReport && paperReport.meta && paperReport.meta.totalScore
      ])
    : null
  const paperReportMax = paperAnchor
    ? firstDefined([
        paperReport && paperReport.summary && paperReport.summary.totalMax,
        paperReport && paperReport.meta && paperReport.meta.totalMax
      ])
    : null

  const annotations = useMemo(() => buildAnnotations(finalRules), [finalRules])
  const unlocatedRules = useMemo(
    () => finalRules.filter((rule) => rule && rule.code && !normalizeBbox(rule && rule.bbox)),
    [finalRules]
  )

  const diffRows = useMemo(() => {
    if (teacherRules.length === 0) return []
    const map = new Map()
    aiRules.forEach((rule) => {
      if (!rule || !rule.code) return
      map.set(String(rule.code), { code: String(rule.code), ai: rule, teacher: null })
    })
    teacherRules.forEach((rule) => {
      if (!rule || !rule.code) return
      const code = String(rule.code)
      const row = map.get(code) || { code, ai: null, teacher: null }
      row.teacher = rule
      map.set(code, row)
    })

    const rows = []
    map.forEach((row) => {
      const ai = row.ai
      const teacher = row.teacher
      const fields = []
      if (!ai && teacher) fields.push('老师新增规则')
      if (ai && !teacher) fields.push('老师移除规则')
      if (ai && teacher) {
        if (String(ai.status) !== String(teacher.status)) fields.push('取证状态')
        if (String(display(ai.score)) !== String(display(teacher.score))) fields.push('分值')
        if (String(ai.reason || '') !== String(teacher.reason || '')) fields.push('理由')
      }
      if (fields.length > 0) rows.push({ ...row, fields })
    })
    return rows
  }, [aiRules, teacherRules])

  // 首帧在 effect 触发前 loaded 仍为 false，用 busy 保证不会短暂渲染空报告。
  const busy = loading || (signedIn && Boolean(submissionId) && !loaded)

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后查看批改报告" />
  }

  if (busy) {
    return <LoadingBlock message="正在加载报告…" />
  }

  if (loadError) {
    return (
      <>
        <ErrorBanner error={loadError} title="报告加载失败" onRetry={load} />
        <div className="row">
          <Button
            onClick={() => onNavigate(isTeacher ? '#/teacher/queue' : '#/student/reports')}
          >
            返回列表
          </Button>
        </div>
      </>
    )
  }

  if (!submissionId) {
    return (
      <EmptyState
        message="缺少提交 ID"
        hint="报告地址形如 #/report/<submission_id>。"
        actionLabel="返回我的报告"
        onAction={() => onNavigate('#/student/reports')}
      />
    )
  }

  return (
    <>
      {reviewError ? (
        <ErrorBanner
          error={reviewError}
          title="快照加载失败（差异与署名可能不完整）"
          onRetry={load}
        />
      ) : null}

      <Card className="report-view__summary" style={{ marginBottom: 16 }}>
        <div className="report-view__summary-head row">
          <div>
            <Typography.Title level={4} className="report-view__title">
              {readText(submission, ['assignment_title', 'title', 'assignment_name', 'paper_title']) || '未命名作业'}
            </Typography.Title>
            <Typography.Paragraph type="secondary" className="muted report-view__meta">
              提交 ID：<span className="report-view__mono">{submissionId}</span>
              <span className="report-view__dot">·</span>
              <StatusBadge state={stateValue} />
              {paperAnchor ? (
                <>
                  <span className="report-view__dot">·</span>
                  <Tag color="purple">整份提交 · 整卷报告</Tag>
                </>
              ) : null}
            </Typography.Paragraph>
          </div>
          <div className="report-view__score">
            <span className="report-view__score-value">
              {display(paperReportScore !== null ? paperReportScore : finalScore)}
            </span>
            <span className="report-view__score-max">
              / {display(paperReportMax !== null ? paperReportMax : maxScore)}
            </span>
          </div>
        </div>
        <Typography.Paragraph type="secondary" className="muted report-view__note">
          分数值由后端按 assign 策略机械累加；本页只展示，不做任何加减分计算。
        </Typography.Paragraph>
        <Button
          onClick={() => onNavigate(isTeacher ? '#/teacher/queue' : '#/student/reports')}
        >
          返回列表
        </Button>
      </Card>

      {paperReportError ? (
        <ErrorBanner
          error={paperReportError}
          title="标准化批改报告加载失败"
          onRetry={load}
        />
      ) : null}

      <Space wrap style={{ marginBottom: 12 }}>
        <Segmented
          value={reportScope}
          onChange={(value) => setReportScope(value)}
          options={
            paperAnchor
              ? [
                  {
                    label: `整卷报告${paperReport && paperReport.ready ? '' : '（待整卷各题确认）'}`,
                    value: 'paper'
                  }
                ]
              : [
                  {
                    label: `整卷报告${paperReport && paperReport.ready ? '' : '（待整卷确认）'}`,
                    value: 'paper'
                  },
                  {
                    label: `${questionReport && questionReport.ability && questionReport.ability.questions && questionReport.ability.questions[0] ? questionReport.ability.questions[0].noLabel : '本题'}报告${questionReport && questionReport.ready ? '' : '（待本题确认）'}`,
                    value: 'question'
                  }
                ]
          }
        />
        <Typography.Text type="secondary">
          {paperAnchor
            ? '整份提交（整卷上传并按题切分）：全部题目完成老师终审后生成整卷报告（能力诊断报告 + 批改分析报告）。'
            : '单题报告只读取本题老师确认结果；整卷报告需整卷各题均已完成老师确认。'}
        </Typography.Text>
      </Space>

      <PaperReports
        report={reportScope === 'question' ? questionReport : paperReport}
        error={null}
        scope={reportScope}
      />

      <Card title="逐条规则" className="report-view__rules" style={{ marginBottom: 16 }}>
        {finalRules.length === 0 ? (
          <EmptyState message="没有规则结果" hint="后端未返回规则明细，报告无法逐条展示。" />
        ) : (
          <Table
            className="report-view__rules-table"
            size="small"
            pagination={false}
            scroll={{ x: 'max-content' }}
            rowKey={(rule, index) => (rule && rule.code ? String(rule.code) : `rule-${index}`)}
            dataSource={finalRules}
            columns={[
              {
                title: 'code',
                key: 'code',
                render: (_, rule, index) => {
                  const code = rule && rule.code ? String(rule.code) : `rule-${index}`
                  return <Typography.Text className="report-view__mono">{code}</Typography.Text>
                }
              },
              {
                title: 'criterion',
                key: 'criterion',
                render: (_, rule) =>
                  rule && rule.criterion ? rule.criterion : '（后端未返回 criterion）'
              },
              {
                title: '取证状态',
                key: 'status',
                render: (_, rule) => {
                  const statusKey = rule && typeof rule.status === 'string' ? rule.status : ''
                  return FINDING_STATUS_LABEL[statusKey] || statusKey || '—'
                }
              },
              {
                title: '分值',
                key: 'score',
                render: (_, rule) => display(rule && rule.score)
              },
              {
                title: '置信度',
                key: 'confidence',
                render: (_, rule) => formatConfidence(rule && rule.confidence)
              },
              {
                title: '老师动作',
                key: 'action',
                render: (_, rule) =>
                  rule && rule.action && REVIEW_ACTION_LABEL[rule.action]
                    ? REVIEW_ACTION_LABEL[rule.action]
                    : '—'
              }
            ]}
          />
        )}
      </Card>

      <Card
        title={
          <span>
            AI 初批 vs 老师终审
            <InfoTip title="候选池口径">
              只有归因为 A（规则缺失）/ B（规则歧义）的改动会进入规则候选池；C/D/E 只作为个案修正记录。
            </InfoTip>
          </span>
        }
        className="report-view__diff"
        style={{ marginBottom: 16 }}
      >
        {teacherRules.length === 0 ? (
          <EmptyState
            message="没有老师终审快照"
            hint="后端未返回 teacher_snapshot 时无法做差异对比；报告仍展示 AI 初批结果。"
          />
        ) : diffRows.length === 0 ? (
          <Typography.Paragraph type="secondary" className="muted">
            两份快照一致：老师未改动 AI 初批结果。
          </Typography.Paragraph>
        ) : (
          <Table
            className="report-view__diff-table"
            size="small"
            pagination={false}
            scroll={{ x: 'max-content' }}
            rowKey="code"
            dataSource={diffRows}
            columns={[
              {
                title: 'code',
                key: 'code',
                render: (_, row) => (
                  <Typography.Text className="report-view__mono">{row.code}</Typography.Text>
                )
              },
              {
                title: '差异字段',
                key: 'fields',
                render: (_, row) => row.fields.join('、')
              },
              {
                title: 'AI 初批',
                key: 'ai',
                render: (_, row) => {
                  const ai = row.ai
                  return (
                    <Typography.Text type="secondary">
                      {ai
                        ? `${FINDING_STATUS_LABEL[ai.status] || ai.status || '—'} / ${display(ai.score)} 分`
                        : '（AI 未返回该规则）'}
                    </Typography.Text>
                  )
                }
              },
              {
                title: '老师终审',
                key: 'teacher',
                render: (_, row) => {
                  const teacher = row.teacher
                  return teacher
                    ? `${FINDING_STATUS_LABEL[teacher.status] || teacher.status || '—'} / ${display(teacher.score)} 分`
                    : '（已被移除）'
                }
              },
              {
                title: '五类归因',
                key: 'attribution',
                render: (_, row) => {
                  const teacher = row.teacher
                  const attribution = (teacher && teacher.attribution) || ''
                  return attribution ? (
                    <Tag>{DIFF_ATTRIBUTION_LABEL[attribution] || attribution}</Tag>
                  ) : (
                    <Tag color="red">未返回归因</Tag>
                  )
                }
              },
              {
                title: '候选池',
                key: 'pool',
                render: (_, row) => {
                  const teacher = row.teacher
                  const attribution = (teacher && teacher.attribution) || ''
                  return attribution ? (
                    <Tag
                      className={
                        canEnterCandidatePool(attribution) ? 'report-view__pool' : undefined
                      }
                    >
                      {canEnterCandidatePool(attribution) ? 'A/B 进候选池' : 'C/D/E 不进候选池'}
                    </Tag>
                  ) : (
                    <Typography.Text type="secondary">—</Typography.Text>
                  )
                }
              }
            ]}
          />
        )}
      </Card>

      <Card
        title={
          <span>
            扣分点对应的原文批注
            <InfoTip title="批注层说明">
              批注层只做坐标叠加，不重绘原图；bbox 缺失的规则不画框，避免伪造位置。
            </InfoTip>
          </span>
        }
        className="report-view__annotations"
        style={{ marginBottom: 16 }}
      >
        {unlocatedRules.length > 0 ? (
          <Alert
            type="warning"
            showIcon
            role="note"
            style={{ marginBottom: 12 }}
            message={
              <span>
                无原文定位的规则（不渲染批注框）：
                {unlocatedRules.map((rule) => (
                  <Tag key={String(rule.code)} className="report-view__code">
                    {String(rule.code)}
                  </Tag>
                ))}
              </span>
            }
          />
        ) : null}
        {pages.length === 0 ? (
          <EmptyState message="未返回作答原图页" hint="pages 为空时无法展示原文批注。" />
        ) : (
          pages.map((page, index) => {
            const pageNo = page && page.page_no !== undefined
              ? page.page_no
              : page && page.pageNo !== undefined
                ? page.pageNo
                : '?'
            const imageUrl = pageImageUrl(page)
            const pageAnnotations = annotations.filter(
              (annotation) => Number(annotation.page_no) === Number(pageNo)
            )
            const pageKey = page && (page._id || page.id) ? String(page._id || page.id) : `page-${index}`
            return (
              <AnnotationStage
                key={pageKey}
                page={{
                  page_no: pageNo,
                  image_url: imageUrl,
                  width: page ? page.width : undefined,
                  height: page ? page.height : undefined
                }}
                annotations={pageAnnotations}
                activeRuleCode=""
                onAnnotationClick={null}
              />
            )
          })
        )}
      </Card>

      <Card title="这个分数从哪来" className="report-view__origin" style={{ marginBottom: 16 }}>
        {finalRules.length === 0 ? (
          <Typography.Paragraph type="secondary" className="muted">
            后端未返回规则明细，无法给出取值明细。
          </Typography.Paragraph>
        ) : (
          <Table
            className="report-view__origin-table"
            size="small"
            pagination={false}
            scroll={{ x: 'max-content' }}
            rowKey={(rule, index) => (rule && rule.code ? String(rule.code) : `rule-${index}`)}
            dataSource={finalRules}
            columns={[
              {
                title: '规则',
                key: 'code',
                render: (_, rule, index) => {
                  const code = rule && rule.code ? String(rule.code) : `rule-${index}`
                  return <Typography.Text className="report-view__mono">{code}</Typography.Text>
                }
              },
              {
                title: '判定',
                key: 'status',
                render: (_, rule) => {
                  const statusKey = rule && typeof rule.status === 'string' ? rule.status : ''
                  return FINDING_STATUS_LABEL[statusKey] || statusKey || '—'
                }
              },
              {
                title: '该条取值',
                key: 'score',
                render: (_, rule) => <>{display(rule && rule.score)} 分</>
              },
              {
                title: '说明',
                key: 'reason',
                render: (_, rule) => (
                  <Typography.Text type="secondary">
                    {rule && rule.action && REVIEW_ACTION_LABEL[rule.action]
                      ? `老师${REVIEW_ACTION_LABEL[rule.action]}`
                      : 'AI 初批原值'}
                  </Typography.Text>
                )
              }
            ]}
          />
        )}
        <Typography.Paragraph type="secondary" className="muted report-view__note">
          合计 {display(finalScore)} / {display(maxScore)} 为后端返回的 final_score；
          逐条分值由后端按 assign 策略机械累加，前端不重算、不四舍五入。
        </Typography.Paragraph>
      </Card>

      <Card title="由谁定的" className="report-view__who">
        <dl className="report-view__who-list">
          <dt>AI 初批模型</dt>
          <dd>
            {readText(aiSnapshot, ['model', 'model_name', 'engine', 'provider']) || '后端未返回'}
          </dd>
          <dt>AI 初批时间</dt>
          <dd>{formatTime(aiSnapshot && (aiSnapshot.created_at || aiSnapshot.saved_at || aiSnapshot.reviewed_at))}</dd>
          <dt>老师终审人</dt>
          <dd>
            {readText(teacherSnapshot, ['reviewer_name', 'reviewer', 'teacher_name']) || '后端未返回'}
          </dd>
          <dt>终审时间</dt>
          <dd>{formatTime(teacherSnapshot && (teacherSnapshot.reviewed_at || teacherSnapshot.saved_at))}</dd>
          <dt>当前状态</dt>
          <dd>
            <StatusBadge state={stateValue} />
          </dd>
        </dl>
      </Card>
    </>
  )
}
