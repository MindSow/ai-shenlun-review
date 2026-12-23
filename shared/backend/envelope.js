'use strict'

/**
 * 统一返回信封（纯函数，两个云函数共享）：
 * 成功 { ok:true, data }；失败 { ok:false, code, message, detail }。
 * 业务错误码由领域模块给出，信封只负责形状一致与 detail 归一（undefined -> null）。
 */

function ok(data) {
  return { ok: true, data: data }
}

function fail(code, message, detail) {
  return {
    ok: false,
    code: code,
    message: message,
    detail: detail === undefined ? null : detail
  }
}

/** 学员整卷上下文失败的统一返回：缺题（PAPER_EMPTY）沿用原码，其余兜底 PAPER_LOAD_FAILED */
function paperFail(code, message, detail) {
  return { ok: false, code: code, message: message, detail: detail || null }
}

function failPaperContext(info) {
  if (info && info.code === 'PAPER_EMPTY') return fail(info.code, info.message, info.detail)
  const source = info || {}
  return fail(source.code || 'PAPER_LOAD_FAILED', source.message || '整卷提交加载失败', source.detail || undefined)
}

/** 异常转统一失败信封：保留业务错误码与 detail，否则用兜底码/文案 */
function failFromError(error, fallbackCode, fallbackMessage) {
  if (error && error.code) {
    return fail(error.code, error.message || fallbackMessage || String(error), error.detail || undefined)
  }
  return fail(fallbackCode || 'MODEL_REQUEST_FAILED', (error && error.message) || fallbackMessage || '模型请求失败')
}

/* ESM-BRIDGE:START */
module.exports = {
  ok,
  fail,
  paperFail,
  failPaperContext,
  failFromError
}
/* ESM-BRIDGE:END */
