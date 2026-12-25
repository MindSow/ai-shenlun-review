/**
 * 文档清洗面板的纯逻辑助手（自 AdminCleanPanel.jsx 搬出，只搬不改）：
 * - nextRubricVersion：同一 rubric_id 生成下一个版本号（看已有 version +1）
 * - isRetriableQuestionAiError：AI 返回结构不可解析/空结构才可重试
 * - requestQuestionDetailWithRetry：单题整理带一次自动重试
 */
import { getRubric, standardizePaperQuestion } from '../../../lib/api.js'

export async function nextRubricVersion(rubricId) {
  try {
    const existing = await getRubric(rubricId)
    return (Number(existing && existing.version) || 0) + 1
  } catch (error) {
    if (error && error.code === 'RUBRIC_NOT_FOUND') return 1
    throw error
  }
}

/** 逐题整理里可自动重试的错误：模型返回结构无法解析 / 解析后缺题目结构（偶发未转义引号、截断等） */
export function isRetriableQuestionAiError(error) {
  const code = error && error.code
  return code === 'AI_BAD_RESPONSE' || code === 'AI_EMPTY_PACK'
}

/**
 * 综合清洗第 3 步单题调用：模型偶发返回无法解析的结构时，自动重试一次，避免整题参考答案与采分点空白。
 * 不重试超时、鉴权、参数等非输出格式类错误。返回 { res, attempts, error }。
 */
export async function requestQuestionDetailWithRetry(docs, set, roles, skeleton) {
  let lastError = null
  let attempts = 0
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    attempts = attempt
    try {
      const res = await standardizePaperQuestion(docs, set, roles, skeleton)
      return { res: res || null, attempts: attempt, error: null }
    } catch (error) {
      lastError = error
      if (!isRetriableQuestionAiError(error) || attempt >= 2) break
    }
  }
  return { res: null, attempts: attempts, error: lastError || new Error('答案/采分点整理失败') }
}
