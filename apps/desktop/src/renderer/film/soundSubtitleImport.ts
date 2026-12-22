import { nextTimelineId } from '@picreation/kernel/shared/editCut'
import { laidOut, pictureLength, type Cut, type DrawnSound, type PlayedCaption } from '@picreation/kernel/shared/timeline'
import { parseSubtitles, placeCues } from './subtitleImport'

export interface PreparedSoundCaptionImport {
  format: 'srt' | 'vtt'
  captions: PlayedCaption[]
  rounded: number
  skipped: number
  outside: number
  duplicates: number
  cutId: string
  soundId: string
  fps: number
  pictureFrames: number
  soundSignature: string
  captionSignature: string
}

const soundSignature = (sound: DrawnSound) => JSON.stringify(sound)
const captionSignature = (cut: Cut) => JSON.stringify(cut.captions)

const captionsOf = (cut: Cut) => [...laidOut(cut).captions.values()].map(({ drawn }) => drawn)

const sameCaption = (left: PlayedCaption, right: PlayedCaption) =>
  left.soundId === right.soundId && left.start === right.start && left.frames === right.frames && left.text === right.text

/** Maps source-relative subtitle clocks through one trimmed audio clip without overwriting its existing captions. */
export function prepareSoundCaptionImport(cut: Cut, sound: DrawnSound, value: string): PreparedSoundCaptionImport {
  return prepareSoundCaptionImportFromCues(cut, sound, parseSubtitles(value), 0)
}

/**
 * Converts a transcription whose clock starts at the selected sound fragment back to its source clock before mapping
 * it onto the timeline. The recognizer never gets to choose a timeline position.
 */
export function prepareSoundCaptionTranscription(cut: Cut, sound: DrawnSound, value: string): PreparedSoundCaptionImport {
  return prepareSoundCaptionImportFromCues(cut, sound, parseSubtitles(value), sound.inFrame)
}

function prepareSoundCaptionImportFromCues(
  cut: Cut,
  sound: DrawnSound,
  parsed: ReturnType<typeof parseSubtitles>,
  sourceStart: number,
): PreparedSoundCaptionImport {
  if (cut.locked.includes('captions')) throw new Error('字幕轨已锁定')
  const pictureFrames = pictureLength(cut)
  if (!pictureFrames) throw new Error('请先添加画面')
  /** The frame of the sound at which it plays `seconds` of the cues' clock. */
  const frameAt = (seconds: number) => (sourceStart + seconds * cut.fps - sound.inFrame) / sound.speed
  const { placed, rounded } = placeCues(parsed.cues, frameAt, Math.min(sound.frames, pictureFrames - sound.start))
  const present = captionsOf(cut)
  const captions: PlayedCaption[] = []
  for (const cue of placed) {
    const caption: PlayedCaption = {
      ...cue,
      id: nextTimelineId({ ...cut, captions: [...cut.captions, ...captions] }, `subtitle-${sound.id}`),
      start: sound.start + cue.start,
      soundId: sound.id,
      review: true,
    }
    if (!present.some((existing) => sameCaption(existing, caption))) captions.push(caption)
  }
  return {
    format: parsed.format,
    captions,
    rounded,
    skipped: parsed.skipped,
    outside: parsed.cues.length - placed.length,
    duplicates: placed.length - captions.length,
    cutId: cut.id,
    soundId: sound.id,
    fps: cut.fps,
    pictureFrames,
    soundSignature: soundSignature(sound),
    captionSignature: captionSignature(cut),
  }
}

export function isSoundCaptionImportCurrent(cut: Cut, sound: DrawnSound, prepared: PreparedSoundCaptionImport): boolean {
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
export function applySoundCaptionImport(cut: Cut, sound: DrawnSound, prepared: PreparedSoundCaptionImport): Cut {
  if (!isSoundCaptionImportCurrent(cut, sound, prepared)) throw new Error('字幕预览已失效，请重新导入')
  const present = captionsOf(cut)
  const captions: PlayedCaption[] = []
  for (const caption of prepared.captions) {
    if (present.some((existing) => sameCaption(existing, caption))) continue
    captions.push({ ...caption, id: nextTimelineId({ ...cut, captions: [...cut.captions, ...captions] }, `subtitle-${sound.id}`) })
  }
  return captions.length ? { ...cut, captions: [...cut.captions, ...captions] } : cut
}
