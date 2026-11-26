import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Principals } from './auth'

const LAUNCH = 'launch-token'
const HOUR = 60 * 60 * 1000

let dir = ''
let file = ''
const principals = async () => {
  const made = new Principals(file, LAUNCH, (message) => {
    throw new Error(message)
  })
  await made.load()
  return made
}
const request = (ttlMs: number | null) => ({ name: '手机', kind: 'device' as const, scopes: ['view' as const], ttlMs })

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-auth-'))
  file = join(dir, 'tokens.json')
})

afterEach(async () => {
  vi.useRealTimers()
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
  expect(store.verify(LAUNCH)).toMatchObject({ kind: 'owner', scopes: ['view', 'edit', 'run', 'manage'], expiresAt: null })
})

it('stores only hashes of tokens, readable by the user alone, which still verify after a restart', async () => {
  const { token } = await (await principals()).create(request(null))
  const text = await readFile(file, 'utf8')
  // The secret is what follows `pc_<16 hex>_`; it may itself hold an underscore.
  expect(text).not.toContain(token.slice(20))
  expect(process.platform === 'win32' || ((await stat(file)).mode & 0o777) === 0o600).toBe(true)
  expect((await principals()).verify(token)).toMatchObject({ name: '手机' })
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
