import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { makePicture } from './assemble'
import { JobScope } from './JobScope'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const cut: Cut = {
  ...emptyCut('v', '初剪'),
  clips: ['栈桥', '渔船'].map((name, i) => ({
    ...makePicture(24, { name, asset: `${String(i).repeat(64)}.png`, kind: 'image' }),
    id: `clip-${i}`,
    frames: 24,
  })),
  captions: [{ id: 'line', text: '灯火渐远。', start: 0, frames: 16 }],
}

it.each([
  ['全片', 'a plan that gives one shot a role', { type: 'directionPlan', roles: [{ id: 'clip-0', role: 'hook' }] }],
  ['全片', 'a plan that goes by what was seen in one shot', { type: 'directionPlan', evidence: [{ item: 'clip-1', frame: 30 }] }],
  ['全片', 'a direction with a cue for one shot', { type: 'director', action: 'direct', cues: [{ id: 'clip-0', note: '慢' }] }],
  ['', 'a trailer that takes one shot', { type: 'trailer', picks: ['clip-1'], name: '预告', frames: 24 }],
  ['', 'what the director is to remember', { type: 'director', action: 'remember', key: '灯光', value: '暖' }],
  ['渔船', 'a plan for one shot that keeps another', { type: 'directionPlan', ids: ['clip-1'], keep: ['clip-0'] }],
  ['字幕「灯火渐远。」', 'a dubbed line', { type: 'localize', lines: [{ cue: 'line' }], mode: 'voice' }],
  [
    '00:00:00:00 – 00:00:00:23',
    'ambience sampled from a shot',
    { type: 'foley', action: 'ambience', id: 'clip-1', range: { start: 0, end: 24 } },
  ],
])('says 「%s」 for %s', (said, _, of) => {
  expect(mount(<JobScope cut={cut} of={of} />).text()).toBe(said)
})
