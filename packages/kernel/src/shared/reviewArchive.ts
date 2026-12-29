import { z } from 'zod'
import type { CutVisit } from './cutDesk'
import { boxSchema, type Box } from './finish'

const id = z.string().min(1).max(512)
export const reviewTargetSchema = z.strictObject({ documentId: id, episodeId: id, cutId: id })
export type ReviewTarget = z.infer<typeof reviewTargetSchema>

const target = reviewTargetSchema.extend({ rev: z.int().nonnegative() })
const ids = z
  .array(id)
  .min(1)
  .max(1000)
  .refine((items) => new Set(items).size === items.length, '批注重复')
export const reviewNoteSchema = z.discriminatedUnion('action', [
  target.extend({
    action: z.literal('add'),
    frame: z.int().nonnegative(),
    box: boxSchema.optional(),
    text: z.string().trim().min(1).max(4000),
  }),
  target.extend({ action: z.literal('remove'), ids }),
])
export type ReviewNoteAction = z.infer<typeof reviewNoteSchema>

export const reviewSubmissionSchema = target.extend({
  ids,
  text: z.string().min(1).max(4000),
  provider: id,
  model: id,
  billing: z.enum(['plan', 'metered']),
  cap: z.strictObject({ currency: z.literal('USD'), amount: z.number().positive() }),
})
export type ReviewSubmission = z.infer<typeof reviewSubmissionSchema>

/** A stale note retains its original frame for reference, not for seeking or sending. */
export interface ReviewNote {
  id: string
  at: number
  frame: number
  box?: Box
  text: string
  sent?: boolean
  stale?: boolean
}

/** Exactly what the person previews. Never include the private note IDs, timestamps or recipient configuration. */
export function reviewPrompt({ documentId, episodeId, cutId }: ReviewTarget, rev: number, fps: number, notes: ReviewNote[]): string {
  return [
    '请按以下批注逐处返工，其他内容不动，分组交给我确认。先用 read_cut 核对目标和起始修订，不符就停下询问。',
    'frame 是从 0 起算的节目帧；box 是从画面左上角起算的归一化坐标 [左,上,右,下]。',
    JSON.stringify({ documentId, episodeId, cutId, rev, fps, notes: notes.map(({ frame, box, text }) => ({ frame, box, text })) })
      .replaceAll('<', '\\u003c')
      .replaceAll('>', '\\u003e'),
  ].join('\n')
}

/** A decision is the person's private explanation, not the agent's stated purpose in visit.reason. */
export interface ReviewRecord {
  id: string
  turn: string
  visit: CutVisit
  at: number
  decision?: string
}

export interface ReviewHistory {
  notes: ReviewNote[]
  records: ReviewRecord[]
}
