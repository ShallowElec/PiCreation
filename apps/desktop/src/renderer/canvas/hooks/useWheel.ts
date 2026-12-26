import { useEffect, type RefObject } from 'react'
import type { Store } from '../../store'
import { zoomAt, type Point } from '../camera'
import type { View } from '../view'

/** Wheel travel, in pixels, that moves the camera one layer along an open picture's stack. */
const LAYER_STEP = 90
/** How long, in ms, the wheel rests after moving a layer. */
const LAYER_REST = 320
/** A pause, in ms, after which the next wheel event starts a new gesture. */
const WHEEL_GAP = 250

/** The panels over the canvas that the wheel scrolls, leaving the canvas where it is. */
export const OWN_WHEEL = '.flyout, .menu, .inspector, .side-panel, .states, .add-panel, .context-menu'

/**
 * Whether a wheel gesture whose first event is `e` comes from a mouse wheel rather than a trackpad. Both send the same
 * events: a mouse notch is whole lines or a big vertical step, a trackpad starts with small ones.
 */
export const isMouseWheel = (e: Pick<WheelEvent, 'deltaMode' | 'deltaX' | 'deltaY'>) =>
  e.deltaMode !== 0 || (e.deltaX === 0 && Math.abs(e.deltaY) >= 50)

interface Wheel {
  view: View
  store: Store
  rootRef: RefObject<HTMLDivElement | null>
  /** Steps through the open picture's focus view, one card back (1) or forward (-1). */
  focusStep(by: -1 | 1): void
  local(e: { clientX: number; clientY: number }): Point
}

/** Wheel and trackpad. Registered by hand because React's wheel listener is passive and cannot stop the page zooming. */
export function useWheel({ view, store, rootRef, focusStep, local }: Wheel): void {
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    let travel = 0
    let resting = 0
    let last = -Infinity
    let mouse = false
    /** This gesture was a pinch that left a focus view. */
    let pulled = false
    const wheel = (e: WheelEvent) => {
      // Each gesture is judged by its first event.
      if (e.timeStamp - last > WHEEL_GAP) {
        mouse = isMouseWheel(e)
        pulled = false
      }
      last = e.timeStamp
      if (e.target instanceof Element && e.target.closest(OWN_WHEEL)) return
      // Scroll long words or the short window's whole editor. A pinch still zooms the canvas, and crossing a
      // field that already shows everything must not interrupt a pan.
      if (e.target instanceof Element && !e.ctrlKey && !e.metaKey) {
        const panel = e.target.closest('.starters, .card2d-body[data-prompt="docked"]')
        if (panel && panel.scrollHeight > panel.clientHeight) return
        const words = e.target.closest(
          '.start-words, .card2d-line .card2d-field, .card2d.text.selected .card2d-words > *, .prompt-full-preview, .said-text',
        )
        if (words && words.scrollHeight > words.clientHeight) return
      }
      // Comparing zooms the compared pictures, and reviewing covers the canvas: either way the canvas behind stays where it was.
      if (e.target instanceof Element && e.target.closest('.compare, .review')) {
        e.preventDefault()
        return
      }
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 16 : 1
      const zoom = e.ctrlKey || e.metaKey
      if (view.open) {
        // In focus the wheel travels through the cards, and pinching out leaves it.
        if (zoom) {
          if (e.deltaY > 0) {
            view.closeDepth()
            pulled = true
          }
          return
        }
        // One card per flick: a card takes a moment to change places, and a trackpad keeps sending after the fingers lift.
        if (e.timeStamp < resting) return
        travel += e.deltaY * unit
        if (Math.abs(travel) >= LAYER_STEP) {
          focusStep(travel > 0 ? 1 : -1)
          travel = 0
          resting = e.timeStamp + LAYER_REST
        }
        return
      }
      travel = 0
      // The rest of a pinch that left a focus view leaves the canvas where it landed.
      if (pulled) return
      if (zoom) {
        const dy = Math.max(-60, Math.min(60, e.deltaY * unit))
        view.setCamera(zoomAt(view.camera, local(e), Math.exp(-dy * 0.012)), { zooming: true })
        return
      }
      if (mouse && store.state.preferences.wheel === 'zoom') {
        // A notch of 100 px zooms by a fifth, about the cursor.
        view.zoomSmoothly(1.2 ** (-(e.deltaY * (e.deltaMode === 1 ? 33 : 1)) / 100), local(e))
        return
      }
      const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX
      const dy = e.shiftKey && e.deltaX === 0 ? 0 : e.deltaY
      view.setCamera({ ...view.camera, x: view.camera.x - dx * unit, y: view.camera.y - dy * unit })
    }
    root.addEventListener('wheel', wheel, { passive: false })
    return () => root.removeEventListener('wheel', wheel)
  }, [view, focusStep, store, rootRef, local])
}
