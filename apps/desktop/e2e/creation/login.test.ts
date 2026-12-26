import { expect, it } from 'vitest'
import type { AgentProvider } from '@picreation/kernel/shared/agent'
import { liveModel, loginTarget } from './login'

const provider: AgentProvider = {
  id: 'dual',
  name: 'Dual',
  auth: ['api_key', 'oauth'],
  loggedIn: 'oauth',
  billing: 'plan',
  models: ['one', 'two'],
  latest: 'two',
}

it('uses the account login actually completed, even for a provider that also takes keys', () => {
  const target = loginTarget({ PICREATION_EVAL_PROVIDER: provider.id, PICREATION_EVAL_AUTH: 'oauth' }, false)
  const selected = liveModel([provider], target)
  expect(selected).toEqual({ provider: 'dual', method: 'oauth', model: 'two' })
  expect(liveModel([{ ...provider, latest: 'new', models: [...provider.models, 'new'] }], selected)).toEqual(selected)
})

it('keeps the unattended key on DeepSeek unless the caller names an API key provider', () => {
  const target = loginTarget({ PICREATION_EVAL_MODEL: 'one' }, true)
  const signedIn = { ...provider, id: 'deepseek', loggedIn: 'api_key' as const }
  expect(liveModel([provider, signedIn], target)).toEqual({ provider: 'deepseek', method: 'api_key', model: 'one' })
  expect(() => loginTarget({ PICREATION_EVAL_AUTH: 'oauth' }, true)).toThrow(/PICREATION_EVAL_KEY/)
})

it.each([
  { id: 'other' },
  { loggedIn: null },
  { loggedIn: 'api_key' },
  { refused: true },
  { auth: ['api_key'] },
  { models: ['two'] },
] satisfies Partial<AgentProvider>[])('does not silently switch the signed-in account or model when it changes: %j', (change) => {
  expect(() => liveModel([{ ...provider, ...change }], { provider: 'dual', method: 'oauth', model: 'one' })).toThrow()
})

it('never accepts a simulated provider or an unknown auth method for live runs', () => {
  expect(() => loginTarget({ PICREATION_EVAL_AUTH: 'token' }, false)).toThrow(/PICREATION_EVAL_AUTH/)
  expect(() => liveModel([{ ...provider, id: 'faux' }], { provider: 'faux', method: 'oauth' })).toThrow(/provider/)
})
