import { expect, it } from 'vitest'
import { laidOut, type Cut, type PlayedSound } from '@picreation/kernel/shared/timeline'
import {
  applySoundCaptionImport,
  isSoundCaptionImportCurrent,
  prepareSoundCaptionImport,
  prepareSoundCaptionTranscription,
} from '@picreation/kernel/shared/soundSubtitleImport'

const sound: PlayedSound = {
  id: 'voice',
  start: 48,
  frames: 48,
  track: 'dialogue',
  source: { asset: `${'a'.repeat(64)}.wav`, kind: 'audio', duration: 8, name: '父亲录音' },
  inFrame: 72,
  speed: 1,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
}

const cut: Cut = {
  id: 'cut',
  name: '初剪',
  fps: 24,
  width: 1920,
  height: 1080,
  clips: [
    { id: 'picture', name: '防波堤', inFrame: 0, frames: 120, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 },
  ],
  sounds: [sound],
  captions: [{ id: 'manual', start: 50, frames: 12, text: '手改字幕', soundId: 'voice' }],
  locked: [],
  muted: [],
  solo: [],
  sync: [],
}

/** The sound as the timeline of `cut` shows it. */
const shown = (cut: Cut) => laidOut(cut).sounds.get('voice')!.drawn

it('maps source-clocked SRT cues into a trimmed sound without silently clipping out-of-range cues', () => {
  const prepared = prepareSoundCaptionImport(
    cut,
    sound,
    '1\n00:00:03,500 --> 00:00:04,000\n第一句\n\n2\n00:00:02,500 --> 00:00:03,500\n太早\n\n3\n00:00:05,000 --> 00:00:05,500\n太晚',
  )
  expect(prepared).toMatchObject({ format: 'srt', outside: 2, duplicates: 0 })
  expect(prepared.captions).toEqual([expect.objectContaining({ start: 60, frames: 12, text: '第一句', soundId: 'voice', review: true })])
})

it('places the source interval on the correct side of a reversed speed ramp', () => {
  const ramp = {
    ...sound,
    retime: {
      reverse: true,
      curve: [
        { frame: 0, speed: 0.5 },
        { frame: 24, speed: 1.5 },
      ],
    },
  }
  const prepared = prepareSoundCaptionImport(cut, ramp, '1\n00:00:04,500 --> 00:00:05,500\n第二句')
  expect(prepared.captions).toMatchObject([{ text: '第二句', start: 48, frames: 24 }])
})

it('maps fragment-relative transcription cues from zero through the selected source trim', () => {
  const prepared = prepareSoundCaptionTranscription(cut, sound, '1\n00:00:00,500 --> 00:00:01,000\n第一句')
  expect(prepared).toMatchObject({ format: 'srt', outside: 0, rounded: 0 })
  expect(prepared.captions).toEqual([expect.objectContaining({ start: 60, frames: 12, text: '第一句', soundId: 'voice' })])
})

it('ends a line with its sound, even when the dialogue continues after the main picture', () => {
  const text = '1\n00:00:01,500 --> 00:00:02,040\n第一句'
  expect(prepareSoundCaptionTranscription(cut, sound, text)).toMatchObject({ captions: [{ start: 84, frames: 12 }], outside: 0 })
  const late = { ...sound, start: 78, frames: 72 }
  expect(prepareSoundCaptionTranscription({ ...cut, sounds: [late] }, late, text)).toMatchObject({
    captions: [{ start: 114, frames: 13 }],
    outside: 0,
  })
})

it('puts the cues of a sound at another speed where it plays them', () => {
  // From 3 s into the file it plays 4 s in 2.
  const fast = { ...sound, speed: 2 }
  const value = { ...cut, sounds: [fast] }
  const at = [expect.objectContaining({ start: 60, frames: 12, text: '第一句' })]
  expect(prepareSoundCaptionImport(value, fast, '1\n00:00:04,000 --> 00:00:05,000\n第一句').captions).toEqual(at)
  expect(prepareSoundCaptionTranscription(value, fast, '1\n00:00:01,000 --> 00:00:02,000\n第一句').captions).toEqual(at)
})

it.each([
  { reverse: false, start: 60 },
  { reverse: true, start: 72 },
])('places file cues through a double-speed curve (reverse=$reverse)', ({ reverse, start }) => {
  const ramp = { ...sound, inFrame: 0, retime: { curve: [{ frame: 0, speed: 2 }], reverse } }
  const value = { ...cut, sounds: [ramp] }
  const file = prepareSoundCaptionImport(value, ramp, '1\n00:00:01,000 --> 00:00:02,000\n第一句')
  expect(file.captions).toMatchObject([{ start, frames: 12 }])
})

it('subtracts a fractional trim from file cues but not from fragment-relative transcription', () => {
  const slow = { ...sound, speed: 0.5, retime: { phase: 0.5 } }
  const value = { ...cut, sounds: [slow] }
  const file = prepareSoundCaptionImport(value, slow, '1\n00:00:03,500 --> 00:00:04,000\n第一句')
  const fragment = prepareSoundCaptionTranscription(value, slow, '1\n00:00:00,500 --> 00:00:01,000\n第一句')
  expect(file.captions).toMatchObject([{ start: 71, frames: 24 }])
  expect(fragment.captions).toMatchObject([{ start: 72, frames: 24 }])
})

it('preserves hand edits and makes a repeated import a no-op', () => {
  const text = '1\n00:00:03,000 --> 00:00:03,500\n新字幕'
  const first = prepareSoundCaptionImport(cut, sound, text)
  const applied = applySoundCaptionImport(cut, sound, first)
  expect(applied.captions).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'manual', text: '手改字幕' })]))
  const repeated = prepareSoundCaptionImport(applied, shown(applied), text)
  expect(repeated).toMatchObject({ captions: [], duplicates: 1 })
  expect(applySoundCaptionImport(applied, shown(applied), repeated)).toBe(applied)
})

it('refuses to apply a preview after the sound trim or caption list changes', () => {
  const prepared = prepareSoundCaptionImport(cut, sound, '1\n00:00:03,000 --> 00:00:03,500\n新字幕')
  const trimmed = { ...cut, sounds: [{ ...sound, frames: 36 }] }
  expect(isSoundCaptionImportCurrent(trimmed, shown(trimmed), prepared)).toBe(false)
  expect(() => applySoundCaptionImport(trimmed, shown(trimmed), prepared)).toThrow('字幕预览已失效')
})
