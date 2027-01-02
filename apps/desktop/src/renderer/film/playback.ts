/** Timeline-to-preview mapping: transitions change the pictures, not the length of the cut. */
import { motionAt, type Transform } from '@picreation/kernel/shared/motion'
import { sourceAt } from '@picreation/kernel/shared/retime'
import {
  audible,
  clipAt,
  endOf,
  fadeFrames,
  filmLength,
  framesLeft,
  type PlayedCaption,
  type PlayedClip,
  type PlayedCut,
  type PlayedSound,
} from '@picreation/kernel/shared/timeline'

export interface VisualSlice {
  clip: PlayedClip
  start: number
  end: number
}

export interface ActiveVisual extends VisualSlice {
  transform: Transform
  volume: number
  /** The transition applies after the clip's own transform. */
  opacity: number
  slide: number
  dissolving: boolean
  /** Applied to the placed picture, not to the source or the tracks above it. */
  reveal?: { type: 'wipe' | 'zoom' | 'blur' | 'flash'; progress: number }
}

export interface ActiveSound {
  sound: PlayedSound
  volume: number
}

const clamp = (value: number) => Math.min(1, Math.max(0, value))

/** Only the fallback without Web Audio is limited to unity gain. */
export const mediaVolume = (gain: number) => clamp(gain)

/** Sequential cut ranges; a dissolve overlays picture only and never changes cut time. */
export function visualSlices(cut: PlayedCut): VisualSlice[] {
  return cut.clips.map((clip) => ({ clip, start: clip.start, end: clip.start + clip.frames }))
}

export const previewLength = filmLength

// The first paint timestamp may predate the key or click that started transport.
export const elapsedFrames = (start: number, now: number, fps: number) => Math.floor((Math.max(0, now - start) * fps) / 1000)

function duckAt({ master }: PlayedClip | PlayedSound, local: number) {
  return master?.duck ? motionAt({ keyframes: master.duck, volume: 1 }, local).volume : 1
}

function layer(clip: PlayedClip, frame: number, opacity = 1, slide = 0, dissolving = false): ActiveVisual {
  const local = Math.min(clip.frames - 1, frame - clip.start)
  const { volume, ...transform } = motionAt(clip, local)
  const end = endOf(clip)
  return { clip, start: clip.start, end, transform, volume: frame < end ? volume * duckAt(clip, local) : 0, opacity, slide, dissolving }
}

function progress(clip: PlayedClip, frame: number) {
  const duration = clip.transition === 'fade' ? fadeFrames(clip) : Math.min(clip.transitionFrames, clip.frames)
  return duration ? clamp((frame - clip.start) / duration) : 1
}

function enter(layers: ActiveVisual[], clip: PlayedClip, frame: number, previous?: PlayedClip, opacity = 1) {
  const type = clip.transition
  const t = progress(clip, frame)
  const slide = type === 'push' ? 1 : type === 'pull' ? -1 : 0
  const cross = type === 'dissolve' || type === 'zoom' || type === 'blur' || type === 'flash'
  const paired = !!previous && t < 1 && cross
  if (previous && t < 1) {
    if (cross) layers.push(layer(previous, frame, 1 - t, 0, true))
    else if (slide) layers.push(layer(previous, frame, 1, -slide * t))
    else if (type === 'wipe') layers.push(layer(previous, frame))
  }
  const current = layer(clip, frame, (cross || type === 'fade' ? t : 1) * opacity, slide * (1 - t), paired)
  if (t < 1 && (type === 'wipe' || type === 'zoom' || type === 'blur' || type === 'flash')) {
    current.reveal = { type, progress: t }
  }
  layers.push(current)
}

/** Main transitions are over by the time overlays are composited, even if they share a start frame. */
export function activeVisuals(cut: PlayedCut, frame: number): ActiveVisual[] {
  const layers: ActiveVisual[] = []
  const clip = clipAt(cut.clips, frame)
  if (clip && frame >= clip.start) {
    const previous = clip.start ? clipAt(cut.clips, clip.start - 1) : undefined
    const fadeIn = fadeFrames(clip, previous)
    const fadeOut = fadeFrames(clipAt(cut.clips, endOf(clip)), clip)
    const incoming = fadeIn ? clamp((frame - clip.start) / fadeIn) : 1
    const outgoing = fadeOut ? clamp((endOf(clip) - frame) / fadeOut) : 1
    if (previous && clip.transition !== 'fade') enter(layers, clip, frame, previous, outgoing)
    else layers.push(layer(clip, frame, Math.min(incoming, outgoing)))
  }
  for (const overlay of cut.overlays ?? []) {
    if (frame < overlay.start || frame >= endOf(overlay)) continue
    enter(layers, overlay, frame)
  }
  return layers
}

/** An outgoing picture uses any spare source frames after its trim. Hold only once its media runs out. */
export function visualSource(
  { clip, start }: Pick<ActiveVisual, 'clip' | 'start'>,
  frame: number,
  fps: number,
  duration?: number,
): { time: number; held: boolean } {
  const local = frame - start
  const media =
    clip.source && clip.source.duration === undefined && duration && Number.isFinite(duration)
      ? { ...clip, source: { ...clip.source, duration } }
      : clip
  if (clip.retime?.reverse) {
    const source = sourceAt(clip, local)
    const end = media.source?.duration
    if (end !== undefined && source >= end * fps) return { time: Math.max(0, end - 1 / fps), held: true }
    return { time: Math.max(0, source / fps), held: source < 0 }
  }
  const last = Math.max(0, framesLeft(media, fps) - 1)
  return { time: sourceAt(clip, Math.min(local, last)) / fps, held: !!clip.retime?.freeze || local > last }
}

/** Keep a silent first frame mounted, so a fade or gain key can bring the sound in without starting a new decoder. */
export function activeSounds(cut: PlayedCut, frame: number): ActiveSound[] {
  const active: ActiveSound[] = []
  for (const sound of cut.sounds) {
    const local = frame - sound.start
    if (local < 0 || local >= sound.frames || !audible(cut, sound.track)) continue
    const fadeIn = sound.fadeIn ? clamp(local / Math.min(sound.fadeIn, sound.frames)) : 1
    const fadeOut = sound.fadeOut ? clamp((sound.frames - local) / Math.min(sound.fadeOut, sound.frames)) : 1
    const gain = sound.keyframes ? motionAt(sound, local).volume : sound.volume
    active.push({ sound, volume: gain * duckAt(sound, local) * fadeIn * fadeOut })
  }
  return active
}

/** Seconds inside an independent audio source at this timeline frame. */
export function soundSourceTime(sound: PlayedSound, frame: number, fps: number): number {
  return sourceAt(sound, frame - sound.start) / fps
}

export function activeCaptions(cut: PlayedCut, frame: number): PlayedCaption[] {
  if (cut.muted.includes('captions')) return []
  return cut.captions.filter((caption) => frame >= caption.start && frame < endOf(caption) && caption.text.trim())
}
