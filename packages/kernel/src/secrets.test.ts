import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { keychainVault, machineVault, type Keychain } from './secrets'

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-secrets-'))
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

describe('keychainVault', () => {
  /** A keychain that only this test opens: each byte turned around, which no JSON reads as it is. */
  const keychain: Keychain = {
    encrypt: async (text) => Buffer.from(Buffer.from(text).map((byte) => 255 - byte)),
    decrypt: async (data) => Buffer.from(data.map((byte) => 255 - byte)).toString(),
  }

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
