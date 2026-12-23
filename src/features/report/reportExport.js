/**
 * 报告导出交互（浏览器端统一实现，供 PaperReports / AdminReports 共用）。
 *
 * - downloadMarkdown：Blob + 临时 a[download] 触发下载；
 * - copyMarkdown：navigator.clipboard 写入，不可用时明确拒绝。
 * 只做导出交互，不生成/不修改报告内容（内容由 buildPaperReports 等纯逻辑产出）。
 */

export function downloadMarkdown(filename, content) {
  try {
    const blob = new Blob([content || ''], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
    return ''
  } catch (error) {
    return (error && error.message) || '下载失败'
  }
}

export function copyMarkdown(content) {
  if (
    typeof navigator === 'undefined' ||
    !navigator.clipboard ||
    typeof navigator.clipboard.writeText !== 'function'
  ) {
    return Promise.reject(new Error('当前浏览器不支持剪贴板复制，请使用「下载 Markdown」'))
  }
  return navigator.clipboard.writeText(content || '')
}
