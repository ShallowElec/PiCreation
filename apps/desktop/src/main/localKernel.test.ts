import type { Principal } from '@picreation/kernel/shared/auth'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { afterEach, expect, it, vi } from 'vitest'
import { AppWindow } from './appWindow'
import { LocalKernel, openFirst, rejoin, type Reliance } from './localKernel'
import type { Shown } from './senders'

const token = (kind: Principal['kind'], scopes: Principal['scopes'], expiresAt: number | null = null): Principal => ({
  id: kind,
  name: kind,
  kind,
  scopes,
  createdAt: 0,
  expiresAt,
})

const BILLING: MachineInfo = {
  id: 'm-aaaaaaaaaa',
  name: 'A6000 租用',
  transport: { kind: 'direct', url: 'http://127.0.0.1:9' },
  billed: true,
  rate: { amount: 2.6, currency: 'CNY' },
  session: { startedAt: 0, runSeconds: 0, standingSeconds: 60 },
  state: { state: 'connected' },
  engines: [],
  models: 0,
}

const NOTHING: Reliance = {
  tokens: [],
  remote: false,
  machines: [],
  colab: { held: [], pending: [] },
  unsaved: null,
  ended: { runs: 0, billed: false },
  runs: [],
  turns: 0,
  film: null,
  downloads: [],
}

afterEach(() => void vi.useRealTimers())

/**
 * The kernel with the window on a server, or on 本机 once `back` is called, whose starts go as `start` says; what it was
 * told to do.
 */
function kernel(reliance: Reliance | Error, start: () => Promise<void> = async () => undefined) {
  const did: string[] = []
  let onServer = true
  let quitting = false
  const local = new LocalKernel({
    start: () => {
      did.push('start')
      return start()
    },
    stop: async () => void did.push('stop'),
    onServer: () => onServer,
    reliance: async () => {
      if (reliance instanceof Error) throw reliance
      return reliance
    },
    gaveUp: async (why) => void did.push(`gave up: ${why}`),
    quitting: () => quitting,
    log: (message) => did.push(message),
  })
  return { local, did, back: () => (onServer = false), quit: () => (quitting = true) }
}

it.each<[string, Reliance | Error, boolean]>([
  ['stops when nothing is paired to it', NOTHING, true],
  ['stops when the only extension’s token lapsed', { ...NOTHING, tokens: [token('device', ['sites'], 1)] }, true],
  [
    'stops when the only device is one that reaches it over remote access, which is off',
    { ...NOTHING, tokens: [token('device', ['view', 'edit'])] },
    true,
  ],
  ['keeps running when the browser extension is paired', { ...NOTHING, tokens: [token('device', ['sites'])] }, false],
  ['keeps running when an external agent is', { ...NOTHING, tokens: [token('agent', ['view', 'edit', 'run'])] }, false],
  ['keeps running while remote access is on', { ...NOTHING, remote: true }, false],
  ['keeps running while a machine would go on billing without it', { ...NOTHING, machines: [BILLING] }, false],
  ['keeps running while a GPU of Google Colab was not given back', { ...NOTHING, colab: { held: [], pending: [{ id: 'job-1' }] } }, false],
  [
    'keeps running while it cannot tell of such a GPU',
    { ...NOTHING, colab: { held: [], pending: [], unread: { message: '无法读取任务记录' } } },
    false,
  ],
  ['keeps running while the project’s changes cannot be saved', { ...NOTHING, unsaved: '磁盘空间不足，腾出空间后重试' }, false],
  ['keeps running while a generation is queued', { ...NOTHING, runs: [{ state: 'queued' }] }, false],
  ['keeps running while a generation runs', { ...NOTHING, runs: [{ state: 'running' }] }, false],
  ['stops when the only generation failed', { ...NOTHING, runs: [{ state: 'failed' }] }, true],
  ['keeps running while the built-in agent takes a turn', { ...NOTHING, turns: 1 }, false],
  ['keeps running while a film is exported', { ...NOTHING, film: { kind: 'export', cut: '终剪' } }, false],
  ['keeps running while a download is under way', { ...NOTHING, downloads: [{ state: 'running' }] }, false],
  ['keeps running while a download waits in line', { ...NOTHING, downloads: [{ state: 'queued' }] }, false],
  ['stops when the downloads are paused or done', { ...NOTHING, downloads: [{ state: 'paused' }, { state: 'done' }] }, true],
  ['keeps running when it cannot say what relies on it', new Error('connect ECONNREFUSED'), false],
])('with the window on a server, the local kernel %s', async (_, reliance, stops) => {
  const { local, did } = kernel(reliance)
  await local.settle()
  expect(did.includes('stop')).toBe(stops)
  expect(local.running).toBe(!stops)
})

it('starts the kernel it stopped again before the window comes back to 本机, and only once', async () => {
  const { local, did, back } = kernel(NOTHING)
  await local.settle()
  back()
  await Promise.all([local.run(), local.run()])
  expect(did).toEqual(['stop', 'start'])
  expect(local.running).toBe(true)
})

it('leaves the kernel running when the window came back to 本机 while it was asked what relies on it', async () => {
  let answer!: (reliance: Reliance) => void
  let onServer = true
  const did: string[] = []
  const local = new LocalKernel({
    start: async () => void did.push('start'),
    stop: async () => void did.push('stop'),
    onServer: () => onServer,
    reliance: () => new Promise((resolve) => (answer = resolve)),
    gaveUp: async () => undefined,
    quitting: () => false,
    log: (message) => did.push(message),
  })
  const settling = local.settle()
  await Promise.resolve()
  onServer = false
  const running = local.run()
  answer(NOTHING)
  await Promise.all([settling, running])
  expect(did).toEqual([])
})

it('starts again after it was stopped for an update that could not be installed, whatever relies on it', async () => {
  const { local, did } = kernel({ ...NOTHING, remote: true })
  await local.stop()
  await local.run()
  expect(did).toEqual(['stop', 'start'])
})

it('starts a kernel that ended by itself again, three times in ten minutes, and then once the person says so', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 0 })
  const { local, did } = kernel(NOTHING)
  const again = ['starting the kernel again: 已退出', 'start']
  for (let i = 0; i < 4; i++) await local.ended('已退出')
  expect(did).toEqual([...again, ...again, ...again, 'gave up: 已退出', ...again])
  expect(local.running).toBe(true)
  for (let i = 0; i < 3; i++) await local.ended('已退出')
  vi.setSystemTime(10 * 60_000)
  await local.ended('已退出')
  expect(did.filter((what) => what.startsWith('gave up'))).toHaveLength(1)
})

it('counts a start that fails among them, and starts nothing once the app quits over it', async () => {
  const failing = kernel(NOTHING, async () => {
    if (failing.did.some((what) => what.startsWith('gave up'))) failing.quit()
    throw new Error('端口被占用')
  })
  await expect(failing.local.ended('已退出')).rejects.toThrow('端口被占用')
  await expect(failing.local.run()).rejects.toThrow()
  expect(failing.did.filter((what) => !what.startsWith('starting'))).toEqual([
    ...Array<string>(3).fill('start'),
    'gave up: 端口被占用',
    'start',
  ])
})

it('leaves a kernel that ended by itself down once it is not needed', async () => {
  const { local, did } = kernel(NOTHING)
  await Promise.all([local.stop(), local.ended('已退出')])
  expect(did).toEqual(['stop'])
})

it.each([
  ['the kernel that ended meanwhile is started again', 1, true],
  ['the page does not load a second time either, which it says', 2, false],
])('opens the first window once more when its page did not load, and %s', async (_, failures, opens) => {
  const { local, did } = kernel(NOTHING)
  let failing = failures
  const open = async () => {
    did.push('open')
    if (failing-- > 0) throw new Error('ERR_CONNECTION_REFUSED')
  }
  // Its exit is heard only after the page failed.
  const gone = async () => void local.ended('已退出')
  const opened = openFirst(open, gone, local).then(
    () => true,
    () => false,
  )
  expect(await opened).toBe(opens)
  expect(did).toEqual(['open', 'starting the kernel again: 已退出', 'start', 'open'])
})

const LOCAL: Shown = { page: 'local', origin: 'http://127.0.0.1:47620' }
const OVER_SSH = { url: 'http://127.0.0.1:47700', ssh: {} }
const SERVER: Shown = { page: 'server', origin: OVER_SSH.url }

it.each<[string, { shown: Shown; loaded?: boolean; moved?: boolean; tunnel?: string }, (typeof OVER_SSH | null)[]]>([
  ['stays on the same port', { shown: LOCAL }, []],
  ['is loaded on another port', { shown: LOCAL, moved: true }, [null]],
  ['is loaded again when it had not loaded as the kernel ended', { shown: LOCAL, loaded: false }, [null]],
  ['of a server stays when its tunnel is where it was', { shown: SERVER, tunnel: OVER_SSH.url }, []],
  ['of a server is loaded where its tunnel is now', { shown: SERVER, tunnel: 'http://127.0.0.1:47701' }, [OVER_SSH]],
])('the page under a kernel started again %s', async (_, { shown, loaded = true, moved = false, tunnel }, expected) => {
  const window = new AppWindow<{ webContents: object; isDestroyed(): boolean; destroy(): void }>()
  const opened = await window.move(
    async () => shown,
    () => ({ webContents: {}, isDestroyed: () => false, destroy: () => undefined }),
  )
  if (!loaded) window.notLoaded(opened!)
  const showed: (typeof OVER_SSH | null)[] = []
  const open = async () => ({ url: tunnel ?? '' })
  await rejoin(moved, { window, current: OVER_SSH, open, show: (server) => void showed.push(server) })
  expect(showed).toEqual(expected)
})
