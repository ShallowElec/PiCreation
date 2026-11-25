import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { machineVault } from './secrets'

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
