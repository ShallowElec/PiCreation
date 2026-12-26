import type { Result } from '@picreation/kernel/shared/image'
import { studioMedia, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioData } from '@picreation/plugin-api'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Crosshair, Plus, Trash } from '../../icons'
import type { Point } from '../camera'
import { Choice, Field, Slider } from '../controls'
import { MediaPicker, mediaUrl, type EditorProps } from './fields'
import { FilmFrame } from './FilmPreview'
import type { SurfaceStart } from './PictureSurface'
import { FrameBar, FrameSurface, position, unit } from './TrackEditor'
import './filmSelections.css'
import './pinsEditor.css'

type Spec = EditorProps<'pins'>['spec']
type Frames = NonNullable<StudioData['pinFrames']>
const modes = [
  { value: 'points', label: '追踪点' },
  { value: 'stamp', label: '跟随贴纸' },
  { value: 'surface', label: '四角贴图' },
]
const corners = ['左上', '右上', '右下', '左下']
const center = { x: 0.5, y: 0.5 }
const percent = (n: number) => `${Math.round(n * 100)}%`
const coordinates = ({ x, y }: Point) => `${percent(x)}, ${percent(y)}`

function clockwise(points: Point[]) {
  return (
    points.length === 4 &&
    points.every((p, i) => {
      const q = points[(i + 1) % 4]!,
        r = points[(i + 2) % 4]!
      return (q.x - p.x) * (r.y - q.y) > (q.y - p.y) * (r.x - q.x)
    })
  )
}

/** Unit square to a convex quad. CSS uses column-major coefficients in the displayed frame's pixels. */
function perspective(points: Point[], width: number, height: number) {
  const a = points[0]!,
    b = points[1]!,
    c = points[2]!,
    d = points[3]!
  const x1 = b.x - c.x,
    x2 = d.x - c.x,
    sx = a.x - b.x + c.x - d.x
  const y1 = b.y - c.y,
    y2 = d.y - c.y,
    sy = a.y - b.y + c.y - d.y
  const determinant = x1 * y2 - x2 * y1
  const g = (sx * y2 - x2 * sy) / determinant
  const h = (x1 * sy - sx * y1) / determinant
  return `matrix3d(${(1 + g) * b.x - a.x},${(((1 + g) * b.y - a.y) * height) / width},0,${g / width},${(((1 + h) * d.x - a.x) * width) / height},${(1 + h) * d.y - a.y},0,${h / height},0,0,1,0,${a.x * width},${a.y * height},0,1)`
}

function Sticker({ spec, points, asset }: { spec: Spec; points: Point[]; asset: string }) {
  const frame = useRef<HTMLDivElement>(null)
  const [box, measure] = useState<DOMRectReadOnly>()
  const surface = spec.mode === 'surface'
  useLayoutEffect(() => {
    if (!surface) return
    const observer = new ResizeObserver(([entry]) => measure(entry!.contentRect))
    observer.observe(frame.current!)
    return () => observer.disconnect()
  }, [surface])
  const style = surface
    ? box?.width && box.height
      ? { transform: perspective(points, box.width, box.height), width: '100%', height: '100%' }
      : undefined
    : { ...position(points[0]!), width: `${spec.size * 100}%`, translate: '-50% -50%' }
  return (
    <div className="pin-sticker" ref={frame} style={{ opacity: spec.opacity }}>
      {style && <img className="pin-art" src={mediaUrl(asset)} style={style} alt="贴图预览" draggable={false} />}
    </div>
  )
}

/** A saved track is read against its original source, never against the current draft's anchors. */
export function PinInspection({ result }: { result: Result }) {
  const frames = result.studioData?.pinFrames
  const studio = result.made?.recipe.creation?.studio
  const source = studio?.spec.kind === 'pins' ? studio.media[0]! : studioMedia(result)
  return frames && <PinReview key={`${result.asset}:${frames.length}:${frames[0]!.length}`} source={source} frames={frames} />
}

function PinReview({ source, frames }: { source: StudioMedia; frames: Frames }) {
  const [frame, seek] = useState(0)
  const [index, select] = useState(0)
  const row = frames[frame]!
  const timeline = source.fps ? { ...source, duration: frames.length / source.fps } : source
  const { width, height } = source
  const { hidden, starts, path, rail } = useMemo(() => {
    let hidden = 0,
      path = '',
      rail = '',
      visible = false
    const starts: number[] = []
    frames.forEach((sample, i) => {
      const [x, y, shown] = sample[index]!
      if (shown) {
        path += `${visible ? 'L' : 'M'}${x * width} ${y * height}`
        if (!visible) rail += `M${i} 1`
      } else {
        if (visible || i === 0) starts.push(i)
        if (visible) rail += `H${i}`
        hidden++
      }
      visible = shown
    })
    if (visible) rail += `H${frames.length}`
    return { hidden, starts, path, rail }
  }, [frames, index, width, height])
  const previous = starts.findLast((n) => n < frame)
  const next = starts.find((n) => n > frame)
  return (
    <section className="pin-review studio-motion motion-editor film-tools" aria-label="检查追踪结果">
      <div className="layout-workspace">
        <div className="layout-tools">
          <button type="button" disabled={previous === undefined} onClick={() => seek(previous!)}>
            上一处隐藏
          </button>
          <button type="button" disabled={next === undefined} onClick={() => seek(next!)}>
            下一处隐藏
          </button>
          <small role="status">
            点 {index + 1} · 共隐藏 {hidden} 帧
          </small>
        </div>
        <FrameSurface
          source={source}
          frame={frame}
          label="追踪结果画板"
          className="motion-board pin-readonly"
          description="左右键逐帧检查，上下键切换追踪点"
          onStart={({ target }) => {
            const pin = target.dataset?.point
            if (pin !== undefined) select(Number(pin))
          }}
          onKeyDown={(e) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return
            if (e.key === 'ArrowLeft') seek(Math.max(0, frame - 1))
            else if (e.key === 'ArrowRight') seek(Math.min(frames.length - 1, frame + 1))
            else if (e.key === 'ArrowUp') select((index + row.length - 1) % row.length)
            else if (e.key === 'ArrowDown') select((index + 1) % row.length)
            else return
            e.preventDefault()
          }}
        >
          <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
            <path d={path} vectorEffect="non-scaling-stroke" />
          </svg>
          {row.map(
            ([x, y, shown], i) =>
              shown && (
                <i
                  key={i}
                  aria-hidden="true"
                  data-point={i}
                  className={`motion-point${index === i ? ' active' : ''}`}
                  style={position({ x, y })}
                >
                  {i + 1}
                </i>
              ),
          )}
        </FrameSurface>
        <svg className="pin-visibility" viewBox={`0 0 ${frames.length} 2`} preserveAspectRatio="none" aria-hidden="true">
          <path d={rail} strokeWidth="2" />
          <line x1={frame + 0.5} x2={frame + 0.5} y1={0} y2={2} vectorEffect="non-scaling-stroke" />
        </svg>
        <FrameBar source={timeline} frame={frame} seek={seek} />
      </div>
      <div className="studio-picture-row" role="group" aria-label="逐点可见性">
        {row.map(([x, y, shown], i) => (
          <button
            key={i}
            type="button"
            className="btn"
            aria-pressed={index === i}
            aria-label={`检查追踪点 ${i + 1}`}
            aria-description={shown ? coordinates({ x, y }) : '隐藏'}
            onClick={() => select(i)}
          >
            {i + 1} · {shown ? coordinates({ x, y }) : '隐藏'}
          </button>
        ))}
      </div>
      <small>亮线为可见区间。可在「轨迹生成」中复用连续可见的片段，隐藏帧不连线。</small>
    </section>
  )
}

export function PinsEditor({ spec, media, set, store, result }: EditorProps<'pins'>) {
  const source = media[0]!
  const image = media[1]
  const previous = useRef(image)
  const board = useRef<HTMLDivElement>(null)
  const [inspect, review] = useState(false)
  const [selected, select] = useState(0)
  const [cursor, aim] = useState<Point>()
  const [drag, preview] = useState<Point[]>()
  const [duplicate, warn] = useState(false)
  const { mode, points } = spec
  const active = Math.min(selected, points.length - 1)
  const limit = mode === 'stamp' ? 1 : mode === 'surface' ? 4 : 8
  const display = drag ?? points
  const valid = mode === 'stamp' ? display.length === 1 : mode === 'surface' && clockwise(display)
  const focus = (index: number, p?: Point) => {
    select(Math.max(0, index))
    aim(p)
    warn(false)
    board.current?.focus({ preventScroll: true })
  }
  const change = (next: Point[], at: number) => {
    const point = next[at]
    if (point && next.some((p, i) => i !== at && p.x === point.x && p.y === point.y)) return warn(true)
    focus(at)
    set({ ...spec, points: next })
  }
  const remove = (i: number) => change(points.toSpliced(i, 1), Math.max(0, i - 1))
  const add = (point: Point) => {
    if (mode === 'stamp' && points.length === 1) change([point], 0)
    else if (points.length < limit) change([...points, point], points.length)
  }
  const start = ({ x, y, target }: SurfaceStart) => {
    const i = Number(target.dataset?.point ?? -1)
    const anchor = points[i]
    if (!anchor) return { end: add }
    focus(i)
    const moved = (p: Point) => points.with(i, { x: unit(anchor.x + (p.x - x)), y: unit(anchor.y + (p.y - y)) })
    return {
      move: (p: Point) => preview(moved(p)),
      cancel: () => preview(undefined),
      end: (p: Point) => {
        preview(undefined)
        if (p.x !== x || p.y !== y) change(moved(p), i)
      },
    }
  }
  const switchMode = (next: Spec['mode']) => {
    if (image) previous.current = image
    const file = next === 'points' ? undefined : previous.current
    aim(undefined)
    warn(false)
    set({ ...spec, mode: next }, file ? [source, file] : [source])
  }
  if (inspect && result?.studioData?.pinFrames)
    return (
      <section className="pin-review">
        <div className="studio-picture-row">
          <button type="button" className="btn" onClick={() => review(false)}>
            返回首帧编辑
          </button>
          <small>检查上次结果，不包含本次修改。</small>
        </div>
        <PinInspection result={result} />
      </section>
    )
  return (
    <div className="studio-picture studio-motion motion-editor film-tools film-selections pin-editor">
      <div className="layout-workspace">
        <div className="layout-tools" role="group" aria-label="首帧工具">
          <button
            type="button"
            disabled={points.length >= limit}
            aria-pressed={!!cursor}
            onClick={() => focus(active, cursor ? undefined : center)}
          >
            <Plus />
            添加追踪点
          </button>
          <button type="button" disabled={!points.length} onClick={() => change([], 0)}>
            <Trash />
            清空追踪点
          </button>
          {result?.studioData?.pinFrames && (
            <button type="button" onClick={() => review(true)}>
              检查追踪
            </button>
          )}
          <small>
            首帧 · {points.length} / {limit} 点
          </small>
        </div>
        <FrameSurface
          key={source.asset}
          source={source}
          ref={board}
          frame={0}
          revision={spec}
          label="多点追踪画板"
          description="单击落点，拖动调整。Insert 添加准星，方向键移动，按住 Shift 加快，回车落点，Delete 删除"
          className="motion-board"
          onStart={start}
          onKeyDown={(e) => {
            if (e.altKey || e.ctrlKey || e.metaKey) return
            const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
            const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
            if (e.key === 'Escape' && cursor) focus(active)
            else if (e.key === 'Insert' && points.length < limit) focus(active, center)
            else if (e.key === 'Enter' && !e.repeat) add(cursor ?? center)
            else if ((e.key === 'Delete' || e.key === 'Backspace') && active >= 0) remove(active)
            else if (dx || dy) {
              const p = cursor ?? points[active] ?? center
              const step = e.shiftKey ? 10 : 1
              const next = { x: unit(p.x + (dx * step) / source.width), y: unit(p.y + (dy * step) / source.height) }
              if (cursor || active < 0) aim(next)
              else change(points.with(active, next), active)
            } else return
            e.preventDefault()
          }}
        >
          {image && valid && <Sticker spec={spec} points={display} asset={image.asset} />}
          {mode === 'surface' && display.length > 1 && (
            <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
              <polyline points={display.map((p) => `${p.x},${p.y}`).join(' ')} vectorEffect="non-scaling-stroke" />
              {display.length === 4 && (
                <line x1={display[3]!.x} y1={display[3]!.y} x2={display[0]!.x} y2={display[0]!.y} vectorEffect="non-scaling-stroke" />
              )}
            </svg>
          )}
          {display.map((point, i) => (
            <i key={i} aria-hidden="true" className={`motion-point${i === active ? ' active' : ''}`} data-point={i} style={position(point)}>
              {i + 1}
            </i>
          ))}
          {cursor && (
            <span aria-hidden="true" className="layout-sample-point studio-aim" style={position(cursor)}>
              <Crosshair />
            </span>
          )}
        </FrameSurface>
        <div className="layout-hint">
          {duplicate ? (
            <small role="alert">追踪点不能重合，请换一个位置。</small>
          ) : (
            <small>{cursor ? '方向键移动准星，Shift 加快，回车落点，Esc 取消。' : '在首帧点选目标，拖动编号或用方向键微调。'}</small>
          )}
        </div>
      </div>
      <aside>
        <section>
          <strong>追踪方式</strong>
          <Choice options={modes} label="追踪方式" value={mode} onChange={(value) => switchMode(value as Spec['mode'])} />
          <small>
            {mode === 'points'
              ? '追踪 1–8 个独立位置，遮挡时隐藏对应标记。'
              : mode === 'stamp'
                ? '贴纸中心跟随一个点，遮挡时隐藏。'
                : '从左上角起，按右上、右下、左下的顺序标四角。任一角隐藏或平面失效时隐藏贴图。'}
          </small>
          {mode !== 'points' && (
            <>
              {image && (
                <div className="film-selection-image">
                  <FilmFrame key={image.asset} source={image} time={0} label="贴图" />
                </div>
              )}
              <MediaPicker
                label={image ? '更换贴图' : '选择贴图'}
                store={store}
                kinds={['image']}
                onPick={(file) => set(spec, [source, file])}
              />
              {mode === 'stamp' && (
                <Field label="贴纸宽度">
                  <Slider
                    name="贴纸宽度"
                    min={0.01}
                    max={1}
                    step={0.01}
                    scale={100}
                    value={spec.size}
                    format={percent}
                    onCommit={(size) => set({ ...spec, size })}
                  />
                </Field>
              )}
              <Field label="不透明度">
                <Slider
                  name="不透明度"
                  min={0.01}
                  max={1}
                  step={0.01}
                  scale={100}
                  value={spec.opacity}
                  format={percent}
                  onCommit={(opacity) => set({ ...spec, opacity })}
                />
              </Field>
            </>
          )}
        </section>
        <section>
          <strong>首帧定位</strong>
          {points.length > limit && (
            <button
              className="btn"
              type="button"
              onClick={() => (mode === 'stamp' ? change([points[active]!], 0) : change(points.slice(0, 4), 0))}
            >
              {mode === 'stamp' ? `仅用第 ${active + 1} 点` : '保留前四点'}
            </button>
          )}
          {mode === 'surface' && points.length === 4 && !valid && <small role="alert">四角不能交叉或凹陷，请拖动编号调整。</small>}
          {points.length ? (
            <div className="studio-marks">
              {points.map((point, i) => (
                <div key={i} className="motion-row">
                  <button
                    type="button"
                    aria-label={`定位追踪点 ${i + 1}`}
                    aria-description={coordinates(point)}
                    aria-pressed={i === active}
                    onClick={() => focus(i)}
                  >
                    <b>{i + 1}</b> {mode === 'surface' && corners[i]} {coordinates(point)}
                  </button>
                  <button type="button" aria-label={`删除追踪点 ${i + 1}`} onClick={() => remove(i)}>
                    <Trash />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <small>{mode === 'surface' ? '先选择左上角。' : '请在画面上选择第一个点。'}</small>
          )}
          <small>BootsTAPIR · 建议 8 GiB 内存，NVIDIA 显存 4 GiB，CPU 较慢。生成后可在「轨迹生成」中复用可见片段。</small>
        </section>
      </aside>
    </div>
  )
}
