import type { Session } from '@picreation/kernel/shared/api'
import { APP_COMMANDS, APP_MENUS } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { expect, it, vi } from 'vitest'
import { Navigation } from '../canvas/navigation'
import { View, type Open } from '../canvas/view'
import { mount } from '../fakeDom'
import { useStay } from '../modal'
import { placeAt } from '../places/places'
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

/** A page that may change its project, on the canvas, with picture `n1` looked into or edited, or neither. */
function rail(at: 'canvas' | 'focus' | 'edit') {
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

it('a ✦ icon does not take the window from a page that keeps it, such as a token shown once, and the page says why', async () => {
  const entry = (kind: string, id: string, data: object) => ({
    plugin: APP,
    version: '1.0.0',
    enabled: true,
    builtIn: true,
    kind,
    id,
    data,
  })
  const session = {
    document: { nodes: {}, edges: {} },
    history: {},
    saved: { state: 'saved' },
    runs: [],
    asks: [],
    plugins: { plugins: [] },
    unseenLogs: 0,
    backend: { models: [], backends: [], runsOn: {} },
    contributions: {
      entries: [...APP_COMMANDS.map((c) => entry('commands', c.id, c)), ...APP_MENUS.map((m, i) => entry('menus', String(i), m))],
    },
    downloads: { downloads: [] },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    project: { name: '海边灯塔', dir: '/projects/lighthouse' },
    llmSpent: [],
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const at = placeAt('external-agents')
  store.set({ place: at })
  const view = new View()
  const refused = vi.fn()
  // Held as the page of a token just made holds it (chrome/settings/ExternalAgents.tsx).
  function Keeps() {
    useStay(refused)
    return null
  }
  const page = mount(
    <>
      <Corners store={store} view={view} navigation={new Navigation(view)} />
      <Keeps />
    </>,
  )
  await page.click('设置')
  expect(store.state.place).toEqual(at)
  expect(refused).toHaveBeenCalledOnce()
})
