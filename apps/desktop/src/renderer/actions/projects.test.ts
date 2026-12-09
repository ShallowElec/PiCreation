import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { browse } from '../chrome/FileBrowser'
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
  vi.stubGlobal('sessionStorage', { setItem: () => undefined })
  return shell
})

vi.mock('../bridge', () => ({
  api: {
    importProject: vi.fn(() => Promise.resolve({ navigate: '/p/fedcba9876543210/' })),
    forgetProject: vi.fn(() => Promise.resolve()),
    openProject: vi.fn(() => Promise.resolve(null)),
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

/** Takes project 灯塔 off the list; returns what the library was told to hide and show. */
function forgetLighthouse() {
  vi.useFakeTimers()
  vi.mocked(api.forgetProject).mockClear()
  const hidden: boolean[] = []
  projects.forget(
    { dir: '/elsewhere/灯塔', name: '灯塔', open: false },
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
