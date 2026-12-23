/**
 * The crop tool: the part of a picture to keep, as shares of its width and height. Its frame has a handle on each corner
 * and side; a drag inside moves it, a drag on the shaded part outside draws a new one. A ratio chosen in the step's
 * panel (`CropRatios`) holds while the handles are dragged, as in image editors; the size kept reads out meanwhile.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import type { EditStepContribution } from '@picreation/plugin-api'
import { Orientation } from '../icons'
import { Unavailable } from '../ui/labels'
import { Choice } from './controls'
import { underWay } from './gesture'

export type Crop = { x: number; y: number; w: number; h: number }

/** A handle by the compass point it stands at. */
type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

/** The narrowest part kept, as a share of each side; a new crop is drawn only once the pointer has gone further. */
const MIN = 0.02

/** Shares closer than this are the same, so sums that round differently do not make a change nobody saw. */
const EPSILON = 1e-6

const WHOLE: Crop = { x: 0, y: 0, w: 1, h: 1 }

/** How far, as a share, a crop's ratio may be from one and still have it: a crop dragged held to a ratio, rounded. */
const RATIO_TOLERANCE = 1e-3

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** How a picture is turned: clockwise by `rotate` degrees, then mirrored side to side if `flip`. */
export interface Turned {
  rotate: number
  flip: boolean
}

/** Whether a kind of step with `fields` turns what it crops: it has quarter turns, `rotate`, and a mirror, `flip`. */
export const turns = (fields: EditStepContribution['settings']): boolean =>
  fields['rotate']?.type === 'choice' && fields['flip']?.type === 'boolean' && Object.values(fields).some((f) => f.type === 'crop')

/** How `settings` turn a picture the kind with `fields` crops, which is cropped as it shows once turned. */
export const turnOf = (fields: EditStepContribution['settings'], settings: Record<string, unknown>): Turned =>
  turns(fields) ? { rotate: Number(settings['rotate']) || 0, flip: settings['flip'] === true } : { rotate: 0, flip: false }

const quarter = ({ x, y, w, h }: Crop): Crop => ({ x: 1 - y - h, y: x, w: h, h: w })
const quarters = (c: Crop, n: number): Crop => (n > 0 ? quarters(quarter(c), n - 1) : c)
const mirrored = (c: Crop): Crop => ({ ...c, x: 1 - c.x - c.w })

/** Crop `c` of a picture as it lies on that picture turned as `t`, which is how the tool shows it. */
export const turnCrop = (c: Crop | null, t: Turned): Crop | null => {
  const at = c && quarters(c, t.rotate / 90)
  return at && t.flip ? mirrored(at) : at
}

/** The crop of the picture that lies as `c` on it once turned as `t`. */
export const unturnCrop = (c: Crop | null, t: Turned): Crop | null => c && quarters(t.flip ? mirrored(c) : c, (4 - t.rotate / 90) % 4)

/** The size of a picture of `size` turned as `t`. */
export const turnSize = <S extends { width: number; height: number }>(size: S, t: Turned): S =>
  t.rotate % 180 ? { ...size, width: size.height, height: size.width } : size

/** No ratio held. */
export const FREE = '自由'

/**
 * The ratios a crop can be held to: width over height, of the picture's own (`aspect`) for 原比例; null for 自由. Each
 * is by its name, as the panel shows it on a wide crop. One that `turns` reads and holds the other way round on an
 * upright crop, 4:3 as 3:4, as in image editors, so a portrait picture needs no chips of its own.
 */
const RATIOS: { name: string; of(aspect: number): number | null; turns?: true }[] = [
  { name: FREE, of: () => null },
  { name: '1:1', of: () => 1 },
  { name: '4:3', of: () => 4 / 3, turns: true },
  { name: '3:2', of: () => 3 / 2, turns: true },
  { name: '16:9', of: () => 16 / 9, turns: true },
  { name: '21:9', of: () => 21 / 9, turns: true },
  { name: '5:4', of: () => 5 / 4, turns: true },
  { name: '原比例', of: (aspect) => aspect },
]

/** The size, in pixels, that crop `crop` (the whole picture for none) keeps of a picture of `width`×`height`. */
export const cropSize = (crop: Crop | null, { width, height }: { width: number; height: number }) => ({
  width: Math.round((crop ?? WHOLE).w * width),
  height: Math.round((crop ?? WHOLE).h * height),
})

/** The shape of crop `crop` (the whole picture for none) of a picture `aspect` wide for each unit high, in pixels. */
const shapeOf = (crop: Crop | null, aspect: number) => ((crop ?? WHOLE).w * aspect) / (crop ?? WHOLE).h

const square = (shape: number) => Math.abs(shape - 1) < RATIO_TOLERANCE

/** Whether crop `crop` of a picture `aspect` wide for each unit high stands upright: as its shape does, a square one as the picture does. */
function upright(crop: Crop | null, aspect: number): boolean {
  const shape = shapeOf(crop, aspect)
  return square(shape) ? aspect < 1 : shape < 1
}

// The ratio chosen is the tool's, as the mask's brush size is: the panel chooses it, the frame on the picture holds it.
// Null until one is chosen, when a crop's own ratio is the one it holds (`heldRatio`).
let ratioName: string | null = null
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const setRatio = (name: string) => {
  ratioName = name
  for (const listener of listeners) listener()
}
const useRatio = (): string | null => useSyncExternalStore(subscribe, () => ratioName)

// The crop a drag has got to, whose size the panel tells meanwhile: null for the whole picture, undefined while none is
// dragged.
let draggedTo: Crop | null | undefined
const setDragged = (crop: Crop | null | undefined) => {
  draggedTo = crop
  for (const listener of listeners) listener()
}
export const useDraggedCrop = (): Crop | null | undefined => useSyncExternalStore(subscribe, () => draggedTo)

/** The ratio named `name` for a picture of `aspect` (width over height), turned for an `upright` crop; null for none. */
function ratioOf(name: string, aspect: number, upright: boolean): number | null {
  const found = RATIOS.find((r) => r.name === name)
  const ratio = found?.of(aspect) ?? null
  return ratio !== null && found?.turns && upright ? 1 / ratio : ratio
}

/**
 * The ratio, by name, that crop `crop` (the whole picture for none) of a picture `aspect` wide for each unit high is
 * held to: `chosen`, the tool's, while the crop has it; else the first the crop has, for a crop; else 自由. The panel
 * shows it and the frame holds it, so neither claims a ratio the stored crop does not have, as one chosen before the
 * picture it crops existed, or on another picture.
 */
function heldRatio(chosen: string | null, crop: Crop | null, aspect: number): string {
  const [shape, turned] = [shapeOf(crop, aspect), upright(crop, aspect)]
  const has = (name: string) => {
    const ratio = ratioOf(name, aspect, turned)
    return ratio === null || Math.abs(shape / ratio - 1) < RATIO_TOLERANCE
  }
  if (chosen !== null && has(chosen)) return chosen
  return (crop && RATIOS.find((r) => r.of(aspect) !== null && has(r.name))?.name) ?? FREE
}

/** Ratio `name` as it reads of something `upright`: 3:4 for 4:3. */
export const readRatio = (name: string, upright: boolean): string =>
  upright && RATIOS.some((r) => r.name === name && r.turns) ? name.split(':').reverse().join(':') : name

/**
 * The ratio crop `crop` cuts a picture of `size` to, turned as `turned`, as its tile reads; null for no crop and for no
 * such ratio.
 */
export function cropRatio(crop: Crop | null, size: { width: number; height: number }, turned: Turned): string | null {
  const [shown, { width, height }] = [turnCrop(crop, turned), turnSize(size, turned)]
  const name = heldRatio(null, shown, width / height)
  return name === FREE ? null : readRatio(name, upright(shown, width / height))
}

/** The first of the ratios, by name, for which `has` its value on a picture of `aspect`, turned for an `upright` one; else 自由. */
export const ratioThat = (has: (ratio: number) => boolean, aspect: number, upright: boolean): string =>
  RATIOS.find((r) => {
    const ratio = ratioOf(r.name, aspect, upright)
    return ratio !== null && has(ratio)
  })?.name ?? FREE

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
 * Crop `next` as a change to crop `from`: `from` itself when it keeps the same part, so nothing is saved, and null when it
 * keeps the whole picture, as no crop does.
 */
function settle(from: Crop | null, next: Crop): Crop | null {
  const same = (a: Crop, b: Crop) =>
    Math.abs(a.x - b.x) < EPSILON && Math.abs(a.y - b.y) < EPSILON && Math.abs(a.w - b.w) < EPSILON && Math.abs(a.h - b.h) < EPSILON
  const whole = (c: Crop | null) => c === null || same(c, WHOLE)
  if (whole(next)) return whole(from) ? from : null
  return from && same(from, next) ? from : next
}

/**
 * Crop `from` after a drag by `dx`, `dy` (shares of the picture's width and height) that began at `at` (shares, maybe
 * past the picture's edge) with `handle`, the frame inside (move) or the shade outside it (draw: a new crop from the
 * point pressed), as `settle` leaves it. A new crop is drawn only once the pointer has gone further than MIN across and
 * down inside the picture, so a click, a slip or a drag along one edge keeps the crop there was.
 */
export function draggedCrop(
  from: Crop | null,
  handle: Handle | 'move' | 'draw',
  at: { x: number; y: number },
  dx: number,
  dy: number,
  aspect: number,
  ratio: number | null,
): Crop | null {
  if (handle !== 'draw') return settle(from, dragCrop(from ?? WHOLE, handle, dx, dy, aspect, ratio))
  const start = { x: clamp(at.x, 0, 1), y: clamp(at.y, 0, 1), w: 0, h: 0 }
  // The way the pointer went inside the picture, so a press on its edge dragged outward draws nothing.
  const [across, down] = [clamp(at.x + dx, 0, 1) - start.x, clamp(at.y + dy, 0, 1) - start.y]
  if (Math.abs(across) <= MIN || Math.abs(down) <= MIN) return from
  // A new crop grows from the point pressed toward the pointer, as the corner that way.
  const toward = `${down < 0 ? 'n' : 's'}${across < 0 ? 'w' : 'e'}` as const
  return settle(from, dragCrop(start, toward, across, down, aspect, ratio))
}

/**
 * The largest crop of `ratio` (width over height, in pixels) in the whole of a picture `aspect` wide for each unit high,
 * centred on crop `c`'s middle (the picture's, for none) and kept inside the picture, as a change to `c` that `settle`
 * leaves. It is cut from the whole picture rather than from `c`, as ratio presets in image editors are, so trying one
 * ratio after another never shrinks the crop step by step, and the picture's own ratio gives the whole picture back.
 */
export function fitRatio(c: Crop | null, ratio: number, aspect: number): Crop | null {
  const { x, y, w, h } = c ?? WHOLE
  // In the units the ratio is in: the picture's height is 1, its width `aspect`.
  const width = Math.min(aspect, ratio)
  const [share, height] = [width / aspect, width / ratio]
  return settle(c, {
    x: clamp(x + w / 2 - share / 2, 0, 1 - share),
    y: clamp(y + h / 2 - height / 2, 0, 1 - height),
    w: share,
    h: height,
  })
}

/**
 * Where the pointer is on `picture`, in shares of its width and height. Measured anew at each move of a drag, as the
 * camera may still be bringing the picture to its place when the drag begins.
 */
export function shareAt(picture: HTMLElement, { clientX, clientY }: { clientX: number; clientY: number }): { x: number; y: number } {
  const box = picture.getBoundingClientRect()
  return { x: (clientX - box.left) / box.width, y: (clientY - box.top) / box.height }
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
  onCrop(crop: Crop | null): void
}) {
  const [crop, setCrop] = useState(value)
  useEffect(() => setCrop(value), [value])
  const [dragging, setDragging] = useState(false)
  useEffect(() => () => setDragged(undefined), [])
  const frame = useRef<HTMLDivElement>(null)
  const aspect = width / height
  const ratio = ratioOf(heldRatio(useRatio(), value, aspect), aspect, upright(value, aspect))
  const kept = crop ?? WHOLE
  const size = cropSize(crop, { width, height })

  /** A press on `handle`, the frame inside (move) or the shade outside it (a new crop from the point pressed). */
  const press = (handle: Handle | 'move' | 'draw') => (e: React.PointerEvent<HTMLElement>) => {
    const picture = frame.current
    if (e.button !== 0 || !picture) return
    e.stopPropagation()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const at = shareAt(picture, e)
    const from = crop
    let now = from
    setDragging(true)
    const move = (m: PointerEvent) => {
      const to = shareAt(picture, m)
      now = draggedCrop(from, handle, at, to.x - at.x, to.y - at.y, aspect, ratio)
      setCrop(now)
      setDragged(now)
    }
    const end = (keep: boolean) => () => {
      done()
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', cancel)
      setDragging(false)
      setDragged(undefined)
      // `draggedCrop` gives back `from` itself for a drag that changed nothing, so it adds no undo step.
      if (keep && now !== from) onCrop(now)
      else setCrop(value)
    }
    const up = end(true)
    const cancel = end(false)
    const done = underWay(cancel)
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
            {size.width}×{size.height}
          </span>
        )}
      </div>
    </div>
  )
}

/** A ratio's own shape on its tile, its long side 24 px. */
const shapeStyle = (ratio: number | null): CSSProperties =>
  ratio ? { width: Math.round(24 * Math.min(1, ratio)), height: Math.round(24 * Math.min(1, 1 / ratio)) } : { width: 24, height: 18 }

/**
 * The ratios as tiles, each with its shape, and 横竖对调 beside their name; `why` says why there is nothing to turn. On
 * something `upright` they read the other way round, 3:4 for 4:3; `aspect` is the picture's own, of 原比例.
 */
export function RatioField({
  name,
  aspect,
  upright,
  why,
  onPick,
  onTurn,
}: {
  name: string
  aspect: number
  upright: boolean
  why: string | undefined
  onPick(name: string, ratio: number | null): void
  onTurn(): void
}) {
  // 原比例 comes first, where one looks for the way back.
  const offered = [...RATIOS.slice(-1), ...RATIOS.slice(0, -1)]
  const turn = (
    <>
      <Orientation />
      横竖对调
    </>
  )
  return (
    <div className="field">
      <span className="step-field-head">
        <span className="label">比例</span>
        {why ? (
          <Unavailable look="link" reason="unsupported" why={why}>
            {turn}
          </Unavailable>
        ) : (
          <button className="link" onClick={onTurn}>
            {turn}
          </button>
        )}
      </span>
      <div className="ratios">
        <Choice
          label="比例"
          value={name}
          options={offered.map((r) => {
            const ratio = ratioOf(r.name, aspect, upright)
            return {
              value: r.name,
              label: (
                <>
                  <i className={ratio === null ? 'free' : undefined} style={shapeStyle(ratio)} />
                  {readRatio(r.name, upright)}
                </>
              ),
            }
          })}
          onChange={(chosen) => onPick(chosen, ratioOf(chosen, aspect, upright))}
        />
      </div>
    </div>
  )
}

/**
 * The ratios to hold a crop to, for a picture `input` pixels in size: choosing one other than 自由 makes the crop the
 * largest of it in the whole picture around the crop's middle (`fitRatio`), as one change; 横竖对调 makes the largest crop
 * of the crop's shape turned, which a square does not have. With no size known nothing can be cut to a ratio, so only
 * 自由 shows chosen.
 */
export function CropRatios({
  crop,
  input,
  onChange,
}: {
  crop: Crop | null
  input: { width: number; height: number } | null
  onChange(crop: Crop | null): void
}) {
  const aspect = input ? input.width / input.height : NaN
  const shape = shapeOf(crop, aspect)
  const cut = (ratio: number) => {
    const next = fitRatio(crop, ratio, aspect)
    if (next !== crop) onChange(next)
  }
  return (
    <RatioField
      name={heldRatio(useRatio(), crop, aspect)}
      aspect={aspect}
      upright={upright(crop, aspect)}
      why={!input ? '尺寸未知' : square(shape) ? '正方形不分横竖' : undefined}
      onPick={(chosen, ratio) => {
        setRatio(chosen)
        if (input && ratio !== null) cut(ratio)
      }}
      onTurn={() => cut(1 / shape)}
    />
  )
}
