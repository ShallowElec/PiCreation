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

/** The panels over the canvas that the wheel scrolls, leaving the canvas where it is. */
export const OWN_WHEEL = '.flyout, .menu, .inspector, .add-panel, .context-menu'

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
  /** Whether the library shows. */
  projectsRef: RefObject<{ shown: boolean }>
  local(e: { clientX: number; clientY: number }): Point
}

/** Wheel and trackpad. Registered by hand because React's wheel listener is passive and cannot stop the page zooming. */
export function useWheel({ view, store, rootRef, focusStep, projectsRef, local }: Wheel): void {
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    let travel = 0
    let resting = 0
    let last = -Infinity
    let mouse = false
    /**
     * When zooming out at the smallest zoom began in this gesture; `pulled` once it took the canvas to the library, or
     * left a focus view.
     */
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
      if (e.target instanceof Element && e.target.closest(OWN_WHEEL)) return
      // What an empty canvas starts with, taller than a small window has room for, scrolls under the wheel to what it
      // holds below; a pinch still zooms the canvas, as it would zoom the page.
      const start = e.target instanceof Element ? e.target.closest('.starters') : null
      if (start && start.scrollHeight > start.clientHeight && !e.ctrlKey && !e.metaKey) return
      // So do the words of a first picture that run past their field, and of the text selected past its card. Any other
      // card's leave the wheel to the canvas, so moving round the canvas never stops at a card the pointer happens to cross.
      const words =
        e.target instanceof Element
          ? e.target.closest('.start-words, .card2d.text.selected .card2d-words > *, .prompt-full-preview, .said-text')
          : null
      if (words && words.scrollHeight > words.clientHeight && !e.ctrlKey && !e.metaKey) return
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
      // The rest of the gesture that pulled the canvas out to the library lets the flight out play, and that of a pinch
      // that left a focus view leaves the canvas where it landed.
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
  }, [view, focusStep, store, rootRef, projectsRef, local])
}
