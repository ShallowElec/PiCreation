import type { Session } from '@picreation/kernel/shared/api'
import { afterEach, expect, it, vi } from 'vitest'
import { goTo } from './pages'
import { Store, type Workspace } from './store'
import { toast } from './toast'
import { register } from './unsaved'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

vi.mock(import('./toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

const leave: (() => void)[] = []
afterEach(() => leave.splice(0).forEach((unregister) => unregister()))
/** Something of this page's that waits to be saved. */
const waits = (name: string, save: () => Promise<boolean>) => leave.push(register({ left: () => `${name}：未连接`, save }))

/** A window on `workspace`, begun from the canvas, which says where its cards go. */
function windowOn(workspace: Workspace, scopes = ['view', 'edit']) {
  const store = new Store({ runs: [], principal: { scopes } } as unknown as Session, { state: 'idle' })
  store.set({ workspace, storyAt: { x: 1, y: 2 } })
  return store
}

it('saves one thing after another, and leaves the page once all of them are', async () => {
  const store = windowOn('script')
  let saved!: (ok: boolean) => void
  waits('剧本', () => new Promise((resolve) => (saved = resolve)))
  const film = vi.fn(async () => true)
  waits('影片', film)
  const going = goTo(store, { workspace: 'edit' })
  expect([film.mock.calls.length, store.state.workspace]).toEqual([0, 'script'])
  saved(true)
  expect(await going).toBe(true)
  expect(film).toHaveBeenCalledOnce()
  expect(store.state).toMatchObject({ workspace: 'edit', storyAt: null })
})

it('stays on the page while something cannot be saved, which it says, and saves the rest all the same', async () => {
  const store = windowOn('edit')
  waits('剧本', async () => false)
  const film = vi.fn(async () => true)
  waits('影片', film)
  expect(await goTo(store, { home: true })).toBe(false)
  expect(film).toHaveBeenCalledOnce()
  expect(store.state).toMatchObject({ workspace: 'edit', home: false })
  expect(toast).toHaveBeenCalledExactlyOnceWith('剧本：未连接，未切换')
})

it.each<[string, Workspace, Workspace, string[], { x: number; y: number } | null]>([
  [
    'turns from 剧本 to 分镜, one editor, which goes on with its words and where its cards go',
    'script',
    'board',
    ['view', 'edit'],
    { x: 1, y: 2 },
  ],
  ['lets a person go who may no longer edit, and so could never save', 'edit', 'canvas', ['view'], null],
])('%s', async (_, from, to, scopes, storyAt) => {
  const store = windowOn(from, scopes)
  const save = vi.fn(async () => false)
  waits('剧本', save)
  expect(await goTo(store, { workspace: to, shot: 's1' })).toBe(true)
  expect(save).not.toHaveBeenCalled()
  expect(store.state).toMatchObject({ workspace: to, focusShot: 's1', storyAt })
})
