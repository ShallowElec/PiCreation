import { expect, it } from 'vitest'
import { personalViews, type PersonChannel } from './personal'
import type { Events } from './shared/api'
import type { Principal } from './shared/auth'

const personal = personalViews((plugin) => (plugin === 'acme.cloud' ? 'API 密钥' : undefined))
const of = (account?: string): Principal => ({
  id: account ?? 'device',
  name: 'p',
  kind: 'person',
  scopes: ['view', 'edit', 'run', 'own', 'admin'],
  ...(account === undefined ? {} : { account }),
  createdAt: 0,
  expiresAt: null,
})

const agent: Events['agent'] = {
  providers: [
    {
      id: 'openai',
      name: 'OpenAI',
      auth: ['oauth'],
      billing: 'plan',
      loggedIn: 'oauth',
      models: ['gpt'],
      latest: 'gpt',
      login: '等待授权',
    },
  ],
  running: [
    {
      turn: 't',
      label: 'Agent：画',
      status: '',
      spent: [],
      model: { spent: { amount: 0, currency: 'USD' }, cap: { amount: 1, currency: 'USD' } },
    },
  ],
  receipts: [],
}
const backend: Events['backend'] = {
  models: [],
  runsOn: { xl: 'cloud' },
  backends: [
    {
      id: 'cloud',
      name: '云',
      plugin: 'acme.cloud',
      ready: true,
      key: { state: 'valid', balance: { amount: 42, currency: 'CNY' } },
      offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] },
    },
  ],
}
const spent: Events['llmSpent'] = [{ amount: 3, currency: 'USD' }]

it.each<[PersonChannel, Events[PersonChannel], unknown]>([
  [
    'agent',
    agent,
    {
      providers: [{ id: 'openai', name: 'OpenAI', auth: ['oauth'], billing: 'plan', loggedIn: null, models: [], latest: 'gpt' }],
      running: [],
      receipts: [],
    },
  ],
  ['backend', backend, { ...backend, runsOn: {}, backends: [{ ...backend.backends[0], key: undefined, missing: 'API 密钥' }] }],
  ['llmSpent', spent, []],
])('gives the owner the %s the kernel holds, and anyone else none of it', (channel, payload, stranger) => {
  expect(personal(channel, payload, { principal: of(), client: undefined })).toBe(payload)
  expect(personal(channel, payload, { principal: of('b'), client: undefined })).toEqual(stranger)
})
