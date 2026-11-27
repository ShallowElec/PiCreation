import { expect, it } from 'vitest'
import { ProviderHealth, REPAIR_AFTER } from './providerHealth'

it('starts a plugin removed and installed again at the same version afresh', () => {
  const health = new ProviderHealth(() => {})
  for (let i = 0; i < REPAIR_AFTER; i++) health.record('agent.pix', '0.1.0', `e${i}`)
  health.forget('agent.pix')
  health.record('agent.pix', '0.1.0', 'again')
  expect(health.failing('agent.pix', '0.1.0')).toBeUndefined()
})
