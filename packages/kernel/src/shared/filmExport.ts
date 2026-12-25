/** Shared export contract. Routes expose these findings without importing the FFmpeg implementation. */
import type { Account } from './calls/worker'

export type ExportFormat = 'mp4' | 'webm'
export type CaptionExport = 'none' | 'srt' | 'embedded' | 'burn'
export type FilmCodec = 'H.264' | 'AV1' | 'VP9'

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
  kind: 'export' | 'transcribe'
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
  output?: { episodeId: string; cutId: string; format: ExportFormat; captions: CaptionExport; mark: boolean }
}

/** Whether `job` is under way, running or waiting to. */
export const filmUnderWay = (job: FilmJob | null | undefined): job is FilmJob => job?.state === 'running' || job?.state === 'queued'
