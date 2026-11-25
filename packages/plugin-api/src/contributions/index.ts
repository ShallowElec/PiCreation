import { z } from 'zod'
import { backends } from './backends'
import { credentials } from './credentials'
import { editSteps } from './editSteps'
import { mirrors } from './mirrors'
import { settings } from './settings'

/** Every kind a manifest may declare under `contributes`. A new kind is a file of its own and a line here. */
export const KINDS = { backends, settings, credentials, mirrors, editSteps } as const

export type Kind = keyof typeof KINDS
/** What an index entry of each kind carries besides its id. */
export type ContributionData = { [K in Kind]: ReturnType<(typeof KINDS)[K]['entries']>[number]['data'] }
export type Contributes = { [K in Kind]?: z.infer<(typeof KINDS)[K]['schema']> }

// Object.fromEntries forgets which schema goes with which kind; the mapped type puts that back.
const shape = Object.fromEntries(Object.entries(KINDS).map(([kind, def]) => [kind, def.schema.optional()])) as {
  [K in Kind]: z.ZodOptional<(typeof KINDS)[K]['schema']>
}

/** Strict, so a kind this app does not know is refused rather than ignored. */
export const contributesSchema: z.ZodType<Contributes> = z.strictObject(shape)
