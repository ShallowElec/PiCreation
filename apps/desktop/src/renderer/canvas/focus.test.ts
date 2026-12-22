import type { ProjectDocument } from '@picreation/core'
import type { Contribution } from '@picreation/kernel/shared/api'
import { IMAGE, PROMPT } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { describe, expect, it } from 'vitest'
import { depthPoint, type Camera, type Rect, type Viewport } from './camera'
import {
  chooseGroup,
  focusCamera,
  focusFit,
  focusGroups,
  focusLayout,
  HISTORY,
  INPUTS,
  RUN_ROW,
  STEPS,
  stepChoice,
  type FocusGroup,
  type Placed,
} from './focus'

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
const docOf = (nodes: ReturnType<typeof picture>[], edges: { id: string; from: string; to: string; role: string }[] = []) =>
  ({
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    edges: Object.fromEntries(
      edges.map((e) => [e.id, { id: e.id, from: { node: e.from, port: 'out' }, to: { node: e.to, port: e.role } }]),
    ),
  }) as unknown as ProjectDocument
/** The groups of picture `p` with `inputs` pictures of `shape` for its inputs. */
const groupsOf = (p: ReturnType<typeof picture>, inputs = 0, shape = { width: 4, height: 3 }) => {
  const refs = Array.from({ length: inputs }, (_, i) => picture(`ref${i}`, 1))
  for (const ref of refs) ref.params.results = [{ asset: asset(0), ...shape }]
  const edges = refs.map((r, i) => ({ id: `e${i}`, from: r.id, to: 'p', role: 'reference' }))
  return focusGroups(docOf([p, ...refs], edges), 'p', [])
}
/** Box `b` as it shows on a window of size `view` by camera `cam`: facing it, a card is an upright box there too. */
const shownBox = (cam: Camera, b: Placed, view: Viewport): Rect => {
  const [a, z] = [depthPoint(cam, b, view), depthPoint(cam, { x: b.x + b.w, y: b.y + b.h, z: b.z }, view)]
  return { x: a.x, y: a.y, w: z.x - a.x, h: z.y - a.y }
}
/** Whether boxes `a` and `b` come within 4 px of each other. */
const near = (a: Rect, b: Rect) => a.x < b.x + b.w + 4 && b.x < a.x + a.w + 4 && a.y < b.y + b.h + 4 && b.y < a.y + a.h + 4
const notes = { plugin: 'test.notes', kind: 'depthCards', id: 'notes', data: { title: '便签' } } as unknown as Contribution<'depthCards'>

describe('focusGroups', () => {
  it('holds the inputs by role, the older results newest first without the current one, the steps, then each plugin card', () => {
    const doc = docOf(
      [picture('p', 4, 1, ['s1', 's2']), picture('ref', 1), picture('base', 1)],
      [
        { id: 'e1', from: 'ref', to: 'p', role: 'reference' },
        { id: 'e2', from: 'base', to: 'p', role: 'init' },
      ],
    )
    const groups = focusGroups(doc, 'p', [notes])
    expect(
      groups.map((g) => ({
        name: g.name,
        cards: g.cards.map((c) =>
          c.kind === 'input'
            ? c.role
            : c.kind === 'result'
              ? c.index
              : c.kind === 'step'
                ? c.step
                : c.kind === 'plugin'
                  ? c.entry.data.title
                  : c.kind,
        ),
      })),
    ).toEqual([
      { name: '输入', cards: ['reference', 'init'] },
      { name: '历史', cards: [3, 2, 0] },
      { name: '编辑', cards: ['s1', 's2'] },
      { name: '便签', cards: ['便签'] },
    ])
  })

  it('holds the text a picture takes its description from last among its inputs', () => {
    const text = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: '雪中灯塔' } }
    const doc = docOf(
      [picture('p', 1), picture('ref', 1), text as unknown as ReturnType<typeof picture>],
      [
        { id: 'e1', from: 't', to: 'p', role: PROMPT },
        { id: 'e2', from: 'ref', to: 'p', role: 'reference' },
      ],
    )
    expect(focusGroups(doc, 'p', [])[INPUTS]?.cards.map((c) => [c.kind, 'from' in c ? c.from : null])).toEqual([
      ['input', 'ref'],
      ['text', 't'],
    ])
  })

  it('draws eight older results and counts every one, with a card after them for the rest', () => {
    const groups = focusGroups(docOf([picture('p', 12)]), 'p', [])
    const layout = focusLayout({ x: 0, y: 0, w: 420, h: 315 }, groups, true)
    expect({ drawn: groups[HISTORY]?.cards.length, counted: groups[HISTORY]?.count, more: layout.more !== null }).toEqual({
      drawn: 8,
      counted: 11,
      more: true,
    })
  })
})

describe('choosing a card', () => {
  const groups = focusGroups(docOf([picture('p', 3), picture('ref', 1)], [{ id: 'e', from: 'ref', to: 'p', role: 'reference' }]), 'p', [])
  it.each<[string, () => unknown, unknown]>([
    [
      'with none chosen, an arrow starts at the first card of its group',
      () => stepChoice(groups, null, -1, HISTORY),
      { group: HISTORY, card: 0 },
    ],
    ['an arrow steps along the group', () => stepChoice(groups, { group: HISTORY, card: 0 }, 1, INPUTS), { group: HISTORY, card: 1 }],
    [
      'an arrow stops at the end of the group',
      () => stepChoice(groups, { group: HISTORY, card: 1 }, 1, HISTORY),
      { group: HISTORY, card: 1 },
    ],
    ['a group’s key chooses its first card', () => chooseGroup(groups, { group: HISTORY, card: 1 }, INPUTS), { group: INPUTS, card: 0 }],
    [
      'an empty group’s key keeps the card chosen',
      () => chooseGroup(groups, { group: HISTORY, card: 1 }, STEPS),
      { group: HISTORY, card: 1 },
    ],
    ['a key past the groups keeps nothing chosen', () => chooseGroup(groups, null, 8), null],
  ])('%s', (_, choose, expected) => {
    expect(choose()).toEqual(expected)
  })
})

describe('focusLayout', () => {
  const groups: FocusGroup[] = focusGroups(
    docOf([picture('p', 3, 2, ['s']), picture('ref', 1)], [{ id: 'e', from: 'ref', to: 'p', role: 'control' }]),
    'p',
    [notes],
  )
  const rect = { x: 1000, y: 500, w: 420, h: 315 }

  it.each([
    // 上游在左，历史在后，编辑在下.
    [
      'in 3D, the older results stand behind the picture',
      true,
      { inputsLeft: true, historyBehind: true, historyAbove: false, stepsBelow: true },
    ],
    // The 3D view off, or motion reduced: the same groups with no depth, the older results in a row above.
    [
      'flat, the older results are a row above the picture',
      false,
      { inputsLeft: true, historyBehind: false, historyAbove: true, stepsBelow: true },
    ],
  ])('%s', (_, deep, expected) => {
    const { cards } = focusLayout(rect, groups, deep)
    const [inputs = [], history = [], steps = [], plugin = []] = cards
    expect({
      inputsLeft: inputs.every((c) => c.x + c.w < rect.x),
      historyBehind: history.every((c) => c.z < 0),
      historyAbove: history.every((c) => c.z === 0 && c.y + c.h < rect.y),
      stepsBelow: [...steps, ...plugin].every((c) => c.y > rect.y + rect.h),
    }).toEqual(expected)
  })

  it.each([3, 4])('flat, the row of older results clears the column of %i inputs', (count) => {
    const refs = Array.from({ length: count }, (_, i) => picture(`ref${i}`, 1))
    const edges = refs.map((r, i) => ({ id: `e${i}`, from: r.id, to: 'p', role: 'reference' }))
    const { cards, more } = focusLayout(rect, focusGroups(docOf([picture('p', 9), ...refs], edges), 'p', []), false)
    const row = [...(cards[HISTORY] ?? []), ...(more ? [more] : [])]
    const meet = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
    expect((cards[INPUTS] ?? []).filter((input) => row.some((card) => meet(input, card)))).toEqual([])
  })

  it.each([
    [3, true],
    [4, true],
    [3, false],
    [4, false],
  ])('the row of steps clears the column of %i inputs, in 3D %s', (count, deep) => {
    const refs = Array.from({ length: count }, (_, i) => picture(`ref${i}`, 1))
    const edges = refs.map((r, i) => ({ id: `e${i}`, from: r.id, to: 'p', role: 'reference' }))
    const p = picture('p', 1, 0, ['s1', 's2', 's3', 's4', 's5'])
    const { cards, base } = focusLayout(rect, focusGroups(docOf([p, ...refs], edges), 'p', [notes]), deep)
    const row = [base!, ...cards.slice(STEPS).flat()]
    const meet = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
    expect((cards[INPUTS] ?? []).filter((input) => row.some((card) => meet(input, card)))).toEqual([])
  })

  it.each([
    { w: 1024, h: 640 },
    { w: 1440, h: 900 },
    { w: 2000, h: 1080 },
  ])(
    'in 3D in a $w×$h window, the run row is wider than the picture, 4 px clear of the inputs on screen and short of an older result chosen beside it',
    (viewport) => {
      const middle = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
      const layout = focusLayout(rect, groups, true, true)
      const camera = focusCamera(layout, middle, viewport, true)
      const { room } = layout.under
      const row = shownBox(camera, { x: middle.x - room / 2, y: rect.y + rect.h, w: room, h: RUN_ROW / camera.z, z: 0 }, viewport)
      expect({
        wider: room > rect.w,
        inputs: (layout.cards[INPUTS] ?? []).filter((c) => near(shownBox(camera, c, viewport), row)).length,
        // That result stands forward of the picture, so on screen it overlaps the row's ends sideways but stays above it;
        // in the picture's plane, the row's room stops short of where it stands (RUN_SIDE, BESIDE).
        older: layout.lifted !== null && middle.x + room / 2 < layout.lifted.x,
      }).toEqual({ wider: true, inputs: 0, older: true })
    },
  )

  it.each([
    ['portrait behind a wide picture', 1344, 756, 768, 1344],
    ['wide behind a portrait picture', 768, 1344, 1344, 756],
  ])(
    'in 3D, an older result %s keeps its shape at the picture’s top-right corner, a strip of it beside the picture',
    (_, pw, ph, rw, rh) => {
      const p = picture('p', 2, 1)
      p.params.results = [
        { asset: asset(0), width: rw, height: rh },
        { asset: asset(1), width: pw, height: ph },
      ]
      const at = { x: 1000, y: 500, w: 420, h: (420 * ph) / pw }
      const [older] = focusLayout(at, focusGroups(docOf([p]), 'p', []), true).cards[HISTORY] ?? []
      // The first older result stands one step of the fan (60, −44 at a picture 420 wide) up and to the right.
      expect({
        shape: Math.round((older!.h / older!.w) * 1000),
        right: Math.round(older!.x + older!.w),
        top: Math.round(older!.y),
      }).toEqual({ shape: Math.round((rh / rw) * 1000), right: at.x + at.w + 60, top: at.y - 44 })
    },
  )

  it('starts the row of steps with the picture as made, portrait, when its steps have made it landscape', () => {
    const p = picture('p', 1, 0, ['s'])
    p.params.results = [{ asset: asset(0), width: 768, height: 1344 }]
    Object.assign(p.params, {
      outputs: {
        s: {
          asset: asset(9),
          width: 1344,
          height: 768,
          made: { input: asset(0), step: { kind: 'test.edit:crop', version: 1, settings: {} } },
        },
      },
    })
    const { base } = focusLayout({ x: 1000, y: 500, w: 420, h: 240 }, focusGroups(docOf([p]), 'p', []), true)
    expect(base!.h > base!.w).toBe(true)
  })

  it.each([2, 7, 12])('flat, the row of older results stays centred over the picture with %i results', (results) => {
    const { cards, more } = focusLayout(rect, focusGroups(docOf([picture('p', results)]), 'p', []), false)
    const row = [...(cards[HISTORY] ?? []), ...(more ? [more] : [])]
    const left = Math.min(...row.map((c) => c.x))
    const right = Math.max(...row.map((c) => c.x + c.w))
    expect((left + right) / 2).toBeCloseTo(rect.x + rect.w / 2)
  })

  it('in 3D, keeps the older results clear of the steps, the row of steps centred under the picture on one baseline', () => {
    // A 16:9 picture with two portrait results behind it and five steps, two of them with outputs of other shapes.
    const p = picture('p', 3, 2, ['s1', 's2', 's3', 's4', 's5'])
    const wide = { x: 1000, y: 500, w: 420, h: 236.25 }
    p.params.results = [
      { asset: asset(0), width: 896, height: 1152 },
      { asset: asset(1), width: 896, height: 1152 },
      { asset: asset(2), width: 1344, height: 756 },
    ]
    const output = (width: number, height: number) => ({
      asset: asset(9),
      width,
      height,
      made: { input: asset(2), step: { kind: 'test.edit:crop', version: 1, settings: {} } },
    })
    Object.assign(p.params, { outputs: { s2: output(896, 1152), s4: output(1024, 1024) } })
    const { cards, base } = focusLayout(wide, focusGroups(docOf([p]), 'p', []), true)
    const steps = [base!, ...(cards[STEPS] ?? [])]
    const meet = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
    const middle = (Math.min(...steps.map((c) => c.x)) + Math.max(...steps.map((c) => c.x + c.w))) / 2
    expect({
      apart: (cards[HISTORY] ?? []).filter((h) => steps.some((s) => meet(h, s))).length,
      centred: Math.abs(middle - (wide.x + wide.w / 2)) <= 1,
      bottoms: new Set(steps.map((c) => Math.round(c.y + c.h))).size,
    }).toEqual({ apart: 0, centred: true, bottoms: 1 })
  })
})

describe('focusCamera', () => {
  const rect = { x: 2000, y: -300, w: 420, h: 315 }
  const middleOf = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 })

  // The room the view has: right of the rail, below the clusters along the top, above the group bar and left of the
  // inspector, or in the narrow window above its sheet, which takes the window's lower 45 %.
  const windows: [string, Viewport, boolean, Rect][] = [
    ['1596×971', { w: 1596, h: 971 }, true, { x: 88, y: 72, w: 1140, h: 819 }],
    ['1596×971 whose inspector is folded', { w: 1596, h: 971 }, false, { x: 88, y: 72, w: 1420, h: 819 }],
    ['1024×640', { w: 1024, h: 640 }, true, { x: 88, y: 72, w: 568, h: 488 }],
    ['860×640', { w: 860, h: 640 }, true, { x: 88, y: 72, w: 684, h: 200 }],
  ]
  const around: [string, FocusGroup[], boolean?][] = [
    ['nothing', groupsOf(picture('p', 1))],
    ['two inputs', groupsOf(picture('p', 1), 2)],
    ['one older result', groupsOf(picture('p', 2))],
    ['eight older results and the card for the rest', groupsOf(picture('p', 12))],
    ['three steps', groupsOf(picture('p', 1, 0, ['s1', 's2', 's3']))],
    ['an older result chosen, an input and a step', groupsOf(picture('p', 9, 8, ['s']), 1), true],
  ]
  const cases = windows.flatMap(([size, view, inspector, room]) =>
    around.flatMap(([what, groups, chosen = false]) =>
      [true, false].map((deep) => ({ how: deep ? 'in 3D' : 'flat', size, what, view, inspector, room, groups, chosen, deep })),
    ),
  )
  it.each(cases)(
    '$how in a window of $size, with $what around it, the picture stands large in the middle of the room, moved or made smaller no more than brings all of that in',
    ({ view, inspector, room, groups, chosen, deep }) => {
      const layout = focusFit(rect, groups, deep, chosen, view, inspector)
      const camera = focusCamera(layout, middleOf(rect), view, inspector)
      const cards = [...layout.cards.flat(), layout.more, layout.base, layout.lifted].filter((c) => c !== null)
      const shown = [...layout.boxes, ...cards].map((b) => shownBox(camera, b, view))
      const picture = shownBox(camera, { ...rect, z: 0 }, view)
      const [left, top] = [Math.min(...shown.map((b) => b.x)), Math.min(...shown.map((b) => b.y))]
      const right = Math.max(...shown.map((b) => b.x + b.w))
      const bottom = Math.max(picture.y + picture.h + RUN_ROW, ...shown.map((b) => b.y + b.h))
      const same = (a: number, b: number) => Math.abs(a - b) < 1e-6
      // Off the middle by `off`, the picture has moved to bring in a card on its other side, which stands just inside.
      const seated = (off: number, low: number, high: number) => same(off, 0) || (off > 0 ? same(low, 0) : same(high, 0))
      const off = { x: middleOf(picture).x - middleOf(room).x, y: middleOf(picture).y - middleOf(room).y }
      const past = { left: room.x - left, top: room.y - top, right: right - room.x - room.w, bottom: bottom - room.y - room.h }
      // Its share of the room is what it takes with its tab and its run button.
      const [{ w, h }] = shown as [Rect]
      expect({
        inside: Math.max(...Object.values(past)) < 1e-6,
        across: seated(off.x, past.left, past.right),
        down: seated(off.y, past.top, past.bottom),
        large: same(w, 0.62 * room.w) || same(h, 0.72 * room.h) || same(past.left + past.right, 0) || same(past.top + past.bottom, 0),
      }).toEqual({ inside: true, across: true, down: true, large: true })
    },
  )

  it.each([
    [1600, 1000],
    [1024, 640],
  ])('in 3D, an older result chosen stands in front, beside the picture and its tab, not over them, at %i×%i', (w, h) => {
    const layout = focusLayout(rect, groupsOf(picture('p', 3)), true, true)
    const camera = focusCamera(layout, middleOf(rect), { w, h }, true)
    // The picture's box with its tab above it, as it shows, and the chosen card at its height as drawn.
    const main = shownBox(camera, layout.boxes[0], { w, h })
    const card = shownBox(camera, layout.lifted!, { w, h })
    expect({ front: layout.lifted!.z > 0, beside: card.x > main.x + main.w }).toEqual({ front: true, beside: true })
  })

  const tallOne = { x: 2000, y: -300, w: 280, h: 420 }
  const wideOne = { x: 0, y: 0, w: 420, h: 236.25 }
  // Each view shows so small that the world room under the picture is less on screen than the run row takes.
  it.each<[string, number, number, string, number, boolean, Rect]>([
    ['flat', 1024, 640, 'tall', 4, false, tallOne],
    ['in 3D', 1024, 640, 'tall', 4, true, tallOne],
    ['flat', 860, 640, '16:9', 3, false, wideOne],
    ['in 3D', 860, 640, '16:9', 3, true, wideOne],
  ])(
    '%s in a %i×%i window, a %s picture with %i portrait inputs and three steps keeps its run row 4 px clear of the steps and the inputs',
    (_, w, h, _shape, inputs, deep, at) => {
      const groups = groupsOf(picture('p', 1, 0, ['s1', 's2', 's3']), inputs, { width: 3, height: 4 })
      const layout = focusFit(at, groups, deep, false, { w, h }, true)
      const camera = focusCamera(layout, middleOf(at), { w, h }, true)
      const box = (b: Placed) => shownBox(camera, b, { w, h })
      // The run row as the page draws it at its widest: centred under the picture, RUN_ROW screen px tall.
      const { y, room } = layout.under
      const run = box({ x: middleOf(at).x - room / 2, y, w: room, h: RUN_ROW / camera.z, z: 0 })
      const steps = [layout.base!, ...layout.cards[STEPS]!].map(box)
      expect({
        clear: Math.min(...steps.map((c) => c.y)) - (run.y + run.h) >= 4,
        inputs: layout.cards[INPUTS]!.map(box).filter((input) => near(input, run)).length,
      }).toEqual({ clear: true, inputs: 0 })
    },
  )
})
