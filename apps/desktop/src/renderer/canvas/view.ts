/**
 * What the user is looking at: the camera, the window size, and the picture that is open in depth. It changes every
 * frame while the user pans, so it lives outside React; components read only the parts they show.
 */
import { useSyncExternalStore } from 'react'
import { ease, type Camera, type Viewport } from './camera'

export interface Open {
  node: string
  /** 0 is the flat canvas, 1 is fully tilted with the layers apart. */
  depth: number
  /** The layer in front of the camera, counted from the top of the stack; fractional while the camera slides. */
  focus: number
  /** The layer the camera is on or sliding to. */
  layer: number
}

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

export class View {
  camera: Camera = { x: 0, y: 0, z: 1 }
  viewport: Viewport = { w: 1, h: 1 }
  open: Open | null = null
  readonly #listeners = new Set<() => void>()
  #animation = 0
  #slide = 0

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #emit(): void {
    for (const listener of this.#listeners) listener()
  }

  setCamera(camera: Camera): void {
    cancelAnimationFrame(this.#animation)
    this.camera = camera
    this.#emit()
  }

  setViewport(viewport: Viewport): void {
    this.viewport = viewport
    this.#emit()
  }

  setOpen(open: Open | null): void {
    this.open = open
    this.#emit()
  }

  /** Moves the camera to `target` smoothly; an input during the move takes over from wherever it got to. */
  glide(target: Camera, ms = 320): void {
    this.#tween(
      ms,
      () => ({ ...this.camera }),
      (from, k) => {
        this.camera = { x: from.x + (target.x - from.x) * k, y: from.y + (target.y - from.y) * k, z: from.z + (target.z - from.z) * k }
      },
    )
  }

  /** Swings the camera into a picture's depth, facing `layer`, or back out of it. */
  openDepth(node: string, layer: number, ms = 460): void {
    cancelAnimationFrame(this.#slide)
    const start = this.open?.node === node ? this.open.depth : 0
    this.open = { node, depth: start, focus: layer, layer }
    this.#tween(
      ms * (1 - start),
      () => start,
      (from, k) => {
        if (this.open) this.open = { ...this.open, depth: from + (1 - from) * k }
      },
    )
  }

  /** Slides the camera along the open picture's stack to `layer`. */
  focusLayer(layer: number, ms = 360): void {
    if (!this.open || this.open.layer === layer) return
    const from = this.open.focus
    this.open = { ...this.open, layer }
    cancelAnimationFrame(this.#slide)
    const t0 = performance.now()
    const duration = reducedMotion() ? 0 : ms
    const frame = (now: number) => {
      const t = duration === 0 ? 1 : Math.min(1, (now - t0) / duration)
      if (this.open) this.open = { ...this.open, focus: from + (layer - from) * ease(t) }
      if (t < 1) this.#slide = requestAnimationFrame(frame)
      this.#emit()
    }
    this.#slide = requestAnimationFrame(frame)
  }

  closeDepth(ms = 340): void {
    if (!this.open) return
    cancelAnimationFrame(this.#slide)
    const start = this.open.depth
    this.#tween(
      ms * start,
      () => start,
      (from, k) => {
        if (this.open) this.open = { ...this.open, depth: from * (1 - k) }
      },
      () => {
        this.open = null
      },
    )
  }

  #tween<T>(ms: number, init: () => T, step: (from: T, k: number) => void, done?: () => void): void {
    cancelAnimationFrame(this.#animation)
    const from = init()
    const t0 = performance.now()
    const duration = reducedMotion() ? 0 : Math.max(0, ms)
    const frame = (now: number) => {
      const t = duration === 0 ? 1 : Math.min(1, (now - t0) / duration)
      step(from, ease(t))
      if (t >= 1) done?.()
      else this.#animation = requestAnimationFrame(frame)
      this.#emit()
    }
    this.#animation = requestAnimationFrame(frame)
  }
}

/** Reads one value from the view; the component re-renders only when that value changes. */
export function useView<T>(view: View, select: (view: View) => T): T {
  return useSyncExternalStore(view.subscribe, () => select(view))
}
