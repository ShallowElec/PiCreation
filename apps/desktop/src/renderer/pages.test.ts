import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { goTo, startFromHome, type Target } from './pages'
import { Store, type Workspace } from './store'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const keeping = vi.hoisted(() => ({ now: false }))
vi.mock(import('./modal'), async (original) => ({ ...(await original()), stayed: () => keeping.now }))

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

it('publishes the board and its shot together without first deselecting the cards on the script page', () => {
  const store = windowOn('script')
  store.set({ selected: new Set(['p']), focusShot: 'old', focusClip: 'clip' })
  const seen: unknown[] = []
  store.subscribe(() => {
    const { workspace, focusShot, focusClip, selected } = store.state
    seen.push([workspace, focusShot, focusClip, [...selected]])
  })
  goTo(store, { workspace: 'board', shot: 'new' })
  expect(seen).toEqual([['board', 'new', undefined, []]])
})

it('forgets a request for an empty shot if the next page opens before the board mounts', () => {
  const store = windowOn('canvas')
  goTo(store, { workspace: 'board', firstShot: true })
  goTo(store, { workspace: 'script', storyAt: { x: 3, y: 5 } })
  goTo(store, { workspace: 'board' })
  expect(store.state).toMatchObject({ workspace: 'board', firstShot: false, storyAt: { x: 3, y: 5 } })
})

it('a late board reveal cannot take the camera back after another visit to the canvas', async () => {
  const store = windowOn('board')
  store.set({ rev: 0 })
  await store.noteSending(Promise.resolve({ rev: 1 }))
  goTo(store, { cards: ['p'], sight: ['frame'] })
  goTo(store, { workspace: 'script' })
  goTo(store, { card: 'other' })
  store.set({ rev: 1 })
  await store.caughtUp()
  expect(store.state).toMatchObject({ showNode: 'other', bringIntoSight: null })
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

it('leaves a place for the page it goes to, unless a page of the place keeps the window', () => {
  const store = windowOn('canvas')
  store.set({ place: { place: 'settings' } })
  keeping.now = true
  goTo(store, { workspace: 'edit' })
  const kept = [store.state.place.place, store.state.workspace]
  keeping.now = false
  goTo(store, { workspace: 'edit' })
  expect([kept, store.state.place.place, store.state.workspace]).toEqual([['settings', 'canvas'], 'canvas', 'edit'])
})
