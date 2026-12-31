import { z } from 'zod'
import type { WorkedOn } from './takes'
import type { Cut, FilmSource } from './timeline'

const id = z.string().trim().min(1).max(256)
const text = z.string().trim().min(1).max(4000)
const frame = z.int().min(0).max(10_000_000)
const range = z.strictObject({ start: frame, end: frame }).refine(({ start, end }) => start < end, '请选择有效的起止帧')
const unique = (values: string[]) => new Set(values).size === values.length
const ids = z.array(id).min(1).max(500).refine(unique, '请勿重复选择')
const selection = { range: range.optional() }
const line = z.strictObject({
  cue: id,
  text: text.optional(),
  /** A finished audio take from this project. Never a path or provider URL. */
  audio: id.optional(),
  speed: z.number().min(0.5).max(2).optional(),
})
const placement = z.strictObject({ ref: id, start: frame, frames: frame.positive(), inFrame: frame.optional() })
const story = { ...selection, avoid: ids.optional(), picks: ids.optional() }

export const createSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('trackMask'), id, index: z.int().min(0).max(15) }),
  z.strictObject({ type: z.literal('matchCut'), id }),
  z.strictObject({
    type: z.literal('transcript'),
    ids,
    action: z.enum(['delete', 'move']),
    before: id.optional().describe('Move before this cue, or to the end if absent.'),
  }),
  z.strictObject({
    type: z.literal('beats'),
    ...selection,
    music: id.optional().describe('Playing music-track item id.'),
    dialogue: z.boolean().optional(),
    motion: z.boolean().optional(),
    tolerance: frame.positive().optional().describe('Maximum cut shift, in frames.'),
  }),
  z.strictObject({
    type: z.literal('reference'),
    ref: id,
    ...selection,
    style: z.enum(['analyze', 'rhythm', 'look', 'both']),
  }),
  z.strictObject({ type: z.literal('pacing'), ...selection, optimize: z.boolean(), ids: ids.optional() }),
  z.strictObject({
    type: z.literal('trailer'),
    ...story,
    name: z.string().trim().min(1).max(128),
    frames: frame.positive(),
    spoilerFrom: frame.optional().describe('Exclusive latest permitted source frame.'),
  }),
  z.strictObject({
    type: z.literal('broll'),
    ...selection,
    query: text.optional(),
    placements: z.array(placement).min(1).max(100).optional(),
    limit: z.int().min(1).max(50).optional(),
  }),
  z.strictObject({
    type: z.literal('localize'),
    lines: z
      .array(line)
      .min(1)
      .max(500)
      .refine((rows) => unique(rows.map((row) => row.cue)), '同一句只能修改一次'),
    mode: z.enum(['bilingual', 'translated', 'voice']),
    language: z.string().trim().min(1).max(64).optional(),
    fit: z.enum(['fit', 'natural']).optional(),
    replaceAudio: z.boolean().optional().describe('Silence the original dialogue only inside the dubbed intervals.'),
  }),
])
export type CreateOp = z.infer<typeof createSchema>
export type CreateOf<T extends CreateOp['type']> = Extract<CreateOp, { type: T }>

export interface MediaEntry {
  ref: string
  source: FilmSource
  description: string
  uses: { episodeId: string; cutId: string; item: string; frame: number; text: string; second?: number }[]
}
export interface MediaMatch {
  ref: string
  reason: string
  /** Seconds from the start of the actual file, if known. */
  second?: number
}
export interface VoiceCue {
  id: string
  speaker: string
  text: string
  emotion?: string
  start: number
  frames: number
}
export interface CreationPoint {
  frame: number
  label: string
  item?: string
  end?: number
}
export interface Creation {
  /** Absent for analysis only. A trailer alone has a different cut id. */
  cut?: Cut
  notices: string[]
  points: CreationPoint[]
  workedOn?: WorkedOn
}

/** Scope is explicit even when the person asks to look at just one shot. */
export const assistSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('translate'), ids, language: z.string().trim().min(1).max(64) }),
  z.strictObject({ type: z.literal('vision'), refs: z.array(id).min(1).max(12).refine(unique), query: text }),
  z.strictObject({ type: z.literal('story'), ...selection, frames: frame.positive(), spoilerFrom: frame.optional() }),
])
export type AssistTask = z.infer<typeof assistSchema>
export type Assistance =
  | { type: 'translate'; lines: { cue: string; text: string }[] }
  | { type: 'vision'; matches: MediaMatch[] }
  | { type: 'story'; picks: string[]; avoid: string[]; reason: string }
