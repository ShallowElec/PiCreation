import { expect, it } from 'vitest'
import type { Cut } from '@picreation/kernel/shared/timeline'
import { markCaptionsForReview, selectedTimelineItem, splitCaption, tracksLocked } from '@picreation/kernel/shared/clipProperties'

const cut: Cut = {
  id: 'cut',
  name: '初剪',
  fps: 24,
  width: 1920,
  height: 1080,
  clips: [
    { id: 'picture', name: '防波堤', inFrame: 0, frames: 48, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 },
  ],
  sounds: [],
  captions: [{ id: 'caption', start: 12, frames: 24, text: '潮水正在退去。', soundId: 'voice' }],
  locked: [],
  muted: [],
  solo: [],
  sync: [],
}

it('identifies one selected timeline item and exact locked tracks', () => {
  expect(selectedTimelineItem(cut, 'picture')).toMatchObject({ kind: 'clip', item: { id: 'picture' } })
  expect(selectedTimelineItem(cut, 'missing')).toBeUndefined()
  expect(tracksLocked({ ...cut, locked: ['captions'] }, ['picture'])).toBe(false)
  expect(tracksLocked({ ...cut, locked: ['captions'] }, ['captions'])).toBe(true)
})

it('marks linked captions for review without overwriting revised text', () => {
  const result = markCaptionsForReview(cut, 'voice')
  expect(result.captions).toEqual([expect.objectContaining({ text: '潮水正在退去。', review: true })])
})

it('splits a caption without dropping text or changing its total time', () => {
  const caption = cut.captions[0]!
  const result = splitCaption(cut, 'caption', 3)
  expect(result?.captions).toEqual([
    expect.objectContaining({ id: 'caption', text: '潮水正', start: 12, review: true }),
    expect.objectContaining({ text: '在退去。', soundId: 'voice', review: true }),
  ])
  expect(result?.captions.map((item) => item.text).join('')).toBe(caption.text)
  expect(result?.captions.reduce((sum, item) => sum + item.frames, 0)).toBe(caption.frames)
})

it('uses aligned words at the caret, rebases UTF-16 offsets and follows the same tracked point', () => {
  const cue = {
    ...cut.captions[0]!,
    text: '𠮷来了',
    frames: 11,
    positions: [
      { frame: 0, x: 0, y: 1 },
      { frame: 10, x: 1, y: 0 },
    ],
    timings: [
      { from: 0, to: 2, start: 0, end: 4 },
      { from: 2, to: 4, start: 7, end: 11 },
    ],
  }
  const source = { ...cut, captions: [cue] }
  expect(splitCaption(source, 'caption', 1)).toBeUndefined()
  const split = splitCaption(source, 'caption', 2)!
  expect(split.captions).toMatchObject([
    { text: '𠮷', start: 12, frames: 7, timings: [cue.timings[0]] },
    { text: '来了', start: 19, frames: 4, timings: [{ from: 0, to: 2, start: 0, end: 4 }] },
  ])
  expect(split.captions[0]!.positions!.at(-1)!.x).toBeCloseTo(0.6)
  expect(split.captions[1]!.positions![0]!.x).toBeCloseTo(0.7)
})

it('rejects a split at a boundary or when a caption cannot have two frames', () => {
  expect(splitCaption(cut, 'caption', 0)).toBeUndefined()
  expect(splitCaption({ ...cut, captions: [{ ...cut.captions[0]!, frames: 1 }] }, 'caption', 3)).toBeUndefined()
})
