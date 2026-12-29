import { nextTimelineId, type EditAction } from './editCut'
import { sliceCaption } from './filmClocks'
import { sourceStart, untravel } from './retime'
import {
  firstTransition,
  framesLeft,
  laidOut,
  playedCut,
  sourceEnd,
  type Caption,
  type Cut,
  type DrawnSound,
  type FilmClip,
  type Overlay,
  type PlayedCaption,
  type PlayedClip,
  type SoundClip,
  type SourceWindow,
  type Track,
} from './timeline'

export type SelectedTimelineItem =
  | { kind: 'clip'; item: PlayedClip | Overlay; raw: FilmClip }
  | { kind: 'sound'; item: DrawnSound; raw: SoundClip; start: number }
  | { kind: 'caption'; item: PlayedCaption }

/** An item as the timeline shows it. */
export function selectedTimelineItem(cut: Cut, id: string): SelectedTimelineItem | undefined {
  const overlay = cut.overlays?.find((item) => item.id === id)
  if (overlay) return { kind: 'clip', item: overlay, raw: overlay }
  const { clips, sounds, captions } = laidOut(cut)
  const clip = clips.get(id)
  // The editor needs the original curves as well as the visible span, even when a sound's beginning was cut off.
  if (clip) return { kind: 'clip', item: clip, raw: cut.clips.find((item) => item.id === id)! }
  const sound = sounds.get(id)
  if (sound) return { kind: 'sound', item: sound.drawn, raw: sound.item, start: sound.start }
  const caption = captions.get(id)?.drawn
  return caption ? { kind: 'caption', item: caption } : undefined
}

/** What a person calls a sound. A clip's own has no file while the clip shows a still. */
export const soundName = (sound: DrawnSound) => sound.source?.name ?? '原声'

export function tracksLocked(cut: Cut, tracks: readonly Track[]): boolean {
  return tracks.some((track) => cut.locked.includes(track))
}

export function withTrack(cut: Cut, track: Track, field: 'locked' | 'muted' | 'solo' | 'sync', on: boolean): Cut {
  const values = cut[field]
  if (on === values.includes(track)) return cut
  return { ...cut, [field]: on ? [...values, track] : values.filter((value) => value !== track) }
}

export function patched<T extends object>(item: T, patch: Partial<T>): T {
  const next = { ...item, ...patch }
  for (const field in patch) if (patch[field] === undefined) delete next[field]
  return next
}

export function withClipProperties(cut: Cut, id: string, patch: Partial<FilmClip> & { lane?: number }): Cut {
  if (cut.overlays?.some((clip) => clip.id === id)) {
    const overlays = cut.overlays.map((item) => (item.id === id ? patched(item, patch) : item))
    if (patch.lane !== undefined) overlays.sort((a, b) => a.lane - b.lane)
    return { ...cut, overlays }
  }
  return { ...cut, clips: cut.clips.map((item) => (item.id === id ? patched(item, patch) : item)) }
}

export function withSoundProperties(cut: Cut, id: string, patch: Partial<SoundClip>): Cut {
  const sounds = cut.sounds.map((item) => (item.id === id ? patched(item, patch) : item))
  const next = { ...cut, sounds }
  return patch.transcript !== undefined && patch.transcript !== (cut.sounds.find((s) => s.id === id)?.transcript ?? '')
    ? markCaptionsForReview(next, id)
    : next
}

export function fadeProblem(frames: number, { fadeIn, fadeOut }: Pick<Partial<SoundClip>, 'fadeIn' | 'fadeOut'>): string | undefined {
  if (fadeIn !== undefined && (fadeIn < 0 || fadeIn > frames)) return '淡入不能超过片段时长'
  if (fadeOut !== undefined && (fadeOut < 0 || fadeOut > frames)) return '淡出不能超过片段时长'
}

export function beforeClip(cut: Cut, id: string): FilmClip | undefined {
  for (let i = cut.clips.findIndex((clip) => clip.id === id) - 1; i >= 0; i--) {
    if (!cut.clips[i]!.excluded) return cut.clips[i]
  }
}

export function transitionTo(clip: FilmClip, before: FilmClip | undefined, fps: number, next: FilmClip['transition'], frames?: number) {
  const keeps = clip.transitionFrames && clip.transition !== 'cut' && next !== 'cut'
  const length = frames ?? (keeps ? clip.transitionFrames : firstTransition(next, clip, fps, before))
  const transitionFrames = next === 'cut' ? 0 : length
  return { transition: transitionFrames ? next : ('cut' as const), transitionFrames }
}

/** How many frames of the cut `frames` of a file last: at least one, so that no arrow of a field is without effect. */
const lasting = (frames: number, speed: number) => Math.sign(frames) * Math.ceil(Math.abs(frames) / speed - 1e-6)
/** How long `item` is when it begins at the frame `start` of its file, as near to it as whole frames of the cut come. */
export const lengthFrom = (item: SourceWindow & { speed: number }, start: number, fps: number) => {
  const first = Math.ceil((item.inFrame + 1) / item.speed - 1e-6) - 1
  const longest = Math.min(item.frames + first, framesLeft({ ...item, inFrame: 0 }, fps))
  return Math.min(item.frames - lasting(start - item.inFrame, item.speed), longest)
}
/** The same when it ends at the frame `end` of its file. */
export const lengthTo = (item: SourceWindow & { speed: number }, end: number, fps: number) => {
  const delta = end - Math.floor(sourceEnd(item) + 1e-6)
  let frames = item.frames
  if (delta && item.retime?.curve) {
    // Invert the entire interval, then round in the direction of the edit as for a uniform speed.
    const local = untravel(item, end - sourceStart(item))
    frames = delta > 0 ? Math.ceil(local - 1e-6) : Math.max(1, Math.floor(local + 1e-6))
  } else frames += lasting(delta, item.speed)
  const inFile = end <= framesLeft({ source: item.source, inFrame: 0 }, fps)
  return inFile ? Math.min(frames, framesLeft(item, fps)) : frames
}

/** A copy on the next free stretch of the same track, not tied to the picture or the captions. */
export function duplicateSound(cut: Cut, sound: DrawnSound): EditAction | undefined {
  const { source, group: _, ...copy } = sound
  if (!source) return
  const track = playedCut(cut)
    .sounds.filter((s) => s.track === sound.track && s.lane === sound.lane)
    .sort((a, b) => a.start - b.start)
  let start = sound.start + sound.frames
  for (const item of track) {
    if (item.start >= start + sound.frames) break
    start = Math.max(start, item.start + item.frames)
  }
  return { type: 'addSound', sound: { ...copy, source, id: nextTimelineId(cut, 'audio'), start } }
}

export function transcriptCaption(cut: Cut, sound: DrawnSound): EditAction | undefined {
  if (!sound.transcript?.trim()) return
  return {
    type: 'addCaption',
    caption: {
      id: nextTimelineId(cut, `caption-${sound.id}`),
      start: sound.start,
      frames: sound.frames,
      text: sound.transcript,
      soundId: sound.id,
      review: true,
    },
  }
}

export const reviewCaption = (cut: Cut, id: string): Cut => ({
  ...cut,
  captions: cut.captions.map((caption) => (caption.id === id ? { ...caption, review: true } : caption)),
})

export const withoutCaption = (cut: Cut, id: string): Cut => ({
  ...cut,
  captions: cut.captions.filter((caption) => caption.id !== id),
})

export function markCaptionsForReview(cut: Cut, soundId: string): Cut {
  return {
    ...cut,
    captions: cut.captions.map((caption) => (caption.soundId === soundId ? { ...caption, review: true } : caption)),
  }
}

const letters = new Intl.Segmenter('zh', { granularity: 'grapheme' })

export function splitCaption(cut: Cut, id: string, at: number): Cut | undefined {
  const laid = laidOut(cut).captions.get(id)
  if (!laid) return undefined
  // Split is what is shown of it. One that is left out keeps its place.
  const caption = laid.drawn
  if (!Number.isSafeInteger(at) || at <= 0 || at >= caption.text.length || caption.frames < 2) return undefined
  if (letters.segment(caption.text).containing(at)?.index !== at) return undefined
  const before = caption.text.slice(0, at)
  const after = caption.text.slice(at)
  if (!before.trim() || !after.trim()) return undefined
  const word = caption.timings?.find((word) => word.to > at)
  const boundary = word
    ? word.start + (Math.max(0, at - word.from) * (word.end - word.start)) / (word.to - word.from)
    : (caption.timings?.at(-1)?.end ?? (caption.frames * at) / caption.text.length)
  const leftFrames = Math.max(1, Math.min(caption.frames - 1, Math.round(boundary)))
  const piece = (id: string, text: string, index: number, skip: number, frames: number): Caption => {
    const keys = sliceCaption(caption, skip, frames)
    if (keys.timings)
      keys.timings = keys.timings.flatMap((word) => {
        const from = Math.max(0, word.from - index)
        const to = Math.min(text.length, word.to - index)
        return from < to ? { ...word, from, to } : []
      })
    const anchor = laid.item.start
    const start: Caption['start'] =
      !laid.played && typeof anchor !== 'number'
        ? [anchor[0], anchor[1] + laid.offset - (laid.item.lead ?? 0) + skip]
        : caption.start + skip
    return { ...caption, ...keys, id, start, frames, text, review: true }
  }
  const left = piece(caption.id, before, 0, 0, leftFrames)
  const right = piece(nextTimelineId(cut, `caption-${caption.id}`), after, at, leftFrames, caption.frames - leftFrames)
  return { ...cut, captions: cut.captions.flatMap((item) => (item.id === id ? [left, right] : item)) }
}
