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
import { useIsStoring, useUnstored } from '../unsaved'
import { underWay } from './gesture'
import { maskPng } from './maskPng'
import { useView, type View } from './view'

export type MaskMode = 'brush' | 'lasso' | 'object'

interface Point {
  x: number
  y: number
}

/** How looking for an object ended: it is drawn on the mask, there is none or it could not be looked for, or it was given up. */
type Looked = 'drawn' | 'failed' | 'dropped'

/**
 * What the tool on the picture and the page share, kept for the session: the mode, the brush's size as a share of the
 * picture's width, whether it is being changed, whether the tool takes away, whether a mark is worked on as soon as it is
 * made where a mark alone will do (`marksAlone`), whether a stroke or a lasso is being drawn, and what an object selection
 * is doing, which the panel's footer shows.
 */
interface MaskState {
  mode: MaskMode
  size: number
  sizing: boolean
  erase: boolean
  atOnce: boolean
  drawing: boolean
  status: { text: string; bad: boolean; detail?: string; again?: () => void } | null
  /** What the last click asked the engine for: `over` gives it up. Nothing of it is on the mask yet, so nothing is unsaved. */
  search: { over: AbortController; done: Promise<Looked> } | null
  /** An object was clicked, and what looks for it is still to be fetched. */
  pending: boolean
}

/** The brush's sizes, as shares of the picture's width, and the step `[` and `]` change it by, as its slider does. */
export const BRUSH = { min: 0.01, max: 0.25, step: 0.01 }

let state: MaskState = {
  mode: 'brush',
  size: 0.06,
  sizing: false,
  erase: false,
  atOnce: false,
  drawing: false,
  status: null,
  search: null,
  pending: false,
}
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

/** Sets whether a mark is worked on as soon as it is made, where a mark alone will do. */
export const workAtOnce = (atOnce: boolean): void => update({ atOnce })
export const useWorksAtOnce = (): boolean => useSyncExternalStore(subscribe, () => state.atOnce)

export const useIsDrawing = (): boolean => useSyncExternalStore(subscribe, () => state.drawing)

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

/** Settles once the object being looked for is no longer, with how that ended; undefined while none is. */
export const objectFound = (): Promise<Looked> | undefined => state.search?.done
/** Whether an object was clicked that nothing can look for yet. */
export const objectPending = (): boolean => state.pending
export const useFindsObject = (): boolean => useSyncExternalStore(subscribe, () => state.search !== null)

/**
 * Gives up the object being looked for, whose answer nothing waits for any longer, and takes what it was doing off the
 * strip, which would otherwise keep saying so, or show its failure under the next mask step.
 */
export function dropSearch(): void {
  state.search?.over.abort()
  if (state.search || state.status) update({ search: null, status: null })
}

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

/** Ends the object being selected: later clicks start another. */
function endObject(object: RefObject<Selecting | null>): void {
  object.current = null
  if (state.pending) update({ pending: false })
  dropSearch()
}

/** What the strip says once a mask still loading is pressed, which takes no stroke yet. */
const LOADING = { text: '正在加载选区…', bad: false }

/** A mask as a tool draws it on canvas `el`. */
interface Painted {
  el: HTMLCanvasElement
  /** The mask it was drawn on, or stored as last, which needs no drawing when it comes back as the step's. */
  stored: string | null
  /** The picture it was drawn over from there: another can have taken its place since. */
  on: string
  /** Takes back the upload under way: one ending after a later one would put back an older mask, or may never end. */
  storing: AbortController | null
}
/**
 * Those the project does not have yet, by what they are stored for: the tool that is there next, as once the picture has
 * another size, goes on from it.
 */
const paintings = new Map<string, Painted>()

/** Stores the mask whose pixels `read` gives in the project as a PNG, until `over`; its asset id. */
async function store(read: () => ImageData, over: AbortSignal): Promise<string> {
  try {
    return await api.storePicture(await maskPng(read()), over)
  } catch (error) {
    // What a canvas or an array too large for the memory left throws.
    if (error instanceof RangeError) throw new Error('选区太大，内存不足', { cause: error })
    // The panel and the header say why while it waits to be stored again. What 「详情」 opens goes in 日志 too.
    const { detail } = act.wordsOf(error)
    if (!over.aborted && detail !== undefined) act.logPage('mask', detail, 'warn')
    throw error
  }
}

/** Mask `mask` (null: nothing selected) of a `width` × `height` picture the other way round, stored as a new asset. */
export async function invertMask(mask: string | null, width: number, height: number): Promise<string> {
  const data = mask ? await pixelsOf(mask, width, height) : new Uint8ClampedArray(width * height * 4)
  const out = new ImageData(width, height)
  for (let i = 0; i < data.length; i += 4) {
    out.data.fill(255 - data[i]!, i, i + 3)
    out.data[i + 3] = 255
  }
  return store(() => out, new AbortController().signal)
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
  adds = false,
  outline = false,
  mask,
  file,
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
  /** Each mark is worked on by itself, so there is nothing to take away from. */
  adds?: boolean
  /** Over a live result the tint would cover the colour being chosen. */
  outline?: boolean
  mask: string | null
  /** What the mask is stored for, as `unsaved.ts` has it. */
  file: string
  /** Hears the mask once it is stored, and the one it was drawn on. */
  onMask(mask: string, seen: string | null, on: string): void
  /** Hears each change to the mask that is still to be stored, which ends once `onMask` had it, and what stores it again. */
  onStoring(file: Promise<unknown>, again: () => Promise<unknown>): void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const { mode, size, sizing } = useMaskTool()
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
  const painted = useRef<Painted | null>(null)
  /** A mask from elsewhere until it is drawn, and what loads it `again` once it failed: a stroke painted before would be stored without it. */
  const loading = useRef<{ again: (() => void) | null } | null>(null)
  const [isLoading, setLoading] = useState(false)
  const [isStoring, isUnstored] = [useIsStoring(file), useUnstored(file) !== undefined]
  /** The object being selected; each answer replaces its part of the mask, starting again from `before`. */
  const object = useRef<Selecting | null>(null)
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
  /** The picture under what is being drawn, or under the object being selected, as that began. */
  const under = useRef(source)
  const ending = useRef<() => void>(() => undefined)
  const context = () => canvas.current?.getContext('2d', { willReadFrequently: true })
  /** Whether a press takes away: as the strip is set, turned the other way while Alt is held. */
  const subtracting = (alt: boolean): boolean => !adds && state.erase !== alt

  /** Draws mask `asset` once it has loaded, unless another is to be drawn by then. */
  const load = (asset: string) => {
    const now: { again: (() => void) | null } = { again: null }
    loading.current = now
    /** The strip says `failure` where it does not load. */
    const begin = (failure: string) => {
      const img = new Image()
      setLoading(true)
      img.onload = () => {
        const el = canvas.current
        if (loading.current !== now || !el) return
        loading.current = null
        setLoading(false)
        if (state.status === LOADING) update({ status: null })
        el.getContext('2d')?.drawImage(img, 0, 0, el.width, el.height)
      }
      img.onerror = () => {
        if (loading.current !== now || !canvas.current) return
        now.again = () => {
          now.again = null
          dropSearch()
          // One that fails again may be gone for good.
          begin('选区加载失败，清除后可重新选择')
        }
        setLoading(false)
        update({ status: { text: failure, bad: true, again: now.again } })
      }
      img.src = assetUrl(asset)
    }
    begin('选区加载失败')
  }
  // A mask from elsewhere (an undo, 清除 or 反选) is drawn afresh, and ends the object being selected.
  useLayoutEffect(() => {
    const [el, now] = [canvas.current, painted.current]
    const isPending = isStoring || isUnstored
    // What is drawn here and not in the project yet stands: once it is stored, the person says whose mask is to.
    if (!el || (now && (isPending || mask === now.stored))) return
    const ctx = context()
    const left = isPending ? paintings.get(file) : undefined
    if (left) {
      painted.current = left
      ctx?.drawImage(left.el, 0, 0, width, height)
      left.el = el
      return
    }
    // 清除 was pressed meanwhile: what is still being stored would bring the mask back.
    now?.storing?.abort()
    paintings.delete(file)
    painted.current = { el, stored: mask, on: under.current, storing: null }
    endObject(object)
    setPicked(null)
    // Nor does the stroke or lasso under way go on: it would be stored without this mask, which is still to load.
    last.current = null
    unpainted.current = null
    setLasso(null)
    loading.current = null
    setLoading(false)
    if (!ctx) return
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, width, height)
    if (mask) load(mask)
  }, [mask, width, height, file, isStoring, isUnstored])
  useEffect(() => {
    endObject(object)
    setPicked(null)
  }, [mode])
  // A step left with an answer on its way: the answer must not reach the footer of the step shown next. Nor does a stroke
  // cut short by that count as under way: Escape, pressed later, would have it stored.
  useEffect(
    () => () => {
      endObject(object)
      stroke.current?.()
    },
    [],
  )

  /** Stores what `now` holds as the step's mask, though the tool is gone by then. */
  const save = async (now: Painted) => {
    now.storing?.abort()
    now.storing = new AbortController()
    const { signal } = now.storing
    const { el, stored: seen } = now
    try {
      const asset = await store(() => el.getContext('2d')!.getImageData(0, 0, el.width, el.height), signal)
      if (signal.aborted) return
      now.stored = asset
      paintings.delete(file)
      latest.current(asset, seen, now.on)
    } catch (error) {
      // A later store has all this one had, or a mask from elsewhere took its place.
      if (!signal.aborted) throw error
    }
  }
  /** Has what the canvas shows by now stored. */
  const keep = () => {
    const now = painted.current
    if (!now) return
    // What is not stored yet goes with it, over the picture that was drawn on first.
    if (paintings.get(file) !== now) now.on = under.current
    paintings.set(file, now)
    const again = () => save(now)
    onStoring(again(), again)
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
    if (!object.current) under.current = source
    const now = object.current ?? { points: [], erase: away, before: ctx.getImageData(0, 0, width, height) }
    // `segment` finds the object at the points it includes. The object a first click taking away takes away is the one
    // under it, so in that object clicks taking away include and the others exclude.
    const point = { x: Math.min(1, Math.max(0, p.x / width)), y: Math.min(1, Math.max(0, p.y / height)), include: away === now.erase }
    now.points = [...now.points, point]
    object.current = now
    setPicked({ points: now.points, erase: now.erase })
    if (waits) update({ pending: true })
    else look()
  }
  /** Looks for the object clicked, at all its points, and puts what is found into the mask. */
  const look = () => {
    const ctx = context()
    const now = object.current
    const point = now?.points.at(-1)
    if (!ctx || !now || !point) return
    const { current: told } = dearer
    dearer.current = undefined
    const yes = !!told && told.status === state.status && equal(told.of, platform) && performance.now() - told.since >= YES_AFTER_MS
    const place = yes ? told.at : platform
    if (yes) onPlatform(told.at)
    // Each click asks again with all of them, so only the last one's answer counts.
    dropSearch()
    const over = new AbortController()
    const { signal } = over
    const given = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)))
    const find = async () => {
      const selected = await api.selectObject(source, now.points, ...(place === undefined ? [] : [place]))
      // No mask is the answer to no points alone.
      return typeof selected === 'string' ? pixelsOf(selected, width, height) : selected!
    }
    /** The object stays as its last answer drew it; a click that found nothing, as `status` says why, is not one of its points. */
    const refuse = (status: NonNullable<MaskState['status']>): Looked => {
      now.points = now.points.filter((q) => q !== point)
      setPicked({ points: now.points, erase: now.erase })
      update({ search: null, status })
      return 'failed'
    }
    const draw = async (): Promise<Looked> => {
      try {
        const found = await Promise.race([find(), given])
        if (signal.aborted) return 'dropped'
        if ('why' in found) {
          const status = { text: found.why, bad: true }
          const prices = found.cost ? [perRun(found.cost)] : []
          if (place) dearer.current = { at: { ...place, prices }, of: place, status, since: performance.now() }
          return refuse(status)
        }
        ctx.putImageData(new ImageData(mergeObject(now.before.data, found, now.erase), width, height), 0, 0)
      } catch (error) {
        if (signal.aborted) return 'dropped'
        const { message: text, ...said } = act.wordsOf(error)
        return refuse({ text, bad: true, ...said })
      }
      update({ search: null, status: null })
      keep()
      return 'drawn'
    }
    update({ pending: false, search: { over, done: draw() }, status: { text: '正在分析图片…', bad: false } })
  }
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
      keep()
    } else if (lasso) {
      setLasso(null)
      if (whole && fill(lasso)) keep()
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
  const less = subtracting(alt)

  return (
    <div
      className={`edit-tool mask-tool ${mode}${isLoading ? ' loading' : ''}`}
      style={style}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.stopPropagation()
        if (loading.current) {
          if (loading.current.again) loading.current.again()
          else update({ status: LOADING })
          return
        }
        if (mode === 'object') return pick(e)
        endObject(object)
        setPicked(null)
        const [el, id] = [e.currentTarget, e.pointerId]
        el.setPointerCapture(id)
        // Escape takes back the stroke or the lasso; the press goes on painting nothing.
        const done = underWay(() => {
          if (el.hasPointerCapture(id)) el.releasePointerCapture(id)
          ending.current()
        })
        stroke.current = () => {
          done()
          update({ drawing: false })
        }
        update({ drawing: true })
        under.current = source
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
      <canvas
        ref={canvas}
        className={outline && !isStoring && !isUnstored ? 'mask-paint mask-tint' : 'mask-paint'}
        width={width}
        height={height}
      />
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
