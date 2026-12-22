import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { browse } from '../chrome/FileBrowser'
import { keepStart, Store } from '../store'
import { toast } from '../toast'
import { projects } from './projects'

// A desktop window on a server, whose preload set the server's shell before the page's modules read it at import; the
// page's base is its project's on the server.
const server = vi.hoisted(() => {
  const shell = {
    kernel: 'server',
    pickAndUpload: vi.fn((_target: string, _title: string, _extensions?: string[]) => Promise.resolve([{ upload: 'u-1' }])),
  }
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: shell })
  vi.stubGlobal('document', { baseURI: 'https://gpu.example.com/p/0123456789abcdef/' })
  vi.stubGlobal('location', { hostname: 'gpu.example.com', assign: () => undefined })
  const kept = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  })
  return shell
})

vi.mock('../bridge', () => ({
  api: {
    importProject: vi.fn(() => Promise.resolve({ navigate: '/p/fedcba9876543210/' })),
    forgetProject: vi.fn(() => Promise.resolve()),
    openProject: vi.fn(() => Promise.resolve(null)),
    newProject: vi.fn(() => Promise.resolve(null)),
    trashProject: vi.fn(() => Promise.resolve({ batch: 'b' })),
    restoreProject: vi.fn(() => Promise.resolve()),
  },
}))
vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))
vi.mock('../chrome/FileBrowser', () => ({ browse: vi.fn(() => Promise.resolve(['/srv/projects/灯塔.picreation'])) }))

it('a project file picked in a window on a server is uploaded from this computer, never sent as a path', async () => {
  await projects.importPicked()

  expect(server.pickAndUpload).toHaveBeenCalledWith('/p/0123456789abcdef/projects/import', '导入项目', ['picreation'])
  expect(vi.mocked(api.importProject).mock.calls).toEqual([[{ upload: 'u-1' }]])
  expect(browse).not.toHaveBeenCalled()
})

it('what was written on a deleted project’s empty canvas is not in a new one of its folder, and is back with 撤销', async () => {
  /** The words on the empty canvas of the project in /projects/a, as a page that opens it has them. */
  const words = () => {
    const session = { document: { nodes: {}, edges: {} }, rev: 0, runs: [], project: { dir: '/projects/a' }, principal: { id: 'p' } }
    const store = new Store(session as unknown as Session, { state: 'idle' })
    keepStart(store, sessionStorage)
    return { store, prompt: store.state.start.recipe?.prompt }
  }
  const recipe = defaultRecipe(
    { model: 'm', tier: '', width: 1024, height: 1024, count: 1 },
    { capabilities: [], models: [], samplers: [], schedulers: [], controls: [] },
    '海边的灯塔',
  )
  const { store } = words()
  store.set({ start: { recipe } })
  await projects.trash(store, { key: 'a', dir: '/projects/a', name: '未命名项目' }, () => undefined)
  const deleted = words().prompt
  vi.mocked(toast).mock.lastCall?.[2]?.run()
  await vi.waitFor(() => expect(words().prompt).toBe('海边的灯塔'))
  expect(deleted).toBeUndefined()
})

/** Takes project 灯塔 off the list; returns what the library was told to hide and show. */
function forgetLighthouse() {
  vi.useFakeTimers()
  vi.mocked(api.forgetProject).mockClear()
  const hidden: boolean[] = []
  projects.forget(
    { dir: '/elsewhere/灯塔', name: '灯塔' },
    (on) => hidden.push(on),
    () => undefined,
  )
  return hidden
}

it('a project taken off the list comes back with 撤销, and the kernel never forgets it', async () => {
  const hidden = forgetLighthouse()
  vi.mocked(toast).mock.lastCall?.[2]?.run()
  await vi.runAllTimersAsync()
  expect(hidden).toEqual([true, false])
  expect(api.forgetProject).not.toHaveBeenCalled()
})

it.each([
  ['once its toast is gone', () => vi.advanceTimersByTimeAsync(8000)],
  ['as another project opens before then, as that page would list it again', () => projects.open('/projects/海边')],
  ['as a project file is imported before then, which opens it', () => projects.importPicked()],
])('a project taken off the list is forgotten %s', async (_, then) => {
  const hidden = forgetLighthouse()
  await then()
  expect(vi.mocked(api.forgetProject).mock.calls).toEqual([['/elsewhere/灯塔']])
  // Once only: the toast going later does not forget it again.
  await vi.runAllTimersAsync()
  expect(hidden).toEqual([true])
  expect(vi.mocked(api.forgetProject).mock.calls).toEqual([['/elsewhere/灯塔']])
})

it.each([
  ['the first of the others that opens', ['/projects/a', '/projects/b', '/projects/c'], ['/projects/a', '/projects/b'], 0],
  ['a new one, as none of them opens', ['/projects/a'], ['/projects/a'], 1],
])('for the open project to go, opens in its place %s', async (_, others, tried, made) => {
  vi.mocked(api.openProject).mockClear().mockRejectedValueOnce(new Error('这个项目在另一个窗口里打开着'))
  vi.mocked(api.newProject).mockClear()
  vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined)
  await projects.removeOpen({ key: 'k', dir: '/projects/灯塔', name: '灯塔', forget: false, keyed: false }, others)

  expect(vi.mocked(api.openProject).mock.calls).toEqual(tried.map((dir) => [dir]))
  expect(api.newProject).toHaveBeenCalledTimes(made)
})
