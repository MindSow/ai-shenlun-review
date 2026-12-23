/**
 * 作答图片展示组件：支持只显示「按题裁切区域」（一图多题时每题只看本题区域）。
 * 裁切只是显示层裁剪（overflow hidden + img 定位），不改原图；真正 OCR 前会再由
 * answerImage.cropAnswerImageRegion 在浏览器里裁出区域，避免把其它题/水印读进来。
 */
import { normalizeCropRect } from '../features/submission/paperSubmissionView.js'

export default function CroppedAnswerImage({
  page,
  alt = '作答图片',
  className = '',
  imageClassName = '',
  style,
  imgStyle
}) {
  const source = page && typeof page === 'object' ? page : {}
  const imageData = String(source.image_data || '')
  const crop = source.crop ? normalizeCropRect(source.crop) : null
  const width = Number(source.width) || 0
  const height = Number(source.height) || 0
  const baseImgStyle = Object.assign({ display: 'block', background: '#fff' }, imgStyle || {})

  if (!crop || !width || !height) {
    return (
      <img
        src={imageData}
        alt={alt}
        className={imageClassName}
        style={Object.assign({ width: '100%', height: 'auto', borderRadius: 6 }, baseImgStyle)}
      />
    )
  }

  const cropWidthPx = Math.max(1, crop.width * width)
  const cropHeightPx = Math.max(1, crop.height * height)
  const containerStyle = Object.assign(
    {
      position: 'relative',
      overflow: 'hidden',
      width: '100%',
      aspectRatio: `${Math.round(cropWidthPx * 100) / 100} / ${Math.round(cropHeightPx * 100) / 100}`,
      borderRadius: 6,
      background: '#fff'
    },
    style || {}
  )
  const positionImgStyle = Object.assign(
    {
      position: 'absolute',
      maxWidth: 'none',
      display: 'block',
      width: `${(100 / crop.width).toFixed(4)}%`,
      height: 'auto',
      left: `${(-(crop.x / crop.width) * 100).toFixed(4)}%`,
      top: `${(-(crop.y / crop.height) * 100).toFixed(4)}%`
    },
    baseImgStyle
  )
  delete positionImgStyle.width
  positionImgStyle.width = `${(100 / crop.width).toFixed(4)}%`

  return (
    <div className={`cropped-answer-image ${className}`.trim()} style={containerStyle} title="按题裁切区域（仅显示本题作答）">
      <img src={imageData} alt={alt} style={positionImgStyle} />
    </div>
  )
}
