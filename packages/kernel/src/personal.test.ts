import { expect, it } from 'vitest'
import { isFor, personalViews, type PersonChannel } from './personal'
import type { AgentState } from './shared/agent'
import type { BackendInfo, CredentialInfo, Events } from './shared/api'
import type { Principal } from './shared/auth'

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
const personal = personalViews({ backend: backendOf, credentials: credentialsOf, agent: agentOf })

const plugins = { plugins: [{ id: 'acme.cloud', credentials: [] }], problems: [], allowsUnlisted: false } as unknown as Events['plugins']

it.each<[PersonChannel, Events[PersonChannel], unknown]>([
  ['backend', backendOf('owner'), backendOf('b')],
  ['agent', agentOf('owner'), agentOf('b')],
  ['plugins', plugins, { ...plugins, plugins: [{ id: 'acme.cloud', credentials: credentialsOf('acme.cloud', 'b') }] }],
  ['llmSpent', [{ amount: 3, currency: 'USD' }], []],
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
