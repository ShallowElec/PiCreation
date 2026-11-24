/**
 * The whole canvas, small, in the bottom-right corner: every picture and frame as a block, and the part in view as a
 * lighter area. A click or a drag on it moves the view there. It draws on a canvas element and redraws only when the
 * camera or the pictures change.
 */
import { useEffect, useRef } from 'react'
import { bounds } from './geometry'
import { toWorld, type Rect } from './camera'
import type { View } from './view'

const SIZE = { w: 200, h: 128 }
/** Starry's starlight (--sr-star) at the strengths the map uses; a 2D canvas takes rgb(), not the page's oklch(). */
const light = (alpha: number) => `rgba(250, 246, 236, ${alpha})`
/** Space around everything, as a share of its size, so the edges are not drawn against the map's own. */
const MARGIN = 0.08

interface Props {
  view: View
  pictures: Rect[]
  frames: Rect[]
  selected: Rect[]
}

export function Minimap({ view, pictures, frames, selected }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null)
  /** The world area the map shows, and its scale, as last drawn: what a click on the map is read against. */
  const shown = useRef<{ x: number; y: number; k: number } | null>(null)

  useEffect(() => {
    const el = canvas.current
    const context = el?.getContext('2d')
    if (!el || !context) return
    const ratio = devicePixelRatio
    el.width = SIZE.w * ratio
    el.height = SIZE.h * ratio
    let frame = 0
    const draw = () => {
      frame = 0
      const corner = toWorld(view.camera, { x: 0, y: 0 })
      const far = toWorld(view.camera, { x: view.viewport.w, y: view.viewport.h })
      const viewRect = { x: corner.x, y: corner.y, w: far.x - corner.x, h: far.y - corner.y }
      const all = bounds([...pictures, ...frames, viewRect])
      if (!all) return
      const k = Math.min(SIZE.w / (all.w * (1 + 2 * MARGIN)), SIZE.h / (all.h * (1 + 2 * MARGIN)))
      const x0 = all.x + all.w / 2 - SIZE.w / k / 2
      const y0 = all.y + all.h / 2 - SIZE.h / k / 2
      shown.current = { x: x0, y: y0, k }
      const place = (r: Rect) => [(r.x - x0) * k, (r.y - y0) * k, Math.max(1.5, r.w * k), Math.max(1.5, r.h * k)] as const
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      context.clearRect(0, 0, SIZE.w, SIZE.h)
      context.fillStyle = light(0.05)
      for (const r of frames) context.fillRect(...place(r))
      context.fillStyle = light(0.32)
      for (const r of pictures) context.fillRect(...place(r))
      context.fillStyle = light(0.85)
      for (const r of selected) context.fillRect(...place(r))
      context.fillStyle = light(0.1)
      context.fillRect(...place(viewRect))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(draw)
    }
    draw()
    const stop = view.subscribe(schedule)
    return () => {
      stop()
      cancelAnimationFrame(frame)
    }
  }, [view, pictures, frames, selected])

  /** Centres the view on the world point under the pointer. */
  const go = (e: React.PointerEvent, glide: boolean) => {
    const at = shown.current
    if (!at) return
    const box = e.currentTarget.getBoundingClientRect()
    const world = { x: at.x + (e.clientX - box.left) / at.k, y: at.y + (e.clientY - box.top) / at.k }
    const camera = { ...view.camera, x: view.viewport.w / 2 - world.x * view.camera.z, y: view.viewport.h / 2 - world.y * view.camera.z }
    if (glide) view.glide(camera, 240)
    else view.setCamera(camera)
  }

  return (
    <canvas
      ref={canvas}
      className="minimap"
      style={{ width: SIZE.w, height: SIZE.h }}
      aria-label="小地图：点一下或拖动，移到画布的那个位置"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId)
        go(e, true)
      }}
      onPointerMove={(e) => e.buttons === 1 && go(e, false)}
    />
  )
}
