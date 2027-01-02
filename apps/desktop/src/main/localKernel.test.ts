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
function kernel(
  reliance: Reliance | Error,
  start: () => Promise<void> = async () => undefined,
  available: () => Promise<number | undefined> = async () => undefined,
  mayQuit: () => Promise<boolean> = async () => true,
) {
  const did: string[] = []
  let onServer = true
  const quitting = new AbortController()
  let choose!: (choice: 'retry' | 'quit') => void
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
    available,
    askToRestart: async (why, signal, low) => {
      if (low === undefined) {
        did.push(`gave up: ${why}`)
        return 'retry'
      }
      did.push('waiting')
      const answer = Promise.withResolvers<'retry' | 'quit'>()
      choose = answer.resolve
      signal.addEventListener('abort', () => {
        did.push('closed')
        answer.resolve('retry')
      })
      return answer.promise
    },
    quit: async (signal) => {
      if ((await mayQuit()) && !signal.aborted) quitting.abort()
    },
    quitting: quitting.signal,
    log: (message) => did.push(message),
  })
  return { local, did, back: () => (onServer = false), quit: () => quitting.abort(), choose: (choice: 'retry' | 'quit') => choose(choice) }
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
  const available = vi.fn(async () => 0)
  const { local, did, back } = kernel(NOTHING, undefined, available)
  await local.settle()
  back()
  await Promise.all([local.run(), local.run()])
  expect(available).not.toHaveBeenCalled()
  expect(did).toEqual(['stop', 'start'])
  expect(local.running).toBe(true)
})

it.each([
  ['stops again with nothing using it', false],
  ['stays running for remote access enabled meanwhile', true],
])('after cancelling a return to 本机 the restarted kernel %s', async (_, remote) => {
  const reliance = { ...NOTHING }
  const { local, did } = kernel(reliance)
  await local.settle()
  await local.returning(async () => {
    await local.run()
    reliance.remote = remote
    return false
  })
  expect(did).toEqual(remote ? ['stop', 'start'] : ['stop', 'start', 'stop'])
  expect(local.running).toBe(remote)
})

it('does not stop the kernel when a cancelled move back to 本机 overlaps another return', async () => {
  const { local, did, back } = kernel(NOTHING)
  await local.settle()
  const answer = Promise.withResolvers<void>()
  const returning = local.returning(async () => {
    await local.run()
    await answer.promise
    back()
  })
  await local.returning(async () => {
    await local.run()
    return false
  })
  answer.resolve()
  await returning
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
    available: async () => undefined,
    askToRestart: async () => 'retry',
    quit: async () => undefined,
    quitting: new AbortController().signal,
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

it('ignores an old exit queued behind a stop and a fresh start', async () => {
  const { local, did } = kernel(NOTHING)
  await Promise.all([local.stop(), local.run(), local.ended('旧进程已退出')])
  expect(did).toEqual(['stop', 'start'])
})

it('does not declare a replacement ready after quitting while it started', async () => {
  const starting = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  const { local, quit } = kernel(NOTHING, () => {
    starting.resolve()
    return ready.promise
  })
  const restarted = local.ended('已退出')
  await starting.promise
  quit()
  ready.resolve()
  await expect(restarted).rejects.toThrow()
  expect(local.running).toBe(false)
})

it('holds a burst of reconnects through low memory and starts only one replacement once there is room', async () => {
  vi.useFakeTimers()
  let room = 768 * 2 ** 20 - 1
  const { local, did } = kernel(NOTHING, undefined, async () => room)
  const reconnected = Promise.all([local.ended('SIGKILL'), local.run(), local.run()])
  await vi.advanceTimersByTimeAsync(15_000)
  expect(did.filter((step) => step === 'waiting' || step === 'start')).toEqual(['waiting'])
  room++
  await vi.advanceTimersByTimeAsync(999)
  expect(did).not.toContain('start')
  await vi.advanceTimersByTimeAsync(1)
  await reconnected
  expect(did.filter((step) => step === 'closed' || step === 'start')).toEqual(['closed', 'start'])
  expect(vi.getTimerCount()).toBe(0)
  await local.ended('已退出')
  await local.ended('已退出')
  expect(did.some((step) => step.startsWith('gave up'))).toBe(false)
})

it.each(['retry', 'quit', 'update'])('ends the memory wait on %s without a later automatic start', async (action) => {
  vi.useFakeTimers()
  const { local, did, choose, quit } = kernel(NOTHING, undefined, async () => 0)
  const started = local.ended('SIGKILL').then(
    () => true,
    () => false,
  )
  await vi.advanceTimersByTimeAsync(0)
  expect(did).toContain('waiting')
  if (action === 'retry') choose('retry')
  if (action === 'quit') quit()
  if (action === 'update') await local.stop()
  expect(await started).toBe(action === 'retry')
  expect(vi.getTimerCount()).toBe(0)
  expect(did.filter((step) => step === 'start')).toHaveLength(action === 'retry' ? 1 : 0)
})

it.each([true, false])(
  'waits for the server page to save after choosing quit even if memory recovers (quit confirmed: %s)',
  async (confirmed) => {
    vi.useFakeTimers()
    let room = 0
    const saving = Promise.withResolvers<boolean>()
    const { local, did, choose } = kernel(
      NOTHING,
      undefined,
      async () => room,
      () => saving.promise,
    )
    const restarted = local.ended('SIGKILL').then(
      () => true,
      () => false,
    )
    await vi.advanceTimersByTimeAsync(0)
    choose('quit')
    await vi.advanceTimersByTimeAsync(0)
    room = 2 ** 30
    await vi.advanceTimersByTimeAsync(2000)
    expect(did).not.toContain('start')
    saving.resolve(confirmed)
    expect(await restarted).toBe(!confirmed)
    expect(did.filter((step) => step === 'start')).toHaveLength(confirmed ? 0 : 1)
    expect(vi.getTimerCount()).toBe(0)
  },
)

it('checks again after an unsuccessful start and stops waiting when the pressure can no longer be measured', async () => {
  vi.useFakeTimers()
  const start = vi.fn().mockRejectedValueOnce(new Error('SIGTERM')).mockResolvedValue(undefined)
  const room = vi
    .fn()
    .mockResolvedValueOnce(2 ** 31)
    .mockResolvedValueOnce(0)
    .mockResolvedValue(undefined)
  const { local, did } = kernel(NOTHING, start, room)
  const started = local.ended('SIGKILL')
  await vi.advanceTimersByTimeAsync(0)
  expect(start).toHaveBeenCalledOnce()
  expect(did).toContain('waiting')
  await vi.advanceTimersByTimeAsync(2000)
  await started
  expect(start).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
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
const OVER_SSH = { id: 'gpu', url: 'http://127.0.0.1:47700', ssh: {} }
const SERVER: Shown = { page: 'server', serverId: OVER_SSH.id, origin: OVER_SSH.url }

it.each(['window', 'selection'])('does not reopen an SSH tunnel over a changed %s', async (changed) => {
  const window = { window: {}, shown: SERVER, blank: false }
  let current: typeof OVER_SSH | undefined = OVER_SSH
  const tunnel = Promise.withResolvers<{ url: string }>()
  const show = vi.fn()
  const joined = rejoin(false, { window, current: () => current, open: () => tunnel.promise, show })
  if (changed === 'window') window.window = {}
  else current = undefined
  tunnel.resolve({ url: 'http://127.0.0.1:47999' })
  await joined
  expect(show).not.toHaveBeenCalled()
})

it('does not reopen a different SSH server at the same origin as the window', async () => {
  const window = { window: {}, shown: SERVER, blank: false }
  const open = vi.fn(async () => OVER_SSH)
  await rejoin(false, { window, current: () => ({ ...OVER_SSH, id: 'other' }), open, show: vi.fn() })
  expect(open).not.toHaveBeenCalled()
})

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
  await rejoin(moved, { window, current: () => OVER_SSH, open, show: (server) => void showed.push(server) })
  expect(showed).toEqual(expected)
})
