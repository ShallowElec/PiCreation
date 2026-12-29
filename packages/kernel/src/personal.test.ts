import { expect, it } from 'vitest'
import { holderOf, isFor, personalViews, privateReceipt, type PersonChannel } from './personal'
import type { ActivityNews } from './shared/activity'
import type { AgentState } from './shared/agent'
import type { BackendInfo, CredentialInfo, Events } from './shared/api'
import { ROLES, type Principal } from './shared/auth'
import { defaultRecipe, NOTHING_OFFERED } from './shared/image'
import { workload } from './shared/performance'
import { defaultSettings } from './shared/prefs'
import type { QuestionOver } from './shared/question'

const of = (account?: string): Principal => ({
  id: account ?? 'device',
  name: 'p',
  kind: 'person',
  scopes: ['view', 'edit', 'run', 'own', 'admin'],
  ...(account === undefined ? {} : { account }),
  createdAt: 0,
  expiresAt: null,
})

/** What each account holds, as its own vault, choices and agent would give it. */
const backendOf = (account: string): BackendInfo => ({ models: [], runsOn: { xl: `cloud-${account}` }, backends: [] })
const credentialsOf = (plugin: string, account: string): CredentialInfo[] => [
  { plugin, key: 'apiKey', type: 'secret', title: `${account} 的密钥`, saved: account === 'b' },
]
const agentOf = (account: string): AgentState => ({ providers: [], running: [], receipts: [{ turn: account }] }) as unknown as AgentState
const spentOf = (account: string) => [{ amount: account === 'b' ? 2 : 5, currency: 'CNY' }]
const llmOf = (account: string) => [{ amount: account === 'b' ? 0.1 : 0.3, currency: 'USD' }]
// A cloud platform's keys are each person's; a local engine's are the machine's.
const personal = personalViews({
  backend: backendOf,
  credentials: credentialsOf,
  personal: (plugin) => plugin === 'acme.cloud',
  agent: agentOf,
  spent: spentOf,
  llmSpent: llmOf,
  activity: (entry, account) => ({ ...entry, name: account }),
  openRequests: (account) => [{ id: account, title: '生成', at: 1, status: 'unknown' }],
})

const plugins = { plugins: [{ id: 'acme.cloud', credentials: [] }], problems: [], allowsUnlisted: false } as unknown as Events['plugins']

/** The server's worker as a project's kernel shared by `a` and `b` hears it, with what is each of theirs. */
const serverOf = (accounts: string[]): Events['server'] => ({
  online: true,
  view: {
    gpus: [],
    busy: false,
    queued: 2,
    positions: accounts.map((account) => ({ account, position: account === 'a' ? 1 : 2 })),
    disk: { free: 1, size: 2 },
    downloads: [
      {
        id: 'd-a',
        name: 'x',
        received: 1,
        state: 'running',
        account: '甲',
        ...(accounts.includes('a') ? { mine: { account: 'a', source: 'a.example' } } : {}),
      },
      {
        id: 'd-b',
        name: 'y',
        received: 1,
        state: 'running',
        account: '乙',
        ...(accounts.includes('b') ? { mine: { account: 'b', source: 'b.example' } } : {}),
      },
    ],
    requests: accounts.map((account) => ({ id: `q-${account}`, account: { id: account, name: account }, name: 'z', at: 0, pickle: false })),
    waiting: 2,
    anyone: false,
    engines: [],
  },
})

it.each<[PersonChannel, Events[PersonChannel], unknown]>([
  ['backend', backendOf('owner'), backendOf('b')],
  ['agent', agentOf('owner'), agentOf('b')],
  ['plugins', plugins, { ...plugins, plugins: [{ id: 'acme.cloud', credentials: credentialsOf('acme.cloud', 'b') }] }],
  ['llmSpent', llmOf('owner'), llmOf('b')],
  ['openRequests', [], [{ id: 'b', title: '生成', at: 1, status: 'unknown' }]],
  ['spent', spentOf('owner'), spentOf('b')],
  ['server', serverOf(['a', 'b']), serverOf(['b'])],
])('gives the owner the %s the kernel made, and another account their own', (channel, payload, theirs) => {
  expect(personal(channel, payload, { principal: of(), client: undefined })).toBe(payload)
  expect(personal(channel, payload, { principal: of('b'), client: undefined })).toEqual(theirs)
})

it('only delivers a reply quoting private notes to their holder, even on a local owner stream', () => {
  const owner = of()
  const receipt = { ...agentOf('owner').receipts[0]!, reply: '冷蓝色的晨雾', assessment: '手持镜头' }
  const payload: AgentState = { ...agentOf('owner'), receipts: [privateReceipt(holderOf(owner), receipt)] }
  const hear = (principal: Principal) => personal('agent', payload, { principal, client: 'tab' })
  expect(hear(owner).receipts[0]).toEqual(receipt)
  expect(JSON.stringify(hear({ ...owner, id: 'another' }))).not.toMatch(/晨雾|手持/)
  expect(JSON.stringify(hear({ ...owner, kind: 'agent' }))).not.toMatch(/晨雾|手持/)
})

it('keeps the destination of a page hint out of other accounts and other event streams', () => {
  const hint: Events['view'] = {
    client: 'laptop',
    account: 'a',
    agent: 'external:one',
    title: '搜索',
    manual: false,
    target: { kind: 'search', query: 'private' },
  }
  expect(isFor('view', hint, of('a'), 'laptop')).toBe(true)
  expect(isFor('view', hint, of('a'), 'phone')).toBe(false)
  expect(isFor('view', hint, of('b'), 'laptop')).toBe(false)
  expect(isFor('view', hint, of('a'))).toBe(false)
})

it("tells what was changed of a person's settings to them alone, and of a shared project to whoever has it open", () => {
  const own: ActivityNews = { own: { account: 'b' }, unsaved: true }
  expect([isFor('activity', own, of('a')), isFor('activity', own, of('b'))]).toEqual([false, true])
  expect(isFor('activity', { unsaved: true }, of('a'))).toBe(true)
})

it.each([
  ['the person it was put to', undefined, of('a'), true],
  ['nobody it was not put to', undefined, of('b'), false],
  ['of the machine: not that person where they do not run it', 'admin' as const, { ...of('a'), scopes: [...ROLES.member] }, false],
])('how an agent’s question ended is told to %s', (_, scope, principal, hears) => {
  const over: QuestionOver = { id: 'question:1', account: 'a', agent: 'Codex', how: 'yes', ...(scope ? { scope } : {}) }
  expect(isFor('questionOver', over, principal)).toBe(hears)
})

it.each([
  ['its owner hears them', of('a'), true],
  ['someone it is only shared with does not', { ...of('b'), projectOwner: 'a' }, false],
])("a project's share links, whose ids open them: %s", (_, principal, hears) => {
  expect(isFor('shares', [], principal)).toBe(hears)
})

it('keeps engine history on the local owner’s page, even with the same owner token over the network', () => {
  const history = [
    {
      at: 1234,
      model: 'local-model',
      name: 'My model',
      build: '1',
      gpu: 'RTX 4090',
      totalBytes: 24 * 2 ** 30,
      work: workload(defaultRecipe(defaultSettings([]), NOTHING_OFFERED), []),
      seconds: 5,
    },
  ]
  const engine = {
    id: 'local',
    name: 'Local',
    plugin: 'picreation.local',
    ready: true,
    offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] },
  }
  const info = { ...backendOf('owner'), backends: [{ ...engine, history }] }
  const owner = { principal: { ...of(), kind: 'owner' as const }, client: 'page' }
  expect(personal('backend', info, { ...owner, remote: true }).backends).toEqual([engine])
  expect(personal('backend', info, { principal: { ...of(), kind: 'device' }, client: 'page' }).backends).toEqual([engine])
  expect(personal('backend', info, owner).backends[0]?.history).toEqual(history)
})

const machine = {
  plugins: [
    {
      id: 'acme.cloud',
      dir: '/srv/plugins/acme.cloud',
      detail: "Cannot find module '/srv/plugins/acme.cloud/host.mjs'",
      settings: [{ plugin: 'acme.cloud', key: 'cache', type: 'file', title: '缓存', value: '/srv/cache' }],
      processes: [{ name: 'proxy', state: 'running', pid: 4242, port: 8188 }],
      repair: { docs: 'https://acme.example/docs', errors: ['Incorrect API key provided: sk-own***wner'] },
      credentials: [{ plugin: 'acme.cloud', key: 'apiKey', type: 'secret', title: '密钥', saved: true }],
    },
    { id: 'local.engine', dir: '/srv/plugins/local.engine', settings: [], processes: [], credentials: [] },
  ],
  problems: [{ dir: '/srv/plugins/broken', reason: '缺少 manifest.json' }],
  allowsUnlisted: false,
} as unknown as Events['plugins']

it.each([
  ['a member of a server', { ...of('b'), scopes: [...ROLES.member] }, 'b'],
  // Of the owner's account without `admin`, as a token paired with the owner's kernel may be.
  ['a token without admin on the owner’s kernel', { ...of(), scopes: [...ROLES.member] }, 'owner'],
])('%s hears only the plugins they key themselves, with their own keys and nothing of the machine', (_, principal, account) => {
  expect(personal('plugins', machine, { principal, client: undefined })).toEqual({
    plugins: [{ id: 'acme.cloud', dir: '', settings: [], processes: [], credentials: credentialsOf('acme.cloud', account) }],
    problems: [],
    allowsUnlisted: false,
  })
})

it('tells everyone in a shared project which agents are at work and whose they are, and how far one goes and what it spends to its person alone', () => {
  const agent = {
    id: 'external:x',
    actor: 'external:x',
    name: 'Codex',
    account: 'a',
    person: '小林',
    colour: 0,
    runs: 0,
    spent: spentOf('a'),
    mode: { is: 'bypass' },
  } as const
  const heard = (principal: Principal) => personal('agents', [agent], { principal, client: undefined })[0]
  const { person, spent, mode, ...bare } = agent
  expect(heard(of('a'))).toEqual({ ...bare, spent, mode })
  expect(heard(of('b'))).toEqual({ ...bare, person })
  expect(heard({ ...of('b'), projectOwner: '小林' })).toEqual({ ...bare, person, locked: true })
})
