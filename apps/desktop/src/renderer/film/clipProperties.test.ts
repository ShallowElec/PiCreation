import { expect, it } from 'vitest'
import type { Caption, Cut } from '@picreation/kernel/shared/timeline'
import { markCaptionsForReview, nextTimelineId, selectedTimelineItem, sourceEnd, splitCaption, tracksLocked } from './clipProperties'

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

it('creates unique ids and calculates source endpoints in source frames', () => {
  expect(nextTimelineId(cut, 'caption-caption')).toBe('caption-caption-1')
  expect(sourceEnd(10, 7, 1.5)).toBe(21)
})

it('marks linked captions for review without overwriting revised text', () => {
  const result = markCaptionsForReview(cut, 'voice')
  expect(result.captions).toEqual([expect.objectContaining({ text: '潮水正在退去。', review: true })])
})

it('splits a caption without dropping text or changing its total time', () => {
  const caption = cut.captions[0] as Caption
  const result = splitCaption(cut, caption, 3)
  expect(result?.captions).toEqual([
    expect.objectContaining({ id: 'caption', text: '潮水正', start: 12, review: true }),
    expect.objectContaining({ text: '在退去。', soundId: 'voice', review: true }),
  ])
  expect(result?.captions.map((item) => item.text).join('')).toBe(caption.text)
  expect(result?.captions.reduce((sum, item) => sum + item.frames, 0)).toBe(caption.frames)
})

it('rejects a split at a boundary or when a caption cannot have two frames', () => {
  const caption = cut.captions[0] as Caption
  expect(splitCaption(cut, caption, 0)).toBeUndefined()
  expect(splitCaption({ ...cut, captions: [{ ...caption, frames: 1 }] }, { ...caption, frames: 1 }, 3)).toBeUndefined()
})
