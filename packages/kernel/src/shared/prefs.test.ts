import { expect, it } from 'vitest'
import { defaultPreferences, netSchema, preferencesPatchSchema, preferencesSchema, renamedDefault, withPreferences } from './prefs'
import type { ChoiceKind } from './models'

it('changes one animation and one agent preference without replacing the other choices', () => {
  const before = defaultPreferences('1.2.3')
  before.still = ['place', 'coast']
  before.agent.provider = 'local'
  const patch = preferencesPatchSchema.parse({ still: { place: false, glide: true }, agent: { effort: 'high' } })
  const next = withPreferences(before, patch)
  expect(next.still).toEqual(['coast', 'glide'])
  expect(next.agent).toEqual({ ...before.agent, provider: 'local', effort: 'high' })
  expect(withPreferences(next, patch)).toEqual(next)
  expect(withPreferences(next, { still: [] }).still).toEqual([])
})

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

it.each([
  ['names the default model by its id now', 'sdxl.safetensors', false, 'sha256:a'],
  ['keeps a default model no backend knows as it is', 'gone.safetensors', false, 'gone.safetensors'],
  ['keeps a default model already named by its id now', 'sha256:a', false, 'sha256:a'],
  ['drops on a server a default model no backend knows whose id holds a path', 'workflow:/x/a.json', true, ''],
  ['keeps on a server a default model no backend knows whose id holds no path', 'gone.safetensors', true, 'gone.safetensors'],
])('%s', (_, model, server, now) => {
  const current = (kind: ChoiceKind, id: string) => (kind === 'model' && id === 'sdxl.safetensors' ? 'sha256:a' : undefined)
  expect(renamedDefault(model, current, server)).toBe(now)
})
