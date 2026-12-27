import { readFileSync } from 'node:fs'
import type { AuthInteraction } from '@earendil-works/pi-ai'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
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
  it('leaves out Anthropic when its data asks for Claude.ai login, and says why', async () => {
    const models = createAgentModels({ providers: [{ ...anthropic, auth: ['api_key', 'oauth'] }], secrets: memoryStore() })
    expect(models.skipped.map((s) => s.reason)).toEqual([expect.stringContaining('anthropic offers API-key login only')])
    expect(await models.status()).toEqual([])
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

  it('tells the models a login can use and the one a turn takes when none is chosen', async () => {
    const models = createAgentModels({ providers: [anthropic], secrets: memoryStore() })
    expect(await models.status()).toEqual([expect.objectContaining({ models: [], latest: 'claude-opus-5-5' })])
    await models.login('anthropic', 'api_key', answering('sk-ant-test'))
    const [status] = await models.status()
    expect(status?.models).toContain('claude-opus-5-5')
    expect(status?.latest).toBe((await models.resolve('anthropic')).id)
  })

  it('tells a provider whose list has no model its rule matches as having no latest model', async () => {
    const models = createAgentModels({
      providers: [{ ...anthropic, defaultModel: { pattern: '^claude-nothing-(\\d+)$', fallback: 'claude-nothing-1' } }],
      secrets: memoryStore(),
    })
    await models.login('anthropic', 'api_key', answering('sk-ant-test'))
    expect((await models.status())[0]?.latest).toBeNull()
  })

  it('ignores an API key in the environment', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-ambient')
    const models = createAgentModels({ providers: [anthropic], secrets: memoryStore() })
    expect((await models.status())[0]?.loggedIn).toBeNull()
    await expect(models.resolve('anthropic')).rejects.toThrow('「Anthropic」未登录')
  })

  it.each<[string, Partial<LoginProvider>, string]>([
    ['GitHub Copilot, whose login borrows another app’s client id', { piProvider: 'github-copilot' }, 'github-copilot is left out'],
    ['a provider pi does not have', { piProvider: 'nope' }, "nope is not one of pi's providers"],
    ['a name of pi’s list that is no provider', { piProvider: 'constructor' }, "constructor is not one of pi's providers"],
  ])('leaves out a login on %s, and says why', async (_, change, reason) => {
    const models = createAgentModels({ providers: [{ ...anthropic, id: 'other', ...change }], secrets: memoryStore() })
    expect(models.skipped.map((s) => s.reason)).toEqual([expect.stringContaining(reason)])
    expect(await models.status()).toEqual([])
  })

  it.each<[string, LoginProvider, string]>([
    [
      'one pi provider, which keeps one credential',
      { ...chatgpt, id: 'openai', auth: ['api_key'] },
      'login providers chatgpt and openai both use openai',
    ],
    ['one id', { ...chatgpt, piProvider: 'openrouter' }, 'login provider chatgpt is given twice'],
  ])('keeps the first of two login providers on %s and reports the second', async (_, second, reason) => {
    const models = createAgentModels({ providers: [chatgpt, second], secrets: memoryStore() })
    expect(models.skipped).toEqual([{ entry: second, reason }])
    expect(await models.status()).toEqual([
      { id: 'chatgpt', name: 'ChatGPT', auth: ['oauth'], billing: 'plan', loggedIn: null, models: [], latest: 'gpt-6.2-sol' },
    ])
  })

  it('gives a saved evaluation login only to its accepted provider, not another entry on the same pi provider', async () => {
    const login = {
      provider: chatgpt.id,
      piProvider: chatgpt.piProvider,
      deviceId: 'evaluation-device',
      credential: JSON.stringify({ type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 3_600_000 }),
    }
    const secrets = { ...memoryStore(), evaluation: { provider: chatgpt.id, read: () => login, save: vi.fn() } }
    const other = { ...chatgpt, id: 'other' }
    const status = async (providers: LoginProvider[]) => (await createAgentModels({ providers, secrets }).status())[0]?.loggedIn
    expect(await status([chatgpt])).toBe('oauth')
    expect(await status([other, chatgpt])).toBeNull()
    expect(await status([{ ...chatgpt, auth: ['api_key'] }])).toBeNull()
    expect(await status([{ ...chatgpt, piProvider: 'openrouter' }])).toBeNull()
  })

  it('tells each provider’s billing from its own data', async () => {
    const models = createAgentModels({ providers: [anthropic, chatgpt], secrets: memoryStore() })
    expect([await models.billing('anthropic'), await models.billing('chatgpt')]).toEqual(['metered', 'plan'])
  })

  it.each([
    ['an API key by the request', { type: 'api_key', key: 'sk-test' }, 'metered'],
    ['a subscription account by the plan', { type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 3_600_000 }, 'plan'],
  ])('with no billing in its data, bills %s, as pi tells', async (_, credential, billing) => {
    const secrets = memoryStore()
    await secrets.set('picreation.agent.credentials', { openai: JSON.stringify(credential) })
    const { billing: _data, ...openai } = { ...chatgpt, id: 'openai', auth: ['api_key', 'oauth'] as LoginProvider['auth'] }
    const models = createAgentModels({ providers: [openai], secrets })
    expect(await models.billing('openai')).toBe(billing)
    expect((await models.status())[0]?.billing).toBe(billing)
  })
})

describe('the built-in login providers', () => {
  const folder = new URL('../../../plugins/agent-providers/', import.meta.url)
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(new URL('manifest.json', folder), 'utf8')))
  const files = (manifest.contributes?.agentProviders ?? []).map((file) =>
    loginProviderSchema.parse(JSON.parse(readFileSync(new URL(file, folder), 'utf8'))),
  )
  const pi = new Map(builtinProviders().map((p) => [p.id, p]))

  it('offer every pi provider with a chat model but GitHub Copilot, each with the login methods pi defines for it', async () => {
    const models = createAgentModels({ providers: files, secrets: memoryStore() })
    expect(models.skipped).toEqual([])
    const offered = Object.fromEntries((await models.status()).map((p) => [p.id, p.auth]))
    const expected = [...pi.values()]
      .filter((p) => p.id !== 'github-copilot' && p.getModels().length > 0)
      .map((p) => [p.id, [...(p.auth.apiKey ? ['api_key'] : []), ...(p.auth.oauth && p.id !== 'anthropic' ? ['oauth'] : [])]])
    expect(offered).toEqual(Object.fromEntries(expected))
  })

  it.each(files.flatMap((p) => (p.defaultModel ? [[p.id, p.piProvider, p.defaultModel] as const] : [])))(
    '%s names a default model in pi’s catalog',
    (_, piProvider, rule) => {
      const catalog = pi.get(piProvider)?.getModels() ?? []
      expect(catalog.map((m) => m.id)).toContain(rule.fallback)
      expect(catalog.map((m) => m.id)).toContain(latestModel(catalog, rule))
    },
  )
})
