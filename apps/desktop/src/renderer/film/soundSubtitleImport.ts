import type { Caption, Cut, SoundClip } from '@picreation/kernel/shared/timeline'
import { pictureLength } from '@picreation/kernel/shared/timeline'
import { nextTimelineId } from './clipProperties'
import { parseSubtitles } from './subtitleImport'

export interface PreparedSoundCaptionImport {
  format: 'srt' | 'vtt'
  captions: Caption[]
  rounded: number
  outside: number
  duplicates: number
  cutId: string
  soundId: string
  fps: number
  pictureFrames: number
  soundSignature: string
  captionSignature: string
}

const soundSignature = (sound: SoundClip) => JSON.stringify(sound)
const captionSignature = (cut: Cut) => JSON.stringify(cut.captions)

const sameCaption = (left: Caption, right: Caption) =>
  left.soundId === right.soundId && left.start === right.start && left.frames === right.frames && left.text === right.text

/** Maps source-relative subtitle clocks through one trimmed audio clip without overwriting its existing captions. */
export function prepareSoundCaptionImport(cut: Cut, sound: SoundClip, value: string): PreparedSoundCaptionImport {
  return prepareSoundCaptionImportFromCues(cut, sound, parseSubtitles(value), 0)
}

/**
 * Converts a transcription whose clock starts at the selected sound fragment back to its source clock before mapping
 * it onto the timeline. The recognizer never gets to choose a timeline position.
 */
export function prepareSoundCaptionTranscription(cut: Cut, sound: SoundClip, value: string): PreparedSoundCaptionImport {
  return prepareSoundCaptionImportFromCues(cut, sound, parseSubtitles(value), sound.inFrame)
}

function prepareSoundCaptionImportFromCues(
  cut: Cut,
  sound: SoundClip,
  parsed: ReturnType<typeof parseSubtitles>,
  sourceStart: number,
): PreparedSoundCaptionImport {
  if (cut.locked.includes('captions')) throw new Error('字幕轨已锁定')
  const pictureFrames = pictureLength(cut)
  if (!pictureFrames) throw new Error('请先添加画面')
  const captions: Caption[] = []
  let rounded = 0
  let outside = 0
  let duplicates = 0
  /** The frame of the sound at which it plays `seconds` of the cues' clock. */
  const frameAt = (seconds: number) => (sourceStart + seconds * cut.fps - sound.inFrame) / (sound.speed ?? 1)
  for (const cue of parsed.cues) {
    const exactStart = frameAt(cue.start)
    const exactEnd = frameAt(cue.end)
    const start = Math.round(exactStart)
    const end = Math.round(exactEnd)
    if (start !== exactStart || end !== exactEnd) rounded++
    if (end <= start || start < 0 || end > sound.frames) {
      outside++
      continue
    }
    const caption: Caption = {
      id: nextTimelineId({ ...cut, captions: [...cut.captions, ...captions] }, `subtitle-${sound.id}`),
      start: sound.start + start,
      frames: end - start,
      text: cue.text,
      soundId: sound.id,
      review: true,
    }
    if (caption.start < 0 || caption.start + caption.frames > pictureFrames) {
      outside++
      continue
    }
    if (cut.captions.some((existing) => sameCaption(existing, caption))) {
      duplicates++
      continue
    }
    captions.push(caption)
  }
  return {
    format: parsed.format,
    captions,
    rounded,
    outside,
    duplicates,
    cutId: cut.id,
    soundId: sound.id,
    fps: cut.fps,
    pictureFrames,
    soundSignature: soundSignature(sound),
    captionSignature: captionSignature(cut),
  }
}

export function isSoundCaptionImportCurrent(cut: Cut, sound: SoundClip, prepared: PreparedSoundCaptionImport): boolean {
  return (
    !cut.locked.includes('captions') &&
    cut.id === prepared.cutId &&
    sound.id === prepared.soundId &&
    cut.fps === prepared.fps &&
    pictureLength(cut) === prepared.pictureFrames &&
    soundSignature(sound) === prepared.soundSignature &&
    captionSignature(cut) === prepared.captionSignature
  )
}

/** Adds only the confirmed source-mapped cues in one cut update. */
export function applySoundCaptionImport(cut: Cut, sound: SoundClip, prepared: PreparedSoundCaptionImport): Cut {
  if (!isSoundCaptionImportCurrent(cut, sound, prepared)) throw new Error('字幕预览已失效，请重新导入')
  const captions: Caption[] = []
  for (const caption of prepared.captions) {
    if (cut.captions.some((existing) => sameCaption(existing, caption))) continue
    captions.push({ ...caption, id: nextTimelineId({ ...cut, captions: [...cut.captions, ...captions] }, `subtitle-${sound.id}`) })
  }
  return captions.length ? { ...cut, captions: [...cut.captions, ...captions] } : cut
}
