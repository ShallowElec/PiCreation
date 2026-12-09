/**
 * A close look into a picture shown whole in a frame of its own shape, as comparing and reviewing give one: the wheel
 * zooms about the pointer, a drag pans, a double-click shows it whole again. The picture always covers its frame, so no
 * zoom or pan shows empty space beside it.
 */
import type { PointerEvent, WheelEvent } from 'react'

/** A scale, and the point of the picture at the frame's middle, as shares of the picture's width and height. */
export interface Look {
  scale: number
  cx: number
  cy: number
}

export const WHOLE: Look = { scale: 1, cx: 0.5, cy: 0.5 }
const MAX_SCALE = 12

/** At `scale` the frame shows 1 / scale of the picture, so its middle stays half that from each edge. */
const within = (c: number, scale: number) => Math.min(1 - 0.5 / scale, Math.max(0.5 / scale, c))

function clamped({ scale, cx, cy }: Look): Look {
  const s = Math.min(MAX_SCALE, Math.max(1, scale))
  return { scale: s, cx: within(cx, s), cy: within(cy, s) }
}

/** `look` zoomed in (`deltaY` < 0) or out about point (`fx`, `fy`) of the frame, as shares of it, which stays put. */
export function zoomAt(look: Look, deltaY: number, fx: number, fy: number): Look {
  const scale = Math.min(MAX_SCALE, Math.max(1, look.scale * Math.exp(-deltaY * 0.0015)))
  const px = look.cx + (fx - 0.5) / look.scale
  const py = look.cy + (fy - 0.5) / look.scale
  return clamped({ scale, cx: px - (fx - 0.5) / scale, cy: py - (fy - 0.5) / scale })
}

/** `look` with the picture dragged by (`dx`, `dy`), as shares of the frame. */
export const panBy = (look: Look, dx: number, dy: number): Look =>
  clamped({ ...look, cx: look.cx - dx / look.scale, cy: look.cy - dy / look.scale })

/** Where the picture lies in a frame `w` by `h` at `look`, in the frame's pixels. */
export function placed(look: Look, w: number, h: number) {
  return { x: (0.5 - look.cx * look.scale) * w, y: (0.5 - look.cy * look.scale) * h, w: w * look.scale, h: h * look.scale }
}

/** The CSS transform that puts the picture, laid out to fill its frame `w` by `h` from its top left, where `look` has it. */
export function lookTransform(look: Look, w: number, h: number): string {
  const at = placed(look, w, h)
  return `translate(${at.x}px, ${at.y}px) scale(${look.scale})`
}

/** The wheel, drag and double-click of a frame, changing the look through `change`. */
export function lookGestures(change: (to: (l: Look) => Look) => void) {
  return {
    onWheel(e: WheelEvent<HTMLElement>) {
      const box = e.currentTarget.getBoundingClientRect()
      const [fx, fy] = [(e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height]
      change((l) => zoomAt(l, e.deltaY, fx, fy))
    },
    onPointerDown(e: PointerEvent<HTMLElement>) {
      if (e.button > 2) return
      const el = e.currentTarget
      el.setPointerCapture(e.pointerId)
      const box = el.getBoundingClientRect()
      let last = { x: e.clientX, y: e.clientY }
      const move = (m: globalThis.PointerEvent) => {
        const [dx, dy] = [(m.clientX - last.x) / box.width, (m.clientY - last.y) / box.height]
        last = { x: m.clientX, y: m.clientY }
        change((l) => panBy(l, dx, dy))
      }
      const up = () => {
        el.removeEventListener('pointermove', move)
        el.removeEventListener('pointerup', up)
      }
      el.addEventListener('pointermove', move)
      el.addEventListener('pointerup', up)
    },
    onDoubleClick() {
      change(() => WHOLE)
    },
  }
}
