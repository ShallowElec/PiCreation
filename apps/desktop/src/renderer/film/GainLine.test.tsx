import { expect, it, vi } from 'vitest'
import { motionAt, keyframesSchema } from '@picreation/kernel/shared/motion'
import type { SoundClip } from '@picreation/kernel/shared/timeline'
import { mount } from '../fakeDom'
import { GainLine } from './GainLine'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const sound: SoundClip = {
  id: 'music',
  start: 0,
  track: 'music',
  frames: 24,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
  keyframes: [
    { frame: 0, volume: 0, ease: 'in' },
    { frame: 1, x: 0, ease: 'out' },
    { frame: 21, x: 1, volume: 1 },
  ],
}

function render() {
  const onChange = vi.fn<(sound: SoundClip) => void>()
  const page = mount(
    <GainLine
      sound={sound}
      name="配乐"
      first={0}
      frames={sound.frames}
      playhead={0}
      selected
      disabled={false}
      onSelect={vi.fn()}
      onSeek={vi.fn()}
      onChange={onChange}
    />,
  )
  return { page, next: () => onChange.mock.lastCall![0] }
}

it('moves volume easing onto a picture key without changing its outgoing picture motion', async () => {
  const { page, next } = render()
  await page.fire('keydown', '配乐 第 1 帧音量', { key: 'ArrowRight' })
  expect(next().keyframes?.map(({ frame }) => frame)).toEqual([1, 21])
  const sample = motionAt(next(), 11)
  expect(sample.volume).toBeLessThan(0.5)
  expect(sample.x).toBe(motionAt(sound, 11).x)
})

it('removes a deleted gain key’s easing rather than leaving a key that prevents saving', async () => {
  const { page, next } = render()
  await page.fire('keydown', '配乐 第 1 帧音量', { key: 'Delete' })
  expect(keyframesSchema.parse(next().keyframes)).toEqual(sound.keyframes!.slice(1))
})
