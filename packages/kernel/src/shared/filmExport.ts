/** Shared export contract. Routes expose these findings without importing the FFmpeg implementation. */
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
    | 'encoder'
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
