/**
 * What the user is looking at: the camera, the window size, and the picture that is open in depth. It changes every
 * frame while the user pans, so it lives outside React; components read only the parts they show.
 */
import { useSyncExternalStore } from 'react'
import { duration } from '../motion'
import { ease, zoomAt, zoomBy, type Camera, type Point, type Viewport } from './camera'
import { flying, type Swing } from './flight'

export interface Open {
  node: string
  /** 0 is the flat canvas, 1 is fully flown in and tilted. */
  depth: number
  /**
   * The canvas's camera, when the camera behind the open picture is another: once fully open the camera moves back to
   * it unseen, and closing before then takes the camera back to it.
   */
  back?: Camera
  /**
   * The flight and tilt the focus view swings through. Its depth runs evenly with time, both ways, and the canvas eases
   * the flight and the tilt each in its part of it (flight.ts).
   */
  swing: Swing
}

/** A picture or frame flashing once to say "here": `n` tells one flash of the same thing from the next. */
export interface Pulse {
  id: string
  n: number
  /** How long it shows, in ms. */
  ms: number
  /** Motion is off for the camera: the flash is a highlight held as long instead. */
  still: boolean
}

/** The distance a throw at 1 px/ms travels, independent of animation speed. */
const COAST = 220
/** How long a pulse lasts, at normal speed. */
export const PULSE_MS = 1200
/** How long, in ms, the zoom has to stay put after a step of a pinch or a wheel notch before it counts as settled. */
export const ZOOM_REST = 120

export class View {
  camera: Camera = { x: 0, y: 0, z: 1 }
  viewport: Viewport = { w: 1, h: 1 }
  open: Open | null = null
  pulsed: Pulse | null = null
  /** How long, in ms, the camera's flight under way takes in all (a `fly`, the depth opening or closing); 0 at rest and in a plain `glide`. */
  flight = 0
  /**
   * The camera's zoom as of the last time it came to rest, for what only has to fit the zoom once it stops, such as the
   * size of thumbnail a picture loads: following every frame of a zoom would re-render the pictures and load sizes that
   * are passed straight by.
   */
  settledZoom = 1
  #settling: ReturnType<typeof setTimeout> | undefined
  /**
   * What stands over the canvas, read when needed, so setting it emits nothing. `bottomRight` is the room, in screen px
   * from the window's edges, that something fixed in a corner takes (the minimap), so what brings a bar into sight
   * stops short of it. `inspector` says the inspector is open where `inspectorRest` puts it, and `left` how far from the
   * left edge a panel open there reaches (the search's), so a fit keeps clear of both.
   */
  insets: { bottomRight: Viewport; inspector: boolean; left: number } = { bottomRight: { w: 0, h: 0 }, inspector: false, left: 0 }
  #pulses = 0
  #pulseEnd: ReturnType<typeof setTimeout> | undefined
  readonly #listeners = new Set<() => void>()
  #animation = 0
  /** The zoom a run of wheel notches is heading for, and the screen point it keeps still. */
  #zoomGoal: { z: number; at: Point } | null = null
  /** Told whether the camera got where `fly` sent it, or another move took over first. */
  #landing: ((arrived: boolean) => void) | null = null
  /** Where the `glide` or `fly` under way is taking the camera, until it lands or another move takes over. */
  #heading: Camera | null = null

  /**
   * Where the camera is going: the end of its glide under way, else the camera. A zoom step starts from here, so a
   * second click before the first glide lands takes a step further on instead of replacing the first.
   */
  get heading(): Camera {
    return this.#heading ?? this.camera
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #emit(): void {
    // Whatever stops the zoom, it settles once the zoom has stayed put for a moment.
    if (this.camera.z !== this.settledZoom) {
      clearTimeout(this.#settling)
      this.#settling = setTimeout(() => {
        this.#settle()
        this.#emit()
      }, ZOOM_REST)
    }
    for (const listener of this.#listeners) listener()
  }

  #settle(): void {
    clearTimeout(this.#settling)
    this.settledZoom = this.camera.z
  }

  /**
   * Puts the camera at `camera`. `zooming` says it is one step of a zoom the user is still making, such as a pinch, so
   * the zoom settles only once the steps stop.
   */
  setCamera(camera: Camera, { zooming = false } = {}): void {
    this.#land(false)
    cancelAnimationFrame(this.#animation)
    this.#zoomGoal = null
    this.camera = camera
    if (!zooming) this.#settle()
    this.#emit()
  }

  /**
   * Zooms by `factor` about the screen point `at`, eased: each wheel notch moves the goal and the camera keeps closing
   * in on it, so a run of notches is one smooth zoom instead of steps.
   */
  zoomSmoothly(factor: number, at: Point): void {
    const goal = { z: zoomBy(this.#zoomGoal?.z ?? this.camera.z, factor), at }
    this.#land(false)
    cancelAnimationFrame(this.#animation)
    this.#zoomGoal = goal
    const tau = duration('glide', 60)
    if (!tau) {
      this.#zoomGoal = null
      this.camera = zoomAt(this.camera, at, goal.z / this.camera.z)
      this.#settle()
      this.#emit()
      return
    }
    let last = performance.now()
    const frame = (now: number) => {
      const k = 1 - Math.exp(-Math.max(0, now - last) / tau)
      last = now
      const z = this.camera.z + (goal.z - this.camera.z) * k
      const arrived = Math.abs(goal.z - z) / goal.z <= 0.002
      this.camera = zoomAt(this.camera, goal.at, (arrived ? goal.z : z) / this.camera.z)
      if (arrived) {
        this.#zoomGoal = null
        this.#settle()
      } else this.#animation = requestAnimationFrame(frame)
      this.#emit()
    }
    this.#animation = requestAnimationFrame(frame)
  }

  /** Lets the canvas carry on at `velocity` (px/ms) after a drag and slow down, as a thrown sheet would. */
  coast(velocity: Point): void {
    this.#land(false)
    cancelAnimationFrame(this.#animation)
    this.#zoomGoal = null
    const tau = duration('coast', COAST)
    if (!tau) return
    const start = performance.now()
    const { x, y } = this.camera
    const distance = Math.hypot(velocity.x, velocity.y) * COAST
    // Integrating from the release point avoids overshooting on a late frame.
    const frame = (now: number) => {
      const left = Math.exp(-Math.max(0, now - start) / tau)
      const arrived = left * distance < 0.1
      const moved = arrived ? COAST : COAST * (1 - left)
      this.camera = { ...this.camera, x: x + velocity.x * moved, y: y + velocity.y * moved }
      if (!arrived) this.#animation = requestAnimationFrame(frame)
      this.#emit()
    }
    this.#animation = requestAnimationFrame(frame)
  }

  setViewport(viewport: Viewport): void {
    this.viewport = viewport
    this.#emit()
  }

  /** Makes the picture or frame `id` flash once, taking over from any flash still showing. */
  pulse(id: string): void {
    // At the camera's speed, so a pulse at the end of a glide keeps time with it.
    const ms = duration('glide', PULSE_MS)
    const pulse = { id, n: ++this.#pulses, ms: ms || PULSE_MS, still: ms === 0 }
    this.pulsed = pulse
    clearTimeout(this.#pulseEnd)
    this.#pulseEnd = setTimeout(() => {
      this.pulsed = null
      this.#emit()
    }, pulse.ms)
    this.#emit()
  }

  setOpen(open: Open | null): void {
    this.open = open
    this.#emit()
  }

  /** Moves the camera to `target` smoothly; an input during the move takes over from wherever it got to. */
  glide(target: Camera, ms = 320): void {
    this.#glide(target, ms, false)
  }

  #glide(target: Camera, ms: number, flight: boolean): void {
    this.#tween(
      ms,
      flight,
      () => ({ ...this.camera }),
      (from, k) => {
        this.camera = { x: from.x + (target.x - from.x) * k, y: from.y + (target.y - from.y) * k, z: from.z + (target.z - from.z) * k }
      },
    )
    this.#heading = target
  }

  /**
   * `glide`, resolving true once the camera is at `target`, or false as soon as another move of the camera, such as the
   * user's, takes over: whatever was to follow the flight should then not happen.
   */
  fly(target: Camera, ms: number): Promise<boolean> {
    this.#glide(target, ms, true)
    return new Promise((resolve) => {
      this.#landing = resolve
    })
  }

  #land(arrived: boolean): void {
    // Every move of the camera starts by ending the one before, so a flight taken over is over.
    this.flight = 0
    this.#heading = null
    const landing = this.#landing
    this.#landing = null
    landing?.(arrived)
  }

  /**
   * Flies the camera into picture `node`'s focus view and tilts it there, as `swing` times it. The canvas hears that the
   * picture is open a frame before the camera starts to move, so its 3D scene and cards are built while it still looks
   * flat. `back` is the canvas's camera when the camera now is another, such as an edit's: see `Open.back`.
   */
  openFocus(node: string, swing: Swing, back?: Camera): void {
    const again = this.open?.node === node ? this.open : null
    const start = again?.depth ?? 0
    const behind = back ?? again?.back
    this.open = { node, depth: start, swing, ...(behind && { back: behind }) }
    this.#emit()
    this.#tween(
      (swing.fly + swing.tilt) * (1 - start),
      swing,
      () => start,
      (from, k) => {
        if (this.open) this.open = { ...this.open, depth: from + (1 - from) * k }
      },
      () => {
        if (!this.open?.back) return
        const { back: _, ...open } = this.open
        this.camera = this.open.back
        this.open = open
      },
    )
  }

  /**
   * Swings the camera back out of the open picture's focus view, onto the flat camera `onto` if given, else onto the
   * canvas's camera behind it (`Open.back`), else staying where it is, in as long as it took to swing in unless `ms`
   * says otherwise.
   */
  closeDepth(ms?: number, onto?: Camera): void {
    if (!this.open) return
    const { depth: start, swing } = this.open
    const from = this.camera
    const to = onto ?? this.open.back
    this.#tween(
      (ms ?? swing.fly + swing.tilt) * start,
      swing,
      () => start,
      (depth, k) => {
        if (this.open) this.open = { ...this.open, depth: depth * (1 - k) }
        if (to) this.camera = { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, z: from.z + (to.z - from.z) * k }
      },
      () => {
        this.open = null
      },
    )
  }

  /**
   * A `flight` takes the camera somewhere else; a plain glide is a nudge where it already is, however long it takes. A
   * focus view's `Swing` runs evenly, as its parts are eased each on its own, and is a flight only while it flies.
   */
  #tween<T>(ms: number, flight: boolean | Swing, init: () => T, step: (from: T, k: number) => void, done?: () => void): void {
    this.#land(false)
    cancelAnimationFrame(this.#animation)
    this.#zoomGoal = null
    const from = init()
    const t0 = performance.now()
    const length = duration('glide', Math.max(0, ms))
    const swing = typeof flight === 'boolean' ? null : flight
    const flown = swing ? (length * swing.fly) / (swing.fly + swing.tilt) : 0
    if (flight === true) this.flight = length
    const frame = (now: number) => {
      const t = length === 0 ? 1 : Math.min(1, (now - t0) / length)
      step(from, swing ? t : ease(t))
      if (swing) this.flight = flying(swing, this.open?.depth ?? 0) ? flown : 0
      if (t >= 1) {
        done?.()
        this.flight = 0
        this.#settle()
      } else this.#animation = requestAnimationFrame(frame)
      this.#emit()
      if (t >= 1) this.#land(true)
    }
    this.#animation = requestAnimationFrame(frame)
  }
}

/** Reads one value from the view; the component re-renders only when that value changes. */
export function useView<T>(view: View, select: (view: View) => T): T {
  return useSyncExternalStore(view.subscribe, () => select(view))
}
