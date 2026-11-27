import type { LoginProvider } from '@picreation/plugin-api'
import { expect, it, vi } from 'vitest'
import { createAgentModels } from './providers'

// A file of its own: a module is imported once per file, and no other test may load DeepSeek before this one looks.
const imported = vi.hoisted(() => vi.fn())
vi.mock('@earendil-works/pi-ai/providers/deepseek', async (original) => {
  imported()
  return original()
})

const deepseek: LoginProvider = { schemaVersion: 1, id: 'deepseek', name: 'DeepSeek', piProvider: 'deepseek', auth: ['api_key'] }

it('imports a pi provider only when a login first uses it', async () => {
  const vault: Record<string, Record<string, string>> = {}
  const models = createAgentModels({
    providers: [deepseek],
    secrets: { get: async (namespace) => ({ ...vault[namespace] }), set: async (namespace, entries) => void (vault[namespace] = entries) },
  })
  expect(await models.status()).toEqual([expect.objectContaining({ id: 'deepseek', loggedIn: null })])
  expect(imported).not.toHaveBeenCalled()
  await models.login('deepseek', 'api_key', { prompt: async () => 'sk-test', notify: () => {} })
  expect(imported).toHaveBeenCalledOnce()
  expect((await models.status())[0]?.loggedIn).toBe('api_key')
})
