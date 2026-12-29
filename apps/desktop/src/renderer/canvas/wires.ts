/**
 * Card ports, wire interaction and painting on the ground's one screen canvas under the cards. No element stands for a
 * wire, so a pan or a drag renders nothing in React.
 */
import type { ProjectDocument } from '@picreation/core'
import { inputSlot, modelInputs, PROMPT, readImage, roleName, sockets, type Offering, type Socket } from '@picreation/kernel/shared/image'
import type { Draft } from '../actions'
import { roleHue } from '@picreation/kernel/shared/roles'
import { OWN_PROMPT, type TextMode } from '@picreation/kernel/shared/text'
import { toScreen, toWorld, type Camera, type Point, type Rect } from './camera'
import { draftRect, intersects } from './geometry'
import type { Tier } from './lod'
import {
  distanceTo,
  inputPort,
  labelSpot,
  outputPort,
  PORT_GAP,
  PORT_OUT,
  routeWires,
  wireBetween,
  wireCurve,
  type Line,
  type Path,
  type WireLayout,
} from './wireRoutes'

export { inputPort, type Line }

/**
 * The lines to draw: the document's, and the ones into `drafts`, the new picture being written and those being made. A
 * line to a picture in a folded frame ends at the frame; a line within one is not drawn.
 */
export function lines(
  doc: ProjectDocument,
  hidden: ReadonlyMap<string, string>,
  rectOf: (id: string) => Rect | null,
  drafts: readonly Draft[],
): Line[] {
  return [
    ...Object.values(doc.edges).flatMap((edge) => {
      if (hidden.has(edge.from.node) && hidden.get(edge.from.node) === hidden.get(edge.to.node)) return []
      const ends = [hidden.get(edge.from.node) ?? edge.from.node, hidden.get(edge.to.node) ?? edge.to.node] as const
      const a = rectOf(ends[0])
      const b = rectOf(ends[1])
      const role = sockets.find((r) => r === edge.to.port)
      return a && b && role ? [{ id: edge.id, from: edge.from.node, to: edge.to.node, a, b, ends, role, real: true }] : []
    }),
    ...drafts.flatMap((draft) =>
      draft.inputs.flatMap((input) => {
        const a = rectOf(input.from)
        return a
          ? [
              {
                id: `draft-${input.from}`,
                from: input.from,
                to: '',
                a,
                b: draftRect(draft),
                ends: [input.from, ''] as const,
                role: input.role,
                real: false,
              },
            ]
          : []
      }),
    ),
  ]
}

/** Keep invalid lines on the canvas. Count pictures in document order, just as the request does. */
export function invalidWires(doc: ProjectDocument, backend: Offering): ReadonlySet<string> {
  const invalid = new Set<string>()
  const known = new Set(backend.models.map((m) => m.id))
  for (const [id, edges] of Object.entries(Object.groupBy(Object.values(doc.edges), (edge) => edge.to.node))) {
    const recipe = readImage(doc.nodes[id])?.recipe
    if (!recipe || !known.has(recipe.model)) continue
    const spec = modelInputs(backend, recipe.model, recipe.output)
    const counts = new Map<Socket, number>()
    let total = 0
    for (const edge of edges ?? []) {
      const role = sockets.find((r) => r === edge.to.port)
      if (!role) continue
      if (role === PROMPT) {
        if (!spec.prompt) invalid.add(edge.id)
        continue
      }
      total++
      const slot = inputSlot(backend, recipe.model, spec, role)
      if (!slot) {
        invalid.add(edge.id)
        continue
      }
      const count = (counts.get(slot.role) ?? 0) + 1
      counts.set(slot.role, count)
      if ((slot.max !== undefined && count > slot.max) || (spec.maxImages !== undefined && total > spec.maxImages)) invalid.add(edge.id)
    }
  }
  return invalid
}

/** Screen px within which a wire being dragged snaps to a port it may take. */
const PORT_SNAP = 48
/** Screen px within which the pointer is on a wire. */
const WIRE_HIT = 8
/** Screen px between the dots that travel along a wire into a running card, and the ms each takes to move that far. */
const FLOW = 56
const FLOW_MS = 2800
/** How long, in ms, the end of a wire being dragged takes to spring to a port it snaps to. */
const SNAP_MS = 160
/**
 * How far the end has gone, 0 to 1, at each share of SNAP_MS: starry's `--sr-spring`, which overshoots a little and
 * settles, so a wire snaps as the panels spring.
 */
const SPRING = [
  [0, 0],
  [0.03, 0.06],
  [0.075, 0.25],
  [0.15, 0.6],
  [0.23, 0.86],
  [0.32, 1.01],
  [0.4, 1.035],
  [0.52, 1.01],
  [0.7, 0.998],
  [1, 1],
] as const

/** How far along the spring is at share `t` of its time, between the points of SPRING either side of it. */
function sprung(t: number): number {
  const i = SPRING.findIndex(([at]) => at >= t)
  if (i <= 0) return i === 0 ? 0 : 1
  const [[t0, k0], [t1, k1]] = [SPRING[i - 1]!, SPRING[i]!]
  return k0 + ((k1 - k0) * (t - t0)) / (t1 - t0)
}

/** What each input port is called, its role's one name everywhere; it shows the first character. */
export const portName: Record<Socket, string> = { ...roleName, [PROMPT]: '文本' }

/** What a picture does with what comes in at each port, in a few words: its tag, its lines' tags and the role menus say it. */
export const portNote: Record<Socket, string> = {
  reference: '取内容和风格',
  init: '在这张上重绘',
  control: '取轮廓和姿态',
  first: '作为第一帧',
  last: '作为最后一帧',
  [PROMPT]: '加进提示词',
}

/** Where a text's line puts its words in the picture's prompt, as its menus say it. */
export const joinName: Record<TextMode, string> = { before: '加在前面', after: '加在后面', replace: '替换' }

/** A `{prompt}` in the text takes precedence over the line's order, except on old lines that use the snippet literally. */
export const templateJoin = (mode: TextMode | undefined, words: string | undefined) =>
  mode && words?.includes(OWN_PROMPT) ? `按 ${OWN_PROMPT} 插入` : undefined

/** A card a dragged wire can land on: where its media is and the input ports it shows. */
export interface PortTarget {
  id: string
  rect: Rect
  ports: readonly Socket[]
}

/**
 * Where a wire dragged to world point `at` lands, at zoom `z`: on the nearest port it may take (`takes`) within
 * PORT_SNAP screen px; else, over card `over`, on that card's first port it may take, or on its first port when it may
 * take none, which then says why; else nowhere.
 */
export function landOn(
  at: Point,
  z: number,
  cards: readonly PortTarget[],
  over: string | null,
  takes: (id: string, role: Socket) => boolean,
): { target: string | null; zone: Socket } {
  const reach = PORT_SNAP / z
  let best: { target: string; zone: Socket; d: number } | null = null
  for (const card of cards) {
    const { rect } = card
    // Every port is within two port gaps of the media's middle on its left edge; a card farther off has none in reach.
    if (Math.abs(at.x - (rect.x - PORT_OUT)) > reach || Math.abs(at.y - (rect.y + rect.h / 2)) > reach + 2 * PORT_GAP) continue
    for (const role of card.ports) {
      const port = inputPort(rect, role)
      const d = Math.hypot(port.x - at.x, port.y - at.y)
      if (d <= reach && (!best || d < best.d) && takes(card.id, role)) best = { target: card.id, zone: role, d }
    }
  }
  if (best) return { target: best.target, zone: best.zone }
  const card = cards.find((c) => c.id === over)
  if (over && !card) return { target: over, zone: 'reference' }
  if (!card) return { target: null, zone: 'reference' }
  return { target: card.id, zone: card.ports.find((r) => takes(card.id, r)) ?? card.ports[0] ?? 'reference' }
}

/**
 * The lines into each node, one string per node so that a card compares them by value: `role:edge` for each line,
 * in the order the document has them.
 */
export function inputsByNode(edges: ProjectDocument['edges']): Map<string, string> {
  const found = new Map<string, string>()
  for (const edge of Object.values(edges)) {
    if (!sockets.some((r) => r === edge.to.port)) continue
    const was = found.get(edge.to.node)
    found.set(edge.to.node, `${was ? `${was} ` : ''}${edge.to.port}:${edge.id}`)
  }
  return found
}

/** The lines into each port of a card, from what `inputsByNode` gave it. */
export function readInputs(wired: string): Map<Socket, string[]> {
  const found = new Map<Socket, string[]>()
  for (const pair of wired.split(' ')) {
    const [port, edge] = pair.split(':')
    const role = sockets.find((r) => r === port)
    if (role && edge) found.set(role, [...(found.get(role) ?? []), edge])
  }
  return found
}

/** A wire being dragged out of the output port of `from`: to world point `at`, or snapped to a port of `target`. */
interface Drawing {
  choose?: boolean
  from: string
  at: Point
  target: string | null
  zone: Socket
  rewire?: string
}

/** What the wires are drawn from; the canvas hands over its own on every render. */
export interface WireState extends WireLayout {
  /** The wire being dragged out of a port, as the press is now; it moves outside React. */
  drawing(): Drawing | null
  /** The tier each card is drawn at: a wire's mid-label shows only while the card it feeds is drawn in full. */
  tierOf(id: string): Tier | undefined
  /** The cards a run is under way in, whose wires show what they take flowing in; none while nothing may move. */
  flowing: ReadonlySet<string>
  /** Whether a wire being dragged springs to a port it snaps to; while nothing may move, it jumps there. */
  springs: boolean
}

/** The colours a wire is drawn in, from the page's tokens. */
export interface WireTokens {
  /** Lightness and chroma of a lit wire and of one at rest, to go with a role's hue in `oklch()`. */
  lit: string
  rest: string
  /** A wire being dragged that has not snapped to a port yet. */
  free: string
  warning: string
}

/**
 * The wires between nodes. The canvas sets what they are drawn from on each render, the ground paints them under the
 * cards on the same screen canvas as its dots, and hovering, a click and a mid-label ask here what wire is where.
 */
export class Wires {
  private state: WireState = {
    lines: [],
    rectOf: () => null,
    boxOf: () => null,
    cardsIn: () => [],
    framesIn: () => [],
    chrome: [],
    grids: new Map(),
    selected: new Set(),
    wire: null,
    drawing: () => null,
    tierOf: () => undefined,
    flowing: new Set(),
    springs: false,
  }
  private hovered: string | null = null
  /** Hover traces a card's inputs and outputs and unfolds the bundles that include it. */
  private card: string | null = null
  /**
   * The port the wire being dragged snapped to last, `target port`, where its end was then and when: the end springs
   * from there. Null while it is not snapped.
   */
  private snap: { port: string; from: Point; at: number } | null = null
  /** Where the end of the wire being dragged was painted last; null while none is. */
  private end: Point | null = null
  /** The end of the wire being dragged is on its way to a port, so the wires are painted again on the next frame. */
  private springing = false
  /** Where on screen the pointer hovers the wires from; null while it is over a card or off the canvas. */
  private pointer: Point | null = null
  /** A check of the wire under the pointer asked for the next frame. */
  private recheck = 0
  private camera: Camera = { x: 0, y: 0, z: 1 }
  private plan: ReturnType<typeof routeWires> | null = null
  private readonly listeners = new Set<() => void>()
  private readonly labels = new Map<string, HTMLElement>()
  /** Counts the changes, so the ground paints again after one and not otherwise. */
  version = 0

  set(state: WireState): void {
    this.state = state
    this.changed()
  }

  /** Something the wires are drawn from moved: a card dragged or gliding, or the wire being drawn. */
  readonly changed = (): void => this.redraw(true)

  private redraw(reroute: boolean): void {
    // A listener can paint or pick synchronously. Lighting a wire or attaching a label alone changes no path.
    if (reroute) this.plan = null
    this.version++
    for (const listener of this.listeners) listener()
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private routed() {
    return (this.plan ??= routeWires(this.state, this.camera, this.card, this.hovered))
  }

  private lit(line: Line): boolean {
    const { selected, wire } = this.state
    // Panning can bring a different picture under the pointer. Keep tracing the selection until it changes.
    if (line.id === wire || line.id === this.hovered) return true
    if (selected.size || wire) return selected.has(line.from) || selected.has(line.to)
    return this.card === line.from || this.card === line.to
  }

  /** Paints the wires with `ctx` for `camera`, at `ratio` device px to a CSS px, and moves the mid-labels with them. */
  paint(ctx: CanvasRenderingContext2D, camera: Camera, ratio: number, tokens: WireTokens): void {
    // The camera moving under a still pointer moves the wires under it too, which a pointer move would not tell. Checked
    // on the next frame: once a frame is enough, and a change heard now would paint again in the middle of this paint.
    const moved = camera.x !== this.camera.x || camera.y !== this.camera.y || camera.z !== this.camera.z
    if (moved && this.pointer && !this.recheck)
      this.recheck = requestAnimationFrame(() => {
        this.recheck = 0
        this.hover(this.pointer)
      })
    if (moved) {
      // Screen controls move in world space under the camera, even when the cards stand still.
      this.camera = { ...camera }
      this.plan = null
    }
    const { z } = camera
    ctx.setTransform(ratio * z, 0, 0, ratio * z, ratio * camera.x, ratio * camera.y)
    const corner = toWorld(camera, { x: 0, y: 0 })
    const seen = { ...corner, w: ctx.canvas.width / ratio / z, h: ctx.canvas.height / ratio / z }
    ctx.lineCap = 'round'
    const stroke = (path: Path, colour: string, px: number, dash: number[] = [], offset = 0) => {
      ctx.beginPath()
      ctx.moveTo(path[0]![0].x, path[0]![0].y)
      for (const c of path) ctx.bezierCurveTo(c[1].x, c[1].y, c[2].x, c[2].y, c[3].x, c[3].y)
      ctx.strokeStyle = colour
      ctx.lineWidth = px / z
      ctx.setLineDash(dash.map((d) => d / z))
      ctx.lineDashOffset = offset / z
      ctx.stroke()
    }
    // Dashes of no length are round dots; a falling offset moves them along the wire, from its start to its end.
    const flow = FLOW * (1 - (performance.now() % FLOW_MS) / FLOW_MS)
    const drawing = this.state.drawing()
    const { paths, around } = this.routed()
    const { flowing } = this.state
    for (const { line, curve, box, cells } of paths) {
      if (line.id === drawing?.rewire || !intersects(box, seen)) continue
      const lit = this.lit(line)
      if (this.state.invalid?.has(line.id)) {
        stroke(curve, tokens.warning, lit ? 2.5 : 1.5, [6, 5])
        continue
      }
      stroke(curve, `oklch(${lit ? tokens.lit : tokens.rest} ${roleHue[line.role]})`, lit ? 2.5 : 1.5, line.real ? [] : [6, 5])
      if (line.real && (cells ? cells.some((id) => flowing.has(id)) : flowing.has(line.to)))
        stroke(curve, `oklch(${tokens.lit} ${roleHue[line.role]})`, 3, [0, FLOW], flow)
    }
    const from = drawing && this.state.rectOf(drawing.from)
    const target = !drawing?.choose && drawing?.target && this.state.rectOf(drawing.target)
    this.springing = false
    if (!drawing || !from) {
      this.snap = null
      this.end = null
    } else if (!target) {
      this.snap = null
      this.end = drawing.at
      stroke([wireCurve(outputPort(from), drawing.at)], tokens.free, 1.5, [6, 5])
    } else {
      const port = `${drawing.target} ${drawing.zone}`
      if (this.snap?.port !== port) this.snap = { port, from: this.end ?? drawing.at, at: performance.now() }
      const t = this.state.springs ? (performance.now() - this.snap.at) / SNAP_MS : 1
      this.springing = t < 1
      // On its way it is a plain S to where its end has got; there, it is routed round the cards as any wire is.
      const { from: start } = this.snap
      const end = inputPort(target, drawing.zone)
      const k = sprung(t)
      const curve = this.springing
        ? [wireCurve(outputPort(from), { x: start.x + (end.x - start.x) * k, y: start.y + (end.y - start.y) * k })]
        : wireBetween(from, target, drawing.zone, around(drawing.from, from, drawing.target, target))
      this.end = curve.at(-1)?.[3] ?? end
      stroke(curve, `oklch(${tokens.lit} ${roleHue[drawing.zone]})`, 2.5)
    }
    if (!this.labels.size) return
    for (const { line, curve, box } of paths) {
      const label = this.labels.get(line.id)
      if (!label) continue
      const pad = { x: label.offsetWidth / 2 / z, y: label.offsetHeight / 2 / z }
      const area = { x: box.x - pad.x, y: box.y - pad.y, w: box.w + 2 * pad.x, h: box.h + 2 * pad.y }
      const spot = toScreen(camera, labelSpot(curve, this.state.cardsIn(area), pad))
      label.style.transform = `translate(${spot.x}px, ${spot.y}px)`
    }
  }

  /**
   * Whether the wires must be painted again on the next frame: a wire runs into a card a run is under way in, or the
   * wire being dragged is springing to a port.
   */
  flows(): boolean {
    const { lines, flowing } = this.state
    return this.springing || (flowing.size > 0 && lines.some((l) => l.real && flowing.has(l.to)))
  }

  /** The wire under screen point `p`, the nearest within WIRE_HIT px; null when none is. */
  at(p: Point): string | null {
    const world = toWorld(this.camera, p)
    const reach = WIRE_HIT / this.camera.z
    const left = world.x - reach
    const right = world.x + reach
    const top = world.y - reach
    const bottom = world.y + reach
    let best = Infinity
    let picked: string | null = null
    // A grid's one wire is no line of the document's to pick; its cells' own show from the cards.
    for (const { line, curve, box, cells } of this.routed().paths) {
      if (!line.real || cells || box.x >= right || box.y >= bottom || box.x + box.w <= left || box.y + box.h <= top) continue
      const d = distanceTo(curve, world)
      if (d <= reach && d < best) {
        best = d
        picked = line.id
      }
    }
    return picked
  }

  /**
   * The pointer is at screen point `p`, or off the wires (null): the wire under it is lit and labelled, and checked
   * again as the camera moves until the pointer does.
   */
  hover(p: Point | null): void {
    this.pointer = p
    const hovered = p && this.at(p)
    if (hovered === this.hovered) return
    this.hovered = hovered
    this.redraw(this.state.grids.size > 0)
  }

  /** The pointer is over card `id`, or over none (null). */
  hoverCard(id: string | null): void {
    if (id === this.card) return
    this.card = id
    this.redraw(this.state.grids.size > 0)
  }

  /**
   * The pointer moves for a drag or a pan, which hovers nothing new: the wire hovered stays as it was, and a camera move
   * does not check again from where the pointer was, until it hovers again.
   */
  hold(): void {
    this.pointer = null
  }

  /**
   * The wires that show their mid-label: the one hovered while the card it feeds is in full, and the one selected at any
   * tier, as its label is where it is changed (its role, its strength) or taken away.
   */
  labelled(): string {
    const { lines, wire, tierOf } = this.state
    const ids = [...new Set([wire, this.hovered])]
    return ids.filter((id) => lines.some((l) => l.id === id && l.real && (id === wire || tierOf(l.to) === 'full'))).join(' ')
  }

  line(id: string): Line | undefined {
    return this.state.lines.find((l) => l.id === id)
  }

  /** Keeps `el`, the mid-label of wire `id`, at the wire's middle as the wire moves; null takes it off. */
  label(id: string, el: HTMLElement | null): void {
    if (el) this.labels.set(id, el)
    else this.labels.delete(id)
    if (el) this.redraw(false)
  }
}
