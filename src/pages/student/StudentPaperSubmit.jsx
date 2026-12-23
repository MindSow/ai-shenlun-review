/**
 * 学员 —— 整份提交面板：学员只负责上传整卷作答图片并点击提交，其余全部由系统自动处理。
 *
 * 系统自动处理（提交时后端完成，学员端不出现旋转/裁剪/选题目等操作）：
 * 1. 逐页判断图片方向（视觉模型优先、按横竖尺寸兜底），侧着/倒着自动转正；
 * 2. 识别每页包含哪些题目：一图多题自动按题裁切区域归属，两图一题自动按上传顺序拼接；
 * 3. 按题生成切分子提交并加载到各题下方，老师按整份试卷逐题 OCR 转写与批阅；
 * 4. 全部题目终审后生成整卷报告。图片水印由 OCR 提示词忽略，不要求学员处理。
 *
 * 同时保留逐题提交（下方每题卡片里的 StudentAnswerBox）。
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
  autoProcessPaperPage,
  createPaperSubmission,
  removePaperSubmissionPage,
  submitPaperSubmission
} from '../../lib/api.js'
import { compressAnswerImage } from '../../features/imaging/answerImage.js'
import { usePageImages } from '../../features/imaging/pageImages.js'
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

export default function StudentPaperSubmit({ paperKey, paperTitle, fallbackQuestions, view, loading, error, onReload, onNavigate }) {
  const parent = view && view.parent ? view.parent : null
  const parentId = parent ? String(parent.id || parent._id || '') : ''
  const missingQuestions = Array.isArray(view && view.missing_questions) ? view.missing_questions : []
  const children = Array.isArray(view && view.children) ? view.children : []
  const pageList = useMemo(() => {
    const list = Array.isArray(view && view.parent_pages) ? view.parent_pages.filter(Boolean) : []
    return list
      .filter((p) => p && (p.image_data || p.has_image !== false))
      .slice()
      .sort((a, b) => (Number(a.upload_seq || a.page_no) || 0) - (Number(b.upload_seq || b.page_no) || 0))
  }, [view])
  // 页面元数据不再携带 base64 图片本体，按页懒加载并缓存
  const pageImages = usePageImages(pageList)

  const [busy, setBusy] = useState('')
  const [progress, setProgress] = useState('')
  const [notice, setNotice] = useState(null)
  const [actionError, setActionError] = useState(null)
  const [confirmRemoveId, setConfirmRemoveId] = useState('')
  const busyRef = useRef(false)

  const publishedCount = useMemo(() => {
    const fromView = Array.isArray(view && view.questions) ? view.questions : []
    const source = fromView.length ? fromView : Array.isArray(fallbackQuestions) ? fallbackQuestions : []
    return source.filter((q) => q && q.published !== false).length
  }, [view, fallbackQuestions])

  const parentState = parent ? String(parent.state || '') : ''
  const isSubmitted = Boolean(parent) && Boolean(parentState) && parentState !== 'draft'
  const isDraft = Boolean(parent) && parentState === 'draft'
  const allPublished = missingQuestions.length === 0
  const pageKey = pageList.map((p) => p.page_id || p._id || p.id).join('|')

  useEffect(() => {
    if (confirmRemoveId && !pageList.some((p) => String(p.page_id || p._id || p.id) === confirmRemoveId)) {
      setConfirmRemoveId('')
    }
  }, [pageKey])

  const handleUploadFiles = useCallback(
    async (fileList) => {
      if (busyRef.current) return
      const files = Array.from(fileList || []).filter((file) => file && String(file.type || '').startsWith('image/'))
      setNotice(null)
      setActionError(null)
      if (!allPublished) {
        setActionError({
          code: 'PAPER_NOT_FULLY_PUBLISHED',
          message: '本卷尚未全部发布给班级，不能整份提交；请先使用下方逐题提交'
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
          message: `整卷提交最多上传 ${MAX_PAPER_PAGES} 页作答图片`
        })
        return
      }
      busyRef.current = true
      setBusy('upload')
      try {
        let sid = parentId
        if (!sid) {
          setProgress('正在创建整卷提交草稿…')
          const created = await createPaperSubmission(paperKey)
          sid = String((created && (created.id || created._id)) || '')
          if (!sid) throw Object.assign(new Error('创建整卷提交草稿未返回提交 ID'), { code: 'PAPER_SUBMISSION_ID_MISSING' })
        }
        let count = pageList.length
        let skipped = 0
        for (let i = 0; i < files.length; i += 1) {
          if (count >= MAX_PAPER_PAGES) {
            skipped = files.length - i
            break
          }
          const file = files[i]
          setProgress(`正在压缩整卷图片（${i + 1} / ${files.length}）：${file.name || '图片'}…`)
          const compressed = await compressAnswerImage(file)
          setProgress(`正在上传整卷第 ${count + 1} 页…`)
          await addPaperSubmissionPage(sid, {
            upload_id: newUploadId(),
            name: file.name || '整卷作答照片',
            image_data: compressed.dataUrl,
            width: compressed.width,
            height: compressed.height
          })
          count += 1
        }
        await onReload()
        setNotice({
          tone: skipped ? 'warn' : 'success',
          text: skipped
            ? `已上传 ${count} 页；超出上限的 ${skipped} 张未上传（每次整卷提交最多 ${MAX_PAPER_PAGES} 页）。`
            : `已上传 ${count} 页作答图片。确认无误后点击「提交整卷」，系统会自动处理方向、题目归属与切分。`
        })
      } catch (uploadError) {
        setActionError(errorOf(uploadError, '上传整卷作答图片失败'))
      } finally {
        busyRef.current = false
        setBusy('')
        setProgress('')
      }
    },
    [allPublished, pageList.length, parentId, paperKey, onReload]
  )

  async function handleRemovePage(page) {
    if (busyRef.current) return
    const pid = String(page.page_id || page._id || page.id || '')
    if (!pid) return
    busyRef.current = true
    setBusy('remove')
    setActionError(null)
    setNotice(null)
    try {
      await removePaperSubmissionPage(pid)
      setConfirmRemoveId('')
      await onReload()
      setNotice({ tone: 'success', text: '已删除该页图片。' })
    } catch (removeError) {
      setActionError(errorOf(removeError, '删除整卷图片失败'))
    } finally {
      busyRef.current = false
      setBusy('')
    }
  }

  async function handleSubmitPaper() {
    if (busyRef.current) return
    setNotice(null)
    setActionError(null)
    if (!parentId || pageList.length === 0) {
      setActionError({ code: 'NO_PAGES', message: '请先上传整卷作答图片，再提交' })
      return
    }
    busyRef.current = true
    setBusy('submit')
    setProgress('正在逐页识别图片方向与所属题目，请稍候…')
    try {
      // 逐页预处理：每次只让后端处理一页（判断方向/转正 + 识别题目归属），
      // 单次请求短，避免一次提交内连续等多次模型响应触发网关/函数超时（HTTP 524）。
      const pageIds = pageList
        .map((page) => String(page.page_id || page._id || page.id || ''))
        .filter(Boolean)
      for (let i = 0; i < pageIds.length; i += 1) {
        setProgress(`正在识别第 ${i + 1} / ${pageIds.length} 页：判断图片方向并识别所属题目…`)
        try {
          await autoProcessPaperPage(parentId, pageIds[i])
        } catch (pageError) {
          // 单页识别失败不阻断：后续提交时后端会用本地尺寸兜底并提示老师核对
        }
      }
      setProgress('正在按题切分并提交整卷…')
      const result = await submitPaperSubmission(parentId, '学员整卷提交：上传完成，由系统自动判断方向、识别题目并切分')
      const auto = result && result.auto_processing && typeof result.auto_processing === 'object' ? result.auto_processing : null
      const questionCount = Number(result && result.question_count) || children.length || publishedCount
      const pageCount = Number(result && result.page_count) || pageList.length
      const uncertain = auto && Number(auto.uncertain_pages) > 0 ? Number(auto.uncertain_pages) : 0
      await onReload()
      setNotice({
        tone: uncertain > 0 ? 'warn' : 'success',
        text:
          `整卷已提交：系统已处理 ${pageCount} 页图片并归入 ${questionCount} 题` +
          (uncertain > 0
            ? `；其中 ${uncertain} 页未配置视觉模型、按页序自动归类，已提示老师批阅时核对。`
            : '。') +
          '各题下方已加载本题作答图片，等待老师逐题 OCR 转写与批阅。'
      })
    } catch (submitError) {
      setActionError(errorOf(submitError, '提交整卷失败'))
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
            {'两种提交方式任选：\n① 整份提交：学员只需上传整卷作答图片并点击「提交整卷」，其余全部由系统自动处理——自动判断图片方向并转正（侧拍/倒置）、自动识别每页包含哪些题目并归入对应题目（一图多题自动按题裁切，两张图同一题自动按上传顺序拼接）、自动切分并加载到各题下方；之后由老师按整份试卷逐题 OCR 转写与批阅，全部题目终审后生成整卷报告。图片上的水印由 OCR 忽略，学员无需裁剪。\n② 逐题提交：直接在下方每题卡片里单独上传并提交（整卷与逐题互不影响）。'}
          </InfoTip>
        </Space>
      }
      extra={
        <Space size={6} wrap>
          {publishedCount > 0 ? <Tag>{publishedCount} 题</Tag> : null}
          {isSubmitted ? (
            <Tag color="green">已提交整卷 · 待老师批阅</Tag>
          ) : isDraft ? (
            <Tag color="orange">已上传 {pageList.length} 页 · 未提交</Tag>
          ) : (
            <Tag>未上传</Tag>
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
          description="可先使用下方逐题提交；或请老师先整套发布本卷，再回来使用整份提交。"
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

      {isSubmitted ? (
        <>
          <Alert
            type="success"
            showIcon
            style={{ marginBottom: 12 }}
            message={`整卷已提交（${children.length || Number(parent.question_count) || publishedCount} 题 / ${pageList.length} 页）`}
            description="系统已完成图片方向处理与题目归属切分，各题下方已加载本题作答图片；等待老师逐题 OCR 转写与批阅。全部题目老师终审后，可在「我的报告」查看整卷报告。"
          />
          <Space wrap>
            <Button type="primary" onClick={() => onNavigate && onNavigate('#/student/reports')}>
              查看我的报告
            </Button>
            <Button onClick={onReload}>刷新整卷状态</Button>
          </Space>
        </>
      ) : (
        <>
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
              disabled={Boolean(busy) || !parentId || pageList.length === 0}
              onClick={handleSubmitPaper}
            >
              提交整卷
            </Button>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              已上传 {pageList.length} / {MAX_PAPER_PAGES} 页；只需上传并提交，方向校正、题目识别与切分全部由系统自动完成。
            </Typography.Text>
          </Space>

          {progress ? (
            <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
              {progress}
            </Typography.Paragraph>
          ) : null}

          {pageList.length === 0 ? (
            <EmptyState
              message="还没有上传整卷作答图片"
              hint="点击「上传整卷作答图片」一次选择整套试卷的作答照片，再点「提交整卷」；系统会自动完成图片转正、题目归属识别与按题切分。也可以直接使用下方逐题提交。"
            />
          ) : (
            <>
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 10 }}
                message="提交后系统自动处理，无需手动旋转、裁剪或选择题目"
                description="系统会自动判断每页方向并转正；识别一张图里包含的多道题或同一题跨多张图的情况，按题切分到各题下方；图片上的水印由识别环节忽略。如某页传错，可在提交前删除该页。"
              />

              <div className="student-paper__pages">
                {pageList.map((page, index) => {
                  const pid = String(page.page_id || page._id || page.id || `page-${index + 1}`)
                  const pageLabel = page.upload_seq || page.page_no || index + 1
                  const confirming = confirmRemoveId === pid
                  const pageSrc = pageImages[pid] || page.image_data || ''
                  return (
                    <div className="student-paper__page student-paper__page-card" key={pid}>
                      {pageSrc ? (
                        <img
                          src={pageSrc}
                          alt={`整卷作答第 ${pageLabel} 页`}
                          className="student-paper__page-img"
                        />
                      ) : (
                        <Typography.Text type="secondary" style={{ display: 'block', padding: '24px 0', textAlign: 'center' }}>
                          第 {pageLabel} 页图片加载中…
                        </Typography.Text>
                      )}
                      <Space size={4} wrap style={{ marginBottom: 6 }}>
                        <Tag>第 {pageLabel} 页</Tag>
                      </Space>
                      {confirming ? (
                        <Space wrap>
                          <Typography.Text type="danger" style={{ fontSize: 12 }}>
                            确认删除第 {pageLabel} 页？
                          </Typography.Text>
                          <Button
                            size="small"
                            danger
                            loading={busy === 'remove'}
                            onClick={() => handleRemovePage(page)}
                          >
                            确认删除
                          </Button>
                          <Button size="small" disabled={Boolean(busy)} onClick={() => setConfirmRemoveId('')}>
                            取消
                          </Button>
                        </Space>
                      ) : (
                        <Button
                          size="small"
                          danger
                          icon={<DeleteOutlined />}
                          disabled={Boolean(busy)}
                          onClick={() => setConfirmRemoveId(pid)}
                        >
                          删除本页
                        </Button>
                      )}
                    </div>
                  )
                })}
              </div>

              <Space wrap style={{ marginTop: 12 }}>
                <Button
                  type="primary"
                  icon={<SendOutlined />}
                  loading={busy === 'submit'}
                  disabled={Boolean(busy) || !parentId || pageList.length === 0}
                  onClick={handleSubmitPaper}
                >
                  提交整卷
                </Button>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  提交后由老师按整份试卷逐题 OCR 转写与批阅；全部题目终审后生成整卷报告。
                </Typography.Text>
              </Space>
            </>
          )}
        </>
      )}
    </Card>
  )
}
