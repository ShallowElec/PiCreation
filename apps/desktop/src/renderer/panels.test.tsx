import type { Session } from '@picreation/kernel/shared/api'
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from './fakeDom'
import { openPanel, useForms, usePanel } from './panels'
import { keepPanels, keepUnsent, Store, type Workspace } from './store'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** What opens and closes at the sides of page `at` in a window `width` wide, on a device that keeps it in `kept`. */
function sides(at: Workspace, width: number, kept = new Map<string, string>()) {
  const window = { width }
  const crossed = new Set<() => void>()
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  keepPanels(store, { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, value) })
  store.set({ workspace: at })
  let open: string[] = []
  function Sides() {
    const [left, right] = [usePanel(store, 'left'), usePanel(store, 'right')]
    open = [...(left ? ['left'] : []), ...(right ? ['right'] : [])]
    return null
  }
  const page = mount(null)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: window.width < Number(/width < (\d+)px/.exec(query)![1]),
    addEventListener: (_: string, listener: () => void) => crossed.add(listener),
    removeEventListener: (_: string, listener: () => void) => crossed.delete(listener),
  }))
  page.show(<Sides />)
  return {
    store,
    open: () => open,
    press: (step: string) => act(async () => openPanel(store, step.slice(1) as 'left' | 'right', step[0] === '+')),
    resize: (to: number) =>
      act(async () => {
        window.width = to
        for (const listener of crossed) listener()
      }),
    go: (to: Workspace) => act(async () => store.set({ workspace: to })),
    kept,
  }
}

it.each<[Workspace, string[]]>([
  ['canvas', []],
  ['script', []],
  ['board', []],
  ['edit', ['right']],
])('%s opens the first time with an inspector only on the cut page and nothing at its left', (at, open) => {
  expect(sides(at, 1600).open()).toEqual(open)
})

it.each([
  [1100, ['+left', '+right', '-right'], [['left'], ['right'], []]],
  [1280, ['+left', '-right', '+right', '-left'], [['left', 'right'], ['left'], ['left', 'right'], ['right']]],
  [1600, ['+left', '-right', '+right', '-left'], [['left', 'right'], ['left'], ['left', 'right'], ['right']]],
])('%d px wide, a page shows both of its sides only from 1200 px on', async (width, steps, seen) => {
  const { open, press } = sides('edit', width)
  const shown: string[][] = []
  for (const step of steps) {
    await press(step)
    shown.push(open())
  }
  expect(shown).toEqual(seen)
})

it('keeps what is selected as the window gets too narrow for both, and shows both again in a wide one', async () => {
  const { open, press, resize } = sides('edit', 1600)
  await press('+left')
  await resize(1100)
  const narrow = open()
  await resize(1600)
  expect([narrow, open()]).toEqual([['right'], ['left', 'right']])
})

it.each([
  [1100, [['left'], ['right'], []], [false, true, false]],
  [1600, [['left', 'right'], ['left', 'right'], ['left']], [true, true, false]],
])('%d px wide, a picture’s page has its own panel at the right, which gives way to 设定与素材 and back', async (width, seen, unfolded) => {
  const { store, open, press } = sides('canvas', width)
  await act(async () => store.set({ edited: { node: 'p', step: null } }))
  const [shown, panel]: [string[][], boolean[]] = [[], []]
  for (const step of ['+left', '+right', '-right']) {
    await press(step)
    shown.push(open())
    panel.push(!store.state.pageFolded)
  }
  await press('+right')
  await act(async () => store.set({ edited: null }))
  expect([shown, panel, store.state.panels.canvas?.right]).toEqual([seen, unfolded, false])
})

it('keeps what is open for each page, on this device', async () => {
  const first = sides('board', 1600)
  await first.press('+left')
  await first.press('-right')
  await first.go('edit')
  const other = first.open()
  expect([other, sides('board', 1600, first.kept).open()]).toEqual([['right'], ['left']])
})

it('starts anew from what it cannot read', () => {
  expect(sides('edit', 1600, new Map([['picreation.panels', '{"edit":{"right":"no"}}']])).open()).toEqual(['right'])
})

it('keeps the storyboard library visible even on a narrow device that had the old inspector open', () => {
  const kept = new Map([['picreation.panels', '{"board":{"left":true,"right":true}}']])
  expect(sides('board', 1100, kept).open()).toEqual(['left'])
})

it('two windows on one project keep the forms of two items, until each is saved', async () => {
  const kept = new Map<string, string>()
  const load = () => {
    const session = { runs: [], preferences: {}, project: { name: '潮汐来信', dir: '/a' }, principal: { account: 'ann' } }
    const store = new Store(session as unknown as Session, { state: 'idle' })
    keepUnsent(store, { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, value) })
    let forms!: ReturnType<typeof useForms<{ name: string }>>
    function Forms() {
      forms = useForms<{ name: string }>(store, 'materials')
      return null
    }
    mount(<Forms />)
    return {
      type: (id: string, name: string) => act(async () => forms.fill(id, { name: '' }, { name })),
      save: (id: string) => act(async () => forms.drop(id)),
      shown: () => ['pier', 'tower'].map((id) => forms.filled(id, { name: '' }).name),
    }
  }
  const [one, other] = [load(), load()]
  await one.type('pier', '防波堤')
  await other.type('tower', '灯塔')
  expect(load().shown()).toEqual(['防波堤', '灯塔'])
  await one.save('pier')
  expect(load().shown()).toEqual(['', '灯塔'])
})
