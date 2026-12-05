/**
 * The quiet ground of the 2D canvas: a dot grid fixed to the world and the wires over it, drawn on one canvas the size of
 * the window. Each move of the camera repaints it with a single pattern fill and the wires in view, outside React, so a
 * pan or a zoom costs no render, however many dots show.
 */
import { useLayoutEffect, useRef } from 'react'
import { useStore, type Store } from '../store'
import type { Camera, Viewport } from './camera'
import type { View } from './view'
import type { Wires, WireTokens } from './wires'

/** World px from one dot to the next. */
const PITCH = 20
/** Below this zoom the dots stand twice as far apart, so they never crowd closer than 10 px on screen. */
const SPARSER_BELOW = 0.5
/** Below this zoom there are no dots: a board seen from afar is its pictures. */
const NONE_BELOW = 0.25
/** A dot's radius, in screen px at every zoom. */
const RADIUS = 0.75

/** Where the dots are on screen: how far apart, and the offset of the first from the top-left corner; null for none. */
export function dotGrid(camera: Camera): { pitch: number; x: number; y: number } | null {
  if (camera.z < NONE_BELOW) return null
  const pitch = (camera.z < SPARSER_BELOW ? 2 * PITCH : PITCH) * camera.z
  const first = (offset: number) => ((offset % pitch) + pitch) % pitch
  return { pitch, x: first(camera.x), y: first(camera.y) }
}

/**
 * What paints the grid and `wires` on `canvas` for a camera and window size, doing nothing when neither they nor the
 * wires changed since the last.
 */
function painter(canvas: HTMLCanvasElement, wires: Wires): (camera: Camera, viewport: Viewport) => void {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('the ground canvas has no 2D context')
  const tile = document.createElement('canvas')
  const token = (name: string) => getComputedStyle(canvas).getPropertyValue(name).trim()
  let tokens: WireTokens | null = null
  let pattern: CanvasPattern | null = null
  let tiled = ''
  let painted = ''
  const dots = (grid: { pitch: number; x: number; y: number }, w: number, h: number, ratio: number) => {
    // A pattern repeats whole pixels: the tile is the pitch rounded, and the fill scales it to the exact pitch, so no dot
    // drifts off its world point however far the grid reaches. A dot's size changes by at most a twentieth for it.
    const size = Math.max(1, Math.round(grid.pitch * ratio))
    // The dot sits in the middle of a pixel of its tile, and lands half a pixel past its world point, so at rest it
    // covers whole pixels in the full colour instead of smearing dimly over four.
    const centre = Math.floor(size / 2) + 0.5
    if (`${size} ${ratio}` !== tiled) {
      tiled = `${size} ${ratio}`
      tile.width = size
      tile.height = size
      const dot = tile.getContext('2d')
      if (!dot) throw new Error('the ground tile has no 2D context')
      dot.fillStyle = token('--sr-dot')
      dot.beginPath()
      dot.arc(centre, centre, RADIUS * ratio, 0, 2 * Math.PI)
      dot.fill()
      pattern = ctx.createPattern(tile, 'repeat')
    }
    if (!pattern) return
    const k = (grid.pitch * ratio) / size
    ctx.setTransform(k, 0, 0, k, grid.x * ratio + 0.5 - centre * k, grid.y * ratio + 0.5 - centre * k)
    ctx.fillStyle = pattern
    ctx.fillRect(-size, -size, w / k + 2 * size, h / k + 2 * size)
  }
  return (camera, viewport) => {
    const ratio = devicePixelRatio
    const now = `${camera.x} ${camera.y} ${camera.z} ${viewport.w} ${viewport.h} ${ratio} ${wires.version}`
    if (now === painted) return
    painted = now
    const w = Math.round(viewport.w * ratio)
    const h = Math.round(viewport.h * ratio)
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, w, h)
    tokens ??= { lit: token('--sr-line-lit'), rest: token('--sr-line-rest'), free: token('--sr-t3') }
    const grid = dotGrid(camera)
    if (grid) dots(grid, w, h, ratio)
    wires.paint(ctx, camera, ratio, tokens)
  }
}

/**
 * The ground behind the world while the 2D canvas is on, with `wires` on it; nothing otherwise, which leaves the old
 * canvas on its sky and its own lines.
 */
export function Ground({ store, view, wires }: { store: Store; view: View; wires: Wires }) {
  const on = useStore(store, (s) => s.preferences.canvas2d)
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const paint = painter(canvas, wires)
    const draw = () => paint(view.camera, view.viewport)
    // While a wire flows into a running card the wires change every frame; each paint asks for the next until none does.
    let frame = 0
    const flow = () => {
      if (frame || !wires.flows()) return
      frame = requestAnimationFrame(() => {
        frame = 0
        wires.changed()
      })
    }
    draw()
    flow()
    const off = [view.subscribe(draw), wires.subscribe(draw), wires.subscribe(flow)]
    return () => {
      off.forEach((stop) => stop())
      if (frame) cancelAnimationFrame(frame)
    }
  }, [on, view, wires])
  return on ? <canvas ref={ref} className="ground" aria-hidden="true" /> : null
}
