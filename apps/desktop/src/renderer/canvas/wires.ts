/**
 * The ports of the node cards and the wires between them: where a port is, how a wire runs and where a dragged one
 * lands, and the wires themselves, drawn on the ground's one screen canvas under the cards and hit-tested here, so no
 * element stands for a wire and a pan or a drag renders nothing.
 */
import type { ProjectDocument } from '@picreation/core'
import { inputSlot, modelInputs, PROMPT, readImage, roleName, sockets, type Offering, type Socket } from '@picreation/kernel/shared/image'
import type { Draft } from '../actions'
import { roleHue } from '@picreation/kernel/shared/roles'
import { OWN_PROMPT, type TextMode } from '@picreation/kernel/shared/text'
import { toScreen, toWorld, type Camera, type Point, type Rect } from './camera'
import { CARD_CHROME, draftRect, intersects, slot } from './geometry'
import type { Tier } from './lod'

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

/** The pictures in each open frame, by frame. */
type Grids = ReadonlyMap<string, readonly string[]>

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
      groups.set(key, { frame, lines: [...(groups.get(key)?.lines ?? []), line] })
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
const PORT_OUT = 14
/** World px from a port's centre to the outer edge of the box its card draws with its ports (`withPorts`). */
const PORT_EDGE = CARD_CHROME.left - PORT_OUT
/** World px between the centres of two input ports. */
const PORT_GAP = 32
/** Screen px within which a wire being dragged snaps to a port it may take. */
const PORT_SNAP = 48
/** Screen px within which the pointer is on a wire. */
const WIRE_HIT = 8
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
  const xs = c.flatMap((piece) => piece.map((p) => p.x))
  const ys = c.flatMap((piece) => piece.map((p) => p.y))
  const [x, y] = [Math.min(...xs), Math.min(...ys)]
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

/** How far `p` is from wire `c`, along the straight pieces each of its curves is cut into. */
function distanceTo(c: Path, p: Point): number {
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
export interface WireState {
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
  /** The wire being dragged out of a port, as the press is now; it moves outside React. */
  drawing(): Drawing | null
  /** The tier each card is drawn at: a wire's mid-label shows only while the card it feeds is drawn in full. */
  tierOf(id: string): Tier | undefined
  /** The cards a run is under way in, whose wires show what they take flowing in; none while nothing may move. */
  flowing: ReadonlySet<string>
  /** Whether a wire being dragged springs to a port it snaps to; while nothing may move, it jumps there. */
  springs: boolean
}

/** A wire as painted: a line's, or a grid's one wire (`line` then stands for it), into `cells`. */
interface Drawn {
  line: Line
  curve: Path
  cells?: readonly string[]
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
  /** The card the pointer is over: a grid's cells show their own wires while it is their source or one of them. */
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
  private readonly listeners = new Set<() => void>()
  private readonly labels = new Map<string, HTMLElement>()
  /** Counts the changes, so the ground paints again after one and not otherwise. */
  version = 0

  set(state: WireState): void {
    this.state = state
    this.changed()
  }

  /** Something the wires are drawn from moved: a card dragged or gliding, or the wire being drawn. */
  readonly changed = (): void => {
    this.version++
    for (const listener of this.listeners) listener()
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /**
   * The document's wires and the draft's, each between its ends as drawn now. The lines into a grid run as one wire to
   * its frame's left edge, level with their role's port, with the cells' ports showing they are fed; each cell's own
   * shows while their source or one of the cells is hovered or selected, or one of them is the wire hovered or selected.
   */
  private drawn(): Drawn[] {
    const { lines, rectOf, selected, wire } = this.state
    const near = (id: string) => id === this.card || selected.has(id)
    // One of them hovered keeps them showing as the pointer leaves the card for that wire, to pick it.
    const closed = bundles(lines, this.state.grids, rectOf).filter(
      (b) =>
        !b.lines.some(
          (l) => this.state.invalid?.has(l.id) || near(l.from) || near(l.ends[0]) || near(l.to) || l.id === wire || l.id === this.hovered,
        ),
    )
    const hidden = new Set(closed.flatMap((b) => b.lines.map((l) => l.id)))
    // Each wire between its ends as drawn now, and where it arrives: a port, or for a grid's one wire the frame's edge.
    const ends = [
      ...lines
        .filter((line) => !hidden.has(line.id))
        .map((line) => {
          const b = line.real ? (rectOf(line.ends[1]) ?? line.b) : line.b
          return { line, a: rectOf(line.ends[0]) ?? line.a, b, end: inputPort(b, line.role), cells: undefined }
        }),
      ...closed.flatMap(({ id, frame, lines: [first, ...rest] }) => {
        const box = rectOf(frame)
        if (!first || !box) return []
        const line = { ...first, id, to: frame, ends: [first.ends[0], frame] as const }
        const end = { x: box.x, y: box.y + box.h / 2 + (slot(first.role) - 1) * PORT_GAP }
        return [{ line, a: rectOf(first.ends[0]) ?? first.a, b: box, end, cells: [first, ...rest].map((l) => l.to) }]
      }),
    ]
    // The wires running back out of one card stand apart, the one to the nearest end innermost: each that ends further
    // left turns outside those that end nearer, so they nest rather than cross or run as one.
    const spread = new Map<string, number>()
    const back = ends.filter((w) => w.end.x < outputPort(w.a).x)
    for (const group of Map.groupBy(back, (w) => w.line.ends[0]).values()) {
      group.sort((p, q) => q.end.x - p.end.x || p.end.y - q.end.y).forEach((w, i) => spread.set(w.line.id, i * SPREAD))
    }
    return ends.map(({ line, a, b, end, cells }): Drawn => {
      const around = this.around(line.ends[0], a, line.real ? line.ends[1] : null, b)
      const out = spread.get(line.id) ?? 0
      return cells
        ? { line, curve: wireTo(outputPort(a), end, around, slot(line.role) * LANE, out), cells }
        : { line, curve: wireBetween(a, b, line.role, around, out) }
    })
  }

  /**
   * What a wire between `from` on `a` and `to` (none for the draft's) on `b` routes round, as the cards draw now. A frame
   * either end is in is the wire's to go into, so only the others are in its way.
   */
  private around(from: string, a: Rect, to: string | null, b: Rect): Around {
    const middle = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 })
    const { z } = this.camera
    return {
      ends: () => [this.state.boxOf(from) ?? a, (to !== null && this.state.boxOf(to)) || b],
      cardsIn: (area) => this.state.cardsIn(area),
      framesIn: (area) => this.state.framesIn(area).filter((f) => !holds(f, middle(a)) && !holds(f, middle(b))),
      chromeIn: (area) =>
        this.state.chrome.map((r) => ({ ...toWorld(this.camera, r), w: r.w / z, h: r.h / z })).filter((r) => intersects(r, area)),
    }
  }

  private lit(line: Line): boolean {
    const { selected, wire } = this.state
    return line.id === wire || line.id === this.hovered || selected.has(line.from) || selected.has(line.to)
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
    this.camera = camera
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
    const drawn = this.drawn()
    for (const { line, curve, cells = [line.to] } of drawn) {
      if (line.id === drawing?.rewire || !intersects(curveBox(curve), seen)) continue
      const lit = this.lit(line)
      if (this.state.invalid?.has(line.id)) {
        stroke(curve, tokens.warning, lit ? 2.5 : 1.5, [6, 5])
        continue
      }
      stroke(curve, `oklch(${lit ? tokens.lit : tokens.rest} ${roleHue[line.role]})`, lit ? 2.5 : 1.5, line.real ? [] : [6, 5])
      if (line.real && cells.some((id) => this.state.flowing.has(id)))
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
        : wireBetween(from, target, drawing.zone, this.around(drawing.from, from, drawing.target, target))
      this.end = curve.at(-1)?.[3] ?? end
      stroke(curve, `oklch(${tokens.lit} ${roleHue[drawing.zone]})`, 2.5)
    }
    for (const { line, curve } of drawn) {
      const label = this.labels.get(line.id)
      if (!label) continue
      const pad = { x: label.offsetWidth / 2 / z, y: label.offsetHeight / 2 / z }
      const box = curveBox(curve)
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
    let best: { id: string; d: number } | null = null
    // A grid's one wire is no line of the document's to pick; its cells' own show from the cards.
    for (const { line, curve, cells } of this.drawn()) {
      if (!line.real || cells) continue
      const box = curveBox(curve)
      if (!intersects({ x: box.x - reach, y: box.y - reach, w: box.w + 2 * reach, h: box.h + 2 * reach }, { ...world, w: 0, h: 0 }))
        continue
      const d = distanceTo(curve, world)
      if (d <= reach && (!best || d < best.d)) best = { id: line.id, d }
    }
    return best?.id ?? null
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
    this.changed()
  }

  /** The pointer is over card `id`, or over none (null). */
  hoverCard(id: string | null): void {
    if (id === this.card) return
    this.card = id
    this.changed()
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
    if (el) this.changed()
  }
}
