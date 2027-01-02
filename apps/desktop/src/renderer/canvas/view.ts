/**
 * What the user is looking at: the camera, the window size, and the picture that is open in depth. It changes every
 * frame while the user pans, so it lives outside React; components read only the parts they show.
 */
import { useSyncExternalStore } from 'react'
import { duration } from '../motion'
import { ease, zoomAt, zoomBy, type Camera, type Point, type Rect, type Viewport } from './camera'
import { CardTiers } from './lod'

export interface Open {
  node: string
  /** 0 is the canvas, 1 is fully flown in. */
  depth: number
  /**
   * The canvas's camera, when the camera behind the open picture is another: once fully open the camera moves back to
   * it unseen, and closing before then takes the camera back to it.
   */
  back?: Camera
  /** It is on its way back to the canvas, rather than into the editor. */
  closing?: boolean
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
/** How long, in ms, the camera flies into a focus view, and out of it again. */
const FOCUS_MS = 600
/** The most time a single paint of a glide can cover, even on a slow display. */
const MAX_STEP_MS = 50
/** How long, in ms, the zoom has to stay put after a step of a pinch or a wheel notch before it counts as settled. */
export const ZOOM_REST = 120

/** How long, in ms, the camera stays still before the canvas counts it as settled and stops being `moving`. */
export const MOVE_REST = 150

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
  /**
   * What the camera has been put in place for: the folder of the project framed whole, and the card or frame brought
   * into sight, as `useEditMode` names it. Kept here because other pages take the canvas's place: opened again, it
   * leaves the camera where the person had it. Read when needed, so setting them emits nothing.
   */
  framed: string | null = null
  brought: string | null = null
  /** How the cards were last drawn, kept as the camera is: the canvas come back to looks as it was left. */
  readonly tiers = new CardTiers()
  #settling: ReturnType<typeof setTimeout> | undefined
  /**
   * What stands over the canvas, read when needed, so setting it emits nothing. `bottomRight` is the room, in screen px
   * from the window's edges, that something fixed in a corner takes (the minimap), so what brings a bar into sight
   * stops short of it. `inspector` says the inspector is open where `inspectorRest` puts it, and `left` how far from the
   * left edge a panel open there reaches (the search's), so a fit keeps clear of both.
   */
  insets: { bottomRight: Viewport; inspector: boolean; left: number; receipt?: Rect } = {
    bottomRight: { w: 0, h: 0 },
    inspector: false,
    left: 0,
  }
  #pulses = 0
  #pulseEnd: ReturnType<typeof setTimeout> | undefined
  readonly #listeners = new Set<() => void>()
  #animation = 0
  /**
   * True while the listeners hear of a move that makes up for a world that changed its size: what keeps one size on
   * screen is sized anew at once.
   */
  resized = false
  /** The zoom a run of wheel notches is heading for, and the screen point it keeps still. */
  #zoomGoal: { z: number; at: Point; drawn: number } | null = null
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
   * the zoom settles only once the steps stop. `resized` says the world changed its size under the camera, which makes up
   * for it (`resized`).
   */
  setCamera(camera: Camera, { zooming = false, resized = false } = {}): void {
    this.#land(false)
    cancelAnimationFrame(this.#animation)
    this.#zoomGoal = null
    this.camera = camera
    if (!zooming) this.#settle()
    this.resized = resized
    this.#emit()
    this.resized = false
  }

  /**
   * Zooms by `factor` about the screen point `at`, eased: each wheel notch moves the goal and the camera keeps closing
   * in on it, so a run of notches is one smooth zoom instead of steps. The time since the last frame `drawn` counts on
   * across notches: they come with a frame's start, so counted from the notch no time would pass before the frame.
   */
  zoomSmoothly(factor: number, at: Point): void {
    const before = this.#zoomGoal
    const goal = { z: zoomBy(before?.z ?? this.camera.z, factor), at, drawn: before?.drawn ?? performance.now() }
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
    const frame = (now: number) => {
      const k = 1 - Math.exp(-Math.max(0, now - goal.drawn) / tau)
      goal.drawn = now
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

  /** Has no picture open any more, at once, with the camera at `back` or else where the canvas's was behind the picture. */
  leave(back = this.open?.back): void {
    if (this.open) this.setOpen(null)
    if (back) this.setCamera(back)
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
        // Interpolating even at k = 1 can lose precision. The target itself identifies an outstanding flight.
        if (k === 1) this.camera = { ...target }
        else this.camera = { x: from.x + (target.x - from.x) * k, y: from.y + (target.y - from.y) * k, z: from.z + (target.z - from.z) * k }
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
    if (this.open?.closing) this.open = { ...this.open, closing: false }
    const landing = this.#landing
    this.#landing = null
    landing?.(arrived)
  }

  /**
   * Flies the camera into picture `node`'s focus view in `ms`. The canvas hears that the picture is open a frame before
   * the camera starts to move, so its 3D scene and cards are built while it still looks flat. `back` is the canvas's
   * camera when the camera now is another, such as an edit's: see `Open.back`.
   */
  openFocus(node: string, ms = FOCUS_MS, back?: Camera): void {
    const again = this.open?.node === node ? this.open : null
    const start = again?.depth ?? 0
    const behind = back ?? again?.back
    this.open = { node, depth: start, ...(behind && { back: behind }) }
    this.#emit()
    this.#tween(
      ms * (1 - start),
      true,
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
   * Flies the camera back out of the open picture's focus view in `ms`, onto the camera `onto` if given, the editor's,
   * else onto the canvas's camera behind it (`Open.back`), else staying where it is. The focus view hears that it is
   * left for the canvas (`Open.closing`) before the camera starts to move, as the canvas hears that a picture opens. On
   * its way there already, it carries on: each step of a pinch asks again, and eased in anew each time it would get
   * nowhere until the fingers stopped.
   */
  closeDepth(ms = FOCUS_MS, onto?: Camera): void {
    if (!this.open || (this.open.closing && !onto)) return
    const { depth: start } = this.open
    const from = this.camera
    const to = onto ?? this.open.back
    this.#tween(
      ms * start,
      true,
      () => start,
      (depth, k) => {
        if (this.open) this.open = { ...this.open, depth: depth * (1 - k) }
        if (to) this.camera = { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, z: from.z + (to.z - from.z) * k }
      },
      () => {
        if (to) this.camera = to
        this.open = null
      },
    )
    // Said once the tween has ended the move before it, which takes this back.
    this.open = { ...this.open, closing: !onto }
    this.#emit()
  }

  /** A `flight` takes the camera somewhere else; a plain glide is a nudge where it already is, however long it takes. */
  #tween<T>(ms: number, flight: boolean, init: () => T, step: (from: T, k: number) => void, done?: () => void): void {
    this.#land(false)
    cancelAnimationFrame(this.#animation)
    this.#zoomGoal = null
    const from = init()
    const length = duration('glide', Math.max(0, ms))
    if (flight) this.flight = length
    // A flight takes off from the first paint, not the request that can precede it by a whole document update.
    // The binding uses that paint to promote the world at its original position.
    let last = flight ? undefined : performance.now()
    let elapsed = 0
    let held = 0
    // The cubic is steepest halfway through. Keep even a fast flight in several steps, and after a stall advance
    // by at most two of the preceding frame intervals, not all the time the renderer was busy.
    const limit = Math.min(MAX_STEP_MS, Math.max(1000 / 60, length / 7))
    let budget = limit
    const frame = (now: number) => {
      last ??= now
      if (now > last) {
        const gap = now - last
        // The first stamp itself can be stale. In that case prepare on the fresh paint and spread at most one
        // held step over the takeoff. Once moving, missed time is never carried into subsequent frames.
        if (!elapsed && !held && gap > MAX_STEP_MS) held = budget
        else {
          const advance = Math.min(gap, budget)
          const extra = Math.min(held, budget - advance, advance / 3)
          elapsed += advance + extra
          held -= extra
        }
        budget = Math.min(limit, Math.max(1000 / 60, gap * 2))
        last = now
      }
      const t = length === 0 ? 1 : Math.min(1, elapsed / length)
      if (t > 0) step(from, ease(t))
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
