/**
 * What agents wait for the person to decide, as pages have it on the `questions` channel: unlike `asks`, which hold the
 * call that asks until they end, these are kept until they are answered, however long, and past a restart
 * (`../questions.ts`).
 */
import { z } from 'zod'
import { changeSchema } from './activity'
import { costSchema } from './steps'

/** What the person said no to before, of the same as a line is about. */
const refusedSchema = z.object({
  /** What it gave and cost then, as the line says it now. */
  changes: z.array(changeSchema).optional(),
  gives: z.array(z.object({ title: z.string(), value: z.string() })),
  cost: z.array(costSchema).optional(),
  timeBilled: z.literal(true).optional(),
  /** What its cards hold otherwise since, as a run goes by their recipes. */
  since: z.array(changeSchema).optional(),
  /** What the person said with their no. */
  word: z.string().optional(),
})

/** What the kernel writes down of a line; pages have it as `QuestionLine`. */
export const questionLineSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** What it does to its cards, as its tool says. */
  effect: z.enum(['read', 'edit', 'destructive', 'run']),
  /** Its place in the agent's plan, from 1, and why the agent wants it, in its own words. */
  nth: z.number().optional(),
  why: z.string().optional(),
  /** The places of the lines whose cards it is about, without which it cannot be done. */
  needs: z.array(z.number()).optional(),
  /** What it changes, as 活动 has it once it is done. */
  changes: z.array(changeSchema).optional(),
  /** What it gives it besides, field by field: the field and its new value, cut short. */
  gives: z.array(z.object({ title: z.string(), value: z.string() })),
  /** What the kernel found of it, such as what it downloads first. */
  facts: z.array(z.string()),
  /** Neither undo nor the trash brings back what it does. */
  irreversible: z.boolean(),
  /** What it is expected to cost, by currency, but for what nobody knows the price of. */
  cost: z.array(costSchema).optional(),
  /** The selected machine bills by time. Choosing it is not itself a quote for a run. */
  timeBilled: z.literal(true).optional(),
  /** What a yes lets its task spend in all, without asking again. */
  cap: costSchema.optional(),
  /** The platforms it sends to. */
  platforms: z.array(z.string()).optional(),
  /** The person said no to this before, as it was then. */
  refused: refusedSchema.optional(),
})

/** One thing an agent wants to do, which the person lets it do or not apart from the rest of the question. */
export interface QuestionLine extends z.infer<typeof questionLineSchema> {
  /** The cards it does it to; without an id, one that a line before it makes. */
  objects: { id?: string; name: string }[]
  /** Part of its price is not known: it may cost more than `cost`. */
  unpriced?: true
  /** The names of those of its cards that somebody changed since it was asked. */
  changed?: string[]
  /** What of it the person read, which a yes names: it is one to that alone. */
  as: string
}

/** How the ids of agents' questions start, which none of `asks` does. */
export const QUESTION = 'question:'

export interface AgentQuestion {
  id: string
  at: number
  /** The same agent as in activity, even if two share a display name. */
  actor: string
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

/** What a person says to a question, by its lines' ids; those not named wait on. */
export const questionReplySchema = z
  .strictObject({
    /** Those they say yes to, each `as` they read it. */
    yes: z.record(z.string(), z.string()),
    no: z.array(z.string()),
    /** What the agent is to do otherwise, in their words, said with a no. */
    word: z.string().trim().min(1).max(500).optional(),
  })
  .refine(({ yes, no }) => Object.keys(yes).length + no.length > 0, '没有选择任何一项')
  .refine(({ yes, no }) => !no.some((id) => Object.hasOwn(yes, id)), '不能对同一项既同意又拒绝')
  .refine(({ no, word }) => word === undefined || no.length > 0, { message: '只有拒绝时才能写怎么改', path: ['word'] })
export type QuestionReply = z.infer<typeof questionReplySchema>

/** How a question a page may have open is over: what a person said to its lines, or why nobody needs to. */
export interface QuestionOver {
  id: string
  account: string
  scope?: 'admin'
  agent: string
  how: 'yes' | 'no' | 'some' | Withdrawn
  /** The device it was answered on, where it has a name. */
  on?: string
}
/** Why a question was taken back: its agent was stopped, said that the task is done, needs no yes any more, let go of it, or asked for it with more. */
export type Withdrawn = 'stopped' | 'finished' | 'mode' | 'gone' | 'covered'
