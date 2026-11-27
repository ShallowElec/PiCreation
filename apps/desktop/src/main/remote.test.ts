import { dialog } from 'electron'
import type { PendingConsent, RemoteState } from '@picreation/kernel/shared/admin'
import { beforeEach, expect, it, vi } from 'vitest'
import type { Shell } from '../shared/shell'
import { security } from './remote'

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() } }))

const ask = vi.mocked(dialog.showMessageBox)
const OFF: RemoteState = { enabled: false, host: '0.0.0.0', port: 47600, tls: null, urls: [] }
const ON: RemoteState = { ...OFF, enabled: true, urls: ['http://192.168.1.5:47600/'] }
const TLS = { cert: '/c.pem', key: '/k.pem' }
const ALLOW = { response: 0, checkboxChecked: false }
const CANCEL = { response: 1, checkboxChecked: false }
const PENDING: PendingConsent = {
  plugin: { id: 'acme.tool', name: '工具', version: '2.0.0' },
  capabilities: [{ key: 'net', text: '访问网络：api.example.com', reason: '调用接口' }],
  added: [{ key: 'process', text: '在本机运行程序', reason: '运行程序' }],
  notices: ['未经目录审查'],
}
const LAUNCH = { url: 'http://127.0.0.1:47600/mcp', node: '/opt/node/bin/node', cli: '/opt/kernel/dist/cli.js', dataDir: '/home/a/data' }

/** What the dialog at `call` described. */
const shown = (call = 0) => (ask.mock.calls[call]?.[0] as { detail: string }).detail

/**
 * The calls with an admin channel whose remote access starts as `served` and where plugin `acme.tool` waits for
 * consent as PENDING, and every admin call they made but the reads. `remote.set` merges its settings in, as the kernel
 * does.
 */
function calls(served: RemoteState) {
  let state = served
  const made: unknown[][] = []
  const admin = vi.fn((name: string, ...args: unknown[]) => {
    if (name === 'remote.get') return Promise.resolve(state)
    if (name === 'plugins.pending') return Promise.resolve(PENDING)
    made.push([name, ...args])
    if (name === 'remote.set') state = { ...state, ...(args[0] as Partial<RemoteState>) }
    return Promise.resolve(
      name === 'tokens.create' ? { principal: {}, token: 'pc_a_b', mcp: LAUNCH } : { code: '123456', expiresAt: 1, urls: [] },
    )
  })
  return { access: security(admin as never, () => null), made }
}

beforeEach(() => ask.mockReset())

const widening: [string, RemoteState, (s: Shell['security']) => Promise<unknown>][] = [
  ['turning remote access on', OFF, (s) => s.setRemote({ enabled: true })],
  ['moving it to another port while on', ON, (s) => s.setRemote({ port: 47601 })],
  ['serving it with a certificate while on', ON, (s) => s.setRemote({ tls: TLS })],
  ['making a pairing code', ON, (s) => s.pair({ role: 'viewer', ttlDays: 7 })],
  ['making an agent token', OFF, (s) => s.createToken({ name: 'Claude', kind: 'agent', scopes: ['view'], ttlDays: null })],
  ['letting a plugin run', OFF, (s) => s.consentPlugin('acme.tool')],
]

it.each(widening)('asks natively before %s, and a cancel calls nothing', async (_, served, act) => {
  ask.mockResolvedValue(CANCEL)
  const { access, made } = calls(served)
  await act(access)
  expect(ask).toHaveBeenCalledOnce()
  expect(made).toEqual([])
})

it.each([
  ['turning it off', ON, { enabled: false }, { enabled: false, host: '0.0.0.0', port: 47600, tls: null }],
  // A listener that failed to open shows as off; another change must not open it unasked.
  ['changing the port while off', OFF, { port: 47601 }, { enabled: false, host: '0.0.0.0', port: 47601, tls: null }],
])('does not ask before %s', async (_, served, change, sent) => {
  const { access, made } = calls(served)
  await access.setRemote(change)
  expect(ask).not.toHaveBeenCalled()
  expect(made).toEqual([['remote.set', sent]])
})

it('applies the settings the open confirmation describes, and a change made meanwhile waits to be asked about', async () => {
  let answer: (a: typeof ALLOW) => void = () => undefined
  ask.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve))).mockResolvedValue(CANCEL)
  const { access, made } = calls({ ...OFF, host: '100.64.0.5', tls: TLS })
  const confirmed = access.setRemote({ enabled: true })
  await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
  const widened = access.setRemote({ host: '0.0.0.0', tls: null })
  // Every promise settled by now that would settle without the dialog's answer.
  await new Promise(setImmediate)
  expect(made).toEqual([])

  answer(ALLOW)
  await Promise.all([confirmed, widened])
  expect(shown(0)).toContain('100.64.0.5 的 47600 端口上提供访问（HTTPS）')
  expect(made).toEqual([['remote.set', { enabled: true, host: '100.64.0.5', port: 47600, tls: TLS }]])
  expect(shown(1)).toContain('所有网络地址')
})

it.each<[string, (s: Shell['security']) => Promise<unknown>]>([
  ['a pairing role it does not know', (s) => s.pair({ role: 'owner' as 'editor', ttlDays: 1 })],
  ['a pairing scope it does not know', (s) => s.pair({ scopes: ['root' as 'view'], ttlDays: 1 })],
  ['a pairing with both a role and scopes', (s) => s.pair({ role: 'editor', scopes: ['view'], ttlDays: 1 } as never)],
  ['a remote setting it does not know', (s) => s.setRemote({ enabled: true, urls: [] } as never)],
  ['a port left out', (s) => s.setRemote({ enabled: true, port: undefined } as never)],
  ['a token with no name', (s) => s.createToken({ name: ' ', kind: 'agent', scopes: ['view'], ttlDays: 1 })],
  ['a token name across lines', (s) => s.createToken({ name: 'x」（只读）\n安全', kind: 'agent', scopes: ['view'], ttlDays: 1 })],
  ['a token name too long to read', (s) => s.createToken({ name: 'a'.repeat(65), kind: 'agent', scopes: ['view'], ttlDays: 1 })],
  ['a token lasting longer than ms can count', (s) => s.createToken({ name: 'a', kind: 'agent', scopes: ['view'], ttlDays: 1e15 })],
])('refuses %s before asking', async (_, act) => {
  const { access, made } = calls(OFF)
  await expect(act(access)).rejects.toThrow()
  expect(ask).not.toHaveBeenCalled()
  expect(made).toEqual([])
})

it.each([
  ['its allowance', { allowance: { amount: 5, currency: 'USD' } }, '花费上限为 5 USD'],
  ['that it asks before every spend when it has none', undefined, '每次花钱都会先问你'],
])('asking for an agent token that may run says %s', async (_, limits, words) => {
  ask.mockResolvedValue(CANCEL)
  const { access } = calls(OFF)
  await access.createToken({ name: 'Claude', kind: 'agent', scopes: ['view', 'run'], ttlDays: 1, ...(limits && { limits }) })
  expect(shown()).toContain(words)
})

it.each([
  ['says', true],
  ['does not say', false],
])('asking for an agent token %s that its client may confirm in its own window, as it was asked', async (_, elicit) => {
  ask.mockResolvedValue(CANCEL)
  const { access } = calls(OFF)
  await access.createToken({
    name: 'Claude',
    kind: 'agent',
    scopes: ['view', 'edit'],
    ttlDays: null,
    ...(elicit && { limits: { elicit } }),
  })
  expect(shown().includes('客户端在它自己的界面里确认')).toBe(elicit)
})

it('once allowed, asks the kernel for a code that lasts the days given', async () => {
  ask.mockResolvedValue(ALLOW)
  const { access, made } = calls(ON)
  await access.pair({ role: 'editor', ttlDays: 7 })
  expect(made).toEqual([['pair.start', { role: 'editor', ttlMs: 7 * 24 * 60 * 60 * 1000 }]])
})

it('once allowed, hands the page the agent token and how its MCP client reaches the kernel, and not the principal', async () => {
  ask.mockResolvedValue(ALLOW)
  const { access } = calls(OFF)
  expect(await access.createToken({ name: 'Claude', kind: 'agent', scopes: ['view'], ttlDays: null })).toEqual({
    token: 'pc_a_b',
    mcp: LAUNCH,
  })
})

it('once allowed, lets only the version it described run, after listing what that version adds', async () => {
  ask.mockResolvedValue(ALLOW)
  const { access, made } = calls(OFF)
  expect(await access.consentPlugin('acme.tool')).toBe(true)
  expect(shown()).toBe('在本机运行程序（运行程序）\n\n未经目录审查')
  expect(made).toEqual([['plugins.consent', { id: 'acme.tool', version: '2.0.0' }]])
})
