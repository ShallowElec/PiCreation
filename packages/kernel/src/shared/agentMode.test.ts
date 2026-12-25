import { afterEach, expect, it, vi } from 'vitest'
import { inPlaceOf, modeNow, modeShown, type AgentMode, type ModeSet, type ModeShown } from './agentMode'

const NOW = 100
afterEach(() => vi.useRealTimers())
const hour: ModeSet = { is: 'bypass', until: 200 }

it.each<[string, ModeSet | undefined, ModeSet | undefined, ModeShown]>([
  ['自动 where nothing was set', undefined, undefined, { is: 'auto' }],
  ['the project’s own mode before the agent’s', { is: 'review' }, { is: 'bypass' }, { is: 'review', here: true, global: { is: 'bypass' } }],
  ['全部放行 with the way back to what was set before', undefined, { is: 'bypass', then: 'review' }, { is: 'bypass', back: 'review' }],
  ['全部放行 with the way back to 自动 where nothing was', undefined, { is: 'bypass' }, { is: 'bypass', back: 'auto' }],
  ['back to the agent’s own after a time here', hour, { is: 'review' }, { ...hour, here: true, back: null, global: { is: 'review' } }],
  ['the agent’s own once the time here is over', { is: 'bypass', until: 100 }, { is: 'review' }, { is: 'review' }],
  ['what was set before once the time is over', undefined, { is: 'bypass', until: 100, then: 'review' }, { is: 'review' }],
])('shows %s', (_, here, own, shown) => {
  expect(modeShown(here, own, NOW)).toEqual(shown)
})

it('goes back from 全部放行 to what was set before the first of several', () => {
  const often = [{ is: 'review' }, hour, { is: 'bypass' }, hour] as ModeSet[]
  expect(often.reduce<ModeSet | undefined>((was, next) => inPlaceOf(next, was), undefined)).toEqual({ ...hour, then: 'review' })
})

it.each<[string, ModeSet, number[], AgentMode]>([
  ['全部放行 is over on a clock from before it was set', { is: 'bypass', until: 200, at: 100, then: 'review' }, [50], 'review'],
  ['全部放行 stays over once its end was seen', { is: 'bypass', until: 200, at: 100, then: 'review' }, [210, 150], 'review'],
  ['全部放行 lasts until its end', { is: 'bypass', until: 200, at: 100, then: 'review' }, [150], 'bypass'],
  ['全部审核 lasts on a clock from before it was set', { is: 'review', until: 200, at: 100, then: 'auto' }, [50], 'review'],
  ['全部审核 lasts again once a clock set too far is set back', { is: 'review', until: 200, at: 100, then: 'auto' }, [900, 150], 'review'],
])('%s', async (_, set, clock, mode) => {
  // Each from a start of the kernel, as what the clock has said is kept that long.
  vi.resetModules()
  const { modeNow: now } = (await import('./agentMode')) as { modeNow: typeof modeNow }
  vi.useFakeTimers({ toFake: ['Date'] })
  expect(clock.map((time) => (vi.setSystemTime(time), now(set))).at(-1)).toBe(mode)
})

it('lets a new time of 全部放行 last, though the clock was ahead of it before', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(9000)
  expect(modeNow({ is: 'bypass', until: 8000, at: 7000, then: 'review' })).toBe('review')
  vi.setSystemTime(1000)
  expect(modeNow({ is: 'bypass', until: 5000, at: 1000, then: 'review' })).toBe('bypass')
})

it('goes by the clock of a page alone, which may be behind the kernel’s', () => {
  expect(modeNow({ is: 'bypass', until: 200, at: 110 }, NOW)).toBe('bypass')
})
