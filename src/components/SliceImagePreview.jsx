/**
 * 切片图片预览（灯箱）：只预览按题裁切后的切片图，不展示整页原图。
 *
 * 老师/管理员在整卷批阅、AI 初批里点击切片缩略图打开，可放大/缩小/适应窗口
 * 查看切片清晰度、裁切边界与文字内容；不提供切换整页原图的入口。
 * 纯展示组件：不请求数据、不修改图片。
 */
import { useEffect, useState } from 'react'
import { Button, Modal, Space, Tag, Typography } from 'antd'
import CroppedAnswerImage from './CroppedAnswerImage.jsx'

function formatBytes(dataUrl) {
  const text = String(dataUrl || '')
  const comma = text.indexOf(',')
  if (comma < 0) return ''
  const base64 = text.slice(comma + 1)
  const bytes = Math.floor((base64.length * 3) / 4)
  if (!bytes) return ''
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + ' MB'
  return Math.max(1, Math.round(bytes / 1024)) + ' KB'
}

export default function SliceImagePreview({ open, onClose, page, title }) {
  const source = page && typeof page === 'object' ? page : {}
  const imageData = String(source.image_data || '')
  const crop = source.crop && typeof source.crop === 'object' ? source.crop : null
  const width = Number(source.width) || 0
  const height = Number(source.height) || 0
  const pageKey = String(source._id || source.id || source.page_id || '')
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    if (!open) return
    setZoom(1)
  }, [open, pageKey])

  const heading = title || (source.page_no ? `切片图片 · 第 ${Number(source.page_no)} 页` : '切片图片')
  const bytesText = formatBytes(imageData)
  const cropText = crop
    ? `裁切区域 x${Math.round((Number(crop.x) || 0) * 100)}% y${Math.round((Number(crop.y) || 0) * 100)}% ${Math.round((Number(crop.width) || 0) * 100)}%×${Math.round((Number(crop.height) || 0) * 100)}%`
    : '整页范围（未裁切）'

  return (
    <Modal
      open={Boolean(open)}
      onCancel={onClose}
      footer={null}
      width="92%"
      style={{ top: 20 }}
      destroyOnClose
      title={
        <Space size={8} wrap>
          <span>{heading}</span>
          <Tag color="blue">切片预览</Tag>
          {source.source_page_no ? <Tag>来源：整卷第 {Number(source.source_page_no)} 页</Tag> : null}
          {source.source_has_original_image === false ? <Tag color="warning">原图缺失（旧版上传，边缘不可恢复）</Tag> : null}
        </Space>
      }
    >
      <Space size={8} wrap style={{ marginBottom: 10 }}>
        <Button size="small" disabled={zoom <= 1} onClick={() => setZoom((z) => Math.max(1, Math.round((z - 0.25) * 100) / 100))}>
          缩小
        </Button>
        <Button size="small" disabled={zoom >= 3} onClick={() => setZoom((z) => Math.min(3, Math.round((z + 0.25) * 100) / 100))}>
          放大
        </Button>
        <Button size="small" disabled={zoom === 1} onClick={() => setZoom(1)}>
          适应窗口
        </Button>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          缩放 {Math.round(zoom * 100)}%{width && height ? ` · 切片尺寸 ${width} × ${height}` : ''}
          {bytesText ? ` · 约 ${bytesText}` : ''} · {cropText}
        </Typography.Text>
      </Space>

      {imageData ? (
        <div
          style={{
            maxHeight: '74vh',
            overflow: 'auto',
            background: '#f5f5f5',
            border: '1px solid #f0f0f0',
            borderRadius: 8,
            padding: 8,
            textAlign: 'center'
          }}
        >
          <div style={{ width: `${zoom * 100}%`, minWidth: '100%', margin: '0 auto' }}>
            <CroppedAnswerImage
              page={source}
              alt={`${heading} 切片预览`}
              style={{ maxHeight: 'none' }}
              imgStyle={{ maxHeight: 'none' }}
            />
          </div>
        </div>
      ) : (
        <Typography.Text type="danger">该切片图片尚未加载，请先关闭后重试加载。</Typography.Text>
      )}

      <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0, fontSize: 12 }}>
        仅预览按题裁切后的切片图（不展示整页原图）；可放大核对切片边界与手写内容。
      </Typography.Paragraph>
    </Modal>
  )
}
