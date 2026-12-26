import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { goTo, startFromHome, type Target } from './pages'
import { Store, type Workspace } from './store'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

/** A window on `workspace`, begun from the canvas, which says where its cards go. */
function windowOn(workspace: Workspace) {
  const store = new Store({ runs: [], principal: { scopes: ['view', 'edit'] } } as unknown as Session, { state: 'idle' })
  store.set({ workspace, storyAt: { x: 1, y: 2 } })
  return store
}

it.each<[string, Workspace, Target, object]>([
  [
    'turns from 剧本 to 分镜, one editor, which goes on with where its cards go',
    'script',
    { workspace: 'board', shot: 's1' },
    { workspace: 'board', home: false, focusShot: 's1', storyAt: { x: 1, y: 2 } },
  ],
  ['leaves 剧本 for 剪辑, and forgets where its cards go', 'script', { workspace: 'edit' }, { workspace: 'edit', storyAt: null }],
  ['leaves 剪辑 for the project page, over the canvas', 'edit', { home: true }, { workspace: 'canvas', home: true, storyAt: null }],
])('%s', (_, from, to, there) => {
  const store = windowOn(from)
  goTo(store, to)
  expect(store.state).toMatchObject(there)
})

it('a viewer can inspect the cut from home but cannot open a composer or start editing shots', () => {
  const store = new Store({ runs: [], principal: { scopes: ['view'] } } as unknown as Session, { state: 'idle' })
  goTo(store, { home: true })
  for (const action of ['image', 'video', 'agent', 'board', 'script'] as const) {
    startFromHome(store, action)
    expect(store.state).toMatchObject({ home: true, homeAction: null, openAgent: false })
  }
  startFromHome(store, 'edit')
  expect(store.state).toMatchObject({ home: false, workspace: 'edit' })
})
