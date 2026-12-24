/**
 * 作答图片展示组件：支持只显示「按题裁切区域」（一图多题时每题只看本题区域）。
 * 裁切只是显示层裁剪（overflow hidden + img 定位），不改原图；真正 OCR 前会再由
 * answerImage.cropAnswerImageRegion 在浏览器里裁出区域，避免把其它题读进来。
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
  // 裁切容器必须严格保持 crop 的宽高比：maxHeight/maxWidth 会在宽度不变时压缩容器高度，
  // 使裁切窗口比例失真、内容上下错位（看起来像被切掉）。高度限制统一交给外层滚动容器。
  delete containerStyle.maxHeight
  delete containerStyle.maxWidth
  // 内层图片按「裁切窗口对应的原图区域」铺满：width = 100% / crop.width，再按 crop.x/crop.y 平移到窗口。
  // 这些覆盖必须放在 baseImgStyle 之后，且显式关闭 max-height / object-fit，
  // 否则外部 CSS（.teacher-paper-review__page img 的 max-height + object-fit:contain）会把图片
  // 等比缩小居中在自己的盒子里，窗口显示错位、右侧内容被裁掉（此前反复加 crop 余量无效的真正原因）。
  const positionImgStyle = Object.assign({}, baseImgStyle, {
    position: 'absolute',
    display: 'block',
    maxWidth: 'none',
    maxHeight: 'none',
    objectFit: 'fill',
    width: `${(100 / crop.width).toFixed(4)}%`,
    height: 'auto',
    left: `${(-(crop.x / crop.width) * 100).toFixed(4)}%`,
    top: `${(-(crop.y / crop.height) * 100).toFixed(4)}%`,
    margin: 0
  })

  return (
    <div className={`cropped-answer-image ${className}`.trim()} style={containerStyle} title="按题裁切区域（仅显示本题作答）">
      <img src={imageData} alt={alt} style={positionImgStyle} />
    </div>
  )
}
