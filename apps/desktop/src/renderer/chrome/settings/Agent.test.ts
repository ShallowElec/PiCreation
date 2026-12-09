import type { AgentProvider, AgentState } from '@picreation/kernel/shared/agent'
import type { AgentPreferences, Session } from '@picreation/kernel/shared/api'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { Agent, listedProviders, loginButtons, loginState, modelLabel, modelNote, providerInUse } from './Agent'
import { typedAmount } from './primitives'

// The page's modules read its window and location at import, which unit tests do not have: this is the page in a
// browser on the kernel's machine. React checks the window for a focused iframe on each commit, and `act` warns unless
// told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const provider = (id: string, o: Partial<AgentProvider> = {}): AgentProvider => ({
  id,
  name: id,
  auth: ['api_key'],
  billing: 'metered',
  loggedIn: null,
  models: [],
  latest: `${id}-latest`,
  ...o,
})
const prefs = (o: Partial<AgentPreferences> = {}): AgentPreferences => ({
  provider: null,
  model: null,
  effort: 'medium',
  turnCap: { amount: 1, currency: 'USD' },
  ...o,
})

describe('loginState', () => {
  it.each<[string, Partial<AgentProvider>, ReturnType<typeof loginState>]>([
    ['logged out', {}, { text: '未登录' }],
    ['logged in with a key', { loggedIn: 'api_key' }, { text: '已登录', method: 'API 密钥' }],
    ['logged in with an account', { loggedIn: 'oauth' }, { text: '已登录', method: '账号' }],
    ['logging in again over an old login', { loggedIn: 'oauth', login: '等待登录' }, { text: '等待登录' }],
  ])('tells a provider %s', (_, o, state) => {
    expect(loginState(provider('p', o))).toEqual(state)
  })
})

it.each<[AgentProvider['auth'], string[]]>([
  [['oauth'], ['账号登录']],
  [
    ['api_key', 'oauth'],
    ['API 密钥登录', '账号登录'],
  ],
])('names each login button of a provider offering %j by its method', (auth, labels) => {
  expect(loginButtons(provider('p', { auth })).map((b) => b.label)).toEqual(labels)
})

describe('listedProviders', () => {
  const providers = [
    provider('zai', { name: 'Z.AI' }),
    provider('deepseek', { name: 'DeepSeek' }),
    provider('openai', { name: 'OpenAI', loggedIn: 'oauth' }),
    provider('anthropic', { name: 'Anthropic' }),
    provider('openrouter', { name: 'OpenRouter', loggedIn: 'api_key' }),
  ]
  it.each<[string, string, string[]]>([
    ['the logged-in first, then the rest, each by name', '', ['openai', 'openrouter', 'anthropic', 'deepseek', 'zai']],
    ['those whose name matches, whatever the case', ' OPEN', ['openai', 'openrouter']],
    ['those whose id matches', 'zai', ['zai']],
  ])('shows %s', (_, query, ids) => {
    expect(listedProviders(providers, query).map((p) => p.id)).toEqual(ids)
  })
})

describe('providerInUse', () => {
  const providers = [provider('a'), provider('b', { loggedIn: 'api_key' }), provider('c', { loggedIn: 'oauth' })]
  it.each<[string, string | null, string | undefined]>([
    ['the first one logged in when none is chosen', null, 'b'],
    ['the one chosen, even when logged out', 'a', 'a'],
    ['none when the one chosen is gone', 'gone', undefined],
  ])('is %s', (_, chosen, id) => {
    expect(providerInUse(providers, prefs({ provider: chosen }))?.id).toBe(id)
  })

  it('is none when no provider is logged in and none is chosen', () => {
    expect(providerInUse([provider('a')], prefs())).toBeUndefined()
  })
})

it.each<[string, string | null, AgentProvider[], string]>([
  ['to log in when nothing is logged in', null, [provider('a')], '登录一个提供商后即可选择模型。'],
  ['that the chosen provider is logged out', 'a', [provider('a')], 'a 尚未登录，登录后即可使用。'],
  [
    'that the chosen provider is gone, though another is logged in',
    'gone',
    [provider('a', { loggedIn: 'api_key' })],
    '提供商 gone 不可用，改选其他提供商或「自动」。',
  ],
  ['how the newest follows new versions', null, [provider('a', { loggedIn: 'oauth' })], '选最新时，提供商推出新版本后自动改用新版本。'],
  [
    'that a turn fails while the list has no newest',
    null,
    [provider('a', { loggedIn: 'oauth', latest: null })],
    '列表中没有可作为最新的模型，对话会失败。请从列表中选一个模型。',
  ],
])('tells in the model note %s', (_, chosen, providers, text) => {
  expect(modelNote(providers, prefs({ provider: chosen }))).toBe(text)
})

describe('modelLabel', () => {
  it.each<[string, Partial<AgentPreferences>, Partial<AgentProvider>, string]>([
    ['the newest with the id it stands for', {}, {}, '最新（当前：p-latest）'],
    ['a chosen model', { provider: 'p', model: 'p-1' }, {}, 'p-1'],
    // The kernel takes a model only with its provider named, so a model left behind is not the one in use.
    ['the newest when a model is chosen without its provider', { model: 'p-1' }, {}, '最新（当前：p-latest）'],
    ['the newest alone when the list has no newest', {}, { latest: null }, '最新'],
  ])('shows %s', (_, o, p, text) => {
    expect(modelLabel(provider('p', p), prefs(o))).toBe(text)
  })
})

it.each<[string, number | null | undefined]>([
  ['2.5', 2.5],
  [' ２。５ ', 2.5],
  ['', null],
  ['0', undefined],
  ['-1', undefined],
  ['abc', undefined],
])('reads the typed amount %j as %j', (text, amount) => {
  expect(typedAmount(text)).toBe(amount)
})

it('refuses a per-turn cap of 0 where it was typed, and keeps the cap in force', async () => {
  vi.spyOn(api, 'agentState').mockResolvedValue({ providers: [], running: [], receipts: [] } satisfies AgentState)
  vi.spyOn(api, 'on').mockReturnValue(() => undefined)
  const saved = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const store = new Store({ runs: [], app: { version: '1.0.0' }, preferences: { agent: prefs() } } as unknown as Session, { state: 'idle' })
  const page = mount(createElement(Agent, { store }))
  await page.settle()
  await page.type('每轮花费上限', '0')
  await page.press('每轮花费上限', 'Enter')
  expect([page.text(), store.state.preferences.agent.turnCap, saved.mock.calls]).toEqual([
    expect.stringContaining('需为大于 0 的金额，仍按 1 USD 计。'),
    { amount: 1, currency: 'USD' },
    [],
  ])
})
