/**
 * Sending the camera somewhere on purpose, and back again: fitting everything or the selection, stepping through the
 * groups in reading order, and a history of where the camera has been that Back and Forward walk, as a browser's does.
 * Keys, the zoom pill's 视图 menu and its saved views, questions about a picture, searches and the queue's rows all go through
 * here, so every jump can be undone with Back.
 */
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { fit, MAX_ZOOM, toWorld, type Camera, type Rect, type Viewport } from './camera'
import { bounds, clearOfPanel, freeOf, inspectorRest, intersects, orderGroups } from './geometry'
import type { View } from './view'

/** The parts of the view navigation moves and listens to. */
export type NavigableView = Pick<View, 'camera' | 'heading' | 'viewport' | 'insets' | 'subscribe' | 'fly' | 'pulse'>

/** What the canvas holds that the camera can be sent to; the canvas keeps it current. */
export interface Places {
  /** Every picture and card. */
  all(): Rect[]
  selected(): Rect[]
  /** The frames, in any order. */
  groups(): Rect[]
}

const NOWHERE: Places = { all: () => [], selected: () => [], groups: () => [] }

/** How many stops the history keeps; the oldest go first. */
export const HISTORY_LIMIT = 50
/** How long the view has to stay still after the user moved it before where it stopped counts as a stop. */
export const SETTLE_MS = 600
/** How long a jump's glide takes, as long as the canvas's other glides. */
const JUMP_MS = 320
/**
 * How long a fit or a step to a frame waits at most for the page's own edits on their way: past a second a key that
 * does nothing reads as broken, so a kernel slow to answer, or an edit waiting on a question to the person, does not
 * hold the camera longer, and the camera acts on the document as it is.
 */
export const EDITS_WAIT_MS = 1000
/** Space, in px, left around what a fit shows: the same as the canvas's other fits. */
const PAD = 120
/**
 * The zoom a fit beside a left panel keeps to before it overlaps the panel instead: a square picture card is 160 px on
 * screen there, which still draws its title row.
 */
const READABLE = 0.5
/** What covers only part of the window is better overlapped, as `under` does, than what is shown shrunk out of reading `beside` it. */
export const readable = (beside: Camera, under: Camera): Camera => (beside.z >= Math.min(READABLE, under.z / 2) ? beside : under)
/** No margin of its own beside the inspector: a fit's padding already keeps what it shows off the panel. */
const FLUSH = { left: 0, top: 0, right: 0, bottom: 0, gap: 0 }
/**
 * Screen px from the window's left edge that the tool rail takes, with the input ports hanging off the left side of a
 * card beside it (canvas2d.css `.rail`, `.port2d`): what a fit shows starts right of it, so the rail covers no port.
 */
const RAIL_CLEAR = 96

/**
 * Whether the camera moved far enough from `from` to `to` to be a different place: by half the window or more, or
 * zoomed by half again or more. A nudge to see a little more is not.
 */
function apart(from: Camera, to: Camera, view: Viewport): boolean {
  if (Math.max(from.z / to.z, to.z / from.z) >= 1.5) return true
  const middle = { x: view.w / 2, y: view.h / 2 }
  const [a, b] = [toWorld(from, middle), toWorld(to, middle)]
  return Math.abs(a.x - b.x) * to.z >= view.w / 2 || Math.abs(a.y - b.y) * to.z >= view.h / 2
}

/**
 * `camera` moved up by as far as `shown`, a box on screen, runs past the foot of `room`, and not zoomed: what grows
 * downwards as it is written in, as a text does, keeps the line being written in sight. Moved at once, not glided, as
 * each keystroke moves it a line's height at most.
 */
export function keepInView(camera: Camera, shown: Rect, room: Rect): Camera {
  const past = shown.y + shown.h - (room.y + room.h)
  return past > 0 ? { ...camera, y: camera.y - past } : camera
}

/**
 * Keeps the foot of the text being written in, `growing` with its height so far, inside `room` (`keepInView`) as it
 * grows. Only a new height or another text moves the camera: any other render while its field is open, as its words
 * reaching the document when the field is left, a run's result or someone else's edit, leaves the camera where the
 * person put it. `shown` is where a card is drawn on screen.
 */
export function useKeepGrowingInView(
  view: Pick<View, 'camera' | 'setCamera'>,
  growing: { id: string; h: number } | null,
  shown: (id: string) => Rect | null,
  room: () => Rect,
): void {
  const handled = useRef<typeof growing>(null)
  useLayoutEffect(() => {
    if (!growing || growing === handled.current) return
    handled.current = growing
    const box = shown(growing.id)
    if (!box) return
    const moved = keepInView(view.camera, box, room())
    // Set even where it already is, the camera would cut short a glide under way.
    if (moved !== view.camera) view.setCamera(moved)
  })
}

const contains = (r: Rect, p: { x: number; y: number }) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h

const distance = (r: Rect, p: { x: number; y: number }) =>
  Math.hypot(Math.max(r.x - p.x, 0, p.x - r.x - r.w), Math.max(r.y - p.y, 0, p.y - r.y - r.h))

export class Navigation {
  /** Set by the canvas whenever what it holds changes. */
  places: Places = NOWHERE
  readonly #view: NavigableView
  readonly #edits: () => Promise<void> | null
  #stops: Camera[] = []
  /** The stop the camera is at or was last at; -1 before the first. */
  #at = -1
  #settle: ReturnType<typeof setTimeout> | undefined
  /** The project whose camera this is; null until the canvas says. */
  #project: string | null = null
  /**
   * The camera is on a glide this sent it on: it counts as at the stop the glide is going to, not where it is on the
   * way, so Back pressed again before it lands goes on from that stop.
   */
  #flying = false
  #flights = 0
  readonly #listeners = new Set<() => void>()

  /**
   * `edits` resolves once the page's own edits already sent show in what the canvas holds, or is null when they do:
   * what a fit reads is then the layout the person will see, not the one a tidy pressed just before is replacing.
   */
  constructor(view: NavigableView, edits: () => Promise<void> | null = () => null) {
    this.#view = view
    this.#edits = edits
    view.subscribe(() => {
      clearTimeout(this.#settle)
      this.#settle = setTimeout(() => this.#record(), SETTLE_MS)
    })
  }

  get canBack(): boolean {
    return this.#at > 0
  }

  get canForward(): boolean {
    return this.#at < this.#stops.length - 1
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Which project's camera the view now is. A different project starts a history of its own. */
  setScope(project: string): void {
    if (this.#project !== null && project !== this.#project) {
      this.#stops = []
      this.#at = -1
      this.#changed()
    }
    this.#project = project
  }

  /**
   * Glides to show `rect` whole and, once there, calls `arrived` and makes the picture or frame `pulse` flash once;
   * neither happens if the glide is cut short. It shows it in the part of the window the inspector leaves free while
   * the inspector is open, or, with `inspector`, will be once there, as when what is shown is selected on arrival; and
   * right of a panel open at the left edge, unless the room left there would show it below READABLE and at less than
   * half the size it has without the panel. The minimap and the zoom pill hold the room's bottom-right corner: what the
   * fit would put under them is shown above them or left of them instead, whichever shows it larger. It is shown clear of
   * `off` too, by the same rule as of the left panel. With `whole`, in the whole window, whatever is open over it.
   */
  goTo(
    rect: Rect,
    o: {
      pulse?: string
      arrived?: () => void
      pad?: number
      maxZoom?: number
      inspector?: boolean
      whole?: boolean
      off?: Rect | undefined
    } = {},
  ): void {
    const { viewport, insets } = this.#view
    const panel = insets.receipt ?? ((o.inspector ?? insets.inspector) ? inspectorRest(viewport) : null)
    const room = clearOfPanel(viewport, FLUSH, o.whole ? null : panel)
    // The padding on both sides never takes more than half the width or the height, or a narrow area, or a short one
    // such as the room above a narrow window's inspector sheet, would leave what it shows a speck.
    const fitted = (area: Rect): Camera => {
      const camera = fit(rect, area, Math.max(0, Math.min(o.pad ?? PAD, area.w / 4, area.h / 4)), o.maxZoom ?? 1)
      const placed = { ...camera, x: camera.x + area.x, y: camera.y + area.y }
      // Padding that the room cut short leaves what is shown under the rail: it is shown right of the rail instead.
      const railed = !o.whole && area.x < RAIL_CLEAR && rect.x * placed.z + placed.x < RAIL_CLEAR && area.w > RAIL_CLEAR - area.x
      return railed ? fitted({ ...area, x: RAIL_CLEAR, w: area.w - (RAIL_CLEAR - area.x) }) : placed
    }
    // The corner steps left of the inspector with it (canvas2d.css), so it stands at the foot of the room's right edge;
    // a narrow window's inspector is a sheet the room ends above, which the corner is under.
    const corner = insets.bottomRight
    const fitIn = (area: Rect): Camera => {
      const whole = fitted(area)
      if (o.whole || corner.h === 0 || area.y + area.h < viewport.h) return whole
      const held = { x: room.x + room.w - corner.w, y: viewport.h - corner.h, ...corner }
      const shown = { x: rect.x * whole.z + whole.x, y: rect.y * whole.z + whole.y, w: rect.w * whole.z, h: rect.h * whole.z }
      if (!intersects(shown, held)) return whole
      return [fitted({ ...area, h: area.h - corner.h }), fitted({ ...area, w: Math.min(area.w, held.x - area.x) })].reduce((a, b) =>
        b.z > a.z ? b : a,
      )
    }
    const fitBeside = (area: Rect): Camera => {
      const left = o.whole ? 0 : Math.max(0, Math.min(insets.left - area.x, area.w))
      return readable(fitIn({ ...area, x: area.x + left, w: area.w - left }), fitIn(area))
    }
    const free = o.off && freeOf(room, [o.off])
    const under = fitBeside(room)
    const target = free && free.w > 0 && free.h > 0 ? readable(fitBeside(free), under) : under
    const { pulse, arrived } = o
    this.#jump(target, () => {
      arrived?.()
      if (pulse !== undefined) this.#view.pulse(pulse)
    })
  }

  /** The part of the world the window shows: what saving the view keeps. */
  here(): Rect {
    const { camera, viewport } = this.#view
    return { x: -camera.x / camera.z, y: -camera.y / camera.z, w: viewport.w / camera.z, h: viewport.h / camera.z }
  }

  /**
   * Glides to a saved view's area: it fills the window again, at whatever zoom that takes, as when it was saved. The
   * whole window, inspector or not, as `here` saved it, so showing a view and saving it again keeps it the same.
   */
  show(area: Rect): void {
    this.goTo(area, { pad: 0, maxZoom: MAX_ZOOM, whole: true })
  }

  fitAll(): void {
    this.#afterEdits(() => this.#fitAll())
  }

  // The frames too, whose areas reach past the cards in them: the whole of each shows, its name and edges included.
  #fitAll(): void {
    const box = bounds([...this.places.all(), ...this.places.groups()])
    if (box) this.goTo(box)
  }

  /** Fits the selection, closer than everything may come; with nothing selected, everything. */
  fitSelection(): void {
    this.#afterEdits(() => {
      const box = bounds(this.places.selected())
      if (box) this.goTo(box, { maxZoom: 2 })
      else this.#fitAll()
    })
  }

  /**
   * Goes to the next frame in reading order (`dir` 1) or the previous one (-1) from the one the middle of the window is
   * in, round from the last to the first; from outside every frame, to the nearest. During a glide, the window counts as
   * where the glide is going: pressed again on the way, it goes on from the frame flown to,
   * not from wherever the camera is passing.
   */
  group(dir: 1 | -1): void {
    this.#afterEdits(() => this.#group(dir))
  }

  #group(dir: 1 | -1): void {
    const frames = orderGroups(this.places.groups())
    if (frames.length === 0) return
    const { viewport } = this.#view
    const middle = toWorld(this.#view.heading, { x: viewport.w / 2, y: viewport.h / 2 })
    // Of frames inside one another, the innermost is the one the user is looking at.
    const inside = frames.filter((f) => contains(f, middle)).sort((a, b) => a.w * a.h - b.w * b.h)[0]
    const nearest = frames.reduce((a, b) => (distance(b, middle) < distance(a, middle) ? b : a))
    const next = inside ? frames[(frames.indexOf(inside) + dir + frames.length) % frames.length] : nearest
    if (next) this.goTo(next)
  }

  /** Calls `then` now, or once the page's edits on their way have landed, waiting EDITS_WAIT_MS at most. */
  #afterEdits(then: () => void): void {
    const edits = this.#edits()
    if (!edits) return then()
    let bound: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<void>((resolve) => (bound = setTimeout(resolve, EDITS_WAIT_MS)))
    void Promise.race([edits, waited]).then(() => {
      clearTimeout(bound)
      then()
    })
  }

  back(): void {
    if (this.#project === null) return
    // A move that has not settled yet is where Back comes back from, so it counts now.
    if (!this.#flying) this.#record()
    this.#step(this.#at - 1)
  }

  forward(): void {
    if (this.#project !== null) this.#step(this.#at + 1)
  }

  #step(to: number): void {
    const stop = this.#stops[to]
    if (!stop) return
    this.#at = to
    this.#changed()
    this.#fly(stop)
  }

  #jump(target: Camera, then?: () => void): void {
    if (this.#project === null) return
    if (!this.#flying) this.#record()
    const top = this.#stops[this.#at]
    // Already there, as after pressing the same fit twice: one stop, not two.
    if (top && !apart(top, target, this.#view.viewport)) this.#stops[this.#at] = target
    else this.#push(target)
    this.#fly(target, then)
  }

  #fly(target: Camera, then?: () => void): void {
    const flight = ++this.#flights
    this.#flying = true
    void this.#view.fly(target, JUMP_MS).then((arrived) => {
      // A later flight, which ended this one, is still on its way.
      if (flight === this.#flights) {
        this.#flying = false
      }
      if (arrived) then?.()
    })
  }

  /** Makes where the camera is a stop, if it is far enough from the last one. */
  #record(): void {
    clearTimeout(this.#settle)
    if (this.#project === null) return
    const here = this.#view.camera
    const top = this.#stops[this.#at]
    if (!top || apart(top, here, this.#view.viewport)) this.#push({ ...here })
  }

  /** A new stop after the current one; those Forward would have gone to are gone, as in a browser. */
  #push(stop: Camera): void {
    this.#stops.splice(this.#at + 1, Infinity, stop)
    if (this.#stops.length > HISTORY_LIMIT) this.#stops.shift()
    this.#at = this.#stops.length - 1
    this.#changed()
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }
}

/** Reads one value from the navigation, such as whether Back can go anywhere. */
export function useNavigation<T>(navigation: Navigation, select: (navigation: Navigation) => T): T {
  return useSyncExternalStore(navigation.subscribe, () => select(navigation))
}
