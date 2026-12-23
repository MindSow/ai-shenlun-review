/**
 * 学员 —— 整卷切分到本题的作答切片（加载在各题卡片内）。
 *
 * 阅读顺序：整卷图片已按题目切分 → 本题下面显示本题的作答图片；
 * 老师会在批阅时逐题点击 OCR 转写，学员端只展示切片与状态、可补存草稿作答文字。
 */
import { useEffect, useState } from 'react'
import { Alert, Button, Input, Space, Tag, Typography } from 'antd'
import CroppedAnswerImage from '../../components/CroppedAnswerImage.jsx'
import { saveSubmissionAnswer } from '../../lib/api.js'
import { usePageImages } from '../../features/imaging/pageImages.js'
import { SUBMISSION_STATE, SUBMISSION_STATE_LABEL } from '../../lib/constants.js'

function pagesOf(child) {
  const pages = child && Array.isArray(child.pages) ? child.pages : []
  return pages
    .filter((page) => page && (page.image_data || page.has_image !== false))
    .slice()
    .sort((a, b) => (Number(a.page_no) || 0) - (Number(b.page_no) || 0))
}

export default function StudentPaperSlice({ child }) {
  const childId = child ? String(child.id || child._id || '') : ''
  const stateValue = child ? String(child.state || child.status || '') : ''
  const draft = stateValue === SUBMISSION_STATE.DRAFT
  const pages = pagesOf(child)
  const pageImages = usePageImages(pages)
  const [text, setText] = useState((child && child.answer_text) || '')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    setText((child && child.answer_text) || '')
  }, [childId])

  async function handleSaveText() {
    if (!childId || saving) return
    setSaving(true)
    setNotice(null)
    setError(null)
    try {
      await saveSubmissionAnswer(childId, text)
      setNotice('作答文字草稿已保存。')
    } catch (saveError) {
      setError((saveError && saveError.message) || '作答文字保存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  if (!child) return null

  const scoreText =
    child.final_score !== null && child.final_score !== undefined && child.final_score !== ''
      ? `${child.final_score} / ${child.max_score !== undefined && child.max_score !== null ? child.max_score : child.total_score || '—'}`
      : ''

  return (
    <div className="student-paper__slice">
      <Space size={6} wrap style={{ marginBottom: 8 }}>
        <Tag color="purple">整卷切分到本题</Tag>
        <Tag color="blue">{pages.length} 页作答图片</Tag>
        {stateValue ? (
          <Tag color={draft ? 'orange' : stateValue === SUBMISSION_STATE.FINAL_REVIEWED ? 'green' : 'processing'}>
            {SUBMISSION_STATE_LABEL[stateValue] || stateValue}
          </Tag>
        ) : null}
        {scoreText ? <Tag color="green">本题得分 {scoreText}</Tag> : null}
      </Space>

      {pages.length > 0 ? (
        <div className="student-paper__slice-pages">
          {pages.map((page, index) => {
            const pageKey = String(page._id || page.id || page.page_id || '')
            const pageSrc = pageImages[pageKey] || page.image_data || ''
            return (
            <div className="student-paper__slice-page" key={pageKey || index}>
              {pageSrc ? (
                <CroppedAnswerImage
                  page={Object.assign({}, page, { image_data: pageSrc })}
                  alt={`本题第 ${page.page_no || index + 1} 页`}
                  imageClassName="student-paper__slice-img"
                />
              ) : (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  本题第 {page.page_no || index + 1} 页图片加载中…
                </Typography.Text>
              )}
              <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                本题第 {page.page_no || index + 1} 页（整卷切分
                {page.source_page_no ? ` · 整卷第 ${page.source_page_no} 页` : ''}
                {page.crop ? ' · 已按本题裁切' : ''}）
              </Typography.Text>
            </div>
            )
          })}
        </div>
      ) : (
        <Typography.Text type="secondary">本题切片图片读取失败或为空，请联系老师核对整卷切分。</Typography.Text>
      )}

      {draft ? (
        <>
          <Typography.Paragraph type="secondary" style={{ margin: '8px 0 6px', fontSize: 12 }}>
            本题为整卷提交的切分草稿：可补充作答文字草稿；上传整卷图片后请在页面上方「整份提交」里提交整卷，由老师逐题点击 OCR 转写与批阅。
          </Typography.Paragraph>
          <Input.TextArea
            rows={3}
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="可选：补充本题作答文字草稿（老师 OCR 转写时可对照核对）"
          />
          <Space wrap style={{ marginTop: 8 }}>
            <Button loading={saving} onClick={handleSaveText} disabled={!childId}>
              保存本题作答文字草稿
            </Button>
            {childId ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                本题提交 ID：{childId}
              </Typography.Text>
            ) : null}
          </Space>
        </>
      ) : (
        <>
          {text.trim() ? (
            <Typography.Paragraph style={{ marginTop: 8, whiteSpace: 'pre-wrap' }}>
              {text}
            </Typography.Paragraph>
          ) : null}
          <Alert
            style={{ marginTop: 8 }}
            type={stateValue === SUBMISSION_STATE.FINAL_REVIEWED ? 'success' : 'info'}
            showIcon
            message={
              stateValue === SUBMISSION_STATE.FINAL_REVIEWED
                ? '老师已完成本题终审；全部题目终审后可查看整卷报告。'
                : '本题已提交，作答图片已加载；等待老师逐题点击 OCR 转写与批阅。'
            }
          />
        </>
      )}

      {error ? <Alert style={{ marginTop: 8 }} type="error" showIcon message={error} /> : null}
      {notice ? <Alert style={{ marginTop: 8 }} type="success" showIcon message={notice} /> : null}
    </div>
  )
}
