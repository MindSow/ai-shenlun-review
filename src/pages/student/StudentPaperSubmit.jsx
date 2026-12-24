/**
 * 学员 —— 整份提交面板：选择整卷作答图片 + 提交整卷。
 *
 * 口径（v0.1.181）：
 * - 图片选择后**只缓存在当前浏览器页面**（React state + sessionStorage 尽力缓存），不写入数据库；
 *   未点击「提交整卷」前不会创建提交记录、不会上传图片；
 * - 点击「提交整卷」后才依次：创建整卷提交 → 逐页上传 → 逐页由视觉模型判断方向/识别题目与裁切 → 按题切分提交；
 *   中途失败会清理本次创建的提交记录并明确提示原因，不做尺寸猜测或页序兜底；
 * - 学员端不展示逐题作答/切片，只展示题目与提交记录（含删除）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Card, Space, Tag, Typography, Upload } from 'antd'
import {
  CloudUploadOutlined,
  DeleteOutlined,
  SendOutlined,
  UploadOutlined
} from '@ant-design/icons'
import EmptyState from '../../components/EmptyState.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import InfoTip from '../../components/InfoTip.jsx'
import {
  addPaperSubmissionPage,
  checkPaperImageQuality,
  createPaperSubmission,
  removePaperSubmission,
  submitPaperSubmission
} from '../../lib/api.js'
import { compressAnswerImage } from '../../features/imaging/answerImage.js'
import { MAX_PAPER_PAGES } from '../../features/submission/paperSubmissionView.js'

function newUploadId() {
  return 'pu_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)
}

function errorOf(error, fallback) {
  return {
    code: (error && error.code) || 'PAPER_SUBMISSION_FAILED',
    message: (error && error.message) || fallback || '操作失败，请重试'
  }
}

function cacheKeyOf(paperKey) {
  return 'dsh:student-paper-local-pages:' + String(paperKey || '')
}

function readLocalCache(paperKey) {
  if (!paperKey || typeof window === 'undefined' || !window.sessionStorage) return []
  try {
    const raw = window.sessionStorage.getItem(cacheKeyOf(paperKey))
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item) =>
          item &&
          typeof item === 'object' &&
          typeof item.dataUrl === 'string' &&
          item.dataUrl.indexOf('data:image/') === 0 &&
          typeof item.key === 'string'
      )
      .map((item) => ({
        key: String(item.key),
        name: String(item.name || '整卷作答照片'),
        dataUrl: String(item.dataUrl),
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
        size: Number(item.size) || 0
      }))
  } catch (error) {
    return []
  }
}

function writeLocalCache(paperKey, pages) {
  if (!paperKey || typeof window === 'undefined' || !window.sessionStorage) return
  try {
    if (!Array.isArray(pages) || pages.length === 0) {
      window.sessionStorage.removeItem(cacheKeyOf(paperKey))
    } else {
      window.sessionStorage.setItem(cacheKeyOf(paperKey), JSON.stringify(pages))
    }
  } catch (error) {
    // 浏览器存储配额不足时忽略：图片仍保留在当前页面内存中，仅刷新后丢失
  }
}

export default function StudentPaperSubmit({ paperKey, paperTitle, fallbackQuestions, view, loading, error, onReload, onNavigate }) {
  const missingQuestions = Array.isArray(view && view.missing_questions) ? view.missing_questions : []
  const [localPages, setLocalPages] = useState(() => readLocalCache(paperKey))
  const [busy, setBusy] = useState('')
  const [progress, setProgress] = useState('')
  const [notice, setNotice] = useState(null)
  const [actionError, setActionError] = useState(null)
  const busyRef = useRef(false)

  const publishedCount = useMemo(() => {
    const fromView = Array.isArray(view && view.questions) ? view.questions : []
    const source = fromView.length ? fromView : Array.isArray(fallbackQuestions) ? fallbackQuestions : []
    return source.filter((q) => q && q.published !== false).length
  }, [view, fallbackQuestions])

  const allPublished = missingQuestions.length === 0
  const pageList = localPages

  const loadedKeyRef = useRef(paperKey)

  // 切换试卷时重新读取该试卷的本页缓存（先于写缓存判断，避免把上一份试卷的图片写到新试卷缓存）
  useEffect(() => {
    if (loadedKeyRef.current === paperKey) return
    loadedKeyRef.current = paperKey
    setLocalPages(readLocalCache(paperKey))
    setNotice(null)
    setActionError(null)
  }, [paperKey])

  // 本页图片缓存（仅浏览器端；不写数据库）；仅当 localPages 属于当前试卷时写回
  useEffect(() => {
    if (loadedKeyRef.current !== paperKey) return
    writeLocalCache(paperKey, localPages)
  }, [paperKey, localPages])

  const handleUploadFiles = useCallback(
    async (fileList) => {
      if (busyRef.current) return
      const files = Array.from(fileList || []).filter((file) => file && String(file.type || '').startsWith('image/'))
      setNotice(null)
      setActionError(null)
      if (!allPublished) {
        setActionError({
          code: 'PAPER_NOT_FULLY_PUBLISHED',
          message: '本卷尚未全部发布给班级，不能整份提交；请联系老师先整套发布本卷'
        })
        return
      }
      if (!files.length) {
        setActionError({ code: 'INVALID_IMAGE', message: '请选择图片文件（JPG / PNG / WebP）' })
        return
      }
      if (pageList.length >= MAX_PAPER_PAGES) {
        setActionError({
          code: 'PAGE_LIMIT_EXCEEDED',
          message: `整卷提交最多选择 ${MAX_PAPER_PAGES} 页作答图片`
        })
        return
      }
      busyRef.current = true
      setBusy('upload')
      try {
        const next = localPages.slice()
        let skipped = 0
        for (let i = 0; i < files.length; i += 1) {
          if (next.length >= MAX_PAPER_PAGES) {
            skipped = files.length - i
            break
          }
          const file = files[i]
          setProgress(`正在压缩整卷图片（${i + 1} / ${files.length}）：${file.name || '图片'}…`)
          const compressed = await compressAnswerImage(file)
          next.push({
            key: newUploadId(),
            name: file.name || '整卷作答照片',
            dataUrl: compressed.dataUrl,
            width: compressed.width,
            height: compressed.height,
            size: compressed.bytes
          })
        }
        setLocalPages(next)
        setNotice({
          tone: skipped ? 'warn' : 'info',
          text: skipped
            ? `已选择 ${next.length} 页（超出上限的 ${skipped} 张未加入）；图片只缓存在当前页面，点击「提交整卷」后才会写入数据库并处理。`
            : `已选择 ${next.length} 页作答图片（仅缓存在当前页面，尚未写入数据库）；确认无误后点击「提交整卷」。`
        })
      } catch (uploadError) {
        setActionError(errorOf(uploadError, '读取整卷作答图片失败'))
      } finally {
        busyRef.current = false
        setBusy('')
        setProgress('')
      }
    },
    [allPublished, localPages, pageList.length]
  )

  function handleRemoveLocal(pageKeyValue) {
    if (busyRef.current) return
    setActionError(null)
    setNotice(null)
    setLocalPages((prev) => prev.filter((page) => page.key !== pageKeyValue))
  }

  async function handleSubmitPaper() {
    if (busyRef.current) return
    setNotice(null)
    setActionError(null)
    if (!allPublished) {
      setActionError({ code: 'PAPER_NOT_FULLY_PUBLISHED', message: '本卷尚未全部发布给班级，不能整份提交' })
      return
    }
    if (!localPages.length) {
      setActionError({ code: 'NO_PAGES', message: '请先选择整卷作答图片，再提交' })
      return
    }
    busyRef.current = true
    setBusy('submit')
    setActionError(null)
    let parentId = ''
    try {
      // 第一步：提交前只做清晰度/曝光/分辨率等质量检查（不写库、不触发后台处理）
      for (let i = 0; i < localPages.length; i += 1) {
        const page = localPages[i]
        setProgress(`正在检查第 ${i + 1} / ${localPages.length} 页清晰度…`)
        try {
          await checkPaperImageQuality(page.dataUrl)
        } catch (qualityError) {
          const message = (qualityError && qualityError.message) || '图片质量不符合识别要求，请重拍'
          throw Object.assign(new Error(`第 ${i + 1} / ${localPages.length} 页：${message}`), {
            code: (qualityError && qualityError.code) || 'IMAGE_QUALITY_REJECTED'
          })
        }
      }
      // 第二步：检查通过才写入数据库（图片页 + 提交记录），并进入后台处理队列
      const viewParent = view && view.parent && typeof view.parent === 'object' ? view.parent : null
      if (viewParent && String(viewParent.state || '') === 'draft' && (viewParent.id || viewParent._id)) {
        try {
          await removePaperSubmission(String(viewParent.id || viewParent._id))
        } catch (cleanupError) {
          /* 清理旧草稿失败不阻断本次提交，后续 create 可能复用旧草稿 */
        }
      }
      setProgress('正在创建整卷提交并保存图片…')
      const created = await createPaperSubmission(paperKey)
      parentId = String((created && (created.id || created._id)) || '')
      if (!parentId) {
        throw Object.assign(new Error('创建整卷提交未返回提交 ID'), { code: 'PAPER_SUBMISSION_ID_MISSING' })
      }
      for (let i = 0; i < localPages.length; i += 1) {
        const page = localPages[i]
        setProgress(`正在保存整卷第 ${i + 1} / ${localPages.length} 页…`)
        const added = await addPaperSubmissionPage(parentId, {
          upload_id: page.key,
          name: page.name,
          image_data: page.dataUrl,
          width: page.width,
          height: page.height
        })
        const pageId = String((added && (added.page_id || added.id)) || '')
        if (!pageId) {
          throw Object.assign(new Error(`第 ${i + 1} 页保存未返回页面 ID`), { code: 'PAPER_PAGE_ID_MISSING' })
        }
      }
      setProgress('正在提交整卷…')
      const result = await submitPaperSubmission(
        parentId,
        '学员整卷提交：图片质量检查通过，已保存入库并进入后台处理队列'
      )
      const pageCount = Number(result && result.page_count) || localPages.length
      setLocalPages([])
      writeLocalCache(paperKey, [])
      await onReload()
      setNotice({
        tone: 'success',
        text: `整卷已提交成功（共 ${pageCount} 页）。后台会自动完成方向判断和按题切图，可在下方「提交记录」查看；无需停留本页。`
      })
    } catch (submitError) {
      // 质量检查未通过时尚未写库；写库中途失败则清理本次新建记录，本地已选图片保留可重试
      if (parentId) {
        try {
          await removePaperSubmission(parentId)
        } catch (cleanupError) {
          /* 清理失败时由提交记录列表兜底展示并可手动删除 */
        }
      }
      setActionError(errorOf(submitError, '提交整卷失败，请重试'))
    } finally {
      busyRef.current = false
      setBusy('')
      setProgress('')
    }
  }

  return (
    <Card
      className="student-paper__submit"
      title={
        <Space size={8} wrap>
          <CloudUploadOutlined style={{ color: '#1677ff' }} />
          <span>整份提交（上传整卷图片即可）</span>
          <InfoTip title="整份提交说明">
            {'学员只需选择整卷作答图片并点击「提交整卷」：图片在选择后仅缓存在当前浏览器页面，不写入数据库；点击「提交整卷」后才会保存并统一由视觉模型处理——判断图片方向并转正（侧拍/倒置，不做尺寸猜测）、识别每页包含哪些题目并归入对应题目（一图多题自动按题裁切，两张图同一题自动按上传顺序拼接）、自动切分加载；之后由老师按整份试卷逐题 OCR 转写与批阅，全部题目终审后生成整卷报告。若视觉模型未配置或识别失败，会明确提示原因并阻止提交。'}
          </InfoTip>
        </Space>
      }
      extra={
        <Space size={6} wrap>
          {publishedCount > 0 ? <Tag>{publishedCount} 题</Tag> : null}
          {pageList.length > 0 ? (
            <Tag color="orange">已选 {pageList.length} 页 · 未提交</Tag>
          ) : (
            <Tag>未选择图片</Tag>
          )}
        </Space>
      }
    >
      {loading && !view ? (
        <Typography.Text type="secondary">正在读取整卷提交状态…</Typography.Text>
      ) : null}

      {error ? (
        <ErrorBanner error={error} title="整卷提交状态加载失败" onRetry={onReload} />
      ) : null}

      {missingQuestions.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={`本卷还有 ${missingQuestions.length} 道题尚未发布给班级，整份提交暂不可用`}
          description="请联系老师先整套发布本卷后再使用整份提交。"
        />
      ) : null}

      {actionError ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message={actionError.message}
          description={actionError.code ? `错误码：${actionError.code}` : undefined}
          closable
          onClose={() => setActionError(null)}
        />
      ) : null}

      {notice ? (
        <Alert
          type={notice.tone === 'success' ? 'success' : notice.tone === 'warn' ? 'warning' : 'info'}
          showIcon
          style={{ marginBottom: 12 }}
          message={notice.text}
          closable
          onClose={() => setNotice(null)}
        />
      ) : null}

      <Space wrap style={{ marginBottom: 12 }}>
        <Upload
          multiple
          accept="image/*"
          showUploadList={false}
          disabled={Boolean(busy) || !allPublished}
          beforeUpload={(file, fileList) => {
            handleUploadFiles(fileList)
            return false
          }}
        >
          <Button
            type="primary"
            icon={<UploadOutlined />}
            loading={busy === 'upload'}
            disabled={!allPublished}
          >
            上传整卷作答图片（可多选）
          </Button>
        </Upload>
        <Button
          type="primary"
          icon={<SendOutlined />}
          loading={busy === 'submit'}
          disabled={Boolean(busy) || pageList.length === 0}
          onClick={handleSubmitPaper}
        >
          提交整卷
        </Button>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          已选择 {pageList.length} / {MAX_PAPER_PAGES} 页；图片仅缓存在本页，点击「提交整卷」后才写入数据库。
        </Typography.Text>
      </Space>

      {progress ? (
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          {progress}
        </Typography.Paragraph>
      ) : null}

      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 10 }}
        message="未提交前只缓存在本页浏览器，不会写入数据库"
        description="点击「提交整卷」后先检查每页清晰度/曝光/分辨率：不符合的会提示具体原因与页号，不写入数据库；全部通过才保存入库并进入后台处理队列，方向判断、识别题目与按题切图由后台完成，学员无需停留等待。刷新或关闭页面可能丢失未提交的图片。"
      />

      {pageList.length === 0 ? (
        <EmptyState
          message="还没有选择整卷作答图片"
          hint="点击「上传整卷作答图片」一次选择整套试卷的作答照片，确认无误后再点「提交整卷」。"
        />
      ) : (
        <div className="student-paper__pages">
          {pageList.map((page, index) => (
            <div className="student-paper__page student-paper__page-card" key={page.key}>
              <img
                src={page.dataUrl}
                alt={`整卷作答第 ${index + 1} 页`}
                className="student-paper__page-img"
              />
              <Space size={4} wrap style={{ marginBottom: 6 }}>
                <Tag>第 {index + 1} 页</Tag>
              </Space>
              <Button
                size="small"
                danger
                icon={<DeleteOutlined />}
                disabled={Boolean(busy)}
                onClick={() => handleRemoveLocal(page.key)}
              >
                删除本页
              </Button>
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}
