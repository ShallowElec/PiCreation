import { expect, it } from 'vitest'
import { feedFor } from './updateFeed'

it('follows the nightly channel with prereleases', () => {
  expect(feedFor({ channel: 'nightly', current: '0.2.0', pin: null })).toEqual({
    feed: 'github',
    channel: 'nightly',
    allowPrerelease: true,
    allowDowngrade: false,
  })
})

it.each([
  ['0.2.1-nightly.20261125.42', true],
  ['0.2.0', false],
])('allows a downgrade when leaving a prerelease for stable (%s)', (current, allowDowngrade) => {
  expect(feedFor({ channel: 'stable', current, pin: null })).toEqual({
    feed: 'github',
    channel: 'latest',
    allowPrerelease: false,
    allowDowngrade,
  })
})

it.each([
  ['0.1.0', 'latest', false],
  ['0.1.1-nightly.20261120.37', 'nightly', true],
])("pins a rollback to that release's own feed (%s)", (pin, channel, allowPrerelease) => {
  expect(feedFor({ channel: 'nightly', current: '0.2.0', pin })).toEqual({
    feed: { generic: `https://github.com/ShallowElec/PiCreation/releases/download/v${pin}/` },
    channel,
    allowPrerelease,
    allowDowngrade: true,
  })
})
