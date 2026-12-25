import { expect, it } from 'vitest'
import { inPlaceOf, modeShown, type ModeSet, type ModeShown } from './agentMode'

const NOW = 100
const hour: ModeSet = { is: 'bypass', until: 200 }

it.each<[string, ModeSet | undefined, ModeSet | undefined, ModeShown]>([
  ['自动 where nothing was set', undefined, undefined, { is: 'auto' }],
  ['the project’s own mode before the agent’s', { is: 'review' }, { is: 'bypass' }, { is: 'review', here: true }],
  ['全部放行 with the way back to what was set before', undefined, { is: 'bypass', then: 'review' }, { is: 'bypass', back: 'review' }],
  ['全部放行 with the way back to 自动 where nothing was', undefined, { is: 'bypass' }, { is: 'bypass', back: 'auto' }],
  ['one for a time here with the way back to the agent’s own', hour, { is: 'review' }, { ...hour, here: true, back: null }],
  ['the agent’s own once the time here is over', { is: 'bypass', until: 100 }, { is: 'review' }, { is: 'review' }],
  ['what was set before once the time is over', undefined, { is: 'bypass', until: 100, then: 'review' }, { is: 'review' }],
])('shows %s', (_, here, own, shown) => {
  expect(modeShown(here, own, NOW)).toEqual(shown)
})

it('goes back from 全部放行 to what was set before the first of several', () => {
  const often = [{ is: 'review' }, hour, { is: 'bypass' }, hour] as ModeSet[]
  expect(often.reduce<ModeSet | undefined>((was, next) => inPlaceOf(next, was), undefined)).toEqual({ ...hour, then: 'review' })
})
