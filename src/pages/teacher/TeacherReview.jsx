/**
 * 老师 —— 审核工作台（3 分钟/份 KPI）。
 *
 * 铁律依据：
 * - 模型不算分：AI 只交出「规则 + 取证状态」，分值由后端按 assign 策略机械累加；
 *   老师改的是规则判定与分值，总分永远由后端算，本页不做任何加减分。
 * - 批注坐标叠加、不重绘原图：AnnotationStage 只按 bbox 叠加，缺 bbox 明确提示无定位。
 * - 差异五类归因：老师改动只要与 AI 初批不同，必须选归因；未选不允许提交。
 *   只有 A / B 会进规则候选池（canEnterCandidatePool），界面必须能看出来。
 * - 状态机后端裁决：saveReview 与 transition 是两步，各自 try/catch，分别如实展示，
 *   transition 失败时明确提示「审核已存为草稿但状态未迁移」，绝不吞掉。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Button, Card, Input, Select, Tag, Tooltip, Typography } from 'antd'
import { CheckOutlined, InfoCircleOutlined } from '@ant-design/icons'
import { LoginRequired } from '../../components/AppShell.jsx'
import AnnotationStage, {
  buildAnnotations,
  normalizeBbox
} from '../../components/AnnotationStage.jsx'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import LoadingBlock from '../../components/LoadingBlock.jsx'
import StatusBadge from '../../components/StatusBadge.jsx'
import InfoTip from '../../components/InfoTip.jsx'
import { getReview, getSubmission, saveReview, transition } from '../../lib/api.js'
import { loadPageImage } from '../../features/imaging/pageImages.js'
import {
  normalizeReviewPages,
  pageImageUrl,
  pickReviewRules,
  unwrapReview
} from '../../features/review/reviewSnapshot.js'
import {
  DIFF_ATTRIBUTION,
  DIFF_ATTRIBUTION_LABEL,
  FINDING_STATUS_LABEL,
  REVIEW_ACTION,
  REVIEW_ACTION_LABEL,
  REVIEW_KPI_SECONDS,
  SUBMISSION_STATE,
  canEnterCandidatePool
} from '../../lib/constants.js'
import {
  applyRuleActionPatch,
  reviseScoreHint,
  ruleActionFeedback,
  ruleActionView,
  ruleCriterionTooltip,
  rulePoints,
  ruleReasonTooltip
} from '../../features/review/teacherReview.js'
import {
  displayScore,
  pickNumber,
  readText,
  rawTime,
  formatTime,
  pad2,
  isRuleChanged
} from '../../features/review/teacherReviewPresentation.js'

const ACTION_ORDER = [
  REVIEW_ACTION.ACCEPT,
  REVIEW_ACTION.CORRECT,
  REVIEW_ACTION.REASON_ONLY,
  REVIEW_ACTION.REMOVE
]

const ATTRIBUTION_ORDER = [
  DIFF_ATTRIBUTION.A_RULE_MISSING,
  DIFF_ATTRIBUTION.B_RULE_AMBIGUOUS,
  DIFF_ATTRIBUTION.C_EVIDENCE_ERROR,
  DIFF_ATTRIBUTION.D_LOCATION_ERROR,
  DIFF_ATTRIBUTION.E_CASE_EXCEPTION
]

const EMPTY_EDIT = Object.freeze({
  action: REVIEW_ACTION.ACCEPT,
  reason: '',
  score: '',
  attribution: '',
  // 「认可」是默认动作，未点击前不算已确认；点击后必须给出明确反馈（按钮变为已认可）
  confirmed: false
})

const NEEDS_REASON = [REVIEW_ACTION.CORRECT, REVIEW_ACTION.REASON_ONLY]
const NEEDS_SCORE = [REVIEW_ACTION.CORRECT]

// 字段块布局（类名仍留给主程在 styles.css 里统一覆盖）
const FIELD_STYLE = { display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 }
// 两栏：左侧提交概览（保留原位） / 右侧上方原文批注、下方老师修改（规则操作、打分与提交）
const LAYOUT_STYLE = {
  gridTemplateColumns: 'minmax(230px, 270px) minmax(0, 1fr)'
}

export default function TeacherReview({ route, me, onNavigate }) {
  const signedIn = Boolean(me && me.signedIn)
  const submissionId = route && route.params && route.params.id ? String(route.params.id) : ''

  const [loading, setLoading] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState(null)
  const [submission, setSubmission] = useState(null)
  const [pages, setPages] = useState([])
  // 整卷切分子提交的页面只下发元数据（has_image），按页懒加载原图供批注叠加显示
  useEffect(() => {
    const missing = pages.filter((page) => page && !pageImageUrl(page) && (page._id || page.id || page.page_id))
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
  const [snapshots, setSnapshots] = useState({ ai: null, teacher: null })
  const [reviewError, setReviewError] = useState(null)

  const [edits, setEdits] = useState({})
  const [newRules, setNewRules] = useState([])
  const [selectedCode, setSelectedCode] = useState('')
  const [elapsed, setElapsed] = useState(0)

  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState(null)
  const [saveError, setSaveError] = useState(null)
  const [saveOk, setSaveOk] = useState(false)
  const [transitionError, setTransitionError] = useState(null)
  const [transitionOk, setTransitionOk] = useState(false)

  const load = useCallback(async () => {
    if (!signedIn) return
    setLoaded(false)
    if (!submissionId) {
      setLoadError({
        code: 'BAD_ARGUMENT',
        message: '缺少提交 ID（route.params.id），无法加载审核工作台。'
      })
      setLoading(false)
      setLoaded(true)
      return
    }

    setLoading(true)
    setLoadError(null)
    setReviewError(null)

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
    // 作答页图片字段兼容：学员端上传的 page.image_data 归一为 image_url（不重绘原图）
    setPages(normalizeReviewPages(pageList))
    setReviewDoc((data && data.review) || (sub && sub.review) || null)
    setLoading(false)
    setLoaded(true)

    // review.get 单独失败：不影响原图浏览，但必须显示错误，且禁止无基线保存。
    try {
      const reviewData = await getReview(submissionId)
      // review.get 可能返回 { review: {...} } 包装，先归一；顶层字段与 review 包装都兼容
      const doc = unwrapReview(reviewData)
      const ai = doc && (doc.ai_snapshot || doc.ai) ? doc.ai_snapshot || doc.ai : null
      const teacherSnapshot = doc && (doc.teacher_snapshot || doc.teacher) ? doc.teacher_snapshot || doc.teacher : null
      setSnapshots({ ai, teacher: teacherSnapshot })

      // 已存在的老师快照 → 回填为编辑草稿（含归因），便于继续上次未完成的审核。
      const aiList = pickReviewRules(ai)
      const teacherList = pickReviewRules(teacherSnapshot)
      const aiCodes = aiList
        .map((rule) => (rule && rule.code ? String(rule.code) : ''))
        .filter(Boolean)
      const seed = {}
      teacherList.forEach((rule) => {
        if (!rule || !rule.code) return
        const code = String(rule.code)
        if (aiCodes.indexOf(code) < 0) return
        seed[code] = {
          action: rule.action || REVIEW_ACTION.ACCEPT,
          reason: rule.reason || '',
          score: rule.score === undefined || rule.score === null ? '' : String(rule.score),
          attribution: rule.attribution || '',
          confirmed: true
        }
      })
      setEdits(seed)

      const extras = teacherList.filter(
        (rule) => rule && rule.code && aiCodes.indexOf(String(rule.code)) < 0
      )
      setNewRules(
        extras.map((rule, index) => ({
          key: `seed-${index}-${String(rule.code)}`,
          code: String(rule.code),
          criterion: rule.criterion || '',
          reason: rule.reason || '',
          score: rule.score === undefined || rule.score === null ? '' : String(rule.score),
          attribution: rule.attribution || ''
        }))
      )
    } catch (error) {
      setSnapshots({ ai: null, teacher: null })
      setReviewError(error)
    }
  }, [signedIn, submissionId])

  useEffect(() => {
    if (!signedIn) return
    load()
  }, [signedIn, load])

  // 顶部常驻计时器：从进入页面开始计时，超过 KPI 变色提醒，仅提示不阻断。
  useEffect(() => {
    setElapsed(0)
    if (!signedIn) return undefined
    const startedAt = Date.now()
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [signedIn, submissionId])

  const aiRules = useMemo(() => {
    const fromSnapshot = pickReviewRules(snapshots.ai)
    if (fromSnapshot.length > 0) return fromSnapshot
    const fromReview = pickReviewRules(reviewDoc)
    if (fromReview.length > 0) return fromReview
    return pickReviewRules(submission)
  }, [snapshots.ai, reviewDoc, submission])

  const finalScore =
    pickNumber(reviewDoc || submission, ['final_score', 'total_score', 'score']) !== null
      ? pickNumber(reviewDoc || submission, ['final_score', 'total_score', 'score'])
      : pickNumber(snapshots.ai, ['ai_total_score'])
  const maxScore =
    pickNumber(reviewDoc || submission, ['max_score', 'full_score', 'total_max_score']) !== null
      ? pickNumber(reviewDoc || submission, ['max_score', 'full_score', 'total_max_score'])
      : pickNumber(snapshots.ai, ['max_score'])

  const annotations = useMemo(() => buildAnnotations(aiRules), [aiRules])
  const selectedRule = useMemo(
    () => aiRules.find((rule) => rule && String(rule.code) === selectedCode) || null,
    [aiRules, selectedCode]
  )
  const selectedHasBbox = Boolean(selectedRule && normalizeBbox(selectedRule.bbox))
  const activeRuleCode = selectedHasBbox ? selectedCode : ''

  const changedCount = aiRules.filter((rule) => {
    if (!rule || !rule.code) return false
    return isRuleChanged(rule, edits[String(rule.code)])
  }).length

  const setEdit = useCallback((code, patch) => {
    setEdits((prev) => {
      const base = prev[code] || EMPTY_EDIT
      return { ...prev, [code]: { ...base, ...patch } }
    })
  }, [])

  /**
   * 规则动作按钮：认可 = 确认按 AI 判定计分（记录 confirmed 并高亮为「已认可」）；
   * 其它动作切换为对应编辑态。点「认可」时清空此前临时输入，回到与 AI 初批一致的基线。
   */
  const handleRuleAction = useCallback((code, option) => {
    if (!code) return
    setSelectedCode(code)
    setEdits((prev) => {
      const base = prev[code] || EMPTY_EDIT
      return { ...prev, [code]: applyRuleActionPatch(base, option) }
    })
  }, [])

  // 键盘快捷：A = 认可，R = 移除；焦点在输入框内不生效。
  useEffect(() => {
    function handleKeyDown(event) {
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target
      const tag = target && target.tagName ? String(target.tagName).toUpperCase() : ''
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (target && target.isContentEditable) return
      const key = String(event.key || '').toLowerCase()
      if (key !== 'a' && key !== 'r') return
      if (!selectedCode) return
      const known = aiRules.some((rule) => rule && String(rule.code) === selectedCode)
      if (!known) return
      event.preventDefault()
      handleRuleAction(selectedCode, key === 'a' ? REVIEW_ACTION.ACCEPT : REVIEW_ACTION.REMOVE)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [selectedCode, aiRules, handleRuleAction])

  function buildTeacherRules() {
    return aiRules.map((rule, index) => {
      const code = rule && rule.code ? String(rule.code) : `rule-${index}`
      const edit = edits[code]
      const action = (edit && edit.action) || REVIEW_ACTION.ACCEPT
      const useEditedScore = Boolean(
        edit &&
          edit.score !== '' &&
          edit.score !== undefined &&
          edit.score !== null &&
          Number.isFinite(Number(edit.score))
      )
      return {
        code,
        criterion: (rule && rule.criterion) || '',
        // 后端原始定位信息原样透传，报告页继续用它做坐标叠加（不重算、不猜测）。
        bbox: (rule && rule.bbox) || null,
        page_no: rule && rule.page_no !== undefined ? rule.page_no : null,
        anchor_char: (rule && rule.anchor_char) || '',
        quote: (rule && rule.quote) || '',
        start: rule && rule.start !== undefined ? rule.start : null,
        end: rule && rule.end !== undefined ? rule.end : null,
        key_node: (rule && rule.key_node) || '',
        loss_type: (rule && rule.loss_type) || '',
        material_source: (rule && rule.material_source) || '',
        partial_score: rule && rule.partial_score !== undefined ? rule.partial_score : null,
        max_score: rule && rule.max_score !== undefined ? rule.max_score : null,
        ai_status: rule && rule.status ? rule.status : '',
        status: rule && rule.status ? rule.status : '',
        ai_score: rule && rule.score !== undefined ? rule.score : null,
        // 移除语义 = 该规则最终不采分；这是单条规则的取值，不是前端在做总分累加。
        score: action === REVIEW_ACTION.REMOVE
          ? 0
          : useEditedScore
            ? Number(edit.score)
            : rule && rule.score !== undefined
              ? rule.score
              : null,
        confidence: rule && rule.confidence !== undefined ? rule.confidence : null,
        ai_reason: (rule && rule.reason) || '',
        reason: edit && edit.reason ? edit.reason : (rule && rule.reason) || '',
        action,
        attribution: (edit && edit.attribution) || ''
      }
    })
  }

  function validate() {
    const errors = []
    aiRules.forEach((rule, index) => {
      const code = rule && rule.code ? String(rule.code) : `rule-${index}`
      const edit = edits[code]
      if (!isRuleChanged(rule, edit)) return
      const action = (edit && edit.action) || REVIEW_ACTION.ACCEPT
      if (NEEDS_REASON.indexOf(action) >= 0 && !String(edit.reason || '').trim()) {
        errors.push(`${code}：${REVIEW_ACTION_LABEL[action]}必须填写理由`)
      }
      if (NEEDS_SCORE.indexOf(action) >= 0 && (edit.score === '' || edit.score === undefined || edit.score === null)) {
        errors.push(`${code}：${REVIEW_ACTION_LABEL[action]}必须填写分值`)
      }
      if (!edit.attribution) {
        errors.push(`${code}：与 AI 初批不同，必须选择五类归因`)
      }
    })
    newRules.forEach((item, index) => {
      const label = item.code && item.code.trim() ? item.code.trim() : `新增规则 ${index + 1}`
      if (!item.code || !item.code.trim()) errors.push(`新增规则 ${index + 1}：缺少 rule code`)
      if (!String(item.reason || '').trim()) errors.push(`${label}：新增必须填写理由`)
      if (item.score === '' || item.score === undefined || item.score === null) {
        errors.push(`${label}：新增必须填写分值`)
      }
      if (!item.attribution) errors.push(`${label}：新增属于差异，必须选择五类归因`)
    })
    if (errors.length > 0) {
      setFormError(errors.map((item) => '· ' + item).join('\n'))
      return false
    }
    return true
  }

  async function handleSubmit() {
    setFormError(null)
    setSaveError(null)
    setSaveOk(false)
    setTransitionError(null)
    setTransitionOk(false)

    if (!submissionId) {
      setFormError('缺少提交 ID，无法保存终审。')
      return
    }
    if (!snapshots.ai) {
      setFormError('缺少 AI 初批快照（api.getReview 未成功返回 ai_snapshot），不能在无基线的情况下保存终审。请先重试加载。')
      return
    }
    if (!validate()) return

    const teacherRules = buildTeacherRules().concat(
      newRules
        .filter((item) => item.code && item.code.trim())
        .map((item) => ({
          code: item.code.trim(),
          criterion: item.criterion || '',
          // 老师新增的规则没有原文坐标，明确置空，绝不补造 bbox。
          bbox: null,
          page_no: null,
          anchor_char: '',
          ai_status: '',
          status: 'appeared',
          ai_score: null,
          score: item.score === '' ? null : Number(item.score),
          confidence: null,
          ai_reason: '',
          reason: item.reason || '',
          action: REVIEW_ACTION.ADD,
          attribution: item.attribution || '',
          source: 'teacher_added'
        }))
    )

    const teacherSnapshot = {
      submission_id: submissionId,
      saved_at: new Date().toISOString(),
      reviewer: me && (me.name || me.uid) ? me.name || me.uid : '',
      reviewer_id: me && me.uid ? me.uid : '',
      rules: teacherRules,
      note: 'teacher_snapshot 由审核工作台生成；总分由后端按 assign 策略机械累加，前端不计分。'
    }

    setSaving(true)

    // 从 AI 初批直接进入时状态可能还是「已初批 / 待人工批改」：先按状态机推进到「待审核」，
    // 再保存终审并推进到「已终审」（每一步都是后端 applyTransition 裁决，不跳步）。
    if (
      stateValue === SUBMISSION_STATE.INITIAL_DONE ||
      stateValue === SUBMISSION_STATE.MANUAL_PENDING
    ) {
      try {
        await transition(submissionId, SUBMISSION_STATE.PENDING_REVIEW, 'AI 初批完成，进入待审核')
        setSubmission((prev) =>
          prev ? Object.assign({}, prev, { state: SUBMISSION_STATE.PENDING_REVIEW }) : prev
        )
      } catch (preError) {
        setSaveError(preError)
        setSaving(false)
        return
      }
    }

    try {
      await saveReview({
        submission_id: submissionId,
        ai_snapshot: snapshots.ai,
        teacher_snapshot: teacherSnapshot
      })
      setSaveOk(true)
    } catch (error) {
      // 保存失败绝不继续迁移状态。
      setSaveError(error)
      setSaving(false)
      return
    }

    try {
      await transition(submissionId, SUBMISSION_STATE.FINAL_REVIEWED, '老师终审完成')
      setTransitionOk(true)
    } catch (error) {
      setTransitionError(error)
    } finally {
      setSaving(false)
    }
  }

  async function retryTransition() {
    setTransitionError(null)
    setTransitionOk(false)
    setSaving(true)
    try {
      await transition(submissionId, SUBMISSION_STATE.FINAL_REVIEWED, '老师终审完成（重试）')
      setTransitionOk(true)
    } catch (error) {
      setTransitionError(error)
    } finally {
      setSaving(false)
    }
  }

  function addNewRule() {
    setNewRules((prev) =>
      prev.concat([
        {
          key: `new-${Date.now()}-${prev.length}`,
          code: '',
          criterion: '',
          reason: '',
          score: '',
          attribution: ''
        }
      ])
    )
  }

  function updateNewRule(key, patch) {
    setNewRules((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)))
  }

  function removeNewRule(key) {
    setNewRules((prev) => prev.filter((item) => item.key !== key))
  }

  function handleAnnotationClick(annotation) {
    if (annotation && annotation.rule_code) setSelectedCode(String(annotation.rule_code))
  }

  if (!signedIn) {
    return <LoginRequired me={me} title="登录后进入审核工作台" />
  }

  // 首帧在 effect 触发前 loaded 仍为 false，用 busy 避免先渲染一个空工作台。
  const busy = loading || (signedIn && Boolean(submissionId) && !loaded)
  const minutes = Math.floor(elapsed / 60)
  const seconds = elapsed % 60
  const overKpi = elapsed >= REVIEW_KPI_SECONDS
  const timerClass = overKpi
    ? 'kpi teacher-review__timer kpi--over'
    : 'kpi teacher-review__timer'
  const stateValue = submission && (submission.state || submission.status)
  const aiSnapshot = snapshots.ai

  return (
    <>
      <div className={timerClass} role="status" aria-live="polite">
        <span className="kpi__value teacher-review__timer-value">
          {pad2(minutes)}:{pad2(seconds)}
        </span>
        <span className="muted">KPI {Math.round(REVIEW_KPI_SECONDS / 60)} 分钟/份</span>
        {overKpi ? <Tag color="error">已超过 KPI（仅提示，不阻断提交）</Tag> : null}
      </div>

      {loadError ? (
        <ErrorBanner error={loadError} title="提交加载失败" onRetry={load}>
          <Button onClick={() => onNavigate('#/teacher/queue')}>返回队列</Button>
        </ErrorBanner>
      ) : null}

      {reviewError ? (
        <ErrorBanner
          error={reviewError}
          title="AI 初批/老师快照加载失败（无基线时禁止提交）"
          onRetry={load}
        />
      ) : null}

      {formError ? (
        <ErrorBanner code="FORM_VALIDATION_FAILED" message={formError} title="提交前校验未通过" />
      ) : null}

      {saveError ? (
        <ErrorBanner error={saveError} title="审核保存失败：未迁移状态" onRetry={handleSubmit}>
          <p className="muted">保存没有成功，因此没有调用状态迁移；当前状态保持不变。</p>
        </ErrorBanner>
      ) : null}

      {saveOk ? (
        <Alert
          type="success"
          showIcon
          role="status"
          message="审核已保存：ai_snapshot 与 teacher_snapshot 已提交给 review.save。"
        />
      ) : null}

      {transitionError ? (
        <ErrorBanner
          code={transitionError.code || 'TRANSITION_FAILED'}
          message={transitionError.message || '后端未返回原因'}
          title="审核已存为草稿但状态未迁移"
        >
          <p className="muted">
            teacher_snapshot 已保存；状态机迁移失败，真实状态以后端为准，请不要重复提交整份审核。
          </p>
          <Button onClick={retryTransition} disabled={saving} loading={saving}>
            重试状态迁移
          </Button>
        </ErrorBanner>
      ) : null}

      {transitionOk ? (
        <Alert
          type="info"
          showIcon
          role="status"
          message="状态已迁移到「已终审」。"
        />
      ) : null}

      {busy ? <LoadingBlock message="正在加载提交与 AI 初批…" /> : null}

      {!busy && !loadError && !submissionId ? (
        <EmptyState message="缺少提交 ID" hint="请从待审核队列进入具体提交。" actionLabel="返回队列" onAction={() => onNavigate('#/teacher/queue')} />
      ) : null}

      {!busy && !loadError && submissionId ? (
        <div className="review teacher-review__layout" style={LAYOUT_STYLE}>
          <Card
            className="teacher-review__sidebar"
            size="small"
            styles={{ body: { padding: '10px 12px' } }}
          >
              <div className="teacher-review__overview-head">
                <Typography.Title level={5} className="teacher-review__sidebar-title">
                  提交概览
                </Typography.Title>
                <StatusBadge state={stateValue} />
                <span className="teacher-review__progress muted">
                  <strong>{changedCount}</strong> / {aiRules.length} 条规则已改动
                </span>
              </div>
              <dl className="teacher-review__facts">
                <dt>学员</dt>
                <dd>{readText(submission, ['student_name', 'student', 'user_name']) || '—'}</dd>
                <dt>班级</dt>
                <dd>{readText(submission, ['class_name', 'class_title', 'class']) || readText(submission, ['class_id']) || '—'}</dd>
                <dt>提交时间</dt>
                <dd>{formatTime(submission && (submission.submitted_at || submission.created_at))}</dd>
                <dt>AI 初批</dt>
                <dd>{aiSnapshot ? '已加载' : '未加载（禁止提交）'}</dd>
                <dt>原文页数</dt>
                <dd>{pages.length}</dd>
                <dt>提交 ID</dt>
                <dd className="teacher-review__mono">{submissionId}</dd>
              </dl>
              <p className="muted teacher-review__shortcuts">
                快捷键：A = 认可，R = 移除（焦点在非输入框时生效）。点击右侧规则可定位原文批注。
              </p>
          </Card>

          <div className="teacher-review__main">
            <section className="teacher-review__stage review__stage">
              <header className="teacher-review__stage-head row">
                <Typography.Title level={5} style={{ margin: 0 }}>原文与批注</Typography.Title>
                {selectedCode ? (
                  <Tag color={selectedHasBbox ? undefined : 'error'}>
                    当前规则 {selectedCode}：{selectedHasBbox ? '已定位' : '该规则无原文定位'}
                  </Tag>
                ) : (
                  <span className="muted">点击右侧规则或批注可定位</span>
                )}
              </header>

            {selectedCode && !selectedHasBbox ? (
              <Alert
                type="warning"
                showIcon
                role="note"
                className="teacher-review__nolocate"
                style={{ marginBottom: 12 }}
                message="该规则无原文定位：后端未返回 bbox / page_no，因此不渲染任何批注框，也不推测坐标。"
              />
            ) : null}

            {pages.length === 0 ? (
              <EmptyState
                message="未返回作答原图页"
                hint="submission.pages 为空时无法展示坐标叠加；系统不会伪造坐标或占位框。"
              />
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
                const pageKey = page && (page._id || page.id)
                  ? String(page._id || page.id)
                  : `page-${index}`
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
                    activeRuleCode={activeRuleCode}
                    onAnnotationClick={handleAnnotationClick}
                  />
                )
              })
            )}
            </section>

            <aside className="teacher-review__panel review__side">
            <Card className="teacher-review__ops">
              <header className="teacher-review__ops-head row">
                <div>
                  <Typography.Title level={5} style={{ margin: 0 }}>
                    老师修改
                    <InfoTip title="老师修改说明">
                      右侧为老师修改区：分数为后端按 assign 策略对当前规则机械累加的总分，前端只展示、不自行加减分。
                      老师认可默认沿用 AI 初批得分；点「修正」并填写分值后由后端重新累加。每条规则旁标注满分与 AI 得分，
                      批阅理由与判据收在行内图标里，鼠标悬停查看。
                    </InfoTip>
                  </Typography.Title>
                  <p className="teacher-review__score-summary" role="status">
                    <span className="muted">当前总分</span>
                    <strong className="teacher-review__score-value">{displayScore(finalScore)}</strong>
                    <span className="muted">/ {displayScore(maxScore)}</span>
                  </p>
                </div>
                <Button onClick={addNewRule}>新增规则</Button>
              </header>
              <p className="muted teacher-review__ops-hint">
                改动与 AI 初批不同时必须选归因；未选归因不允许提交。只有 A / B 会进入规则候选池。
              </p>

              {aiRules.length === 0 ? (
                <EmptyState message="AI 初批未返回任何规则" hint="无规则可操作；请先确认 AI 初批是否成功。" />
              ) : (
                <ul
                  className="teacher-review__rules"
                  style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 10 }}
                >
                  {aiRules.map((rule, index) => {
                    const code = rule && rule.code ? String(rule.code) : `rule-${index}`
                    const edit = edits[code] || EMPTY_EDIT
                    const action = edit.action || REVIEW_ACTION.ACCEPT
                    const accepted = action === REVIEW_ACTION.ACCEPT
                    // 认可为默认动作：只有老师点过「认可」（或已有老师快照）才显示为已认可，避免点了没反应
                    const acceptedConfirmed = accepted && Boolean(edit.confirmed)
                    const changed = isRuleChanged(rule, edits[code])
                    const hasBbox = Boolean(normalizeBbox(rule && rule.bbox))
                    const isSelected = selectedCode === code
                    const points = rulePoints(rule)
                    const ruleClass = isSelected
                      ? 'teacher-review__rule teacher-review__rule--active'
                      : 'teacher-review__rule'
                    return (
                      <li key={code} className={ruleClass}>
                        <div className="teacher-review__rule-head row">
                          <Button
                            type="text"
                            className="teacher-review__rule-select"
                            onClick={() => setSelectedCode(code)}
                            aria-pressed={isSelected}
                            style={{
                              height: 'auto',
                              padding: '2px 0',
                              whiteSpace: 'normal',
                              textAlign: 'left',
                              flex: 1,
                              minWidth: 0
                            }}
                          >
                            <span className="teacher-review__rule-code">{code}</span>
                            <span className="teacher-review__rule-score">
                              AI {points.aiLabel} / {points.maxLabel}
                            </span>
                          </Button>
                          <Tooltip
                            title={
                              <span style={{ whiteSpace: 'pre-wrap' }}>
                                {ruleCriterionTooltip(rule)}
                              </span>
                            }
                            placement="left"
                          >
                            <InfoCircleOutlined
                              className="teacher-review__criterion-icon"
                              tabIndex={0}
                              aria-label={`查看 ${code} 的评分标准判据`}
                            />
                          </Tooltip>
                        </div>

                        <p className="teacher-review__rule-ai-reason">
                          AI 批阅理由：{ruleReasonTooltip(rule)}
                        </p>

                        <div className="teacher-review__rule-meta row">
                          <Tag color="processing">规则满分 {points.maxLabel} 分</Tag>
                          <Tag>AI 得分 {points.aiLabel} 分</Tag>
                          {hasBbox ? (
                            <Tag>有原文定位</Tag>
                          ) : (
                            <Tag color="error">无原文定位</Tag>
                          )}
                          {rule && rule.status ? (
                            <Tag>
                              {FINDING_STATUS_LABEL[rule.status] || String(rule.status)}
                            </Tag>
                          ) : null}
                          {acceptedConfirmed ? (
                            <Tag color="success">
                              <CheckOutlined /> 已认可
                            </Tag>
                          ) : null}
                          {changed ? <Tag>已改动</Tag> : <span className="muted">未改动</span>}
                        </div>

                        <div className="teacher-review__actions row">
                          {ACTION_ORDER.map((option) => {
                            const view = ruleActionView(option, action, edit.confirmed)
                            return (
                              <Button
                                key={option}
                                type={view.highlighted ? 'primary' : 'default'}
                                className="teacher-review__action"
                                aria-pressed={view.highlighted}
                                icon={view.acceptedConfirmed ? <CheckOutlined /> : undefined}
                                onClick={() => handleRuleAction(code, option)}
                              >
                                {view.label}
                              </Button>
                            )
                          })}
                        </div>

                        {accepted ? (
                          <p
                            className={
                              acceptedConfirmed
                                ? 'muted teacher-review__ack'
                                : 'muted teacher-review__ack teacher-review__ack--pending'
                            }
                            role={acceptedConfirmed ? 'status' : undefined}
                          >
                            {ruleActionFeedback(rule, acceptedConfirmed)}
                          </p>
                        ) : null}

                        {NEEDS_REASON.indexOf(action) >= 0 || action === REVIEW_ACTION.REMOVE ? (
                          <div className="teacher-review__field" style={FIELD_STYLE}>
                            <span>
                              {action === REVIEW_ACTION.REMOVE
                                ? '移除理由（建议填写）'
                                : '理由（必填）'}
                            </span>
                            <Input.TextArea
                              rows={2}
                              value={edit.reason || ''}
                              onChange={(event) => setEdit(code, { reason: event.target.value })}
                            />
                          </div>
                        ) : null}

                        {NEEDS_SCORE.indexOf(action) >= 0 ? (
                          <div className="teacher-review__field" style={FIELD_STYLE}>
                            <span>{reviseScoreHint(rule)}</span>
                            <Input
                              type="number"
                              step="0.5"
                              min="0"
                              max={points.maxScore === null ? undefined : points.maxScore}
                              value={edit.score === undefined || edit.score === null ? '' : edit.score}
                              onChange={(event) => setEdit(code, { score: event.target.value })}
                            />
                          </div>
                        ) : null}

                        {changed ? (
                          <div className="teacher-review__attribution row">
                            <div className="teacher-review__field" style={FIELD_STYLE}>
                              <span>差异归因（必选，五类之一）</span>
                              <Select
                                style={{ width: '100%' }}
                                value={edit.attribution || ''}
                                onChange={(value) => setEdit(code, { attribution: value })}
                                options={[{ value: '', label: '请选择归因' }].concat(
                                  ATTRIBUTION_ORDER.map((item) => ({
                                    value: item,
                                    label: DIFF_ATTRIBUTION_LABEL[item]
                                  }))
                                )}
                              />
                            </div>
                            {edit.attribution ? (
                              <Tag
                                color={canEnterCandidatePool(edit.attribution) ? 'success' : undefined}
                                className="teacher-review__pool"
                              >
                                {canEnterCandidatePool(edit.attribution)
                                  ? 'A/B：进入规则候选池'
                                  : 'C/D/E：不进规则候选池'}
                              </Tag>
                            ) : (
                              <Tag color="error">未选归因，不允许提交</Tag>
                            )}
                          </div>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              )}
            </Card>

            {newRules.length > 0 ? (
              <Card className="teacher-review__new">
                <Typography.Title level={5} style={{ marginTop: 0 }}>
                  新增规则（{newRules.length}）
                  <InfoTip title="新增规则说明">
                    新增规则没有原文坐标，报告页会标注「无原文定位」，不会补造 bbox。
                  </InfoTip>
                </Typography.Title>
                <ul
                  className="teacher-review__rules"
                  style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 10 }}
                >
                  {newRules.map((item) => (
                    <li key={item.key} className="teacher-review__rule">
                      <div className="teacher-review__field" style={FIELD_STYLE}>
                        <span>rule code（必填）</span>
                        <Input
                          value={item.code}
                          onChange={(event) => updateNewRule(item.key, { code: event.target.value })}
                        />
                      </div>
                      <div className="teacher-review__field" style={FIELD_STYLE}>
                        <span>criterion</span>
                        <Input.TextArea
                          rows={2}
                          value={item.criterion}
                          onChange={(event) => updateNewRule(item.key, { criterion: event.target.value })}
                        />
                      </div>
                      <div className="teacher-review__field" style={FIELD_STYLE}>
                        <span>理由（必填）</span>
                        <Input.TextArea
                          rows={2}
                          value={item.reason}
                          onChange={(event) => updateNewRule(item.key, { reason: event.target.value })}
                        />
                      </div>
                      <div className="teacher-review__field" style={FIELD_STYLE}>
                        <span>分值（必填）</span>
                        <Input
                          type="number"
                          step="0.5"
                          value={item.score}
                          onChange={(event) => updateNewRule(item.key, { score: event.target.value })}
                        />
                      </div>
                      <div className="teacher-review__field" style={FIELD_STYLE}>
                        <span>差异归因（必选）</span>
                        <Select
                          style={{ width: '100%' }}
                          value={item.attribution}
                          onChange={(value) => updateNewRule(item.key, { attribution: value })}
                          options={[{ value: '', label: '请选择归因' }].concat(
                            ATTRIBUTION_ORDER.map((option) => ({
                              value: option,
                              label: DIFF_ATTRIBUTION_LABEL[option]
                            }))
                          )}
                        />
                      </div>
                      {item.attribution ? (
                        <Tag
                          color={canEnterCandidatePool(item.attribution) ? 'success' : undefined}
                          className="teacher-review__pool"
                        >
                          {canEnterCandidatePool(item.attribution)
                            ? 'A/B：进入规则候选池'
                            : 'C/D/E：不进规则候选池'}
                        </Tag>
                      ) : null}
                      <Button onClick={() => removeNewRule(item.key)}>
                        删除该新增
                      </Button>
                    </li>
                  ))}
                </ul>
              </Card>
            ) : null}

            <Card className="teacher-review__submit">
              <Button
                type="primary"
                onClick={handleSubmit}
                disabled={saving || !snapshots.ai}
                loading={saving}
              >
                {saving ? '保存中…' : '保存终审并迁移状态'}
              </Button>
              <InfoTip title="保存流程" placement="topLeft">
                保存分两步：review.save 写入 ai_snapshot 与 teacher_snapshot；transition 迁移到「已终审」。
                两步失败分别展示，不会互相掩盖。
              </InfoTip>
              {!snapshots.ai ? (
                <Tag color="error">缺少 AI 初批快照，已禁用提交</Tag>
              ) : null}
              {submissionId ? (
                <Button
                  size="small"
                  style={{ marginLeft: 8 }}
                  onClick={() => onNavigate(`#/report/${submissionId}?scope=question`)}
                >
                  查看本题报告
                </Button>
              ) : null}
            </Card>
            </aside>
          </div>
        </div>
      ) : null}
    </>
  )
}
