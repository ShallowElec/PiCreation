import { z } from 'zod'
import { sceneRuns } from './chapters'
import type { Episode } from './film'
import { itemId, rangeSchema, type FilmRange } from './productionFields'
import { endOf, filmLength, playedCut, type Cut } from './timeline'

export const frameFilesSchema = z.discriminatedUnion('action', [
  z.strictObject({
    type: z.literal('frameFiles'),
    action: z.literal('import'),
    refs: z
      .array(itemId)
      .min(2)
      .max(4096)
      .describe('Project image refs in playback order. Repeats are allowed. Appends an editable group.'),
    hold: z.int().min(1).max(120).optional().describe('Project frames per still; one if omitted.'),
    fit: z.enum(['contain', 'cover']).optional().describe('Contain by default.'),
  }),
  z.strictObject({
    type: z.literal('frameFiles'),
    action: z.literal('export'),
    format: z
      .enum(['png', 'alpha', 'mp4'])
      .describe('ZIP of numbered RGBA PNGs, silent alpha MOV, or MP4 with sound. Transparency is preserved, not inferred.'),
    split: z
      .enum(['clip', 'scene', 'chapter', 'marker'])
      .optional()
      .describe(
        'One file or sequence per main clip, consecutive storyboard scene, chapter or marker. A point marker extends to the next marker or end.',
      ),
    range: rangeSchema.optional().describe('Absolute project frames [start, end). Sections are intersected with this range.'),
  }),
])
export type FrameFilesOp = z.infer<typeof frameFilesSchema>

type Section = FilmRange & { name: string }

/** The renderer and the confirmation view use the same absolute windows, including after excluded shots close up. */
export function frameSections(cut: Cut, episode: Episode, op: Extract<FrameFilesOp, { action: 'export' }>): Section[] {
  const played = playedCut(cut)
  const total = filmLength(played)
  const range = op.range ?? { start: 0, end: total }
  if (!total || range.end > total || range.start >= range.end) throw new Error('请在剪辑内选择有效的导出范围')
  const sections: Section[] = []
  const add = (name: string, first: number, last: number) => {
    const start = Math.max(first, range.start)
    const end = Math.min(last, range.end)
    if (start < end) sections.push({ name, start, end })
  }
  if (op.split === 'clip') {
    for (const clip of played.clips) add(clip.name, clip.start, endOf(clip))
    if (!sections.length) throw new Error('所选范围没有主轨镜头')
  } else if (op.split === 'scene') {
    for (const run of sceneRuns(episode, played.clips)) add(run.scene, run.start, endOf(run))
    if (!sections.length) throw new Error('请先为所选范围内的分镜填写场景')
  } else if (op.split) {
    const items = cut.chapters?.filter((item) => item.kind === op.split).sort((a, b) => a.start - b.start) ?? []
    let next = 0
    for (const item of items) {
      // Several named markers can share the same frame. None of them ends at its own start.
      while (next < items.length && items[next]!.start <= item.start) next++
      const point = item.kind === 'marker' && item.frames === 1
      add(item.name, item.start, point ? (items[next]?.start ?? total) : endOf(item))
    }
    if (!sections.length) throw new Error(`所选范围没有可导出的${op.split === 'chapter' ? '章节' : '标记'}`)
  } else add(cut.name, range.start, range.end)
  const files = op.format === 'png' ? sections.reduce((sum, item) => sum + item.end - item.start, 0) : sections.length
  if (files > 0xffff) throw new Error('压缩包最多 65535 个文件，请缩小范围后分批导出')
  return sections
}
