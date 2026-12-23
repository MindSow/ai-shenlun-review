'use strict'

/**
 * 学员可见字段投影纯内核（两端共享，不读 DB、不碰网络/密钥）：
 * 参考答案/命题意图等教师侧字段在返回学员前必须真实剥离（前端隐藏只是障眼法）。
 */

const TEACHER_ONLY_FIELDS = [
  'reference_answer',
  'intent_note',
  'analysis',
  'rubric_draft',
  'rubric_notes',
  'reviewed_override',
  'override_issues',
  'pending_import',
  'pending_issues',
  'pending_can_force',
  'pending_note'
]

function stripTeacherOnlyFields(item) {
  if (!item || typeof item !== 'object') return item
  const out = Object.assign({}, item)
  for (let i = 0; i < TEACHER_ONLY_FIELDS.length; i += 1) {
    delete out[TEACHER_ONLY_FIELDS[i]]
  }
  return out
}

/* ESM-BRIDGE:START */
module.exports = {
  TEACHER_ONLY_FIELDS,
  stripTeacherOnlyFields
}
/* ESM-BRIDGE:END */
