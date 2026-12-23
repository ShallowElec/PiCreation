import type { Principal } from '@picreation/kernel/shared/auth'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { expect, it } from 'vitest'
import { LocalKernel, type Reliance } from './localKernel'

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
  runs: [],
  turns: 0,
  film: null,
  downloads: [],
}

/** The kernel with the window on a server, or on 本机 once `back` is called; what it was told to do. */
function kernel(reliance: Reliance | Error) {
  const did: string[] = []
  let onServer = true
  const local = new LocalKernel({
    start: async () => void did.push('start'),
    stop: async () => void did.push('stop'),
    onServer: () => onServer,
    reliance: async () => {
      if (reliance instanceof Error) throw reliance
      return reliance
    },
    log: (message) => did.push(message),
  })
  return { local, did, back: () => (onServer = false) }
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
  ['keeps running while it cannot tell of such a GPU', { ...NOTHING, colab: { held: [], pending: [], unread: '无法读取任务记录' } }, false],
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
