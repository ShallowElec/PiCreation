import { z } from 'zod'
import type { ExportWarning, FilmExport } from './film'
import { MEDIA_ID, mediaKindOf } from './mediaId'

const id = z.string().min(1).max(256)
const keyLimit = 2048
export const exportIntentDecisionSchema = z.strictObject({
  documentId: id,
  rev: z.int().nonnegative(),
  episodeId: id,
  exportId: id,
  key: z.string().min(1).max(keyLimit),
  intentional: z.boolean(),
})
export type ExportIntentDecision = z.infer<typeof exportIntentDecisionSchema>

/** Older inspections recorded only black intervals. Newer ones also carry them as warnings. */
export function exportIntentWarnings(record: FilmExport): ExportWarning[] {
  const warnings: ExportWarning[] = []
  const black = new Set<string>()
  function add(warning: ExportWarning) {
    if (warning.code === 'black' && warning.start !== undefined && warning.end !== undefined) {
      const interval = `${warning.start}:${warning.end}`
      if (black.has(interval)) return
      black.add(interval)
    }
    warnings.push(warning)
  }
  for (const warning of record.warnings ?? []) add(warning)
  for (const interval of record.black) add({ code: 'black', message: '检测到黑场，请确认是否为创作意图', ...interval })
  return warnings
}

/** The measured interval is in seconds of the file, not frames of today's cut. */
export function exportWarningRange(record: FilmExport, warning: ExportWarning) {
  const { start, end } = warning
  if (start === undefined || end === undefined || start < 0 || end <= start) return
  const origin = record.range?.start ?? 0
  const from = origin + Math.round(start * record.fps)
  const to = origin + Math.round(end * record.fps)
  if (from < to && from < origin + record.frames) return { start: from, end: to }
}

/** An export id or name may change on a byte-identical re-export. A different edge, subject or interval is another decision. */
export function exportIntentKey(episodeId: string, record: FilmExport, warning: ExportWarning): string | undefined {
  const { video, range, frames, fps, cutId } = record
  const { code, start, end } = warning
  const visual = code === 'black-border' || code === 'subject-crop' || code === 'caption-cover'
  if (!visual && code !== 'black' && code !== 'silence') return
  if (video.kind !== 'video' || !MEDIA_ID.test(video.asset) || mediaKindOf(video.asset) !== 'video') return
  if (range && range.end - range.start !== frames) return
  const measured = exportWarningRange(record, warning)
  // The last audio packet can outlast the final picture by one frame.
  if (!measured || measured.end > (range?.start ?? 0) + frames + (code === 'silence' ? 1 : 0)) return
  const key = JSON.stringify([
    episodeId,
    cutId,
    video.asset,
    range?.start ?? 0,
    frames,
    fps,
    code,
    start,
    end,
    visual ? warning.message : null,
  ])
  return key.length <= keyLimit ? key : undefined
}
