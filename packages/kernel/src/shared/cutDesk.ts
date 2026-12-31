import { z } from 'zod'
import type { Cut } from './timeline'

/** Times are on the original and resulting timeline respectively, in frames. */
export interface CutMark {
  item: string
  track: 'picture' | 'overlay' | 'captions' | 'sound' | 'cut'
  kind: 'add' | 'remove' | 'move' | 'replace' | 'change'
  name: string
  before?: { start: number; frames: number }
  after?: { start: number; frames: number }
  detail: string
}

export interface CutGroup {
  id: string
  label: string
  marks: CutMark[]
  linked?: string
}

export interface CutVisit {
  id: string
  episodeId: string
  cutId: string
  name: string
  title: string
  reason: string
  rev: number
  state: 'pending' | 'applied' | 'skipped'
  groups: CutGroup[]
  applied: string[]
  atomic?: string
  /** While it waits: the clips whose picture was worked into a file, which does for no other. */
  made?: string[]
}

/** Only a hint travels in agent status. Footage and choices belong to the initiating page. */
export interface CutDeskHint {
  version: number
  pending: boolean
}
export interface CutDesk {
  documentId: string
  turn: string
  version: number
  visits: CutVisit[]
}
export interface CutPreview {
  before: Cut
  after: Cut
}
const id = z.string().min(1).max(512)
export const deskActionSchema = z.strictObject({
  documentId: id,
  turn: id,
  version: z.int().nonnegative(),
  visit: id,
  rev: z.int().nonnegative(),
  action: z.enum(['accept', 'restore']),
  groups: z
    .array(id)
    .max(10000)
    .refine((ids) => new Set(ids).size === ids.length, '选择的改动重复'),
  instruction: z.string().trim().min(1).max(4000).optional(),
  /** A private explanation of a decision, not a steer to the model. */
  decision: z.string().trim().min(1).max(1000).optional(),
})
export type DeskAction = z.infer<typeof deskActionSchema>
export interface DeskResult {
  rev: number
  applied: string[]
}
