import { z } from 'zod'
import { costSchema } from './steps'

const id = z.string().min(1).max(256)
const episodes = z.array(id).min(1).max(24)
export const batchSpecSchema = z
  .strictObject({
    episodeIds: episodes.describe('Episodes in production order.'),
    cutIds: episodes.optional().describe('One saved version per episode, in the same order. Defaults to the first version.'),
    assemble: z.boolean().describe('Break down scripts without shots and assemble missing storyboard shots, keeping edits.'),
    generate: z.boolean().describe('Generate only missing pictures. Requires assembly and a total cap.'),
    generator: z.string().min(1).max(512).optional().describe('Fallback model for shots without a configured card.'),
    cap: z.strictObject({ amount: z.number().min(0).max(1_000_000_000), currency: z.string().trim().min(1).max(32) }).optional(),
    rounds: z.int().min(0).max(3).describe('Local repair passes on reviewed issues per episode. Zero for audit only.'),
    export: z.boolean().describe('Preflight and save a checked MP4 to each episode.'),
  })
  .refine(({ episodeIds }) => new Set(episodeIds).size === episodeIds.length, '请勿重复选择剧集')
  .refine(({ cutIds, episodeIds }) => !cutIds || cutIds.length === episodeIds.length, '请为每一集指定一个剪辑版本')
  .refine(
    ({ generate, assemble, generator, cap }) => (generate ? assemble && !!cap : !generator && !cap),
    '生成须选择组接并设置总上限；不生成时无需模型和预算',
  )

const step = z.strictObject({
  episodeId: id,
  episode: z.string(),
  cut: z.string(),
  kind: z.enum(['board', 'generate', 'assemble', 'audit', 'repair', 'export']),
  description: z.string(),
  state: z.enum(['pending', 'running', 'done']),
  result: z.string().optional(),
  progress: z.number().min(0).max(1).optional(),
  cost: z.array(costSchema),
})

/** The confirmation is single-use. Pausing or reopening a project invalidates any earlier approval. */
export const batchPlanSchema = z.strictObject({
  id,
  rev: z.int().nonnegative(),
  confirmation: id,
  spec: batchSpecSchema,
  state: z.enum(['planned', 'running', 'paused', 'cancelled', 'done']),
  steps: z.array(step),
  warnings: z.array(z.string()),
  blockers: z.array(z.string()),
  cost: z.array(costSchema),
  spent: z.array(costSchema),
  error: z.string().optional(),
})

export type BatchSpec = z.infer<typeof batchSpecSchema>
export const batchNeedsRun = (spec: Pick<BatchSpec, 'generate' | 'rounds' | 'export'>) => spec.generate || spec.rounds > 0 || spec.export
export type BatchStep = z.infer<typeof step>
export type BatchPlan = z.infer<typeof batchPlanSchema>
/** Ephemeral, for the person confirming a submission. `step` is a zero-based index into the saved plan. */
export interface BatchDisclosure {
  step: number
  text: string
}
export interface BatchStatus {
  batch?: BatchPlan
  generators: { id: string; name: string }[]
}
