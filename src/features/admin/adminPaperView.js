'use strict'

import { QUESTION_TYPES } from '../../lib/constants.js'

/**
 * 管理端试卷/题目/手动录入页共享展示辅助（空表单常量、id/列表/时间/文本下载与采分点 id 规范化；
 * 纯函数与常量，不含组件状态或网络调用）。
 */

const UNFILED_ID = 'unfiled'

const EMPTY_PAPER_FORM = {
  title: '',
  year: '',
  province: '',
  examType: '',
  source: '',
  materialText: ''
}

const EMPTY_QUESTION = {
  questionNo: '',
  title: '',
  questionType: QUESTION_TYPES.SUMMARY,
  totalScore: '15',
  wordLimit: '',
  stem: '',
  requirements: '',
  referenceAnswer: '',
  intentNote: ''
}

const TYPE_OPTIONS = Object.values(QUESTION_TYPES)

function idOf(item) {
  if (!item) return ''
  return String(item._id || item.id || '')
}

function pickList(data, keys) {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (let i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]]
    }
  }
  return []
}

function formatTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 触发浏览器下载文本文件（导出标准包 / 校对稿） */
function downloadText(fileName, text, mime) {
  try {
    const blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    setTimeout(() => URL.revokeObjectURL(url), 3000)
  } catch (error) {
    throw Object.assign(new Error('浏览器未能开始下载：' + ((error && error.message) || '未知错误')), {
      code: 'DOWNLOAD_FAILED'
    })
  }
}

function sanitizeRubricId(paperId, question, index) {
  const qNo = String((question && question.question_no) || '').trim()
  const raw = `RQ-${String(paperId || '').slice(0, 8)}-${qNo || 'Q' + (index + 1)}`
  const cleaned = raw.replace(/[^\w-]/g, '').replace(/-+$/g, '')
  return cleaned || `RQ-${String(paperId || '').slice(0, 8)}-${index + 1}`
}

export {
  UNFILED_ID,
  EMPTY_PAPER_FORM,
  EMPTY_QUESTION,
  TYPE_OPTIONS,
  idOf,
  pickList,
  formatTime,
  downloadText,
  sanitizeRubricId
}
