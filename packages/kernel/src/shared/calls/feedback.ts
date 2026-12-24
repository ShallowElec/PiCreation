import { z } from 'zod'
import { call, type CallTable } from '../rpc'

export const feedbackCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('info') }),
  z.strictObject({
    action: z.literal('activity'),
    choices: z.strictObject({ usage: z.boolean().optional(), funnel: z.boolean().optional() }),
  }),
  z.strictObject({ action: z.literal('consent'), enabled: z.boolean(), kernel: z.boolean().optional(), crash: z.boolean().optional() }),
  z.strictObject({
    action: z.literal('preview'),
    type: z.enum(['bug', 'idea', 'other']),
    message: z.string().max(8192),
    logs: z.boolean(),
    system: z.boolean(),
    incident: z.boolean(),
  }),
  z.strictObject({ action: z.literal('send'), draft: z.uuid() }),
  z.strictObject({ action: z.literal('discard'), draft: z.uuid() }),
  z.strictObject({ action: z.literal('refresh'), id: z.uuidv7() }),
  z.strictObject({ action: z.literal('previewCrash') }),
  z.strictObject({ action: z.literal('discardCrash') }),
  z.strictObject({
    action: z.literal('failure'),
    kind: z.enum(['upload_failed', 'upload_terminal', 'render_failed', 'extension_failed', 'extension_queue_failed']),
    lease: z.uuid(),
    duration: z.int().min(0).max(600000).optional(),
  }),
])
export type FeedbackCommand = z.infer<typeof feedbackCommand>
export interface FeedbackReceipt {
  id: string
  at: number
  status: 'open' | 'triaged' | 'in_progress' | 'resolved' | 'ignored'
  reply: string
}
export interface FeedbackView {
  activity?: { origin: string; usage: boolean | null; funnel: boolean | null }
  configured: boolean
  enabled: boolean | null
  kernel?: boolean | null
  crash?: boolean | null
  recovery?: boolean
  lease?: string
  preview?: { draft: string; json: string }
  receipts: FeedbackReceipt[]
}
export const feedbackCalls = {
  feedback: call(['own', 'sites'], feedbackCommand).returns<FeedbackView>(),
} satisfies CallTable
