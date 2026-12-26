/** World-space wire paths, including grid bundles and detours around cards, frames and screen controls. */
import type { Socket } from '@picreation/kernel/shared/image'
import { toWorld, type Camera, type Point, type Rect } from './camera'
import { CARD_CHROME, intersects, slot } from './geometry'

/** A line as drawn: a real one between two pictures, or one that will feed the picture being drafted. */
export interface Line {
  id: string
  from: string
  to: string
  a: Rect
  b: Rect
  /** What the line is drawn between: `from` and `to`, or the folded frames they are in. */
  ends: readonly [string, string]
  role: Socket
  real: boolean
}

/** The pictures in each open frame, by frame. */
type Grids = ReadonlyMap<string, readonly string[]>

/** The parts of the scene that determine the paths of its wires. */
export interface WireLayout {
  invalid?: ReadonlySet<string>
  lines: readonly Line[]
  /** Where each node is drawn now, a dragged one included. */
  rectOf(id: string): Rect | null
  /** The box node `id` draws now, its title and its prompt or control row with its media, as `rectOf` has it. */
  boxOf(id: string): Rect | null
  /** The boxes the cards draw now that may reach into world box `area`, and the frames' names there. */
  cardsIn(area: Rect): Rect[]
  /** The open frames that reach into world box `area`. */
  framesIn(area: Rect): Rect[]
  /** Where the page's own controls float over the window, on screen: the wires keep from under them (`Around`). */
  chrome: readonly Rect[]
  /** The pictures in each open frame: a source wired into all of one's, two or more, runs into it as one wire. */
  grids: Grids
  /** The selected nodes, whose wires are lit. */
  selected: ReadonlySet<string>
  /** The wire selected, lit too. */
  wire: string | null
}

/**
 * Lines that run into a grid as one wire, `id`: one source's, in one role, into every picture of `frame`, a frame
 * holding two or more, from outside it.
 */
interface Bundle {
  id: string
  frame: string
  lines: Line[]
}

/**
 * The bundles among `lines`. A source feeding a grid feeds each cell alike, and a wire into each, routed one by one
 * through the grid's rows, ran over the other cells' ports and titles: at 3×2 they could not be told apart.
 *
 * A line counts by the end it is drawn to: one into a picture a folded frame hides ends at that frame, which is no
 * cell, so it is never bundled into a grid whose outline is all that shows. A picture in open frames one inside another
 * is a cell of each; its line runs into the one with the most cells fed whole, the innermost of equals, whatever order
 * the document has the frames in.
 */
function bundles(lines: readonly Line[], grids: Grids, rectOf: (id: string) => Rect | null): Bundle[] {
  const sets = [...grids].flatMap(([frame, cells]) => (cells.length > 1 ? [[frame, new Set(cells)] as const] : []))
  const groups = new Map<string, { frame: string; lines: Line[] }>()
  for (const line of lines) {
    if (!line.real) continue
    for (const [frame, cells] of sets) {
      if (!cells.has(line.ends[1])) continue
      const key = `${line.ends[0]} ${line.role} ${frame}`
      const group = groups.get(key)
      if (group) group.lines.push(line)
      else groups.set(key, { frame, lines: [line] })
    }
  }
  const area = (frame: string) => {
    const box = rectOf(frame)
    return box ? box.w * box.h : Infinity
  }
  const whole = [...groups]
    .flatMap(([key, { frame, lines: group }]) => {
      const fed = new Set(group.map((l) => l.ends[1]))
      const box = rectOf(frame)
      const source = rectOf(group[0]!.ends[0])
      const within = !!box && !!source && holds(box, { x: source.x + source.w / 2, y: source.y + source.h / 2 })
      return !within && grids.get(frame)?.every((c) => fed.has(c)) ? [{ id: `grid ${key}`, frame, lines: group }] : []
    })
    .sort((p, q) => q.lines.length - p.lines.length || area(p.frame) - area(q.frame) || (p.frame < q.frame ? -1 : 1))
  const taken = new Set<string>()
  return whole.filter((bundle) => {
    if (bundle.lines.some((l) => taken.has(l.id))) return false
    for (const l of bundle.lines) taken.add(l.id)
    return true
  })
}

/** World px from a card's edge to its ports' centres. */
export const PORT_OUT = 14
/** World px from a port's centre to the outer edge of the box its card draws with its ports (`withPorts`). */
const PORT_EDGE = CARD_CHROME.left - PORT_OUT
/** World px between the centres of two input ports. */
export const PORT_GAP = 32

/**
 * World px a wire's control points stand off its ends, at least: a short wire still leaves and arrives level. A wire
 * running back goes as far out of its output, and into its port, before it turns.
 */
const BEND = 60
/** World px a wire running back passes under the lower of the cards it joins, and off any other card it goes round. */
const UNDER = 40
/**
 * World px a wire running back may go farther than that to get round a card in its way, down or out to either side, at
 * most: past it, a card it cannot get round is crossed, which beats a loop off the window.
 */
const DETOUR = 200
/**
 * World px between the turns of wires into different ports, by port: two wires into one card, or from cards that stand
 * level, would otherwise turn on the same lines and run as one.
 */
const LANE = 10
/**
 * World px between wires out of one card that turn on the same side, past the LANEs of its four ports: without it, a
 * text feeding two pictures behind it ran both wires along one line and parted them only at the far end.
 */
const SPREAD = 4 * LANE
/** World px a wire keeps off the cards it passes, and the radius of the corners of one running back. */
const CLEAR = 8
const ROUND = 20
/** How many times a wire running back is moved on past a card in its way, at most. */
const ROUTES = 8
/** Straight pieces a wire is cut into to find the pointer's distance from it. */
const PIECES = 24

/**
 * The centre of a card's input port for `role`, on media `rect`, stacked down its left side: its three roles with the
 * middle one level with the media's middle, then its description's.
 */
export const inputPort = (rect: Rect, role: Socket): Point => ({
  x: rect.x - PORT_OUT,
  y: rect.y + rect.h / 2 + (slot(role) - 1) * PORT_GAP,
})

/** The centre of a card's output port, on media `rect`: right of it, level with its middle. */
export const outputPort = (rect: Rect): Point => ({ x: rect.x + rect.w + PORT_OUT, y: rect.y + rect.h / 2 })

/** A piece of a wire: its start, its two control points and its end. */
type Curve = readonly [Point, Point, Point, Point]
/** A wire: one curve, or a wire running back, the pieces of its U one after another. */
export type Path = readonly Curve[]

/** A wire from `a` to `b`: an S that leaves and arrives level, bending more the farther apart its ends stand. */
export function wireCurve(a: Point, b: Point): Curve {
  const d = Math.max(BEND, Math.abs(b.x - a.x) * 0.5)
  return [a, { x: a.x + d, y: a.y }, { x: b.x - d, y: b.y }, b]
}

/**
 * What a wire is routed round: what the cards at its ends draw, the cards that reach into `area`, and the open frames
 * there that hold neither end, which it goes round whole rather than through the gaps between their cards; and the
 * page's own controls floating over the window there (the tool rail, the ✦, the project's pill), as the camera has them
 * now, which a wire is never let run under where another way round keeps it clear of them.
 */
export interface Around {
  ends(): readonly [Rect, Rect]
  cardsIn(area: Rect): readonly Rect[]
  framesIn(area: Rect): readonly Rect[]
  chromeIn?(area: Rect): readonly Rect[]
}

/**
 * The wire from the output of the card whose media is `from` to its port for `role` on the card whose media is `to`.
 *
 * One that runs forward is an S, unless the S would cross a card on its way: then it runs out of its output, over or
 * under the cards in its way, whichever turns less, and into its port, its corners rounded.
 *
 * One that runs back, into a port left of where it leaves, turns the same way: out by BEND, across and in by BEND. It
 * crosses through the gap between its two cards where one stands wholly above the other, and else under the lower of
 * the two, a short U. As an S it ran behind the card it feeds, a loop that dropped as far as the cards stood apart left
 * the window, and a U under a card below ran through that card. Measuring what the cards draw costs a look at the page,
 * so only a wire that runs back asks for its ends.
 */
export const wireBetween = (from: Rect, to: Rect, role: Socket, around: Around, spread = 0): Path =>
  wireTo(outputPort(from), inputPort(to, role), around, slot(role) * LANE, spread)

/**
 * The wire from output port `a` to `b`, a card's input port or the edge of a grid, routed as `wireBetween` says; `lane`
 * is how far its turns stand off those of the wires into the other ports, and `spread` how far further out they stand
 * than those of the other wires out of the same card that turn inside it.
 */
function wireTo(a: Point, b: Point, around: Around, lane: number, spread = 0): Path {
  if (b.x >= a.x) {
    const s = wireCurve(a, b)
    // The cards at the ends hold the ports the S starts and ends at; those it may run past are the others.
    const area = curveBox([s])
    const inWay = [...around.framesIn(area), ...around.cardsIn(area).map(withPorts)].filter(
      (r) => !holds(r, a) && !holds(r, b) && crosses(s, r),
    )
    if (!inWay.length) return [s]
    const over = Math.min(...inWay.map((r) => r.y)) - UNDER
    const under = Math.max(...inWay.map((r) => r.y + r.h)) + UNDER
    const turn = (level: number) => Math.abs(a.y - level) + Math.abs(b.y - level)
    const down = turn(under) < turn(over)
    return route(a, b, down ? under + lane + spread : over - lane - spread, down, [], around, lane, spread)
  }
  const [source, target] = around.ends()
  const [upper, lower] = source.y <= target.y ? [source, target] : [target, source]
  const gap = lower.y - (upper.y + upper.h)
  // Crossing in the middle of the gap keeps the wire CLEAR of both cards, so a narrower gap is gone under instead. Going
  // round a frame in the way can take a crossing far off, so near a frame under the lower and over the upper are tried
  // too: the way that runs through the fewest cards and frames is taken, the shortest of those.
  const ways: [number, boolean][] = [
    ...(gap > 2 * CLEAR + 2 * (lane + spread) ? [[upper.y + upper.h + gap / 2 + lane + spread, true] as [number, boolean]] : []),
    [lower.y + lower.h + UNDER + lane + spread, true],
    [upper.y - UNDER - lane - spread, false],
  ]
  const way = ([level, down]: [number, boolean]) => route(a, b, level, down, [source, target], around, lane, spread)
  const first = way(ways[0]!)
  if (!crossings(first, around)) return first
  const scored = ways.map((w, i) => {
    const path = i ? way(w) : first
    return { path, crossed: crossings(path, around), long: path.reduce((sum, c) => sum + lengthOf(c), 0) }
  })
  return scored.reduce((best, w) => (w.crossed < best.crossed || (w.crossed === best.crossed && w.long < best.long) ? w : best)).path
}

/**
 * How many of the cards and frames round wire `c` it runs through; a control of the page's it runs under counts as
 * more than all of them, so a way that passes clear of the controls is taken over one that crosses a card fewer.
 */
function crossings(c: Path, around: Around): number {
  const area = curveBox(c)
  const through = (boxes: readonly Rect[]) => boxes.filter((r) => c.some((piece) => crosses(piece, r))).length
  return through([...around.framesIn(area), ...around.cardsIn(area)]) + 1000 * through(around.chromeIn?.(area) ?? [])
}

/**
 * The wire from output port `a` to input port `b` that leaves level, turns to cross at `level`, and arrives level: out
 * by BEND, across and in by BEND plus its `lane`. Each leg moves on past a card in its way, the crossing `down` or up,
 * by DETOUR at most, and past one of `ends` or a frame by as far as it takes, so a wire never runs through a card it
 * joins or through a frame it does not go into. The legs are measured with the ports hanging out of the cards, so the
 * wire never runs over one, the source's own included. Each leg stands `spread` further out than it would. A side that
 * turns under a control of the page's turns instead in the room between the control and its port, where there is any;
 * where there is none, the level the wire crosses at is left to keep it clear (`crossings`).
 */
function route(
  a: Point,
  b: Point,
  level: number,
  down: boolean,
  ends: readonly Rect[],
  around: Around,
  lane: number,
  spread: number,
): Path {
  let [right, across, left] = [a.x + BEND + spread, level, b.x - BEND - lane - spread]
  const [top, bottom] = [Math.min(a.y, b.y, level), Math.max(a.y, b.y, level)]
  const reach = { x: Math.min(left, right) - DETOUR, y: top - DETOUR, w: Math.abs(right - left) + 2 * DETOUR, h: bottom - top + 2 * DETOUR }
  const fixed = [...ends, ...around.framesIn(reach)]
  const boxes = [...fixed, ...around.cardsIn(reach)].map(withPorts)
  const chrome = around.chromeIn?.(reach) ?? []
  const near = (moved: number, from: number, i: number) => i < fixed.length || Math.abs(moved - from) <= DETOUR
  // Moving one leg on lengthens the others, which may then meet a card, so they are checked again until none moves.
  // Where a card the stub runs across leaves a gap by the port, the side turns in the middle of it, as between the
  // columns of a grid, whose cards stand closer than BEND.
  const [gapOut, gapIn] = [(r: Rect) => (a.x + PORT_EDGE + r.x) / 2, (r: Rect) => (r.x + r.w + b.x - PORT_EDGE) / 2]
  for (let round = 0; round < ROUTES; round++) {
    let moved = false
    for (const [i, r] of boxes.entries()) {
      // A card across the level a side turns off at stays crossed: going round it would take the stub through it.
      if (meets(r, [right, right], [a.y, across]) && !meets(r, [right, right], [a.y, a.y]) && near(r.x + r.w + UNDER, a.x + BEND, i)) {
        right = r.x + r.w + UNDER + spread
        moved = true
      } else if (meets(r, [right, right], [a.y, across]) && r.x - (a.x + PORT_EDGE) > 2 * CLEAR && gapOut(r) < right) {
        right = gapOut(r)
        moved = true
      }
      if (meets(r, [left, left], [b.y, across]) && !meets(r, [left, left], [b.y, b.y]) && near(r.x - UNDER, b.x - BEND, i)) {
        left = r.x - UNDER - lane - spread
        moved = true
      } else if (meets(r, [left, left], [b.y, across]) && b.x - PORT_EDGE - (r.x + r.w) > 2 * CLEAR && gapIn(r) > left) {
        left = gapIn(r)
        moved = true
      }
      const past = down ? r.y + r.h + UNDER + lane + spread : r.y - UNDER - lane - spread
      if (meets(r, [left, right], [across, across]) && near(past, level, i)) {
        across = past
        moved = true
      }
    }
    for (const r of chrome) {
      if (meets(r, [right, right], [a.y, across]) && r.x - (a.x + PORT_EDGE) > 2 * CLEAR && gapOut(r) < right) {
        right = gapOut(r)
        moved = true
      }
      if (meets(r, [left, left], [b.y, across]) && b.x - PORT_EDGE - (r.x + r.w) > 2 * CLEAR && gapIn(r) > left) {
        left = gapIn(r)
        moved = true
      }
    }
    if (!moved) break
  }
  return rounded([a, { x: right, y: a.y }, { x: right, y: across }, { x: left, y: across }, { x: left, y: b.y }, b])
}

/** Whether point `p` lies in box `r`. */
const holds = (r: Rect, p: Point): boolean => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h

/**
 * Whether curve `c` comes within CLEAR of box `r`, along the straight pieces it is cut into: a steep S steps farther
 * between its points than a frame's name is tall.
 */
function crosses(c: Curve, r: Rect): boolean {
  const near = { x: r.x - CLEAR, y: r.y - CLEAR, w: r.w + 2 * CLEAR, h: r.h + 2 * CLEAR }
  const points = Array.from({ length: PIECES + 1 }, (_, i) => along(c, i / PIECES))
  return points.some((p, i) => i > 0 && cuts(points[i - 1]!, p, near))
}

/** Whether the straight piece from `p` to `q` comes into box `r`, as the piece is clipped to it (Liang–Barsky). */
function cuts(p: Point, q: Point, r: Rect): boolean {
  let [from, to] = [0, 1]
  const [dx, dy] = [q.x - p.x, q.y - p.y]
  for (const [k, room] of [
    [-dx, p.x - r.x],
    [dx, r.x + r.w - p.x],
    [-dy, p.y - r.y],
    [dy, r.y + r.h - p.y],
  ] as const) {
    if (k === 0) {
      if (room < 0) return false
      continue
    }
    if (k < 0) from = Math.max(from, room / k)
    else to = Math.min(to, room / k)
    if (from > to) return false
  }
  return true
}

/** Card box `r` with the ports that hang out of either side of it. */
const withPorts = (r: Rect): Rect => ({ ...r, x: r.x - CARD_CHROME.left, w: r.w + CARD_CHROME.left + CARD_CHROME.right })

/** Whether the straight leg over `xs` and `ys` comes within CLEAR of box `r`. */
const meets = (r: Rect, xs: readonly [number, number], ys: readonly [number, number]): boolean =>
  Math.max(...xs) > r.x - CLEAR &&
  Math.min(...xs) < r.x + r.w + CLEAR &&
  Math.max(...ys) > r.y - CLEAR &&
  Math.min(...ys) < r.y + r.h + CLEAR

/** The point `d` px from `p` towards `q`. */
function toward(p: Point, q: Point, d: number): Point {
  const k = d / (Math.hypot(q.x - p.x, q.y - p.y) || 1)
  return { x: p.x + (q.x - p.x) * k, y: p.y + (q.y - p.y) * k }
}

/** The straight lines between `points`, their corners rounded to ROUND, or less where a leg is short. */
function rounded(points: readonly Point[]): Path {
  const line = (p: Point, q: Point): Curve[] => {
    const third = Math.hypot(q.x - p.x, q.y - p.y) / 3
    return third ? [[p, toward(p, q, third), toward(q, p, third), q]] : []
  }
  // The control points of a quarter circle stand this far along its tangents, as a share of its radius.
  const KAPPA = 0.5523
  const path: Curve[] = []
  let at = points[0]!
  for (let i = 1; i < points.length - 1; i++) {
    const [p, c, n] = [points[i - 1]!, points[i]!, points[i + 1]!]
    const r = Math.min(ROUND, Math.hypot(c.x - p.x, c.y - p.y) / 2, Math.hypot(n.x - c.x, n.y - c.y) / 2)
    const [enter, leave] = [toward(c, p, r), toward(c, n, r)]
    path.push(...line(at, enter), [enter, toward(enter, c, KAPPA * r), toward(leave, c, KAPPA * r), leave])
    at = leave
  }
  path.push(...line(at, points.at(-1)!))
  return path
}

/** The point at `t` (0–1) along curve `c`. */
function along(c: Curve, t: number): Point {
  const u = 1 - t
  const [k0, k1, k2, k3] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t]
  return { x: k0 * c[0].x + k1 * c[1].x + k2 * c[2].x + k3 * c[3].x, y: k0 * c[0].y + k1 * c[1].y + k2 * c[2].y + k3 * c[3].y }
}

/** About how long curve `c` is: halfway between its chord and the line through its control points. */
function lengthOf(c: Curve): number {
  const d = (p: Point, q: Point) => Math.hypot(q.x - p.x, q.y - p.y)
  return (d(c[0], c[3]) + d(c[0], c[1]) + d(c[1], c[2]) + d(c[2], c[3])) / 2
}

/** The point `t` (0–1) of the way along path `p`, by length. */
function pointOn(p: Path, t: number): Point {
  const lengths = p.map(lengthOf)
  let left = t * lengths.reduce((sum, l) => sum + l, 0)
  for (const [i, c] of p.entries()) {
    const l = lengths[i]!
    if (left <= l || i === p.length - 1) return along(c, l ? Math.min(1, left / l) : 0)
    left -= l
  }
  return p[0]![0]
}

export const wireMiddle = (p: Path): Point => pointOn(p, 0.5)

/** Where along a wire its label may sit: from its middle out to either end, nearest first. */
const LABEL_AT = [0.5, ...Array.from({ length: 24 }, (_, i) => [0.48 - i * 0.02, 0.52 + i * 0.02]).flat()]

/**
 * Where on wire `c` its label, `pad` world px out from its middle each way, goes: the point nearest the middle where it
 * covers the least of `cards`, the boxes the cards near it draw, with their ports hanging out of either side, so it sits
 * on a stretch of the wire that shows (wires run under the cards) and not on a title or a control. A wire threading a
 * grid may have no stretch quite clear; there the label still covers as little as it can, rather than the middle,
 * which may be a title.
 */
export function labelSpot(c: Path, cards: readonly Rect[], pad: { x: number; y: number }): Point {
  const boxes = cards.map(withPorts)
  const covered = (p: Point) => {
    const label = { x: p.x - pad.x, y: p.y - pad.y, w: 2 * pad.x, h: 2 * pad.y }
    return boxes.reduce((sum, b) => sum + overlap(label, b), 0)
  }
  const spots = LABEL_AT.map((t) => pointOn(c, t))
  const cover = spots.map(covered)
  return spots[cover.indexOf(Math.min(...cover))]!
}

/** The area boxes `a` and `b` share. */
const overlap = (a: Rect, b: Rect): number =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))

/** A box the wire lies within: it never leaves the box round its ends and control points. */
function curveBox(c: Path): Rect {
  let x = Infinity
  let y = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const piece of c) {
    for (const p of piece) {
      x = Math.min(x, p.x)
      y = Math.min(y, p.y)
      right = Math.max(right, p.x)
      bottom = Math.max(bottom, p.y)
    }
  }
  return { x, y, w: right - x, h: bottom - y }
}

/** How far `p` is from wire `c`, along the straight pieces each of its curves is cut into. */
export function distanceTo(c: Path, p: Point): number {
  let best = Infinity
  for (const curve of c) {
    let a = curve[0]
    for (let i = 1; i <= PIECES; i++) {
      const b = along(curve, i / PIECES)
      const dx = b.x - a.x
      const dy = b.y - a.y
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)))
      best = Math.min(best, Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y))
      a = b
    }
  }
  return best
}

/** A wire as painted: a line's, or a grid's one wire (`line` then stands for it), into `cells`. */
interface Drawn {
  line: Line
  curve: Path
  box: Rect
  cells?: readonly string[]
}

/**
 * The document's wires and the draft's, each between its ends as drawn now. A grid shows one wire to its frame unless
 * a cell, its source or one of the wires is hovered or selected. A wire with a warning always shows on its own.
 */
export function routeWires(state: WireLayout, camera: Camera, card: string | null, hovered: string | null) {
  const { lines, rectOf, selected, wire, invalid } = state
  const near = (id: string) => id === card || selected.has(id)
  // One of them hovered keeps them showing as the pointer leaves the card for that wire, to pick it.
  const closed = bundles(lines, state.grids, rectOf).filter(
    (b) => !b.lines.some((l) => invalid?.has(l.id) || near(l.from) || near(l.ends[0]) || near(l.to) || l.id === wire || l.id === hovered),
  )
  const hidden = new Set(closed.flatMap((b) => b.lines.map((l) => l.id)))
  // Each wire between its ends as drawn now, and where it arrives: a port, or for a grid's one wire the frame's edge.
  const ends = [
    ...lines
      .filter((line) => !hidden.has(line.id))
      .map((line) => {
        const a = rectOf(line.ends[0]) ?? line.a
        const b = line.real ? (rectOf(line.ends[1]) ?? line.b) : line.b
        return { line, a, b, start: outputPort(a), end: inputPort(b, line.role), cells: undefined }
      }),
    ...closed.flatMap(({ id, frame, lines: group }) => {
      const first = group[0]!
      const box = rectOf(frame)
      if (!box) return []
      const line = { ...first, id, to: frame, ends: [first.ends[0], frame] as const }
      const a = rectOf(first.ends[0]) ?? first.a
      const end = { x: box.x, y: box.y + box.h / 2 + (slot(first.role) - 1) * PORT_GAP }
      return [{ line, a, b: box, start: outputPort(a), end, cells: group.map((l) => l.to) }]
    }),
  ]
  // Each wire running back ends further out than the ones nearer its source, so they nest rather than cross or run as one.
  const spread = new Map<string, number>()
  const back = ends.filter((w) => w.end.x < w.start.x)
  for (const group of Map.groupBy(back, (w) => w.line.ends[0]).values()) {
    group.sort((p, q) => q.end.x - p.end.x || p.end.y - q.end.y).forEach((w, i) => spread.set(w.line.id, i * SPREAD))
  }

  // The controls stay fixed on screen; all wires, including the one being dragged, see them under the same camera.
  const chrome = state.chrome.map((r) => ({ ...toWorld(camera, r), w: r.w / camera.z, h: r.h / camera.z }))
  const middle = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 })
  const around = (from: string, a: Rect, to: string | null, b: Rect): Around => ({
    ends: () => [state.boxOf(from) ?? a, (to !== null && state.boxOf(to)) || b],
    cardsIn: (area) => state.cardsIn(area),
    // A frame either end is in is the wire's to go into, so only the others are in its way.
    framesIn: (area) => state.framesIn(area).filter((f) => !holds(f, middle(a)) && !holds(f, middle(b))),
    chromeIn: (area) => chrome.filter((r) => intersects(r, area)),
  })
  const paths = ends.map(({ line, a, b, start, end, cells }): Drawn => {
    const obstacles = around(line.ends[0], a, line.real ? line.ends[1] : null, b)
    const curve = wireTo(start, end, obstacles, slot(line.role) * LANE, spread.get(line.id))
    return { line, curve, box: curveBox(curve), cells }
  })
  return { paths, around }
}
