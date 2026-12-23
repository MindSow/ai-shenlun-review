/**
 * 学员作业卡片内的「拍照 / 选图上传作答」区。
 *
 * 流程（每一步都真实落库，绝不假装成功）：
 * 1. 选择/拍摄 1–6 张作答图片 → 浏览器压缩为 JPEG（answerImage.js）；
 * 2. 首次上传时创建草稿提交（submission.create），每页调 submission.page.add 写入
 *    submission_pages（含原图 base64、upload_id 幂等键、页序 page_no）；
 * 3. 学员端**不做 OCR**（学员只传图，避免不同手机/浏览器兼容问题）：图片上传落库后
 *    即可直接提交；作答文字可选手动填写，未填写时以图片为准；
 * 4. 学员点「提交批改」→ 保存作答文字（可空）→ transition(draft → queued_initial)，
 *    之后由老师在 AI 初批页调用云端 OCR 识别作答图片、核对文字并完成 AI 初批。
 *
 * 边界：
 * - 提交后作答文本与图片只读，不能改（更正走新的提交版本）；
 * - 上传失败时如实展示错误码与原因，保留已成功上传的页，不重复上传。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Card, Input, Space, Tag, Typography, Upload } from 'antd'
import { CameraOutlined, CloudUploadOutlined } from '@ant-design/icons'
import InfoTip from '../../components/InfoTip.jsx'
import ErrorBanner from '../../components/ErrorBanner.jsx'
import { addSubmissionPage, createSubmission, getSubmission, saveSubmissionAnswer, transition } from '../../lib/api.js'
import { SUBMISSION_STATE, SUBMISSION_STATE_LABEL } from '../../lib/constants.js'
import { compressAnswerImage } from '../../features/imaging/answerImage.js'

export const MAX_ANSWER_PAGES = 6

function newUploadId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'up_' + crypto.randomUUID().replace(/-/g, '')
    }
  } catch (error) {
    /* 落到下方回退 */
  }
  return 'up_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
}

function errorOf(error, fallbackCode, fallbackMessage) {
  return {
    code: (error && error.code) || fallbackCode,
    message: (error && error.message) || fallbackMessage,
    detail: (error && error.detail) || null
  }
}

export default function StudentAnswerBox({ item, onSubmissionChange }) {
  const assignmentId = String((item && (item.assignment_id || item._id || item.id)) || '')
  const initial =
    item && item.my_submission && typeof item.my_submission === 'object' ? item.my_submission : null

  const [submissionId, setSubmissionId] = useState(
    initial && initial.submission_id && initial.state === SUBMISSION_STATE.DRAFT
      ? String(initial.submission_id)
      : ''
  )
  const [stateValue, setStateValue] = useState(initial && initial.state ? String(initial.state) : '')
  const [pages, setPages] = useState([])
  const [answerText, setAnswerText] = useState('')
  const [busy, setBusy] = useState('')
  const [progress, setProgress] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const busyRef = useRef(false)
  const loadedForRef = useRef('')

  const notifyParent = useCallback(
    (patch) => {
      if (typeof onSubmissionChange === 'function') onSubmissionChange(patch)
    },
    [onSubmissionChange]
  )

  // 已有提交（草稿或已提交）：读取其作答页与作答文本回显
  const loadExisting = useCallback(
    async (sid) => {
      if (!sid || loadedForRef.current === sid) return
      loadedForRef.current = sid
      try {
        const data = await getSubmission(sid)
        const submission = data && data.submission ? data.submission : null
        const pageList = data && Array.isArray(data.pages) ? data.pages.filter(Boolean) : []
        if (submission && submission.state) setStateValue(String(submission.state))
        if (submission && typeof submission.answer_text === 'string') setAnswerText(submission.answer_text)
        const normalized = pageList
          .filter((p) => p && p.image_data)
          .map((p) => ({
            page_id: p._id || p.id || p.page_id || '',
            page_no: Number(p.page_no) || 0,
            image_data: String(p.image_data || ''),
            ocr_text: String(p.ocr_text || ''),
            name: String(p.name || ''),
            width: Number(p.width) || 0,
            height: Number(p.height) || 0
          }))
          .sort((a, b) => a.page_no - b.page_no)
        setPages(normalized)
        if (!submission || !String(submission.answer_text || '').trim()) {
          const fromPages = normalized
            .map((p) => p.ocr_text.trim())
            .filter(Boolean)
            .join('\n\n')
          if (fromPages) setAnswerText(fromPages)
        }
      } catch (loadError) {
        // 已提交提交读取失败只提示，不影响继续上传（上传会自己创建/复用草稿）
        setNotice({
          tone: 'warn',
          text: '读取已上传的作答记录失败：' + ((loadError && loadError.message) || '未知错误')
        })
      }
    },
    []
  )

  useEffect(() => {
    const sid = initial && initial.submission_id ? String(initial.submission_id) : ''
    if (sid) loadExisting(sid)
  }, [initial, loadExisting])

  // 只有「草稿」或「尚未创建提交」时允许上传/修改；已提交（待初批及之后）一律只读
  const readonly = Boolean(stateValue) && stateValue !== SUBMISSION_STATE.DRAFT

  async function ensureDraft() {
    if (submissionId) return submissionId
    try {
      const created = await createSubmission(assignmentId, answerText.trim())
      const sid = String((created && (created._id || created.id)) || '')
      if (!sid) {
        throw Object.assign(new Error('创建作答草稿成功但未返回提交 ID'), { code: 'SUBMISSION_ID_MISSING' })
      }
      loadedForRef.current = sid
      setSubmissionId(sid)
      setStateValue(SUBMISSION_STATE.DRAFT)
      notifyParent({ submission_id: sid, state: SUBMISSION_STATE.DRAFT, page_count: pages.length })
      return sid
    } catch (createError) {
      const existingId =
        createError && createError.detail && createError.detail.submission_id
          ? String(createError.detail.submission_id)
          : ''
      if (createError && createError.code === 'SUBMISSION_DRAFT_EXISTS' && existingId) {
        loadedForRef.current = existingId
        setSubmissionId(existingId)
        setStateValue(SUBMISSION_STATE.DRAFT)
        notifyParent({ submission_id: existingId, state: SUBMISSION_STATE.DRAFT, page_count: pages.length })
        await loadExisting(existingId)
        return existingId
      }
      throw createError
    }
  }

  async function handleUpload(fileList) {
    if (busyRef.current) return
    const files = Array.from(fileList || [])
    if (!files.length) return
    if (readonly) {
      setError({ code: 'SUBMISSION_FINISHED', message: '本次作答已提交，不能再追加图片或修改文字' })
      return
    }
    const accepted = []
    const skipped = []
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]
      if (file && typeof file.type === 'string' && file.type.startsWith('image/')) accepted.push(file)
      else skipped.push((file && file.name) || '未命名文件')
    }
    if (skipped.length) {
      setNotice({ tone: 'warn', text: `已忽略非图片文件：${skipped.join('、')}` })
    }
    if (!accepted.length) return

    busyRef.current = true
    setError(null)
    setNotice(null)
    setBusy('upload')
    let currentPages = pages.slice()
    let currentText = answerText
    let sid = submissionId
    try {
      for (let i = 0; i < accepted.length; i += 1) {
        if (currentPages.length >= MAX_ANSWER_PAGES) {
          setNotice({ tone: 'warn', text: `每次提交最多上传 ${MAX_ANSWER_PAGES} 页作答图片，其余图片未上传。` })
          break
        }
        const file = accepted[i]
        const label = file.name || `第 ${i + 1} 张`
        setProgress(`正在压缩图片（${i + 1} / ${accepted.length}）：${label}…`)
        const compressed = await compressAnswerImage(file)

        setProgress(`正在创建/确认作答草稿…`)
        sid = await ensureDraft()

        const uploadId = newUploadId()
        setProgress(`正在上传第 ${currentPages.length + 1} 页图片…`)
        const uploaded = await addSubmissionPage(sid, {
          upload_id: uploadId,
          name: file.name || '作答照片',
          image_data: compressed.dataUrl,
          width: compressed.width,
          height: compressed.height
        })

        // 学员只传图：不在学员端做 OCR；识别由老师在 AI 初批页按云端 OCR 完成并核对
        const nextPage = {
          page_id: uploaded.page_id || '',
          page_no: Number(uploaded.page_no) || currentPages.length + 1,
          image_data: compressed.dataUrl,
          ocr_text: '',
          name: file.name || '作答照片',
          width: compressed.width,
          height: compressed.height
        }
        currentPages = currentPages.concat([nextPage]).sort((a, b) => a.page_no - b.page_no)
        setPages(currentPages)
        setBusy('upload')
        notifyParent({ submission_id: sid, state: SUBMISSION_STATE.DRAFT, page_count: currentPages.length })
      }
    } catch (uploadError) {
      setError(errorOf(uploadError, 'UPLOAD_FAILED', '上传作答图片失败'))
    } finally {
      busyRef.current = false
      setBusy('')
      setProgress('')
    }
  }

  async function handleSaveText() {
    if (busyRef.current || readonly) return
    busyRef.current = true
    setError(null)
    setNotice(null)
    setBusy('save')
    try {
      const sid = await ensureDraft()
      const text = answerText.trim()
      await saveSubmissionAnswer(sid, text)
      notifyParent({ submission_id: sid, state: SUBMISSION_STATE.DRAFT, page_count: pages.length })
      setNotice({ tone: 'ok', text: '作答文字已保存。' })
    } catch (saveError) {
      setError(errorOf(saveError, 'ANSWER_SAVE_FAILED', '保存作答文字失败'))
    } finally {
      busyRef.current = false
      setBusy('')
    }
  }

  async function handleSubmit() {
    if (busyRef.current) return
    if (readonly) return
    const text = answerText.trim()
    if (!submissionId && pages.length === 0 && !text) {
      setError({
        code: 'NO_ANSWER_CONTENT',
        message: '还没有作答内容：请先拍照/选择作答图片，或填写作答文字后再提交。'
      })
      return
    }
    busyRef.current = true
    setError(null)
    setNotice(null)
    setBusy('submit')
    try {
      let sid = submissionId
      if (!sid) sid = await ensureDraft()
      await saveSubmissionAnswer(sid, text)
      setProgress('正在提交给老师批改…')
      await transition(sid, SUBMISSION_STATE.QUEUED_INITIAL, '学员提交作答，等待 AI 初批与老师校对')
      setStateValue(SUBMISSION_STATE.QUEUED_INITIAL)
      notifyParent({
        submission_id: sid,
        state: SUBMISSION_STATE.QUEUED_INITIAL,
        page_count: pages.length
      })
      setNotice({
        tone: 'ok',
        text: '已提交，等待老师进行 AI 初始批改与人工校对；结果可在「我的报告」查看。'
      })
    } catch (submitError) {
      setError(errorOf(submitError, 'SUBMIT_FAILED', '提交失败'))
    } finally {
      busyRef.current = false
      setBusy('')
      setProgress('')
    }
  }

  const statusLabel = stateValue ? SUBMISSION_STATE_LABEL[stateValue] || stateValue : '未提交'

  return (
    <Card
      size="small"
      style={{ marginTop: 14, background: '#fafcff' }}
      title={
        <Space size={6} wrap>
          <span>作答图片（拍照 / 选图上传）</span>
          <InfoTip title="作答上传说明">
            在题目下方拍照或选图上传手写作答（最多 {MAX_ANSWER_PAGES} 页）。图片会上传到你的提交记录并保存在服务端；
            你只需上传图片并提交，老师在 AI 初批前会用云端 OCR 识别文字并对照图片核对（手写体可能有误差）。
            也可在下方手动填写/修改作答文字；提交后作答内容只读，不能修改。
          </InfoTip>
        </Space>
      }
      extra={
        <Space size={6} wrap>
          <Tag color={stateValue === SUBMISSION_STATE.DRAFT ? 'default' : stateValue ? 'blue' : 'default'}>
            {statusLabel}
          </Tag>
          <Tag>
            已上传 {pages.length} / {MAX_ANSWER_PAGES} 页
          </Tag>
        </Space>
      }
    >
      {error ? (
        <div style={{ marginBottom: 8 }}>
          <ErrorBanner error={error} code={error.code} message={error.message} title="作答操作失败" />
        </div>
      ) : null}

      {notice ? (
        <Typography.Paragraph
          type={notice.tone === 'warn' ? 'warning' : 'success'}
          style={{ marginBottom: 8 }}
        >
          {notice.text}
        </Typography.Paragraph>
      ) : null}

      {!readonly ? (
        <Space wrap style={{ marginBottom: 8 }}>
          <Upload
            accept="image/*"
            capture="environment"
            showUploadList={false}
            beforeUpload={(file, fileList) => {
              if (file === fileList[fileList.length - 1]) handleUpload(fileList)
              return false
            }}
          >
            <Button type="primary" icon={<CameraOutlined />} loading={busy === 'upload'} disabled={Boolean(busy)}>
              拍照上传
            </Button>
          </Upload>
          <Upload
            accept="image/*"
            multiple
            showUploadList={false}
            beforeUpload={(file, fileList) => {
              if (file === fileList[fileList.length - 1]) handleUpload(fileList)
              return false
            }}
          >
            <Button icon={<CloudUploadOutlined />} disabled={Boolean(busy)}>
              选图上传（可多选）
            </Button>
          </Upload>
        </Space>
      ) : null}

      {busy ? (
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          {progress || '正在处理…'}
        </Typography.Paragraph>
      ) : null}

      {pages.length > 0 ? (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))',
            gap: 8,
            marginBottom: 8
          }}
        >
          {pages.map((page) => (
            <div key={`ans-page-${page.page_id || page.page_no}`}>
              <img
                src={page.image_data}
                alt={`作答图片 第 ${page.page_no} 页`}
                style={{
                  display: 'block',
                  width: '100%',
                  height: 'auto',
                  maxHeight: 220,
                  objectFit: 'contain',
                  border: '1px solid #f0f0f0',
                  borderRadius: 6,
                  background: '#fff'
                }}
              />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                第 {page.page_no} 页 · 已上传（由老师在初批前识别文字）
              </Typography.Text>
            </div>
          ))}
        </div>
      ) : (
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          还没有上传作答图片。可点「拍照上传」直接拍下写在答题纸上的作答，或从相册选择多张图片。
        </Typography.Paragraph>
      )}

      {readonly ? (
        answerText ? (
          <div>
            <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>
              已提交的作答文字（只读）
            </Typography.Text>
            <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', marginBottom: 0 }}>
              {answerText}
            </Typography.Paragraph>
          </div>
        ) : (
          <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
            本次提交没有作答文字（以提交的作答图片为准，由老师在 AI 初批页识别与校对）。
          </Typography.Paragraph>
        )
      ) : (
        <div>
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>
            作答文字（选填：只上传图片也可提交，由老师在初批前识别并核对）
          </Typography.Text>
          <Input.TextArea
            rows={4}
            value={answerText}
            onChange={(event) => setAnswerText(event.target.value)}
            placeholder="可留空只传图片；也可在这里填写或粘贴作答文字。"
            disabled={Boolean(busy)}
          />
          <Space wrap style={{ marginTop: 8 }}>
            <Button
              type="primary"
              onClick={handleSubmit}
              loading={busy === 'submit'}
              disabled={Boolean(busy) || (!submissionId && pages.length === 0 && !answerText.trim())}
            >
              {stateValue === SUBMISSION_STATE.QUEUED_INITIAL ? '已提交' : '提交批改'}
            </Button>
            <Button
              onClick={handleSaveText}
              loading={busy === 'save'}
              disabled={Boolean(busy) || (!submissionId && pages.length === 0 && !answerText.trim())}
            >
              保存作答文字
            </Button>
          </Space>
        </div>
      )}
    </Card>
  )
}
