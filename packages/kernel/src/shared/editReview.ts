import { z } from 'zod'
import type { EditEvent } from './editEvents'
import type { Finding } from './finish'
import { rangeSchema, type FilmRange } from './productionFields'
import { reviewTargetSchema } from './reviewArchive'
import type { WorkedOn } from './takes'

/** Without a job id, read the current engineering checks and dirty spans without starting a renderer. */
export const editReviewSchema = reviewTargetSchema.extend({
  rev: z.int().nonnegative(),
  job: z.string().min(1).max(128).optional(),
  range: rangeSchema.optional(),
})
export type EditReviewRequest = z.infer<typeof editReviewSchema>
/** Measured black and silence intervals have an exclusive end. Other observations are frame markers. */
export type EditFinding = Finding & { end?: number; measuredCut?: true }
export interface EditReview {
  /** Only the review panel receives the cut that was inspected. */
  workedOn?: WorkedOn
  events: (EditEvent & { pending: boolean })[]
  ranges: FilmRange[]
  findings: EditFinding[]
  notices: string[]
  reused: number
  checked: number
  pending: number
}
