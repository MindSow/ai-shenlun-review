/**
 * 给定资料展示（Ant Design Tabs）：把「资料 1 / 资料 2 / 材料一 / 材料二…」按并排标签展示，
 * 点击标签切换对应材料；只有一段或解析不到材料标题时退回整段纯文本展示。
 *
 * 注意：不要用【文本变化】去重置当前标签——编辑材料时会把用户正在看的页签弹回第一则。
 */
import { useMemo } from 'react'
import { Tabs } from 'antd'
import { splitMaterialSections } from '../features/paper/paperMaterial.js'

export default function MaterialTabs({ text, className, style }) {
  const raw = String(text === undefined || text === null ? '' : text)
  const { preamble, sections } = useMemo(() => splitMaterialSections(raw), [raw])
  const multi = sections.length > 1

  if (!raw.trim()) return null

  if (!multi) {
    return (
      <div className={className} style={Object.assign({ whiteSpace: 'pre-wrap', lineHeight: 1.8 }, style || {})}>
        {raw}
      </div>
    )
  }

  const items = sections.map((section) => ({
    key: section.key,
    label: (
      <span>
        {section.label}
        {section.note ? <span className="material-tabs__note">（{section.note}）</span> : null}
      </span>
    ),
    children: (
      <div className="material-tabs__body" style={{ whiteSpace: 'pre-wrap', lineHeight: 1.85 }}>
        {section.text || '（本则材料未抄录到正文）'}
      </div>
    )
  }))

  return (
    <div className={className ? `material-tabs ${className}` : 'material-tabs'} style={style}>
      {preamble ? (
        <div className="material-tabs__preamble" style={{ whiteSpace: 'pre-wrap' }}>
          {preamble}
        </div>
      ) : null}
      <Tabs items={items} defaultActiveKey={items[0].key} size="small" type="card" />
    </div>
  )
}
