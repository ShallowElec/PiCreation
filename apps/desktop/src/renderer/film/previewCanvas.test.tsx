import { expect, it, vi } from 'vitest'
import type { PlayedClip, PlayedCut } from '@picreation/kernel/shared/timeline'
import { neutralGrade } from '@picreation/kernel/shared/finish'
import { mount } from '../fakeDom'
import { MonitorPicture, MonitorPictures } from './MonitorPicture'
import { activeVisuals } from './playback'
import * as pixels from './previewPixels'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const clip: PlayedClip = {
  id: 'out',
  name: '海面',
  source: { kind: 'video', asset: `${'a'.repeat(64)}.mp4`, name: '海面', duration: 6 },
  start: 0,
  frames: 24,
  inFrame: 12,
  speed: 1,
  fit: 'cover',
  volume: 1,
  transition: 'cut',
  transitionFrames: 8,
}
const cut = (transition: PlayedClip['transition']): PlayedCut => ({
  id: 'cut',
  name: '对比',
  width: 64,
  height: 48,
  fps: 24,
  clips: [{ ...clip }, { ...clip, id: 'in', start: 24, transition }],
  muted: [],
  solo: [],
  sounds: [],
  captions: [],
})

it.each(['zoom', 'blur', 'flash'] as const)('weights both pictures for %s, not their audio or the independent overlay', (transition) => {
  const edit = cut(transition)
  edit.overlays = [{ ...clip, id: 'sign', source: clip.source!, lane: 1, start: 25, transition }]
  expect(activeVisuals(edit, 26)).toMatchObject([
    { clip: { id: 'out' }, opacity: 0.75, volume: 0, dissolving: true },
    { clip: { id: 'in' }, opacity: 0.25, volume: 1, dissolving: true, reveal: { type: transition, progress: 0.25 } },
    { clip: { id: 'sign' }, opacity: 0.125, dissolving: false, reveal: { type: transition, progress: 0.125 } },
  ])
  expect(activeVisuals(edit, 32).map(({ clip, reveal }) => [clip.id, reveal?.progress])).toEqual([
    ['in', undefined],
    ['sign', 0.875],
  ])
})

it('reveals a wipe over the full outgoing picture and treats a match as a hard cut', () => {
  expect(activeVisuals(cut('wipe'), 28)).toMatchObject([
    { clip: { id: 'out' }, opacity: 1 },
    { clip: { id: 'in' }, opacity: 1, reveal: { type: 'wipe', progress: 0.5 } },
  ])
  expect(activeVisuals(cut('match'), 24)).toMatchObject([{ clip: { id: 'in' }, opacity: 1 }])
  const first = cut('cut')
  first.clips[0]!.transition = 'flash'
  expect(activeVisuals(first, 0)[0]?.opacity).toBe(1)
})

it('keeps a single proxy decoder on reverse seeks through an adjustment, then follows the ramp in silent comparison', async () => {
  const edit = cut('cut')
  edit.clips[0]!.retime = { reverse: true }
  edit.adjustments = [
    { id: 'off', name: '停用', start: 0, frames: 24, effects: [{ type: 'flipX', disabled: true }] },
    { id: 'on', name: '颗粒', start: 5, frames: 4, effects: [{ type: 'grain', amount: 0.5 }] },
  ]
  const attach = vi.fn<(video: HTMLVideoElement | null) => void>()
  const report = vi.fn()
  const view = (frame: number, passive = false) => {
    const visual = activeVisuals(edit, frame)
    return (
      <MonitorPictures cut={edit} frame={frame} visual={visual}>
        <MonitorPicture
          cut={edit}
          frame={frame}
          layer={visual[0]!}
          playing
          passive={passive}
          mediaRef={attach}
          proxy="film-cache/video"
          report={report}
        />
      </MonitorPictures>
    )
  }
  const page = mount(view(4))
  const decoder = attach.mock.calls[0]![0]!
  expect(page.tagged('video').map((video) => video.src)).toEqual(['film-cache/video'])
  expect(page.tagged('canvas')).toEqual([])
  await page.fire(
    'loadedmetadata',
    'film-monitor-picture',
    {},
    { paused: true, readyState: 2, videoWidth: 64, videoHeight: 48, currentTime: 0 },
  )
  page.show(view(5))
  expect(page.styleOf('film-monitor-picture')?.visibility).toBe('hidden')
  await page.fire('seeked', 'film-monitor-picture', {}, { seeking: false })
  expect(decoder.currentTime).toBe(30 / 24)
  page.show(view(9))
  expect(page.tagged('canvas')).toEqual([])
  edit.clips[0] = {
    ...clip,
    retime: {
      curve: [
        { frame: 0, speed: 1 },
        { frame: 12, speed: 3 },
      ],
    },
  }
  page.show(view(6, true))
  expect(decoder.currentTime).toBe(21 / 24)
  expect(attach).toHaveBeenCalledTimes(1)
  await page.fire('error', 'film-monitor-picture', {}, { error: { message: 'decode' } })
  expect(report).toHaveBeenCalledWith('out', '海面', 'decode', 'film-cache/video')
})

const strip = (...values: number[]) => ({ data: new Uint8ClampedArray(values), width: values.length / 4, height: 1 })

it('processes overlapping adjustments in order on the black tail and drops each exactly at its out point', async () => {
  const edit = cut('cut')
  edit.clips = []
  edit.captions = [{ id: 'end', start: 0, frames: 24, text: '完' }]
  edit.adjustments = [
    { id: 'lift', name: '阴影', start: 5, frames: 3, effects: [{ type: 'tones', shadows: 1, highlights: 0 }] },
    { id: 'warm', name: '暖色', start: 6, frames: 4, effects: [{ type: 'lut', look: 'amber', amount: 1 }] },
  ]
  const view = (frame: number) => (
    <MonitorPictures cut={edit} frame={frame} visual={[]}>
      {null}
    </MonitorPictures>
  )
  const page = mount(view(5))
  let sample = strip(0, 0, 0, 255)
  const target = {
    fillRect: () => {
      sample = strip(0, 0, 0, 255)
    },
    getImageData: () => sample,
    putImageData: (image: typeof sample) => {
      sample = image
    },
  }
  await page.fire('resize', 'film-monitor-raster', {}, { getContext: () => target })
  page.show(view(6))
  expect([...sample.data]).toEqual([59, 48, 33, 255])
  page.show(view(8))
  expect([...sample.data]).toEqual([12, 4, 0, 255])
  page.show(view(10))
  expect(page.tagged('canvas')).toEqual([])
})

it('keys matching green, feathering only the near match without restoring an earlier cutout', () => {
  const sample = strip(0, 255, 0, 127, 22, 245, 48, 127, 0, 0, 255, 127, 255, 0, 0, 0)
  pixels.key(sample, { type: 'key', color: '#00ff00', similarity: 0.02, softness: 0.2 })
  expect(Array.from(sample.data.filter((_, i) => i % 4 === 3))).toEqual([0, 65, 127, 0])
})

it('grades the source before looking up tones and uses luminance for mono without changing alpha', () => {
  const sample = strip(32, 64, 96, 101)
  pixels.grade(sample, { ...neutralGrade, exposure: 1 })
  pixels.lookup(sample, { type: 'tones', shadows: 1, highlights: -1 })
  expect([...sample.data]).toEqual([116, 128, 140, 101])
  pixels.lookup(sample, { type: 'lut', look: 'mono', amount: 1 })
  expect([...sample.data]).toEqual([126, 126, 126, 101])
})

it('mirrors an edge while sharpening, instead of sampling a neighbouring row or the modified pixel', () => {
  const sample = strip(64, 64, 64, 32, 96, 96, 96, 64, 128, 128, 128, 96)
  pixels.sharpen(sample, 1, new Uint16Array(3 * sample.width * 4))
  expect([...sample.data]).toEqual([32, 32, 32, 32, 96, 96, 96, 64, 160, 160, 160, 96])
})

it('averages the last partial mosaic block without changing transparency', () => {
  const data = new Uint8ClampedArray(21 * 20 * 4)
  data.set([128, 96, 32, 100], 20 * 4)
  pixels.mosaic({ data, width: 21, height: 20 }, 1)
  expect([...data.slice(20 * 4, 21 * 4)]).toEqual([64, 48, 16, 100])
  expect([...data.slice(41 * 4, 42 * 4)]).toEqual([64, 48, 16, 0])
})

it('reproduces the same grain after seeking and keeps vignette darkest in the corners', () => {
  const draw = (frame: number) => {
    const image = { data: new Uint8ClampedArray(9 * 9 * 4).fill(128), width: 9, height: 9 }
    pixels.vignette(image, 1)
    pixels.grain(image, 0.25, frame)
    return image.data
  }
  const before = draw(4)
  expect(before[0]).toBeLessThan(before[40 * 4]!)
  expect(before[3]).toBe(128)
  expect(draw(5)).not.toEqual(before)
  expect(draw(4)).toEqual(before)
})
