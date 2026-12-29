/** Shared export contract. Routes expose these findings without importing the FFmpeg implementation. */
import type { Account } from './calls/worker'
import { audible, endOf, framesLeft, type PlayedClip, type PlayedCut } from './timeline'

export type ExportFormat = 'mp4' | 'webm'
export type CaptionExport = 'none' | 'srt' | 'embedded' | 'burn'
export type FilmCodec = 'H.264' | 'AV1' | 'VP9'

/** Overrides for this file only. The cut, including the position of its clips, stays intact. */
export interface OutputOptions {
  /** Absolute frames at the cut's rate, up to but not including `end`. */
  range?: { start: number; end: number }
  size?: { width: number; height: number }
  quality?: 'draft' | 'standard' | 'high'
}

/** A shot entirely inside a dissolve has not yet shown its own picture alone. Hold the composite unless the footage rolls on. */
export function holdsDissolve(clip: PlayedClip, fps: number): boolean {
  return (
    clip.transition === 'dissolve' &&
    clip.transitionFrames >= clip.frames &&
    (clip.source?.kind !== 'video' || !!clip.retime?.freeze || framesLeft(clip, fps) <= clip.frames)
  )
}

/** The sources to show in the dialog and check for AI labels, including an outgoing picture still in a transition. */
export function exportMedia(cut: PlayedCut, range: OutputOptions['range']) {
  const inRange = (item: { start: number; frames: number }) => !range || (item.start < range.end && endOf(item) > range.start)
  const clips = range
    ? cut.clips.filter((clip, index) => {
        if (inRange(clip)) return true
        const next = cut.clips[index + 1]
        return (
          next &&
          next.transition !== 'cut' &&
          next.transition !== 'match' &&
          next.transition !== 'fade' &&
          next.start < range.end &&
          next.start + Math.min(next.frames, next.transitionFrames) > range.start
        )
      })
    : cut.clips
  if (range && clips[0] && endOf(clips[0]) <= range.start) {
    const first = cut.clips.indexOf(clips[0])
    let from = first
    while (from > 0 && holdsDissolve(cut.clips[from]!, cut.fps)) from--
    if (from < first) clips.unshift(...cut.clips.slice(from, first))
  }
  const overlays = range ? cut.overlays?.filter(inRange) : cut.overlays
  return {
    pictures: overlays?.length ? [...clips, ...overlays] : clips,
    sounds: cut.sounds.filter((sound) => inRange(sound) && audible(cut, sound.track)),
    captions: range ? cut.captions.filter(inRange) : cut.captions,
  }
}

export interface FilmIssue {
  code:
    | 'empty-picture'
    | 'missing-media'
    | 'empty-clip'
    | 'source-range'
    | 'audio-overflow'
    | 'caption-overflow'
    | 'empty-caption'
    | 'muted-sound'
    | 'transition-clamped'
    | 'caption-review'
    | 'sound-review'
    | 'caption-burn'
    | 'caption-font'
    | 'encoder'
    /** The server's disk has no room left for a film. */
    | 'room'
    /** There is no FFmpeg to use: none could be had, or the server that has it is away. */
    | 'uninstalled'
    | 'disconnected'
  message: string
  item?: string
}

export interface FilmPreflight {
  durationFrames: number
  /** What the picture will be encoded as on this computer. */
  codec?: FilmCodec
  errors: FilmIssue[]
  warnings: FilmIssue[]
}

/** What a project does with FFmpeg for its film, one at a time; how it ended is kept until the next one starts. */
export interface FilmJob {
  /** An export's is its record's too, once it is done. */
  id: string
  kind: 'export' | 'transcribe' | 'finish' | 'compose' | 'cache' | 'handoff' | 'production'
  /** The name the cut had as the job started. */
  cut: string
  /** Who started it, and alone may stop it. */
  by: Account
  /**
   * `queued` while an export waits for others on its server. `interrupted` once its project closed; the project opened
   * then goes on telling of it.
   */
  state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'
  /** In whole percent. */
  progress: number
  /** Why it failed, and what the system said of it, behind 「详情」. */
  error?: string
  detail?: string
  /** Of which cut an export is, and as what. */
  output?: OutputOptions & { episodeId: string; cutId: string; format: ExportFormat; captions: CaptionExport; mark: boolean; name?: string }
}

/** Whether `job` is under way, running or waiting to. */
export const filmUnderWay = (job: FilmJob | null | undefined): job is FilmJob => job?.state === 'running' || job?.state === 'queued'
