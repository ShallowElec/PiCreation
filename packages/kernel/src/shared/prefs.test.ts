import { expect, it } from 'vitest'
import { netSchema, preferencesSchema } from './prefs'

const net = (proxy: string) => netSchema.safeParse({ proxy, bandwidth: 0, parallel: 2 }).success

it.each(['', 'http://127.0.0.1:7890', 'https://proxy.example:8443/'])('takes %j as a proxy', (proxy) => {
  expect(net(proxy)).toBe(true)
})

it.each(['http://user:pw@127.0.0.1:7890', 'http://user@127.0.0.1:7890'])(
  'refuses %j as a proxy, since Electron’s sessions cannot sign in to one',
  (proxy) => {
    // A proxy the kernel used and the shell could not would send site windows and updates straight out.
    expect(net(proxy)).toBe(false)
  },
)

it.each([
  ['auto', true],
  ['off', true],
  ['fastest', false],
])('takes %j as the mirror setting: %s', (mirrors, taken) => {
  expect(netSchema.safeParse({ proxy: '', bandwidth: 0, parallel: 2, mirrors }).success).toBe(taken)
})

const agent = { provider: null, model: null, effort: 'medium', turnCap: { amount: 1, currency: 'USD' } }

it.each([
  ['the defaults', agent, true],
  ['a provider and a model', { ...agent, provider: 'anthropic', model: 'claude-opus-5-5' }, true],
  // A turn's model calls are priced in USD, so a cap in yuan would never be reached.
  ['a turn cap in yuan', { ...agent, turnCap: { amount: 7, currency: 'CNY' } }, false],
  ['a turn cap of nothing', { ...agent, turnCap: { amount: 0, currency: 'USD' } }, false],
  ['an effort pi has but the settings do not offer', { ...agent, effort: 'max' }, false],
])('takes %s as the agent preferences: %s', (_, value, taken) => {
  expect(preferencesSchema.shape.agent.safeParse(value).success).toBe(taken)
})
