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
  /** While it waits: whether it holds something that a run was charged for. */
  paid?: boolean
  /** While it waits: the picture that each main clip it changes played when it was made, by the file; empty for none. */
  pictures?: Record<string, string>
}

/** The main clips whose picture `groups` put a file in the place of: in the clip itself, or in one that lies where it was. */
export function replacedBy(groups: readonly CutGroup[]): string[] {
  const marks = groups.flatMap((group) => group.marks).filter(({ track }) => track === 'picture')
  const added = marks.flatMap(({ kind, after }) => (kind === 'add' && after ? after : []))
  const covered = ({ start, frames }: { start: number; frames: number }) =>
    added.some((one) => one.start < start + frames && start < one.start + one.frames)
  return marks.flatMap(({ item, kind, before }) => (kind === 'replace' || (kind === 'remove' && before && covered(before)) ? item : []))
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
  /** The files, by clip, that the person was told an accepted step takes the place of. */
  pictures: z.record(id, z.string().max(512)).optional(),
  instruction: z.string().trim().min(1).max(4000).optional(),
  /** A private explanation of a decision, not a steer to the model. */
  decision: z.string().trim().min(1).max(1000).optional(),
})
export type DeskAction = z.infer<typeof deskActionSchema>
export interface DeskResult {
  rev: number
  applied: string[]
}
