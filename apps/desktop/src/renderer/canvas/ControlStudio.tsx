import { equal } from '@picreation/core'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { readsDepth, type Recipe } from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { ControlChoice } from '@picreation/plugin-api'
import { useLayoutEffect, useRef, useState, type PointerEvent, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { failureOf } from '../../shared/failure'
import { canvasMedia } from '../film/settingPictures'
import { Area, Close, Cube, Eye, Import, Lasso, Minus, Off, Pencil, People, Picture, Plus, Trash, Undo } from '../icons'
import { holdModal } from '../modal'
import { Said } from '../said'
import { holds, useStore, type Store } from '../store'
import type { Point } from './camera'
import { adjustPose, drawPose, jointNames, standing } from './controlPose'
import { Slider } from './controls'
import { FirstUse } from './FirstUse'
import { useControlSource, type Picture as Source } from './useControlSource'
import './layoutEditor.css'
import './controlStudio.css'

interface Props {
  store: Store
  recipe: Recipe
  adapter: ControlChoice
  source?: string
  apply(file: File, kind: string, strength: number): Promise<void>
  close(): void
}

const tools = [
  { kind: 'pose', name: '姿势', Icon: People },
  { kind: 'scribble', name: '涂鸦', Icon: Lasso },
  { kind: 'lineart', name: '线稿', Icon: Pencil },
  { kind: 'canny', name: '轮廓', Icon: Area },
  { kind: 'depth', name: '深度图', Icon: Cube },
] as const
const depthTask = ['depth']
const defaultLineThreshold = 170
const stop = (event: SyntheticEvent) => event.stopPropagation()

type Stroke = { points: Point[]; diameter: number; erase: boolean }
type Sketch = { strokes: Stroke[]; lines?: Source; saved?: 'scribble' | 'lineart' }
type Gesture = { id: number; rect: DOMRect } & ({ stroke: Stroke } | { start: Point; people: Point[][]; index: number; joint: number })

function at(event: PointerEvent<HTMLCanvasElement>, rect: DOMRect): Point {
  const { width, height } = event.currentTarget
  return { x: ((event.clientX - rect.left) / rect.width) * width, y: ((event.clientY - rect.top) / rect.height) * height }
}

/** A click needs a dot: a zero-length path with round caps can produce nothing. */
function paint(ctx: CanvasRenderingContext2D, { points, diameter, erase }: Stroke, whitePaper: boolean, from = 0) {
  const first = points[from]!
  ctx.fillStyle = ctx.strokeStyle = erase === whitePaper ? '#fff' : '#000'
  ctx.beginPath()
  if (points.length === 1) {
    ctx.arc(first.x, first.y, diameter / 2, 0, 2 * Math.PI)
    ctx.fill()
  } else {
    ctx.lineWidth = diameter
    ctx.lineCap = ctx.lineJoin = 'round'
    ctx.moveTo(first.x, first.y)
    for (let i = from + 1; i < points.length; i++) ctx.lineTo(points[i]!.x, points[i]!.y)
    ctx.stroke()
  }
}

function hasInk(canvas: HTMLCanvasElement, paper: number) {
  const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
  for (let i = 0; i < data.length; i += 4) if (data[i] !== paper) return true
  return false
}

function CanvasPictures({ store, pick }: { store: Store; pick(source: Source): void }) {
  useStore(store, (s) => s.doc.nodes)
  const pictures = canvasMedia(store).filter((p) => p.kind === 'image')
  return (
    <div className="layout-assets" role="group" aria-label="画布图片">
      {!pictures.length && <small>画布上还没有图片，可以选择本地图片。</small>}
      {pictures.map(({ asset, name, nodeId }) => (
        <button key={nodeId} type="button" onClick={() => pick({ asset, name })}>
          <img src={thumbUrl(asset)} loading="lazy" draggable={false} alt="" />
          <span>{name}</span>
        </button>
      ))}
    </div>
  )
}

export function ControlStudio({ store, recipe, adapter, source, apply, close }: Props) {
  const [start] = useState(() => ({ recipe, source, adapter: adapter.id, visit: store.operation() }))
  const { width, height } = start.recipe
  const available = tools.filter((t) => adapter.kinds.includes(t.kind))
  const [kind, select] = useState(
    () =>
      (source || recipe.control.kind !== 'depth' ? available.find((t) => t.kind === recipe.control.kind) : undefined)?.kind ??
      available[0]?.kind,
  )
  const tool = available.find((t) => t.kind === kind)
  const [strength, setStrength] = useState(recipe.control.strength)
  const [picture, setPicture] = useState<Source | undefined>(() => (source ? { asset: source, name: '当前构图' } : undefined))
  const [picking, setPicking] = useState(false)
  const [opacity, setOpacity] = useState(40)
  const [hidden, setHidden] = useState(false)
  const [depth, setDepth] = useState<'extract' | 'depth' | undefined>(
    source && recipe.control.kind === 'depth' && !readsDepth(recipe) ? 'depth' : undefined,
  )
  const [edgeThreshold, setEdgeThreshold] = useState(120)
  const [lineThreshold, setLineThreshold] = useState(defaultLineThreshold)
  const [whiteInk, setWhiteInk] = useState(!!source && recipe.control.kind === 'scribble')
  const [retry, setRetry] = useState(0)
  const [people, setPeople] = useState(() => [standing(width, height)])
  const [person, setPerson] = useState(0)
  const [joint, setJoint] = useState(-1)
  const [history, setHistory] = useState<Sketch[]>(() => [
    picture && (recipe.control.kind === 'scribble' || recipe.control.kind === 'lineart')
      ? { strokes: [], lines: picture, saved: recipe.control.kind }
      : { strokes: [] },
  ])
  const [diameter, setDiameter] = useState(Math.max(2, Math.round(Math.min(width, height) / 90)))
  const [erase, setErase] = useState(false)
  const [moving, setMoving] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<Worded>()
  const [unpaintable, setUnpaintable] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const board = useRef<HTMLCanvasElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const drag = useRef<Gesture | null>(null)
  const sending = useRef(false)
  const sketch = history.at(-1)!
  const drawing = kind === 'scribble' || kind === 'lineart'
  const tracing = kind === 'pose' || drawing
  const imported = !!picture && drawing && sketch.lines === picture
  const saved = imported && sketch.saved
  const mode = kind === 'canny' ? kind : kind === 'depth' ? (depth ?? 'trace') : imported ? kind : 'trace'
  const mayEdit = useStore(store, (s) => s.online && holds(s, 'edit') && start.visit.here())
  const changed =
    !start.visit.here() ||
    recipe.model !== start.recipe.model ||
    width !== recipe.width ||
    height !== recipe.height ||
    source !== start.source ||
    !equal(recipe.control, start.recipe.control) ||
    adapter.id !== start.adapter ||
    !tool
  const blocked = changed
    ? '构图或模型已更改，请关闭后重新打开'
    : !mayEdit
      ? '项目已断开或没有编辑权限'
      : unpaintable
        ? '无法创建画板，请减小输出尺寸'
        : undefined
  const stale = useRef(false)
  useLayoutEffect(() => {
    stale.current = !!blocked
  }, [blocked])
  const threshold = mode === 'canny' ? edgeThreshold : saved ? defaultLineThreshold : imported ? lineThreshold : 0
  const { trace, pixels, problem, waiting } = useControlSource(
    store,
    changed ? undefined : picture,
    saved && saved === kind ? 'restore' : mode,
    start.recipe,
    threshold,
    saved ? saved === 'scribble' : imported && whiteInk,
    retry,
  )
  const ready = kind === 'pose' || !!pixels || (drawing && sketch.strokes.length > 0)
  const disabled = !!(blocked || !ready || saving || waiting || problem || moving || picking)
  const active = people[person]!
  const focus = active[joint]
  const pick = (next?: Source) => {
    setError(undefined)
    setDepth(undefined)
    setWhiteInk(false)
    setHidden(false)
    setPicture(next)
    setPicking(false)
  }
  const change = (next: Sketch) => {
    setError(undefined)
    setHistory((h) => [...h.slice(-64), next])
  }
  const undo = () => {
    setError(undefined)
    setHistory((h) => (h.length > 1 ? h.slice(0, -1) : h))
  }
  const choose = (index: number, part = -1) => {
    setPerson(index)
    setJoint(part)
    board.current?.focus({ preventScroll: true })
  }
  const add = () => {
    const side = active[1]!.x <= width / 2 ? 0.75 : 0.25
    const first = equal(active, standing(width, height)) ? standing(width, height, 1 - side) : active
    setPeople([first, standing(width, height, side)])
    choose(1)
  }
  const remove = () => {
    setPeople(people.toSpliced(person, 1))
    choose(0)
  }
  const adjust = (part: number, x: number, y: number, scale?: number) =>
    setPeople(people.with(person, adjustPose(active, width, height, part, x, y, scale)))

  useLayoutEffect(() => {
    const el = dialog.current!
    const release = holdModal('control-studio')
    el.showModal()
    board.current?.focus({ preventScroll: true })
    return () => {
      release()
      el.close()
    }
  }, [])

  // Only the canvas is exported. The tracing sheet and joint selection are separate DOM layers.
  useLayoutEffect(() => {
    if (moving && kind !== 'pose') return
    const ctx = board.current!.getContext('2d')
    if (!ctx) return setUnpaintable(true)
    ctx.fillStyle = kind === 'lineart' ? '#fff' : '#000'
    ctx.fillRect(0, 0, width, height)
    if (pixels instanceof HTMLImageElement) ctx.drawImage(pixels, 0, 0)
    else if (pixels) ctx.putImageData(pixels, Math.floor((width - pixels.width) / 2), Math.floor((height - pixels.height) / 2))
    if (kind === 'pose') people.forEach((points) => drawPose(ctx, points))
    if (drawing) sketch.strokes.forEach((stroke) => paint(ctx, stroke, kind === 'lineart'))
  }, [drawing, kind, moving, width, height, people, pixels, sketch])

  const press = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.button || !e.isPrimary || drag.current || !tracing || waiting || saving || blocked || picking) return
    const el = e.currentTarget
    const rect = el.getBoundingClientRect()
    const point = at(e, rect)
    el.focus({ preventScroll: true })
    el.setPointerCapture(e.pointerId)
    const id = e.pointerId
    setError(undefined)
    setMoving(true)
    if (drawing) {
      const stroke = { points: [point], diameter, erase: erase || e.altKey }
      drag.current = { id, rect, stroke }
      paint(el.getContext('2d')!, stroke, kind === 'lineart')
      return
    }
    let index = person,
      part = -1
    let nearest = ((e.pointerType === 'touch' ? 20 : 12) * width) / rect.width
    people.forEach((pose, i) =>
      pose.forEach(({ x, y }, j) => {
        const distance = Math.hypot(x - point.x, y - point.y)
        if (distance < nearest) {
          nearest = distance
          index = i
          part = j
        }
      }),
    )
    choose(index, part)
    drag.current = { id, rect, start: point, people, index, joint: part }
  }
  const cancel = () => {
    const g = drag.current
    if (g && 'people' in g) setPeople(g.people)
    drag.current = null
    setMoving(false)
  }
  const move = (e: PointerEvent<HTMLCanvasElement>) => {
    const g = drag.current
    if (!g || e.pointerId !== g.id) return
    const point = at(e, g.rect)
    if ('stroke' in g) {
      const points = g.stroke.points
      const last = points.at(-1)!
      if (point.x !== last.x || point.y !== last.y) {
        points.push(point)
        paint(e.currentTarget.getContext('2d')!, g.stroke, kind === 'lineart', points.length - 2)
      }
    } else {
      const next = adjustPose(g.people[g.index]!, width, height, g.joint, point.x - g.start.x, point.y - g.start.y)
      setPeople(g.people.with(g.index, next))
    }
    if (e.type === 'pointerup') {
      if ('stroke' in g) change({ ...sketch, strokes: [...sketch.strokes, g.stroke] })
      drag.current = null
      setMoving(false)
    }
  }
  const save = async () => {
    if (sending.current || disabled || !tool || drag.current) return
    sending.current = true
    setSaving(true)
    setError(undefined)
    try {
      const canvas = board.current!
      if (drawing && sketch.strokes.some((s) => s.erase) && !hasInk(canvas, kind === 'lineart' ? 255 : 0))
        throw new Error('画板上没有笔迹，请先绘制或导入线稿')
      const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
      if (!png) throw new Error('无法导出控制图，请减小输出尺寸')
      if (!dialog.current?.open || stale.current) return
      if (!start.visit.here() || !store.state.online || !holds(store.state, 'edit')) throw new Error('项目已断开或没有编辑权限')
      await apply(new File([png], `${tool.name}.png`, { type: 'image/png' }), tool.kind, strength)
      if (dialog.current?.open) close()
    } catch (cause) {
      setError(failureOf('应用控制图失败', cause))
    } finally {
      sending.current = false
      setSaving(false)
    }
  }
  const hint =
    kind === 'pose'
      ? '拖动关节调整姿势，拖动空白处移动所选人物'
      : drawing
        ? `${kind === 'lineart' ? '白底黑线' : '黑底白线'} · 按住 Alt 擦除`
        : !picture
          ? '请先从画布或本地选择图片'
          : kind === 'canny'
            ? '黑底白线 · 降低阈值保留更多轮廓'
            : depth
              ? '近处亮，远处暗'
              : '请选择提取深度或使用已有深度图'
  const issue = problem ?? error

  return createPortal(
    <dialog
      ref={dialog}
      className="layout-editor control-studio"
      aria-label="制作控制图"
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault()
        if (sending.current) return
        if (drag.current) cancel()
        else if (picking) setPicking(false)
        else close()
      }}
      onKeyDown={(e) => {
        stop(e)
        if (!drawing || (!e.ctrlKey && !e.metaKey) || e.key.toLowerCase() !== 'z' || e.shiftKey || e.target instanceof HTMLInputElement)
          return
        e.preventDefault()
        if (!drag.current && !saving && !picking) undo()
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
      onDragOver={(e) => {
        stop(e)
        e.preventDefault()
      }}
      onDrop={(e) => {
        stop(e)
        e.preventDefault()
        const image = e.dataTransfer.files[0]
        if (image && !saving && !moving) {
          if (image.type.startsWith('image/')) pick(image)
          else setError({ message: '请选择图片文件' })
        }
      }}
    >
      <header>
        <strong>制作控制图</strong>
        <span className="ui-digits">
          {width} × {height}
        </span>
        <div className="layout-actions">
          {blocked && <span role="alert">{blocked}</span>}
          <button type="button" className="btn" disabled={saving} onClick={close}>
            取消
          </button>
          <button type="button" className="btn primary" disabled={disabled} onClick={() => void save()}>
            {saving ? '正在应用…' : '应用控制图'}
          </button>
        </div>
      </header>
      <div className="layout-workspace" inert={saving}>
        <div className="layout-tools" role="group" aria-label="控制类型" inert={moving}>
          {available.map(({ kind: k, name, Icon }) => (
            <button
              key={k}
              type="button"
              data-kind={k}
              aria-pressed={kind === k}
              onClick={() => {
                setError(undefined)
                setPicking(false)
                if (kind === 'depth' && k !== kind && waiting) setDepth(undefined)
                select(k)
              }}
            >
              <Icon />
              {name}
            </button>
          ))}
        </div>
        <div className="layout-surface">
          <div
            className="control-paper"
            data-kind={kind}
            inert={picking}
            style={{ width: `min(100cqw, ${(100 * width) / height}cqh)`, aspectRatio: `${width} / ${height}` }}
          >
            <canvas
              ref={board}
              width={width}
              height={height}
              aria-label="控制图画板"
              tabIndex={0}
              aria-description={kind === 'pose' ? '选择部位后用方向键移动，按住 Shift 加快，Delete 删除所选人物' : hint}
              onPointerDown={press}
              onPointerMove={move}
              onPointerUp={move}
              onPointerCancel={(e) => {
                if (drag.current?.id === e.pointerId) cancel()
              }}
              onLostPointerCapture={(e) => {
                if (drag.current?.id === e.pointerId) cancel()
              }}
              onKeyDown={(e) => {
                if (kind !== 'pose' || drag.current || e.ctrlKey || e.metaKey || e.altKey) return
                if ((e.key === 'Delete' || e.key === 'Backspace') && people.length > 1) remove()
                if (!e.key.startsWith('Arrow')) return
                e.preventDefault()
                const step = e.shiftKey ? 10 : 1
                adjust(
                  joint,
                  step * (Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')),
                  step * (Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')),
                )
              }}
            />
            {trace && (
              <img
                alt={tracing ? '描图底板' : '原图'}
                src={trace}
                draggable={false}
                style={{ opacity: tracing ? (hidden ? 0 : opacity / 100) : 1 }}
              />
            )}
            {kind === 'pose' && focus && (
              <i className="control-joint" style={{ left: `${(100 * focus.x) / width}%`, top: `${(100 * focus.y) / height}%` }} />
            )}
            {!tracing && !picture && (
              <button type="button" className="btn" onClick={() => setPicking(true)}>
                <Picture />
                选择图片
              </button>
            )}
          </div>
          {picking && <CanvasPictures store={store} pick={pick} />}
        </div>
        <div className="layout-hint">
          {picking ? (
            <button type="button" onClick={() => setPicking(false)}>
              <Close size={15} />
              返回画板
            </button>
          ) : waiting ? (
            <span role="status">{waiting}</span>
          ) : issue ? (
            <>
              <span role="alert">{issue.message}</span>
              <Said text={issue.detail} />
              {problem && (
                <button type="button" onClick={() => setRetry(retry + 1)}>
                  重试
                </button>
              )}
            </>
          ) : (
            hint
          )}
        </div>
      </div>
      <aside inert={saving || moving}>
        {kind === 'pose' && (
          <section>
            <div className="layout-heading">
              <strong>人物姿势</strong>
              <small>OpenPose</small>
            </div>
            <div className="control-row">
              {people.map((_, i) => (
                <button key={i} type="button" className="btn small" aria-pressed={person === i} onClick={() => choose(i)}>
                  人物 {i + 1}
                </button>
              ))}
              {people.length === 1 ? (
                <button type="button" className="btn small" onClick={add}>
                  <Plus />
                  添加人物
                </button>
              ) : (
                <button type="button" aria-label="删除人物" className="btn small" onClick={remove}>
                  <Trash />
                  删除
                </button>
              )}
            </div>
            <div className="layout-heading">
              调整部位
              <select aria-label="调整部位" value={joint} onChange={(e) => choose(person, Number(e.target.value))}>
                <option value={-1}>整个人物</option>
                {jointNames.map((name, i) => (
                  <option key={name} value={i}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
            <div className="control-row">
              人物缩放
              <button type="button" className="btn small" aria-label="缩小人物" onClick={() => adjust(-1, 0, 0, 1 / 1.1)}>
                <Minus />
              </button>
              <button type="button" className="btn small" aria-label="放大人物" onClick={() => adjust(-1, 0, 0, 1.1)}>
                <Plus />
              </button>
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  setPeople(people.with(person, standing(width, height, people.length === 1 ? 0.5 : person ? 0.75 : 0.25)))
                  choose(person)
                }}
              >
                重置姿势
              </button>
            </div>
          </section>
        )}
        {drawing && (
          <section>
            <div className="layout-heading">
              <strong>{kind === 'lineart' ? '线稿上色' : '涂鸦'}</strong>
              <small>{kind === 'lineart' ? '白底黑线' : '黑底白线'}</small>
            </div>
            <div className="control-row">
              <button type="button" className="btn small" aria-pressed={!erase} onClick={() => setErase(false)}>
                <Pencil />
                画笔
              </button>
              <button type="button" className="btn small" aria-pressed={erase} onClick={() => setErase(true)}>
                橡皮
              </button>
              <button type="button" className="btn small" disabled={history.length === 1} onClick={undo}>
                <Undo />
                撤销
              </button>
              <button
                type="button"
                className="btn small"
                disabled={!imported && !sketch.strokes.length}
                onClick={() => change({ strokes: [] })}
              >
                清空
              </button>
            </div>
            <span>笔粗</span>
            <Slider
              name="笔粗"
              min={1}
              max={Math.min(width, height, 160)}
              value={diameter}
              step={1}
              format={(n) => `${n} px`}
              onCommit={setDiameter}
            />
          </section>
        )}
        <section>
          <div className="layout-heading">
            <strong>{drawing ? '线稿与底板' : tracing ? '描图底板' : '原图'}</strong>
          </div>
          <div className="control-row">
            <button type="button" className="btn" aria-expanded={picking} onClick={() => setPicking(!picking)}>
              <Picture />
              画布图片
            </button>
            <button type="button" className="btn" onClick={() => file.current?.click()}>
              <Import />
              本地图片
            </button>
            <input
              ref={file}
              hidden
              type="file"
              aria-label="选择本地图片"
              accept="image/png,image/jpeg,image/webp"
              onChange={(e) => {
                const next = e.target.files?.[0]
                e.target.value = ''
                if (next) pick(next)
              }}
            />
          </div>
          {picture && (
            <div className="control-row">
              <span className="control-filename">{picture.name}</span>
              <button type="button" className="btn small" aria-label="移除图片" onClick={() => pick()}>
                <Close />
              </button>
            </div>
          )}
          {drawing && picture && (
            <div className="control-row">
              <button
                type="button"
                className="btn small"
                aria-pressed={!imported}
                onClick={() => {
                  if (imported) change({ strokes: sketch.strokes })
                }}
              >
                仅描图
              </button>
              <button
                type="button"
                className="btn small"
                aria-pressed={imported}
                onClick={() => {
                  if (!imported) change({ strokes: sketch.strokes, lines: picture })
                }}
              >
                导入线稿
              </button>
            </div>
          )}
          {imported && !saved && (
            <>
              <label>
                <input type="checkbox" checked={whiteInk} onChange={(e) => setWhiteInk(e.target.checked)} />
                原稿为黑底白线
              </label>
              <span>线稿阈值</span>
              <Slider name="线稿阈值" value={lineThreshold} min={1} max={255} step={1} onCommit={setLineThreshold} />
              <small>{kind === 'lineart' ? '保留黑色线条，用提示词指定颜色。' : '转为黑底白线，可继续涂改。'}</small>
            </>
          )}
          {tracing && trace && (
            <>
              <div className="control-row">
                <button
                  type="button"
                  className="btn small"
                  aria-label={hidden ? '显示底板' : '隐藏底板'}
                  onClick={() => setHidden(!hidden)}
                >
                  {hidden ? <Off /> : <Eye />}
                </button>
                <input
                  type="range"
                  aria-label="底板不透明度"
                  value={opacity}
                  min={0}
                  max={100}
                  onChange={(e) => {
                    setOpacity(e.target.valueAsNumber)
                    setHidden(false)
                  }}
                />
                <small className="ui-digits">{hidden ? 0 : opacity}%</small>
              </div>
              <small>底板仅供临摹，不会写入控制图。</small>
            </>
          )}
        </section>
        {kind === 'canny' && (
          <section>
            <div className="layout-heading">
              <strong>轮廓阈值</strong>
              <small>Canny</small>
            </div>
            <Slider name="轮廓阈值" value={edgeThreshold} min={8} max={400} step={1} onCommit={setEdgeThreshold} />
          </section>
        )}
        {kind === 'depth' && (
          <section>
            <div className="layout-heading">
              <strong>深度图</strong>
            </div>
            <div className="control-row">
              <button
                type="button"
                className="btn"
                disabled={!picture || !!blocked || (depth === 'extract' && !!waiting)}
                aria-pressed={depth === 'extract'}
                onClick={() => {
                  if (depth === 'extract' && problem) setRetry(retry + 1)
                  else setDepth('extract')
                }}
              >
                提取深度
              </button>
              <button type="button" className="btn" disabled={!picture} aria-pressed={depth === 'depth'} onClick={() => setDepth('depth')}>
                使用已有深度图
              </button>
            </div>
            {picture instanceof File && depth !== 'depth' && <small>提取深度会将本地原图存入项目。</small>}
            {depth !== 'depth' && !pixels && <FirstUse store={store} tasks={depthTask} name="生成深度图" />}
            {depth === 'extract' && problem && <small>请在「引擎与平台」安装或修复深度引擎，也可以直接使用已有深度图。</small>}
          </section>
        )}
        <section>
          <div className="layout-heading">
            <strong>构图权重</strong>
          </div>
          <Slider
            name="构图权重"
            min={0}
            max={Math.max(2, start.recipe.control.strength)}
            step={0.05}
            value={strength}
            format={(n) => n.toFixed(2)}
            onCommit={setStrength}
          />
          <small>{adapter.name}</small>
        </section>
      </aside>
    </dialog>,
    document.body,
  )
}
