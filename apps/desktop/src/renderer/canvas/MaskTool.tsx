/**
 * The mask tool of a step whose kind declares a mask field: the selection is the mask, white on black at the picture's
 * own size, shown over it as a tint with one white line round it (`MaskLook`). Three ways to select: paint it with the
 * brush, draw round it with the lasso, or click an object, which the engine task `segment` finds. Each adds or takes
 * away, and Alt held does the other of what it is set to. Every change that settles stores the mask in the project and
 * puts it in the step. The tool works on the picture; its ways, its size and what acts on the whole mask stand above
 * the picture (MarkStrip.tsx).
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type RefObject } from 'react'
import { equal } from '@picreation/core'
import { assetUrl } from '@picreation/kernel/shared/api'
import type { ObjectPoint } from '@picreation/kernel/shared/calls/document'
import { perRun, type Listed } from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import { api } from '../bridge'
import { underWay } from './gesture'
import { useView, type View } from './view'

export type MaskMode = 'brush' | 'lasso' | 'object'

interface Point {
  x: number
  y: number
}

/**
 * What the tool on the picture and the page share, kept for the session: the mode, the brush's size as a share of the
 * picture's width, whether it is being changed, whether the tool takes away, and what an object selection is doing,
 * which the panel's footer shows.
 */
interface MaskState {
  mode: MaskMode
  size: number
  sizing: boolean
  erase: boolean
  status: { text: string; bad: boolean; detail?: string } | null
}

/** The brush's sizes, as shares of the picture's width, and the step `[` and `]` change it by, as its slider does. */
export const BRUSH = { min: 0.01, max: 0.25, step: 0.01 }

let state: MaskState = { mode: 'brush', size: 0.06, sizing: false, erase: false, status: null }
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

/** Sets whether the tool takes away from the mask. */
export const eraseMask = (erase: boolean): void => update({ erase })

/** How long, in ms, after a price came a click is no yes to it: it may have been on its way before that could be read. */
const YES_AFTER_MS = 500

/** How long, in ms, after the brush's size last changed its ring still shows in the middle of the picture. */
const SIZED_MS = 700
let sized: ReturnType<typeof setTimeout> | undefined

/** Sets the brush's size, within its sizes; its ring shows on the picture meanwhile, where the pointer is not. */
export function sizeBrush(size: number): void {
  clearTimeout(sized)
  sized = setTimeout(() => update({ sizing: false }), SIZED_MS)
  update({ size: Math.min(BRUSH.max, Math.max(BRUSH.min, size)), sizing: true })
}

/** Makes the brush one step smaller (-1) or larger (1). */
export function resizeBrush(by: -1 | 1): void {
  // Rounded to the step, so adding hundredths does not drift off the slider's marks.
  sizeBrush(Math.round((state.size + by * BRUSH.step) / BRUSH.step) * BRUSH.step)
}

/** The objects being looked for, among them those dropped since, until the engine answers. */
let looking = 0
/** Whether an object is being looked for, which the next act on the mask drops: only a mask being stored is waited for. */
export const findsObject = (): boolean => looking > 0

/** Whether a press takes away: as the strip is set, turned the other way while Alt is held. */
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
export async function pixelsOf(asset: string, width: number, height: number): Promise<Uint8ClampedArray> {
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

/** Stores what `canvas` shows in the project as a PNG; its asset id. A failure is said in a toast, and passed on. */
async function store(canvas: HTMLCanvasElement): Promise<string> {
  try {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!blob) throw new Error('选区太大，没有保存')
    return await api.importImage(new Uint8Array(await blob.arrayBuffer()))
  } catch (error) {
    act.failed(error)
    throw error
  }
}

/** Mask `mask` (null: nothing selected) of a `width` × `height` picture the other way round, stored as a new asset. */
export async function invertMask(mask: string | null, width: number, height: number): Promise<string> {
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
  onPlatform,
  mask,
  onMask,
  onStoring,
}: {
  style: CSSProperties
  width: number
  height: number
  source: string
  waits: boolean
  platform?: Listed | undefined
  /** Hears the prices the next click agrees to, after one that was not sent as `platform` asks more. */
  onPlatform(at: Listed): void
  mask: string | null
  onMask(mask: string): void
  /** Hears each change to the mask that is still to be stored, which ends once `onMask` had it, and what stores it again. */
  onStoring(file: Promise<unknown>, again: () => Promise<unknown>): void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const { mode, size, sizing, erase } = useMaskTool()
  const last = useRef<Point | null>(null)
  /** The mask as it was before the stroke under way, which Escape puts back. */
  const unpainted = useRef<ImageData | null>(null)
  const [lasso, setLasso] = useState<{ path: Point[]; erase: boolean } | null>(null)
  /** Where the pointer is over the picture, in its pixels, which the brush's outline follows; null off it. */
  const [pointer, setPointer] = useState<Point | null>(null)
  /** Alt was held as the pointer last moved, which turns the tool the other way: the brush's ring shows which way it paints. */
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
   * The place a click went to (`of`) at what it asks (`at`), once the click was not sent for that, which the status says
   * since `since`: a later click is the yes to it only while the status still does and clicks still go to `of`.
   */
  const dearer = useRef<{ at: Listed; of: Listed; status: MaskState['status']; since: number } | undefined>(undefined)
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

  // A mask from elsewhere (an undo, 清除 or 反选) is drawn afresh, and ends the object being selected.
  useLayoutEffect(() => {
    const size = `${width}×${height}`
    if (mask !== null && mask === stored.current && size === drawn.current) return
    // What is still being stored is of the mask before, and would bring that back.
    stores.current++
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
    try {
      const asset = await store(el)
      if (n !== stores.current) return
      stored.current = asset
      latest.current(asset)
    } catch (error) {
      // A later store has all this one had, or a mask from elsewhere took its place.
      if (n === stores.current) throw error
    }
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
    if (!waits) look()
  }
  /** The object stays as its last answer drew it; a click that found nothing, as `status` says why, is not one of its points. */
  const refuse = (now: Selecting, point: ObjectPoint, status: MaskState['status']) => {
    now.points = now.points.filter((q) => q !== point)
    setPicked({ points: now.points, erase: now.erase })
    update({ status })
  }
  /** Looks for the object clicked, at all its points, and puts what is found into the mask. */
  const find = async () => {
    const ctx = context()
    const now = object.current
    const point = now?.points.at(-1)
    if (!ctx || !now || !point) return
    const n = ++asked.current
    const { current: told } = dearer
    dearer.current = undefined
    const yes = !!told && told.status === state.status && equal(told.of, platform) && performance.now() - told.since >= YES_AFTER_MS
    const at = yes ? told.at : platform
    if (yes) onPlatform(told.at)
    update({ status: { text: '正在分析图片…', bad: false } })
    looking++
    try {
      const selected = await api.selectObject(source, now.points, ...(at === undefined ? [] : [at]))
      if (typeof selected === 'object' && selected) {
        if (n !== asked.current) return
        refuse(now, point, { text: selected.why, bad: true })
        const prices = selected.cost ? [perRun(selected.cost)] : []
        if (at) dearer.current = { at: { ...at, prices }, of: at, status: state.status, since: performance.now() }
        return
      }
      const found = selected && (await pixelsOf(selected, width, height))
      if (n !== asked.current || !found) return
      ctx.putImageData(new ImageData(mergeObject(now.before.data, found, now.erase), width, height), 0, 0)
      update({ status: null })
    } catch (error) {
      if (n !== asked.current) return
      const { message: text, ...said } = act.wordsOf(error)
      refuse(now, point, { text, bad: true, ...said })
      return
    } finally {
      looking--
    }
    await save()
  }
  const look = () => onStoring(find(), save)
  const looks = useRef(look)
  looks.current = look
  const waited = useRef(waits)
  useEffect(() => {
    const kept = waited.current && object.current
    waited.current = waits
    if (mode !== 'object' || waits) return
    // Kept until what it needs was there, or until the person named a platform beside its price, which is their yes to it.
    if (kept) looks.current()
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
      onStoring(save(), save)
    } else if (lasso) {
      setLasso(null)
      if (whole && fill(lasso)) onStoring(save(), save)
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
  // The pointer is on the strip while the brush's size changes, so its ring stands in the middle of the picture.
  const ring = mode === 'brush' && !lasso ? (pointer ?? (sizing ? { x: width / 2, y: height / 2 } : null)) : null
  const less = erase !== alt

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
      {lasso && (
        <svg className="mask-lasso" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
          {/* Twice, a dark line under the light one, so it shows on any picture. */}
          {['under', 'line'].map((c) => (
            <polygon key={c} className={c} points={lasso.path.map((p) => `${p.x},${p.y}`).join(' ')} vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
      )}
      {/* The brush's own size on the picture, so its ring grows and shrinks with the zoom as its strokes do. */}
      {ring && (
        <span
          className={`mask-ring${less ? ' less' : ''}`}
          style={{ left: `${(ring.x / width) * 100}%`, top: `${(ring.y / height) * 100}%`, width: `${size * 100}%` }}
          aria-hidden="true"
        />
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

/**
 * Mask `mask` over the picture in world units over its box (`style`) while it cannot be changed, as during a run: its
 * line alone, which leaves the preview under it to be seen, and it takes no pointer.
 */
export const MaskTint = ({ style, mask }: { style: CSSProperties; mask: string }) => (
  <img className="edit-tool mask-tint" style={style} src={assetUrl(mask)} alt="" draggable={false} />
)

/** How wide, in px on screen, the line round a mask is. */
const LINE = 1.7

/**
 * How a mask is drawn wherever it shows, as filters its white on black goes through (editPage.css): a tint, and one
 * white line round it that shows on any picture, or the line alone. The line keeps its width on screen at any zoom, once
 * that settles.
 */
export function MaskLook({ view }: { view: View }) {
  const zoom = useView(view, (v) => v.settledZoom)
  return (
    <svg className="mask-look" aria-hidden="true">
      {[
        { id: 'mask-look', line: LINE / zoom, tint: true },
        { id: 'mask-look-line', line: LINE / zoom, tint: false },
        { id: 'mask-look-small', line: 1, tint: true },
      ].map(({ id, line, tint }) => (
        <filter key={id} id={id} x="0" y="0" width="1" height="1" colorInterpolationFilters="sRGB">
          <feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  1 0 0 0 0" result="part" />
          <feMorphology in="part" operator="dilate" radius={line} />
          <feComposite in2="part" operator="out" result="round" />
          <feFlood className="mask-line" />
          <feComposite in2="round" operator="in" result="line" />
          {tint && (
            <>
              <feFlood className="mask-fill" />
              <feComposite in2="part" operator="in" />
              <feMerge>
                <feMergeNode />
                <feMergeNode in="line" />
              </feMerge>
            </>
          )}
        </filter>
      ))}
    </svg>
  )
}
