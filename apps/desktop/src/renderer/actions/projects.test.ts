import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import type { Shell } from '../../shared/shell'
import type * as Bridge from '../bridge'
import { api } from '../bridge'
import { browse } from '../chrome/FileBrowser'
import { keepStart, keepUnsent, Store } from '../store'
import { toast } from '../toast'
import { register } from '../unsaved'
import { hearExports, projects } from './projects'

// A desktop window on a server, whose preload set the server's shell before the page's modules read it at import; the
// page's base is its project's on the server.
const { link, local, server } = vi.hoisted(() => {
  const shell = {
    kernel: 'server',
    pickAndUpload: vi.fn((_target: string, _title: string, _extensions?: string[]) => Promise.resolve([{ upload: 'u-1' }])),
  }
  const link = { click: vi.fn() }
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, picreationShell: shell }))
  vi.stubGlobal('document', { baseURI: 'https://gpu.example.com/p/0123456789abcdef/', createElement: () => link })
  vi.stubGlobal('location', { hostname: 'gpu.example.com', assign: () => undefined })
  for (const storage of ['sessionStorage', 'localStorage']) {
    const kept = new Map<string, string>()
    vi.stubGlobal(storage, {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
      clear: () => kept.clear(),
    })
  }
  return { link, local: { shell: undefined as Shell | undefined }, server: shell }
})
beforeEach(() => {
  vi.useRealTimers()
  sessionStorage.clear()
  local.shell = undefined
})

// The desktop app's window on its own kernel where a test sets its shell.
vi.mock(import('../shell'), async (original) => ({
  ...(await original()),
  get shell() {
    return local.shell
  },
}))
vi.mock('../bridge', () => ({
  randomId: () => 'job-1',
  api: {
    exportProject: vi.fn(),
    cleanUnused: vi.fn(() => Promise.resolve({ count: 0, bytes: 0 })),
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

it('what was written in a deleted project and not sent is not in a new one of its folder, and is back with 撤销', async () => {
  /** The words on the empty canvas of the project in /projects/a and beside its pages, as a page that opens it has them. */
  const words = () => {
    const session = { document: { nodes: {}, edges: {} }, rev: 0, runs: [], project: { dir: '/projects/a' }, principal: { id: 'p' } }
    const store = new Store(session as unknown as Session, { state: 'idle' })
    keepStart(store, sessionStorage)
    keepUnsent(store, localStorage)
    return { store, kept: [store.state.start.recipe?.prompt, store.state.unsent] }
  }
  const recipe = defaultRecipe(
    { model: 'm', tier: '', width: 1024, height: 1024, count: 1 },
    { capabilities: [], models: [], samplers: [], schedulers: [], controls: [] },
    '海边的灯塔',
  )
  const { store } = words()
  store.set({ start: { recipe }, unsent: { comment: '等潮水退去。' } })
  await projects.trash(store, { key: 'a', dir: '/projects/a', name: '未命名项目' }, () => undefined)
  const deleted = words().kept
  vi.mocked(toast).mock.lastCall?.[2]?.run()
  await vi.waitFor(() => expect(words().kept).toEqual(['海边的灯塔', { comment: '等潮水退去。' }]))
  expect(deleted).toEqual([undefined, {}])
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

it('saves what was typed here before another project opens, and again before a server’s page for it takes over', async () => {
  const did: string[] = []
  let dirty = true
  const forget = register({
    left: () => (dirty ? '剧本：正在保存' : undefined),
    save: async () => {
      dirty = false
      did.push('saved')
      return true
    },
  })
  vi.mocked(api.openProject).mockImplementationOnce(() => {
    did.push('opened')
    dirty = true
    return Promise.resolve({ navigate: '/p/fedcba9876543210/' })
  })
  vi.stubGlobal('location', { ...location, assign: (address: string) => did.push(address) })
  await projects.open('/projects/harbor')
  forget()
  expect(did).toEqual(['saved', 'opened', 'saved', '/p/fedcba9876543210/'])
})

it.each([
  ['导出', '未导出', () => projects.export({ dir: '/projects/harbor', name: '雾港', open: true }), api.exportProject],
  ['清理未使用的文件', '未清理', () => projects.clean(() => undefined), api.cleanUnused],
])('%s of the open project is not done without an edit that cannot be saved, which it says', async (_, not, act, asked) => {
  onTestFinished(register({ left: () => '剧本：未连接', save: () => Promise.resolve(false) }))
  vi.mocked(asked).mockClear()
  await act()
  expect([vi.mocked(asked).mock.calls, vi.mocked(toast).mock.lastCall]).toEqual([[], [`剧本：未连接，${not}`]])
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

it('opens none in place of the open project once that cannot be left, so the person is asked about it once', async () => {
  vi.mocked(api.openProject).mockClear().mockRejectedValueOnce(new KernelError('unavailable', '更改还没有保存：磁盘空间不足'))
  vi.mocked(api.newProject).mockClear()
  const project = { key: 'k', dir: '/projects/灯塔', name: '灯塔', forget: false, keyed: false }
  await expect(projects.removeOpen(project, ['/projects/a', '/projects/b'])).rejects.toThrow('更改还没有保存')
  expect([vi.mocked(api.openProject).mock.calls, vi.mocked(api.newProject).mock.calls]).toEqual([[['/projects/a']], []])
})

const harbor = { dir: '/projects/harbor', name: '雾港', open: true }
/**
 * Has the desktop app's window export the open project into /out, asking the kernel as the page does, which goes on until
 * the page `goes`.
 */
async function exportHarbor() {
  local.shell = { pickPath: () => Promise.resolve('/out') } as unknown as Shell
  const bridge = await vi.importActual<typeof Bridge>('../bridge')
  const answer = Promise.withResolvers<Response>()
  vi.stubGlobal('fetch', () => answer.promise)
  const exports = vi.mocked(api.exportProject).mockImplementationOnce(bridge.api.exportProject)
  void projects.export(harbor)
  await vi.waitFor(() => expect(exports).toHaveBeenCalledOnce())
  // Chrome cuts off what the page asked for first. Then the page is gone, and what it was still to do with it.
  const goes = async () => {
    vi.useFakeTimers()
    answer.reject(new TypeError('Failed to fetch'))
    await vi.advanceTimersByTimeAsync(500)
    vi.useRealTimers()
  }
  return { exports, goes }
}

it.each<[string, () => ReturnType<typeof api.exportProject>, string]>([
  ['is done', () => Promise.resolve({ path: '/out/雾港.picreation' }), '已导出「雾港」'],
  [
    'failed',
    () => Promise.reject(new Error("ENOENT: no such file or directory, open '/projects/harbor/assets/a.png'")),
    '导出「雾港」失败：找不到要用的文件或文件夹，它可能已被移走或删除',
  ],
])('an export goes on as the page is loaded anew, and the page that loads says once that it %s', async (_, end, said) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const { exports, goes } = await exportHarbor()
  await goes()
  exports.mockImplementationOnce(end)
  hearExports()
  await vi.waitFor(() => expect(vi.mocked(toast).mock.calls.map(([text]) => text)).toEqual([said]))
  hearExports()
  const asked = [{ job: 'job-1', folder: '/out', dir: harbor.dir }]
  expect(exports.mock.calls).toEqual([asked, asked])
})

it('does not start an export the next page could not follow', async () => {
  local.shell = { pickPath: () => Promise.resolve('/out') } as unknown as Shell
  vi.spyOn(sessionStorage, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Full', 'QuotaExceededError')
  })
  await projects.export(harbor)
  expect(api.exportProject).not.toHaveBeenCalled()
  expect(vi.mocked(toast).mock.lastCall?.[0]).toContain('未能保存「雾港」的导出记录')
})

it('does not delete the open project while it is being exported, nor opens another in its place', async () => {
  await exportHarbor()
  const { dir, name } = harbor
  const removing = projects.removeOpen({ key: 'k', dir, name, forget: false, keyed: false }, ['/projects/a'])
  await expect(removing).rejects.toThrow('请等待导出完成')
  expect(api.openProject).not.toHaveBeenCalled()
})

it.each([
  ['导出', () => projects.export(harbor), 'exportProject'],
  ['清理', () => projects.clean(() => undefined), 'cleanUnused'],
] as const)('%s waits for what is still being saved here, and says what could not be', async (then, act, asked) => {
  vi.mocked(api.exportProject).mockResolvedValue({})
  const call = vi.mocked(api[asked]).mockClear()
  const saving = Promise.withResolvers<boolean>()
  const made = '局部重绘：正在保存'
  const forget = register({ left: () => made, save: () => saving.promise })
  const first = act()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const before = call.mock.calls.length
  saving.resolve(true)
  await first
  expect([before, call.mock.calls.length]).toEqual([0, 1])
  forget()
  const drop = register({ left: () => made, save: () => Promise.resolve(false) })
  await act()
  drop()
  expect([call.mock.calls.length, vi.mocked(toast).mock.lastCall?.[0]]).toEqual([1, `${made}，未${then}`])
})

it.each<[string, (answer: PromiseWithResolvers<{ download: string }>) => void, string[]]>([
  ['another project once it downloads the file of an export', ({ resolve }) => resolve({ download: '/export/1' }), ['下载', '打开']],
  ['none where the export before that fails, to show why', ({ reject }) => reject(new Error('空间不足')), ['空间不足', '空间不足']],
])('a browser opens %s', async (_, end, told) => {
  const did: string[] = []
  link.click.mockImplementationOnce(() => void did.push('下载'))
  vi.mocked(api.openProject).mockImplementationOnce(() => {
    did.push('打开')
    return Promise.resolve(null)
  })
  const answer = Promise.withResolvers<{ download: string }>()
  vi.mocked(api.exportProject).mockReturnValueOnce(answer.promise)
  // The kernel takes longer than anything the page does by itself.
  setTimeout(end, 0, answer)
  const failed = (error: unknown) => void did.push((error as Error).message)
  await Promise.all([projects.export(harbor).catch(failed), projects.open('/projects/a').catch(failed)])
  expect(did).toEqual(told)
})
