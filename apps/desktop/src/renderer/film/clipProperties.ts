import { nextTimelineId } from '@picreation/kernel/shared/editCut'
import {
  laidOut,
  type Caption,
  type Cut,
  type DrawnSound,
  type PlayedCaption,
  type PlayedClip,
  type Track,
} from '@picreation/kernel/shared/timeline'

export type SelectedTimelineItem =
  { kind: 'clip'; item: PlayedClip } | { kind: 'sound'; item: DrawnSound } | { kind: 'caption'; item: PlayedCaption }

/** An item as the timeline shows it. */
export function selectedTimelineItem(cut: Cut, id: string): SelectedTimelineItem | undefined {
  const { clips, sounds, captions } = laidOut(cut)
  const clip = clips.get(id)
  if (clip) return { kind: 'clip', item: clip }
  const sound = sounds.get(id)?.drawn
  if (sound) return { kind: 'sound', item: sound }
  const caption = captions.get(id)?.drawn
  return caption ? { kind: 'caption', item: caption } : undefined
}

/** What a person calls a sound. A clip's own has no file while the clip shows a still. */
export const soundName = (sound: DrawnSound) => sound.source?.name ?? '原声'

export function tracksLocked(cut: Cut, tracks: readonly Track[]): boolean {
  return tracks.some((track) => cut.locked.includes(track))
}

export function markCaptionsForReview(cut: Cut, soundId: string): Cut {
  return {
    ...cut,
    captions: cut.captions.map((caption) => (caption.soundId === soundId ? { ...caption, review: true } : caption)),
  }
}

export function splitCaption(cut: Cut, id: string, at: number): Cut | undefined {
  const laid = laidOut(cut).captions.get(id)
  if (!laid) return undefined
  // Split is what is shown of it. One that is left out keeps its place.
  const { lead: _lead, trail: _trail, ...caption }: Caption = laid.played ?? laid.item
  if (!Number.isSafeInteger(at) || at <= 0 || at >= caption.text.length || caption.frames < 2) return undefined
  const before = caption.text.slice(0, at)
  const after = caption.text.slice(at)
  if (!before.trim() || !after.trim()) return undefined
  const leftFrames = Math.max(1, Math.min(caption.frames - 1, Math.round((caption.frames * at) / caption.text.length)))
  const next: Caption = {
    ...caption,
    id: nextTimelineId(cut, `caption-${caption.id}`),
    start: typeof caption.start === 'number' ? caption.start + leftFrames : [caption.start[0], caption.start[1] + leftFrames],
    frames: caption.frames - leftFrames,
    text: after,
    review: true,
  }
  return {
    ...cut,
    captions: cut.captions.flatMap((item) =>
      item.id === id ? [{ ...caption, text: before, frames: leftFrames, review: true }, next] : item,
    ),
  }
}
