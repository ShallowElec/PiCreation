import { expect, it } from 'vitest'
import { appKey, type KeyVault } from './keys'

it('makes the app key once and loads that one from the vault after', async () => {
  let saved: Record<string, string> = {}
  const vault: KeyVault = {
    get: async () => saved,
    set: async (entries) => void (saved = entries),
  }

  const made = await appKey(vault, 'PiCreation')
  const loaded = await appKey(vault, 'PiCreation')

  expect(saved.privateKey).toMatch(/^-----BEGIN PRIVATE KEY-----/)
  expect(loaded.blob.equals(made.blob)).toBe(true)
})
