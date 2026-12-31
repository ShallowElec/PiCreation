import { equal } from '@picreation/core'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { motionWords } from '@picreation/kernel/shared/creativePlan'
import { cardTitle, readImage, type Recipe } from '@picreation/kernel/shared/image'
import { creationPatch, motionSchema, type Motion } from '@picreation/kernel/shared/regions'
import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type RefObject, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import type { RecipeEdit } from '../actions'
import { Eye, Film, Off, Play, Plus, Trash, Undo } from '../icons'
import { isTyping } from '../keys'
import { holdModal, ownsKeys } from '../modal'
import { holds, useStore, type Store } from '../store'
import type { Point } from './camera'
import './layoutEditor.css'
import './motionEditor.css'

interface Props {
  store: Store
  recipe: Recipe
  edit: RecipeEdit
  asset?: string | undefined
}

type Path = Motion['points']
const LIMIT = 16
const unit = (v: number) => Math.max(0, Math.min(1, v))
const position = ({ x, y }: Point) => ({ left: `${100 * x}%`, top: `${100 * y}%` })
const coords = ({ x, y }: Point) => `${x},${y}`
const stop = (event: SyntheticEvent) => event.stopPropagation()
const seconds = (t: number, duration: number) => Number((t * duration).toFixed(3))

function between(a: Path[number], b: Path[number], t: number): Point {
  const f = (t - a.t) / (b.t - a.t)
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f }
}

/** Time is a share of the current clip, not the clip on which the path was first drawn. */
export function motionAt(points: Path, t: number): Point {
  const i = points.findIndex((p) => p.t >= t)
  if (i < 0) return points.at(-1)!
  if (i === 0 || points[i]!.t === t) return points[i]!
  return between(points[i - 1]!, points[i]!, t)
}

/** Time by distance on the board, not pointer event frequency. Keep the biggest departures from that playback first. */
export function traceMotion(stroke: readonly Point[], width: number, height: number, limit = LIMIT): Path {
  const distance = (a: Point, b: Point) => Math.hypot((a.x - b.x) * width, (a.y - b.y) * height)
  const path: Path = []
  for (const point of stroke) {
    const last = path.at(-1)
    const t = last ? last.t + distance(point, last) : 0
    if (t !== last?.t) path.push({ ...point, t })
  }
  if (path.length < 2) return path
  const length = path.at(-1)!.t
  return simplify(path, limit, distance).map((point) => ({ ...point, t: point.t / length }))
}

/** Preserve measured pauses and changes of speed when fitting a track to the prompt editor. */
function simplify(path: Path, limit: number, distance: (a: Point, b: Point) => number): Path {
  const keep = [0, path.length - 1]
  while (keep.length < limit) {
    let worst = 5
    let index = 0
    let slot = 0
    for (let i = 1; i < keep.length; i++) {
      const from = keep[i - 1]!
      const to = keep[i]!
      for (let j = from + 1; j < to; j++) {
        const p = path[j]!
        const error = distance(p, between(path[from]!, path[to]!, p.t))
        if (error > worst) {
          worst = error
          index = j
          slot = i
        }
      }
    }
    if (!index) break
    keep.splice(slot, 0, index)
  }
  return keep.map((i) => path[i]!)
}

/** Extending the path reserves one segment at the end, keeping the relative timing of all previous segments. */
export function extendMotion(points: Path, at: Point): Path {
  const n = points.length
  const next = points.map((p) => ({ ...p, t: (p.t * (n - 1)) / n }))
  next.push({ ...at, t: n ? 1 : 0 })
  return next
}

export function MotionButton(props: Props) {
  const [card, setCard] = useState<string>()
  const count = props.recipe.creation?.motion?.points.length ?? 0
  return (
    <>
      <button
        type="button"
        className="layout-trigger"
        aria-haspopup="dialog"
        aria-label={`运动提示 ${count}`}
        data-tip="画出轨迹，生成分段运动提示词"
        onClick={(e) => setCard(e.currentTarget.closest<HTMLElement>('[data-node]')?.dataset.node ?? '')}
      >
        <Film /> 运动 <span>{count}</span>
      </button>
      {card !== undefined && createPortal(<MotionEditor {...props} card={card} close={() => setCard(undefined)} />, document.body)}
    </>
  )
}

function MotionSources({ store, card, onPick: onPick }: { store: Store; card: string; onPick(motion: Motion): void }) {
  const nodes = useStore(store, (s) => s.doc.nodes)
  const sources = useMemo(() => {
    const items = new Map<string, { name: string; motion: Motion }>()
    for (const node of Object.values(nodes)) {
      const image = readImage(node)
      if (!image) continue
      const title = cardTitle({ nodes }, image)
      const motion = image.recipe?.creation?.motion
      if (node.id !== card && motion) items.set(node.id, { name: title, motion })
      const add = (key: string, name: string, subject: string, points: Path) => {
        const fitted = points.length <= LIMIT ? points : simplify(points, LIMIT, (a, b) => Math.hypot(a.x - b.x, a.y - b.y) * 1024)
        items.set(node.id + ':' + key, { name, motion: { subject, points: fitted } })
      }
      const spec = image.recipe?.creation?.studio?.spec
      if (spec?.kind === 'move') spec.tracks.forEach((track, i) => add('path' + i, title, track.name, track.points))
      image.results.forEach(({ tracking }, i) => {
        if (tracking) add('track' + i, title + ' · 追踪 ' + (i + 1), '追踪主体', tracking.points)
      })
    }
    return items
  }, [card, nodes])
  return (
    <label className="layout-heading">
      复用轨迹
      <select
        aria-label="复用轨迹"
        value=""
        disabled={!sources.size}
        onChange={(e) => {
          const source = sources.get(e.target.value)
          if (source) onPick(source.motion)
        }}
      >
        <option value="" disabled>
          {sources.size ? '选择其他卡片' : '暂无其他轨迹'}
        </option>
        {[...sources].map(([id, { name, motion }]) => (
          <option key={id} value={id}>
            {name} · {motion.subject} · {motion.points.length} 点
          </option>
        ))}
      </select>
    </label>
  )
}

function MotionEditor({ store, recipe, asset, edit, card, close }: Props & { card: string; close(): void }) {
  const [start] = useState(() => ({ recipe, asset, visit: store.operation() }))
  const { width, height, duration } = start.recipe
  const saved = start.recipe.creation?.motion
  const [history, setHistory] = useState<Motion[]>(() => [saved ?? { subject: '', points: [] }])
  const [selected, select] = useState(0)
  const [moving, setMoving] = useState(false)
  const [hidden, setHidden] = useState(false)
  const [invalid, setInvalid] = useState<{ index: number; text: string }>()
  const writing = useRef(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const board = useRef<HTMLDivElement>(null)
  const draft = history.at(-1)!
  const { subject, points } = draft
  const current = points[selected]
  const motion = useMemo(() => (draft.points.length > 1 ? motionSchema.safeParse(draft).data : undefined), [draft])
  const feedback =
    !points.length && saved
      ? '应用后将移除运动提示。'
      : points.length < 2
        ? '至少需要起点和终点。'
        : invalid
          ? '请调整到达时间。'
          : !subject.trim()
            ? '请填写运动主体。'
            : '请检查主体中的特殊字符和到达时间。'
  const online = useStore(store, (s) => s.online && holds(s, 'edit') && start.visit.here())
  const conflict =
    recipe.model !== start.recipe.model ||
    recipe.output !== start.recipe.output ||
    width !== recipe.width ||
    height !== recipe.height ||
    duration !== recipe.duration ||
    asset !== start.asset ||
    !equal(saved, recipe.creation?.motion)
  const blocked = conflict ? '卡片已更改，请取消后重新打开运动提示' : !online ? '项目已断开或没有编辑权限' : undefined
  const disabled = !!blocked || moving || !!invalid || (points.length ? !motion : !saved)

  useLayoutEffect(() => {
    const el = dialog.current!
    const release = holdModal('motion')
    el.showModal()
    board.current?.focus({ preventScroll: true })
    return () => {
      release()
      el.close()
    }
  }, [])

  // A field edit, like a drag or a freehand stroke, should undo in one step.
  const change = (next: Motion, index: number, typing = false) => {
    const merge = typing && writing.current
    writing.current = typing
    setInvalid(undefined)
    select(index)
    setHistory((h) => [...(merge ? h.slice(0, -1) : h.slice(-64)), next])
  }
  const draw = (path: Path, index: number) => change({ subject, points: path }, index)
  const undo = () => {
    const previous = history.at(-2)
    if (!previous) return
    setInvalid(undefined)
    select(Math.max(0, Math.min(selected, previous.points.length - 1)))
    setHistory(history.slice(0, -1))
  }
  const remove = (i: number) => {
    const path = points.toSpliced(i, 1)
    if (path.length && i === 0) path[0] = { ...path[0]!, t: 0 }
    if (path.length > 1 && i === path.length) path[i - 1] = { ...path[i - 1]!, t: 1 }
    draw(path, Math.max(0, Math.min(i, path.length - 1)))
    board.current?.focus()
  }
  const add = () => {
    if (points.length === LIMIT) return
    if (points.length < 2) {
      draw(extendMotion(points, { x: current && current.x < 0.5 ? 0.75 : 0.25, y: current?.y ?? 0.5 }), points.length)
    } else {
      const i = Math.min(selected + 1, points.length - 1)
      const a = points[i - 1]!,
        b = points[i]!
      const t = (a.t + b.t) / 2
      draw(points.toSpliced(i, 0, { ...between(a, b, t), t }), i)
    }
    board.current?.focus()
  }
  const apply = () => {
    if (disabled || !start.visit.here()) return
    // Other tools may have changed while the editor was open. Merge into the current creation, never the snapshot.
    if (!equal(motion, saved)) edit.set(creationPatch(recipe, { motion }), { creation: recipe.creation })
    close()
  }

  return (
    <dialog
      ref={dialog}
      className="layout-editor motion-editor"
      aria-label="运动提示"
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault()
        if (!moving && ownsKeys('motion')) close()
      }}
      onKeyDown={(e) => {
        stop(e)
        if (e.nativeEvent.isComposing || moving || !ownsKeys('motion') || e.altKey) return
        if (e.metaKey || e.ctrlKey) {
          if (!isTyping(e.target) && !e.shiftKey && e.key.toLowerCase() === 'z') {
            e.preventDefault()
            undo()
          }
          return
        }
        if (e.target !== board.current) return
        const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
        const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
        if (e.key === 'Enter') {
          e.preventDefault()
          if (!e.repeat) add()
        } else if (current && (e.key === 'Delete' || e.key === 'Backspace')) {
          e.preventDefault()
          remove(selected)
        } else if (current && (dx || dy)) {
          e.preventDefault()
          const step = e.shiftKey ? 10 : 1
          const x = unit(current.x + (dx * step) / width)
          const y = unit(current.y + (dy * step) / height)
          if (x !== current.x || y !== current.y) draw(points.with(selected, { ...current, x, y }), selected)
        }
      }}
      onPointerDown={stop}
      onPointerMove={stop}
      onPointerUp={stop}
      onPointerCancel={stop}
      onClick={stop}
      onDoubleClick={stop}
      onMouseUp={stop}
      onDragStart={stop}
      onDragEnter={stop}
      onDragLeave={stop}
      onDragOver={stop}
      onDrop={(e) => {
        stop(e)
        if (e.dataTransfer.files.length) e.preventDefault()
      }}
    >
      <header>
        <strong>运动提示</strong>
        <span className="ui-digits">{duration} 秒</span>
        <div className="layout-actions">
          {blocked && <span role="alert">{blocked}</span>}
          <button type="button" className="btn" onClick={close}>
            取消
          </button>
          <button type="button" className="btn primary" disabled={disabled} onClick={apply}>
            应用运动提示
          </button>
        </div>
      </header>
      <div className="layout-workspace">
        <div className="layout-tools" role="group" aria-label="轨迹工具" inert={moving}>
          <button type="button" aria-label="添加轨迹点" disabled={points.length === LIMIT} onClick={add}>
            <Plus /> {points.length > 1 ? '插入点' : '添加点'}
          </button>
          <button type="button" disabled={history.length < 2} onClick={undo}>
            <Undo /> 撤销
          </button>
          <button type="button" disabled={!points.length} onClick={() => draw([], 0)}>
            <Trash /> 清空轨迹
          </button>
          {start.asset && (
            <button type="button" onClick={() => setHidden(!hidden)}>
              {hidden ? <Off /> : <Eye />} {hidden ? '显示底板' : '隐藏底板'}
            </button>
          )}
        </div>
        <MotionBoard
          board={board}
          recipe={start.recipe}
          asset={hidden ? undefined : start.asset}
          points={points}
          selected={selected}
          draw={draw}
          choose={select}
          busy={setMoving}
          invalid={!!invalid}
        />
      </div>
      <aside inert={moving}>
        <section>
          <label>
            运动主体
            <input
              className="motion-subject"
              type="text"
              aria-label="运动主体"
              maxLength={120}
              spellCheck={false}
              placeholder="例如：红色纸飞机"
              value={subject}
              onChange={(e) => change({ points, subject: e.target.value }, selected, true)}
              onBlur={() => {
                writing.current = false
              }}
            />
          </label>
          <MotionSources
            store={store}
            card={card}
            onPick={(next) => {
              change(next, 0)
              board.current?.focus()
            }}
          />
          <small>轨迹只用于生成文字提示，不是精确的路径控制或关键帧。</small>
          {start.asset && <small>底板仅供描图，不会额外发送。已连接的素材仍按卡片设置使用。</small>}
        </section>
        <section className="motion-times ui-digits">
          <div className="layout-heading">
            <strong>分段时间</strong>
            <small>
              {points.length} / {LIMIT} 点 · 到达时间（秒）
            </small>
          </div>
          <small>
            {points.length === LIMIT
              ? '轨迹点已满，可拖动或删除已有点。'
              : points.length
                ? '单击空白处追加点，拖动编号调整位置。'
                : '拖动画出轨迹，或单击画板逐个加点。'}
          </small>
          {points.map((point, i) => (
            <div className="motion-row" key={i}>
              <button
                type="button"
                aria-label={`选择轨迹点 ${i + 1}`}
                aria-pressed={selected === i}
                aria-description={`左起 ${Math.round(point.x * 100)}%，上起 ${Math.round(point.y * 100)}%`}
                onClick={() => {
                  select(i)
                  board.current?.focus()
                }}
              >
                <b>{i + 1}</b> {Math.round(point.x * 100)}%, {Math.round(point.y * 100)}%
              </button>
              {i === 0 || i === points.length - 1 ? (
                <span>
                  {i === 0 ? '起点' : '终点'} {seconds(point.t, duration)}
                </span>
              ) : (
                <input
                  type="number"
                  step="any"
                  inputMode="decimal"
                  aria-label={`第 ${i + 1} 点到达时间（秒）`}
                  min={seconds(points[i - 1]!.t, duration)}
                  max={seconds(points[i + 1]!.t, duration)}
                  value={invalid?.index === i ? invalid.text : seconds(point.t, duration)}
                  aria-invalid={invalid?.index === i}
                  onFocus={(e) => {
                    select(i)
                    e.currentTarget.select()
                  }}
                  onBlur={() => {
                    writing.current = false
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return
                    if (e.key === 'Escape' && invalid?.index === i) {
                      e.preventDefault()
                      setInvalid(undefined)
                    } else if (e.key === 'Enter') e.currentTarget.blur()
                  }}
                  onChange={(e) => {
                    const t = e.target.valueAsNumber / duration
                    if (!(t > points[i - 1]!.t && t < points[i + 1]!.t)) return setInvalid({ index: i, text: e.target.value })
                    change({ subject, points: points.with(i, { ...point, t }) }, i, true)
                  }}
                />
              )}
              <button type="button" aria-label={`删除轨迹点 ${i + 1}`} onClick={() => remove(i)}>
                <Trash />
              </button>
            </div>
          ))}
          {invalid && (
            <small role="alert">
              第 {invalid.index + 1} 点的时间须在 {seconds(points[invalid.index - 1]!.t, duration)} 和{' '}
              {seconds(points[invalid.index + 1]!.t, duration)} 秒之间。按 Esc 还原。
            </small>
          )}
        </section>
        <section aria-label="实际发送的运动描述">
          <strong>实际发送的运动描述</strong>
          {motion && !invalid ? <p className="motion-words">{motionWords(motion, duration)}</p> : <small>{feedback}</small>}
        </section>
      </aside>
    </dialog>
  )
}

interface Gesture {
  pointer: number
  rect: DOMRect
  index: number
  start: Point
  stroke: Point[]
}

function at(e: PointerEvent, rect: DOMRect): Point {
  return { x: unit((e.clientX - rect.left) / rect.width), y: unit((e.clientY - rect.top) / rect.height) }
}

/** Pointer previews and the playback clock stay local: neither edits the draft or recompiles the words on every frame. */
function MotionBoard({
  board,
  recipe,
  asset,
  points,
  selected,
  draw,
  choose,
  busy,
  invalid,
}: {
  board: RefObject<HTMLDivElement | null>
  recipe: Recipe
  asset: string | undefined
  points: Path
  selected: number
  invalid: boolean
  draw(points: Path, selected: number): void
  choose(index: number): void
  busy(on: boolean): void
}) {
  const { width, height, duration } = recipe
  const [image, setImage] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [preview, setPreview] = useState<Path>()
  const [line, setLine] = useState('')
  const drag = useRef<Gesture | null>(null)
  const [origin, setOrigin] = useState<number>()
  const [time, seek] = useState<number>()
  const playing = origin !== undefined
  const playable = points.length >= 2 && !invalid
  const toggle = () => {
    if (!playable) return
    if (playing) return setOrigin(undefined)
    const from = time === undefined || time === duration ? 0 : time
    seek(from)
    setOrigin(performance.now() - from * 1000)
  }
  useLayoutEffect(() => {
    if (asset) setImage('loading')
  }, [asset])
  useLayoutEffect(() => {
    setOrigin(undefined)
    seek(undefined)
  }, [points, invalid])
  useLayoutEffect(() => {
    if (origin === undefined) return
    let id: number
    const tick = (now: number) => {
      const elapsed = Math.min(duration, Math.max(0, (now - origin) / 1000))
      seek(elapsed)
      if (elapsed < duration) id = requestAnimationFrame(tick)
      else setOrigin(undefined)
    }
    id = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(id)
  }, [duration, origin])

  const press = (e: PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary || e.button || drag.current) return
    const index = Number((e.target as HTMLElement).dataset.point ?? -1)
    if (index < 0 && points.length === LIMIT) return
    const rect = e.currentTarget.getBoundingClientRect()
    const start = at(e, rect)
    e.currentTarget.focus({ preventScroll: true })
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { pointer: e.pointerId, rect, index, start, stroke: [start] }
    busy(true)
    setOrigin(undefined)
    seek(undefined)
    if (index >= 0) choose(index)
    else if (!points.length) setLine(coords(start))
  }
  const cancel = () => {
    drag.current = null
    setLine('')
    setPreview(undefined)
    busy(false)
  }
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const g = drag.current
    if (!g || g.pointer !== e.pointerId) return
    const { index, rect, stroke, start } = g
    const p = at(e, rect)
    const up = e.type === 'pointerup'
    if (!points.length) {
      const last = stroke.at(-1)!
      const distance = Math.hypot((p.x - last.x) * rect.width, (p.y - last.y) * rect.height)
      if (distance >= 3 || (up && stroke.length > 1)) {
        stroke.push(p)
        if (!up) setLine((line) => `${line} ${coords(p)}`)
      }
      if (up) {
        const path = traceMotion(stroke, rect.width, rect.height)
        draw(path, path.length - 1)
        cancel()
      }
      return
    }
    const original = points[index]
    const dx = p.x - start.x,
      dy = p.y - start.y
    const path = !original
      ? extendMotion(points, p)
      : Math.hypot(dx * rect.width, dy * rect.height) < 3
        ? points
        : points.with(index, { ...original, x: unit(original.x + dx), y: unit(original.y + dy) })
    if (!up) return setPreview(path)
    if (path !== points) draw(path, original ? index : points.length)
    cancel()
  }
  const visible = preview ?? points
  const active = visible.length > points.length ? points.length : selected
  const drawing = useMemo(
    () => (
      <>
        <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
          <polyline points={line || visible.map(coords).join(' ')} vectorEffect="non-scaling-stroke" />
        </svg>
        {visible.map((point, i) => (
          <i key={i} aria-hidden="true" data-point={i} className={`motion-point${active === i ? ' active' : ''}`} style={position(point)}>
            {i + 1}
          </i>
        ))}
      </>
    ),
    [active, line, visible],
  )
  return (
    <>
      <div className="layout-surface">
        <div
          ref={board}
          className="layout-board motion-board"
          role="group"
          aria-label="运动画板"
          aria-description="回车添加轨迹点，方向键移动所选点，按住 Shift 加快，Delete 删除，空格播放或暂停"
          tabIndex={0}
          style={{ width: `min(100cqw, ${(100 * width) / height}cqh)`, aspectRatio: `${width} / ${height}` }}
          onPointerDown={press}
          onPointerMove={move}
          onPointerUp={move}
          onPointerCancel={(e) => {
            if (drag.current?.pointer === e.pointerId) cancel()
          }}
          onLostPointerCapture={(e) => {
            if (drag.current?.pointer === e.pointerId) cancel()
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
            if (e.key === 'Escape' && drag.current) {
              e.preventDefault()
              cancel()
            } else if (e.key === ' ' && !drag.current) {
              e.preventDefault()
              if (!e.repeat) toggle()
            }
          }}
        >
          {asset && image !== 'failed' && (
            <img
              src={thumbUrl(asset, 1024)}
              alt="运动底板"
              draggable={false}
              onLoad={() => setImage('ready')}
              onError={() => setImage('failed')}
            />
          )}
          {asset && image !== 'ready' && (
            <span className="motion-notice" role={image === 'failed' ? 'alert' : 'status'}>
              {image === 'failed' ? '底板未能载入，可继续画轨迹' : '正在载入底板…'}
            </span>
          )}
          {!asset && !points.length && !line && <span className="motion-notice">拖动画出轨迹，或单击放置起点</span>}
          {drawing}
          {time !== undefined && points.length > 1 && (
            <i className="motion-marker" aria-hidden="true" style={position(motionAt(points, time / duration))} />
          )}
        </div>
      </div>
      <div className="layout-hint motion-player" inert={!!line || !!preview}>
        <button type="button" aria-label={playing ? '暂停预览' : '播放预览'} disabled={!playable} onClick={toggle}>
          <Play playing={playing} /> {playing ? '暂停' : '预览'}
        </button>
        <input
          type="range"
          min={0}
          max={duration}
          step="any"
          aria-label="预览进度"
          disabled={!playable}
          value={time ?? 0}
          aria-valuetext={`${(time ?? 0).toFixed(2)} 秒`}
          onChange={(e) => {
            setOrigin(undefined)
            seek(e.target.valueAsNumber)
          }}
        />
        <span>
          {(time ?? 0).toFixed(2)} / {duration} 秒
        </span>
      </div>
    </>
  )
}
