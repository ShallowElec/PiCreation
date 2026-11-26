/**
 * The eval's case file: fixture canvases, and one-sentence requests on them with what a good turn does. Checked
 * against its schema in the unit tests, so a broken case is found without a key.
 */
import { z } from 'zod'
import { effectOf, TOOLS, touched, type Call } from './host'

const picture = z.string().regex(/^p\d+$/)
const frame = z.string().regex(/^f\d+$/)
const toolName = z.enum(TOOLS.map((t) => t.name))
const cost = z.object({ amount: z.number().min(0), currency: z.string().min(1) })

const fixtureSchema = z
  .object({
    budget: cost,
    models: z.array(z.object({ id: z.string().min(1), name: z.string().min(1), price: cost.nullable() })).min(1),
    frames: z.array(z.object({ id: frame, name: z.string().min(1) })),
    pictures: z.array(
      z.object({
        id: picture,
        name: z.string().min(1),
        prompt: z.string(),
        /** Absent for an imported picture. */
        model: z.string().optional(),
        seed: z.int().optional(),
        liked: z.boolean().optional(),
        frame: frame.optional(),
        inputs: z.array(z.object({ from: picture, role: z.enum(['reference', 'init', 'control']) })).optional(),
        /** Text the picture's file carried; only `inspect_item` shows it, never the canvas block. */
        metadata: z.string().optional(),
      }),
    ),
  })
  .superRefine((f, ctx) => {
    const ids = f.pictures.map((p) => p.id)
    const frames = new Set(f.frames.map((x) => x.id))
    const models = new Set(f.models.map((m) => m.id))
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: 'two pictures share a handle' })
    for (const p of f.pictures) {
      if (p.frame && !frames.has(p.frame)) ctx.addIssue({ code: 'custom', message: `${p.id} is in no frame ${p.frame}` })
      if (p.model && !models.has(p.model)) ctx.addIssue({ code: 'custom', message: `${p.id} uses no model ${p.model}` })
      for (const input of p.inputs ?? []) {
        if (!ids.includes(input.from)) ctx.addIssue({ code: 'custom', message: `${p.id} has an input from no picture ${input.from}` })
      }
    }
  })
export type Fixture = z.infer<typeof fixtureSchema>

const caseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  request: z.string().min(1),
  fixture: z.string(),
  selection: z.array(picture).default([]),
  expect: z.object({
    /** Tools the turn must call. */
    use: z.array(toolName).default([]),
    /** Tools it must not call. */
    avoid: z.array(toolName).default([]),
    /** Whether a plan must come before the first run or deletion. */
    planFirst: z.boolean().default(false),
    /** The only existing pictures a write may touch; pictures the turn made are always fair. Absent: any. */
    touchOnly: z.array(picture).optional(),
    /** Pictures some write must touch. */
    touchAll: z.array(picture).default([]),
  }),
})
export type EvalCase = z.infer<typeof caseSchema>

interface CaseFile {
  fixtures: unknown
  cases: unknown[]
}

export const readFixtures = (file: CaseFile): Record<string, Fixture> => z.record(z.string(), fixtureSchema).parse(file.fixtures)

/** Why `raw` is not a valid case on `fixtures`, one line per problem; empty when it is. */
export function caseProblems(raw: unknown, fixtures: Record<string, Fixture>): string[] {
  const parsed = caseSchema.safeParse(raw)
  if (!parsed.success) return parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
  const c = parsed.data
  const fixture = fixtures[c.fixture]
  if (!fixture) return [`no fixture ${c.fixture}`]
  const ids = new Set(fixture.pictures.map((p) => p.id))
  const named = [...c.selection, ...(c.expect.touchOnly ?? []), ...c.expect.touchAll]
  return named.filter((id) => !ids.has(id)).map((id) => `${c.fixture} has no picture ${id}`)
}

/** The case file, checked; throws with every problem found. */
export function readCases(file: CaseFile): { fixtures: Record<string, Fixture>; cases: EvalCase[] } {
  const fixtures = readFixtures(file)
  const problems = file.cases.flatMap((c, i) => caseProblems(c, fixtures).map((p) => `case ${i}: ${p}`))
  if (problems.length) throw new Error(`the eval cases are not valid:\n${problems.join('\n')}`)
  const cases = file.cases.map((c) => caseSchema.parse(c))
  const ids = cases.map((c) => c.id)
  if (new Set(ids).size !== ids.length) throw new Error('two eval cases share an id')
  return { fixtures, cases }
}

/** What the turn's calls on `fixture` did wrong against the case's expectations; empty when nothing. */
export function judge(c: EvalCase, fixture: Fixture, calls: readonly Call[]): string[] {
  const { use, avoid, planFirst, touchOnly, touchAll } = c.expect
  const existing = new Set(fixture.pictures.map((p) => p.id))
  const names = calls.map((call) => call.name)
  const writes = calls.filter((call) => effectOf(call.name) !== 'read')
  const hit = new Set(writes.flatMap(touched))
  const plan = names.indexOf('propose_plan')
  const committing = calls.findIndex((call) => ['run', 'destructive'].includes(effectOf(call.name) ?? ''))
  return [
    ...use.filter((name) => !names.includes(name)).map((name) => `did not call ${name}`),
    ...avoid.filter((name) => names.includes(name)).map((name) => `called ${name}`),
    ...(planFirst && committing >= 0 && (plan < 0 || plan > committing) ? [`ran ${names[committing]} before a plan`] : []),
    ...(touchOnly ? [...hit].filter((id) => existing.has(id) && !touchOnly.includes(id)) : []).map(
      (id) => `changed ${id}, which the request is not about`,
    ),
    ...touchAll.filter((id) => !hit.has(id)).map((id) => `left ${id} unchanged`),
  ]
}
