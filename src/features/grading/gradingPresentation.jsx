'use strict'

import { useEffect, useState } from 'react'
import { Button, Typography } from 'antd'
import CroppedAnswerImage from '../../components/CroppedAnswerImage.jsx'
import SliceImagePreview from '../../components/SliceImagePreview.jsx'
import { SUBMISSION_STATE_LABEL } from '../../lib/constants.js'
import { loadPageImage } from '../imaging/pageImages.js'
import sampleAnswers from '../../data/sampleAnswers.json'

/**
 * AI 初批页展示辅助与子组件（纯展示/格式化，无数据请求逻辑；页面仅编排与组合）。
 * 由 pages/AiGradePage.jsx 引入；格式化函数同步导出供测试直接断言。
 */

/**
 * 当前选中的采分点对应的演示答案。
 *
 * 为什么按 rubric_id 匹配而不是写死一份：用错题材的答案会全部未命中，
 * 看起来像「AI 批改不准」，实际是答案不是这道题的作答。
 */
function sampleFor(rubricKey) {
  const rubricId = rubricKey ? rubricKey.split('@')[0] : ''
  if (rubricId && sampleAnswers.answers[rubricId]) return sampleAnswers.answers[rubricId]
  return null
}

function statusTagClass(status) {
  if (status === 'appeared') return 'tag tag--success'
  if (status === 'not_appeared') return 'tag tag--danger'
  return 'tag tag--warn'
}

function statusTagColor(status) {
  if (status === 'appeared') return 'green'
  if (status === 'not_appeared') return 'red'
  return 'orange'
}

function formatOptionTime(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** 提交记录下拉标签：学员（学号）· 试卷 · 题号 题目 · 状态 · 时间 · 提交 ID 前段 */
function submissionOptionLabel(item) {
  if (!item) return ''
  const id = String(item._id || item.id || '')
  const name = item.student_name || '未知学员'
  const no = item.student_no ? `（${item.student_no}）` : ''
  const paperPart = item.paper_title || ''
  const questionPart = [item.question_no, item.question_title].filter(Boolean).join(' ')
  const childCount = Number(item.paper_child_count) || 0
  const subject = item.is_paper_submission
    ? [paperPart, `整卷提交${childCount ? `（${childCount} 题切片）` : ''}`].filter(Boolean).join(' · ')
    : [paperPart, questionPart].filter(Boolean).join(' · ') || '未命名题目'
  const stateText = SUBMISSION_STATE_LABEL[item.state] || item.state || ''
  const time = formatOptionTime(item.submitted_at || item.updated_at || item.created_at)
  return [name + no, subject, stateText, time, id.slice(0, 10)].filter(Boolean).join(' · ')
}

/**
 * 下拉展示用的提交列表：整卷提交（父提交 + 各题切片）合并为一项（父提交代表），
 * 单题提交保持一项，不再把整卷切分出的 5 个逐题子提交当成 5 份独立提交。
 */
function displaySubmissionItems(items) {
  const list = Array.isArray(items) ? items.filter(Boolean) : []
  const childCountByParent = {}
  list.forEach((item) => {
    const parentId = item && !item.is_paper_submission ? String(item.paper_submission_id || '').trim() : ''
    if (!parentId) return
    childCountByParent[parentId] = (childCountByParent[parentId] || 0) + 1
  })
  const out = []
  list.forEach((item) => {
    if (!item) return
    if (!item.is_paper_submission && String(item.paper_submission_id || '').trim()) return
    if (item.is_paper_submission) {
      const parentId = String(item._id || item.id || '')
      out.push(
        Object.assign({}, item, {
          paper_child_count: childCountByParent[parentId] || 0
        })
      )
      return
    }
    out.push(item)
  })
  return out
}

/** 整卷切片缩略图：按切片页 id 懒加载来源原图，并按该题裁切区域显示 */
function SlicePageThumb({ page, label }) {
  const pageKey = String((page && (page._id || page.id || page.page_id)) || '')
  const [src, setSrc] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [previewOpen, setPreviewOpen] = useState(false)

  useEffect(() => {
    let alive = true
    setSrc('')
    setError('')
    if (!pageKey) {
      setError('切片缺少页面 ID')
      return undefined
    }
    loadPageImage(pageKey)
      .then((dataUrl) => {
        if (!alive) return
        if (dataUrl) setSrc(dataUrl)
        else setError('该切片没有可显示的作答图片')
      })
      .catch((loadError) => {
        if (!alive) return
        setError((loadError && loadError.message) || '切片图片加载失败')
      })
    return () => {
      alive = false
    }
  }, [pageKey, attempt])

  if (error) {
    return (
      <div style={{ border: '1px dashed #ffccc7', borderRadius: 8, padding: '10px 8px', fontSize: 12 }}>
        <Typography.Text type="danger" style={{ display: 'block', fontSize: 12 }}>
          {label}：{error}
        </Typography.Text>
        <Button size="small" style={{ marginTop: 6 }} onClick={() => setAttempt((n) => n + 1)}>
          重试加载
        </Button>
      </div>
    )
  }
  if (!src) {
    return (
      <div style={{ border: '1px dashed #d9d9d9', borderRadius: 8, padding: '24px 8px', textAlign: 'center' }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {label}加载中…
        </Typography.Text>
      </div>
    )
  }
  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        title="点击预览切片图"
        onClick={() => setPreviewOpen(true)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            setPreviewOpen(true)
          }
        }}
        style={{ cursor: 'zoom-in' }}
      >
        <div style={{ maxHeight: 240, overflow: 'auto' }}>
          <CroppedAnswerImage
            page={Object.assign({}, page, { image_data: src })}
            alt={label}
            style={{ border: '1px solid #f0f0f0' }}
          />
        </div>
      </div>
      <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
        {label}
        {page && page.crop ? '（按本题区域裁切）' : ''}
        {' · 点击预览切片'}
      </Typography.Text>
      <SliceImagePreview
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        page={Object.assign({}, page, { image_data: src })}
        title={label}
      />
    </div>
  )
}

/** 该提交冻结的采分点版本键（rubric_id@version）；未冻结返回 '' */
function frozenRubricKeyOf(submission) {
  if (!submission) return ''
  const rid = String(submission.rubric_id || '').trim()
  const rv = submission.rubric_version
  if (!rid || rv === undefined || rv === null || rv === '') return ''
  return rid + '@' + rv
}

export {
  sampleFor,
  statusTagClass,
  statusTagColor,
  formatOptionTime,
  submissionOptionLabel,
  displaySubmissionItems,
  SlicePageThumb,
  frozenRubricKeyOf
}
