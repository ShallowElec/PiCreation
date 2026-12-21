/** Shared export contract. Routes expose these findings without importing the FFmpeg implementation. */
export type ExportFormat = 'mp4' | 'webm'
export type CaptionExport = 'none' | 'srt' | 'embedded' | 'burn'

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
    | 'encoder'
  message: string
  item?: string
}

export interface FilmPreflight {
  durationFrames: number
  errors: FilmIssue[]
  warnings: FilmIssue[]
}
