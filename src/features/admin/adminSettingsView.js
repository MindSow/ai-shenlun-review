'use strict'

/**
 * 应用设置页展示辅助（纯函数与常量：空表单、模型 ID 列表解析、服务商预设查找、
 * OCR 模式选项、应用绑定草稿与绑定值解析、时间格式化；不请求数据、不持组件状态）。
 */

const EMPTY_FORM = {
  id: '',
  provider_preset: '',
  selected_model_ids: [],
  manual_model_ids: '',
  name: '',
  provider: '',
  endpoint: '',
  models_url: '',
  api_key: '',
  note: '',
  assume_vision: false
}

function parseModelIdList(raw) {
  const text = String(raw || '')
  if (!text.trim()) return []
  const out = []
  const seen = {}
  text.split(/[\n,，;；]+/).forEach((part) => {
    const id = part.trim()
    if (!id || seen[id]) return
    seen[id] = true
    out.push(id)
  })
  return out
}

function findPreset(data, presetId) {
  const list = data && Array.isArray(data.providers) ? data.providers : []
  return list.find((item) => item.id === presetId) || null
}

const OCR_MODE_OPTIONS = [
  { value: 'auto', label: '自动（答题图片优先方案B；印刷体/PDF 优先方案A；失败互相兜底）' },
  { value: 'tesseract', label: '仅方案A：云函数 Tesseract（无需模型/密钥）' },
  { value: 'vision', label: '仅方案B：绑定的视觉模型（须支持图片输入）' }
]

function initialBindingDraft(data) {
  const draft = {}
  const apps = data && Array.isArray(data.apps) ? data.apps : []
  apps.forEach((app) => {
    draft[app.id] = app.bound ? app.bound.service_id + '::' + app.bound.model_id : ''
  })
  return draft
}

function formatTime(value) {
  if (!value) return '—'
  const ts = Date.parse(value)
  return Number.isFinite(ts) ? new Date(ts).toLocaleString('zh-CN') : String(value)
}

function parseBindingValue(value) {
  const text = String(value || '')
  const idx = text.indexOf('::')
  if (idx <= 0) return null
  return { service_id: text.slice(0, idx), model_id: text.slice(idx + 2) }
}

export {
  EMPTY_FORM,
  parseModelIdList,
  findPreset,
  OCR_MODE_OPTIONS,
  initialBindingDraft,
  formatTime,
  parseBindingValue
}
