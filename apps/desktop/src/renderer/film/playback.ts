/** Timeline-to-preview mapping: picture time never shrinks, including during a dissolve. */
import { audible, fadeFrames, pictureLength, type Cut, type FilmClip, type SoundClip } from '@picreation/kernel/shared/timeline'

export interface VisualSlice {
  clip: FilmClip
  start: number
  end: number
}

export interface ActiveVisual extends VisualSlice {
  opacity: number
  /** During a dissolve this freezes the previous clip on its last source frame. */
  frozen: boolean
}

export interface ActiveSound {
  sound: SoundClip
  volume: number
}

const clamp = (value: number) => Math.min(1, Math.max(0, value))

/** HTMLMediaElement accepts a normalized volume while the export keeps the full 0–4 gain range. */
export const mediaVolume = (gain: number) => clamp(gain)

/** Sequential cut ranges; a dissolve overlays picture only and never changes cut time. */
export function visualSlices(cut: Cut): VisualSlice[] {
  let start = 0
  return cut.clips.flatMap((clip) => {
    if (clip.excluded) return []
    const slice = { clip, start, end: start + clip.frames }
    start = slice.end
    return [slice]
  })
}

/**
 * The shot the next page opens at: the chosen clip's, else the one under the playhead. Nobody moved a playhead that is
 * still where the page opened, so what the page was opened at goes on: a shot, also one not cut in yet, or none (null).
 * An episode opened on the page itself was not opened at anything (undefined), and its playhead counts from the start.
 */
export function shotToShow(
  opened: { shot?: string | null | undefined; frame: number },
  frame: number,
  chosen?: FilmClip,
  under?: FilmClip,
): string | null {
  if (!chosen && opened.shot !== undefined && frame === opened.frame) return opened.shot
  return chosen?.shotId ?? under?.shotId ?? null
}

export const previewLength = pictureLength

// The first paint timestamp may predate the key or click that started transport.
export const elapsedFrames = (start: number, now: number, fps: number) => Math.floor((Math.max(0, now - start) * fps) / 1000)

/** Visible picture layers at `frame`, in paint order. */
export function activeVisuals(cut: Cut, frame: number): ActiveVisual[] {
  const slices = visualSlices(cut)
  const index = slices.findIndex((slice) => frame >= slice.start && frame < slice.end)
  if (index < 0) return []
  const current = slices[index]!
  const dissolve = index && current.clip.transition === 'dissolve' ? Math.min(current.clip.transitionFrames, current.clip.frames) : 0
  if (dissolve && frame < current.start + dissolve) {
    const previous = slices[index - 1]!
    const progress = clamp((frame - current.start) / dissolve)
    return [
      { ...previous, opacity: 1 - progress, frozen: true },
      { ...current, opacity: progress, frozen: false },
    ]
  }
  const fadeIn = fadeFrames(current.clip, slices[index - 1]?.clip)
  const fadeOut = fadeFrames(slices[index + 1]?.clip, current.clip)
  const inOpacity = fadeIn ? clamp((frame - current.start) / fadeIn) : 1
  const outOpacity = fadeOut && frame >= current.end - fadeOut ? clamp((current.end - frame) / fadeOut) : 1
  return [{ ...current, opacity: Math.min(inOpacity, outOpacity), frozen: false }]
}

/** Seconds inside a visual source, including its in point and clip speed. */
export function visualSourceTime(slice: VisualSlice, frame: number, fps: number, frozen = false): number {
  const local = frozen ? slice.clip.frames - 1 : frame - slice.start
  return (slice.clip.inFrame + local * slice.clip.speed) / fps
}

function fadedVolume(sound: SoundClip, frame: number): number {
  const local = frame - sound.start
  if (local < 0 || local >= sound.frames) return 0
  const fadeIn = sound.fadeIn ? clamp(local / Math.min(sound.fadeIn, sound.frames)) : 1
  const fadeOut = sound.fadeOut ? clamp((sound.frames - local) / Math.min(sound.fadeOut, sound.frames)) : 1
  return sound.volume * Math.min(fadeIn, fadeOut)
}

/** All explicit audio clips which the export graph would mix at this frame, including fade gain. */
export function activeSounds(cut: Cut, frame: number): ActiveSound[] {
  return cut.sounds.flatMap((sound) => {
    if (!audible(cut, sound.track)) return []
    const volume = fadedVolume(sound, frame)
    return volume > 0 ? [{ sound, volume }] : []
  })
}

/** Seconds inside an independent audio source at this timeline frame. */
export function soundSourceTime(sound: SoundClip, frame: number, fps: number): number {
  return (sound.inFrame + frame - sound.start) / fps
}

export function activeCaptions(cut: Cut, frame: number): string[] {
  if (cut.muted.includes('captions')) return []
  return cut.captions.filter((caption) => frame >= caption.start && frame < caption.start + caption.frames).map((caption) => caption.text)
}
