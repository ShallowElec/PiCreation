import type { ProjectDocument } from '@picreation/core'
import type { Contribution } from '@picreation/kernel/shared/api'
import { IMAGE, PROMPT } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { describe, expect, it, vi } from 'vitest'
import { depthPoint, stateBox, type Camera, type Rect, type Viewport } from './camera'
import { focusCamera, focusCards, focusLayout, LIFT, stepCard, type FocusCard, type FocusCards, type Placed } from './focus'

// The page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const asset = (n: number) => `${String(n).padStart(64, '0')}.png`
const picture = (id: string, results: number, current = results - 1, steps: string[] = []) => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: {
    name: id,
    recipe: null,
    results: Array.from({ length: results }, (_, i) => ({ asset: asset(i), width: 4, height: 3 })),
    current,
    size: 420,
    steps: steps.map((s) => ({ id: s, on: true, kind: 'test.edit:crop', version: 1, settings: {} })),
  },
})
/** What an edit step made, `width` × `height`. */
const output = (width: number, height: number) => ({
  asset: asset(9),
  width,
  height,
  made: { input: asset(2), step: { kind: 'test.edit:crop', version: 1, settings: {} } },
})
const docOf = (nodes: ReturnType<typeof picture>[], edges: { id: string; from: string; to: string; role: string }[] = []) =>
  ({
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    edges: Object.fromEntries(
      edges.map((e) => [e.id, { id: e.id, from: { node: e.from, port: 'out' }, to: { node: e.to, port: e.role } }]),
    ),
  }) as unknown as ProjectDocument
/** What stands around picture `p`, looked at as its last step made it, with `inputs` pictures of `shape` for its inputs. */
const cardsOf = (p: ReturnType<typeof picture>, inputs = 0, shape = { width: 4, height: 3 }): FocusCards => {
  const refs = Array.from({ length: inputs }, (_, i) => picture(`ref${i}`, 1))
  for (const ref of refs) ref.params.results = [{ asset: asset(0), ...shape }]
  const edges = refs.map((r, i) => ({ id: `e${i}`, from: r.id, to: 'p', role: 'reference' }))
  return focusCards(docOf([p, ...refs], edges), 'p', p.params.steps.at(-1)?.id ?? null, [notes])!
}
/** Box `b` as it shows on a window of size `view` by camera `cam`: facing it, a card is an upright box there too. */
const shownBox = (cam: Camera, b: Placed, view: Viewport): Rect => {
  const [a, z] = [depthPoint(cam, b, view), depthPoint(cam, { x: b.x + b.w, y: b.y + b.h, z: b.z }, view)]
  return { x: a.x, y: a.y, w: z.x - a.x, h: z.y - a.y }
}
/** Whether boxes `a` and `b` come within 4 px of each other. */
const near = (a: Rect, b: Rect) => a.x < b.x + b.w + 4 && b.x < a.x + a.w + 4 && a.y < b.y + b.h + 4 && b.y < a.y + a.h + 4
const notes = { plugin: 'test.notes', kind: 'depthCards', id: 'notes', data: { title: '便签' } } as unknown as Contribution<'depthCards'>

/** Whether boxes `a` and `b` overlap in the picture's plane. */
const meet = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const olderOf = (cards: FocusCards | null) => cards?.older.map((c) => [c.step, c.nth])

describe('focusCards', () => {
  it('holds the inputs by role, the text that feeds the prompt last, and the plugins’ cards', () => {
    const text = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: '雪中灯塔' } }
    const doc = docOf(
      [picture('p', 1), picture('ref', 1), picture('base', 1), text as unknown as ReturnType<typeof picture>],
      [
        { id: 'e1', from: 't', to: 'p', role: PROMPT },
        { id: 'e2', from: 'ref', to: 'p', role: 'reference' },
        { id: 'e3', from: 'base', to: 'p', role: 'init' },
      ],
    )
    const cards = focusCards(doc, 'p', null, [notes])
    expect({
      inputs: cards?.inputs.map((c) => [c.kind === 'input' ? c.role : c.kind, c.from]),
      plugins: cards?.plugins.map((c) => c.entry.data.title),
    }).toEqual({
      inputs: [
        ['reference', 'ref'],
        ['init', 'base'],
        ['text', 't'],
      ],
      plugins: ['便签'],
    })
  })

  // 原图 has four results, its second in use; step s three made of that one, its second in use, and one made of another.
  const p = picture('p', 4, 1, ['s'])
  const made = [21, 22, 23, 24].map((n) => ({ ...output(4, 3), asset: asset(n) }))
  made.forEach((r, i) => (r.made.input = asset(i === 0 ? 0 : 1)))
  Object.assign(p.params, { outputs: { s: { ...made[2], variants: made.toReversed() } } })
  it.each([
    [
      'the older results of the step looked at, newest first, before those of 原图',
      's',
      [
        ['s', 3],
        ['s', 1],
        [null, 4],
        [null, 3],
        [null, 1],
      ],
    ],
    [
      'only those of 原图 when it is looked at',
      null,
      [
        [null, 4],
        [null, 3],
        [null, 1],
      ],
    ],
  ])('holds %s', (_, look, older) => {
    expect(olderOf(focusCards(docOf([p]), 'p', look, []))).toEqual(older)
  })

  it('draws eight older results, with a card after them that counts the rest', () => {
    const cards = focusCards(docOf([picture('p', 12)]), 'p', null, [])!
    const { older, more } = focusLayout({ x: 0, y: 0, w: 420, h: 315 }, cards)
    expect({ drawn: older.length, rest: cards.rest, more: more !== null }).toEqual({ drawn: 8, rest: 3, more: true })
  })
})

it('goes through the older results from the nearest, or the inputs from the one chosen, stopping at either end', () => {
  const cards = cardsOf(picture('p', 3), 2)
  const { older, inputs } = cards
  const walk = (from: FocusCard | null) => {
    const went = [from]
    for (const by of [1, 1, 1, -1] as const) went.push(stepCard(cards, went.at(-1) ?? null, by))
    return went
  }
  expect(walk(null)).toEqual([null, older[0], older[1], older[1], older[0]])
  expect(walk(inputs[0]!)).toEqual([inputs[0], inputs[1], inputs[1], inputs[1], inputs[0]])
})

describe('focusLayout', () => {
  const rect = { x: 1000, y: 500, w: 420, h: 315 }

  it('puts the inputs left of the picture, the older results behind it and the plugins’ cards under it', () => {
    const { inputs, older, plugins } = focusLayout(rect, cardsOf(picture('p', 3), 1))
    expect({
      inputs: inputs.map((c) => c.x + c.w < rect.x),
      older: older.map((c) => c.z < 0),
      plugins: plugins.map((c) => c.y > rect.y + rect.h),
    }).toEqual({ inputs: [true], older: [true, true], plugins: [true] })
  })

  it.each([3, 4])('keeps a row of plugins’ cards clear of the column of %i inputs', (count) => {
    const cards = cardsOf(picture('p', 1), count)
    const [card] = cards.plugins
    const { inputs, plugins } = focusLayout(rect, { ...cards, plugins: Array.from({ length: 5 }, () => card!) })
    expect(inputs.filter((input) => plugins.some((c) => meet(input, c)))).toEqual([])
  })

  it.each([
    ['portrait behind a wide picture', 1344, 756, 768, 1344],
    ['wide behind a portrait picture', 768, 1344, 1344, 756],
  ])('an older result %s keeps its shape at the picture’s top-right corner, a strip of it beside the picture', (_, pw, ph, rw, rh) => {
    const p = picture('p', 2, 1)
    p.params.results = [
      { asset: asset(0), width: rw, height: rh },
      { asset: asset(1), width: pw, height: ph },
    ]
    const at = { x: 1000, y: 500, w: 420, h: (420 * ph) / pw }
    const [older] = focusLayout(at, cardsOf(p)).older
    // The first older result stands one step of the fan (60, −44 at a picture 420 wide) up and to the right.
    expect({
      shape: Math.round((older!.h / older!.w) * 1000),
      right: Math.round(older!.x + older!.w),
      top: Math.round(older!.y),
    }).toEqual({ shape: Math.round((rh / rw) * 1000), right: at.x + at.w + 60, top: at.y - 44 })
  })
})

describe('focusCamera', () => {
  const rect = { x: 2000, y: -300, w: 420, h: 315 }
  const middleOf = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 })

  // The room the page leaves the picture: right of the tools, under the head and the ways to mark, above the row of
  // states and left of the panel, or in the narrow window above it, where it takes 45 % of the height.
  const windows: [string, Viewport, boolean, Rect][] = [
    ['1600×973', { w: 1600, h: 973 }, true, { x: 98, y: 108, w: 1124, h: 747 }],
    ['1600×973 whose panel is folded', { w: 1600, h: 973 }, false, { x: 98, y: 108, w: 1480, h: 747 }],
    ['1024×640', { w: 1024, h: 640 }, true, { x: 98, y: 108, w: 548, h: 414 }],
    ['860×640', { w: 860, h: 640 }, true, { x: 98, y: 108, w: 740, h: 147.6 }],
    ['3840×2160', { w: 3840, h: 2160 }, true, { x: 98, y: 108, w: 3364, h: 1934 }],
  ]
  const bare = (p: ReturnType<typeof picture>, inputs = 0) => ({ ...cardsOf(p, inputs), plugins: [] })
  const around: [string, FocusCards, boolean?][] = [
    ['nothing', bare(picture('p', 1))],
    ['two inputs', bare(picture('p', 1), 2)],
    ['one older result', bare(picture('p', 2))],
    ['eight older results and the card for the rest', bare(picture('p', 12))],
    ['a plugin’s card', cardsOf(picture('p', 1))],
    ['an older result chosen, an input and a plugin’s card', cardsOf(picture('p', 9), 1), true],
  ]
  const cases = windows.flatMap(([size, view, panel, room]) =>
    around.map(([what, cards, chosen = false]) => ({ size, what, view, panel, room, cards, chosen })),
  )
  it.each(cases)(
    'in a window of $size, with $what around it, the picture stands large in the middle of the room, moved or made smaller no more than brings all of that in',
    ({ view, panel, room, cards, chosen }) => {
      const layout = focusLayout(rect, cards, chosen)
      const camera = focusCamera(layout, middleOf(rect), view, panel)
      const { inputs, older, plugins, more, lifted } = layout
      // Chosen, an input or a plugin's card stands LIFT nearer, at a picture 420 wide.
      const near = [...inputs, ...plugins].map((c) => ({ ...c, z: c.z + LIFT }))
      const all = [...layout.boxes, ...inputs, ...older, ...plugins, ...near, more, lifted].filter((c) => c !== null)
      const shown = all.map((b) => shownBox(camera, b, view))
      const picture = shownBox(camera, { ...rect, z: 0 }, view)
      const [left, top] = [Math.min(...shown.map((b) => b.x)), Math.min(...shown.map((b) => b.y))]
      const [right, bottom] = [Math.max(...shown.map((b) => b.x + b.w)), Math.max(...shown.map((b) => b.y + b.h))]
      const same = (a: number, b: number) => Math.abs(a - b) < 1e-6
      // Off the middle by `off`, the picture has moved to bring in a card on its other side, which stands just inside.
      const seated = (off: number, low: number, high: number) => same(off, 0) || (off > 0 ? same(low, 0) : same(high, 0))
      const off = { x: middleOf(picture).x - middleOf(room).x, y: middleOf(picture).y - middleOf(room).y }
      const past = { left: room.x - left, top: room.y - top, right: right - room.x - room.w, bottom: bottom - room.y - room.h }
      expect({
        inside: Math.max(...Object.values(past)) < 1e-6,
        across: seated(off.x, past.left, past.right),
        down: seated(off.y, past.top, past.bottom),
        large:
          same(picture.w, 0.62 * room.w) ||
          same(picture.h, 0.72 * room.h) ||
          same(past.left + past.right, 0) ||
          same(past.top + past.bottom, 0),
      }).toEqual({ inside: true, across: true, down: true, large: true })
    },
  )

  it.each(windows.flatMap(([size, view, panel, room]) => [0, 2].map((older) => ({ size, older, view, panel, room }))))(
    'in a window of $size, a picture whose steps reshaped it, with $older older results, shows in each of its shapes inside the room, clear of what stands around it',
    ({ view, panel, room, older }) => {
      // As made a panorama, and upright after its first step; its second made it the 4:3 it is on the canvas.
      const p = picture('p', older + 1, older, ['s1', 's2'])
      p.params.results[older] = { asset: asset(older), width: 3, height: 1 }
      Object.assign(p.params, { outputs: { s1: output(1, 3), s2: output(4, 3) } })
      const layout = focusLayout(rect, cardsOf(p, 1), older > 0)
      const camera = focusCamera(layout, middleOf(rect), view, panel)
      const box = (b: Placed) => shownBox(camera, b, view)
      const large = [1 / 3, 3, 3 / 4].map((aspect) => box({ ...stateBox(rect, aspect), z: 0 }))
      const beside = [...layout.inputs, ...layout.plugins, ...(layout.lifted ? [layout.lifted] : [])].map(box)
      const right = Math.max(...large.map((b) => b.x + b.w))
      expect({
        outside: large.filter((b) => b.x < room.x || b.y < room.y || b.x + b.w > room.x + room.w || b.y + b.h > room.y + room.h),
        touching: beside.filter((c) => large.some((b) => near(b, c))),
        // Behind the picture, each older result still shows a strip beside its widest shape.
        hidden: layout.older.map(box).filter((c) => c.x + c.w <= right),
      }).toEqual({ outside: [], touching: [], hidden: [] })
    },
  )

  it.each([
    [1600, 1000],
    [1024, 640],
  ])('an older result chosen stands in front, beside the picture, not over it, at %i×%i', (w, h) => {
    const layout = focusLayout(rect, cardsOf(picture('p', 3)), true)
    const camera = focusCamera(layout, middleOf(rect), { w, h }, true)
    const main = shownBox(camera, layout.boxes[0], { w, h })
    const card = shownBox(camera, layout.lifted!, { w, h })
    expect({ front: layout.lifted!.z > 0, beside: card.x > main.x + main.w }).toEqual({ front: true, beside: true })
  })
})
