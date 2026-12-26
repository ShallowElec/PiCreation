import { equal } from '@picreation/core'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { pathNodes, type VectorArt, type VectorPath } from '@picreation/kernel/shared/studioFiles'
import { studioDataSchema } from '@picreation/plugin-api'
import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { Point } from '../camera'
import { Choice, Slider } from '../controls'
import { MediaPicker, StudioExport, type EditorProps } from './fields'
import { PictureSurface, StudioColor, type SurfaceStart } from './PictureSurface'
import { Preview } from './Preview'
import './vectorEditor.css'

type Props = EditorProps<'vector'>
type Handle = Point & { kind: 'anchor' | 'control'; from: number; to: number }
const views = [
  { value: 'vector', label: '矢量图' },
  { value: 'compare', label: '叠加对比' },
  { value: 'source', label: '原图' },
]

function geometry(d: string) {
  const points: Handle[] = []
  const guides: [number, number][] = []
  // Keep token spans so moving one point never rewrites the precision of any other point.
  const words = d.matchAll(/\S+/gu)
  let start = 0
  let last = 0
  for (const { op, values } of pathNodes(d)) {
    words.next()
    if (op === 'Z') {
      last = start
      continue
    }
    const end = points.length + values.length / 2 - 1
    if (op === 'M') start = end
    if (op === 'C' || op === 'Q') guides.push([last, points.length], [end - 1, end])
    for (let i = 0; i < values.length; i += 2) {
      const from = words.next().value!.index
      const y = words.next().value!
      points.push({
        x: values[i]!,
        y: values[i + 1]!,
        kind: i + 2 === values.length ? 'anchor' : 'control',
        from,
        to: y.index + y[0].length,
      })
    }
    last = end
  }
  return { points, guides }
}

const replacePoint = (d: string, point: Handle, at: Point) => `${d.slice(0, point.from)}${at.x} ${at.y}${d.slice(point.to)}`
const shifted = (n: number, by: number) => (by === 0 ? n : Math.max(-65536, Math.min(65536, Number((n + by).toFixed(3)))))
const pointName = (p: Handle) => (p.kind === 'anchor' ? '锚点' : '控制点')

function marker(p: Handle, i: number, width: number, height: number, selected?: Point) {
  const { x, y } = selected ?? p
  return (
    <i
      key={i}
      aria-hidden="true"
      data-vector-point={i}
      data-kind={p.kind}
      className={selected ? 'vector-point active' : 'vector-point'}
      style={{ left: `${(100 * x) / width}%`, top: `${(100 * y) / height}%` }}
    />
  )
}

function Paint({ label, value, change }: { label: string; value: string; change(color: string): void }) {
  const [previous, remember] = useState('#000000')
  const off = value === 'none'
  return (
    <div className="studio-picture-row vector-paint">
      <StudioColor label={`${label}颜色`} value={off ? previous : value} change={change} />
      <button
        type="button"
        className="btn small"
        aria-pressed={off}
        onClick={() => {
          if (!off) remember(value)
          change(off ? previous : 'none')
        }}
      >
        无{label}
      </button>
    </div>
  )
}

export function VectorEditor({ spec, media, result, set, store }: Props) {
  const source = media[0]!
  const made = result?.made?.recipe.creation?.studio
  const saved = made?.spec.kind === 'vector' && made.media[0]?.asset === source.asset ? result?.studioData?.art : undefined
  const raw = spec.art ?? saved
  const art = useMemo(() => {
    if (!raw || raw.width !== source.width || raw.height !== source.height) return
    const checked = studioDataSchema.safeParse({ art: raw })
    if (checked.success) return checked.data.art
  }, [raw, source.width, source.height])
  const [retrace, startOver] = useState(false)
  const fresh = () => {
    startOver(true)
    set({ kind: 'vector' })
  }
  const picker = (
    <MediaPicker
      store={store}
      kinds={['image']}
      label="更换矢量原图"
      onPick={(image) => {
        if (image.asset !== source.asset) set({ kind: 'vector' }, [image])
      }}
    />
  )
  if (!art || (retrace && !spec.art)) {
    return (
      <div className="studio-split">
        <Preview key={source.asset} media={source} label="矢量原图" />
        <section>
          <strong>从原图提取路径</strong>
          {raw && !art && <p role="alert">路径无效或与原图尺寸不符，无法预览和导出。</p>}
          <p className="quiet">适合图标、标志和示意图。保存并运行后，可在结果中编辑路径并导出 SVG。</p>
          {spec.art && (
            <button type="button" className="btn" onClick={fresh}>
              重新矢量化
            </button>
          )}
          {art && (
            <button type="button" className="btn" onClick={() => set({ kind: 'vector', art })}>
              使用上次结果
            </button>
          )}
          {picker}
        </section>
      </div>
    )
  }
  return (
    <Drawing
      key={source.asset}
      source={source}
      art={art}
      picker={picker}
      editing={!!spec.art}
      save={(next) => set({ kind: 'vector', art: next })}
      fresh={fresh}
    />
  )
}

function Drawing({
  source,
  art,
  picker,
  editing,
  save,
  fresh,
}: {
  source: StudioMedia
  art: VectorArt
  picker: ReactNode
  editing: boolean
  save(art: VectorArt): void
  fresh(): void
}) {
  const [initial] = useState(art)
  const [view, show] = useState('vector')
  const [handles, reveal] = useState(true)
  const [layer, choose] = useState(0)
  const [index, select] = useState(0)
  const [preview, drag] = useState<Point>()
  const [error, warn] = useState('')
  const board = useRef<HTMLDivElement>(null)
  const { width, height, paths } = art
  const active = Math.min(layer, paths.length - 1)
  const path = paths[active]!
  const { points, guides } = useMemo(() => geometry(path.d), [path.d])
  const selected = Math.min(index, points.length - 1)
  const point = points[selected]!
  const shown = preview ?? point
  const d = preview ? replacePoint(path.d, point, preview) : path.d
  const original = view === 'source'
  const selectPath = (i: number) => {
    choose(i)
    select(0)
    reveal(true)
    warn('')
  }
  const change = (patch: Partial<VectorPath>) => {
    const next = { ...art, paths: paths.with(active, { ...path, ...patch }) }
    // A longer pair of coordinates can take a drawing past the shared geometry limit.
    if (patch.d && patch.d.length > path.d.length && !studioDataSchema.safeParse({ art: next }).success) {
      return warn('路径数据超出上限，已保留原来的坐标。')
    }
    warn('')
    save(next)
  }
  const move = (p: Handle, to: Point) => {
    if (p.x !== to.x || p.y !== to.y) change({ d: replacePoint(path.d, p, to) })
  }
  const start = ({ target, x, y, rect }: SurfaceStart) => {
    if (original) return
    const hit = target.dataset?.vectorPath
    if (hit !== undefined) return selectPath(Number(hit))
    const i = Number(target.dataset?.vectorPoint)
    const p = points[i]
    if (!p) return
    select(i)
    const at = (to: Point) =>
      Math.hypot((to.x - x) * rect.width, (to.y - y) * rect.height) < 2
        ? p
        : { x: shifted(p.x, (to.x - x) * width), y: shifted(p.y, (to.y - y) * height) }
    return {
      move: (to: Point) => drag(at(to)),
      cancel: () => drag(undefined),
      end: (to: Point) => {
        drag(undefined)
        move(p, at(to))
      },
    }
  }
  const options = useMemo(
    () =>
      points.map((p, i) => (
        <option key={i} value={i}>
          {i + 1} · {pointName(p)} · {p.x}, {p.y}
        </option>
      )),
    [points],
  )
  const others = useMemo(
    () => points.map((p, i) => (i === selected ? null : marker(p, i, width, height))),
    [points, selected, width, height],
  )
  const unchanged = useMemo(() => equal(initial, art), [initial, art])
  const pair = (i: number) => {
    const p = i === selected ? shown : points[i]!
    return `${p.x} ${p.y}`
  }
  return (
    <div className="studio-picture vector-editor">
      <div>
        <div className="studio-picture-row vector-toolbar">
          <Choice value={view} label="对比方式" options={views} onChange={show} />
          <button
            type="button"
            className="btn small"
            disabled={original}
            aria-pressed={!original && handles}
            onClick={() => reveal(!handles)}
          >
            显示节点
          </button>
          <StudioExport data={{ art }} format="svg" />
        </div>
        <PictureSurface
          ref={board}
          source={source}
          customMedia={view === 'vector' ? null : undefined}
          className="vector-board"
          label="矢量画板"
          description="单击路径，拖动方形锚点或圆形控制点。用翻页键切换节点，方向键微调，按住 Shift 移动 10 像素。"
          revision={art}
          onStart={start}
          onKeyDown={(e) => {
            if (original || e.altKey || e.ctrlKey || e.metaKey) return
            const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
            const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
            const step = e.shiftKey ? 10 : 1
            if (e.key === 'PageUp') select(Math.max(0, selected - 1))
            else if (e.key === 'PageDown') select(Math.min(points.length - 1, selected + 1))
            else if (dx || dy) move(point, { x: shifted(point.x, dx * step), y: shifted(point.y, dy * step) })
            else return
            reveal(true)
            e.preventDefault()
          }}
        >
          {!original && (
            <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
              <g opacity={view === 'compare' ? 0.5 : 1}>
                {paths.map((p, i) => (
                  <path
                    key={i}
                    data-vector-path={i}
                    d={i === active ? d : p.d}
                    fill={p.fill}
                    fillRule={p.rule}
                    stroke={p.stroke}
                    strokeWidth={p.weight}
                    opacity={p.opacity}
                  />
                ))}
              </g>
              {handles && (
                <g className="vector-guides" fill="none" pointerEvents="none">
                  <path d={d} vectorEffect="non-scaling-stroke" strokeDasharray="4 3" />
                  {!!guides.length && (
                    <path d={guides.map(([a, b]) => `M${pair(a)}L${pair(b)}`).join('')} vectorEffect="non-scaling-stroke" />
                  )}
                </g>
              )}
            </svg>
          )}
          {!original && handles && (
            <div className="vector-handles">
              {others}
              {marker(point, selected, width, height, shown)}
            </div>
          )}
        </PictureSurface>
        <small>
          {original ? '原图仅供对比，切回矢量图可继续编辑。' : '单击选择路径，拖动方形锚点或圆形控制点。方向键微调，按住 Shift 加快。'}
        </small>
        <small>公开分享时请明确标注由 AI 生成。</small>
        {error && <small role="alert">{error}</small>}
      </div>
      <aside>
        <section>
          <strong>
            路径 · {active + 1} / {paths.length}
          </strong>
          <select aria-label="选择路径" value={active} disabled={original} onChange={(e) => selectPath(Number(e.target.value))}>
            {paths.map((p, i) => (
              <option key={i} value={i}>
                路径 {i + 1} · {p.fill === 'none' ? '无填充' : p.fill} / {p.stroke === 'none' ? '无描边' : p.stroke}
              </option>
            ))}
          </select>
          <select
            aria-label="选择节点"
            value={selected}
            disabled={original}
            onChange={(e) => {
              select(Number(e.target.value))
              reveal(true)
              board.current?.focus({ preventScroll: true })
            }}
          >
            {options}
          </select>
          <small aria-live="polite">
            {pointName(point)} {selected + 1} · X {shown.x} · Y {shown.y}
          </small>
        </section>
        <fieldset disabled={original} key={active} aria-label="路径外观">
          <Paint label="填充" value={path.fill} change={(fill) => change({ fill })} />
          <Paint
            label="描边"
            value={path.stroke}
            change={(stroke) => change({ stroke, weight: stroke !== 'none' && !path.weight ? 1 : path.weight })}
          />
          <label className="studio-picture-row">
            填充规则
            <select
              aria-label="填充规则"
              value={path.rule}
              onChange={(e) => change({ rule: e.target.value === 'evenodd' ? 'evenodd' : 'nonzero' })}
            >
              <option value="nonzero">非零环绕</option>
              <option value="evenodd">奇偶交替</option>
            </select>
          </label>
          <div className="studio-picture-row">
            描边宽度
            <Slider name="描边宽度" value={path.weight} min={0} max={1024} step={0.1} onCommit={(weight) => change({ weight })} />
          </div>
          <div className="studio-picture-row">
            不透明度
            <Slider
              name="不透明度"
              value={path.opacity}
              min={0}
              max={1}
              step={0.01}
              scale={100}
              format={(n) => `${Math.round(n * 100)}%`}
              onCommit={(opacity) => change({ opacity })}
            />
          </div>
        </fieldset>
        <section>
          <small>{editing ? '运行时将按当前路径渲染。' : '正在预览上次结果。编辑路径后按新路径渲染，否则运行时会重新提取。'}</small>
          <div className="studio-picture-row">
            {editing ? (
              <button type="button" className="btn" disabled={unchanged} onClick={() => save(initial)}>
                重置路径
              </button>
            ) : (
              <button type="button" className="btn" onClick={() => save(art)}>
                使用上次结果
              </button>
            )}
            <button type="button" className="btn" onClick={fresh}>
              重新矢量化
            </button>
            {picker}
          </div>
        </section>
      </aside>
    </div>
  )
}
