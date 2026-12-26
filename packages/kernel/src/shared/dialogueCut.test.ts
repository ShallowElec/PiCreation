import { expect, it } from 'vitest'
import { pictureClip } from './assemble'
import { applyDialogue, dialogueCues } from './dialogueCut'
import { editCut } from './editCut'
import { defaultRecipe, NOTHING_OFFERED, type Result } from './image'
import { studioFile } from './studioFiles'
import { parseSubtitles } from './subtitleImport'
import { cutSchema, emptyCut, playedCut, type Cut } from './timeline'

const base = defaultRecipe({ model: '', width: 640, height: 360, count: 1, tier: '' }, NOTHING_OFFERED)
const cut: Cut = { ...emptyCut('film'), fps: 25, clips: [pictureClip('dialogue-1', 25)] }
const words = [
  { text: '灯', start: 0.4, end: 0.62 },
  { text: '亮了。', start: 0.62, end: 0.8 },
  { text: 'Come', start: 1.12, end: 1.5 },
  { text: 'here!', start: 1.5, end: 2.04 },
]
const audio = { kind: 'audio' as const, asset: 'b'.repeat(64) + '.wav', width: 1024, height: 256, duration: 3 }
const video = { kind: 'video' as const, asset: 'a'.repeat(64) + '.mp4', width: 640, height: 360, duration: 3, fps: 29.97 }
const aligned = (source = false): Result => ({
  ...audio,
  made: {
    recipe: {
      ...base,
      creation: {
        studio: {
          media: [source ? video : { ...audio, asset: 'c'.repeat(64) + '.mp3' }],
          spec: { kind: 'align', transcript: '灯亮了。Come here!', language: 'zh' },
        },
      },
    },
    inputs: [],
  },
  studioData: { words },
})

it('keeps the selected frames of the original movie and moves the new subtitles with them on a later timeline edit', () => {
  const after = applyDialogue(cut, aligned(true), 'both', 1, 3)
  const played = playedCut(cutSchema.parse(after))
  expect(played.clips[1]).toMatchObject({ start: 75, inFrame: 16, frames: 35, source: { asset: video.asset, fps: 29.97 } })
  expect(played.sounds).toEqual([])
  expect(played.captions).toMatchObject([
    { start: 75, frames: 4, text: '亮了。' },
    { start: 87, frames: 23, text: 'Come here!' },
  ])
  const moved = editCut(after, { type: 'moveClip', clip: played.clips[1]!.id, to: 0 })
  expect(playedCut(moved).captions.map((c) => c.start)).toEqual([0, 12])
})

it('cuts the extracted recording on the cut clock and links only its selected words to the new sound', () => {
  const result = applyDialogue(cut, aligned(), 'both', 2, 3, 11)
  const { sounds, captions } = playedCut(result)
  expect(sounds).toMatchObject([{ inFrame: 28, frames: 23, start: 11, source: { asset: audio.asset }, transcript: 'Come here!' }])
  expect(captions).toMatchObject([{ start: 11, frames: 23, text: 'Come here!', soundId: sounds[0]!.id }])
  expect(playedCut(editCut(result, { type: 'moveSound', sound: sounds[0]!.id, start: 36 })).captions[0]?.start).toBe(36)
})

it('preserves source time on caption import and never changes the sound or picture', () => {
  const next = playedCut(applyDialogue(cut, aligned(true), 'captions', 0, 3))
  expect(next.captions).toMatchObject([
    { start: 10, frames: 10, text: '灯亮了。' },
    { start: 28, frames: 23, text: 'Come here!' },
  ])
  expect(next.sounds).toEqual([])
  expect(next.clips).toEqual(playedCut(cut).clips)
})

it('exports corrected timing to SRT without reducing it to the cut frame rate or silently exporting guesses', () => {
  const review = [{ ...words[0]!, start: 0.413, uncertain: true }, ...words.slice(1)]
  expect(() => studioFile({ words: review }, 'srt')).toThrow(/校对/u)
  const checked = review.with(0, { ...review[0]!, uncertain: false })
  expect(parseSubtitles(studioFile({ words: checked }, 'srt').text).cues).toEqual([
    { text: '灯亮了。', start: 0.413, end: 0.8 },
    { text: 'Come here!', start: 1.12, end: 2.04 },
  ])
})

it('splits speech at a long pause even without punctuation', () => {
  expect(dialogueCues([{ start: 0, end: 0.2, text: 'Listen' }, ...words.slice(2)]).map((cue) => cue.text)).toEqual(['Listen', 'Come here!'])
})

it.each([{ uncertain: true }, { end: 0.1 }, { end: 0.81 }, { start: Number.NaN }, { start: -1 }])(
  'does not cut through an unverified or invalid mark %o',
  (bad) => {
    const result = { ...aligned(true), studioData: { words: words.map((word, i) => (i === 0 ? { ...word, ...bad } : word)) } }
    expect(() => applyDialogue(cut, result, 'both', 0, 2)).toThrow(/校对/u)
  },
)

it.each(['picture', 'dialogue', 'captions'] as const)('does not partially apply a cut when %s is locked', (track) => {
  const before = { ...cut, locked: [track] }
  expect(() => applyDialogue(before, aligned(track === 'picture'), 'both', 1, 3)).toThrow(/锁定/u)
  expect([before.clips.length, before.sounds, before.captions]).toEqual([1, [], []])
})

it('refuses a caption that the timeline would truncate', () => {
  expect(() => applyDialogue(cut, aligned(), 'both', 2, 3, 60)).toThrow(/字幕超出画面/u)
})
