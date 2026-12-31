import { equal } from '@picreation/core'
import { cardTitle, readImage, type Recipe } from '@picreation/kernel/shared/image'
import { moveSize, projectTrack, type TimedPoint } from '@picreation/kernel/shared/studio'
import { pinRuns, pinTrajectory } from '@picreation/kernel/shared/studioReuse'
import type { StudioData } from '@picreation/plugin-api'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Play, Plus, Trash } from '../../icons'
import { useStore } from '../../store'
import type { Point } from '../camera'
import { Field, Slider } from '../controls'
import { extendMotion, motionAt, traceMotion } from '../MotionEditor'
import type { EditorProps } from './fields'
import { PictureSurface, type SurfaceStart } from './PictureSurface'
import { position, unit } from './TrackEditor'

type Props = EditorProps<'move'>
type Track = Props['spec']['tracks'][number]
type Source = { label: string; track: Track; aspect?: number }
type PinSource = { label: string; name: string; frames: NonNullable<StudioData['pinFrames']>; index: number; aspect: number }
const PALETTE = ['var(--sr-star)', '#65dfcb', '#ff92ac', '#96bfff', '#e5aaff', '#aaff87', '#ffad77', '#f1ee96']
const LIMIT = 256
const MAX_TRACKS = 8
const radius = 0.05
const firstTrack: Track = { name: '主体 1', points: [], radius }
// The last sample is frame 80, not the end of the 81st frame's exposure.
const FPS = 16
const LAST = 80
const seconds = (t: number) => Number(((t * LAST) / FPS).toFixed(4))

function usePaths(store: Props['store']) {
  const nodes = useStore(store, (s) => s.doc.nodes)
  return useMemo(() => {
    const paths: (Source | PinSource)[] = []
    for (const node of Object.values(nodes)) {
      const image = readImage(node)
      if (!image) continue
      const name = cardTitle({ nodes }, image) || '未命名'
      const from = (recipe: Recipe, label: string, current?: Recipe | null) => {
        const motion = recipe.creation?.motion
        if (motion && !equal(motion, current?.creation?.motion)) {
          paths.push({
            label: `${label} · 运动提示 · ${motion.subject}`,
            track: { name: motion.subject, points: motion.points, radius },
            aspect: recipe.width / recipe.height,
          })
        }
        const saved = recipe.creation?.studio?.spec
        if (saved?.kind === 'move' && !equal(saved, current?.creation?.studio?.spec)) {
          for (const track of saved.tracks) paths.push({ label: `${label} · ${track.name}`, track })
        }
      }
      if (image.recipe) from(image.recipe, name)
      image.results.forEach((result, i) => {
        const label = `${name} · 结果 ${i + 1}`
        if (result.made) from(result.made.recipe, label, image.recipe)
        const frames = result.studioData?.pinFrames
        frames?.[0]?.forEach((_, index) => {
          const pin = `追踪点 ${index + 1}`
          paths.push({
            label: `${label} · ${pin}`,
            name: `${name.slice(0, 110)} · ${pin}`,
            frames,
            index,
            aspect: result.width / result.height,
          })
        })
        if (result.tracking) {
          const { points, mask } = result.tracking
          paths.push({
            label: `${label} · 追踪中心`,
            track: { name: name.slice(0, 120), points, radius },
            aspect: mask.width / mask.height,
          })
        }
      })
    }
    return paths
  }, [nodes])
}

function Timing({ points, index, change }: { points: TimedPoint[]; index: number; change: (t: number) => void }) {
  const [invalid, edit] = useState<string>()
  const point = points[index]!
  const previous = points[index - 1],
    next = points[index + 1]
  if (!previous || !next)
    return (
      <small>
        {index ? '终点' : '起点'} · {seconds(point.t)} 秒
      </small>
    )
  return (
    <>
      <label className="studio-motion-row">
        到达时间（秒）
        <input
          type="number"
          step="any"
          inputMode="decimal"
          aria-label="到达时间（秒）"
          aria-invalid={invalid !== undefined}
          min={seconds(previous.t)}
          max={seconds(next.t)}
          value={invalid ?? seconds(point.t)}
          onChange={(e) => {
            const t = (Number(e.target.value) * FPS) / LAST
            if (!(t > previous.t && t < next.t)) return edit(e.target.value)
            edit(undefined)
            change(t)
          }}
          onBlur={() => edit(undefined)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            if (e.key === 'Escape' && invalid !== undefined) {
              e.preventDefault()
              e.stopPropagation()
              edit(undefined)
            }
          }}
        />
      </label>
      {invalid !== undefined && (
        <small role="alert">
          需在 {seconds(previous.t)} 和 {seconds(next.t)} 秒之间，已保留原时间。
        </small>
      )}
    </>
  )
}

export function MoveEditor({ spec, media, store, set }: Props) {
  const { width, height } = moveSize(media)
  const paths = usePaths(store)
  const { tracks } = spec
  const board = useRef<HTMLDivElement>(null)
  const [subject, choose] = useState(0)
  const [index, select] = useState(0)
  const [crop, note] = useState<{ points: TimedPoint[]; original: TimedPoint[]; count: number }>()
  const active = Math.min(subject, Math.max(0, tracks.length - 1))
  const track = tracks[active] ?? firstTrack
  const { points } = track
  const selected = Math.min(index, Math.max(0, points.length - 1))
  const current = points[selected]
  const full = tracks.length === MAX_TRACKS
  const focus = (i: number, point = 0) => {
    choose(i)
    select(point)
    board.current?.focus({ preventScroll: true })
  }
  const change = (patch: Partial<Track>) => {
    const next = { ...track, ...patch }
    set({ ...spec, tracks: tracks.length ? tracks.with(active, next) : [next] })
  }
  const draw = (next: TimedPoint[], at = 0) => {
    change({ points: next })
    focus(active, at)
  }
  const add = (item?: Track) => {
    let n = tracks.length + 1
    while (tracks.some((t) => t.name === `主体 ${n}`)) n++
    const next = item ?? { name: `主体 ${n}`, points: [], radius }
    if (!points.length) {
      change(next)
      focus(active)
    } else {
      set({ ...spec, tracks: [...tracks, next] })
      focus(tracks.length)
    }
  }
  const [pending, choosePin] = useState<{ source: PinSource; runs: ReturnType<typeof pinRuns> }>()
  const selection = pending && paths.includes(pending.source) ? pending : undefined
  const reuse = (source: Track, aspect?: number) => {
    choosePin(undefined)
    const { points: projected, clipped } = projectTrack(source.points, aspect, width / height)
    note(clipped ? { points: projected, original: source.points, count: clipped } : undefined)
    add(projected === source.points ? source : { ...source, points: projected })
  }
  const reusePin = ({ frames, index, name, aspect }: PinSource, first: number, last: number) => {
    reuse({ name, radius, points: pinTrajectory(frames, index, first, last) }, aspect)
  }
  const pick = (from: Source | PinSource) => {
    if ('track' in from) return reuse(from.track, from.aspect)
    const runs = pinRuns(from.frames, from.index)
    const run = runs[0]
    if (run && run.first === 0 && run.last === from.frames.length - 1) reusePin(from, run.first, run.last)
    else choosePin({ source: from, runs })
  }
  const remove = () => {
    if (!current) return
    const next = points.toSpliced(selected, 1)
    if (next.length && selected === 0) next[0] = { ...next[0]!, t: 0 }
    if (next.length > 1 && selected === next.length) next[selected - 1] = { ...next[selected - 1]!, t: 1 }
    draw(next, Math.max(0, Math.min(selected, next.length - 1)))
  }
  const insert = () => {
    if (points.length >= LIMIT) return
    if (points.length < 2)
      return draw(extendMotion(points, { x: current && current.x < 0.5 ? 0.75 : 0.25, y: current?.y ?? 0.5 }), points.length)
    const i = Math.min(selected + 1, points.length - 1)
    const a = points[i - 1]!,
      b = points[i]!
    const t = (a.t + b.t) / 2
    if (t > a.t && t < b.t) draw(points.toSpliced(i, 0, { ...motionAt(points, t), t }), i)
  }

  const [preview, show] = useState<TimedPoint[]>()
  const [stroke, trace] = useState('')
  const [origin, play] = useState<number>()
  const [frame, seek] = useState<number>()
  const playable = tracks.some((t) => t.points.length > 1)
  const playing = origin !== undefined
  const toggle = () => {
    if (!playable) return
    if (playing) return play(undefined)
    const start = frame === undefined || frame === LAST ? 0 : frame
    seek(start)
    play(performance.now() - (start * 1000) / FPS)
  }
  useLayoutEffect(() => {
    play(undefined)
    seek(undefined)
  }, [tracks])
  useLayoutEffect(() => {
    if (origin === undefined) return
    let id: number
    const tick = (now: number) => {
      const at = Math.max(0, Math.min(LAST, Math.floor(((now - origin) * FPS) / 1000)))
      seek(at)
      if (at < LAST) id = requestAnimationFrame(tick)
      else play(undefined)
    }
    id = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(id)
  }, [origin])

  const start = ({ x, y, rect, target }: SurfaceStart) => {
    const i = Number(target.dataset?.point ?? -1)
    if (i < 0 && points.length >= LIMIT) return
    play(undefined)
    seek(undefined)
    if (!points.length) {
      const path: Point[] = [{ x, y }]
      const distance = (p: Point) => Math.hypot((p.x - path.at(-1)!.x) * rect.width, (p.y - path.at(-1)!.y) * rect.height)
      trace(`${x * width},${y * height}`)
      return {
        move: (p: Point) => {
          if (distance(p) < 2) return
          path.push(p)
          trace((line) => `${line} ${p.x * width},${p.y * height}`)
        },
        end: (p: Point) => {
          if (path.length > 1 || distance(p) >= 2) path.push(p)
          const next = traceMotion(path, rect.width, rect.height, LIMIT)
          draw(next, next.length - 1)
          trace('')
        },
        cancel: () => trace(''),
      }
    }
    const old = points[i]
    if (old) select(i)
    const moved = (p: Point) =>
      !old
        ? extendMotion(points, p)
        : Math.hypot((p.x - x) * rect.width, (p.y - y) * rect.height) < 2
          ? points
          : points.with(i, { ...old, x: unit(old.x + (p.x - x)), y: unit(old.y + (p.y - y)) })
    return {
      move: (p: Point) => show(moved(p)),
      cancel: () => show(undefined),
      end: (p: Point) => {
        const next = moved(p)
        show(undefined)
        if (next !== points) draw(next, old ? i : points.length)
      },
    }
  }
  // Static lines and up to 256 handles shouldn't be rebuilt on every playback tick.
  const lines = useMemo(
    () => (
      <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        {tracks.map((t, i) => {
          const path = i === active && preview ? preview : t.points
          const first = path[0]
          return (
            first && (
              <g key={i} stroke={PALETTE[i]} opacity={i === active ? 1 : 0.76}>
                {t.radius > 0 && (
                  <circle
                    cx={first.x * width}
                    cy={first.y * height}
                    r={t.radius * Math.min(width, height)}
                    fill={PALETTE[i]}
                    fillOpacity={0.19}
                    vectorEffect="non-scaling-stroke"
                  />
                )}
                <polyline
                  points={path.map((p) => `${p.x * width},${p.y * height}`).join(' ')}
                  vectorEffect="non-scaling-stroke"
                  strokeDasharray={i !== active ? '5 5' : undefined}
                />
              </g>
            )
          )
        })}
        {stroke && <polyline points={stroke} stroke={PALETTE[active]} vectorEffect="non-scaling-stroke" />}
      </svg>
    ),
    [active, tracks, width, height, preview, stroke],
  )
  const handles = useMemo(() => {
    const path = preview ?? points
    return path.map((p, i) => {
      const dense = path.length > 16 && i !== selected && i > 0 && i !== path.length - 1
      return (
        <i
          aria-hidden="true"
          data-point={i}
          className={`motion-point${i === selected ? ' active' : ''}${dense ? ' studio-dense' : ''}`}
          key={i}
          style={{
            ...position(p),
            borderColor: PALETTE[active],
            color: i !== selected ? PALETTE[active] : undefined,
            background: i === selected ? PALETTE[active] : undefined,
          }}
        >
          {!dense && i + 1}
        </i>
      )
    })
  }, [points, preview, selected, active])
  const pathOptions = useMemo(
    () =>
      paths.map((source, i) => (
        <option key={i} value={i}>
          {source.label}
        </option>
      )),
    [paths],
  )
  const pointOptions = useMemo(
    () =>
      points.map((p, i) => (
        <option key={i} value={i}>
          {i + 1} · {Math.round(p.x * 100)}%, {Math.round(p.y * 100)}% · {seconds(p.t)} 秒
        </option>
      )),
    [points],
  )
  return (
    <div className="studio-picture studio-motion motion-editor">
      <div className="layout-workspace">
        <div className="layout-tools" role="group" aria-label="轨迹工具">
          <button type="button" disabled={full || points.length < 2} onClick={() => add()}>
            <Plus />
            添加主体
          </button>
          <button type="button" disabled={points.length >= LIMIT} onClick={insert}>
            <Plus />
            {points.length > 1 ? '插入点' : '添加点'}
          </button>
          <button type="button" disabled={!points.length} onClick={() => draw([])}>
            <Trash />
            重画轨迹
          </button>
        </div>
        <PictureSurface
          ref={board}
          source={media[0]!}
          width={width}
          height={height}
          label="轨迹画板"
          className="motion-board"
          revision={spec}
          description="拖动画轨迹，或逐点单击。回车添加点，方向键移动，按住 Shift 加快，Delete 删除，空格播放或暂停"
          onStart={start}
          onKeyDown={(e) => {
            if (e.altKey || e.ctrlKey || e.metaKey) return
            const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
            const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
            if (e.key === ' ') {
              if (!e.repeat) toggle()
            } else if (e.key === 'Enter') {
              if (!e.repeat) insert()
            } else if (e.key === 'Delete' || e.key === 'Backspace') remove()
            else if (current && (dx || dy)) {
              const step = e.shiftKey ? 10 : 1
              draw(
                points.with(selected, { ...current, x: unit(current.x + (step * dx) / width), y: unit(current.y + (step * dy) / height) }),
                selected,
              )
            } else return
            e.preventDefault()
          }}
        >
          {lines}
          {!playing && handles}
          {frame !== undefined &&
            tracks.map(
              (t, i) =>
                t.points.length > 1 && (
                  <i
                    key={i}
                    aria-hidden="true"
                    className="motion-marker"
                    style={{ ...position(motionAt(t.points, frame / LAST)), borderColor: PALETTE[i] }}
                  />
                ),
            )}
        </PictureSurface>
        <div className="layout-hint motion-player">
          <button type="button" aria-label={playing ? '暂停预览' : '播放预览'} disabled={!playable} onClick={toggle}>
            <Play playing={playing} />
            {playing ? '暂停' : '预览'}
          </button>
          <input
            type="range"
            min={0}
            max={LAST}
            disabled={!playable}
            value={frame ?? 0}
            aria-label="预览进度"
            aria-valuetext={`${(frame ?? 0) / FPS} 秒`}
            onChange={(e) => {
              play(undefined)
              seek(Number(e.target.value))
            }}
          />
          <span>
            {((frame ?? 0) / FPS).toFixed(2)} / {LAST / FPS} 秒
          </span>
        </div>
      </div>
      <aside>
        <section>
          <div className="studio-motion-row">
            <strong>运动主体</strong>
            <small>
              {tracks.length} / {MAX_TRACKS}
            </small>
          </div>
          {tracks.length > 1 && (
            <div className="studio-picture-row studio-tracks">
              {tracks.map((t, i) => (
                <button type="button" className="btn" key={i} aria-pressed={i === active} onClick={() => focus(i)}>
                  <i style={{ background: PALETTE[i] }} />
                  <span>{t.name || `主体 ${i + 1}`}</span>
                </button>
              ))}
            </div>
          )}
          <div className="studio-motion-row">
            <input
              className="motion-subject"
              type="text"
              aria-label="主体名称"
              maxLength={120}
              value={track.name}
              placeholder="主体名称"
              onChange={(e) => change({ name: e.target.value })}
            />
            <button
              type="button"
              className="btn"
              aria-label="删除主体"
              data-tip="删除主体"
              disabled={!tracks.length}
              onClick={() => {
                set({ ...spec, tracks: tracks.toSpliced(active, 1) })
                focus(Math.max(0, active - 1))
              }}
            >
              <Trash />
            </button>
          </div>
          <select
            aria-label="复用轨迹"
            disabled={!paths.length || (full && !!points.length)}
            value=""
            onChange={(e) => pick(paths[Number(e.target.value)]!)}
          >
            <option disabled value="">
              {!paths.length ? '暂无可复用的轨迹' : full && points.length ? '主体已满' : '复用轨迹'}
            </option>
            {pathOptions}
          </select>
          {selection && (
            <>
              <small role="status">
                {selection.source.label} ·{' '}
                {selection.runs.length
                  ? '只复用连续可见的片段，不跨越隐藏帧。所选片段将铺满 5 秒。'
                  : '没有连续可见的两帧，请改选其他追踪点。'}
              </small>
              {selection.runs.length > 0 && (
                <select
                  aria-label="选择可见片段"
                  disabled={full && !!points.length}
                  value=""
                  onChange={(e) => {
                    const { first, last } = selection.runs[Number(e.target.value)]!
                    reusePin(selection.source, first, last)
                  }}
                >
                  <option disabled value="">
                    选择可见片段
                  </option>
                  {selection.runs.map(({ first, last }, i) => (
                    <option key={first} value={i}>
                      第 {first}–{last} 帧 · 共 {last - first + 1} 帧
                    </option>
                  ))}
                </select>
              )}
            </>
          )}
          {crop?.points === points && (
            <small className="studio-caution" role="status">
              中心裁切后，{crop.count} 个点已移到画面边缘。
              <button type="button" className="btn" onClick={() => draw(crop.original)}>
                改为按比例铺满
              </button>
            </small>
          )}
          <label className="studio-radius">
            轨迹半径
            <input
              type="range"
              aria-label="轨迹半径"
              min={0}
              max={0.25}
              step={0.001}
              value={track.radius}
              onChange={(e) => change({ radius: Number(e.target.value) })}
            />
            <span>{Math.round(track.radius * Math.min(width, height))} px</span>
          </label>
          <small>
            起点圆圈为带动范围。画面按 {width} × {height} 居中裁切。
          </small>
        </section>
        <section>
          <div className="studio-motion-row">
            <strong>分段时间</strong>
            <small>
              {points.length} / {LIMIT} 点
            </small>
          </div>
          <small>
            {!points.length
              ? '拖动画出轨迹，或单击放置起点。'
              : points.length === 1
                ? '再点一下，放置终点。'
                : '拖动编号调整位置，选中间点可改到达时间。'}
          </small>
          {current && (
            <>
              <div className="studio-motion-row">
                <select aria-label="选择轨迹点" value={selected} onChange={(e) => focus(active, Number(e.target.value))}>
                  {pointOptions}
                </select>
                <button type="button" aria-label="删除轨迹点" className="btn" data-tip="删除轨迹点" onClick={remove}>
                  <Trash />
                </button>
              </div>
              <Timing
                key={`${active}-${selected}`}
                index={selected}
                points={points}
                change={(t) => change({ points: points.with(selected, { ...current, t }) })}
              />
            </>
          )}
        </section>
        <Field label="生成步数">
          <Slider name="生成步数" min={1} max={60} step={1} value={spec.steps} onCommit={(steps) => set({ ...spec, steps })} />
        </Field>
      </aside>
    </div>
  )
}
