/**
 * 清洗任务卡片（自 AdminCleanPanel.jsx 的 jobs.map 块抽出，渲染不变）。
 * 复制/改题/导入/删除都通过 props 回调回到 AdminCleanPanel（不直接接触组件状态）。
 */
import { Alert, Button, Card, Input, Select, Space, Table, Tag, Typography } from 'antd'
import ErrorBanner from '../../../components/ErrorBanner.jsx'
import MaterialTabs from '../../../components/MaterialTabs.jsx'
import InfoTip from '../../../components/InfoTip.jsx'
import {
  PACK_REVIEW_STATUS,
  addPackQuestion,
  addPackRule,
  confirmPackAllRules,
  confirmPackQuestionRules,
  emptyPackQuestion,
  removePackQuestion,
  removePackRule,
  requirementsToText,
  rubricSum,
  setPackMaterialText,
  updatePackPaper,
  updatePackQuestion,
  updatePackQuestionRequirements,
  updatePackRubricMeta,
  updatePackRule
} from '../../../features/paper/paperPack.js'
import { ANSWER_ELEMENTS, MATERIAL_SCOPES, getSubtypeMeta } from '../../../features/rubric/taxonomy.js'
import { ORIGIN_LABEL, TYPE_OPTIONS, blockingText } from '../../../features/paper/paperCleanView.js'
import { QUESTION_TYPE_LABEL } from '../../../lib/constants.js'

export default function CleanJobCard({
  job,
  patchJob,
  patchPack,
  removeJob,
  handleAiRubric,
  importPack,
  openPaperForEdit,
  scrollToQuestion,
  questionHasAiBusy,
  validatePaperPack,
  questionIssues,
  rubricOnlyBlocking,
  importedRefOf,
  splitMaterialSections
}) {
  const pack = job.packs[job.active] || null
  const report = pack ? validatePaperPack(pack) : null
  const importedRefs = (job.importedQNos || {})[job.active] || {}
  const questionRows = pack
    ? pack.questions.map((q, i) => {
        const qNo = String(q.question_no || 'Q' + (i + 1)).trim()
        const issues = questionIssues(pack, i)
        const ref = importedRefOf(importedRefs, qNo)
        return {
          qIndex: i,
          q,
          qNo,
          issues,
          ready: issues.ready,
          rubricOnly: rubricOnlyBlocking(issues).length > 0,
          ref,
          imported: Boolean(ref && ref.state === 'created'),
          drafted: Boolean(ref && ref.state === 'draft')
        }
      })
    : []
  const readyCount = questionRows.filter((row) => row.ready).length
  const readyToImportCount = questionRows.filter((row) => row.ready && !row.imported).length
  const pendingToRecordCount = questionRows.filter((row) => !row.ready && !row.imported).length
  const questionOnlyToImportCount = questionRows.filter((row) => row.rubricOnly && !row.imported).length
  const importedCount = questionRows.filter((row) => row.imported).length
  const draftedCount = questionRows.filter((row) => row.drafted && !row.imported).length
  const toFixRows = questionRows.filter((row) => !row.ready && !row.imported)
  const aiBusy = questionHasAiBusy(job)
  const packLevelIssues = report ? report.issues.filter((item) => !item.question_no) : []
  const pendingRuleCount = pack
    ? pack.questions.reduce(
        (acc, q) =>
          acc +
          (q.rubric && Array.isArray(q.rubric.rules)
            ? q.rubric.rules.filter((r) => r.review_status !== PACK_REVIEW_STATUS.CONFIRMED).length
            : 0),
        0
      )
    : 0
  const materialSections = pack ? splitMaterialSections(pack.paper.material_text).sections : []
  return (
      <Card
        key={job.key}
        size="small"
        title={<strong>文件：{job.fileName}</strong>}
        extra={
          <Button
            size="small"
            onClick={() => removeJob(job.key)}
            disabled={job.busy || job.importing || aiBusy}
          >
            移除
          </Button>
        }
        style={{ marginTop: 12 }}
      >
        {job.busy ? (
          <Alert
            type="info"
            showIcon
            role="status"
            style={{ marginBottom: 8 }}
            message={<strong>{job.progress || '正在处理…'}</strong>}
          />
        ) : null}

        {job.error ? (
          <ErrorBanner error={job.error} code={job.error.code} message={job.error.message} title="清洗失败" />
        ) : null}

        {job.notice && !job.busy ? (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 8 }}
            message={<span style={{ whiteSpace: 'pre-line', lineHeight: 1.75 }}>{job.notice}</span>}
          />
        ) : null}

        {pack ? (
          <>
            {job.packs.length > 1 ? (
              <Space wrap style={{ marginBottom: 8 }}>
                {job.packs.map((item, index) => (
                  <Button
                    key={item.pack_id + '-' + index}
                    type={index === job.active ? 'primary' : 'default'}
                    size="small"
                    onClick={() =>
                      patchJob(job.key, { active: index, importError: null, importResults: null })
                    }
                    disabled={job.importing || aiBusy}
                  >
                    标准包 {index + 1}：{item.paper.title || '（未命名）'}（{item.questions.length} 题）
                  </Button>
                ))}
              </Space>
            ) : null}

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
              <div className="field">
                <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                  试卷标题 *
                </Typography.Text>
                <Input
                  value={pack.paper.title}
                  onChange={(event) => patchPack(job.key, job.key, job.active, (p) => updatePackPaper(p, 'title', event.target.value))}
                  disabled={job.importing}
                />
              </div>
              <div className="field">
                <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                  年份
                </Typography.Text>
                <Input
                  value={pack.paper.year}
                  onChange={(event) => patchPack(job.key, job.key, job.active, (p) => updatePackPaper(p, 'year', event.target.value))}
                  disabled={job.importing}
                />
              </div>
              <div className="field">
                <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                  省份
                </Typography.Text>
                <Input
                  value={pack.paper.province}
                  onChange={(event) => patchPack(job.key, job.key, job.active, (p) => updatePackPaper(p, 'province', event.target.value))}
                  disabled={job.importing}
                />
              </div>
              <div className="field">
                <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                  考试类型
                </Typography.Text>
                <Input
                  value={pack.paper.exam_type}
                  onChange={(event) => patchPack(job.key, job.key, job.active, (p) => updatePackPaper(p, 'exam_type', event.target.value))}
                  disabled={job.importing}
                />
              </div>
              <div className="field">
                <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                  来源
                </Typography.Text>
                <Input
                  value={pack.paper.source}
                  onChange={(event) => patchPack(job.key, job.key, job.active, (p) => updatePackPaper(p, 'source', event.target.value))}
                  disabled={job.importing}
                />
              </div>
              <div className="field">
                <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                  套别 / 分组
                </Typography.Text>
                <Input value={pack.set_label} readOnly />
              </div>
            </div>

            <div className="field">
              <Typography.Text className="field__label" strong style={{ display: 'block' }}>
                给定资料（清洗抽出 {report.stats.materialChars} 字；可修改/补录）
              </Typography.Text>
              <Input.TextArea
                rows={6}
                value={pack.paper.material_text}
                placeholder="整套试卷共享的「给定资料 / 材料一、材料二…」原文；从上方上传的原件里复制粘贴到这里即可。"
                onChange={(event) =>
                  patchPack(job.key, job.key, job.active, (p) => setPackMaterialText(p, event.target.value))
                }
                disabled={job.importing}
              />
              {materialSections.length > 1 ? (
                <div style={{ marginTop: 8 }}>
                  <Typography.Text type="secondary" className="field__hint">
                    已识别到 {materialSections.length} 则材料：
                    {materialSections.map((s) => s.label).join(' / ')}
                    （入库后按这些标签并排展示；可在上方改标题或正文）
                  </Typography.Text>
                  <MaterialTabs text={pack.paper.material_text} />
                </div>
              ) : null}
              {report.stats.materialChars === 0 ? (
                <Typography.Text type="secondary" className="field__hint">
                  <strong style={{ color: '#b45309' }}>本次未抽出给定资料（0 字）。</strong>
                  请从上传文档里把「给定资料 / 材料一、材料二…」原文粘贴到上面（整套试卷共用一份）。
                </Typography.Text>
              ) : (
                <Typography.Text type="secondary" className="field__hint">
                  这份资料会随试卷一起保存：点「并入试卷库」后，在「试卷库 → 进入试卷 → 给定资料原文」可查看和再修改；
                  发布作业后，学员在作业页题目上方也能看到。
                </Typography.Text>
              )}
            </div>

            <Alert
              type={report.readyForImport ? 'info' : 'warning'}
              showIcon
              role="status"
              style={{ marginBottom: 8 }}
              message={
                <strong>
                  标准包校验：{readyCount} / {pack.questions.length} 道题可入库
                  {report.blockingIssues.length ? `（还有 ${report.blockingIssues.length} 项待处理）` : '（全部齐全）'}
                </strong>
              }
              description={
                <>
                  {pendingRuleCount > 0 ? (
                    <p style={{ margin: '6px 0 0' }}>
                      <strong>还有 {pendingRuleCount} 条采分点「待确认」</strong>：逐条点「确认本条」，或点本题/本卷的
                      「确认全部采分点」按钮；确认前这些题不能并入试卷库。
                    </p>
                  ) : null}
                  {toFixRows.length ? (
                    <div style={{ margin: '6px 0 0' }}>
                      <strong style={{ color: '#b91c1c' }}>
                        有 {toFixRows.length} 道题未满足入库条件（点「并入试卷库」后会照常入库已就绪题，并把这几题作为「待修改」记录到试卷，不会丢失）：
                      </strong>
                      <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                        {toFixRows.map((row) => (
                          <li key={`fix-${job.key}-${row.qIndex}`} style={{ marginBottom: 4 }}>
                            第 {row.qIndex + 1} 题 <Typography.Text className="mono">{row.qNo}</Typography.Text>：
                            {blockingText(row.issues.blocking)}{' '}
                            <Button
                              size="small"
                              onClick={() => scrollToQuestion(job.key, row.qIndex)}
                            >
                              定位修改
                            </Button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {packLevelIssues.length ? (
                    <ul className="muted" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                      {packLevelIssues.slice(0, 12).map((item, index) => (
                        <li key={`pack-issue-${job.key}-${index}`}>
                          <Typography.Text className="mono">{item.code}</Typography.Text> {item.message}
                        </li>
                      ))}
                      {packLevelIssues.length > 12 ? <li>…另有 {packLevelIssues.length - 12} 条</li> : null}
                    </ul>
                  ) : null}
                </>
              }
            />

            <Space wrap style={{ marginBottom: 8 }}>
              <Button
                size="small"
                onClick={() =>
                  patchPack(job.key, job.key, job.active, (p) => addPackQuestion(p, emptyPackQuestion(p.questions.length)))
                }
                disabled={job.importing || aiBusy}
              >
                ＋ 添加题目
              </Button>
              <Button
                type="primary"
                size="small"
                onClick={() => patchPack(job.key, job.key, job.active, (p) => confirmPackAllRules(p))}
                disabled={job.importing || aiBusy || pendingRuleCount === 0}
              >
                {pendingRuleCount > 0
                  ? `一键确认全部采分点（${pendingRuleCount} 条待确认）`
                  : '全部采分点已确认'}
              </Button>
              <Button
                type="primary"
                size="small"
                onClick={() => importPack(job.key, job.active)}
                loading={job.importing}
                disabled={
                  job.importing ||
                  aiBusy ||
                  !pack.paper.title.trim() ||
                  (readyToImportCount === 0 && pendingToRecordCount === 0)
                }
              >
                {job.importing
                  ? job.importProgress || '正在导入…'
                  : readyToImportCount === 0 && pendingToRecordCount === 0
                    ? `本题已全部入库（${importedCount} 道）`
                    : readyToImportCount > 0 && pendingToRecordCount > 0
                      ? `并入试卷库（入库 ${readyToImportCount} 题 + 记录 ${pendingToRecordCount} 题待修改）`
                      : readyToImportCount > 0
                        ? `并入试卷库（导入 ${readyToImportCount} 道就绪题）`
                        : `记录 ${pendingToRecordCount} 道待修改题到试卷`}
              </Button>
              {questionOnlyToImportCount > 0 ? (
                <Button
                  size="small"
                  onClick={() => importPack(job.key, job.active, { questionOnly: true })}
                  disabled={job.importing || aiBusy || !pack.paper.title.trim()}
                >
                  只导入题目（{questionOnlyToImportCount} 题，采分点后补）
                </Button>
              ) : null}
              {questionOnlyToImportCount > 0 ? (
                <InfoTip title="只导入题目">
                  只差采分点（缺采分点 / 未确认 / 未闭合）的题，题面已齐全时可先建为正式题目（不绑定采分点）；
                  入库后到试卷详情逐题「导入采分点」，发布作业前必须绑定。仍需走「并入试卷库」核对采分点的题不会被跳过。
                </InfoTip>
              ) : null}
            </Space>

            {job.importError ? (
              <ErrorBanner
                error={job.importError}
                code={job.importError.code}
                message={job.importError.message}
                title="并入试卷库失败"
              />
            ) : null}

            {job.importResults ? (
              <Alert
                type={
                  job.importResults.failed.length || (job.importResults.drafts || []).length
                    ? 'warning'
                    : 'info'
                }
                showIcon
                role="status"
                style={{ marginBottom: 8 }}
                message={
                  <div>
                    <p>
                      <strong>已写入试卷库</strong>：{job.importResults.paperTitle} 已入库{' '}
                      {job.importResults.created} / {job.importResults.totalQuestions} 道题
                      {(job.importResults.questionOnly || []).length > 0
                        ? `（其中 ${job.importResults.created - job.importResults.questionOnly.length} 道含采分点并已绑定，${
                            job.importResults.questionOnly.length
                          } 道只建了题目、未绑定采分点）。`
                        : '（含采分点并已绑定题目）。'}
                      {(job.importResults.drafts || []).length > 0
                        ? ` 另有 ${job.importResults.drafts.length} 道题未满足入库条件，已作为「待修改」记录到这份试卷（全部试卷里可进入试卷修改）。`
                        : job.importResults.failed.length === 0
                          ? ' 已全部入库。'
                          : ' 部分题目未能记录，请看下列明细（不自动重试）。'}
                      {(job.importResults.questionOnly || []).length > 0
                        ? ` 只建题的 ${job.importResults.questionOnly.length} 道题请到试卷详情逐题「导入采分点」（发布作业前必须绑定）。`
                        : ''}
                    </p>
                    {(job.importResults.drafts || []).length > 0 ? (
                      <div style={{ marginTop: 6 }}>
                        <strong>
                          待修改题目（{job.importResults.drafts.length} 道，归属同一试卷，未入库、可发题前必须处理）：
                        </strong>
                        <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                          {job.importResults.drafts.map((r) => {
                            const row = questionRows.find((item) => item.qNo === r.question_no)
                            return (
                              <li key={`imp-draft-${job.key}-${r.question_no}`} style={{ marginBottom: 4 }}>
                                第 {row ? row.qIndex + 1 : '?'} 题 <Typography.Text className="mono">{r.question_no}</Typography.Text>：
                                <Typography.Text className="mono">{r.code}</Typography.Text> {r.message}
                              </li>
                            )
                          })}
                        </ul>
                        <div className="row" style={{ marginTop: 8 }}>
                          <Button
                            type="primary"
                            size="small"
                            onClick={() => openPaperForEdit(job.importResults.paperId)}
                          >
                            进入试卷修改（{job.importResults.drafts.length} 道待修改）
                          </Button>
                          <Typography.Text type="secondary">
                            也可点「试卷库 → 全部试卷」里这份试卷的「进入试卷」——列表中会标出待修改数量。
                          </Typography.Text>
                        </div>
                      </div>
                    ) : null}
                    {job.importResults.failed.length ? (
                      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                        {job.importResults.failed.map((r) => (
                          <li key={`imp-fail-${job.key}-${r.question_no}`}>
                            {r.question_no}：<Typography.Text className="mono">{r.code}</Typography.Text> {r.message}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                }
              />
            ) : null}

            {pack.questions.map((q, qIndex) => {
              const issues = questionIssues(pack, qIndex)
              const sum = rubricSum(q)
              const closed = q.total_score > 0 && Math.abs(sum.sum - q.total_score) < 1e-6
              const ai = q.aiRubric || { busy: false, error: null }
              return (
                <Card
                  key={`pack-q-${job.key}-${qIndex}`}
                  id={'clean-question-' + encodeURIComponent(job.key) + '-' + qIndex}
                  size="small"
                  style={{
                    border: '1px solid ' + (issues.ready ? '#cbd5e1' : '#f87171'),
                    background: issues.ready ? '#ffffff' : '#fff7f7',
                    marginTop: 10
                  }}
                  title={
                    <Space size={6} wrap>
                      <strong>
                        第 {qIndex + 1} 题：{q.question_no} {q.title || ''}
                      </strong>
                      {(() => {
                        const ref = importedRefOf(importedRefs, String(q.question_no || 'Q' + (qIndex + 1)).trim())
                        if (ref && ref.state === 'created') {
                          return (
                            <Tag color="green" style={{ marginLeft: 6 }}>
                              {ref.question_only ? '已入库（采分点待补）' : '已入库'}
                            </Tag>
                          )
                        }
                        if (ref && ref.state === 'draft') {
                          return <Tag color="orange" style={{ marginLeft: 6 }}>已记录为待修改</Tag>
                        }
                        return issues.ready ? (
                          <Tag color="blue" style={{ marginLeft: 6 }}>可入库</Tag>
                        ) : (
                          <Tag color="orange" style={{ marginLeft: 6 }}>待补填/待确认</Tag>
                        )
                      })()}
                    </Space>
                  }
                  extra={
                    <Button
                      size="small"
                      onClick={() => patchPack(job.key, job.key, job.active, (p) => removePackQuestion(p, qIndex))}
                      disabled={job.importing || aiBusy}
                    >
                      删除本题
                    </Button>
                  }
                >
                  {(() => {
                    const subMeta = q.subtype ? getSubtypeMeta(q.subtype) : null
                    const elementLabels = (q.elements || [])
                      .map((code) => (ANSWER_ELEMENTS.find((e) => e.code === code) || {}).label)
                      .filter(Boolean)
                    const scopeLabel = (MATERIAL_SCOPES.find((s) => s.code === q.material_scope) || {}).label
                    const ctx = q.context && typeof q.context === 'object' ? q.context : {}
                    const ctxParts = Object.entries(ctx)
                      .filter(([, v]) => String(v || '').trim())
                      .map(([k, v]) => ({ doc_type: '文种', identity: '身份', audience: '对象', purpose: '目的' }[k] + '：' + v))
                    if (!subMeta && !elementLabels.length && !scopeLabel && !ctxParts.length) return null
                    return (
                      <Typography.Paragraph type="secondary" style={{ margin: '4px 0 0', fontSize: 12 }}>
                        标准类目：
                        {subMeta ? `子类 ${subMeta.label}（${subMeta.code}）` : '子类未识别'}
                        {elementLabels.length ? ` · 要素 ${elementLabels.join('/')}` : ''}
                        {scopeLabel ? ` · 材料 ${scopeLabel}` : ''}
                        {ctxParts.length ? ` · ${ctxParts.join('；')}` : ''}
                      </Typography.Paragraph>
                    )
                  })()}

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8, marginTop: 6 }}>
                    <div className="field">
                      <Typography.Text className="field__label" strong style={{ display: 'block' }}>题号 *</Typography.Text>
                      <Input
                        value={q.question_no}
                        onChange={(event) =>
                          patchPack(job.key, job.key, job.active, (p) =>
                            updatePackQuestion(p, qIndex, 'question_no', event.target.value)
                          )
                        }
                        disabled={job.importing}
                      />
                    </div>
                    <div className="field">
                      <Typography.Text className="field__label" strong style={{ display: 'block' }}>短标题</Typography.Text>
                      <Input
                        value={q.title}
                        onChange={(event) =>
                          patchPack(job.key, job.key, job.active, (p) =>
                            updatePackQuestion(p, qIndex, 'title', event.target.value)
                          )
                        }
                        disabled={job.importing}
                      />
                    </div>
                    <div className="field">
                      <Typography.Text className="field__label" strong style={{ display: 'block' }}>题型</Typography.Text>
                      <Select
                        style={{ width: '100%' }}
                        value={q.question_type}
                        onChange={(value) =>
                          patchPack(job.key, job.key, job.active, (p) =>
                            updatePackQuestion(p, qIndex, 'question_type', value)
                          )
                        }
                        disabled={job.importing}
                        options={TYPE_OPTIONS.map((type) => ({
                          value: type,
                          label: QUESTION_TYPE_LABEL[type] || type
                        }))}
                      />
                    </div>
                    <div className="field">
                      <Typography.Text className="field__label" strong style={{ display: 'block' }}>满分 *</Typography.Text>
                      <Input
                        inputMode="decimal"
                        value={q.total_score === null || q.total_score === undefined ? '' : String(q.total_score)}
                        onChange={(event) =>
                          patchPack(job.key, job.key, job.active, (p) =>
                            updatePackQuestion(p, qIndex, 'total_score', event.target.value)
                          )
                        }
                        placeholder="原文写明才自动填"
                        disabled={job.importing}
                      />
                    </div>
                  </div>

                  <div className="field" style={{ maxWidth: 200 }}>
                    <Typography.Text className="field__label" strong style={{ display: 'block' }}>字数上限</Typography.Text>
                    <Input
                      inputMode="numeric"
                      value={q.word_limit === null || q.word_limit === undefined ? '' : String(q.word_limit)}
                      onChange={(event) =>
                        patchPack(job.key, job.key, job.active, (p) =>
                          updatePackQuestion(p, qIndex, 'word_limit', event.target.value)
                        )
                      }
                      disabled={job.importing}
                    />
                  </div>

                  <div className="field">
                    <Typography.Text className="field__label" strong style={{ display: 'block' }}>题干 *</Typography.Text>
                    <Input.TextArea
                      rows={3}
                      value={q.stem}
                      onChange={(event) =>
                        patchPack(job.key, job.key, job.active, (p) =>
                          updatePackQuestion(p, qIndex, 'stem', event.target.value)
                        )
                      }
                      disabled={job.importing}
                    />
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
                    <div className="field">
                      <Typography.Text className="field__label" strong style={{ display: 'block' }}>要求（每行一条）</Typography.Text>
                      <Input.TextArea
                        rows={3}
                        value={requirementsToText(q)}
                        onChange={(event) =>
                          patchPack(job.key, job.key, job.active, (p) =>
                            updatePackQuestionRequirements(p, qIndex, event.target.value)
                          )
                        }
                        disabled={job.importing}
                      />
                    </div>
                    <div className="field">
                      <Typography.Text className="field__label" strong style={{ display: 'block' }}>参考答案</Typography.Text>
                      <Input.TextArea
                        rows={3}
                        value={q.reference_answer}
                        onChange={(event) =>
                          patchPack(job.key, job.key, job.active, (p) =>
                            updatePackQuestion(p, qIndex, 'reference_answer', event.target.value)
                          )
                        }
                        disabled={job.importing}
                      />
                    </div>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
                    <div className="field">
                      <Typography.Text className="field__label" strong style={{ display: 'block' }}>解析</Typography.Text>
                      <Input.TextArea
                        rows={2}
                        value={q.analysis}
                        onChange={(event) =>
                          patchPack(job.key, job.key, job.active, (p) =>
                            updatePackQuestion(p, qIndex, 'analysis', event.target.value)
                          )
                        }
                        disabled={job.importing}
                      />
                    </div>
                    <div className="field">
                      <Typography.Text className="field__label" strong style={{ display: 'block' }}>命题意图 / 批改提示</Typography.Text>
                      <Input.TextArea
                        rows={2}
                        value={q.intent_note}
                        onChange={(event) =>
                          patchPack(job.key, job.key, job.active, (p) =>
                            updatePackQuestion(p, qIndex, 'intent_note', event.target.value)
                          )
                        }
                        disabled={job.importing}
                      />
                    </div>
                  </div>

                  {q.rubric.notes && q.rubric.notes.length ? (
                    <ul className="muted" style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                      {q.rubric.notes.map((note, ni) => (
                        <li key={`rn-${job.key}-${qIndex}-${ni}`}>{note}</li>
                      ))}
                    </ul>
                  ) : null}

                  <div style={{ marginTop: 8 }}>
                    <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                      <strong>
                        采分点（{q.rubric.rules.length} 条，合计 {sum.sum} 分 / 题目满分{' '}
                        {q.total_score === null ? '待填' : q.total_score + ' 分'}
                        {closed ? ' · 已闭合' : ' · 未闭合或待填'}）
                      </strong>
                      <Space wrap>
                        <Button
                          size="small"
                          onClick={() => handleAiRubric(job.key, job.active, qIndex)}
                          disabled={ai.busy || job.importing || aiBusy}
                          loading={ai.busy}
                        >
                          {ai.busy ? 'AI 正在归纳采分点…' : 'AI 归纳采分点（标待确认）'}
                        </Button>
                        <Button
                          type={
                            q.rubric.rules.some((r) => r.review_status !== PACK_REVIEW_STATUS.CONFIRMED)
                              ? 'primary'
                              : 'default'
                          }
                          size="small"
                          onClick={() =>
                            patchPack(job.key, job.key, job.active, (p) => confirmPackQuestionRules(p, qIndex))
                          }
                          disabled={
                            job.importing ||
                            q.rubric.rules.length === 0 ||
                            !q.rubric.rules.some((r) => r.review_status !== PACK_REVIEW_STATUS.CONFIRMED)
                          }
                        >
                          {(() => {
                            const pendingInQ = q.rubric.rules.filter(
                              (r) => r.review_status !== PACK_REVIEW_STATUS.CONFIRMED
                            ).length
                            return pendingInQ > 0
                              ? `确认本题全部采分点（${pendingInQ} 条待确认）`
                              : '本题采分点已确认'
                          })()}
                        </Button>
                        <Button
                          size="small"
                          onClick={() => patchPack(job.key, job.key, job.active, (p) => addPackRule(p, qIndex))}
                          disabled={job.importing}
                        >
                          ＋ 添加采分点
                        </Button>
                      </Space>
                    </div>

                    <Input
                      value={q.rubric.title}
                      onChange={(event) =>
                        patchPack(job.key, job.key, job.active, (p) =>
                          updatePackRubricMeta(p, qIndex, 'title', event.target.value)
                        )
                      }
                      placeholder="采分点标题"
                      disabled={job.importing}
                      style={{ marginBottom: 6 }}
                    />

                    {ai.error ? (
                      <ErrorBanner error={ai.error} code={ai.error.code} message={ai.error.message} title="AI 归纳采分点失败" />
                    ) : null}

                    {q.rubric.rules.length === 0 ? (
                      <Typography.Paragraph type="secondary">
                        还没有采分点：原文没有明确评分标准时可点「AI 归纳采分点」（结果标记为 AI 归纳、待人工确认），或点「＋ 添加采分点」手工填写。
                      </Typography.Paragraph>
                    ) : (
                      <Table
                        size="small"
                        rowKey={(rule, index) => `rule-${job.key}-${qIndex}-${index}`}
                        dataSource={q.rubric.rules}
                        pagination={false}
                        scroll={{ x: 'max-content' }}
                        columns={[
                          {
                            title: '编号',
                            key: 'code',
                            render: (_, rule, rIndex) => (
                              <Input
                                style={{ width: 62 }}
                                value={rule.code}
                                onChange={(event) =>
                                  patchPack(job.key, job.key, job.active, (p) =>
                                    updatePackRule(p, qIndex, rIndex, 'code', event.target.value)
                                  )
                                }
                                disabled={job.importing}
                              />
                            )
                          },
                          {
                            title: '分组',
                            key: 'group',
                            render: (_, rule, rIndex) => (
                              <Input
                                style={{ width: 90 }}
                                value={rule.group}
                                onChange={(event) =>
                                  patchPack(job.key, job.key, job.active, (p) =>
                                    updatePackRule(p, qIndex, rIndex, 'group', event.target.value)
                                  )
                                }
                                disabled={job.importing}
                              />
                            )
                          },
                          {
                            title: '分值',
                            key: 'max_score',
                            render: (_, rule, rIndex) => (
                              <Input
                                inputMode="decimal"
                                style={{ width: 54 }}
                                value={rule.max_score === null || rule.max_score === undefined ? '' : String(rule.max_score)}
                                onChange={(event) =>
                                  patchPack(job.key, job.key, job.active, (p) =>
                                    updatePackRule(p, qIndex, rIndex, 'max_score', event.target.value)
                                  )
                                }
                                disabled={job.importing}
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
                                onChange={(event) =>
                                  patchPack(job.key, job.key, job.active, (p) =>
                                    updatePackRule(p, qIndex, rIndex, 'criterion', event.target.value)
                                  )
                                }
                                disabled={job.importing}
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
                                onChange={(event) =>
                                  patchPack(job.key, job.key, job.active, (p) =>
                                    updatePackRule(p, qIndex, rIndex, 'negative_example', event.target.value)
                                  )
                                }
                                disabled={job.importing}
                              />
                            )
                          },
                          {
                            title: '来源 / 状态',
                            key: 'origin',
                            render: (_, rule, rIndex) => (
                              <div style={{ fontSize: 12 }}>
                                <Typography.Text type="secondary">
                                  {ORIGIN_LABEL[rule.origin] || rule.origin}
                                </Typography.Text>
                                {rule.review_status === PACK_REVIEW_STATUS.CONFIRMED ? (
                                  <>
                                    <Tag style={{ marginTop: 4 }}>已确认</Tag>
                                    <Button
                                      size="small"
                                      style={{ marginTop: 4, display: 'block' }}
                                      onClick={() =>
                                        patchPack(job.key, job.key, job.active, (p) =>
                                          updatePackRule(p, qIndex, rIndex, 'review_status', PACK_REVIEW_STATUS.PENDING)
                                        )
                                      }
                                      disabled={job.importing}
                                    >
                                      改回待确认
                                    </Button>
                                  </>
                                ) : (
                                  <>
                                    <Tag color="orange" style={{ marginTop: 4 }}>待确认</Tag>
                                    <Button
                                      type="primary"
                                      size="small"
                                      style={{ marginTop: 4, display: 'block' }}
                                      onClick={() =>
                                        patchPack(job.key, job.key, job.active, (p) =>
                                          updatePackRule(p, qIndex, rIndex, 'review_status', PACK_REVIEW_STATUS.CONFIRMED)
                                        )
                                      }
                                      disabled={job.importing}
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
                                size="small"
                                onClick={() =>
                                  patchPack(job.key, job.key, job.active, (p) => removePackRule(p, qIndex, rIndex))
                                }
                                disabled={job.importing}
                              >
                                删
                              </Button>
                            )
                          }
                        ]}
                      />
                    )}

                    {issues.blocking.length ? (
                      <ul className="muted" style={{ margin: '6px 0 0', paddingLeft: 18, color: '#b91c1c' }}>
                        {issues.blocking.slice(0, 8).map((item, index) => (
                          <li key={`q-issue-${job.key}-${qIndex}-${index}`}>
                            <Typography.Text className="mono">{item.code}</Typography.Text> {item.message}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <Typography.Paragraph type="secondary" style={{ margin: '6px 0 0' }}>
                        本题已齐全，可随「并入试卷库」导入并绑定采分点。
                      </Typography.Paragraph>
                    )}
                  </div>
                </Card>
              )
            })}
          </>
        ) : null}
      </Card>
    )
}
