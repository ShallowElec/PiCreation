import type { Caption, Cut, FilmClip, SoundClip, Track } from '@picreation/kernel/shared/timeline'

export type SelectedTimelineItem =
  { kind: 'clip'; item: FilmClip } | { kind: 'sound'; item: SoundClip } | { kind: 'caption'; item: Caption }

export function selectedTimelineItem(cut: Cut, id: string): SelectedTimelineItem | undefined {
  const clip = cut.clips.find((item) => item.id === id)
  if (clip) return { kind: 'clip', item: clip }
  const sound = cut.sounds.find((item) => item.id === id)
  if (sound) return { kind: 'sound', item: sound }
  const caption = cut.captions.find((item) => item.id === id)
  return caption ? { kind: 'caption', item: caption } : undefined
}

export function tracksLocked(cut: Cut, tracks: readonly Track[]): boolean {
  return tracks.some((track) => cut.locked.includes(track))
}

export function nextTimelineId(cut: Cut, prefix: string): string {
  const ids = new Set([...cut.clips, ...cut.sounds, ...cut.captions].map((item) => item.id))
  for (let index = 1; ; index++) {
    const id = `${prefix}-${index}`
    if (!ids.has(id)) return id
  }
}

export function sourceEnd(inFrame: number, frames: number, speed: number): number {
  return inFrame + Math.ceil(frames * speed)
}

export function markCaptionsForReview(cut: Cut, soundId: string): Cut {
  return {
    ...cut,
    captions: cut.captions.map((caption) => (caption.soundId === soundId ? { ...caption, review: true } : caption)),
  }
}

export function splitCaption(cut: Cut, caption: Caption, at: number): Cut | undefined {
  if (!Number.isSafeInteger(at) || at <= 0 || at >= caption.text.length || caption.frames < 2) return undefined
  const before = caption.text.slice(0, at)
  const after = caption.text.slice(at)
  if (!before.trim() || !after.trim()) return undefined
  const leftFrames = Math.max(1, Math.min(caption.frames - 1, Math.round((caption.frames * at) / caption.text.length)))
  const next: Caption = {
    ...caption,
    id: nextTimelineId(cut, `caption-${caption.id}`),
    start: caption.start + leftFrames,
    frames: caption.frames - leftFrames,
    text: after,
    review: true,
  }
  return {
    ...cut,
    captions: cut.captions.flatMap((item) =>
      item.id === caption.id ? [{ ...caption, text: before, frames: leftFrames, review: true }, next] : item,
    ),
  }
}
