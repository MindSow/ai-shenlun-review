/**
 * 作答图片按页懒加载 + 内存缓存。
 *
 * 后端列表接口（整卷视图、整卷批阅、报告等）不再下发 image_data，避免多页 base64、
 * 一图多题派生多页重复图片把响应撑超网关限制（HTTP 406 / 响应超限）；页面只带
 * has_image 与宽高/裁切信息，前端按页调用 page.image 取一张图并缓存。
 */
import { useEffect, useState } from 'react'
import { getPageImage } from '../../lib/api.js'

const imageCache = new Map()

export function pageIdOf(page) {
  if (!page || typeof page !== 'object') return ''
  return String(page.page_id || page._id || page.id || '')
}

/** 取一页图片（data URL）；同一页并发/重复调用复用同一个请求 */
export function loadPageImage(pageOrId) {
  const pageId = typeof pageOrId === 'string' ? pageOrId : pageIdOf(pageOrId)
  if (!pageId) return Promise.resolve('')
  if (!imageCache.has(pageId)) {
    const pending = getPageImage(pageId)
      .then((result) => {
        const dataUrl = String((result && result.image_data) || (result && result.data && result.data.image_data) || '')
        if (!dataUrl) {
          imageCache.delete(pageId)
          return ''
        }
        return dataUrl
      })
      .catch((error) => {
        imageCache.delete(pageId)
        throw error
      })
    imageCache.set(pageId, pending)
  }
  return imageCache.get(pageId)
}

/** 清空缓存（例如重新上传/删除页面后） */
export function clearPageImageCache() {
  imageCache.clear()
}

/**
 * 批量加载页面图片：返回 { [pageId]: dataUrl }。
 * 已带 image_data 的旧数据直接沿用，不发起请求。
 */
export function usePageImages(pages) {
  const list = Array.isArray(pages) ? pages.filter((page) => page && typeof page === 'object') : []
  const idsKey = list
    .map((page) => pageIdOf(page))
    .filter(Boolean)
    .join('|')
  const [images, setImages] = useState({})

  useEffect(() => {
    let cancelled = false
    const ids = idsKey ? idsKey.split('|') : []
    if (!ids.length) {
      setImages({})
      return undefined
    }
    const initial = {}
    list.forEach((page) => {
      const id = pageIdOf(page)
      if (id && page.image_data) initial[id] = String(page.image_data)
    })
    if (Object.keys(initial).length) setImages(initial)
    ;(async () => {
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i]
        const page = list.find((item) => pageIdOf(item) === id)
        if (page && page.image_data) continue
        if (page && page.has_image === false) continue
        try {
          const dataUrl = await loadPageImage(id)
          if (cancelled) return
          if (dataUrl) setImages((prev) => Object.assign({}, prev, { [id]: dataUrl }))
        } catch (error) {
          /* 单页图片加载失败不阻塞其它页；页面显示“图片加载失败”占位 */
          if (cancelled) return
        }
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey])

  return images
}
