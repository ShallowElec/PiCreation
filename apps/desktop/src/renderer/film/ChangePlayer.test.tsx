import { chooseCut, cutChanges } from '@picreation/kernel/shared/cutChanges'
import type { CutPreview } from '@picreation/kernel/shared/cutDesk'
import { emptyCut, type Cut, type SoundClip } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { makePicture } from './assemble'
import { ChangePlayer } from './ChangePlayer'
import { MonitorAudio } from './monitorAudio'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => vi.restoreAllMocks())

const source = (name: string) => `${name.repeat(64)}.wav`
function version(name: string, fps: number, seconds: number): Cut {
  const voice = (id: string, at: number): SoundClip => ({
    id,
    source: { asset: source(name), kind: 'audio', name: id },
    track: 'dialogue',
    start: at * fps,
    frames: fps,
    inFrame: 0,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
  })
  return {
    ...emptyCut('cut', '初剪'),
    fps,
    sounds: [voice('告别', 12), voice('问候', seconds)],
    captions: [{ id: 'words', text: name === 'a' ? '你好' : '早上好', start: seconds * fps, frames: fps }],
  }
}
const changes = ({ before, after }: CutPreview) => ({
  id: 'voices',
  label: '对白',
  marks: cutChanges(before, after)
    .flatMap((group) => group.marks)
    .filter((mark) => mark.track !== 'cut'),
})

it('starts paused on the edit, loops its context and switches the actual voice and picture at the same offset across rates', async () => {
  const preview = { before: version('a', 24, 4), after: version('b', 30, 5) }
  const props = { preview, group: changes(preview), onPause: vi.fn() }
  const request = vi.fn<(callback: FrameRequestCallback) => number>(() => 1)
  vi.stubGlobal('requestAnimationFrame', request)
  const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
  const routes = vi.spyOn(MonitorAudio.prototype, 'set')
  const page = mount(<ChangePlayer {...props} />)
  const head = () => Number(page.valueOf('预览播放头'))
  const tick = (time: number) =>
    page.settle(() => {
      now.mockReturnValue(time)
      request.mock.lastCall![0](time)
    })
  expect(request).not.toHaveBeenCalled()
  expect(head()).toBe(150)
  await page.click('播放预览')
  expect(props.onPause).toHaveBeenCalledOnce()
  expect(head()).toBe(90)
  await tick(3500)
  expect(head()).toBe(165)
  expect(page.text()).toContain('早上好')
  expect(page.tagged('audio').map(({ src }) => src)).toEqual([`assets/${source('b')}`])
  const b = routes.mock.lastCall![0]
  expect(b.muted).toBe(false)
  await page.click('对比原版')
  expect(head()).toBe(108)
  expect(page.text()).toContain('你好')
  expect(page.tagged('audio').map(({ src }) => src)).toEqual([`assets/${source('a')}`])
  expect(b.muted).toBe(true)
  expect(routes.mock.lastCall![0].muted).toBe(false)
  await tick(6000)
  expect(head()).toBe(48)
  expect(page.tagged('audio')).toEqual([])
  await tick(8000)
  const a = routes.mock.lastCall![0]
  page.show(<ChangePlayer {...props} playing />)
  expect(page.said()).toContain('播放预览')
  expect(a.muted).toBe(true)
})

it('hears a one-frame trim immediately even when both sides use the same file and clock', async () => {
  const before = version('a', 24, 0)
  const after = { ...before, sounds: [before.sounds[0]!, { ...before.sounds[1]!, inFrame: 1 }] }
  const preview = { before, after }
  const routes = vi.spyOn(MonitorAudio.prototype, 'set')
  const page = mount(<ChangePlayer preview={preview} group={changes(preview)} initialSide="before" />)
  await page.click('播放预览')
  const voice = routes.mock.lastCall![0]
  voice.currentTime = 0
  await page.click('对比改后')
  expect(routes.mock.lastCall![0].currentTime).toBeCloseTo(1 / 24)
  await page.click('对比原版')
  expect(routes.mock.lastCall![0].currentTime).toBe(0)
})

it('steps through distinct intervals in story order, clips at the last frame and can return from full-cut scrubbing', async () => {
  const preview = { before: version('a', 24, 3), after: version('b', 24, 5) }
  const group = changes(preview)
  const page = mount(<ChangePlayer preview={preview} group={group} />)
  const range = () => {
    const slider = page.tagged('input').find((input) => input['aria-label'] === '预览播放头')!
    return [Number(slider.min), Number(slider.max)]
  }
  expect(page.text()).toContain('1 / 2')
  expect(range()).toEqual([72, 192])
  await page.click('下一处改动')
  expect(page.valueOf('预览播放头')).toBe('288')
  expect(range()).toEqual([240, 312])
  await page.click('循环改动')
  expect(range()).toEqual([0, 312])
  await page.type('预览播放头', '4')
  await page.click('循环改动')
  expect(page.valueOf('预览播放头')).toBe('240')
  await page.click('上一处改动')
  expect(page.valueOf('预览播放头')).toBe('120')
})

it('locates the accepted mix on the actual shortened timeline when a separate timing change was rejected', () => {
  const clip = (id: string, frames: number) => ({ ...makePicture(24), id, frames })
  const before = { ...emptyCut('cut', '初剪'), clips: [clip('start', 120), clip('voice', 24)] }
  const after = {
    ...before,
    clips: [
      { ...before.clips[0]!, frames: 240 },
      { ...before.clips[1]!, volume: 0.5 },
    ],
  }
  const group = cutChanges(before, after).find((group) => group.marks[0]!.item === 'voice')!
  const preview = { before, after: chooseCut(before, after, [group.id]) }
  const page = mount(<ChangePlayer preview={preview} group={group} />)
  expect(page.valueOf('预览播放头')).toBe('120')
})

it('does not leave a removed voice playing on an empty timeline or start it automatically on return', async () => {
  const preview = { before: version('a', 24, 0), after: emptyCut('cut', '初剪') }
  const group = changes(preview)
  const page = mount(<ChangePlayer preview={preview} group={group} initialSide="before" />)
  await page.click('播放预览')
  expect(page.tagged('audio')).toHaveLength(1)
  await page.click('对比改后')
  expect(page.text()).toContain('此版本的时间线为空')
  expect(page.tagged('audio')).toEqual([])
  await page.click('对比原版')
  expect(page.said()).toContain('播放预览')
  expect(page.tagged('audio')).toHaveLength(1)
})
