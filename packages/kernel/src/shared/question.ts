/**
 * What agents wait for the person to decide, as pages have it on the `questions` channel: unlike `asks`, which hold the
 * call that asks until they end, these are kept until they are answered, however long, and past a restart
 * (`../questions.ts`).
 */
import { z } from 'zod'
import { costSchema } from './steps'

/** One thing an agent wants to do, which the person lets it do or not apart from the rest of the question. */
export const questionLineSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** Its place in the agent's plan, from 1, and why the agent wants it, in its own words. */
  nth: z.number().optional(),
  why: z.string().optional(),
  /** The names of the cards it does it to. */
  objects: z.array(z.string()),
  /** What it gives it, field by field: of a change, the field and its new value, cut short. */
  gives: z.array(z.object({ title: z.string(), value: z.string() })),
  /** What the kernel found of it, such as what it downloads first. */
  facts: z.array(z.string()),
  /** Neither undo nor the trash brings back what it does. */
  irreversible: z.boolean(),
  /** What it is expected to cost, by currency, but for what nobody knows the price of. */
  cost: z.array(costSchema).optional(),
  /** What a yes lets its task spend in all from then on, without asking again. */
  cap: costSchema.optional(),
})
export type QuestionLine = z.infer<typeof questionLineSchema>

/** How the ids of agents' questions start, which none of `asks` does. */
export const QUESTION = 'question:'

export interface AgentQuestion {
  id: string
  at: number
  /** What the agent is called, and what its task is, where it said. */
  agent: string
  task?: string
  /** What the agent says its plan does, where the lines are one. */
  summary?: string
  /** The person it asks, by their account. */
  account: string
  /** Only a page that holds it may answer. */
  scope?: 'admin'
  /** The first card it is about. */
  node?: string
  /** What still waits for an answer. */
  lines: QuestionLine[]
}

/** Yes or no to lines of a question by their ids; those not named wait on. */
export const questionReplySchema = z.record(z.string(), z.boolean()).refine((reply) => Object.keys(reply).length > 0, '没有选择任何一项')
export type QuestionReply = z.infer<typeof questionReplySchema>
