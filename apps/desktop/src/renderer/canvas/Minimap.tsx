/**
 * The whole canvas, small, in the bottom-right corner over the zoom pill, which holds its toggle (ViewMenu.tsx); folded,
 * the map shrinks into a disc in its corner and unfolds out of it again. The lighter area is the window's
 * part of it, and the main control: dragging it pans, a click elsewhere glides there, a click on a picture goes to it
 * and makes it flash, an arrow on the rim goes to what lies far off that way, and the wheel zooms. Hovering does
 * nothing, so looking at the map never moves the canvas.
 *
 * It draws on stacked layers so that panning costs almost nothing: the pictures, frames and arrows are drawn only when
 * the layout changes (the model's version), pictures being made on a layer of their own that CSS makes breathe, and the
 * window's area is an element that only moves.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { duration } from '../motion'
import { useStore, type Store } from '../store'
import type { Point, Rect, Viewport } from './camera'
import {
  arrowAt,
  fromMap,
  hit,
  mapModel,
  mapShown,
  mapSize,
  outlierAt,
  scaleOf,
  sightFor,
  sightOf,
  toMap,
  viewOnMap,
  type MapFrame,
  type MapModel,
  type MapPicture,
} from './minimapModel'
import type { Navigation } from './navigation'
import { useView, type View } from './view'

/**
 * The map's distance from the window's right and bottom edges, as `.minimap` in shell.css places it: over the zoom
 * pill (ViewMenu.tsx), which holds its toggle.
 */
const EDGE = { right: 16, bottom: 60 }
/** The side of the disc the map unfolds from and folds back into, and the map's corner radius, as shell.css rounds it. */
const BUTTON = 34
const RADIUS = 14
/** As the cards that unfold out of their buttons. */
const UNFOLD = { duration: 300, easing: 'cubic-bezier(.22,.8,.24,1)' }
/** How far, in map px, the pointer may move and still click rather than drag; and how near a block a click hits it. */
const CLICK_SLOP = 3
/** The smallest block side, in map px, so a picture is never too small to see or to click. */
const MIN_BLOCK = 2
/** How much of the window one arrow key pans. */
const KEY_PAN = 0.1

interface Props {
  store: Store
  view: View
  navigation: Navigation
  pictures: MapPicture[]
  frames: MapFrame[]
}

export function Minimap({ store, view, navigation, pictures, frames }: Props) {
  const setting = useStore(store, (s) => s.preferences.minimap)
  const viewport = useView(view, (v) => v.viewport)
  const shown = mapShown(setting, { pictures, frames }, viewport)
  const size = mapSize(viewport)
  // A map there from the start just appears; one opened or closed later moves, and stays on screen until it has folded.
  const [was, setWas] = useState(shown)
  const [motion, setMotion] = useState<Motion>(null)
  if (was !== shown) {
    setWas(shown)
    setMotion(shown ? 'unfold' : 'fold')
  }
  const folded = useCallback(() => setMotion(null), [])
  const open = shown || motion === 'fold'

  // The corner it takes, so a bar brought into sight stops above it.
  useLayoutEffect(() => {
    // The zoom pill under the map is about as wide as the map, and stays when the map folds.
    view.insets.bottomRight = { w: EDGE.right + size.w, h: EDGE.bottom + (shown ? size.h : 0) }
    return () => {
      view.insets.bottomRight = { w: 0, h: 0 }
    }
  }, [view, shown, size.w, size.h])

  return (
    <div className={`minimap${open ? ' open' : ''}`}>
      {open && (
        <MapView view={view} navigation={navigation} pictures={pictures} frames={frames} size={size} motion={motion} onFolded={folded} />
      )}
    </div>
  )
}

/** Which way the map is moving, or null when it is still. */
type Motion = 'unfold' | 'fold' | null

type Press = { kind: 'view'; grab: Point } | { kind: 'press'; start: Point }

interface MapViewProps extends Omit<Props, 'store'> {
  size: Viewport
  motion: Motion
  onFolded: () => void
}

function MapView({ view, navigation, pictures, frames, size, motion, onFolded }: MapViewProps) {
  const viewport = useView(view, (v) => v.viewport)
  const own = useMemo(() => mapModel({ pictures, frames, viewport }), [pictures, frames, viewport])
  // What the map takes in besides the work, so the window's area is always on it (`sightFor`).
  const [sight, setSight] = useState<Rect | null>(null)
  const model = useMemo(() => (sight ? mapModel({ pictures, frames, viewport, sight }) : own), [own, sight, pictures, frames, viewport])
  const still = useRef<HTMLCanvasElement>(null)
  const running = useRef<HTMLCanvasElement>(null)
  const area = useRef<HTMLDivElement>(null)
  const map = useRef<HTMLDivElement>(null)
  const drawn = useRef<number | null>(null)
  const press = useRef<Press | null>(null)
  const latest = useRef(model)
  latest.current = model
  const unfolding = useRef<Animation | null>(null)

  // One clip from the button's disc to the whole map: folding plays it backwards from wherever it is, so turning back
  // halfway never jumps.
  useLayoutEffect(() => {
    const el = map.current
    if (!el || !motion) return
    const fold = motion === 'fold'
    let a = unfolding.current
    if (!a) {
      const disc = `inset(${size.h - BUTTON}px 0 0 ${size.w - BUTTON}px round ${BUTTON / 2}px)`
      a = unfolding.current = el.animate([{ clipPath: disc }, { clipPath: `inset(0 round ${RADIUS}px)` }], {
        ...UNFOLD,
        duration: duration('unfold', UNFOLD.duration),
        // Held as the disc once folded, until the map is gone; dropped once open, since a clip would cut off the shadow.
        fill: 'backwards',
      })
      if (fold) a.reverse()
    } else if (a.playbackRate < 0 !== fold) a.reverse()
    a.onfinish = fold ? onFolded : null
  }, [motion, size, onFolded])

  useLayoutEffect(() => {
    if (drawn.current === model.version || !still.current || !running.current) return
    drawn.current = model.version
    paint(model, size, still.current, running.current)
  }, [model, size])

  // The map grows to take in the window's area when the camera leaves it, and shrinks back once the camera is back over
  // the work; never under a press on it, which would move what the pointer holds.
  const follow = useCallback(() => {
    if (press.current) return
    const seen = sightOf(view.camera, view.viewport)
    setSight((was) => sightFor(seen, own.bounds, was, model.bounds))
  }, [view, own, model])

  // The window's area follows the camera, once a frame at most.
  useEffect(() => {
    const el = area.current
    if (!el) return
    let frame = 0
    const place = () => {
      frame = 0
      follow()
      const r = clampTo(viewOnMap(model, size, view.camera, view.viewport), size)
      el.style.transform = `translate(${r.x}px, ${r.y}px)`
      el.style.width = `${r.w}px`
      el.style.height = `${r.h}px`
    }
    place()
    const stop = view.subscribe(() => {
      if (!frame) frame = requestAnimationFrame(place)
    })
    return () => {
      stop()
      cancelAnimationFrame(frame)
    }
  }, [view, model, size, follow])

  // By hand, as the canvas's own wheel listener is: React's is passive, and this one must keep the wheel from the canvas.
  useEffect(() => {
    const el = map.current
    if (!el) return
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const dy = Math.max(-100, Math.min(100, e.deltaY * (e.deltaMode === 1 ? 33 : 1)))
      view.zoomSmoothly(1.2 ** (-dy / 100), { x: view.viewport.w / 2, y: view.viewport.h / 2 })
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [view])

  const local = (e: ReactPointerEvent): Point => {
    const box = e.currentTarget.getBoundingClientRect()
    return { x: e.clientX - box.left, y: e.clientY - box.top }
  }
  /** Moves the camera so the window's area has its top left corner at map point `p`. */
  const moveTo = (p: Point) => {
    const world = fromMap(latest.current, size, p)
    view.setCamera({ ...view.camera, x: -world.x * view.camera.z, y: -world.y * view.camera.z })
  }
  // From where a glide under way is heading, not from where it has got to: a zoom step's glide keeps its zoom, and a
  // second arrow press within a pan's glide moves a whole step further.
  const glideTo = (world: Point) => {
    const { z } = view.heading
    view.glide({ x: view.viewport.w / 2 - world.x * z, y: view.viewport.h / 2 - world.y * z, z })
  }
  const click = (p: Point) => {
    const m = latest.current
    const arrow = outlierAt(m, size, p)
    if (arrow) return navigation.goTo(arrow.target)
    const world = fromMap(m, size, p)
    const found = hit(m, world, CLICK_SLOP / scaleOf(m, size))
    if (found) navigation.goTo(found.rect, { pulse: found.id })
    else glideTo(world)
  }

  return (
    <div
      ref={map}
      className="minimap-map"
      style={{ width: size.w, height: size.h }}
      tabIndex={0}
      role="application"
      aria-label="小地图"
      aria-description="拖动视口框平移，点击跳转，方向键平移，回车回到中间"
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        const p = local(e)
        const r = viewOnMap(model, size, view.camera, view.viewport)
        press.current = within(clampTo(r, size), p) ? { kind: 'view', grab: { x: p.x - r.x, y: p.y - r.y } } : { kind: 'press', start: p }
      }}
      onPointerMove={(e) => {
        const now = press.current
        if (!now) return
        const p = local(e)
        if (now.kind === 'press') {
          if (Math.hypot(p.x - now.start.x, p.y - now.start.y) < CLICK_SLOP) return
          // A drag that starts off the window's area takes the area along by its middle.
          const r = viewOnMap(model, size, view.camera, view.viewport)
          press.current = { kind: 'view', grab: { x: r.w / 2, y: r.h / 2 } }
        }
        const grab = (press.current as Extract<Press, { kind: 'view' }>).grab
        moveTo({ x: p.x - grab.x, y: p.y - grab.y })
      }}
      onPointerUp={(e) => {
        if (press.current?.kind === 'press') click(local(e))
        press.current = null
        follow()
      }}
      onPointerCancel={() => {
        press.current = null
        follow()
      }}
      onKeyDown={(e) => {
        if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
        const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]
        if (step) {
          const [dx = 0, dy = 0] = step
          const from = view.heading
          view.glide({ ...from, x: from.x - dx * KEY_PAN * view.viewport.w, y: from.y - dy * KEY_PAN * view.viewport.h }, 160)
        } else if (e.key === 'Enter') glideTo({ x: model.bounds.x + model.bounds.w / 2, y: model.bounds.y + model.bounds.h / 2 })
        else return
        // The canvas's keys would act on the selection too: Enter opens it.
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <canvas ref={still} />
      <canvas ref={running} className="running" />
      <div ref={area} className="minimap-view" />
    </div>
  )
}

const within = (r: Rect, p: Point) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h

/** The smallest visible size, in map px, of the window's area when it lies off the map: a mark on the rim. */
const MIN_AREA = 6

/** `r` cut to a map of `size`, keeping at least a mark on the rim when it lies outside. */
function clampTo(r: Rect, size: Viewport): Rect {
  const x0 = Math.min(Math.max(r.x, 0), size.w - MIN_AREA)
  const y0 = Math.min(Math.max(r.y, 0), size.h - MIN_AREA)
  const x1 = Math.max(Math.min(r.x + r.w, size.w), x0 + MIN_AREA)
  const y1 = Math.max(Math.min(r.y + r.h, size.h), y0 + MIN_AREA)
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/**
 * A starry token as a canvas takes it: the computed value if the canvas understands its notation (oklch() is newer than
 * some canvases), else `fallback`, the same colour in rgb.
 */
function token(probe: CanvasRenderingContext2D, style: CSSStyleDeclaration, name: string, fallback: string): string {
  probe.fillStyle = fallback
  const value = style.getPropertyValue(name).trim()
  if (value) probe.fillStyle = value
  return String(probe.fillStyle)
}

/** Draws the static layers: frames, blocks and rim arrows on `still`, the pictures being made on `running`. */
function paint(model: MapModel, size: Viewport, still: HTMLCanvasElement, running: HTMLCanvasElement) {
  const ratio = devicePixelRatio
  const layers = [still, running].map((el) => {
    el.width = Math.round(size.w * ratio)
    el.height = Math.round(size.h * ratio)
    el.style.width = `${size.w}px`
    el.style.height = `${size.h}px`
    const c = el.getContext('2d')
    if (!c) throw new Error('the minimap has no 2D context')
    c.setTransform(ratio, 0, 0, ratio, 0, 0)
    return c
  })
  const [c, busy] = layers as [CanvasRenderingContext2D, CanvasRenderingContext2D]
  const style = getComputedStyle(document.documentElement)
  const star = token(c, style, '--sr-star', 'rgb(251, 246, 236)')
  const err = token(c, style, '--sr-err', 'rgb(222, 168, 163)')
  const liked = token(c, style, '--liked', 'rgb(255, 144, 149)')
  const font = `10px ${getComputedStyle(document.body).fontFamily}`
  const k = scaleOf(model, size)

  c.lineWidth = 1
  c.strokeStyle = star
  c.fillStyle = star
  c.font = font
  for (const f of model.frames) {
    const at = toMap(model, size, f.box)
    const [w, h] = [f.box.w * k, f.box.h * k]
    c.globalAlpha = 0.28
    c.strokeRect(Math.round(at.x) + 0.5, Math.round(at.y) + 0.5, Math.max(1, Math.round(w) - 1), Math.max(1, Math.round(h) - 1))
    if (h >= 16 && c.measureText(f.name).width <= w - 6) {
      c.globalAlpha = 0.6
      c.fillText(f.name, at.x + 3, at.y + 11)
    }
  }

  for (const b of model.blocks) {
    const [w, h] = [b.rect.w * k, b.rect.h * k]
    // Blocks keep the picture's shape at the smallest size too.
    const grow = Math.max(1, MIN_BLOCK / Math.max(1e-9, Math.min(w, h)))
    const mid = toMap(model, size, { x: b.rect.x + b.rect.w / 2, y: b.rect.y + b.rect.h / 2 })
    const target = b.state === 'running' ? busy : c
    const [fill, alpha] =
      b.state === 'failed'
        ? [err, 1]
        : b.state === 'running' || b.state === 'selected'
          ? [star, 0.92]
          : b.liked
            ? [liked, 0.9]
            : [star, 0.32]
    target.fillStyle = fill
    target.globalAlpha = alpha
    target.fillRect(mid.x - (w * grow) / 2, mid.y - (h * grow) / 2, w * grow, h * grow)
  }

  c.globalAlpha = 0.85
  c.fillStyle = star
  c.textAlign = 'center'
  c.textBaseline = 'middle'
  for (const o of model.outliers) {
    const at = arrowAt(o.angle, size)
    c.save()
    c.translate(at.x, at.y)
    c.rotate(o.angle)
    c.beginPath()
    c.moveTo(5, 0)
    c.lineTo(-3, -4)
    c.lineTo(-3, 4)
    c.closePath()
    c.fill()
    c.restore()
    // The count sits on the inner side of its arrow.
    c.fillText(String(o.count), at.x - Math.cos(o.angle) * 12, at.y - Math.sin(o.angle) * 10)
  }
}
