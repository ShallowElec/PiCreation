/**
 * The crop tool: the part of a picture to keep, as shares of its width and height. Its frame has a handle on each corner
 * and side; a drag inside moves it, a drag on the shaded part outside draws a new one. A ratio chosen in the step's
 * panel (`CropRatios`) holds while the handles are dragged, as in image editors; the size kept reads out meanwhile.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { Choice } from './controls'

export type Crop = { x: number; y: number; w: number; h: number }

/** A handle by the compass point it stands at. */
type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

/** The narrowest part kept, as a share of each side: a click without a drag crops nothing. */
const MIN = 0.02

const WHOLE: Crop = { x: 0, y: 0, w: 1, h: 1 }

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/**
 * The ratios a crop can be held to: width over height, of the picture's own (`aspect`) for 原图; null for 自由. Each is
 * by its name, as the panel shows it.
 */
const RATIOS: { name: string; of(aspect: number): number | null }[] = [
  { name: '自由', of: () => null },
  { name: '1:1', of: () => 1 },
  { name: '4:3', of: () => 4 / 3 },
  { name: '16:9', of: () => 16 / 9 },
  { name: '原图', of: (aspect) => aspect },
]

// The ratio chosen is the tool's, as the mask's brush size is: the panel chooses it, the frame on the picture holds it.
let ratioName = '自由'
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const setRatio = (name: string) => {
  ratioName = name
  for (const listener of listeners) listener()
}
const useRatio = (): string => useSyncExternalStore(subscribe, () => ratioName)

/** The ratio named `name` for a picture of `aspect` (width over height), null for none. */
const ratioOf = (name: string, aspect: number) => RATIOS.find((r) => r.name === name)?.of(aspect) ?? null

/**
 * Crop `c` of a picture `aspect` wide for each unit high, with `handle` dragged by `dx`, `dy` (shares of the picture's
 * width and height), or moved whole by them: within the picture, never narrower than MIN, and of `ratio` (width over
 * height, in pixels) when one is held. A corner keeps the corner across from it; a side keeps the side across and,
 * held to a ratio, its middle.
 */
export function dragCrop(c: Crop, handle: Handle | 'move', dx: number, dy: number, aspect: number, ratio: number | null): Crop {
  if (handle === 'move') return { ...c, x: clamp(c.x + dx, 0, 1 - c.w), y: clamp(c.y + dy, 0, 1 - c.h) }
  // In units of the picture's height on both axes, so a ratio is width over height as it is in pixels.
  let [l, r, t, b] = [c.x * aspect, (c.x + c.w) * aspect, c.y, c.y + c.h]
  const [west, east, north, south] = ['w', 'e', 'n', 's'].map((d) => handle.includes(d))
  if (west) l = clamp(l + dx * aspect, 0, r - MIN * aspect)
  if (east) r = clamp(r + dx * aspect, l + MIN * aspect, aspect)
  if (north) t = clamp(t + dy, 0, b - MIN)
  if (south) b = clamp(b + dy, t + MIN, 1)
  if (ratio !== null) {
    if ((west || east) && (north || south)) {
      // The larger way the corner went decides the size, up to the room past the corner kept.
      const [ax, ay] = [west ? r : l, north ? b : t]
      const room = Math.min(west ? ax : aspect - ax, (north ? ay : 1 - ay) * ratio)
      const w = Math.min(Math.max(r - l, (b - t) * ratio), room)
      ;[l, r] = west ? [ax - w, ax] : [ax, ax + w]
      ;[t, b] = north ? [ay - w / ratio, ay] : [ay, ay + w / ratio]
    } else if (west || east) {
      const middle = (t + b) / 2
      const w = Math.min(r - l, 2 * Math.min(middle, 1 - middle) * ratio)
      ;[l, r] = west ? [r - w, r] : [l, l + w]
      ;[t, b] = [middle - w / ratio / 2, middle + w / ratio / 2]
    } else {
      const middle = (l + r) / 2
      const h = Math.min(b - t, (2 * Math.min(middle, aspect - middle)) / ratio)
      ;[t, b] = north ? [b - h, b] : [t, t + h]
      ;[l, r] = [middle - (h * ratio) / 2, middle + (h * ratio) / 2]
    }
  }
  return { x: l / aspect, y: t, w: (r - l) / aspect, h: b - t }
}

/**
 * The largest crop of `ratio` (width over height, in pixels) a picture `aspect` wide for each unit high holds, around the
 * middle of crop `c` (of the whole picture when there is none) as far as the picture lets it.
 */
export function fitRatio(c: Crop | null, ratio: number, aspect: number): Crop {
  const { x, y, w, h } = c ?? WHOLE
  const width = Math.min(aspect, ratio)
  const height = width / ratio
  const left = clamp((x + w / 2) * aspect - width / 2, 0, aspect - width)
  const top = clamp(y + h / 2 - height / 2, 0, 1 - height)
  return { x: left / aspect, y: top, w: width / aspect, h: height }
}

/**
 * The crop frame on the picture, `width`×`height` pixels, in world units over its box (`style`); `value` null keeps all
 * of it. Each drag is one change, so one undo puts it back.
 */
export function CropFrame({
  style,
  width,
  height,
  value,
  onCrop,
}: {
  style: CSSProperties
  width: number
  height: number
  value: Crop | null
  onCrop(crop: Crop): void
}) {
  const [crop, setCrop] = useState(value)
  useEffect(() => setCrop(value), [value])
  const [dragging, setDragging] = useState(false)
  const frame = useRef<HTMLDivElement>(null)
  const aspect = width / height
  const ratio = ratioOf(useRatio(), aspect)
  const kept = crop ?? WHOLE

  /** A press on `handle`, the frame inside (move) or the shade outside it (a new crop from the point pressed). */
  const press = (handle: Handle | 'move' | 'draw') => (e: React.PointerEvent<HTMLElement>) => {
    const box = frame.current?.getBoundingClientRect()
    if (e.button !== 0 || !box) return
    e.stopPropagation()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const at = { x: (e.clientX - box.left) / box.width, y: (e.clientY - box.top) / box.height }
    const start = handle === 'draw' ? { x: clamp(at.x, 0, 1), y: clamp(at.y, 0, 1), w: 0, h: 0 } : kept
    let now = start
    setDragging(true)
    const move = (m: PointerEvent) => {
      const [dx, dy] = [(m.clientX - e.clientX) / box.width, (m.clientY - e.clientY) / box.height]
      // A new crop grows from the point pressed toward the pointer, as the corner that way.
      const toward = handle === 'draw' ? (`${dy < 0 ? 'n' : 's'}${dx < 0 ? 'w' : 'e'}` as const) : handle
      now = dragCrop(start, toward, dx, dy, aspect, ratio)
      setCrop(now)
    }
    const end = (keep: boolean) => () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', cancel)
      setDragging(false)
      if (keep && now !== start) onCrop(now)
      else setCrop(value)
    }
    const up = end(true)
    const cancel = end(false)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', cancel)
  }

  const place = { left: `${kept.x * 100}%`, top: `${kept.y * 100}%`, width: `${kept.w * 100}%`, height: `${kept.h * 100}%` }
  return (
    <div ref={frame} className="edit-tool crop-frame" style={style} onPointerDown={press('draw')}>
      {/* The shade is clipped to the picture; the frame and its handles are not, so those on its edge show whole. */}
      <div className="crop-shade">
        <div style={place} />
      </div>
      <div className="crop-keep" style={place} onPointerDown={press('move')}>
        {HANDLES.map((h) => (
          <span key={h} className={`crop-handle ${h}`} onPointerDown={press(h)} />
        ))}
        {dragging && (
          <span className="crop-size">
            {Math.round(kept.w * width)}×{Math.round(kept.h * height)}
          </span>
        )}
      </div>
    </div>
  )
}

/**
 * The ratios to hold a crop to, for a picture `input` pixels in size: choosing one other than 自由 makes the crop the
 * largest of it around the crop's middle, as one change.
 */
export function CropRatios({
  crop,
  input,
  onChange,
}: {
  crop: Crop | null
  input: { width: number; height: number } | null
  onChange(crop: Crop): void
}) {
  const name = useRatio()
  return (
    <Choice
      value={name}
      options={RATIOS.map((r) => ({ value: r.name, label: r.name }))}
      onChange={(next) => {
        setRatio(next)
        const ratio = input && ratioOf(next, input.width / input.height)
        if (input && ratio !== null) onChange(fitRatio(crop, ratio, input.width / input.height))
      }}
    />
  )
}
