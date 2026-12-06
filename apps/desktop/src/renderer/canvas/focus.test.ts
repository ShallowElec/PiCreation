import type { ProjectDocument } from '@picreation/core'
import type { Contribution } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { describe, expect, it } from 'vitest'
import { toScreen } from './camera'
import { chooseGroup, focusCamera, focusGroups, focusLayout, HISTORY, INPUTS, STEPS, stepChoice, type FocusGroup } from './focus'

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
          c.kind === 'input' ? c.role : c.kind === 'result' ? c.index : c.kind === 'step' ? c.step : c.entry.data.title,
        ),
      })),
    ).toEqual([
      { name: '输入', cards: ['reference', 'init'] },
      { name: '历史', cards: [3, 2, 0] },
      { name: '加工', cards: ['s1', 's2'] },
      { name: '便签', cards: ['便签'] },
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
    // 上游在左，历史在后，加工在下.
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
})

describe('focusCamera', () => {
  const groups = focusGroups(
    docOf([picture('p', 3, 2, ['s']), picture('ref', 1)], [{ id: 'e', from: 'ref', to: 'p', role: 'init' }]),
    'p',
    [],
  )
  const { bounds } = focusLayout({ x: 2000, y: -300, w: 420, h: 315 }, groups, false)
  const viewport = { w: 1920, h: 1080 }

  it.each([
    ['clear of the inspector while it shows', true, 1920 - 352],
    ['using the room of the inspector when it is folded', false, 1920 - 72],
  ])('fits the whole view in the window, %s', (_, inspector, right) => {
    const camera = focusCamera(bounds, viewport, inspector)
    const corners = [toScreen(camera, bounds), toScreen(camera, { x: bounds.x + bounds.w, y: bounds.y + bounds.h })]
    const [a, b] = corners as [{ x: number; y: number }, { x: number; y: number }]
    expect({ left: a.x >= 72, top: a.y >= 60, right: b.x <= right, bottom: b.y <= 1080 - 64 }).toEqual({
      left: true,
      top: true,
      right: true,
      bottom: true,
    })
  })
})
