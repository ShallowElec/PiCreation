import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useLayoutEffect, useRef, useState, type ComponentProps } from 'react'
import { ArrowBack, ArrowForward, Crosshair, Minus, Plus, Trash } from '../../icons'
import type { Point } from '../camera'
import { Choice, Field, NumberField, Slider } from '../controls'
import { mediaUrl, type EditorProps } from './fields'
import { PictureSurface, StudioColor, type SurfaceStart } from './PictureSurface'
import '../layoutEditor.css'
import '../motionEditor.css'
import './motionTools.css'

type Props = EditorProps<'track'>
type Effect = Props['spec']['effect']
const LIMIT = 64
const DEFAULT_COLOR = '#FFD45A'
const effects: { value: Effect; label: string }[] = [
  { value: 'mask', label: '黑白蒙版' },
  { value: 'cutout', label: '透明抠像' },
  { value: 'blurSubject', label: '主体模糊' },
  { value: 'blur', label: '背景模糊' },
  { value: 'tintSubject', label: '主体调色' },
  { value: 'tintBackground', label: '背景调色' },
  { value: 'spotlight', label: '聚光' },
  { value: 'caption', label: '文字跟随' },
]
const colored = (effect: Effect) => effect === 'caption' || effect === 'tintSubject' || effect === 'tintBackground'
const amounts: Record<Effect, string> = {
  mask: '',
  cutout: '',
  blur: '模糊强度',
  blurSubject: '模糊强度',
  spotlight: '背景压暗',
  tintSubject: '着色强度',
  tintBackground: '着色强度',
  caption: '字号',
}

export const unit = (value: number) => Math.max(0, Math.min(1, value))
export const position = ({ x, y }: Point) => ({ left: `${100 * x}%`, top: `${100 * y}%` })

/** Keep the source clock: a recipe's rounded fps drifts by several frames over a long clip. */
export function FrameBar({ source, frame, seek }: { source: StudioMedia; frame: number; seek(frame: number): void }) {
  const { fps, duration } = source
  if (!fps || !duration)
    return (
      <div className="layout-hint" role="alert">
        无法读取时长或帧率，请重新导入视频。
      </div>
    )
  const last = Math.max(0, Math.round(duration * fps) - 1)
  return (
    <div className="layout-hint motion-player studio-frames">
      <button type="button" aria-label="上一帧" disabled={!frame} onClick={() => seek(frame - 1)}>
        <ArrowBack />
      </button>
      <input type="range" aria-label="视频寻帧" min={0} max={last} value={frame} onChange={(e) => seek(Number(e.target.value))} />
      <button type="button" aria-label="下一帧" disabled={frame >= last} onClick={() => seek(frame + 1)}>
        <ArrowForward />
      </button>
      <NumberField name="帧号" min={0} max={last} value={frame} onCommit={seek} />
      <span>
        / {last} 帧 · {(frame / fps).toFixed(2)} 秒
      </span>
    </div>
  )
}

/** Never stamp the requested frame while the player still shows the preceding one. */
export function FrameSurface({ frame, ...props }: ComponentProps<typeof PictureSurface> & { frame: number }) {
  const { source, children } = props
  const video = useRef<HTMLVideoElement>(null)
  const [shown, show] = useState<number | 'failed'>()
  const time = source.fps ? frame / source.fps : 0
  useLayoutEffect(() => {
    const el = video.current
    if (!el?.readyState || el.error || (el.currentTime === time && !el.seeking)) return
    show(undefined)
    el.currentTime = time
  }, [time])
  if (source.kind === 'image') return <PictureSurface {...props} />
  const ready = shown === frame
  const decoded = (el: HTMLVideoElement) => {
    if (!el.seeking) show(Math.abs(el.currentTime - time) < 0.001 ? frame : 'failed')
  }
  return (
    <PictureSurface
      {...props}
      ready={ready}
      customMedia={
        <video
          ref={video}
          src={mediaUrl(source.asset)}
          aria-label="视频画面"
          muted
          playsInline
          preload="auto"
          onLoadedMetadata={(e) => {
            if (time) e.currentTarget.currentTime = time
          }}
          onLoadedData={(e) => decoded(e.currentTarget)}
          onSeeked={(e) => decoded(e.currentTarget)}
          onError={() => show('failed')}
        />
      }
    >
      {ready ? (
        children
      ) : shown === 'failed' ? (
        <span className="studio-frame-note" role="alert">
          无法读取这一帧，请换一帧或重新导入视频。
        </span>
      ) : (
        <span className="studio-frame-note" role="status">
          正在读取视频帧…
        </span>
      )}
    </PictureSurface>
  )
}

export function TrackEditor({ spec, media, set }: Props) {
  const { points, effect } = spec
  const source = media[0]!
  const [frame, setFrame] = useState(0)
  const [negative, exclude] = useState(false)
  const [selected, select] = useState(-1)
  const [cursor, aim] = useState<Point>()
  const [preview, previewAt] = useState<Point>()
  const anchored = !!points.length
  const subtract = anchored && negative
  const active = points[selected]?.frame === frame ? selected : -1
  const anchor = points.findIndex((p, i) => i > 0 && !p.frame && p.positive)
  const pinned = points.length > 1 && anchor < 0
  const seek = (n: number, index = -1) => {
    setFrame(n)
    select(index)
    aim(undefined)
  }
  const clear = () => {
    seek(0)
    exclude(false)
    set({ ...spec, points: [] })
  }
  const remove = (i: number) => {
    if (i < 0 || (!i && pinned)) return
    if (points.length === 1) return clear()
    const next = points.toSpliced(i, 1)
    if (i === 0 && anchor > 1) next.unshift(...next.splice(anchor - 1, 1))
    select(-1)
    set({ ...spec, points: next })
  }
  const add = ({ x, y }: Point, alt = false) => {
    if ((!anchored && frame) || points.length >= LIMIT) return
    select(points.length)
    set({ ...spec, points: [...points, { x, y, frame, positive: !(subtract || (anchored && alt)) }] })
  }
  const start = ({ x, y, target, altKey }: SurfaceStart) => {
    aim(undefined)
    const i = Number(target.dataset?.point ?? -1)
    const point = points[i]
    if (!point) return { end: (p: Point) => add(p, altKey) }
    select(i)
    const moved = (p: Point) => ({ ...point, x: unit(point.x + (p.x - x)), y: unit(point.y + (p.y - y)) })
    return {
      move: (p: Point) => previewAt(moved(p)),
      cancel: () => previewAt(undefined),
      end: (p: Point) => {
        previewAt(undefined)
        if (p.x !== x || p.y !== y) set({ ...spec, points: points.with(i, moved(p)) })
      },
    }
  }
  const strength = amounts[effect]
  const lastColor = useRef(DEFAULT_COLOR)
  const lastCaption = useRef('')
  const chooseEffect = (next: Effect) => {
    const { color, caption, ...base } = spec
    if (color) lastColor.current = color
    if (effect === 'caption') lastCaption.current = caption ?? ''
    set({
      ...base,
      effect: next,
      ...(colored(next) && { color: lastColor.current }),
      ...(next === 'caption' && lastCaption.current && { caption: lastCaption.current }),
    })
  }
  return (
    <div className="studio-picture studio-motion motion-editor">
      <div className="layout-workspace">
        <div className="layout-tools" role="group" aria-label="追踪工具">
          <button type="button" aria-pressed={!subtract} onClick={() => exclude(false)}>
            <Plus />
            保留
          </button>
          <button type="button" aria-pressed={subtract} disabled={!anchored} onClick={() => exclude(true)}>
            <Minus />
            排除
          </button>
          <button type="button" disabled={!anchored} onClick={clear}>
            <Trash />
            清空标记
          </button>
        </div>
        <FrameSurface
          key={source.asset}
          source={source}
          frame={frame}
          revision={spec}
          label="追踪画板"
          description="方向键移动准星，按住 Shift 加快，回车落点，Delete 删除选中标记"
          onStart={start}
          onKeyDown={(e) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return
            const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
            const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
            if (dx || dy) {
              const step = e.shiftKey ? 10 : 1
              aim({ x: unit((cursor?.x ?? 0.5) + (dx * step) / source.width), y: unit((cursor?.y ?? 0.5) + (dy * step) / source.height) })
            } else if (e.key === 'Enter' && !e.repeat) add(cursor ?? { x: 0.5, y: 0.5 })
            else if (e.key === 'Delete' || e.key === 'Backspace') remove(active)
            else return
            e.preventDefault()
          }}
        >
          {points.map(
            (p, i) =>
              p.frame === frame && (
                <i
                  key={i}
                  aria-hidden="true"
                  data-point={i}
                  data-positive={p.positive}
                  className={`motion-point studio-pin${active === i ? ' active' : ''}`}
                  style={position(i === active && preview ? preview : p)}
                >
                  {p.positive ? '+' : '−'}
                </i>
              ),
          )}
          {cursor && (
            <span aria-hidden="true" className="layout-sample-point studio-aim" style={position(cursor)}>
              <Crosshair />
            </span>
          )}
        </FrameSurface>
        <FrameBar source={source} frame={frame} seek={seek} />
      </div>
      <aside>
        <section>
          <strong>追踪效果</strong>
          <Choice label="追踪效果" options={effects} value={effect} onChange={(v) => chooseEffect(v as Effect)} />
          {effect === 'caption' && (
            <label>
              跟随文字
              <input
                type="text"
                className="motion-subject"
                aria-label="跟随文字"
                required
                maxLength={80}
                placeholder="输入单行文字，最多 80 字"
                value={spec.caption ?? ''}
                onChange={(e) => set({ ...spec, caption: e.target.value || undefined })}
              />
            </label>
          )}
          {colored(effect) && (
            <StudioColor
              label={effect === 'caption' ? '文字颜色' : '叠加颜色'}
              value={spec.color ?? DEFAULT_COLOR}
              change={(color) => set({ ...spec, color })}
            />
          )}
          {strength && (
            <Field label={strength}>
              <Slider
                key={effect}
                name={strength}
                value={spec.amount}
                min={0}
                max={1}
                step={0.01}
                scale={100}
                format={(v) => `${Math.round(v * 100)}%`}
                onCommit={(amount) => set({ ...spec, amount })}
              />
            </Field>
          )}
          {effect === 'caption' && (
            <small>
              字号约 {Math.round(Math.min(source.width, source.height) * (0.025 + 0.125 * spec.amount))}{' '}
              像素，过长会缩小。文字跟随目标中心，丢失目标时隐藏。
            </small>
          )}
          <small>{effect === 'mask' ? '白色保留目标，黑色表示背景。' : '结果中可单独预览和复用黑白蒙版。'}</small>
        </section>
        <section>
          <div className="studio-motion-row">
            <strong>追踪标记</strong>
            <small>
              {points.length} / {LIMIT}
            </small>
          </div>
          {!anchored ? (
            <small>
              在首帧点选要追踪的目标。
              {frame > 0 && (
                <button type="button" className="btn" onClick={() => seek(0)}>
                  回到首帧
                </button>
              )}
            </small>
          ) : (
            <small>
              {points.length === LIMIT
                ? '标记已满，拖动或删除标记后再调整。'
                : '换帧后可补点修正。按住 Alt 点击可排除，拖动标记可调整位置。'}
            </small>
          )}
          {anchored && (
            <div className="studio-marks ui-digits">
              {points.map((p, i) => (
                <div key={i} className="motion-row">
                  <button type="button" aria-label={`定位标记 ${i + 1}`} aria-pressed={active === i} onClick={() => seek(p.frame, i)}>
                    <b>{i + 1}</b>
                    {p.positive ? '＋ 保留' : '− 排除'} · {p.frame === 0 ? '首帧' : `帧 ${p.frame}`}
                  </button>
                  <button
                    type="button"
                    aria-label={`删除标记 ${i + 1}`}
                    disabled={i === 0 && pinned}
                    data-tip={i === 0 && pinned ? '需保留一个首帧目标，可拖动修改' : '删除标记'}
                    onClick={() => remove(i)}
                  >
                    <Trash />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </aside>
    </div>
  )
}
