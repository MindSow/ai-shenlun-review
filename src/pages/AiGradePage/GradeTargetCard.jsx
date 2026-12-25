/**
 * AI 初批工作台 —— 「1. 选择对象」卡片（从 AiGradePage.jsx 抽出，2026-12-25）。
 *
 * 只负责渲染：学员筛选 / 提交记录 / 采分点版本三个下拉，以及「已有 AI 初批快照（只读）」提示与明细表。
 * 状态与数据全部由 AiGradePage 持有并通过 props 传入（只搬不改）。
 */
import { Alert, Button, Card, Select, Space, Table, Tag, Typography } from 'antd'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import { FINDING_STATUS_LABEL } from '../../lib/constants.js'
import { statusTagColor, submissionOptionLabel } from '../../features/grading/gradingPresentation.jsx'

export default function GradeTargetCard({
  studentUid,
  onStudentChange,
  studentSelectOptions,
  submissionId,
  onSubmissionChange,
  submissionItems,
  selectableSubmissionItems,
  visibleSubmissionItems,
  submitting,
  rubricKey,
  onRubricChange,
  rubricItems,
  frozenKey,
  frozenRubricInList,
  selectedSubmission,
  existingAi,
  revise,
  onReviseRerun,
  run
}) {
  return (
    <Card title="1. 选择对象" style={{ marginBottom: 16 }}>
      <div className="field">
        <label className="field__label">学员</label>
        <Select
          style={{ width: '100%' }}
          value={studentUid}
          onChange={onStudentChange}
          showSearch
          optionFilterProp="label"
          options={studentSelectOptions}
        />
      </div>

      <div className="field">
        <label className="field__label">提交记录</label>
        <Select
          style={{ width: '100%' }}
          value={submissionId}
          onChange={onSubmissionChange}
          showSearch
          optionFilterProp="label"
          options={[
            { value: '', label: '— 请选择 —' },
            ...selectableSubmissionItems.map((item) => {
              const id = item._id || item.id
              return { value: id, label: submissionOptionLabel(item) }
            })
          ]}
        />
        {submissionItems.length === 0 && !submitting ? (
          <Typography.Text type="secondary" className="field__hint">
            还没有提交记录。请先用学员账号上传作答，或直接在下方手工粘贴答案文本（本页支持绕过提交直接用文本批改）。
          </Typography.Text>
        ) : (
          <Typography.Text type="secondary" className="field__hint">
            当前学员有 {visibleSubmissionItems.length} 份提交；可按学员姓名 / 学号搜索，列表按提交时间倒序。
          </Typography.Text>
        )}
      </div>

      <div className="field">
        <label className="field__label">采分点版本（按提交记录自动匹配）</label>
        <Select
          style={{ width: '100%' }}
          value={rubricKey}
          disabled={Boolean(frozenKey)}
          onChange={onRubricChange}
          options={[
            ...(frozenKey && !frozenRubricInList
              ? [{ value: frozenKey, label: `提交冻结版本：${frozenKey.replace('@', ' v')}` }]
              : []),
            { value: '', label: '— 默认取该 rubric 的最新版本 —' },
            ...rubricItems.map((item) => ({
              value: item.rubric_id + '@' + item.version,
              label: item.rubric_id + ' v' + item.version + ' · ' + (item.title || '') + ' · 满分 ' + item.total_score
            }))
          ]}
        />
        <Typography.Text type="secondary" className="field__hint">
          {frozenKey
            ? `已根据提交记录冻结的采分点快照自动匹配：${frozenKey.replace('@', ' v')}${selectedSubmission && selectedSubmission.rubric_title ? ' · ' + selectedSubmission.rubric_title : ''}（评分依据不可换用其它版本）。`
            : submissionId
              ? '该提交未冻结采分点版本（历史提交），请手动选择；新提交会自动带出并锁定。'
              : '选择提交记录后自动带出该提交冻结的采分点版本。'}
        </Typography.Text>
      </div>

      {existingAi ? (
        <div>
          <Alert
            type="warning"
            showIcon
            role="alert"
            message={<strong>该提交已有 AI 初批快照，不能覆盖（基线只读）</strong>}
            description={
              <div>
                <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
                  初批基线创建于 {existingAi.created_at || '未知'}，模型：
                  {existingAi.model || '—'}，初批总分：{existingAi.ai_total_score ?? '—'} /{' '}
                  {existingAi.max_score ?? '—'}。旧快照保留作审计与老师确认基线；
                  如需用当前文本/新版本采分点重跑，请点「新建更正版本并重新初批」，会克隆一份新提交再运行。
                </Typography.Paragraph>
                <Space wrap>
                  <Button
                    type="primary"
                    onClick={onReviseRerun}
                    loading={revise.busy}
                    disabled={revise.busy || run.busy}
                  >
                    {revise.busy ? '正在新建并重新初批…' : '新建更正版本并重新初批'}
                  </Button>
                  <Button href={`#/teacher/review/${submissionId}`}>查看审核工作台（AI 基线与老师终审）</Button>
                  <Button href={`#/report/${submissionId}`}>查看报告页（逐条规则）</Button>
                </Space>
                {revise.error ? (
                  <div style={{ marginTop: 8 }}>
                    <ErrorBanner
                      error={revise.error}
                      code={revise.error.code}
                      message={revise.error.message}
                      title="新建更正版本并重新初批失败"
                    />
                  </div>
                ) : null}
                {revise.newId && !revise.busy && !revise.error ? (
                  <Typography.Paragraph type="success" style={{ marginTop: 8, marginBottom: 0 }}>
                    已新建更正版本 {revise.newId} 并完成重新初批（旧快照保持不变）。
                  </Typography.Paragraph>
                ) : null}
              </div>
            }
          />
          <Card
            size="small"
            title="已有 AI 初批快照内容（只读）"
            style={{ marginTop: 10 }}
          >
            <Table
              size="small"
              pagination={false}
              rowKey="code"
              locale={{ emptyText: '快照里没有逐条取证记录（findings 为空）' }}
              scroll={{ x: 'max-content' }}
              dataSource={(Array.isArray(existingAi.findings) ? existingAi.findings : []).map((f) => {
                const line = (Array.isArray(existingAi.score_lines) ? existingAi.score_lines : []).find(
                  (item) => item && item.code === f.code
                ) || {}
                return {
                  code: f.code,
                  status: f.status,
                  max_score: f.max_score,
                  awarded: line.awarded !== undefined ? line.awarded : null,
                  quote: f.quote || '',
                  reason: f.reason || '',
                  downgrade_reason: f.downgrade_reason || ''
                }
              })}
              columns={[
                { title: '编号', key: 'code', render: (_, row) => <span className="mono">{row.code}</span> },
                {
                  title: '状态',
                  key: 'status',
                  render: (_, row) => (
                    <Tag color={statusTagColor(row.status)}>
                      {FINDING_STATUS_LABEL[row.status] || row.status || '—'}
                    </Tag>
                  )
                },
                {
                  title: '得分 / 满分',
                  key: 'score',
                  render: (_, row) => (
                    <span>
                      <strong>{row.awarded === null ? '—' : row.awarded}</strong> / {row.max_score ?? '—'}
                    </span>
                  )
                },
                {
                  title: '证据摘句',
                  key: 'quote',
                  render: (_, row) => (
                    <div style={{ maxWidth: 280 }}>{row.quote || <Typography.Text type="secondary">（无）</Typography.Text>}</div>
                  )
                },
                {
                  title: '判定说明',
                  key: 'reason',
                  render: (_, row) => (
                    <Typography.Text type="secondary">
                      {row.reason || '—'}
                      {row.downgrade_reason ? `（降级：${row.downgrade_reason}）` : ''}
                    </Typography.Text>
                  )
                }
              ]}
            />
          </Card>
        </div>
      ) : null}
    </Card>
  )
}
