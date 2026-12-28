import { timelineIds } from './editCut'
import { laidOut, pictureLength, type Cut, type DrawnSound, type PlayedCaption } from './timeline'
import { parseSubtitles, placeCues } from './subtitleImport'
import { sourceStart, travel, untravel } from './retime'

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
  return prepareSoundCaptionImportFromCues(cut, sound, parseSubtitles(value), false)
}

/** A transcription's clock already starts at the first sample of the selected fragment. */
export function prepareSoundCaptionTranscription(cut: Cut, sound: DrawnSound, value: string): PreparedSoundCaptionImport {
  return prepareSoundCaptionImportFromCues(cut, sound, parseSubtitles(value), true)
}

function prepareSoundCaptionImportFromCues(
  cut: Cut,
  sound: DrawnSound,
  parsed: ReturnType<typeof parseSubtitles>,
  trim: boolean,
): PreparedSoundCaptionImport {
  if (cut.locked.includes('captions')) throw new Error('字幕轨已锁定')
  const pictureFrames = pictureLength(cut)
  if (!pictureFrames) throw new Error('请先添加画面')
  if (sound.retime?.freeze) throw new Error('定格画面没有可用的声音')
  const offset = trim ? 0 : sourceStart(sound)
  const reverse = sound.retime?.reverse
  const end = reverse ? travel(sound, sound.frames) : 0
  const frameAt = (seconds: number) => {
    const delta = seconds * cut.fps - offset
    return untravel(sound, reverse ? end - delta : delta)
  }
  const cues = reverse ? parsed.cues.map(({ start, end, text }) => ({ start: end, end: start, text })).reverse() : parsed.cues
  const { placed, rounded } = placeCues(cues, frameAt, Math.min(sound.frames, pictureFrames - sound.start))
  const present = captionsOf(cut)
  const captions: PlayedCaption[] = []
  const nextId = timelineIds(cut, `subtitle-${sound.id}`)
  for (const cue of placed) {
    const caption: PlayedCaption = {
      ...cue,
      id: nextId(),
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
  const nextId = timelineIds(cut, `subtitle-${sound.id}`)
  for (const caption of prepared.captions) {
    if (present.some((existing) => sameCaption(existing, caption))) continue
    captions.push({ ...caption, id: nextId() })
  }
  return captions.length ? { ...cut, captions: [...cut.captions, ...captions] } : cut
}
