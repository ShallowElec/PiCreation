import { readFileSync } from 'node:fs'
import type { AuthInteraction } from '@earendil-works/pi-ai'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter'
import { loginProviderSchema, manifestSchema, type LoginProvider } from '@picreation/plugin-api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentSecrets } from './credentials'
import { latestModel } from './latest'
import { createAgentModels } from './providers'

type Secrets = Record<string, Record<string, string>>

function memoryStore(): AgentSecrets & { data(): Secrets } {
  const data: Secrets = {}
  return {
    get: async (namespace) => ({ ...data[namespace] }),
    set: async (namespace, entries) => void (data[namespace] = { ...entries }),
    data: () => data,
  }
}

const anthropic: LoginProvider = {
  schemaVersion: 1,
  id: 'anthropic',
  name: 'Anthropic',
  piProvider: 'anthropic',
  auth: ['api_key'],
  billing: 'metered',
  defaultModel: { pattern: '^claude-opus-(\\d+)(?:-(\\d{1,2}))?$', fallback: 'claude-opus-5-5' },
}
const chatgpt: LoginProvider = {
  ...anthropic,
  id: 'chatgpt',
  name: 'ChatGPT',
  piProvider: 'openai',
  auth: ['oauth'],
  billing: 'plan',
  defaultModel: { pattern: '^gpt-(\\d+)(?:\\.(\\d+))?-sol$', fallback: 'gpt-6.2-sol' },
}

/** Answers every prompt with `answer` and starts no browser. */
const answering = (answer: string): AuthInteraction => ({ prompt: async () => answer, notify: () => {} })

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('createAgentModels', () => {
  it('refuses Claude.ai login for Anthropic even when the data asks for it', () => {
    expect(() => createAgentModels({ providers: [{ ...anthropic, auth: ['api_key', 'oauth'] }], secrets: memoryStore() })).toThrow(
      'anthropic offers API-key login only',
    )
  })

  it.each([
    ['Anthropic', anthropic, 'oauth'],
    ['ChatGPT', chatgpt, 'api_key'],
  ] as const)('offers %s only the login methods its data lists', async (_, provider, missing) => {
    const models = createAgentModels({ providers: [provider], secrets: memoryStore() })
    await expect(models.login(provider.id, missing, answering('x'))).rejects.toThrow(`does not support ${missing} login`)
  })

  it('keeps an API key in the vault under picreation.agent.credentials and resolves the newest Opus with it', async () => {
    const secrets = memoryStore()
    const models = createAgentModels({ providers: [anthropic], secrets })
    await models.login('anthropic', 'api_key', answering('sk-ant-test'))
    expect(JSON.parse(secrets.data()['picreation.agent.credentials']?.anthropic ?? '{}')).toEqual({ type: 'api_key', key: 'sk-ant-test' })
    expect((await models.status())[0]?.loggedIn).toBe('api_key')
    expect((await models.resolve('anthropic')).id).toBe('claude-opus-5-5')
  })

  it('ignores an API key in the environment', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-ambient')
    const models = createAgentModels({ providers: [anthropic], secrets: memoryStore() })
    expect((await models.status())[0]?.loggedIn).toBeNull()
    await expect(models.resolve('anthropic')).rejects.toThrow('Anthropic is not logged in')
  })

  it('refuses two login providers on one pi provider, which would share one credential', () => {
    expect(() =>
      createAgentModels({ providers: [chatgpt, { ...chatgpt, id: 'openai', auth: ['api_key'] }], secrets: memoryStore() }),
    ).toThrow('login providers chatgpt and openai both use openai')
  })
})

describe('the built-in login providers', () => {
  const folder = new URL('../../../plugins/agent-providers/', import.meta.url)
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(new URL('manifest.json', folder), 'utf8')))
  const catalogs = { anthropic: anthropicProvider, openai: openaiProvider, openrouter: openrouterProvider }

  it.each(manifest.contributes?.agentProviders ?? [])('%s is valid and names models in pi’s catalog', (file) => {
    const provider = loginProviderSchema.parse(JSON.parse(readFileSync(new URL(file, folder), 'utf8')))
    const catalog = catalogs[provider.piProvider]().getModels()
    expect(catalog.map((m) => m.id)).toContain(provider.defaultModel.fallback)
    expect(catalog.map((m) => m.id)).toContain(latestModel(catalog, provider.defaultModel))
  })
})
