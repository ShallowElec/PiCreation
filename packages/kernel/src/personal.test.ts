import { expect, it } from 'vitest'
import { isFor, personalViews, type PersonChannel } from './personal'
import type { AgentState } from './shared/agent'
import type { BackendInfo, CredentialInfo, Events } from './shared/api'
import { ROLES, type Principal } from './shared/auth'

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
})

const plugins = { plugins: [{ id: 'acme.cloud', credentials: [] }], problems: [], allowsUnlisted: false } as unknown as Events['plugins']

it.each<[PersonChannel, Events[PersonChannel], unknown]>([
  ['backend', backendOf('owner'), backendOf('b')],
  ['agent', agentOf('owner'), agentOf('b')],
  ['plugins', plugins, { ...plugins, plugins: [{ id: 'acme.cloud', credentials: credentialsOf('acme.cloud', 'b') }] }],
  ['llmSpent', llmOf('owner'), llmOf('b')],
  ['spent', spentOf('owner'), spentOf('b')],
])('gives the owner the %s the kernel made, and another account their own', (channel, payload, theirs) => {
  expect(personal(channel, payload, { principal: of(), client: undefined })).toBe(payload)
  expect(personal(channel, payload, { principal: of('b'), client: undefined })).toEqual(theirs)
})

it.each([
  ['its owner hears them', of('a'), true],
  ['someone it is only shared with does not', { ...of('b'), projectOwner: 'a' }, false],
])("a project's share links, whose ids open them: %s", (_, principal, hears) => {
  expect(isFor('shares', [], principal)).toBe(hears)
})

const machine = {
  plugins: [
    {
      id: 'acme.cloud',
      dir: '/srv/plugins/acme.cloud',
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
