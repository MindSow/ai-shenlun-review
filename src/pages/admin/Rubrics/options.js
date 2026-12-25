/**
 * 采分点库下拉选项（自 AdminRubrics.jsx 搬出，只搬不改）。
 */
export function buildQuestionOptions(questions) {
  const items = Array.isArray(questions) ? questions : []
  return items.map((q) => {
    const qid = String(q._id || q.id || '')
    const bound = Boolean(q.rubric_id)
    const label = `${q.paper ? q.paper + ' · ' : ''}${q.question_no || '未编号'} · ${(q.title || q.stem || '').slice(0, 26)} · 满分 ${q.total_score}${bound ? ` · 已绑定 ${q.rubric_id} v${q.rubric_version}` : ' · 未绑定采分点'}`
    return { value: qid, label }
  })
}

export function buildTemplateOptions(templates) {
  const items = Array.isArray(templates) ? templates : []
  return items.map((template) => ({
    value: template.template_id,
    label: `${template.title}（${template.template_id} v${template.template_version}）`
  }))
}
