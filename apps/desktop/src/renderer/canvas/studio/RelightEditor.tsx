import { useState } from 'react'
import type { Point } from '../camera'
import { Slider } from '../controls'
import { MediaPicker, type EditorProps } from './fields'
import { PictureSurface, StudioColor } from './PictureSurface'
import './relightEditor.css'

const rim = 'backlighting, rim light'
const withRim = (prompt: string) => (prompt ? `${prompt}, ${rim}` : rim)
const presets = [
  { label: '窗边柔光', x: 0.16, y: 0.3, color: '#FFF5DF', strength: 0.45 },
  { label: '暖阳', x: 0.85, y: 0.22, color: '#FFA85F', strength: 0.8 },
  { label: '冷月', x: 0.4, y: 0.08, color: '#92BEFF', strength: 0.6 },
  { label: '逆光', x: 0.5, y: 0.12, color: '#FFE4A9', strength: 0.9, backlit: true },
]
const directions = [
  { label: '左侧光', x: 0, y: 0.5 },
  { label: '顶光', x: 0.5, y: 0 },
  { label: '右侧光', x: 1, y: 0.5 },
  { label: '底光', x: 0.5, y: 1 },
]
const percent = (value: number) => `${Math.round(value * 100)}%`
const nudge = (value: number, by: number) => Math.min(1, Math.max(0, value + by))

export function RelightEditor({ spec, media, set, store, tool, prompt }: EditorProps<'relight'>) {
  const [preview, show] = useState<Point>()
  const [original, remember] = useState<string>()
  const hasRim = prompt.includes(rim)
  // The light field has no depth axis. Only remove the words we added if the user left them untouched.
  const apply = (next: typeof spec, backlit = false) => {
    let text = prompt
    if (backlit && !hasRim) {
      remember(prompt)
      text = withRim(prompt)
    } else if (!backlit && original !== undefined && prompt === withRim(original)) text = original
    set(next, media, text)
  }
  const { x, y } = preview ?? spec
  const source = media[0]!
  const background = spec.mode === 'background' ? media[1] : undefined
  const place = (x: number, y: number) => {
    if (spec.x !== x || spec.y !== y) set({ ...spec, x, y })
  }
  return (
    <div className="studio-picture studio-relight">
      <div>
        <div className="studio-picture-row">
          <strong>光源位置</strong>
          <span className="ui-digits">
            水平 {percent(x)} · 垂直 {percent(y)}
          </span>
        </div>
        <PictureSurface
          source={source}
          background={background}
          label="光源位置"
          description="拖动光源或用方向键微调，按住 Shift 加快"
          revision={spec}
          onStart={({ x, y }) => {
            show({ x, y })
            return {
              move: show,
              end: (point) => {
                show(undefined)
                place(point.x, point.y)
              },
              cancel: () => show(undefined),
            }
          }}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey) return
            const dx = Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft')
            const dy = Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp')
            if (!dx && !dy) return
            event.preventDefault()
            const step = event.shiftKey ? 0.1 : 0.01
            place(nudge(spec.x, dx * step), nudge(spec.y, dy * step))
          }}
        >
          <svg className="relight-ray" aria-hidden="true">
            <line x1="50%" y1="50%" x2={`${x * 100}%`} y2={`${y * 100}%`} />
            <circle cx="50%" cy="50%" r="3" />
          </svg>
          <i aria-hidden="true" className="relight-source" style={{ left: `${x * 100}%`, top: `${y * 100}%`, color: spec.color }}>
            <i style={{ opacity: spec.strength, scale: 1 + spec.strength }} />
          </i>
        </PictureSurface>
        <small>拖动光源或用方向键微调。位置、颜色和强度用于引导模型，画面不是物理渲染预览。</small>
      </div>
      <aside>
        <section>
          <strong>灯光预设</strong>
          <div className="studio-picture-row" role="group" aria-label="灯光预设">
            {presets.map(({ label, backlit, ...light }) => (
              <button
                type="button"
                key={label}
                className="btn small"
                aria-pressed={
                  (!backlit || hasRim) &&
                  spec.color.toUpperCase() === light.color &&
                  spec.strength === light.strength &&
                  x === light.x &&
                  y === light.y
                }
                onClick={() => apply({ ...spec, ...light }, backlit)}
              >
                <i className="relight-swatch" style={{ background: light.color }} />
                {label}
              </button>
            ))}
          </div>
          <small>光源只能在平面上移动。「逆光」会在全局提示词中加入“{rim}”，引导模型照亮主体轮廓。</small>
        </section>
        <section>
          <strong>光照方向</strong>
          <div role="group" aria-label="光照方向" className="studio-picture-row">
            {directions.map((direction) => (
              <button
                type="button"
                key={direction.label}
                className="btn small"
                aria-pressed={x === direction.x && y === direction.y}
                onClick={() => apply({ ...spec, x: direction.x, y: direction.y })}
              >
                {direction.label}
              </button>
            ))}
          </div>
          <StudioColor label="光源颜色" value={spec.color} change={(color) => set({ ...spec, color })} />
          <div className="studio-picture-row">
            光照强度
            <Slider
              name="光照强度"
              value={spec.strength}
              min={0.05}
              max={1}
              step={0.01}
              scale={100}
              format={percent}
              onCommit={(strength) => set({ ...spec, strength })}
            />
          </div>
        </section>
        <section>
          <strong>{background ? '合成背景' : '保留透明背景'}</strong>
          <small>
            前景要有可见主体和透明区域。普通照片请先选中原图卡，打开「编辑」→「抠图」，背景选「透明」，用本机模型运行后再从「创作工具箱」进入「重新打光」。
          </small>
          <div className="studio-picture-row">
            <MediaPicker store={store} kinds={['image']} label="更换前景图" onPick={(image) => set(spec, media.with(0, image))} />
            {((tool.maxInputs ?? 2) > 1 || background) && (
              <MediaPicker
                store={store}
                kinds={['image']}
                label={background ? '更换背景图' : '添加背景图'}
                onPick={(image) => set({ ...spec, mode: 'background' }, [source, image])}
              />
            )}
          </div>
          {background && (
            <div className="studio-picture-row">
              <small>背景按前景比例居中裁剪铺满。</small>
              <button type="button" className="btn small" onClick={() => set({ ...spec, mode: 'light' }, [source])}>
                移除背景图
              </button>
            </div>
          )}
        </section>
      </aside>
    </div>
  )
}
