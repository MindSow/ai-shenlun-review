/**
 * 文档清洗面板的纯函数助手（自 AdminCleanPanel.jsx 搬出，只搬不改）：
 * - forcePendingPack：规范化清洗产出的标准包并把全部采分点强制标「待确认」（确认前不能入库）
 */
import {
  PACK_REVIEW_STATUS,
  PACK_SCHEMA,
  normalizePaperPack
} from '../../../features/paper/paperPack.js'

export function forcePendingPack(pack, fallbackLabel) {
    const normalized = normalizePaperPack(
      Object.assign({}, pack, { schema: PACK_SCHEMA, set_label: pack.set_label || fallbackLabel || '' })
    )
    normalized.questions = normalized.questions.map((q) =>
      Object.assign({}, q, {
        rubric: Object.assign({}, q.rubric, {
          rules: (q.rubric.rules || []).map((r) =>
            Object.assign({}, r, { review_status: PACK_REVIEW_STATUS.PENDING })
          )
        })
      })
    )
    return normalized
  }
