import type { MovedProject, ProjectSummary, Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import type { toast } from '../../toast'
import { Storage } from './Storage'

// React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: 'gpu.example' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

// Each notice is shown as well, for its 撤销.
const toasted = vi.hoisted(() => vi.fn<typeof toast>())
vi.mock(import('../../toast'), async (original) => {
  const real = await original()
  return { ...real, toast: toasted.mockImplementation(real.toast) }
})

const ROOT = '/home/owner/.local/share/picreation/people/0123456789abcdef'

it('shows a person on a server where new projects go and the project open from 我的文件夹, with nothing of the server above it', () => {
  const session = {
    runs: [],
    app: { name: 'PiCreation', version: '1', projects: `${ROOT}/projects` },
    project: { name: '海报', dir: `${ROOT}/projects/海报` },
    preferences: {},
    principal: { scopes: ['view', 'edit', 'run', 'own'], root: ROOT },
    server: { name: '机房', role: 'member' },
  }
  const shown = mount(<Storage store={new Store(session as unknown as Session, { state: 'idle' })} />)
  expect([shown.text().includes('我的文件夹/projects/海报'), shown.text().includes('/home/owner')]).toEqual([true, false])
})

/**
 * 数据位置 in the desktop app's window, once 更改… moved the projects folder to the bigger disk its folder picker answers,
 * with `relocate` answering for the projects of the folder before.
 */
async function changedToBiggerDisk(relocate: (dirs: string[], to: string) => Promise<MovedProject[]>) {
  // The modules load anew for the desktop app's window, whose folder picker answers the bigger disk.
  vi.unstubAllGlobals()
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    picreationShell: { kernel: 'local', pickPath: () => Promise.resolve('/mnt/big') },
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.resetModules()
  const [{ Storage: Desktop }, { api }, { Store: DesktopStore }, { mount: desktop }] = await Promise.all([
    import('./Storage'),
    import('../../bridge'),
    import('../../store'),
    import('../../fakeDom'),
  ])
  const listed = [
    { dir: '/home/me/projects/海报', open: false },
    { dir: '/home/me/projects/当前', open: true },
    { dir: '/elsewhere/旧作', open: false, elsewhere: true },
  ]
  vi.spyOn(api, 'listProjects').mockResolvedValue(listed as ProjectSummary[])
  vi.spyOn(api, 'moveProjects').mockImplementation((dir) => Promise.resolve(dir))
  const moves = vi.spyOn(api, 'relocateProjects').mockImplementation(relocate)
  const session = {
    runs: [],
    app: { name: 'PiCreation', version: '1', projects: '/home/me/projects' },
    project: { name: '当前', dir: '/home/me/projects/当前' },
    models: { models: [], folders: [], found: [] },
    preferences: {},
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
  }
  const shown = desktop(<Desktop store={new DesktopStore(session as unknown as Session, { state: 'idle' })} />)
  await shown.click('更改…')
  return { shown, moves }
}

/** Where `relocateProjects` would put each of `dirs` in `to`. */
const placed = (dirs: string[], to: string): MovedProject[] => dirs.map((from) => ({ from, to: `${to}/${from.split('/').pop()}` }))

it('once the projects folder changed, 移过来 brings the projects left in the one before, and 撤销 takes them back', async () => {
  const { shown, moves } = await changedToBiggerDisk((dirs, to) => Promise.resolve(placed(dirs, to)))
  await shown.click('移过来')
  toasted.mock.lastCall?.[2]?.run()
  expect(moves.mock.calls).toEqual([
    [['/home/me/projects/海报'], '/mnt/big'],
    [['/mnt/big/海报'], '/home/me/projects'],
  ])
})

it('shows 正在移动… in place of 移过来 while the projects move, and takes their row away once they moved', async () => {
  let moved: () => void = () => undefined
  const { shown } = await changedToBiggerDisk((dirs, to) => new Promise((done) => (moved = () => done(placed(dirs, to)))))
  await shown.click('移过来')
  const during = [shown.text().includes('正在移动…'), shown.said().includes('移过来')]
  await shown.settle(moved)
  expect([during, shown.text().includes('原位置的项目')]).toEqual([[true, false], false])
})
