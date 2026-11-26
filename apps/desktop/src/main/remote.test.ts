import { dialog } from 'electron'
import type { RemoteState } from '@picreation/kernel/shared/admin'
import { beforeEach, expect, it, vi } from 'vitest'
import type { Shell } from '../shared/shell'
import { security } from './remote'

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() } }))

const ask = vi.mocked(dialog.showMessageBox)
const OFF: RemoteState = { enabled: false, host: '0.0.0.0', port: 47600, tls: null, urls: [] }
const ON: RemoteState = { ...OFF, enabled: true, urls: ['http://192.168.1.5:47600/'] }

/** The calls with an admin channel whose remote access is `served`, and every admin call they made but `remote.get`. */
function calls(served: RemoteState) {
  const made: unknown[][] = []
  const admin = vi.fn((name: string, ...args: unknown[]) => {
    if (name === 'remote.get') return Promise.resolve(served)
    made.push([name, ...args])
    return Promise.resolve(name === 'tokens.create' ? { principal: {}, token: 'pc_a_b' } : { code: '123456', expiresAt: 1, urls: [] })
  })
  return { access: security(admin as never, () => null), made }
}

beforeEach(() => ask.mockReset())

const widening: [string, RemoteState, (s: Shell['security']) => Promise<unknown>][] = [
  ['turning remote access on', OFF, (s) => s.setRemote({ enabled: true })],
  ['moving it to another port while on', ON, (s) => s.setRemote({ port: 47601 })],
  ['serving it with a certificate while on', ON, (s) => s.setRemote({ tls: { cert: '/c.pem', key: '/k.pem' } })],
  ['making a pairing code', ON, (s) => s.pair({ role: 'viewer', ttlDays: 7 })],
  ['making an agent token', OFF, (s) => s.createToken({ name: 'Claude', kind: 'agent', scopes: ['view'], ttlDays: null })],
]

it.each(widening)('asks natively before %s, and a cancel calls nothing', async (_, served, act) => {
  ask.mockResolvedValue({ response: 1, checkboxChecked: false })
  const { access, made } = calls(served)
  await act(access)
  expect(ask).toHaveBeenCalledOnce()
  expect(made).toEqual([])
})

it.each([
  ['turning it off', ON, { enabled: false }, { enabled: false }],
  // A listener that failed to open shows as off; another change must not open it unasked.
  ['changing the port while off', OFF, { port: 47601 }, { port: 47601, enabled: false }],
])('does not ask before %s', async (_, served, change, sent) => {
  const { access, made } = calls(served)
  await access.setRemote(change)
  expect(ask).not.toHaveBeenCalled()
  expect(made).toEqual([['remote.set', sent]])
})

it('refuses a pairing role or scope it cannot put in words, before asking', async () => {
  const { access, made } = calls(ON)
  await expect(access.pair({ role: 'owner' as 'editor', ttlDays: 1 })).rejects.toThrow()
  await expect(access.pair({ scopes: ['root' as 'view'], ttlDays: 1 })).rejects.toThrow()
  expect(ask).not.toHaveBeenCalled()
  expect(made).toEqual([])
})

it('once allowed, asks the kernel for a code that lasts the days given', async () => {
  ask.mockResolvedValue({ response: 0, checkboxChecked: false })
  const { access, made } = calls(ON)
  await access.pair({ role: 'editor', ttlDays: 7 })
  expect(made).toEqual([['pair.start', { role: 'editor', ttlMs: 7 * 24 * 60 * 60 * 1000 }]])
})
