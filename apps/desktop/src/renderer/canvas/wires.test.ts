import type { Recipe, Socket } from '@picreation/kernel/shared/image'
import { afterEach, expect, it, vi } from 'vitest'
import { toScreen, type Camera, type Rect } from './camera'
import { intersects } from './geometry'
import { labelSpot, outputPort, wireBetween, wireCurve, wireMiddle, type Path } from './wireRoutes'
import { inputPort, inputsByNode, landOn, lines, readInputs, Wires, type Line, type PortTarget, type WireState } from './wires'

/** Card `b` at 400,0, 320 by 240, taking a reference, a picture to redraw, a layout and a description; its ports sit at x 386. */
const b: PortTarget = { id: 'b', rect: { x: 400, y: 0, w: 320, h: 240 }, ports: ['reference', 'init', 'control', 'prompt'] }
const portOf = (role: Socket) => inputPort(b.rect, role)
const every = () => true

it('a line into each new picture, being written or being made, ends where that picture will be', () => {
  const recipe = { width: 512, height: 512 } as Recipe
  const into = (x: number) => ({ at: { x, y: 160 }, recipe, inputs: [{ from: 'b', role: 'reference' as const }] })
  const drawn = lines({ nodes: {}, edges: {} }, new Map(), () => b.rect, [into(1160), into(2160)])
  expect(drawn.map((l) => [l.from, l.a, l.b])).toEqual([
    ['b', b.rect, { x: 1000, y: 0, w: 320, h: 320 }],
    ['b', b.rect, { x: 2000, y: 0, w: 320, h: 320 }],
  ])
})

it.each<
  [string, { x: number; y: number }, number, (id: string, role: Socket) => boolean, string | null, { target: string | null; zone: Socket }]
>([
  ['on the nearest port it may take', { x: 380, y: portOf('init').y + 10 }, 1, every, null, { target: 'b', zone: 'init' }],
  [
    'below the lowest port, the description’s, within reach of it',
    { x: 386, y: portOf('prompt').y + 30 },
    1,
    (_, r) => r === 'prompt',
    null,
    { target: 'b', zone: 'prompt' },
  ],
  [
    'past the port it may not take, on the next one in reach',
    portOf('init'),
    1,
    (_, r) => r !== 'init',
    null,
    { target: 'b', zone: 'reference' },
  ],
  [
    'on no port farther off than 48 px on screen',
    { x: 386 - 60, y: portOf('init').y },
    1,
    every,
    null,
    { target: null, zone: 'reference' },
  ],
  [
    'on a port as far off in the world when zoomed out to half',
    { x: 386 - 60, y: portOf('init').y },
    0.5,
    every,
    null,
    { target: 'b', zone: 'init' },
  ],
  [
    'over a card, out of its ports’ reach, on its first port it may take',
    { x: 600, y: 200 },
    1,
    (_, r) => r === 'control',
    'b',
    { target: 'b', zone: 'control' },
  ],
  [
    'over a card that may take it on none, on its first port, to say why',
    { x: 600, y: 200 },
    1,
    () => false,
    'b',
    { target: 'b', zone: 'reference' },
  ],
  ['over a node with no ports, on the node, which then says why', { x: 0, y: 0 }, 1, every, 'note', { target: 'note', zone: 'reference' }],
])('a wire dragged lands %s', (_, at, z, takes, over, landing) => {
  expect(landOn(at, z, [b], over, takes)).toEqual(landing)
})

it('a card reads the lines into each of its ports, in the order the document has them', () => {
  const edge = (id: string, to: string, port: string) => ({ id, from: { node: 'x', port: 'out' }, to: { node: to, port } })
  const edges = {
    e1: edge('e1', 'b', 'reference'),
    e2: edge('e2', 'c', 'init'),
    e3: edge('e3', 'b', 'control'),
    e4: edge('e4', 'b', 'reference'),
  }
  expect(readInputs(inputsByNode(edges).get('b') ?? '')).toEqual(
    new Map([
      ['reference', ['e1', 'e4']],
      ['control', ['e3']],
    ]),
  )
})

it.each([
  ['far apart, by half the distance', { x: 0, y: 0 }, { x: 400, y: 100 }, 200],
  ['close together, by no less than 60 world px', { x: 0, y: 0 }, { x: 40, y: 100 }, 60],
])('a wire leaves and arrives level, bending %s', (_, a, end, bend) => {
  expect(wireCurve(a, end)).toEqual([a, { x: a.x + bend, y: a.y }, { x: end.x - bend, y: end.y }, end])
})

/** The points of each curve of wire `c`, cut into 48 pieces. */
const pointsOf = (c: Path) =>
  c.flatMap((curve) =>
    Array.from({ length: 49 }, (_, i) => {
      const t = i / 48
      const k = [(1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t ** 2, t ** 3]
      return { x: k.reduce((s, w, j) => s + w * curve[j]!.x, 0), y: k.reduce((s, w, j) => s + w * curve[j]!.y, 0) }
    }),
  )
const inside = (p: { x: number; y: number }, r: Rect) => p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h
/** What a card on media `r` draws: its title row above, and `below` px under it, its prompt or its control row. */
const drawnOf = (r: Rect, below = 40): Rect => ({ x: r.x, y: r.y - 28, w: r.w, h: r.h + 28 + below })
const high = { x: 0, y: 0, w: 320, h: 240 }
/** A wire running back from `from` into `b`'s reference port, routed round the cards at its ends and `others`. */
const backFrom = (from: Rect, below = 40, others: Rect[] = []) => {
  const ends = [drawnOf(from), drawnOf(b.rect, below)] as const
  return { ends, wire: wireBetween(from, b.rect, 'reference', { ends: () => ends, cardsIn: () => others, framesIn: () => [] }) }
}

const backward: [string, Rect, number][] = [
  ['beside it, under the control row of the card it feeds', { x: 900, y: 40, w: 320, h: 240 }, 190],
  ['from a card below and right of it', { x: 500, y: 420, w: 320, h: 240 }, 40],
  ['from a card far above and right of it', { x: 900, y: -700, w: 320, h: 240 }, 190],
  ['from a card far below and right of it', { x: 900, y: 600, w: 320, h: 240 }, 190],
  ['from a card under it in its column', { x: 400, y: 400, w: 320, h: 240 }, 40],
  ['from a card above it whose output stands over the card it feeds', { x: 150, y: -400, w: 320, h: 240 }, 190],
]

it.each(backward)('a wire running back, %s, passes clear of both cards', (_, from, below) => {
  const { ends, wire } = backFrom(from, below)
  expect(pointsOf(wire).filter((p) => ends.some((r) => inside(p, r)))).toEqual([])
})

it.each(backward)('a wire running back, %s, dips no more than 60 px under the lower card', (_, from, below) => {
  const { ends, wire } = backFrom(from, below)
  const lowest = Math.max(...pointsOf(wire).map((p) => p.y))
  expect(lowest).toBeLessThanOrEqual(Math.max(...ends.map((r) => r.y + r.h)) + 60)
})

it('a wire running back goes round a card that stands between its ends', () => {
  const between = { x: 760, y: 340, w: 100, h: 120 }
  const { wire } = backFrom({ x: 900, y: 40, w: 320, h: 240 }, 40, [between])
  expect(pointsOf(wire).filter((p) => inside(p, between))).toEqual([])
})

it('a wire running back past a frame it does not go into goes round the frame, not between its cards', () => {
  // A text below and right of a grid feeds a picture left of the grid's top: the gap between them is the grid's.
  const grid = { x: 800, y: -40, w: 900, h: 600 }
  const cell = drawnOf({ x: 1100, y: 300, w: 240, h: 160 })
  const from = { x: 1300, y: 700, w: 320, h: 80 }
  const ends = [drawnOf(from), drawnOf(b.rect)] as const
  const wire = wireBetween(from, b.rect, 'prompt', { ends: () => ends, cardsIn: () => [...ends, cell], framesIn: () => [grid] })
  expect(pointsOf(wire).filter((p) => inside(p, grid) || inside(p, cell))).toEqual([])
})

it('two wires running back into different ports of one card, from cards that stand level, turn on lines of their own', () => {
  const legs = (['init', 'prompt'] as const).map((role, i) => {
    const from = { x: 900 + i * 400, y: 600, w: 320, h: 240 }
    const ends = [drawnOf(from), drawnOf(b.rect)] as const
    const wire = wireBetween(from, b.rect, role, { ends: () => ends, cardsIn: () => ends, framesIn: () => [] })
    // Where it crosses, its longest level stretch, and where it comes down to its port, its leftmost upright one.
    const level = wire.filter((c) => c[0].y === c[3].y).sort((p, q) => Math.abs(q[3].x - q[0].x) - Math.abs(p[3].x - p[0].x))
    const upright = wire.filter((c) => c[0].x === c[3].x && c[0].y !== c[3].y)
    return { across: level[0]![0].y, down: Math.min(...upright.map((c) => c[0].x)) }
  })
  expect(legs[0]!.across).not.toBe(legs[1]!.across)
  expect(legs[0]!.down).not.toBe(legs[1]!.down)
})

it('a wire running back takes another way round rather than run under a control floating over the window', () => {
  const from = { x: 900, y: 600, w: 320, h: 240 }
  const ends = [drawnOf(from), drawnOf(b.rect)] as const
  // Over the gap between the two cards, where the wire would cross, as the project's pill can stand.
  const pill = { x: 600, y: 380, w: 600, h: 100 }
  const wire = wireBetween(from, b.rect, 'reference', {
    ends: () => ends,
    cardsIn: () => ends,
    framesIn: () => [],
    chromeIn: (area) => [pill].filter((r) => intersects(r, area)),
  })
  expect(pointsOf(wire).filter((p) => inside(p, pill))).toEqual([])
})

it('a wire running back into a card just right of the tool rail comes down between the rail and the card', () => {
  const from = { x: 900, y: 600, w: 320, h: 240 }
  const ends = [drawnOf(from), drawnOf(b.rect)] as const
  // The rail, from the window's top to its bottom, ending 44 px short of the ports of the card the wire feeds.
  const rail = { x: 200, y: -1000, w: 130, h: 3000 }
  const wire = wireBetween(from, b.rect, 'reference', {
    ends: () => ends,
    cardsIn: () => ends,
    framesIn: () => [],
    chromeIn: (area) => [rail].filter((r) => intersects(r, area)),
  })
  expect(pointsOf(wire).filter((p) => inside(p, rail))).toEqual([])
})

it('a wire running back from a card that reaches left past the port it feeds keeps off that card’s own ports', () => {
  const from = { x: 340, y: 400, w: 320, h: 240 }
  const ports = (['reference', 'init', 'control', 'prompt'] as const).map((role) => {
    const p = inputPort(from, role)
    return { x: p.x - 12, y: p.y - 12, w: 24, h: 24 }
  })
  const { wire } = backFrom(from)
  expect(pointsOf(wire).filter((p) => ports.some((r) => inside(p, r)))).toEqual([])
})

it('a wire running forward goes round a card on the straight way between its ends', () => {
  const from = { x: -800, y: 0, w: 320, h: 240 }
  const between = drawnOf({ x: -200, y: 0, w: 320, h: 240 })
  const ends = [drawnOf(from), drawnOf(b.rect)]
  const wire = wireBetween(from, b.rect, 'reference', {
    ends: () => [ends[0]!, ends[1]!],
    cardsIn: () => [...ends, between],
    framesIn: () => [],
  })
  expect(pointsOf(wire).filter((p) => [between, ...ends].some((r) => inside(p, r)))).toEqual([])
})

it('a wire running forward runs as an S, without measuring the cards', () => {
  const from = { x: -500, y: 40, w: 320, h: 240 }
  const ends = vi.fn(() => [from, b.rect] as const)
  expect([wireBetween(from, b.rect, 'reference', { ends, cardsIn: () => [], framesIn: () => [] }), ends.mock.calls.length]).toEqual([
    [wireCurve(outputPort(from), inputPort(b.rect, 'reference'))],
    0,
  ])
})

it('two wires running back out of one text into two pictures each turn on lines of their own, nested', () => {
  // A text below and right of two pictures that stand side by side, wired into both 文 ports.
  const boxes: Record<string, Rect> = { t: { x: 1400, y: 700, w: 320, h: 120 }, p: { x: 0, y: 0, w: 320, h: 240 }, q: b.rect }
  const into = (id: string, to: string): Line => ({
    id,
    from: 't',
    to,
    a: boxes.t!,
    b: boxes[to]!,
    ends: ['t', to],
    role: 'prompt',
    real: true,
  })
  const wires = new Wires()
  const paths: Path[] = []
  wires.set({
    lines: [into('e1', 'p'), into('e2', 'q')],
    rectOf: (id) => boxes[id] ?? null,
    boxOf: (id) => (boxes[id] ? drawnOf(boxes[id]) : null),
    cardsIn: () => Object.values(boxes).map((r) => drawnOf(r)),
    framesIn: () => [],
    chrome: [],
    grids: new Map(),
    selected: new Set(),
    wire: null,
    drawing: () => null,
    tierOf: () => 'full',
    flowing: new Set(),
    springs: false,
  })
  let path: Path[number][] = []
  let last = { x: 0, y: 0 }
  const ctx = {
    canvas: { width: 2000, height: 1200 },
    setLineDash: () => undefined,
    stroke: () => void paths.push(path),
    setTransform: () => undefined,
    beginPath: () => undefined,
    moveTo: (x: number, y: number) => {
      last = { x, y }
      path = []
    },
    bezierCurveTo: (x1: number, y1: number, x2: number, y2: number, x: number, y: number) => {
      path.push([last, { x: x1, y: y1 }, { x: x2, y: y2 }, { x, y }])
      last = { x, y }
    },
  } as unknown as CanvasRenderingContext2D
  wires.paint(ctx, { x: 0, y: 0, z: 1 }, 1, { lit: 'L', rest: 'R', free: 'F', warning: 'W' })
  // The straight stretches of each wire, level or upright, but the stub out of the port both leave by.
  const out = outputPort(boxes.t!)
  const stretches = (p: Path) => p.filter((c) => (c[0].x === c[3].x || c[0].y === c[3].y) && c[0].x !== out.x)
  const [toP = [], toQ = []] = paths.map(stretches)
  const along = (c: Path[number], d: Path[number]) => {
    const level = c[0].y === c[3].y
    const [lo, hi] = level
      ? [(e: typeof c) => Math.min(e[0].x, e[3].x), (e: typeof c) => Math.max(e[0].x, e[3].x)]
      : [(e: typeof c) => Math.min(e[0].y, e[3].y), (e: typeof c) => Math.max(e[0].y, e[3].y)]
    const same = level ? d[0].y === d[3].y && d[0].y === c[0].y : d[0].x === d[3].x && d[0].x === c[0].x
    return same && Math.min(hi(c), hi(d)) - Math.max(lo(c), lo(d)) > 0
  }
  expect(toP.filter((c) => toQ.some((d) => along(c, d)))).toEqual([])
})

/** Picture `a` at the origin feeding card `b` as a reference, and picture `c` feeding it a layout. */
const rects: Record<string, Rect> = { a: { x: 0, y: 0, w: 200, h: 240 }, b: b.rect, c: { x: 0, y: 1000, w: 200, h: 240 } }
const line = (id: string, from: string, role: Socket, real = true): Line => ({
  id,
  from,
  to: 'b',
  a: rects[from] as Rect,
  b: b.rect,
  ends: [from, 'b'],
  role,
  real,
})

/** The wires of `lines`, painted at `camera` on a 1000 by 800 window, with each stroke they made. */
function painted(lines: Line[], state: Partial<WireState> = {}, camera: Camera = { x: 0, y: 0, z: 1 }) {
  const wires = new Wires()
  const scene: WireState = {
    lines,
    rectOf: (id) => rects[id] ?? null,
    boxOf: (id) => rects[id] ?? null,
    cardsIn: () => Object.values(rects),
    framesIn: () => [],
    chrome: [],
    grids: new Map(),
    selected: new Set(),
    wire: null,
    drawing: () => null,
    tierOf: () => 'full',
    flowing: new Set(),
    springs: false,
    ...state,
  }
  wires.set(scene)
  const strokes: { colour: string; width: number; dashed: boolean }[] = []
  /** Where each stroke ended, and the wire it drew. */
  const ends: { x: number; y: number }[] = []
  const paths: Path[] = []
  let path: Path[number][] = []
  let last = { x: 0, y: 0 }
  const pen = { strokeStyle: '', lineWidth: 0, dash: [] as number[] }
  const ctx = {
    canvas: { width: 1000, height: 800 },
    set strokeStyle(c: string) {
      pen.strokeStyle = c
    },
    set lineWidth(w: number) {
      pen.lineWidth = w
    },
    setLineDash: (d: number[]) => (pen.dash = d),
    stroke: () => {
      strokes.push({ colour: pen.strokeStyle, width: pen.lineWidth * camera.z, dashed: pen.dash.length > 0 })
      ends.push(last)
      paths.push(path)
    },
    setTransform: () => undefined,
    beginPath: () => undefined,
    moveTo: (x: number, y: number) => {
      last = { x, y }
      path = []
    },
    bezierCurveTo: (x1: number, y1: number, x2: number, y2: number, x: number, y: number) => {
      path.push([last, { x: x1, y: y1 }, { x: x2, y: y2 }, { x, y }])
      last = { x, y }
    },
  } as unknown as CanvasRenderingContext2D
  const repaint = (at: Camera) => wires.paint(ctx, at, 1, { lit: 'L', rest: 'R', free: 'F', warning: 'W' })
  repaint(camera)
  return { wires, strokes, ends, paths, repaint, scene }
}

it('paints each wire in its role’s rest colour, a wire of a selected card lit and wider, a draft’s dashed', () => {
  const { strokes } = painted([line('e1', 'a', 'reference'), line('e2', 'c', 'control'), line('d', 'a', 'init', false)], {
    selected: new Set(['c']),
  })
  expect(strokes).toEqual([
    { colour: 'oklch(R 265)', width: 1.5, dashed: false },
    { colour: 'oklch(L 165)', width: 2.5, dashed: false },
    { colour: 'oklch(R 40)', width: 1.5, dashed: true },
  ])
})

it('traces the card under the pointer until a selection pins a different path', () => {
  const { wires, repaint, scene, strokes } = painted([line('e1', 'a', 'reference'), line('e2', 'c', 'control')])
  const trace = (id: string) => {
    wires.hoverCard(id)
    repaint({ x: 0, y: 0, z: 1 })
    return strokes.slice(-2).map((s) => s.colour)
  }
  expect(trace('b')).toEqual(['oklch(L 265)', 'oklch(L 165)'])
  expect(trace('a')).toEqual(['oklch(L 265)', 'oklch(R 165)'])
  wires.set({ ...scene, selected: new Set(['a']) })
  expect(trace('c')).toEqual(['oklch(L 265)', 'oklch(R 165)'])
})

it('paints no wire out of view', () => {
  expect(painted([line('e1', 'a', 'reference')], {}, { x: 5000, y: 0, z: 1 }).strokes).toEqual([])
})

it('paints the wire being drawn dashed until it snaps to a port, then lit in that port’s colour', () => {
  const free = painted([], { drawing: () => ({ from: 'a', at: { x: 300, y: 300 }, target: null, zone: 'reference' }) })
  const snapped = painted([], { drawing: () => ({ from: 'a', at: { x: 300, y: 300 }, target: 'b', zone: 'control' }) })
  expect([free.strokes, snapped.strokes]).toEqual([
    [{ colour: 'F', width: 1.5, dashed: true }],
    [{ colour: 'oklch(L 165)', width: 2.5, dashed: false }],
  ])
})

it.each<[string, boolean, number, number, boolean]>([
  ['at the pointer as it snaps', true, 0, 0, true],
  // Starry's spring overshoots a little before it settles.
  ['a little past the port halfway', true, 80, 1.01417, true],
  ['at the port after 160 ms', true, 160, 1, false],
  ['at the port at once while nothing may move', false, 0, 1, false],
])('the end of a wire dragged onto a port is %s', (_, springs, ms, k, flows) => {
  let now = 1000
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const at = { x: 300, y: 300 }
  let target: string | null = null
  const { wires, ends, repaint } = painted([], { springs, drawing: () => ({ from: 'a', at, target, zone: 'control' }) })
  target = 'b'
  repaint({ x: 0, y: 0, z: 1 })
  now += ms
  repaint({ x: 0, y: 0, z: 1 })
  clock.mockRestore()
  const port = inputPort(b.rect, 'control')
  const end = ends.at(-1)
  expect(end?.x).toBeCloseTo(at.x + (port.x - at.x) * k, 2)
  expect(end?.y).toBeCloseTo(at.y + (port.y - at.y) * k, 2)
  // Springing, the ground paints again on the next frame.
  expect(wires.flows()).toBe(flows)
})

it.each<[string, { x: number; y: number }, string | null]>([
  ['on its middle', wireMiddle([wireCurve(outputPort(rects.a as Rect), inputPort(b.rect, 'reference'))]), 'e1'],
  ['7 px off its start', { x: outputPort(rects.a as Rect).x, y: outputPort(rects.a as Rect).y + 7 }, 'e1'],
  ['10 px off its start', { x: outputPort(rects.a as Rect).x, y: outputPort(rects.a as Rect).y + 10 }, null],
  ['on a draft’s wire, which cannot be picked', outputPort(rects.c as Rect), null],
])('the pointer %s is on the wire it says', (_, at, id) => {
  const { wires } = painted([line('e1', 'a', 'reference'), line('d', 'c', 'init', false)])
  expect(wires.at(at)).toBe(id)
})

it('labels the wire hovered only while the card it feeds is drawn in full, and the one selected at any tier', () => {
  const hoverE1 = (w: Wires) => w.hover(wireMiddle([wireCurve(outputPort(rects.a as Rect), inputPort(b.rect, 'reference'))]))
  let compact = false
  const { wires } = painted([line('e1', 'a', 'reference'), line('e2', 'c', 'control')], {
    wire: 'e2',
    tierOf: () => (compact ? 'compact' : 'full'),
  })
  hoverE1(wires)
  expect(wires.labelled()).toBe('e2 e1')
  compact = true
  expect(wires.labelled()).toBe('e2')
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const e1Middle = wireMiddle([wireCurve(outputPort(rects.a as Rect), inputPort(b.rect, 'reference'))])

it('picks and lights the painted wire without measuring the scene again as the pointer moves along it', () => {
  const cardsIn = vi.fn(() => Object.values(rects))
  const { wires, repaint, strokes } = painted([line('e1', 'a', 'reference')], { cardsIn })
  cardsIn.mockClear()
  wires.hover(e1Middle)
  repaint({ x: 0, y: 0, z: 1 })
  wires.hover(portOf('reference'))
  expect([wires.labelled(), strokes.at(-1)?.width, wires.at({ x: 10, y: 10 })]).toEqual(['e1', 2.5, null])
  expect(cardsIn).not.toHaveBeenCalled()
})

it('moves the hit target to the new port when the role of the same wire changes', () => {
  const { wires, scene } = painted([line('e1', 'a', 'reference')])
  wires.set({ ...scene, lines: [line('e1', 'a', 'control')] })
  expect([wires.at(portOf('reference')), wires.at(portOf('control'))]).toEqual([null, 'e1'])
})

it('moves both the hit target and the painted end with a card gliding outside React', () => {
  let target = b.rect
  const { wires, repaint, ends } = painted([line('e1', 'a', 'reference')], {
    rectOf: (id) => (id === 'b' ? target : (rects[id] ?? null)),
    cardsIn: () => [rects.a!, target],
  })
  target = { ...target, y: 320 }
  const port = inputPort(target, 'reference')
  wires.changed()
  const hit = wires.at(port)
  repaint({ x: 0, y: 0, z: 1 })
  expect([hit, wires.at(portOf('reference')), ends.at(-1)]).toEqual(['e1', null, port])
})

it('reroutes a wire around a fixed control when the camera brings its crossing there', () => {
  const source = { x: 900, y: 600, w: 320, h: 240 }
  const rectOf = (id: string) => (id === 'a' ? source : b.rect)
  const pill = { x: 500, y: 380, w: 200, h: 80 }
  const camera = { x: 0, y: 180, z: 1 }
  const { wires, repaint, paths } = painted(
    [line('e1', 'a', 'reference')],
    { rectOf, boxOf: rectOf, cardsIn: () => [source, b.rect], chrome: [pill] },
    camera,
  )
  const gap = { x: 600, y: 420 }
  expect(wires.at(toScreen(camera, gap))).toBe('e1')
  camera.y = 0
  repaint(camera)
  expect(wires.at(gap)).toBeNull()
  expect(pointsOf(paths.at(-1)!).some((p) => inside(p, pill))).toBe(false)
})

it.each<[string, { x: number; y: number }, boolean, string, number]>([
  ['a wire the camera moves away from under a still pointer loses its label', e1Middle, false, '', 1],
  ['a wire the camera moves under a still pointer gets its label', { x: e1Middle.x, y: e1Middle.y + 500 }, false, 'e1', 1],
  ['a pointer taken by a pan keeps the wire it hovered', e1Middle, true, 'e1', 0],
])('%s on the next frame, checked once however often the camera moved', (_, at, held, label, checks) => {
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f))
  const { wires, repaint } = painted([line('e1', 'a', 'reference')])
  wires.hover(at)
  if (held) wires.hold()
  repaint({ x: 0, y: 250, z: 1 })
  repaint({ x: 0, y: 500, z: 1 })
  frames.forEach((f) => f(0))
  expect({ label: wires.labelled(), checks: frames.length }).toEqual({ label, checks })
})

it('a wire into a card a run is under way in carries dots along it, and keeps the ground painting until none does', () => {
  const lines = [line('e1', 'a', 'reference'), line('d', 'c', 'init', false)]
  const running = painted(lines, { flowing: new Set(['b']) })
  const idle = painted(lines)
  expect({ strokes: running.strokes, flows: [running.wires.flows(), idle.wires.flows()] }).toEqual({
    strokes: [
      { colour: 'oklch(R 265)', width: 1.5, dashed: false },
      { colour: 'oklch(L 265)', width: 3, dashed: true },
      { colour: 'oklch(R 40)', width: 1.5, dashed: true },
    ],
    flows: [true, false],
  })
})

it.each<[string, Rect, Rect, Rect[]]>([
  // `low` just clear of `high`, below it: the wire's middle is on `low`'s title row.
  ['off the cards at its ends, so not on the title of a card just below the other', high, { x: 100, y: 348, w: 320, h: 240 }, []],
])('puts a wire’s label %s', (_, from, to, others) => {
  const cards = [from, to, ...others].map((r) => drawnOf(r))
  const curve = [wireCurve(outputPort(from), inputPort(to, 'control'))]
  const pad = { x: 40, y: 12 }
  const spot = labelSpot(curve, cards, pad)
  const label = { x: spot.x - pad.x, y: spot.y - pad.y, w: 2 * pad.x, h: 2 * pad.y }
  // Ports hang 26 px out of either side of a card.
  expect(cards.filter((r) => intersects(label, { ...r, x: r.x - 26, w: r.w + 52 }))).toEqual([])
})

it('puts the label of the wire selected off every card near it, not only the cards at its ends', () => {
  // A card lying on the middle of the wire from `c` into `b`'s layout port.
  const lying = { x: 250, y: 600, w: 100, h: 60 }
  const label = { offsetWidth: 80, offsetHeight: 24, style: { transform: '' } }
  const { wires, repaint } = painted([line('e2', 'c', 'control')], { wire: 'e2', cardsIn: () => [...Object.values(rects), lying] })
  wires.label('e2', label as unknown as HTMLElement)
  repaint({ x: 0, y: 0, z: 1 })
  const [x = 0, y = 0] = label.style.transform.match(/-?[\d.]+/g)?.map(Number) ?? []
  const box = { x: x - 40, y: y - 12, w: 80, h: 24 }
  expect([...Object.values(rects), lying].filter((r) => intersects(box, { ...r, x: r.x - 26, w: r.w + 52 }))).toEqual([])
})

it('puts a label whose middle is on a title on a stretch of the wire clear of it', () => {
  const title = { x: 150, y: 90, w: 700, h: 28 }
  const pad = { x: 40, y: 12 }
  const spot = labelSpot([wireCurve({ x: 0, y: 100 }, { x: 1000, y: 100 })], [title], pad)
  expect(intersects({ x: spot.x - pad.x, y: spot.y - pad.y, w: 2 * pad.x, h: 2 * pad.y }, { ...title, x: 124, w: 752 })).toBe(false)
})

/** A 3×2 grid of pictures pitched as a sweep's cells are, in frame `g` with its name over its top-left corner. */
const cellAt = (col: number, row: number): Rect => ({ x: 1000 + col * 412, y: row * 428, w: 320, h: 240 })
const cells: Record<string, Rect> = Object.fromEntries([0, 1].flatMap((row) => [0, 1, 2].map((col) => [`c${col}${row}`, cellAt(col, row)])))
const frame = { x: 934, y: -68, w: 1276, h: 896 }
const frameName = { x: 934, y: -91, w: 80, h: 23 }
const left = { x: 0, y: 220, w: 320, h: 240 }
/** A frame round `g`'s, and the card of a folded frame. */
const outer = { x: 900, y: -120, w: 1340, h: 1000 }
const folded = { x: 1200, y: 1100, w: 240, h: 60 }

/** The wire from picture `src` into cell `to` as a reference, drawn to `end`: the cell, or a folded frame hiding it. */
const gridLine = (to: string, end = to): Line => ({
  id: `e-${to}`,
  from: 'src',
  to,
  a: left,
  b: cells[to]!,
  ends: ['src', end],
  role: 'reference',
  real: true,
})

/** The wires from picture `src`, on `source`, into the grid's cells `into` as references, painted round its cards and name. */
function gridded(into: string[], state: Partial<WireState> = {}, source: Rect = left) {
  const all: Record<string, Rect> = { src: source, g: frame, o: outer, h: folded, ...cells }
  return painted(
    into.map((to) => ({ ...gridLine(to), a: source })),
    {
      rectOf: (id) => all[id] ?? null,
      boxOf: (id) => (id === 'g' || id === 'o' ? all[id]! : drawnOf(all[id]!)),
      cardsIn: () => ['src', ...Object.keys(cells)].map((id) => drawnOf(all[id]!)).concat(frameName),
      grids: new Map([['g', Object.keys(cells)]]),
      ...state,
    },
    { x: 0, y: 0, z: 0.4 },
  )
}

it('a source wired into every picture of a grid draws one wire at rest, to the frame’s left edge level with the port', () => {
  // The reference port is the first, a port's gap above the middle.
  expect(gridded(Object.keys(cells)).ends).toEqual([{ x: frame.x, y: frame.y + frame.h / 2 - 32 }])
})

it.each<[string, string[], Partial<WireState>, (w: Wires) => void, number]>([
  ['into a grid, a cell hovered', Object.keys(cells), {}, (w) => w.hoverCard('c11'), 6],
  ['into a grid, their source hovered', Object.keys(cells), {}, (w) => w.hoverCard('src'), 6],
  ['into a grid, a cell selected', Object.keys(cells), { selected: new Set(['c20']) }, () => undefined, 6],
  ['into a grid, their source selected', Object.keys(cells), { selected: new Set(['src']) }, () => undefined, 6],
  ['into a grid, one of them selected', Object.keys(cells), { wire: 'e-c01' }, () => undefined, 6],
  ['into all but one picture of a frame', Object.keys(cells).slice(1), {}, () => undefined, 5],
  [
    'into pictures a folded frame hides',
    Object.keys(cells),
    { lines: Object.keys(cells).map((c) => gridLine(c, 'h')) },
    () => undefined,
    6,
  ],
])('draws each of the wires %s', (_, into, state, act, count) => {
  const { wires, paths, repaint } = gridded(into, state)
  act(wires)
  paths.length = 0
  repaint({ x: 0, y: 0, z: 0.4 })
  expect(paths.length).toBe(count)
})

it('keeps each of the wires into a grid drawn as the pointer leaves a cell for its wire', () => {
  const { wires, paths, repaint } = gridded(Object.keys(cells))
  wires.hoverCard('c11')
  paths.length = 0
  repaint({ x: 0, y: 0, z: 0.4 })
  const port = inputPort(cells.c11!, 'reference')
  const wire = paths.find((p) => p.at(-1)?.[3].x === port.x && p.at(-1)?.[3].y === port.y)!
  wires.hover(toScreen({ x: 0, y: 0, z: 0.4 }, wireMiddle(wire)))
  wires.hoverCard(null)
  paths.length = 0
  repaint({ x: 0, y: 0, z: 0.4 })
  expect(paths.length).toBe(6)
  wires.hover(null)
  expect(wires.at(toScreen({ x: 0, y: 0, z: 0.4 }, port))).toBeNull()
})

it('draws the one wire into a grid flowing while a run is under way in any cell', () => {
  expect(gridded(Object.keys(cells), { flowing: new Set(['c11']) }).strokes).toEqual([
    { colour: 'oklch(R 265)', width: 1.5, dashed: false },
    { colour: 'oklch(L 265)', width: 3, dashed: true },
  ])
})

it('picks no wire on the one wire into a grid, which is no wire of the document’s', () => {
  const { wires, paths } = gridded(Object.keys(cells))
  expect(wires.at(toScreen({ x: 0, y: 0, z: 0.4 }, wireMiddle(paths[0]!)))).toBeNull()
})

const everyCell = Object.keys(cells)
const row = ['c00', 'c10', 'c20']
it.each<[string, [string, string[]][], Rect]>([
  [
    'the inner of two holding the same pictures, the inner listed first',
    [
      ['g', everyCell],
      ['o', everyCell],
    ],
    frame,
  ],
  [
    'the inner of two holding the same pictures, the outer listed first',
    [
      ['o', everyCell],
      ['g', everyCell],
    ],
    frame,
  ],
  [
    'the outer, holding more pictures fed whole, the inner listed first',
    [
      ['g', row],
      ['o', everyCell],
    ],
    outer,
  ],
  [
    'the outer, holding more pictures fed whole, the outer listed first',
    [
      ['o', everyCell],
      ['g', row],
    ],
    outer,
  ],
])('runs the one wire into pictures in open frames one inside another to %s', (_, grids, to) => {
  expect(gridded(everyCell, { grids: new Map(grids) }).ends).toEqual([{ x: to.x, y: to.y + to.h / 2 - 32 }])
})

it.each<[string, Rect]>([
  ['its left', left],
  ['above its left', { x: 600, y: -600, w: 320, h: 240 }],
])('with a cell hovered, each wire into a grid fed from %s keeps off the other cells’ ports and the frame’s name', (_, source) => {
  const { wires, paths, repaint } = gridded(Object.keys(cells), {}, source)
  wires.hoverCard('c11')
  paths.length = 0
  repaint({ x: 0, y: 0, z: 0.4 })
  const portsOf = (r: Rect) => [outputPort(r), ...(['reference', 'init', 'control', 'prompt'] as const).map((role) => inputPort(r, role))]
  const crossed = Object.entries(cells).flatMap(([id, r]) => {
    const wire = paths.find((p) => p.at(-1)?.[3].x === inputPort(r, 'reference').x && p.at(-1)?.[3].y === inputPort(r, 'reference').y)
    const others = Object.entries(cells).flatMap(([other, o]) => (other === id ? [] : portsOf(o)))
    const boxes = [frameName, ...others.map((p) => ({ x: p.x - 12, y: p.y - 12, w: 24, h: 24 }))]
    return wire
      ? pointsOf(wire)
          .filter((p) => boxes.some((b) => inside(p, b)))
          .map(() => id)
      : [id]
  })
  expect(crossed).toEqual([])
})

it('incompatible lines stay visible with a dashed warning even when selected', () => {
  const { strokes } = painted([line('old', 'a', 'init')], { invalid: new Set(['old']), wire: 'old' })
  expect(strokes).toEqual([{ colour: 'W', width: 2.5, dashed: true }])
})
