'use strict'

/**
 * 提交页面投影统一实现（两个云函数共用一份；避免「哪个接口忘了删 image_data / 漏过滤软删除」）。
 *
 * - stripPageImage：Event 侧页面（已 project 过）剥离图片本体，保留 has_image；
 * - pageForView：学员端页面（可能带 data 包装/直接平铺）统一成视图对象，剥离 image_data；
 * - isDeletedRow / liveRows：软删除过滤统一入口。
 */

function isDeletedRow(row) {
  const d = row && row.data && typeof row.data === 'object' ? row.data : row || {}
  return Boolean(d && d.is_deleted === true)
}

function liveRows(rows) {
  return (Array.isArray(rows) ? rows : []).filter(function (row) {
    return !isDeletedRow(row)
  })
}

/** 页面是否有可展示图片：本页 image_data / 派生页来源页 / 既有 has_image 标记 */
function pageHasImage(page, source) {
  const p = page && typeof page === 'object' ? page : {}
  const s = source && typeof source === 'object' ? source : p
  return Boolean(
    String(p.image_data || '').trim() ||
    String(s.image_data || '').trim() ||
    String(s.source_page_id || '').trim() ||
    s.has_image === true
  )
}

function stripPageImage(page) {
  if (!page || typeof page !== 'object') return page
  const out = Object.assign({}, page)
  const hasImage = pageHasImage(out, out)
  delete out.image_data
  delete out.original_image_data
  out.has_image = hasImage
  return out
}

function pageForView(page) {
  const raw = page && typeof page === 'object' ? page : {}
  const src = raw.data && typeof raw.data === 'object' && !raw.image_data
    ? Object.assign({}, raw.data, raw)
    : raw
  const out = Object.assign({}, src)
  delete out.data
  delete out.image_data
  delete out.original_image_data
  // 派生切分页不复制图片本体（按 source_page_id 回读来源整卷原图），因此有来源页也算有图
  out.has_image = pageHasImage(raw, src)
  return out
}

/* ESM-BRIDGE:START */
module.exports = {
  isDeletedRow,
  liveRows,
  pageHasImage,
  stripPageImage,
  pageForView
}
/* ESM-BRIDGE:END */
