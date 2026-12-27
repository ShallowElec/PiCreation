import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import type * as Os from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  evaluationLogin,
  keyFile,
  keychainVault,
  machineVault,
  peopleVaults,
  personVault,
  vaultWithoutKeychain,
  type Keychain,
} from './secrets'

/** The machine's name, which a new container of a server changes. */
const host = vi.hoisted(() => ({ name: 'box-1' }))
vi.mock('node:os', async (original) => ({ ...(await original<typeof Os>()), hostname: () => host.name }))

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-secrets-'))
  host.name = 'box-1'
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('machineVault', () => {
  it('opens what it saved on the same machine, and refuses the file on another', async () => {
    const file = join(dir, 'credentials.bin')
    const secrets = { 'acme.cloud': { apiKey: 'sk-1', region: 'cn' } }
    await machineVault(file, async () => 'this machine').save(secrets)
    expect(await machineVault(file, async () => 'this machine').load()).toEqual(secrets)
    await expect(machineVault(file, async () => 'another machine').load()).rejects.toThrow()
  })
})

it('refuses a mixed credential vault without disclosing or replacing it', async () => {
  const store = machineVault(join(dir, 'evaluation-oauth.bin'), async () => 'test machine')
  const mixed = { 'private.plugin': { apiKey: 'private-key' }, 'picreation.ssh.tokens': { worker: 'private-token' } }
  await store.save(mixed)
  const open = evaluationLogin('studio', store)
  await expect(open).rejects.toThrow(/无法读取评测登录/)
  await expect(open).rejects.not.toThrow(/private/)
  expect(await store.load()).toEqual(mixed)
})

describe('keychainVault', () => {
  /** A keychain that only this test opens: each byte turned around, which no JSON reads as it is. */
  const keychain: Keychain = {
    encrypt: async (text) => Buffer.from(Buffer.from(text).map((byte) => 255 - byte)),
    decrypt: async (data) => Buffer.from(data.map((byte) => 255 - byte)).toString(),
  }

  it('binds the first temporary OAuth login and refuses a different provider, an API key or a keychain downgrade', async () => {
    const file = join(dir, 'evaluation-oauth.keychain')
    const legacy = join(dir, 'evaluation-oauth.bin')
    const vault = keychainVault(file, keychain, legacy)
    const evaluation = await evaluationLogin(null, vault)
    const login = {
      provider: 'studio',
      piProvider: 'openai',
      credential: JSON.stringify({ type: 'oauth', access: 'a', refresh: 'r', expires: 1 }),
      deviceId: 'dc390be6-6c8c-4558-b125-0123456789ab',
    }
    await evaluation.save(login)
    await expect(evaluation.save({ ...login, provider: 'other' })).rejects.toThrow(/提供商/)
    await expect(evaluation.save({ ...login, piProvider: 'other' })).rejects.toThrow(/提供商/)
    await expect(evaluation.save({ ...login, credential: '{"type":"api_key","key":"private"}' })).rejects.toThrow(/登录方式/)
    await expect(evaluationLogin('other', vault)).rejects.toThrow(/提供商/)
    await expect(evaluationLogin(null, vault)).rejects.toThrow(/指定提供商/)
    await expect(evaluationLogin('studio', vaultWithoutKeychain(legacy, file))).rejects.toThrow(/钥匙串/)
    const again = await evaluationLogin('studio', vault)
    expect(again.read()).toEqual(login)
    await again.save(undefined)
    expect((await evaluationLogin('studio', vault)).read()).toBeUndefined()
  })

  it('reads the vault kept without a keychain until it saves, then keeps only what the keychain opens', async () => {
    const file = join(dir, 'credentials.keychain')
    const legacy = join(dir, 'credentials.bin')
    await machineVault(legacy).save({ 'acme.cloud': { apiKey: 'sk-1' } })
    const vault = keychainVault(file, keychain, legacy)

    const old = await vault.load()
    await vault.save({ ...old, 'picreation.ssh.key': { privateKey: 'PEM' } })

    expect(old).toEqual({ 'acme.cloud': { apiKey: 'sk-1' } })
    expect(existsSync(legacy)).toBe(false)
    expect(await readFile(file, 'utf8')).not.toContain('sk-1')
    expect(await keychainVault(file, keychain, legacy).load()).toEqual({
      'acme.cloud': { apiKey: 'sk-1' },
      'picreation.ssh.key': { privateKey: 'PEM' },
    })
  })
})

describe('keyFile', () => {
  it('opens the vault after the machine’s name changed, as on a server’s new container, with a key only its user reads', async () => {
    const [key, file, sealed] = [join(dir, 'vault.key'), join(dir, 'credentials.bin'), join(dir, 'credentials.keychain')]
    const secrets = { 'acme.cloud': { apiKey: 'sk-1' } }
    await vaultWithoutKeychain(file, sealed, keyFile(key)).save(secrets)
    host.name = 'box-2'
    expect(await vaultWithoutKeychain(file, sealed, keyFile(key)).load()).toEqual(secrets)
    expect((await stat(key)).mode & 0o777).toBe(0o600)
  })

  it.each([
    ['empty', Buffer.alloc(0), 0o600],
    ['cut short', randomBytes(16), 0o600],
    ['readable by others', randomBytes(32), 0o644],
  ])('refuses a key file that is %s, naming it', async (_, bytes, mode) => {
    const key = join(dir, 'vault.key')
    await writeFile(key, bytes)
    await chmod(key, mode)
    await expect(keyFile(key)()).rejects.toThrow(key)
  })
})

describe('personVault', () => {
  it('keeps both of two keys two kernels save for one person at once', async () => {
    // Each kernel of a server opens the person's vault itself.
    const [first, second] = [personVault(dir), personVault(dir)]
    await Promise.all([
      first.change((secrets) => ({ ...secrets, 'acme.cloud': { apiKey: 'sk-1' } })),
      second.change((secrets) => ({ ...secrets, 'acme.other': { apiKey: 'sk-2' } })),
    ])
    const both = { 'acme.cloud': { apiKey: 'sk-1' }, 'acme.other': { apiKey: 'sk-2' } }
    expect([first.read(), second.read(), personVault(dir).read()]).toEqual([both, both, both])
  })

  it('opens after the machine’s name changed, as on a server’s new container, with a key only its user reads', async () => {
    const secrets = { 'acme.cloud': { apiKey: 'sk-1' } }
    await personVault(dir).change(() => secrets)
    host.name = 'box-2'
    expect(personVault(dir).read()).toEqual(secrets)
    expect((await stat(join(dir, 'vault.key'))).mode & 0o777).toBe(0o600)
  })
})

describe('peopleVaults', () => {
  it.each(['', '.', '..', 'a/b', '../a'])('keeps no vault for an account named %j, which is no one folder', (account) => {
    expect(peopleVaults(dir)(account)).toBeNull()
  })
})
