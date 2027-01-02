import type { LibraryItem } from '@picreation/plugin-api'
import { STRUCK_REASON, type BackendInfo, type ComponentInfo, type EnvInfo, type Session } from '@picreation/kernel/shared/api'
import type { Scope } from '@picreation/kernel/shared/auth'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { FirstUse } from './FirstUse'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => vi.restoreAllMocks())

const TASK = ['segment']

/**
 * The card of 选择对象, for a person who holds `scopes`, on a machine whose ONNX Runtime does that task once its
 * environment (51 MB) and its model (184 MB) are there; `stand` says how the two stand then, and what the engine offers.
 */
function card(scopes: Scope[] = ['admin'], onCancel?: () => void, onUse?: () => void) {
  const offer = {
    id: 'sam',
    kind: 'model' as const,
    name: 'SAM',
    size: 184e6,
    state: 'available' as const,
    capabilities: ['segment' as const],
  }
  const python = { plugin: 'p', id: 'onnx', name: 'ONNX Runtime', bytes: 51e6, state: 'absent' as const, previous: false }
  const at = (env: Partial<EnvInfo>, model: Partial<LibraryItem>, ready = false) => ({
    envs: [{ ...python, ...env }],
    backend: {
      models: ready ? [{ id: 'sam', name: 'SAM', backend: 'onnx', tiers: [], capabilities: ['segment'] }] : [],
      backends: [{ id: 'onnx', name: 'ONNX Runtime', plugin: 'p', ready, library: { items: [{ ...offer, ...model }] } }],
      runsOn: {},
    } as unknown as BackendInfo,
  })
  const session = { runs: [], components: [], principal: { scopes }, ...at({}, {}) }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 10e9, total: 100e9 })
  const install = vi.spyOn(api, 'envInstall').mockResolvedValue(undefined)
  const library = vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
  const elsewhere = onUse && { name: 'fal', price: '价格未知', onUse }
  const page = mount(<FirstUse store={store} tasks={TASK} name="选择对象" elsewhere={elsewhere} {...(onCancel ? { onCancel } : {})} />)
  const stand = (...now: Parameters<typeof at>) => page.settle(() => store.set(at(...now)))
  return { page, store, stand, install, library }
}
const half = { progress: { fraction: 0.5, phase: '正在下载' } }

it('one press fetches the environment and the model, and one figure counts up through both until the tool works', async () => {
  const { page, stand, install, library } = card()
  const shown = [page.text()]
  const look = () => shown.push(page.text())
  await page.click('下载')
  look()
  await stand({ state: 'installing', ...half }, {})
  look()
  await stand({ state: 'installing', ...half }, { state: 'downloading', ...half })
  look()
  await stand({ state: 'ready' }, { state: 'downloading', ...half })
  look()
  await stand({ state: 'ready' }, { state: 'installed' })
  look()
  await stand({ state: 'ready' }, { state: 'installed' }, true)
  look()
  expect({ asked: [install.mock.calls, library.mock.calls], shown }).toEqual({
    asked: [[['p', 'onnx']], [['download', ['sam'], 'onnx']]],
    shown: [
      '选择对象首次使用需下载约 235 MB下载',
      '选择对象下载中0 / 235 MB',
      '选择对象下载中25 / 235 MB',
      '选择对象下载中118 / 235 MB',
      '选择对象下载中143 / 235 MB',
      '选择对象准备中',
      '',
    ],
  })
})

it('the number is corrected in place once the look for newer versions says how large uv is', async () => {
  const { page, store } = card()
  const uv = { id: 'uv', owner: 'picreation.app', name: 'uv', purpose: '', state: 'missing' as const } satisfies ComponentInfo
  await page.settle(() => store.set({ components: [uv] }))
  const before = page.text()
  await page.settle(() => store.set({ components: [{ ...uv, size: 20e6 }] }))
  expect([before, page.text()]).toEqual(['选择对象首次使用需下载约 235 MB下载', '选择对象首次使用需下载约 255 MB下载'])
})

it('× stops what is on its way, and 取消 puts the tool down', async () => {
  const putDown = vi.fn()
  const { page, stand, library } = card(['admin'], putDown)
  const cancel = vi.spyOn(api, 'envCancel').mockResolvedValue(undefined)
  await stand({ state: 'installing' }, { state: 'downloading' })
  await page.click('取消')
  expect([cancel.mock.calls, library.mock.calls]).toEqual([[['p', 'onnx']], [['cancel', ['sam'], 'onnx']]])
  await stand({}, {})
  await page.click('取消')
  expect(putDown).toHaveBeenCalledOnce()
})

it('× waits until all of what was asked for is on its way, so none of it comes after all, and leads back to 下载', async () => {
  const { page, stand, library } = card()
  const cancel = vi.spyOn(api, 'envCancel').mockResolvedValue(undefined)
  await page.click('下载')
  await stand({ state: 'installing' }, {})
  const waits = page.tagged('button').some((b) => b['aria-label'] === '取消' && 'disabled' in b)
  await stand({ state: 'installing' }, { state: 'downloading' })
  await page.click('取消')
  await stand({}, {})
  expect({ waits, asked: [cancel.mock.calls, library.mock.calls.at(-1)], then: page.text() }).toEqual({
    waits: true,
    asked: [[['p', 'onnx']], ['cancel', ['sam'], 'onnx']],
    then: '选择对象首次使用需下载约 235 MB下载',
  })
})

it('the environment that failed leaves how far the model is in sight, with × that stops it', async () => {
  const { page, stand, library } = card()
  await stand({ state: 'failed', problem: '磁盘空间不足，腾出空间后重试' }, { state: 'downloading', ...half })
  const said = page.text()
  await page.click('取消')
  expect({ said, asked: library.mock.calls }).toEqual({
    said: '选择对象磁盘空间不足，腾出空间后重试下载中92 / 235 MB重试',
    asked: [['cancel', ['sam'], 'onnx']],
  })
})

it('a download the person paused says so, and 继续 goes on with it', async () => {
  const { page, stand, install, library } = card()
  await stand({ state: 'ready' }, { state: 'downloading', paused: true, ...half })
  const said = page.text()
  await page.click('继续')
  expect({ said, asked: [install.mock.calls, library.mock.calls] }).toEqual({
    said: '选择对象已暂停93 / 185 MB继续',
    asked: [[], [['download', ['sam'], 'onnx']]],
  })
})

it('a tool gives a live remaining time, never the last estimate after a pause or while the environment has no estimate', async () => {
  const { page, stand } = card()
  const model = { state: 'downloading' as const, progress: { fraction: 0.5, bytesPerSecond: 2e6, etaSeconds: 95 } }
  await stand({ state: 'installing' }, model)
  expect(page.text()).not.toContain('剩余')
  await stand({ state: 'ready' }, model)
  expect(page.text()).toContain('剩余约 1 分 35 秒')
  await stand({ state: 'ready' }, { ...model, paused: true })
  expect(page.text()).not.toContain('剩余')
  expect(page.said()).toContain('继续')
})

it('a tool reporting only a fraction can show the queue’s time, but never that of another transfer or an ambiguous match', async () => {
  const { page, store, stand } = card()
  const group = { id: 'a', state: 'running' as const, name: 'SAM', size: 184e6, bytes: 92e6, parts: [], etaSeconds: 90 }
  const queue = (...downloads: (typeof group)[]) => page.settle(() => store.set({ downloads: { ...store.state.downloads, downloads } }))
  await stand({ state: 'ready' }, { state: 'downloading', ...half })
  await queue({ ...group, bytes: 46e6 })
  expect(page.text()).not.toContain('剩余')
  await queue(group)
  expect(page.text()).toContain('剩余约 1 分 30 秒')
  await queue(group, { ...group, id: 'b', etaSeconds: 600 })
  expect(page.text()).not.toContain('剩余')
})

it('retrying the failed environment leaves a paused model paused', async () => {
  const { page, stand, install, library } = card()
  await stand({ state: 'failed', problem: '安装中断' }, { state: 'downloading', paused: true, ...half })
  await page.click('重试')
  expect(install).toHaveBeenCalledExactlyOnceWith('p', 'onnx')
  expect(library).not.toHaveBeenCalled()
})

it('a model retry reports insufficient space and waits for the person to retry after making room', async () => {
  const { page, stand, install, library } = card()
  await stand({ state: 'ready' }, { state: 'failed', problem: '连接中断' })
  vi.mocked(api.libraryDisk).mockResolvedValueOnce({ free: 10e6, total: 100e9 })
  await page.click('重试')
  expect(page.text()).toContain('磁盘空间不足')
  expect(library).not.toHaveBeenCalled()
  await page.click('重试')
  expect(library).toHaveBeenCalledExactlyOnceWith('download', ['sam'], 'onnx')
  expect(install).not.toHaveBeenCalled()
})

it('a tool can resume when the disk only fits the remaining bytes', async () => {
  const { page, stand, library } = card()
  await stand({ state: 'ready' }, { state: 'failed', problem: '连接中断', progress: { fraction: 0.75 } })
  vi.mocked(api.libraryDisk).mockResolvedValueOnce({ free: 46e6, total: 100e9 })
  await page.click('重试')
  expect(library).toHaveBeenCalledExactlyOnceWith('download', ['sam'], 'onnx')
})

it('a failed environment still retries while another engine starts, independently of free space on the models disk', async () => {
  const { page, store, stand, install, library } = card()
  await stand({ state: 'failed', problem: '安装中断' }, { state: 'installed' })
  await page.settle(() => store.set({ backend: { ...store.state.backend, starting: true } }))
  await page.click('重试')
  expect(install).toHaveBeenCalledExactlyOnceWith('p', 'onnx')
  expect(api.libraryDisk).not.toHaveBeenCalled()
  expect(library).not.toHaveBeenCalled()
  await stand({ state: 'ready' }, { state: 'installed' }, true)
  expect(page.text()).toBe('')
})

it('if the failed environment vanished while another engine starts, the old card does not get stuck after a retry', async () => {
  const { page, store, stand, install } = card()
  await stand({ state: 'failed', problem: '安装中断' }, { state: 'installed' })
  const { backend, envs } = store.state
  await page.settle(() => store.set({ backend: { ...backend, starting: true }, envs: [] }))
  await page.click('重试')
  expect(install).not.toHaveBeenCalled()
  await page.settle(() => store.set({ backend, envs }))
  expect(page.said()).toContain('重试')
  await page.click('重试')
  expect(install).toHaveBeenCalledExactlyOnceWith('p', 'onnx')
})

it('once all of it is here, × puts the tool down', async () => {
  const putDown = vi.fn()
  const { page, stand } = card(['admin'], putDown)
  await stand({ state: 'ready' }, { state: 'installed' })
  await page.click('取消')
  expect(putDown).toHaveBeenCalledOnce()
})

it('another engine that starts meanwhile takes the card away from nobody', async () => {
  const { page, store, stand } = card()
  await stand({ state: 'installing', ...half }, { state: 'downloading', ...half })
  const before = page.text()
  await page.settle(() => store.set({ backend: { ...store.state.backend, starting: true } }))
  expect([before, page.text()]).toEqual(['选择对象下载中118 / 235 MB', '选择对象下载中118 / 235 MB'])
})

it('a download that stopped says why, and 重试 fetches only what is not there', async () => {
  const { page, stand, install, library } = card()
  await stand({ state: 'ready' }, { state: 'failed', problem: '连接中断' })
  const said = page.text()
  await page.click('重试')
  expect({ said, asked: [install.mock.calls, library.mock.calls], then: page.text() }).toEqual({
    said: '选择对象连接中断重试',
    asked: [[], [['download', ['sam'], 'onnx']]],
    then: '选择对象下载中0 / 185 MB',
  })
})

it('重试 of two that stopped counts as under way though the kernel has told of one of them alone', async () => {
  const { page, store, stand } = card()
  await stand({ state: 'failed' }, { state: 'failed' })
  await page.click('重试')
  await page.settle(() => store.set({ envs: store.state.envs.map((env) => ({ ...env, state: 'installing' as const })) }))
  const [one, before] = [page.text(), page.said()]
  await stand({ state: 'installing' }, { state: 'failed' })
  expect([one, before.includes('重试'), page.said().includes('重试')]).toEqual(['选择对象下载中0 / 235 MB', false, true])
})

const failure = { state: 'failed', problem: '无法连接下载源：检查网络或代理后重试', detail: 'dns error' } as const
it.each([
  ['an environment that did not install', failure, { state: 'installed' }],
  ['a model that did not download', { state: 'ready' }, failure],
] as const)('%s says why in a sentence, and what the source or uv said once 详情 is pressed', async (_, env, model) => {
  const { page, stand } = card()
  await stand(env, model)
  const before = page.text()
  await page.click('详情')
  expect([before, page.text()]).toEqual([
    '选择对象无法连接下载源：检查网络或代理后重试重试详情',
    '选择对象无法连接下载源：检查网络或代理后重试重试详情dns error',
  ])
})

it('a press the kernel refuses says why, until a later one is taken', async () => {
  const { page, stand, install } = card()
  install.mockRejectedValue(new KernelError('unavailable', '磁盘空间不足', { detail: 'ENOSPC' }))
  await page.click('下载')
  await page.click('详情')
  const refused = page.text()
  await stand({ state: 'installing' }, { state: 'downloading' })
  await stand({}, {})
  expect([refused, page.text()]).toEqual(['选择对象磁盘空间不足重试详情ENOSPC', '选择对象首次使用需下载约 235 MB下载'])
})

it('an environment made for an older version is an update, not a first use', async () => {
  const { page, stand } = card()
  await stand({ state: 'outdated' }, { state: 'installed' })
  expect(page.text()).toBe('选择对象更新需下载约 50 MB更新')
})

const MEMBER: Scope[] = ['view', 'edit', 'run']
it.each<[string, Scope[], object, string]>([
  ['a server’s member, as only its owner installs there', MEMBER, {}, '「ONNX Runtime」：联系所有者安装'],
  ['a server’s member too, where nobody can install it', MEMBER, { unsupported: '需要 macOS 14' }, '「ONNX Runtime」：需要 macOS 14'],
  ['where the engine does not run on the system', ['admin'], { unsupported: '需要 macOS 14' }, '「ONNX Runtime」：需要 macOS 14'],
  ['where its plugin crashed too often', ['admin'], { problem: STRUCK_REASON }, `「ONNX Runtime」：${STRUCK_REASON}`],
  ['where no engine is made for it', ['admin'], { problem: '未连接' }, '没有能选出物体的引擎'],
])('says why no engine here does it, and what else would, to %s', async (_, scopes, how, why) => {
  const use = vi.fn()
  const { page, store } = card(scopes, undefined, use)
  const { problem, unsupported } = how as { problem?: string; unsupported?: string }
  const [engine] = store.state.backend.backends
  const { library, ...told } = engine!
  const stands = problem ? { ...told, problem } : { ...told, library: { ...library!, ...(unsupported ? { unsupported } : {}) } }
  await page.settle(() => store.set({ backend: { ...store.state.backend, backends: [stands] } }))
  const said = page.text()
  await page.click('用 fal价格未知')
  expect({ said, used: use.mock.calls.length }).toEqual({ said: `选择对象${why}用 fal价格未知`, used: 1 })
})
