/**
 * One full-window layer of specks above everything, for the moments that matter: a notification
 * arriving or leaving, a card appearing on or leaving the board. Created on first use.
 */
import { StarField, type Rect } from './field'

let field: StarField | null = null

function layer(): StarField | null {
  if (typeof document === 'undefined') return null
  if (field) return field
  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-hidden', 'true')
  canvas.dataset.starryFx = ''
  Object.assign(canvas.style, {
    position: 'fixed',
    inset: '0',
    width: '100vw',
    height: '100vh',
    pointerEvents: 'none',
    zIndex: '2147483000',
  })
  document.body.appendChild(canvas)
  field = new StarField(canvas, { density: 0, grain: 0 })
  return field
}

const box = (target: Element | Rect): Rect | null => {
  const f = layer()
  if (!f) return null
  return target instanceof Element ? f.local(target) : target
}

export const fx = {
  /** Specks gather into the element's box; call just before it appears. */
  condense(target: Element | Rect, count?: number): void {
    const r = box(target)
    if (r && r.w > 0 && r.h > 0) layer()?.condense(r, count)
  },
  /** The element's box breaks into specks; call as it leaves. */
  dissolve(target: Element | Rect, count?: number): void {
    const r = box(target)
    if (r && r.w > 0 && r.h > 0) layer()?.dissolve(r, count)
  },
  field(): StarField | null {
    return layer()
  },
}
