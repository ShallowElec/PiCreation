import { afterEach, expect, it, vi } from 'vitest'
import type { ShellMessage } from './cli'
import type { WorkerLink } from './gatewayLink'
import { ServerAdmin } from './serverAdmin'
import { ROLES, type Principal } from './shared/auth'
import { RELAYED, type WorkerState } from './shared/calls/worker'

const OWNER_PAGE: Principal = { id: 'o', name: '主', kind: 'person', scopes: [...ROLES.owner], account: 'o', createdAt: 0, expiresAt: null }

afterEach(() => {
  vi.useRealTimers()
})

it('reads the worker’s channels once more a moment later when no owner’s stream could read them as it started again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const listeners = new Set<(message: ShellMessage) => void>()
  let answer: () => unknown = () => stateSaying('before')
  const link: WorkerLink = {
    ask: (async (op: string) => (op === 'worker' ? answer() : null)) as WorkerLink['ask'],
    on: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const admin = new ServerAdmin({
    link,
    staging: '',
    machineCredentials: () => false,
    workerBackends: () => new Set(),
    ask: () => Promise.reject(new Error('no page asks here')),
    log: () => undefined,
  })
  try {
    const envs: unknown[] = []
    admin.on('envs', (payload) => envs.push(payload), OWNER_PAGE, 'stream')
    await vi.waitFor(() => expect(envs).toEqual(['before']))
    // The worker just started does not answer yet.
    answer = () => {
      throw new Error('restarting')
    }
    for (const listener of listeners) listener({ type: 'worker-started' })
    await vi.advanceTimersByTimeAsync(0)
    answer = () => stateSaying('after')
    await vi.advanceTimersByTimeAsync(1000)

    expect(envs).toEqual(['before', 'after'])
  } finally {
    admin.stop()
  }
})

/** The worker's state, with `what` on each channel it relays. */
const stateSaying = (what: string) => Object.fromEntries(RELAYED.map((channel) => [channel, what])) as unknown as WorkerState
