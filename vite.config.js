import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * 云函数侧 OCR（方案A 云函数 Tesseract + 方案B 视觉模型）不再需要把
 * tesseract.js 运行文件与中文字库打进前端 dist；前端只做 PDF 页面渲染，
 * 识别统一调用云端 `ocr.recognize`。
 *
 * CloudBase 云端构建：产物落 dist/，由平台按候选子路径路由。
 * base 用相对路径，保证 pre-* 开发域与正式域的子路径下静态资源都能正确解析。
 */
export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    target: 'es2019'
  },
  server: {
    host: '127.0.0.1',
    port: 5173
  }
})
