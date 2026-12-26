import { useState } from 'react'
import { Close, Crosshair, Plus } from '../icons'

export type PaletteScope = '全图' | '区域'

export function Palette({
  scope,
  limit,
  colors = [],
  global,
  sampling,
  sample,
  change,
}: {
  scope: PaletteScope
  limit: number
  colors?: string[] | undefined
  global?: string[] | undefined
  sampling: boolean
  sample?: (() => void) | undefined
  change(colors: string[]): void
}) {
  const [draft, setDraft] = useState('')
  const [checked, setChecked] = useState(false)
  const full = colors.length >= limit
  const hex = `#${draft.trim().replace(/^#/, '').toUpperCase()}`
  const valid = /^#[\dA-F]{6}$/.test(hex)
  const duplicate = colors.includes(hex)
  const problem = duplicate ? `${hex} 已在调色板中` : checked && draft && !valid ? '请输入六位十六进制色值，如 #FFDB87' : ''
  const add = () => {
    if (!valid || duplicate || full) return setChecked(true)
    change([...colors, hex])
    setDraft('')
  }
  return (
    <div className="layout-palette" role="group" aria-label={`${scope}调色板`}>
      <div className="layout-heading">
        {scope}调色板
        <small className="ui-digits">
          {colors.length} / {limit}
        </small>
        <button
          type="button"
          className="btn small"
          aria-label={`为${scope}取色`}
          aria-pressed={sampling}
          aria-description={sample ? '点选底板或用方向键和回车取色' : '先选择描图底板'}
          data-tip={sample ? `点选底板，添加到${scope}调色板` : '先选择描图底板'}
          disabled={!sample || full}
          onClick={sample}
        >
          <Crosshair /> 底板取色
        </button>
      </div>
      {colors.length > limit && <small role="status">当前模型最多支持 {limit} 色。已保留原配色，可移除多余颜色。</small>}
      {!!colors.length && (
        <div className="layout-swatches">
          {colors.map((color, i) => (
            <button
              type="button"
              key={i}
              aria-label={`删除${scope}颜色 ${color}`}
              data-tip={`删除 ${color}`}
              onClick={() => change(colors.toSpliced(i, 1))}
            >
              <i style={{ backgroundColor: color }} />
              <Close size={14} />
            </button>
          ))}
        </div>
      )}
      <div className="layout-add-color">
        <input
          type="color"
          aria-label={`选择${scope}颜色`}
          value={valid ? hex : '#000000'}
          disabled={full}
          onChange={(e) => setDraft(e.target.value.toUpperCase())}
        />
        <input
          type="text"
          className="ui-mono"
          aria-label={`${scope} HEX`}
          aria-invalid={!!problem}
          placeholder="#RRGGBB"
          spellCheck={false}
          autoComplete="off"
          disabled={full}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value)
            setChecked(false)
          }}
          onBlur={() => setChecked(true)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              add()
            } else if (e.key === 'Escape' && draft && !sampling) {
              e.preventDefault()
              setDraft('')
            }
          }}
        />
        <button type="button" className="btn small" aria-label={`添加${scope}颜色`} disabled={full || !valid || duplicate} onClick={add}>
          <Plus /> 添加
        </button>
      </div>
      {problem && <small role="status">{problem}</small>}
      {!!global?.length && (
        <div className="layout-swatches">
          <small>套用全图色</small>
          {global.map((color, i) => (
            <button
              key={i}
              type="button"
              aria-label={`套用全图色 ${color}`}
              data-tip={color}
              disabled={full || colors.includes(color)}
              onClick={() => change([...colors, color])}
            >
              <i style={{ backgroundColor: color }} />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
