/**
 * 浏览器端 PDF worker 接线（仅 AdminAssignments 等页面导入，测试不加载）。
 *
 * pdfjs-dist 需要把 worker 脚本放到同源 URL；这里用 Vite 的 `?url` 把
 * `pdf.worker.min.js` 作为静态资源打进产物，不依赖 CDN（密钥/外链零依赖原则）。
 * 同源静态资源在 pre-* 预览域下可直接加载。
 */
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.js?url'
import { configurePdfWorker } from '../paper/paperDocImport.js'

let readyPromise = null

export function ensurePdfWorker() {
  if (!readyPromise) {
    readyPromise = configurePdfWorker(pdfWorkerUrl).catch((error) => {
      readyPromise = null
      throw error
    })
  }
  return readyPromise
}
