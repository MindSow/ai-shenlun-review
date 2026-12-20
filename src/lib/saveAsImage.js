/**
 * 临时测试辅助：把当前整个页面保存为一张 PNG 图片。
 *
 * 仅用于「添加试卷 → 文档录入」的清洗结果页，方便测试阶段整体查看清洗输出
 * （含侧栏、顶栏、全部题目、采分点与校验/导入提示）；不属于业务功能，后续可直接删除本文件与调用处。
 *
 * 做法：
 * - 截取前把带 data-shot-hide 的测试按钮临时置为 visibility: hidden（不参与截图，布局不跳动）；
 * - 按整页 scrollWidth × scrollHeight 生成画布（超过 4000 像素高时降到 1 倍，避免画布过大失败）；
 * - 用 html2canvas 渲染 document.body，再 toBlob 下载 PNG；
 * - html2canvas 按需动态加载，部署更新导致旧分包 404 时走统一的自动刷新兜底。
 */
import { handleDynamicImportFailure, isDynamicImportFailure } from './staleChunk.js'

function pad2(value) {
  return String(value).padStart(2, '0')
}

export function imageFileName(date) {
  const d = date instanceof Date ? date : new Date()
  return `文档清洗结果-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(
    d.getMinutes()
  )}${pad2(d.getSeconds())}.png`
}

export async function savePageAsImage(options = {}) {
  const hideSelector = options.hideSelector || '[data-shot-hide="true"]'
  const hidden = []
  if (typeof document !== 'undefined') {
    document.querySelectorAll(hideSelector).forEach((node) => {
      hidden.push({ node, visibility: node.style.visibility })
      node.style.visibility = 'hidden'
    })
  }
  try {
    let html2canvas
    try {
      const mod = await import('html2canvas')
      html2canvas = mod.default || mod
    } catch (error) {
      throw isDynamicImportFailure(error) ? handleDynamicImportFailure(error) : error
    }

    const docEl = document.documentElement
    const width = Math.max(docEl.scrollWidth, docEl.clientWidth)
    const height = Math.max(docEl.scrollHeight, docEl.clientHeight, document.body ? document.body.scrollHeight : 0)
    const dpr = Number(window.devicePixelRatio) || 1
    const scale = height > 4000 ? 1 : Math.min(2, Math.max(1, dpr))
    const bodyBg = getComputedStyle(document.body).backgroundColor
    const backgroundColor = bodyBg && bodyBg !== 'rgba(0, 0, 0, 0)' ? bodyBg : '#f5f7fa'

    const canvas = await html2canvas(document.body, {
      width,
      height,
      windowWidth: width,
      windowHeight: height,
      scrollX: 0,
      scrollY: 0,
      scale,
      useCORS: true,
      backgroundColor,
      logging: false,
      onclone: (clonedDoc) => {
        // 侧栏与顶栏是 position: sticky（高度受视口限制）：整页截图里改为普通文档流，
        // 否则页面滚到下方时它们在克隆里仍停在顶部或只覆盖一屏高度。
        clonedDoc.querySelectorAll('.app-sider, .app-header').forEach((el) => {
          el.style.position = 'static'
          el.style.height = 'auto'
          el.style.top = 'auto'
        })
        const clonedBody = clonedDoc.body
        if (clonedBody) clonedBody.style.overflow = 'visible'
      }
    })

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((result) => {
        if (result) resolve(result)
        else reject(new Error('生成图片失败：画布为空'))
      }, 'image/png')
    })
    const fileName = options.fileName || imageFileName(new Date())
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = fileName
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    setTimeout(() => URL.revokeObjectURL(url), 4000)
    return { fileName, width: canvas.width, height: canvas.height, bytes: blob.size }
  } finally {
    hidden.forEach(({ node, visibility }) => {
      node.style.visibility = visibility
    })
  }
}
