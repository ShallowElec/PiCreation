import type { Session } from '@picreation/kernel/shared/api'
import { APP_COMMANDS } from '@picreation/kernel/shared/appContributions'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { expect, it, vi } from 'vitest'
import { Navigation } from '../canvas/navigation'
import { View, type Open } from '../canvas/view'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { Corners } from './Corners'

// The page in a browser: its modules read the window, location and storage at import. React checks the window for a
// focused iframe on each commit, and `act` warns unless told it runs in a test. Nothing is laid out, so nothing resizes.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/**
 * A page that may change its project, on the canvas, with picture `n1` looked into or edited, or neither; `more`
 * puts its own in the session, such as a document and its runs.
 */
function rail(at: 'canvas' | 'focus' | 'edit', more: object = {}) {
  const session = {
    document: { nodes: {}, edges: {} },
    history: {},
    saved: { state: 'saved' },
    runs: [],
    asks: [],
    plugins: { plugins: [] },
    unseenLogs: 0,
    backend: { models: [], backends: [], runsOn: {} },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    project: { name: '海边灯塔', dir: '/projects/lighthouse' },
    llmSpent: [],
    principal: { scopes: ['view', 'edit', 'run', 'own'] },
    ...more,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const view = new View()
  if (at === 'focus') view.setOpen({ node: 'n1', depth: 1 } as Open)
  if (at === 'edit') store.set({ edited: { node: 'n1', step: null } })
  return mount(<Corners store={store} view={view} navigation={new Navigation(view)} />)
}

it.each([
  ['on the canvas', 'canvas', true],
  ['not while a picture is looked into', 'focus', false],
  ['not while a picture is edited on its own', 'edit', false],
] as const)('the rail offers ＋ to add a node %s', (_, at, offered) => {
  expect(
    rail(at)
      .said()
      .some((name) => name.startsWith('添加')),
  ).toBe(offered)
})

it.each([
  [4, '×4'],
  [1, null],
])('a queue row of a run that makes %i says how many with a badge: %s', async (count, badge) => {
  const recipe = defaultRecipe(
    { model: 'm', tier: '', width: 512, height: 512, count },
    { models: [], samplers: [], schedulers: [], controls: [] } as never,
    '灯塔',
  )
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const page = rail('canvas', {
    document: { nodes: { n1: { id: 'n1', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    runs: [{ node: 'n1', state: 'running', progress: 0.5 }],
    // The star row with its 队列 alone, as the kernel's index lists it.
    contributions: {
      entries: [
        { ...app, kind: 'commands', id: 'queue', data: APP_COMMANDS.find((c) => c.id === 'queue') },
        { ...app, kind: 'menus', id: '0', data: { menu: 'star.row', command: 'queue', order: 10 } },
      ],
    },
  })
  await page.click('队列：1 项生成中')
  expect(/×\d+/.exec(page.text())?.[0] ?? null).toBe(badge)
})
