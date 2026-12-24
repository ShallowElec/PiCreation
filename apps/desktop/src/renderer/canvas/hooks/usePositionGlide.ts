import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, type RefObject } from 'react'
import { duration } from '../../motion'
import { sparkleTrail } from '../../sparkle'
import { toScreen, type Point, type Rect } from '../camera'
import type { View } from '../view'

/** What of a gesture moves things: a drag moves `ids` by `delta`, resizing a frame gives `id` its `size`. */
type Moving =
  | { kind: 'move'; ids: string[]; delta: Point }
  | { kind: 'resize'; id: string; size: { w: number; h: number } }
  | { kind: 'pan' | 'marquee' | 'link' | 'pinch' }

/** Where the document has each picture, frame and card. */
interface Boxes {
  byId: ReadonlyMap<string, { rect: Rect }>
  frameById: ReadonlyMap<string, { box: Rect }>
  cardById: ReadonlyMap<string, { rect: Rect }>
}

export interface PositionGlide {
  /** Where `id` is drawn now, or null when it is gone. */
  rectOf(id: string): Rect | null
  /**
   * Where React draws `id`: where the document has it, at the size a frame being resized has. The glide shifts what is
   * drawn there to where `rectOf` has it, outside React.
   */
  restOf(id: string): Rect | null
  /** Draws `ids` from where they are, so they follow the drag that has just begun. */
  lift(ids: Iterable<string>): void
  /** Keeps `id` where a drag left it, at `at`, until the document has it there too. */
  leave(id: string, at: Point): void
  /** The ids drawn away from where the document has them: dragged, just dropped, or gliding. */
  away(): string[]
}

/** What the glide moves in the world: a picture, card or frame. */
const PLACED = '[data-node], [data-frame]'

const shift = (by: Point | undefined) => (by && (by.x || by.y) ? `${by.x}px ${by.y}px` : '')

/**
 * Where things are drawn while they move. Nothing jumps: a dragged picture eases onto the line it snaps to, and one the
 * document moves (lined up, spread out, undone) glides from where it was. As they move they shed a little starlight.
 *
 * React draws everything where the document has it (`restOf`). Each frame of a glide moves what is away from there by
 * setting its CSS `translate`, which React never sets, and takes it back once it arrives: rendering the canvas every
 * frame of a drag cost more than the frame has. What draws the wires to it, outside the world, hears of each such frame
 * through `moved`. The picture `edited` on its page does not glide: the camera keeps it where it shows (`useEditMode`).
 */
export function usePositionGlide(
  view: View,
  gestureRef: RefObject<Moving | null>,
  boxes: Boxes,
  world: RefObject<HTMLElement | null>,
  moved?: () => void,
  edited: string | null = null,
): PositionGlide {
  const { byId, frameById, cardById } = boxes
  /** Where a drag just left each picture and frame while the document catches up. */
  const pending = useRef(new Map<string, Point>())
  const restOf = useCallback(
    (id: string): Rect | null => {
      const base = byId.get(id)?.rect ?? frameById.get(id)?.box ?? cardById.get(id)?.rect
      if (!base) return null
      const g = gestureRef.current
      return g?.kind === 'resize' && g.id === id ? { ...base, ...g.size } : base
    },
    [byId, frameById, cardById, gestureRef],
  )
  /** Where each picture and frame should be now: where React has it, moved by a drag under way or left by one. */
  const targetOf = useCallback(
    (id: string): Rect | null => {
      const rest = restOf(id)
      if (!rest) return null
      const g = gestureRef.current
      if (g?.kind === 'move' && g.ids.includes(id)) return { ...rest, x: rest.x + g.delta.x, y: rest.y + g.delta.y }
      const left = pending.current.get(id)
      return left ? { ...rest, ...left } : rest
    },
    [restOf, gestureRef],
  )

  // Each entry is a drawn top-left on its way to its target; it goes once it arrives.
  const shown = useRef(new Map<string, Point>())
  const rectOf = useCallback(
    (id: string): Rect | null => {
      const target = targetOf(id)
      const at = shown.current.get(id)
      return target && at ? { ...target, x: at.x, y: at.y } : target
    },
    [targetOf],
  )
  // A glide's frames outlive the render that started it; they read where the document has things as of the last one.
  const latest = useRef({ targetOf, restOf, rectOf })
  useLayoutEffect(() => {
    latest.current = { targetOf, restOf, rectOf }
  }, [targetOf, restOf, rectOf])

  /** The ids drawn shifted by the last paint, to be put back once they are not. */
  const shifted = useRef(new Set<string>())
  const paint = useCallback(() => {
    const { rectOf, restOf } = latest.current
    const by = new Map<string, Point>()
    for (const id of new Set([...shown.current.keys(), ...pending.current.keys()])) {
      const at = rectOf(id)
      const rest = restOf(id)
      if (at && rest && (at.x !== rest.x || at.y !== rest.y)) by.set(id, { x: at.x - rest.x, y: at.y - rest.y })
    }
    const touched = new Set([...shifted.current, ...by.keys()])
    shifted.current = new Set(by.keys())
    if (touched.size) moved?.()
    const root = world.current
    if (!root || !touched.size) return
    for (const el of root.querySelectorAll<HTMLElement>(PLACED)) {
      const id = el.dataset.node ?? el.dataset.frame
      if (id !== undefined && touched.has(id)) el.style.translate = shift(by.get(id))
    }
  }, [world, moved])

  const gliding = useRef(0)
  const glide = useCallback(() => {
    if (gliding.current) return
    let last = performance.now()
    const step = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      const g = gestureRef.current
      const z = view.camera.z
      for (const [id, at] of shown.current) {
        const target = latest.current.targetOf(id)
        const dragged = g?.kind === 'move' && g.ids.includes(id)
        if (!target) {
          shown.current.delete(id)
          continue
        }
        // Tight behind the pointer while dragged, softer when the document moved it.
        const k = 1 - Math.exp(-dt / (dragged ? 0.045 : duration('glide', 0.11) || 1e-3))
        const next = { x: at.x + (target.x - at.x) * k, y: at.y + (target.y - at.y) * k }
        if (Math.hypot(target.x - next.x, target.y - next.y) * z < 0.3) {
          if (dragged) shown.current.set(id, { x: target.x, y: target.y })
          else shown.current.delete(id)
        } else shown.current.set(id, next)
        const vx = ((next.x - at.x) * z) / Math.max(dt, 1e-3)
        const vy = ((next.y - at.y) * z) / Math.max(dt, 1e-3)
        const corner = toScreen(view.camera, next)
        sparkleTrail({ x: corner.x, y: corner.y, w: target.w * z, h: target.h * z }, vx, vy, dt)
      }
      paint()
      const moving = gestureRef.current?.kind === 'move'
      gliding.current = shown.current.size || moving ? requestAnimationFrame(step) : 0
    }
    gliding.current = requestAnimationFrame(step)
  }, [view, gestureRef, paint])
  useEffect(() => () => cancelAnimationFrame(gliding.current), [])

  // A picture or frame the document moved, other than by the drag that just ended, glides there from where it was. The
  // drag's own positions are dropped with the first change the document makes after it (its move, or whatever came
  // instead when the move was refused).
  const drawnBefore = useRef(new Map<string, Point>())
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  useLayoutEffect(() => {
    const before = drawnBefore.current
    const now = new Map<string, Point>()
    const all: [string, Rect][] = [
      ...[...byId].map(([id, i]): [string, Rect] => [id, i.rect]),
      ...[...frameById].map(([id, f]): [string, Rect] => [id, f.box]),
      ...[...cardById].map(([id, c]): [string, Rect] => [id, c.rect]),
    ]
    if (edited !== null) shown.current.delete(edited)
    let started = false
    for (const [id, rect] of all) {
      now.set(id, { x: rect.x, y: rect.y })
      const was = before.get(id)
      if (id === edited || !was || (was.x === rect.x && was.y === rect.y) || pending.current.has(id) || shown.current.has(id)) continue
      shown.current.set(id, was)
      started = true
    }
    pending.current.clear()
    drawnBefore.current = now
    // What glides already was drawn as `away` by this render, and its frames go on to where it is due now. Another render
    // for it would never end where each lays the pictures out anew.
    if (!started) return
    // Rendered again before the browser paints, so what glides out of view is still drawn (`away`) on its way.
    redraw()
    glide()
  }, [byId, frameById, cardById, glide, edited])
  // After every render: what React has just drawn where the document has it is shifted to where it is drawn now, before
  // the browser paints it.
  useLayoutEffect(paint)

  const lift = useCallback(
    (ids: Iterable<string>) => {
      for (const id of ids) {
        const r = targetOf(id)
        if (r) shown.current.set(id, { x: r.x, y: r.y })
      }
      glide()
    },
    [targetOf, glide],
  )
  const leave = useCallback((id: string, at: Point) => void pending.current.set(id, at), [])
  const away = useCallback(() => [...shown.current.keys(), ...pending.current.keys()], [])

  return { rectOf, restOf, lift, leave, away }
}
