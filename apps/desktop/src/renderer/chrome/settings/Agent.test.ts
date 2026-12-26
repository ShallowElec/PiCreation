import type { AgentProvider, AgentState } from '@picreation/kernel/shared/agent'
import type { AgentPreferences, Session } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { Agent, listedProviders, loginButtons, loginState, modelLabel, modelNote, providerInUse } from './Agent'
import { typedAmount } from './primitives'

// The page's modules read its window and location at import, which unit tests do not have: this is the page in a
// browser on the kernel's machine. React checks the window for a focused iframe on each commit, and `act` warns unless
// told it runs in a test. A question's card listens on the window for its keys.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // A question's card asks whether the focus is in a field as it opens.
  vi.stubGlobal('HTMLElement', class {})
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
    ['whose key it refused on a turn', { loggedIn: 'api_key', refused: true }, { text: '密钥无效', method: 'API 密钥', refused: true }],
    [
      'whose account login it refused on a turn',
      { loggedIn: 'oauth', refused: true },
      { text: '登录已失效', method: '账号', refused: true },
    ],
  ])('tells a provider %s', (_, o, state) => {
    expect(loginState(provider('p', o))).toEqual(state)
  })
})

it.each<[AgentProvider['auth'], Partial<AgentProvider>, string[]]>([
  [['oauth'], {}, ['账号登录']],
  [['api_key', 'oauth'], {}, ['API 密钥登录', '账号登录']],
  [['api_key', 'oauth'], { loggedIn: 'api_key', refused: true }, ['更换密钥', '账号登录']],
  [['api_key', 'oauth'], { loggedIn: 'oauth', refused: true }, ['API 密钥登录', '重新登录']],
])('names each login button of a provider offering %j by its method, or as making again a login it refused (%j)', (auth, o, labels) => {
  expect(loginButtons(provider('p', { auth, ...o })).map((b) => b.label)).toEqual(labels)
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

  it('leaves an unrelated login out of search results so Enter picks the match', () => {
    const logging = providers.map((p) => (p.id === 'deepseek' ? { ...p, login: '等待登录' } : p))
    expect(listedProviders(logging, 'zai').map((p) => p.id)).toEqual(['zai'])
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

async function settings(providers: AgentProvider[], agent = prefs(), asks: PendingAsk[] = []) {
  vi.spyOn(api, 'agentState').mockResolvedValue({ providers, running: [], receipts: [] })
  const subscriptions = vi.spyOn(api, 'on').mockReturnValue(() => undefined)
  const session = {
    runs: [],
    asks,
    questions: [],
    app: { version: '1.0.0' },
    agents: [],
    principal: { scopes: [] },
    preferences: { agent },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const page = mount(createElement(Agent, { store }))
  await page.settle()
  const receive = subscriptions.mock.calls.findLast(([channel]) => channel === 'agent')![1] as (state: AgentState) => void
  return { page, store, receive }
}

it.each([
  ['API 密钥登录', 'api_key'],
  ['账号登录', 'oauth'],
])('shows one login, then signs in to the provider picked with %s without changing the conversation', async (button, method) => {
  const login = vi.spyOn(api, 'agentLogin').mockResolvedValue(undefined)
  const agent = prefs({ provider: 'openai', model: 'current' })
  const { page, store } = await settings(
    [provider('kimi-coding', { name: 'Kimi For Coding', auth: ['api_key', 'oauth'] }), provider('openai', { loggedIn: 'oauth' })],
    agent,
  )
  expect(page.text()).not.toContain('Kimi For Coding')
  expect(page.said()).toContain('退出')
  await page.click('选择登录提供商')
  await page.type('搜索提供商', 'KIMI-CODING')
  expect(page.tagged('button').filter((b) => b['data-provider-id'])).toMatchObject([{ 'data-provider-id': 'kimi-coding' }])
  await page.click('Kimi For Coding')
  expect(page.tagged('span').filter((s) => s['data-login-provider'])).toMatchObject([{ 'data-login-provider': 'kimi-coding' }])
  await page.click(button)
  expect(login).toHaveBeenCalledExactlyOnceWith('kimi-coding', method)
  expect(store.state.preferences.agent).toEqual(agent)
})

it('falls back to a signed-in provider when the selected plugin disappears and can log that provider out', async () => {
  const logout = vi.spyOn(api, 'agentLogout').mockResolvedValue(undefined)
  const kept = [provider('a'), provider('b', { loggedIn: 'api_key' })]
  const { page, receive } = await settings([...kept, provider('c', { auth: ['oauth'] })])
  await page.click('选择登录提供商')
  await page.click('c')
  expect(page.said()).toContain('账号登录')
  expect(page.said()).not.toContain('API 密钥登录')
  await page.settle(() => receive({ providers: kept, running: [], receipts: [] }))
  await page.click('退出')
  expect(logout).toHaveBeenCalledExactlyOnceWith('b')
})

/** The Agent page while the person logs in to OpenAI, whose login asks its question. */
async function loggingIn() {
  const openai = provider('openai', { name: 'OpenAI', login: '等待登录' })
  const login: PendingAsk = {
    id: 'a1',
    title: '登录 OpenAI',
    accept: '继续',
    fields: { value: { type: 'secret', title: 'API 密钥' } },
    origin: { kind: 'login', label: '登录 OpenAI', provider: 'openai' },
    at: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
  }
  return (await settings([provider('anthropic'), openai], prefs(), [login])).page
}

it('keeps the login question and its draft while filtering and picking a different provider', async () => {
  const page = await loggingIn()
  await page.click('选择登录提供商')
  await page.click('OpenAI')
  await page.type('API 密钥', '未提交')
  await page.click('选择登录提供商')
  await page.type('搜索提供商', '无匹配')
  expect(page.text()).toContain('没有找到「无匹配」')
  expect(page.valueOf('API 密钥')).toBe('未提交')
  await page.type('搜索提供商', 'anthropic')
  await page.click('anthropic')
  expect(page.text()).toMatch(/anthropic.*OpenAI等待登录登录 OpenAI.*继续/)
  expect(page.valueOf('API 密钥')).toBe('未提交')
})

it('asks a login’s question under the row of the provider it is for', async () => {
  expect((await loggingIn()).text()).toMatch(/anthropic.*OpenAI等待登录登录 OpenAI.*继续/)
})

it('says once what a login’s question is about, as its caption and title are the same', async () => {
  expect((await loggingIn()).text().split('登录 OpenAI')).toHaveLength(2)
})
