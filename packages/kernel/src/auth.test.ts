import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { namedAccount, originOf, principalFor, Principals } from './auth'

const LAUNCH = 'launch-token'
const HOUR = 60 * 60 * 1000

let dir = ''
let file = ''
let stores: Principals[] = []
const principals = async () => {
  const store = new Principals(file, LAUNCH, (message) => {
    throw new Error(message)
  })
  stores.push(store)
  await store.load()
  return store
}
const request = (ttlMs: number | null) => ({ name: '手机', kind: 'device' as const, scopes: ['view' as const], ttlMs })

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-auth-'))
  file = join(dir, 'tokens.json')
})

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(stores.map((store) => store.close()))
  stores = []
  await rm(dir, { recursive: true, force: true })
})

it('verifies a token it created and refuses it after expiry', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const store = await principals()
  const { principal, token } = await store.create(request(HOUR))
  expect(store.verify(token)).toMatchObject({ id: principal.id, name: '手机', scopes: ['view'] })
  expect(store.verify(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`)).toBeNull()
  vi.setSystemTime(Date.now() + HOUR)
  expect(store.verify(token)).toBeNull()
})

it('takes the launch token as the owner, with every scope of the owner and no expiry', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const store = await principals()
  vi.setSystemTime(Date.now() + 10_000 * HOUR)
  expect(store.verify(LAUNCH)).toMatchObject({ kind: 'owner', scopes: ['view', 'edit', 'run', 'own', 'admin'], expiresAt: null })
})

it('gives a token kept with manage own and admin in its place, writes that back once, and drops one with a scope it does not know', async () => {
  const { principal, token } = await (await principals()).create(request(null))
  const kept = JSON.parse(await readFile(file, 'utf8')) as { principals: { id: string; scopes: string[] }[] }
  const old = { ...kept.principals[0], scopes: ['view', 'manage'] }
  await writeFile(file, JSON.stringify({ principals: [old, { ...old, id: 'f'.repeat(16), scopes: ['view', 'publish'] }] }))
  const warned: string[] = []
  const store = new Principals(file, LAUNCH, (message) => warned.push(message))
  stores.push(store)
  await store.load()
  expect(store.verify(token)).toMatchObject({ id: principal.id, scopes: ['view', 'own', 'admin'] })
  expect(store.list().map((p) => p.id)).toEqual([principal.id])
  expect(warned).toEqual([expect.stringContaining('publish')])
  const written = JSON.parse(await readFile(file, 'utf8')) as typeof kept
  expect(written.principals.map((p) => p.scopes)).toEqual([['view', 'own', 'admin']])
})

it('stores only hashes of tokens, readable by the user alone, which still verify after a restart', async () => {
  const { token } = await (await principals()).create(request(null))
  const text = await readFile(file, 'utf8')
  // The secret is what follows `pc_<16 hex>_`; it may itself hold an underscore.
  expect(text).not.toContain(token.slice(20))
  expect(process.platform === 'win32' || ((await stat(file)).mode & 0o777) === 0o600).toBe(true)
  expect((await principals()).verify(token)).toMatchObject({ name: '手机' })
})

it('has written down when a token was last used once it is closed', async () => {
  const store = await principals()
  const { token } = await store.create(request(null))
  store.verify(token)
  await store.close()
  const [kept] = (await principals()).list()
  expect(kept?.lastUsedAt).toBeTypeOf('number')
})

it('refuses a revoked token and tells who listens', async () => {
  const store = await principals()
  const { principal, token } = await store.create(request(null))
  const heard: string[] = []
  store.onRevoke((id) => heard.push(id))
  await store.revoke(principal.id)
  expect([store.verify(token), heard]).toEqual([null, [principal.id]])
  expect((await principals()).verify(token)).toBeNull()
})

const CODEX = '/home/a/.codex/config.toml'

it('revokes the token an agent configuration held before once a new one is in it, even after a restart, and no other', async () => {
  const before = await principals()
  const old = await before.create(request(null), CODEX)
  await before.create(request(null), '/home/a/.claude.json')
  await before.create(request(null))
  const store = await principals()
  const made = await store.create(request(null), CODEX)
  const all = store.list().map((p) => p.id)
  expect(all).toContain(old.principal.id)
  await store.installed(made.principal.id)
  expect(store.list().map((p) => p.id)).toEqual(all.filter((id) => id !== old.principal.id))
})

it('identifies a desktop installation after a restart without selecting other tokens of the same name', async () => {
  const store = await principals()
  const name = { ...request(null), kind: 'agent' as const, name: 'Codex' }
  const own = await store.create(name)
  const first = await store.create(name, CODEX)
  const second = await store.create(name, CODEX)
  const other = await store.create(name, join(dir, 'other.toml'))
  const device = await store.create(request(null), CODEX)
  const restarted = await principals()
  const installed = restarted.installedAgents(CODEX)
  expect(new Set(installed.map(({ id }) => id))).toEqual(new Set([first.principal.id, second.principal.id]))
  for (const { id } of installed) await restarted.revoke(id)
  expect(restarted.installedAgents(CODEX)).toEqual([])
  expect(new Set(restarted.list().map((p) => p.id))).toEqual(new Set([own.principal.id, other.principal.id, device.principal.id]))
})

it('keeps a failed disconnect available to retry without reporting that token as active', async () => {
  const store = await principals()
  const { principal } = await store.create({ ...request(null), kind: 'agent' }, CODEX)
  expect(store.installedAgents(CODEX)).toEqual([{ id: principal.id, active: true }])
  await rm(file)
  await mkdir(file)
  await expect(store.revoke(principal.id)).rejects.toThrow()
  expect(store.installedAgents(CODEX)).toEqual([{ id: principal.id, active: false }])
  await rm(file, { recursive: true })
  await store.revoke(principal.id)
  expect((await principals()).installedAgents(CODEX)).toEqual([])
})

it('leaves the token a new one replaced when the person made it', async () => {
  const store = await principals()
  const own = await store.create(request(null))
  const made = await store.create(request(null), CODEX)
  await store.installed(made.principal.id, own.token)
  expect(store.list().length).toBe(2)
})

it.each<[string, string, (from: string, to: string) => Promise<unknown>]>([
  ['revokes', 'moved', rename],
  ['revokes', 'moved and linked to from where it was', (from, to) => rename(from, to).then(() => symlink(to, from))],
  ['leaves', 'copied, as the one it was made for still uses it', copyFile],
])('%s the token a new one replaced in an agent configuration that was %s', async (does, _, change) => {
  const store = await principals()
  const [from, to] = [join(dir, 'config.toml'), join(dir, 'dotfiles.toml')]
  const old = await store.create(request(null), from)
  await writeFile(from, `"Bearer ${old.token}"`)
  await change(from, to)
  const made = await store.create(request(null), to)
  await writeFile(to, `"Bearer ${made.token}"`)
  await store.installed(made.principal.id, old.token)
  expect(store.list().some((p) => p.id === old.principal.id)).toBe(does === 'leaves')
})

it('lists no token it could not save, and refuses one whose end it could not save, listed as expired to be revoked again', async () => {
  const store = await principals()
  const old = await store.create(request(null), CODEX)
  const made = await store.create(request(null), CODEX)
  // A folder where the file should be makes each save fail.
  await rm(file)
  await mkdir(file)
  await expect(store.create(request(null))).rejects.toThrow()
  await expect(store.installed(made.principal.id)).rejects.toThrow()
  expect(store.verify(old.token)).toBeNull()
  const listed = store.list()
  expect([listed.length, listed.filter((p) => p.expiresAt !== null).map((p) => p.id)]).toEqual([2, [old.principal.id]])
  await rm(file, { recursive: true })
  await store.installed(made.principal.id)
  expect(store.list().map((p) => p.id)).toEqual([made.principal.id])
})

it('tells nobody which agent configuration a token was made for', async () => {
  const store = await principals()
  const made = await store.create(request(null), CODEX)
  const answers = [made, store.verify(made.token), store.list()]
  // Its save waits for the one that notes the use, which would otherwise still write while the folder goes.
  await store.revoke(made.principal.id)
  expect(JSON.stringify(answers)).not.toContain(CODEX)
})

/** A six-digit code other than `code`. */
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0')

it('redeems a pairing code once, for a device with the code’s scopes and lifetime', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const store = await principals()
  const { code } = store.startPairing({ scopes: ['view', 'edit', 'run'], ttlMs: HOUR })
  const redeemed = await store.redeem(code, 'iPhone')
  expect(redeemed?.principal).toMatchObject({
    name: 'iPhone',
    kind: 'device',
    scopes: ['view', 'edit', 'run'],
    expiresAt: Date.now() + HOUR,
  })
  expect(store.verify(redeemed?.token ?? '')).toMatchObject({ kind: 'device' })
  expect(await store.redeem(code, 'iPhone')).toBeNull()
})

it('voids a pairing code after five wrong attempts', async () => {
  const store = await principals()
  const { code } = store.startPairing({ scopes: ['view'], ttlMs: null })
  for (let i = 0; i < 5; i++) expect(await store.redeem(wrong(code), '平板')).toBeNull()
  expect(await store.redeem(code, '平板')).toBeNull()
})

it('expires an unused pairing code after five minutes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const store = await principals()
  const late = store.startPairing({ scopes: ['view'], ttlMs: null })
  const inTime = store.startPairing({ scopes: ['view'], ttlMs: null })
  vi.setSystemTime(Date.now() + 5 * 60 * 1000 - 1)
  expect(await store.redeem(inTime.code, '平板')).not.toBeNull()
  vi.setSystemTime(Date.now() + 1)
  expect(await store.redeem(late.code, '平板')).toBeNull()
})

it.each([
  ['a viewer', ['view'], ['view']],
  ['an editor, sites without admin', ['view', 'edit', 'run'], ['view', 'edit']],
] as const)('never gives the person a gateway names a scope its caller, %s, lacks', (_, holds, given) => {
  const caller = { id: 'c', name: 'c', kind: 'owner' as const, scopes: [...holds], createdAt: 0, expiresAt: null }
  const header = JSON.stringify({
    device: { id: 'd', name: 'd', kind: 'browser' },
    account: { id: 'a', name: 'a' },
    scopes: ['view', 'edit', 'admin', 'sites'],
    root: join(dir, 'a'),
  })
  expect(principalFor(header, caller, dir).scopes).toEqual(given)
})

it.each([
  ['with admin', ['view', 'admin'], true],
  ['without admin', ['view', 'edit', 'run'], undefined],
] as const)('takes a gateway’s word that its person is the server’s owner only from a caller %s', (_, holds, kept) => {
  const caller = { id: 'c', name: 'c', kind: 'owner' as const, scopes: [...holds], createdAt: 0, expiresAt: null }
  const header = JSON.stringify({
    device: { id: 'd', name: 'd', kind: 'extension' },
    account: { id: 'a', name: 'a' },
    scopes: ['sites'],
    root: join(dir, 'a'),
    serverOwner: true,
  })
  expect(principalFor(header, caller, dir).serverOwner).toBe(kept)
})

it('takes a gateway’s word that the desktop app itself asks', () => {
  const caller = { id: 'c', name: 'c', kind: 'owner' as const, scopes: ['view' as const], createdAt: 0, expiresAt: null }
  const person = {
    device: { id: 'd', name: 'd', kind: 'desktop' },
    account: { id: 'a', name: 'a' },
    scopes: ['view'],
    root: join(dir, 'a'),
  }
  const shell = (said: object) => principalFor(JSON.stringify({ ...person, ...said }), caller, dir).shell
  expect([shell({ shell: true }), shell({})]).toEqual([true, undefined])
})

it("names an agent a gateway names by its token, and what it does by its person's name", () => {
  const caller = {
    id: 'c',
    name: 'c',
    kind: 'owner' as const,
    scopes: ['view' as const, 'edit' as const, 'run' as const],
    createdAt: 0,
    expiresAt: null,
  }
  const header = JSON.stringify({
    agent: { id: 't1', name: 'Claude Code' },
    account: { id: 'a', name: 'Ann' },
    scopes: ['view', 'run'],
    root: join(dir, 'a'),
    expiresAt: null,
  })
  const agent = principalFor(header, caller, dir)
  expect([agent.name, namedAccount(agent), originOf(agent).accountName]).toEqual(['Claude Code', { id: 'a', name: 'Ann' }, 'Ann'])
  expect(originOf(agent)).toMatchObject({ actor: 'external:t1', account: 'a' })
  expect(originOf({ ...agent, acting: { actor: 'agent:a', turn: 'turn' } })).toMatchObject({
    actor: 'agent:a',
    account: 'a',
    turn: 'turn',
  })
})

it('takes an agent whose token was made while its client could still be asked, with the allowance it has', () => {
  const caller = { id: 'owner', name: '所有者', kind: 'owner' as const, scopes: ['view' as const], createdAt: 0, expiresAt: null }
  const allowance = { amount: 5, currency: 'CNY' }
  const header = JSON.stringify({
    agent: { id: 't1', name: 'Claude Code' },
    account: { id: 'a', name: 'Ann' },
    scopes: ['view'],
    root: join(dir, 'a'),
    limits: { allowance, elicit: true },
    expiresAt: null,
  })
  expect(principalFor(header, caller, dir).limits).toEqual({ allowance })
})

it('keeps the mode an agent goes by and that it was stopped past a restart, and neither where it could not be saved', async () => {
  const store = await principals()
  const { principal } = await store.create({ ...request(null), kind: 'agent' })
  await store.setMode('owner', principal.id, { is: 'review' }, true)
  await store.setStopped('owner', principal.id, 5)
  expect((await principals()).list()[0]).toMatchObject({ mode: { is: 'review' }, stoppedAt: 5, lastStop: 5 })
  await rm(dir, { recursive: true })
  await expect(store.setMode('owner', principal.id, { is: 'bypass' }, true)).rejects.toThrow()
  await expect(store.setStopped('owner', principal.id, null)).rejects.toThrow()
  expect(store.list()[0]).toMatchObject({ mode: { is: 'review' }, stoppedAt: 5, lastStop: 5 })
  await mkdir(dir)
  await store.setStopped('owner', principal.id, null)
  await store.setMode('owner', principal.id, { is: 'bypass', until: 9 }, true)
  const [kept] = (await principals()).list()
  expect(kept).toMatchObject({ mode: { is: 'bypass', until: 9, then: 'review' }, lastStop: 5 })
  expect(kept).not.toHaveProperty('stoppedAt')
})

it('raises an agent’s token to 「全部」 past a restart, keeping its limits, its end and its mode, and no device’s', async () => {
  const store = await principals()
  const limits = { allowance: { amount: 5, currency: 'CNY' } }
  const { principal, token } = await store.create({ ...request(60_000), kind: 'agent', scopes: ['view'], limits }, undefined, 'review')
  const device = await store.create({ ...request(null), kind: 'device', scopes: ['view'] })
  await store.raise(principal.id)
  await expect(store.raise(device.principal.id)).rejects.toThrow('没有这个 Agent')
  const kept = (await principals()).verify(token)
  expect(kept).toEqual({
    ...principal,
    mode: { is: 'review' },
    scopes: ['view', 'edit', 'run', 'own', 'admin'],
    lastUsedAt: expect.any(Number),
  })
})
