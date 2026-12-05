import { useEffect, type RefObject } from 'react'
import type { Store } from '../../store'
import { MIN_ZOOM, zoomAt, type Point } from '../camera'
import type { View } from '../view'

/** Wheel travel, in pixels, that moves the camera one layer along an open picture's stack. */
const LAYER_STEP = 90
/** How long, in ms, the wheel rests after moving a layer. */
const LAYER_REST = 320
/** A pause, in ms, after which the next wheel event starts a new gesture. */
const WHEEL_GAP = 250
/**
 * How long, in ms, zooming out has to go on at the smallest zoom before the canvas leaves the project for the library,
 * so a scroll that merely overshoots stays in the project.
 */
const PULL_MS = 250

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
  /** Moves the camera to layer `i` of the open picture's stack. */
  focusLayer(i: number): void
  /** Whether the library shows. */
  projectsRef: RefObject<{ shown: boolean }>
  local(e: { clientX: number; clientY: number }): Point
}

/** Wheel and trackpad. Registered by hand because React's wheel listener is passive and cannot stop the page zooming. */
export function useWheel({ view, store, rootRef, focusLayer, projectsRef, local }: Wheel): void {
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    let travel = 0
    let resting = 0
    let last = -Infinity
    let mouse = false
    /** When zooming out at the smallest zoom began in this gesture; `pulled` once it took the canvas to the library. */
    let pull: number | null = null
    let pulled = false
    const wheel = (e: WheelEvent) => {
      // Each gesture is judged by its first event.
      if (e.timeStamp - last > WHEEL_GAP) {
        mouse = isMouseWheel(e)
        pull = null
        pulled = false
      }
      last = e.timeStamp
      if (e.target instanceof Element && e.target.closest('.flyout, .menu, .inspector, .add-panel, .context-menu')) return
      // Comparing zooms the compared pictures, and reviewing covers the canvas: either way the canvas behind stays where it was.
      if (e.target instanceof Element && e.target.closest('.compare, .review')) {
        e.preventDefault()
        return
      }
      // A pulled-out card, or a phone's docked bar with a tab open, scrolls the settings that do not fit; otherwise the
      // wheel moves along the stack, or the camera.
      const body = e.target instanceof Element ? e.target.closest('.pulled-body, .bar-dock .detail-body') : null
      if (body && body.scrollHeight > body.clientHeight) return
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 16 : 1
      const zoom = e.ctrlKey || e.metaKey
      if (view.open) {
        // In depth the wheel travels along the stack, and pinching out leaves it.
        if (zoom) {
          if (e.deltaY > 0) view.closeDepth()
          return
        }
        // One layer per flick: a card takes a moment to change places, and a trackpad keeps sending after the fingers lift.
        if (e.timeStamp < resting) return
        travel += e.deltaY * unit
        if (Math.abs(travel) >= LAYER_STEP) {
          focusLayer(view.open.layer + Math.sign(travel))
          travel = 0
          resting = e.timeStamp + LAYER_REST
        }
        return
      }
      travel = 0
      // The rest of the gesture that pulled the canvas out to the library lets the flight out play.
      if (pulled) return
      const out = (zoom || (mouse && store.state.preferences.wheel === 'zoom')) && e.deltaY > 0
      if (out && !projectsRef.current.shown && view.camera.z <= MIN_ZOOM * 1.01) {
        pull ??= e.timeStamp
        if (e.timeStamp - pull >= PULL_MS) {
          pulled = true
          store.set({ library: true })
          return
        }
      } else pull = null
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
  }, [view, focusLayer, store, rootRef, projectsRef, local])
}
