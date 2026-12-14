import type { ProjectDocument } from '@picreation/core'
import type { Contribution } from '@picreation/kernel/shared/api'
import { IMAGE, PROMPT } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { describe, expect, it } from 'vitest'
import { tiltedPoint, toScreen, type Rect } from './camera'
import {
  chooseGroup,
  focusCamera,
  focusFit,
  focusGroups,
  focusLayout,
  HISTORY,
  INPUTS,
  RUN_ROW,
  runRoom,
  STEPS,
  stepChoice,
  type FocusGroup,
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
      'tilted, the older results stand behind the picture',
      true,
      { inputsLeft: true, historyBehind: true, historyAbove: false, stepsBelow: true },
    ],
    // The 3D view off, or motion reduced: the same groups with no depth, the older results in a row above.
    [
      'flat, the older results are a row above the picture',
      false,
      { inputsLeft: true, historyBehind: false, historyAbove: true, stepsBelow: true },
    ],
  ])('%s', (_, tilted, expected) => {
    const { cards } = focusLayout(rect, groups, tilted)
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
  ])('the row of steps clears the column of %i inputs, tilted %s', (count, tilted) => {
    const refs = Array.from({ length: count }, (_, i) => picture(`ref${i}`, 1))
    const edges = refs.map((r, i) => ({ id: `e${i}`, from: r.id, to: 'p', role: 'reference' }))
    const p = picture('p', 1, 0, ['s1', 's2', 's3', 's4', 's5'])
    const { cards, base } = focusLayout(rect, focusGroups(docOf([p, ...refs], edges), 'p', [notes]), tilted)
    const row = [base!, ...cards.slice(STEPS).flat()]
    const meet = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
    expect((cards[INPUTS] ?? []).filter((input) => row.some((card) => meet(input, card)))).toEqual([])
  })

  it.each([
    { w: 1024, h: 640 },
    { w: 1440, h: 900 },
    { w: 2000, h: 1080 },
  ])(
    'tilted in a $w×$h window, the run row is wider than the picture, 4 px clear of the inputs on screen and short of an older result chosen beside it',
    (viewport) => {
      const middle = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
      const layout = focusLayout(rect, groups, true, true)
      const camera = focusCamera(layout, middle, viewport, true, true)
      const box = (r: Rect & { z: number }) => {
        const corners = [r.x, r.x + r.w].flatMap((x) =>
          [r.y, r.y + r.h].map((y) => tiltedPoint(camera, middle, { x, y, z: r.z }, viewport)),
        )
        const [x, y] = [Math.min(...corners.map((p) => p.x)), Math.min(...corners.map((p) => p.y))]
        return { x, y, w: Math.max(...corners.map((p) => p.x)) - x, h: Math.max(...corners.map((p) => p.y)) - y }
      }
      const meet = (a: Rect, b: Rect) => a.x < b.x + b.w + 4 && b.x < a.x + a.w + 4 && a.y < b.y + b.h + 4 && b.y < a.y + a.h + 4
      const room = runRoom(layout, camera, middle, viewport, true)
      const row = box({ x: middle.x - room / 2, y: rect.y + rect.h, w: room, h: RUN_ROW / camera.z, z: 0 })
      expect({
        wider: room > rect.w,
        inputs: (layout.cards[INPUTS] ?? []).filter((c) => meet(box(c), row)).length,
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
    'tilted, an older result %s keeps its shape at the picture’s top-right corner, a strip of it beside the picture',
    (_, pw, ph, rw, rh) => {
      const p = picture('p', 2, 1)
      p.params.results = [
        { asset: asset(0), width: rw, height: rh },
        { asset: asset(1), width: pw, height: ph },
      ]
      const at = { x: 1000, y: 500, w: 420, h: (420 * ph) / pw }
      const [older] = focusLayout(at, focusGroups(docOf([p]), 'p', []), true).cards[HISTORY] ?? []
      // The first older result stands one step of the fan (85, −55 at a picture 420 wide) up and to the right.
      expect({
        shape: Math.round((older!.h / older!.w) * 1000),
        right: Math.round(older!.x + older!.w),
        top: Math.round(older!.y),
      }).toEqual({ shape: Math.round((rh / rw) * 1000), right: at.x + at.w + 85, top: at.y - 55 })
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

  it('tilted, keeps the older results clear of the steps, the row of steps centred under the picture on one baseline', () => {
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
  const groups = focusGroups(
    docOf([picture('p', 3, 2, ['s']), picture('ref', 1)], [{ id: 'e', from: 'ref', to: 'p', role: 'init' }]),
    'p',
    [],
  )
  const rect = { x: 2000, y: -300, w: 420, h: 315 }
  const centre = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
  const flat = focusLayout(rect, groups, false)
  const { bounds } = flat
  const viewport = { w: 1920, h: 1080 }

  it.each([
    ['clear of the inspector while it shows', true, 1920 - 352],
    ['using the room of the inspector when it is folded', false, 1920 - 72],
  ])('fits the whole view in the window, %s', (_, inspector, right) => {
    const camera = focusCamera(flat, centre, viewport, inspector, false)
    const corners = [toScreen(camera, bounds), toScreen(camera, { x: bounds.x + bounds.w, y: bounds.y + bounds.h })]
    const [a, b] = corners as [{ x: number; y: number }, { x: number; y: number }]
    expect({ left: a.x >= 72, top: a.y >= 60, right: b.x <= right, bottom: b.y <= 1080 - 64 }).toEqual({
      left: true,
      top: true,
      right: true,
      bottom: true,
    })
  })

  it('fits the whole view above the inspector’s sheet and the groups standing on it in a window 860 px wide', () => {
    const camera = focusCamera(flat, centre, { w: 860, h: 640 }, true, false)
    const [top, bottom] = [bounds.y, bounds.y + bounds.h].map((y) => toScreen(camera, { x: bounds.x, y }).y) as [number, number]
    // The sheet takes the bottom 45 %, from 352 px down; the groups, 40 px tall, stand 16 px above it.
    expect({ top: top >= 60, bottom: bottom <= 352 - 16 - 40 }).toEqual({ top: true, bottom: true })
  })

  it.each([false, true])('shows a picture with nothing around it at under half the room’s width, tilted: %s', (tilted) => {
    const alone = focusLayout(rect, focusGroups(docOf([picture('p', 1)]), 'p', []), tilted)
    const camera = focusCamera(alone, centre, viewport, true, tilted)
    // The room: right of the rail, left of the inspector.
    expect(rect.w * camera.z).toBeLessThanOrEqual(0.5 * (1920 - 88 - 368))
  })

  it.each([
    [1600, 1000],
    [1024, 640],
  ])('tilted, an older result chosen stands in front of the picture within the room at %i×%i', (w, h) => {
    // Nine results: eight older ones drawn, the deepest of them chosen.
    const many = focusLayout(rect, focusGroups(docOf([picture('p', 9)]), 'p', []), true, true)
    const camera = focusCamera(many, centre, { w, h }, true, true)
    const card = { ...many.lifted!, w: many.cards[HISTORY]!.at(-1)!.w, h: many.cards[HISTORY]!.at(-1)!.h }
    const shown = [card.x, card.x + card.w].flatMap((x) =>
      [card.y, card.y + card.h].map((y) => tiltedPoint(camera, centre, { x, y, z: card.z }, { w, h })),
    )
    const room = { x: 88, y: 72, w: w - 88 - 368, h: h - 72 - 80 }
    expect({
      front: card.z > 0,
      inside: shown.every((p) => p.x >= room.x - 1 && p.x <= room.x + room.w + 1 && p.y >= room.y - 1 && p.y <= room.y + room.h + 1),
    }).toEqual({ front: true, inside: true })
  })

  it.each([
    [1600, 1000],
    [1024, 640],
  ])('tilted, an older result chosen stands beside the picture and its tab, not over them, at %i×%i', (w, h) => {
    const many = focusLayout(rect, focusGroups(docOf([picture('p', 3)]), 'p', []), true, true)
    const camera = focusCamera(many, centre, { w, h }, true, true)
    const xs = (b: { x: number; y: number; w: number; h: number; z: number }) =>
      [b.x, b.x + b.w].flatMap((x) => [b.y, b.y + b.h].map((y) => tiltedPoint(camera, centre, { x, y, z: b.z }, { w, h }).x))
    // The picture's box with its tab above it, as it shows, and the chosen card at its height as drawn.
    const main = xs(many.boxes[0]!)
    const card = xs({ ...many.lifted!, w: many.cards[HISTORY]!.at(-1)!.w, h: many.cards[HISTORY]!.at(-1)!.h })
    expect(Math.min(...card)).toBeGreaterThan(Math.max(...main))
  })

  it.each([
    [1600, 1000],
    [1024, 640],
  ])('tilted, with nothing chosen, centres the picture and its older results in the room at %i×%i', (w, h) => {
    const stack = focusLayout(rect, focusGroups(docOf([picture('p', 3)]), 'p', []), true)
    const camera = focusCamera(stack, centre, { w, h }, true, true)
    // The picture's box and its older results', each with its tab, as the camera fits them.
    const xs = stack.boxes
      .slice(0, 1 + stack.cards[HISTORY]!.length)
      .flatMap((b) =>
        [b.x, b.x + b.w].flatMap((x) => [b.y, b.y + b.h].map((y) => tiltedPoint(camera, centre, { x, y, z: b.z }, { w, h }).x)),
      )
    // The room: right of the rail, left of the inspector; within a pixel, as the perspective is not quite linear.
    expect(Math.abs((Math.min(...xs) + Math.max(...xs)) / 2 - (88 + (w - 88 - 368) / 2))).toBeLessThanOrEqual(1)
  })

  it('centres the tilted view as it shows on screen in the room left of the inspector and above the group bar', () => {
    const tilted = focusLayout(rect, groups, true)
    const camera = focusCamera(tilted, centre, viewport, true, true)
    const shown = tilted.boxes.flatMap((b) =>
      [b.x, b.x + b.w].flatMap((x) => [b.y, b.y + b.h].map((y) => tiltedPoint(camera, centre, { x, y, z: b.z }, viewport))),
    )
    const [left, right] = [Math.min(...shown.map((p) => p.x)), Math.max(...shown.map((p) => p.x))]
    const [top, bottom] = [Math.min(...shown.map((p) => p.y)), Math.max(...shown.map((p) => p.y))]
    // The room: right of the rail (88), left of the inspector (1920 − 368), below the top clusters (72), above the bar (1080 − 80).
    const room = { x: 88, y: 72, w: 1920 - 88 - 368, h: 1080 - 72 - 80 }
    // Within a pixel: the perspective is not quite linear.
    const near = (a: number, b: number) => Math.abs(a - b) <= 1
    expect({
      middle: near((left + right) / 2, room.x + room.w / 2) && near((top + bottom) / 2, room.y + room.h / 2),
      inside: left >= room.x - 1 && right <= room.x + room.w + 1 && top >= room.y - 1 && bottom <= room.y + room.h + 1,
    }).toEqual({ middle: true, inside: true })
  })

  const tallOne = { x: 2000, y: -300, w: 280, h: 420 }
  const wideOne = { x: 0, y: 0, w: 420, h: 236.25 }
  it.each<[string, string, number, boolean, Rect]>([
    ['flat', 'tall', 1, false, tallOne],
    ['tilted', 'tall', 1, true, tallOne],
    ['flat', '16:9', 3, false, wideOne],
    ['tilted', '16:9', 3, true, wideOne],
  ])(
    '%s in a 1024×640 window, a %s picture with %i portrait inputs and three steps keeps its run row 4 px clear of the steps and the inputs',
    (_, _shape, inputs, tilted, tall) => {
      const viewport = { w: 1024, h: 640 }
      const middle = { x: tall.x + tall.w / 2, y: tall.y + tall.h / 2 }
      const refs = Array.from({ length: inputs }, (_, i) => picture(`ref${i}`, 1))
      for (const ref of refs) ref.params.results = [{ asset: asset(0), width: 3, height: 4 }]
      const edges = refs.map((r, i) => ({ id: `e${i}`, from: r.id, to: 'p', role: 'reference' }))
      const three = focusGroups(docOf([picture('p', 1, 0, ['s1', 's2', 's3']), ...refs], edges), 'p', [])
      const layout = focusFit(tall, three, tilted, false, viewport, true)
      const camera = focusCamera(layout, middle, viewport, true, tilted)
      const shown = (x: number, y: number, z: number) =>
        tilted ? tiltedPoint(camera, middle, { x, y, z }, viewport) : toScreen(camera, { x, y })
      const box = (r: Rect & { z: number }) => {
        const corners = [r.x, r.x + r.w].flatMap((x) => [r.y, r.y + r.h].map((y) => shown(x, y, r.z)))
        const [x, y] = [Math.min(...corners.map((p) => p.x)), Math.min(...corners.map((p) => p.y))]
        return { x, y, w: Math.max(...corners.map((p) => p.x)) - x, h: Math.max(...corners.map((p) => p.y)) - y }
      }
      // The run row as the page draws it: under the picture, in its plane, RUN_ROW px of world at the camera's zoom; its
      // button under the picture, and at its widest centred and as wide as its room (--run-room).
      const room = runRoom(layout, camera, middle, viewport, tilted)
      const row = (w: number) => box({ x: middle.x - w / 2, y: tall.y + tall.h, w, h: RUN_ROW / camera.z, z: 0 })
      const [button, run] = [row(tall.w), row(room)]
      const steps = [layout.base!, ...layout.cards[STEPS]!].map(box)
      // Within 4 px of each other.
      const meet = (a: Rect, b: Rect) => a.x < b.x + b.w + 4 && b.x < a.x + a.w + 4 && a.y < b.y + b.h + 4 && b.y < a.y + a.h + 4
      expect({
        clear: Math.min(...steps.map((c) => c.y)) - (button.y + button.h) >= 4,
        inputs: layout.cards[INPUTS]!.map(box).filter((input) => meet(input, run)).length,
        picture: room >= tall.w,
      }).toEqual({ clear: true, inputs: 0, picture: true })
    },
  )
})
