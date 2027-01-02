import type { AgentProvider, AgentState } from '@picreation/kernel/shared/agent'
import type { AgentPreferences, Session } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import { LEARNING_LIMIT, learningStateSchema, type LearningEntry, type LearningState } from '@picreation/kernel/shared/learning'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { api, client } from '../../bridge'
import { mount } from '../../fakeDom'
import { stayed } from '../../modal'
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
  vi.spyOn(api, 'agentModesHere').mockResolvedValue({})
  const subscriptions = vi.spyOn(api, 'on').mockReturnValue(() => undefined)
  const session = {
    runs: [],
    asks,
    questions: [],
    app: { version: '1.0.0' },
    agents: [],
    principal: { scopes: ['own'] },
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

it('distinguishes Codex conversation login from image billing only when it is selected, with a route to external agents', async () => {
  const { page, store } = await settings([provider('a'), provider('openai-codex', { name: 'Codex', auth: ['oauth'] })])
  await page.settle(() => store.set({ principal: { ...store.state.principal, scopes: ['own', 'admin'] } }))
  expect(page.text()).not.toContain('图像 API 另计费')
  await page.click('选择登录提供商')
  await page.click('Codex')
  expect(page.text()).toContain('此登录供小派对话。用 Codex 套餐生图请连接外部 Agent；在工作台调用 OpenAI 图像 API 另计费。')
  await page.click('连接外部 Agent')
  expect(store.state.place.section).toBe('external-agents')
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

const principal: Session['principal'] = { kind: 'device', id: 'here', account: 'me', name: '本机', scopes: ['edit'] }
const empty: LearningState = { enabled: false, revision: 0, entries: [] }
const memory: LearningEntry = {
  id: '1d46e3b1-b0ff-4146-a894-911c22744907',
  source: 'agent',
  updatedAt: Date.UTC(2026, 5, 14, 12),
  kind: 'memory',
  text: '分镜用铅笔稿',
}
const saved: LearningState = { enabled: true, revision: 2, entries: [memory] }
const ended: AgentState = {
  providers: [],
  running: [],
  receipts: [
    {
      turn: 'done',
      client,
      label: '分镜',
      at: 100,
      outcome: 'done',
      reply: '已画好',
      entries: [],
      total: [],
      counts: { created: 1, changed: 0, generated: 0 },
    },
  ],
}

async function learning(initial = empty) {
  const read = vi.spyOn(api, 'agentLearning').mockReset().mockResolvedValue(initial)
  const write = vi.spyOn(api, 'agentLearn').mockReset().mockResolvedValue(initial)
  const { store, page } = await settings([])
  await page.settle(() => store.set({ documentId: 'project', principal }))
  return { store, page, read, write }
}

it('mounts project learning and conversation for an editor without loading logins or showing account controls', async () => {
  const providers = vi.spyOn(api, 'agentState').mockClear()
  vi.spyOn(api, 'agentLearning').mockResolvedValue(saved)
  const session = { runs: [], documentId: 'project', principal }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const page = mount(createElement(Agent, { store }))
  await page.settle()
  expect(page.text()).toContain(memory.text)
  expect(page.said()).toContain('清空对话')
  expect(page.text()).not.toMatch(/提供商|思考强度|模式|登录/)
  expect(providers).not.toHaveBeenCalled()
  await page.settle(() => store.set({ principal: { ...principal, scopes: ['view'] } }))
  expect(page.text()).not.toContain(memory.text)
  expect(page.said()).not.toContain('在此项目使用记忆与技能')
})

it('does not open a private list at home and ignores old project and same-account device responses', async () => {
  const old = Promise.withResolvers<LearningState>()
  const other = Promise.withResolvers<LearningState>()
  const read = vi.spyOn(api, 'agentLearning').mockReset().mockReturnValueOnce(old.promise).mockReturnValueOnce(other.promise)
  const { store, page } = await settings([])
  await page.settle(() => store.set({ documentId: 'a', home: true, principal }))
  expect(page.text()).toContain('打开项目后')
  expect(read).not.toHaveBeenCalled()
  await page.settle(() => store.set({ home: false }))
  expect(page.text()).toContain('正在读取记忆与技能')
  await page.settle(() => store.set({ documentId: 'b' }))
  read.mockResolvedValue(empty)
  await page.settle(() => store.set({ principal: { ...principal, id: 'different' } }))
  await page.settle(() => old.resolve(saved))
  await page.settle(() => other.resolve(saved))
  expect(read.mock.calls).toEqual([['a'], ['b'], ['b']])
  expect(page.text()).toContain('还没有记忆或技能')
  expect(page.text()).not.toContain(memory.text)
})

it('does not present a failed read as learning being off, and allows retry', async () => {
  vi.spyOn(api, 'agentLearning').mockReset().mockRejectedValueOnce(new Error('设备未就绪')).mockResolvedValue(saved)
  const { store, page } = await settings([])
  await page.settle(() => store.set({ documentId: 'project', principal }))
  expect(page.text()).toContain('设备未就绪')
  expect(page.said()).not.toContain('在此项目使用记忆与技能')
  await page.click('重新读取')
  expect(page.text()).toContain(memory.text)
})

it('shows readable notes while migration is blocked and unlocks the same revision on retry', async () => {
  const warning = '迁移失败，请先备份'
  const { page, read, write } = await learning({ ...saved, warning })
  expect(page.text()).toContain(memory.text)
  expect(page.text()).toContain('记忆与技能暂时只读')
  expect(page.text()).toContain(warning)
  await page.click('在此项目使用记忆与技能')
  expect(write).not.toHaveBeenCalled()
  read.mockResolvedValue(saved)
  await page.click('重新读取')
  expect(page.text()).not.toContain(warning)
  await page.click('修改')
  expect(page.valueOf('记忆内容')).toBe(memory.text)
})

it('explains model disclosure before opting in and reflects only a successful change', async () => {
  const { page, write } = await learning()
  const checked = () => String(page.tagged('button').find((b) => b.role === 'switch')?.['aria-checked'])
  expect(checked()).toBe('false')
  expect(page.headings()).toContain('小派记得的')
  expect(page.text()).toContain('保存在本机')
  expect(page.text()).toContain('由网关按人保存')
  expect(page.text()).toContain('个人记忆可跨项目使用')
  expect(page.text()).toContain('相关内容会随提问发给所选模型平台')
  expect(page.text()).toContain('点「记住」才保存')
  expect(page.text()).toContain('关闭后不再观察或发送记忆')
  expect(page.text()).toContain('不会撤回已发给模型的内容')
  write.mockResolvedValueOnce(saved).mockRejectedValueOnce(new KernelError('refused', '请先停止小派'))
  await page.click('在此项目使用记忆与技能')
  await page.click('在此项目使用记忆与技能')
  expect(write.mock.calls).toEqual([
    ['project', 0, { op: 'enable', enabled: true }],
    ['project', 2, { op: 'enable', enabled: false }],
  ])
  expect(checked()).toBe('true')
  expect(page.text()).toContain('未能保存')
})

it('keeps a legacy project on local consent until the person explicitly allows personal memory and observation', async () => {
  const suggestion = { id: 'aspect-landscape', text: '偏爱横版画面', count: 5 }
  const personal = { ...memory, id: '9f393f84-55fb-4130-b735-6634bb1d6d76', scope: 'personal' as const, text: '不要紫色调' }
  const notes = { ...saved, entries: [memory, personal], suggestions: [suggestion] }
  const { page, write } = await learning({ ...notes, projectOnly: true })
  expect(page.text()).toContain(memory.text)
  expect(page.text()).toContain(personal.text)
  expect(page.text()).toContain('当前仅使用项目记忆和技能')
  expect(page.text()).toContain('不会发送个人记忆，也不会观察你的偏好')
  expect(page.text()).toContain('同意后，相关个人记忆也会随提问发给所选模型平台')
  expect(page.text()).not.toContain(suggestion.text)
  expect(write).not.toHaveBeenCalled()
  write.mockResolvedValueOnce({ ...notes, revision: 3 })
  await page.click('同意并开启')
  expect(write).toHaveBeenCalledExactlyOnceWith('project', 2, { op: 'enable', enabled: true })
  expect(page.said()).not.toContain('同意并开启')
  expect(page.text()).toContain(suggestion.text)
})

it('can turn legacy project learning off without first consenting to broader use', async () => {
  const { page, write } = await learning({ ...saved, projectOnly: true })
  write.mockResolvedValueOnce({ ...saved, revision: 3, enabled: false })
  await page.click('在此项目使用记忆与技能')
  expect(write).toHaveBeenCalledExactlyOnceWith('project', 2, { op: 'enable', enabled: false })
  expect(page.text()).toContain(memory.text)
  expect(page.said()).not.toContain('同意并开启')
})

it('keeps manual editing available while off and forgets only after explicit confirmation', async () => {
  const { page, write } = await learning()
  const personal = { ...memory, scope: 'personal' as const, source: 'user' as const }
  const revised = { ...personal, scope: 'project' as const, text: '分镜用水彩' }
  write
    .mockResolvedValueOnce({ ...empty, revision: 1, entries: [personal] })
    .mockResolvedValueOnce({ ...empty, revision: 2, entries: [revised] })
    .mockResolvedValueOnce({ ...empty, revision: 3 })
  await page.click('添加记忆')
  await page.type('记忆内容', '一行\n第二行')
  await page.click('保存记忆')
  expect(write).not.toHaveBeenCalled()
  await page.type('记忆内容', memory.text)
  await page.press('记忆内容', 'Enter')
  await page.click('修改')
  expect(page.valueOf('记忆内容')).toBe(memory.text)
  await page.type('记忆内容', revised.text)
  expect(
    page
      .tagged('button')
      .filter((b) => b.role === 'radio')
      .map((b) => String(b['aria-checked'])),
  ).toEqual(['true', 'false'])
  await page.click('仅此项目')
  await page.click('保存记忆')
  await page.click('删除')
  expect(page.text()).toContain('删除后无法恢复')
  await page.click('取消')
  expect(page.text()).toContain(revised.text)
  expect(write.mock.calls).toEqual([
    ['project', 0, { op: 'save', item: { kind: 'memory', scope: 'personal', text: memory.text } }],
    ['project', 1, { op: 'save', id: memory.id, item: { kind: 'memory', scope: 'project', text: revised.text } }],
  ])
  await page.click('删除')
  await page.click('确认删除')
  expect(write).toHaveBeenLastCalledWith('project', 2, { op: 'forget', id: memory.id })
  expect(page.text()).not.toContain(revised.text)
})

it('shows where and when memories were saved, with old notes restricted to this project until explicitly moved', async () => {
  const viaChat = {
    ...memory,
    id: '360b7167-45eb-45b1-8769-69ed3b5f2f64',
    source: 'user',
    via: 'chat',
    scope: 'personal',
    text: '画面不要紫色',
  }
  const { page, write } = await learning(learningStateSchema.parse({ ...saved, entries: [memory, viaChat] }))
  expect(page.text()).toMatch(/分镜用铅笔稿小派保存的，.*2026.*仅此项目/)
  expect(page.text()).toMatch(/画面不要紫色你在对话中说的，.*2026.*个人（跨项目）/)
  await page.click('修改')
  expect(
    page
      .tagged('button')
      .filter((b) => b.role === 'radio')
      .map((b) => String(b['aria-checked'])),
  ).toEqual(['false', 'true'])
  await page.click('个人（跨项目）')
  expect(write).not.toHaveBeenCalled()
  const moved = { ...memory, source: 'user', scope: 'personal' }
  write.mockResolvedValueOnce(learningStateSchema.parse({ ...saved, revision: 3, entries: [moved, viaChat] }))
  await page.click('保存记忆')
  expect(page.text()).toContain('个人记忆 2/')
  expect(write).toHaveBeenCalledExactlyOnceWith('project', 2, {
    op: 'save',
    id: memory.id,
    item: { kind: 'memory', text: memory.text, scope: 'personal' },
  })
})

it('offers all pending preferences and uses a new revision for each explicit decision', async () => {
  const wide = { id: 'aspect-landscape', text: '偏爱横版画面', count: 5 }
  const muted = { id: 'saturation-low', text: '偏爱低饱和度的画面', count: 5 }
  const { page, write } = await learning(learningStateSchema.parse({ ...saved, suggestions: [wide, muted] }))
  expect(page.text()).toContain(wide.text)
  expect(page.text()).toContain(muted.text)
  expect(page.said().filter((label) => label === '记住')).toHaveLength(2)
  expect(write).not.toHaveBeenCalled()
  const accepted = {
    ...memory,
    id: 'fc53cfee-9b19-4f31-bd34-f3367878579f',
    text: muted.text,
    scope: 'project',
    source: 'user',
    via: 'suggestion',
  }
  write
    .mockResolvedValueOnce({ ...saved, revision: 3, suggestions: [muted] })
    .mockResolvedValueOnce(learningStateSchema.parse({ ...saved, revision: 4, entries: [memory, accepted] }))
  await page.click('不记')
  expect(page.text()).not.toContain(wide.text)
  expect(page.text()).toContain(muted.text)
  await page.click('仅此项目')
  await page.click('记住')
  expect(write.mock.calls).toEqual([
    ['project', 2, { op: 'dismiss', id: wide.id }],
    ['project', 3, { op: 'accept', id: muted.id, scope: 'project' }],
  ])
  expect(page.text()).toContain('你确认的偏好')
  expect(page.said()).not.toContain('记住')
})

it('does not send an over-limit personal memory, but can add it to this project without widening old ones', async () => {
  const personal = Array.from({ length: LEARNING_LIMIT }, (_, i) => ({
    ...memory,
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    text: `偏好 ${i}`,
    scope: 'personal',
  }))
  const { page, write } = await learning(learningStateSchema.parse({ ...saved, entries: personal }))
  await page.click('添加记忆')
  await page.type('记忆内容', '不要渐变')
  await page.press('记忆内容', 'Enter')
  expect(page.text()).toContain('记忆已满')
  expect(write).not.toHaveBeenCalled()
  await page.click('仅此项目')
  const added = { ...memory, source: 'user', text: '不要渐变', scope: 'project' }
  write.mockResolvedValueOnce(learningStateSchema.parse({ ...saved, revision: 3, entries: [...personal, added] }))
  await page.press('记忆内容', 'Enter')
  expect(page.text()).toContain('项目记忆 1/')
  expect(write).toHaveBeenCalledExactlyOnceWith('project', 2, { op: 'save', item: { kind: 'memory', scope: 'project', text: '不要渐变' } })
})

it('keeps a skill draft while a turn finishes, validates the name and saves the multiline body at the new revision', async () => {
  const { page, read, store, write } = await learning()
  const item = { kind: 'skill' as const, name: '分镜_检查', description: '核对镜头时', text: '检查轴线\n检查光线' }
  await page.click('添加技能')
  await page.type('技能名称', '不合法 名称')
  await page.type('使用场景', item.description)
  await page.type('技能正文', item.text)
  await page.click('保存技能')
  expect(write).not.toHaveBeenCalled()
  expect(stayed()).toBe(true)
  read.mockResolvedValue(saved)
  await page.settle(() => store.set({ agent: ended }))
  expect(page.text()).toContain(memory.text)
  expect(page.valueOf('技能正文')).toBe(item.text)
  await page.type('技能名称', item.name)
  write.mockResolvedValueOnce({ ...saved, revision: 3, entries: [memory, { ...item, id: 'skill', source: 'user', updatedAt: 456 }] })
  await page.click('保存技能')
  expect(write).toHaveBeenCalledExactlyOnceWith('project', 2, { op: 'save', item })
  expect(page.text()).toContain(`private:${item.name}`)
  expect(page.text()).toContain(item.text)
})

it('keeps conflicting edits separate and requires a fresh decision before overwriting a newer entry', async () => {
  const { page, read, write } = await learning(saved)
  await page.click('修改')
  await page.type('记忆内容', '我的修改')
  read.mockResolvedValue({ ...saved, revision: 3, entries: [{ ...memory, text: '另一设备的修改' }] })
  write.mockRejectedValueOnce(new KernelError('conflict', '记忆已更改'))
  await page.click('保存记忆')
  expect(page.valueOf('记忆内容')).toBe('我的修改')
  expect(page.text()).toContain('另一设备的修改')
  await page.press('记忆内容', 'Enter')
  expect(write).toHaveBeenCalledTimes(1)
  await page.click('确认覆盖')
  expect(write).toHaveBeenLastCalledWith('project', 3, {
    op: 'save',
    id: memory.id,
    item: { kind: 'memory', scope: 'project', text: '我的修改' },
  })
})

it('never replaces a completed turn’s new memory with the older reply of a pending save', async () => {
  const { page, store, read, write } = await learning()
  const earlier = Promise.withResolvers<LearningState>()
  write.mockReturnValueOnce(earlier.promise)
  await page.click('在此项目使用记忆与技能')
  read.mockResolvedValue(saved)
  await page.settle(() => store.set({ agent: ended }))
  await page.settle(() => earlier.resolve({ ...empty, enabled: true, revision: 1 }))
  expect(page.text()).toContain(memory.text)
})

it('retires the original confirmation when another device changes the entry to forget', async () => {
  const { page, store, read, write } = await learning(saved)
  await page.click('删除')
  read.mockResolvedValue({ ...saved, revision: 3, entries: [{ ...memory, text: '新偏好' }] })
  await page.settle(() => store.set({ agent: ended }))
  expect(page.said()).not.toContain('确认删除')
  expect(page.text()).toContain('新偏好')
  expect(write).not.toHaveBeenCalled()
})

it('does not reset a turn that started before confirmation reached the kernel', async () => {
  const { store, page } = await learning()
  const reset = vi.spyOn(api, 'agentNew').mockReset().mockResolvedValue(undefined)
  const cost = { amount: 1, currency: 'USD' }
  const turn = { turn: 'live', client, label: '剪辑', status: '工作中', spent: [], model: { spent: cost, cap: cost } }
  await page.click('清空对话')
  vi.spyOn(api, 'agentState').mockResolvedValueOnce({ ...ended, running: [turn] })
  await page.click('确认清空')
  expect(page.text()).toContain('请先停止小派或等当前任务完成')
  expect(reset).not.toHaveBeenCalled()
  expect(store.state.agentSending).toBeNull()
})

it('starts over only on confirmation, keeping the draft and receipt but retiring the previous prompt', async () => {
  const { store, page } = await learning()
  vi.spyOn(api, 'agentState').mockResolvedValue(ended)
  const reset = vi.spyOn(api, 'agentNew').mockReset().mockResolvedValue(undefined)
  await page.settle(() =>
    store.set({
      agent: ended,
      agentDraft: '未发',
      agentPrompts: [{ turn: 'done', text: '已发' }],
    }),
  )
  await page.click('清空对话')
  expect(reset).not.toHaveBeenCalled()
  expect(page.text()).toContain('已发给模型的内容无法撤回')
  await page.click('确认清空')
  expect(reset).toHaveBeenCalledTimes(1)
  expect(store.state.agentPrompts).toEqual([])
  expect(store.state.agentDraft).toBe('未发')
  expect(store.state.agent?.receipts).toEqual(ended.receipts)
})
