/**
 * The mask tool of a step whose kind declares a mask field: the selection is the mask, white on black at the picture's
 * own size, shown over it in the step's colour. Three ways to select: paint it with the brush, draw round it with the
 * lasso, or click an object, which the engine task `segment` finds; the panel's 减选 takes away in each, and Alt held
 * does the other of what it is set to. Every change that settles stores the mask in the project and puts it in the step.
 * The tool works on the picture (`MaskTool`); its mode, the brush size and the actions on the whole mask are in the
 * step's panel (`MaskPanel`).
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import { assetUrl } from '@picreation/kernel/shared/api'
import type { ObjectPoint } from '@picreation/kernel/shared/calls/document'
import type { Listed } from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import { reason } from '../actions/commands'
import { api } from '../bridge'
import { Eraser, IconButton, Invert, Lasso, ObjectSelect, Pencil, Trash } from '../icons'
import { chordText } from '../keymap'
import type { Store } from '../store'
import { Field, Slider } from './controls'
import { FirstUse } from './FirstUse'
import { underWay } from './gesture'
import { OBJECT_TASK, OBJECT_TASKS, ObjectPlace, runTaskOn, useTaskPlatform } from './objectPlace'

export type MaskMode = 'brush' | 'lasso' | 'object'

interface Point {
  x: number
  y: number
}

/**
 * What the tool on the picture and the panel share, kept in the page for the session: the mode, the brush's size as a
 * share of the picture's width, whether it takes away, and what an object selection is doing, which the panel's footer
 * shows.
 */
interface MaskState {
  mode: MaskMode
  size: number
  erase: boolean
  status: { text: string; bad: boolean } | null
}

/** The brush's sizes, as shares of the picture's width, and the step `[` and `]` change it by, as its slider does. */
const BRUSH = { min: 0.01, max: 0.25, step: 0.01 }

let state: MaskState = { mode: 'brush', size: 0.06, erase: false, status: null }
const listeners = new Set<() => void>()
function update(patch: Partial<MaskState>): void {
  state = { ...state, ...patch }
  for (const l of listeners) l()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export function useMaskTool(): MaskState {
  return useSyncExternalStore(subscribe, () => state)
}

/**
 * Switches the mask tool to `mode`. `blocker` is why no backend can select an object now; the object mode then stays
 * off, and the panel's footer says why.
 */
export function chooseMaskMode(mode: MaskMode, blocker?: string): void {
  if (mode === 'object' && blocker) update({ status: { text: blocker, bad: true } })
  else update({ mode, status: null })
}

/** Makes the brush one step smaller (-1) or larger (1), within its sizes. */
export function resizeBrush(by: -1 | 1): void {
  // Rounded to the step, so adding hundredths does not drift off the slider's marks.
  const size = Math.round((state.size + by * BRUSH.step) / BRUSH.step) * BRUSH.step
  update({ size: Math.min(BRUSH.max, Math.max(BRUSH.min, size)) })
}

/** Whether a press takes away: the 减选 switch, turned the other way while Alt is held. */
const subtracting = (alt: boolean): boolean => state.erase !== alt

/**
 * Which pixels of a `width` × `height` picture a lasso along `path` (in its pixels) takes in, 1 for each: those whose
 * middle is inside it, by the nonzero rule, so a loop drawn over itself stays filled. One scanline a row, so a long path
 * on a large picture costs its edges per row, not per pixel.
 */
export function polygonMask(path: readonly Point[], width: number, height: number): Uint8Array {
  const inside = new Uint8Array(width * height)
  if (path.length < 3) return inside
  for (let row = 0; row < height; row++) {
    const y = row + 0.5
    const crossings: { x: number; winding: number }[] = []
    for (let i = 0; i < path.length; i++) {
      const a = path[i]!
      const b = path[(i + 1) % path.length]!
      // Each edge holds its upper end and not its lower one, so a corner on the row's line counts once.
      if (a.y <= y === b.y <= y) continue
      crossings.push({ x: a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x), winding: b.y > a.y ? 1 : -1 })
    }
    crossings.sort((p, q) => p.x - q.x)
    let winding = 0
    for (let k = 0; k < crossings.length - 1; k++) {
      winding += crossings[k]!.winding
      if (winding === 0) continue
      const from = Math.max(0, Math.ceil(crossings[k]!.x - 0.5))
      const to = Math.min(width, Math.ceil(crossings[k + 1]!.x - 0.5))
      if (to > from) inside.fill(1, row * width + from, row * width + to)
    }
  }
  return inside
}

/**
 * The mask `before` an object was selected with the object's own mask `found` added to it, or taken away from it when
 * `subtract` (the object's first click had Alt). Both are RGBA, white on black; so is what comes back.
 */
export function mergeObject(before: Uint8ClampedArray, found: Uint8ClampedArray, subtract: boolean): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(before.length)
  for (let i = 0; i < before.length; i += 4) {
    const v = subtract ? Math.min(before[i]!, 255 - found[i]!) : Math.max(before[i]!, found[i]!)
    out.fill(v, i, i + 3)
    out[i + 3] = 255
  }
  return out
}

/** The pixels of picture `asset`, drawn at `width` × `height`. */
async function pixelsOf(asset: string, width: number, height: number): Promise<Uint8ClampedArray> {
  const img = new Image()
  img.src = assetUrl(asset)
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(img, 0, 0, width, height)
  return ctx.getImageData(0, 0, width, height).data
}

/** An object being selected: its clicks so far, whether it is taken away (its first click had Alt), and the mask before. */
interface Selecting {
  points: ObjectPoint[]
  erase: boolean
  before: ImageData
}

/**
 * Ends the object being selected: later clicks start another, an answer still on its way is dropped (`asked` numbers
 * the requests, and only the last one's answer counts), and what it was doing leaves the panel's footer, which would
 * otherwise keep saying so, or show its failure under the next mask step.
 */
function endObject(object: RefObject<Selecting | null>, asked: RefObject<number>): void {
  object.current = null
  asked.current++
  if (state.status) update({ status: null })
}

/** Stores what `canvas` shows in the project as a PNG; its asset id, or nothing when that failed, which a toast says. */
async function store(canvas: HTMLCanvasElement): Promise<string | void> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) return undefined
  return api.importImage(new Uint8Array(await blob.arrayBuffer())).catch(act.failed)
}

/** Mask `mask` (null: nothing selected) of a `width` × `height` picture the other way round, stored as a new asset. */
async function invert(mask: string | null, width: number, height: number): Promise<string | void> {
  const data = mask ? await pixelsOf(mask, width, height) : new Uint8ClampedArray(width * height * 4)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const out = new ImageData(width, height)
  for (let i = 0; i < data.length; i += 4) {
    out.data.fill(255 - data[i]!, i, i + 3)
    out.data[i + 3] = 255
  }
  canvas.getContext('2d')!.putImageData(out, 0, 0)
  return store(canvas)
}

/**
 * The mask on the picture, in world units over its box (`style`): `width` × `height` are the picture's pixels, which
 * the mask has too; `source` is the picture the step reads, where an object is looked for. What looks for it may still
 * have to be fetched (`waits`, see FirstUse.tsx): objects are clicked all the same, and found once it is there. With
 * `platform`, the model there looks for it, as the person chose (objectPlace.tsx), at the clicks made since.
 */
export function MaskTool({
  style,
  width,
  height,
  source,
  waits,
  platform,
  mask,
  onMask,
}: {
  style: CSSProperties
  width: number
  height: number
  source: string
  waits: boolean
  platform?: Listed | undefined
  mask: string | null
  onMask(mask: string): void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const { mode, size, erase } = useMaskTool()
  const last = useRef<Point | null>(null)
  /** The mask as it was before the stroke under way, which Escape puts back. */
  const unpainted = useRef<ImageData | null>(null)
  const [lasso, setLasso] = useState<{ path: Point[]; erase: boolean } | null>(null)
  /** Where the pointer is over the picture, in its pixels, which the brush's outline follows; null off it. */
  const [pointer, setPointer] = useState<Point | null>(null)
  /** Alt was held as the pointer last moved, which turns 减选 the other way: the brush's outline shows which way it paints. */
  const [alt, setAlt] = useState(false)
  /** The clicks of the object being selected, drawn on the picture; null once it ends. */
  const [picked, setPicked] = useState<Pick<Selecting, 'points' | 'erase'> | null>(null)
  /**
   * The mask this tool stored last, which needs no drawing when it comes back as the step's, and the size the canvas was
   * drawn at: a canvas given another size is cleared, and has to be drawn again.
   */
  const stored = useRef<string | null | undefined>(undefined)
  const drawn = useRef('')
  /** Each store is numbered, so one that ends after a later one does not put back an older mask. */
  const stores = useRef(0)
  /** The object being selected; each answer replaces its part of the mask, starting again from `before`. */
  const object = useRef<Selecting | null>(null)
  const asked = useRef(0)
  /**
   * The `onMask` of the latest render: it puts the mask into the step as the step is then, and a store may end after
   * another setting of the step changed, which an older one would put back.
   */
  const latest = useRef(onMask)
  latest.current = onMask
  /** Ends the stroke or lasso under way (`underWay`); `ending` is the `cancel` of the latest render, which knows the lasso. */
  const stroke = useRef<(() => void) | null>(null)
  const ending = useRef<() => void>(() => undefined)
  const context = () => canvas.current?.getContext('2d', { willReadFrequently: true })

  // A mask from elsewhere (another step, an undo, 清除 or 反选) is drawn afresh, and ends the object being selected.
  useLayoutEffect(() => {
    const size = `${width}×${height}`
    if (mask !== null && mask === stored.current && size === drawn.current) return
    stored.current = mask
    drawn.current = size
    endObject(object, asked)
    setPicked(null)
    const ctx = canvas.current?.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, width, height)
    if (!mask) return
    let current = true
    const img = new Image()
    img.onload = () => current && ctx.drawImage(img, 0, 0, width, height)
    img.src = assetUrl(mask)
    return () => {
      current = false
    }
  }, [mask, width, height])
  useEffect(() => {
    endObject(object, asked)
    setPicked(null)
  }, [mode])
  // A step left with an answer on its way: the answer must not reach the footer of the step shown next.
  useEffect(() => () => endObject(object, asked), [])

  const save = async () => {
    const el = canvas.current
    if (!el) return
    const n = ++stores.current
    const asset = await store(el)
    if (!asset || n !== stores.current) return
    stored.current = asset
    latest.current(asset)
  }
  const at = (e: React.PointerEvent): Point => {
    const box = e.currentTarget.getBoundingClientRect()
    return { x: ((e.clientX - box.left) / box.width) * width, y: ((e.clientY - box.top) / box.height) * height }
  }
  const paint = (e: React.PointerEvent) => {
    const ctx = context()
    if (!ctx) return
    const p = at(e)
    const colour = subtracting(e.altKey) ? '#000' : '#fff'
    const diameter = size * width
    ctx.beginPath()
    if (last.current) {
      ctx.strokeStyle = colour
      ctx.lineWidth = diameter
      ctx.lineCap = 'round'
      ctx.moveTo(last.current.x, last.current.y)
      ctx.lineTo(p.x, p.y)
      ctx.stroke()
    } else {
      // A zero-length line can leave the mask blank even with round caps.
      ctx.fillStyle = colour
      ctx.arc(p.x, p.y, diameter / 2, 0, Math.PI * 2)
      ctx.fill()
    }
    last.current = p
  }
  const fill = ({ path, erase }: { path: Point[]; erase: boolean }) => {
    const ctx = context()
    if (!ctx || path.length < 3) return false
    const inside = polygonMask(path, width, height)
    const image = ctx.getImageData(0, 0, width, height)
    for (let i = 0; i < inside.length; i++) if (inside[i]) image.data.fill(erase ? 0 : 255, i * 4, i * 4 + 3)
    ctx.putImageData(image, 0, 0)
    return true
  }
  /** A click of the object mode: one more point of the object being selected, or the first of a new one. */
  const pick = (e: React.PointerEvent) => {
    const ctx = context()
    if (!ctx) return
    const p = at(e)
    const away = subtracting(e.altKey)
    const now = object.current ?? { points: [], erase: away, before: ctx.getImageData(0, 0, width, height) }
    // `segment` finds the object at the points it includes. The object a first click taking away takes away is the one
    // under it, so in that object clicks taking away include and the others exclude.
    const point = { x: Math.min(1, Math.max(0, p.x / width)), y: Math.min(1, Math.max(0, p.y / height)), include: away === now.erase }
    now.points = [...now.points, point]
    object.current = now
    setPicked({ points: now.points, erase: now.erase })
    if (!waits) void find()
  }
  /** Looks for the object clicked, at all its points, and puts what is found into the mask. */
  const find = async () => {
    const ctx = context()
    const now = object.current
    const point = now?.points.at(-1)
    if (!ctx || !now || !point) return
    const n = ++asked.current
    update({ status: { text: '正在分析图片…', bad: false } })
    try {
      const selected = await api.selectObject(source, now.points, ...(platform === undefined ? [] : [platform]))
      const found = selected && (await pixelsOf(selected, width, height))
      if (n !== asked.current || !found) return
      ctx.putImageData(new ImageData(mergeObject(now.before.data, found, now.erase), width, height), 0, 0)
      update({ status: null })
      await save()
    } catch (error) {
      if (n !== asked.current) return
      // The object stays as its last answer drew it; a click that found nothing is not one of its points.
      now.points = now.points.filter((q) => q !== point)
      setPicked({ points: now.points, erase: now.erase })
      update({ status: { text: reason(error), bad: true } })
    }
  }
  const finding = useRef(find)
  finding.current = find
  const waited = useRef(waits)
  useEffect(() => {
    const kept = waited.current && object.current
    waited.current = waits
    if (mode !== 'object' || waits) return
    // Kept until what it needs was there, or until the person named a platform beside its price, which is their yes to it.
    if (kept) void finding.current()
    // Looking at a picture takes an engine seconds and the mask of a click a tenth of one, so it looks before the first
    // click. If it cannot, that click says why. A model with a price would charge for the look.
    else if (platform === undefined) api.selectObject(source, []).catch(() => undefined)
  }, [mode, waits, source, platform])

  /**
   * Ends the stroke or the lasso being drawn. What the brush painted shows already, so it is stored either way; a lasso
   * cut short (`whole` false: the pointer was taken away, by a touch turning into a pinch say) takes in nothing.
   */
  const finish = (whole: boolean) => {
    stroke.current?.()
    stroke.current = null
    unpainted.current = null
    // A press that began elsewhere painted nothing here, so there is nothing to store.
    if (mode === 'brush' && last.current) {
      last.current = null
      void save()
    } else if (lasso) {
      setLasso(null)
      if (whole && fill(lasso)) void save()
    }
  }

  /** Escape during a stroke or a lasso: the stroke is rubbed out as if never painted, and the lasso takes in nothing. */
  const cancel = () => {
    const ctx = context()
    if (mode === 'brush' && unpainted.current && ctx) {
      ctx.putImageData(unpainted.current, 0, 0)
      last.current = null
    }
    finish(false)
  }

  ending.current = cancel

  return (
    <div
      className={`edit-tool mask-tool ${mode}`}
      style={style}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.stopPropagation()
        if (mode === 'object') {
          pick(e)
          return
        }
        endObject(object, asked)
        setPicked(null)
        const [el, id] = [e.currentTarget, e.pointerId]
        el.setPointerCapture(id)
        // Escape takes back the stroke or the lasso; the press goes on painting nothing.
        stroke.current = underWay(() => {
          if (el.hasPointerCapture(id)) el.releasePointerCapture(id)
          ending.current()
        })
        if (mode === 'brush') {
          unpainted.current = context()?.getImageData(0, 0, width, height) ?? null
          paint(e)
        } else setLasso({ path: [at(e)], erase: subtracting(e.altKey) })
      }}
      onPointerMove={(e) => {
        if (mode === 'brush') setPointer(at(e))
        setAlt(e.altKey)
        if (e.buttons !== 1) return
        if (mode === 'brush' && last.current) paint(e)
        else if (lasso) setLasso({ ...lasso, path: [...lasso.path, at(e)] })
      }}
      onPointerLeave={() => setPointer(null)}
      onPointerUp={() => finish(true)}
      onPointerCancel={() => finish(false)}
    >
      <canvas ref={canvas} className="mask-paint" width={width} height={height} />
      {(lasso || (mode === 'brush' && pointer)) && (
        <svg
          className={`mask-lasso${(lasso ? lasso.erase : erase !== alt) ? ' erase' : ''}`}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
        >
          {lasso && <polygon points={lasso.path.map((p) => `${p.x},${p.y}`).join(' ')} vectorEffect="non-scaling-stroke" />}
          {/* The brush's own size on the picture, so its outline grows and shrinks with the zoom as its strokes do. */}
          {!lasso && pointer && (
            <circle className="brush-outline" cx={pointer.x} cy={pointer.y} r={(size * width) / 2} vectorEffect="non-scaling-stroke" />
          )}
        </svg>
      )}
      {picked?.points.map((p, i) => {
        // A click that takes away from the mask: an include in an object taken away, or an exclude in one added.
        const away = p.include === picked.erase
        return (
          <span
            key={i}
            className={`mask-point${away ? ' away' : ''}`}
            style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }}
            aria-hidden="true"
          >
            {away ? '−' : '+'}
          </span>
        )
      })}
    </div>
  )
}

const MODES: { mode: MaskMode; label: string; tip: string; icon: ReactNode }[] = [
  { mode: 'brush', label: '画笔', tip: '画笔 B（Alt 减选）', icon: <Pencil /> },
  { mode: 'lasso', label: '套索', tip: `套索 ${chordText('Shift+L')}（Alt 减选）`, icon: <Lasso /> },
  { mode: 'object', label: '选择对象', tip: '选择对象 O（Alt 排除）', icon: <ObjectSelect /> },
]

/**
 * The mask field's part of the step's panel: how to select, the brush's size or what 选择对象 still needs, and
 * clearing or inverting the whole mask. `cannotSelect` is why no backend can select an object now, which keeps that
 * mode off and is its hint. With `objectAsked`, the step's own card asks for what that mode needs as well.
 */
export function MaskPanel({
  store,
  description,
  mask,
  input,
  cannotSelect,
  objectAsked,
  inHand,
  onMode,
  onChange,
}: {
  store: Store
  description: string | undefined
  mask: string | null
  /** The size of the picture the step reads, which the mask has; null while the step before has not made it yet. */
  input: { width: number; height: number } | null
  cannotSelect: string | undefined
  objectAsked?: boolean | undefined
  /** The mask tool is in hand: only then is its way to draw lit, so one tool at a time shows as active. */
  inHand: boolean
  /** A way to draw the mask was chosen. */
  onMode(): void
  onChange(mask: string | null): void
}) {
  const { mode, erase } = useMaskTool()
  const platform = useTaskPlatform(store, OBJECT_TASK)
  /** The `onChange` of the latest render: an inverted mask is stored after a wait, in which the step may change again. */
  const latest = useRef(onChange)
  latest.current = onChange
  return (
    <>
      {description && <p className="quiet">{description}</p>}
      <div className="mask-modes" role="group" aria-label="选区方式">
        {MODES.map((m) => {
          const off = m.mode === 'object' ? cannotSelect : undefined
          const on = inHand && mode === m.mode && !off
          return (
            <button
              key={m.mode}
              className={`icon-button${on ? ' on' : ''}`}
              aria-label={m.label}
              aria-pressed={on}
              data-tip={off ?? m.tip}
              disabled={!!off}
              onClick={() => {
                chooseMaskMode(m.mode, off)
                onMode()
              }}
            >
              {m.icon}
            </button>
          )
        })}
        <button
          className={`icon-button${erase ? ' on' : ''}`}
          aria-label="减选"
          aria-pressed={erase}
          data-tip="减选（或按住 Alt）"
          onClick={() => update({ erase: !erase })}
        >
          <Eraser />
        </button>
        {mode === 'object' && platform?.chosen && <ObjectPlace store={store} platform={platform} />}
      </div>
      {mode === 'brush' && <BrushSize />}
      {mode === 'object' && !platform?.chosen && !objectAsked && (
        <FirstUse
          store={store}
          tasks={OBJECT_TASKS}
          name="选择对象"
          elsewhere={platform && { ...platform, onUse: () => runTaskOn(store, OBJECT_TASK, platform.place) }}
          onCancel={() => chooseMaskMode('brush')}
        />
      )}
      {/* Greyed rather than gone, so the panel does not shift as there comes to be something to act on. */}
      <div className="mask-modes" role="group" aria-label="整个选区">
        <IconButton label="清除选区" disabled={mask === null} onClick={() => onChange(null)}>
          <Trash />
        </IconButton>
        <IconButton
          label="反选"
          disabled={!input}
          onClick={() =>
            input &&
            void invert(mask, input.width, input.height)
              .then((m) => m && latest.current(m))
              .catch(act.failed)
          }
        >
          <Invert />
        </IconButton>
      </div>
    </>
  )
}

/**
 * A step's mask `mask` over the picture in world units over its box (`style`), faint and in the step's colour as the
 * tool's own is, while the tool is put down: it shows what the step redraws, and takes no pointer.
 */
export const MaskTint = ({ style, mask }: { style: CSSProperties; mask: string }) => (
  <img className="edit-tool mask-tint" style={style} src={assetUrl(mask)} alt="" draggable={false} />
)

function BrushSize() {
  const { size } = useMaskTool()
  return (
    <Field label="笔刷大小">
      <Slider
        name="笔刷大小"
        value={size}
        min={BRUSH.min}
        max={BRUSH.max}
        step={BRUSH.step}
        format={(v) => `${Math.round(v * 100)}%`}
        scale={100}
        onCommit={(v) => update({ size: v })}
      />
    </Field>
  )
}
