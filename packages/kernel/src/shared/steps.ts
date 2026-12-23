/**
 * The edits a picture goes through after it is made, in order, left to right on its timeline. Each step is of a kind
 * some plugin contributes (`<plugin>:<step>`, see plugin-api's contributions/editSteps.ts), with its settings at the
 * version of that step's settings they were saved at. They belong to the picture and change nothing in place: each
 * step reads the output of the step before it (the first reads the picture's current result) and writes an output of
 * its own, so a step can be changed, turned off, moved or removed, and only the steps after it run again. The canvas,
 * and every line leaving the picture, see the last output.
 */
import type { Cost, Price } from '@picreation/plugin-api'
import { z } from 'zod'
import type { RunState, TaskPlace } from './api'
import type { EngineWait, Offer, StepPlaces } from './places'

const picture = z.string().regex(/^[0-9a-f]{64}\.(png|jpg|webp)$/)
/** What a step reads or makes: a picture or a video. */
const media = z.string().regex(/^[0-9a-f]{64}\.(png|jpg|webp|mp4|webm)$/)
const seed = z.int().optional()
export const costSchema = z.object({ amount: z.number().min(0), currency: z.string().min(1) })

/** What a step's output depends on, besides its input: which step it is, and its settings at their version. */
const callSchema = z.object({
  kind: z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+:[a-z][a-z0-9-]*$/, 'a step kind is <plugin>:<step>'),
  version: z.int().min(1),
  settings: z.record(z.string(), z.json()),
})
export type StepCallRecord = z.infer<typeof callSchema>

export const stepSchema = z.object({ id: z.string().min(1), on: z.boolean(), ...callSchema.shape })
export type Step = z.infer<typeof stepSchema>

/** Why a step's settings cannot be kept, in the words the page shows as they are: the first issue. */
export const invalidSettings = (why: string): string => `步骤设置无效：${why}`

/** A step's call, without its id and on/off: what its output depends on. */
export const callOf = (step: Step): StepCallRecord => ({ kind: step.kind, version: step.version, settings: step.settings })

/** A picture or video a step made. */
const madeMedia = z.object({
  asset: media,
  /** Absent for a picture. */
  kind: z.literal('video').optional(),
  width: z.int().positive(),
  height: z.int().positive(),
  /** For a video: seconds, frames per second, and the picture it shows when it is not playing. */
  duration: z.number().positive().optional(),
  fps: z.number().positive().optional(),
  poster: picture.optional(),
})

/**
 * A step's output, with what it was made from, so a change to either shows it out of date, and what that cost. Its own
 * fields are the variant chosen; `variants` are all that the step's last run made, when it made more than one.
 */
export const outputSchema = madeMedia.extend({
  /** `at` is when it was stored, in ms since the epoch; outputs from before the app kept it have none. */
  made: z.object({
    input: media,
    step: callSchema,
    seed,
    /** What the run of the step cost, all its variants together. */
    cost: costSchema.optional(),
    at: z.int().nonnegative().optional(),
    /** Who made something new in it, as an AI label names them; absent when nobody did, as in a crop or a cut-out. */
    producer: z.string().optional(),
  }),
  variants: z.array(madeMedia.extend({ seed, cost: costSchema.optional() })).optional(),
})
export type Output = z.infer<typeof outputSchema>

/** The settings of `step` without those that name a project's file (`assets`, such as a painted mask), set to null. */
export function withoutFiles(step: Step, assets: readonly string[]): Step {
  if (!assets.some((key) => key in step.settings)) return step
  return { ...step, settings: Object.fromEntries(Object.entries(step.settings).map(([k, v]) => [k, assets.includes(k) ? null : v])) }
}

/** A model an engine call goes to, and the backend that runs it, by their names. */
export interface ModelOnBackend {
  model: string
  backend: string
}

/** A call on a platform at a price nobody knows. */
export interface Unpriced extends TaskPlace {
  /** Its engine task, or `generate` for making a picture. */
  task: string
  /** The platform's name. */
  platform: string
}

/** A model on a backend, with the prices it lists there: where a run goes, as whoever agrees to its cost agrees to it. */
export interface Listed extends TaskPlace {
  prices: Price[]
}
export const listedSchema = z.object({
  on: z.string().min(1),
  model: z.string().min(1),
  prices: z.array(costSchema.extend({ tier: z.string(), per: z.enum(['run', 'second', 'megapixel', 'hour']) })),
}) satisfies z.ZodType<Listed>

/** How far past the price shown something may come and still be paid. */
const LEEWAY = 1.02

/** Where the person has a task run that costs: `Listed` as they chose it, or with no `prices` in a choice older than those. */
export type Kept = TaskPlace & { prices?: Price[] | undefined }
export const keptSchema = listedSchema.partial({ prices: true }) satisfies z.ZodType<Kept>

/**
 * Whether a model that lists the prices `now` asks no more than it did when a person agreed to it at `agreed`. One that
 * listed none then must list none now: its price was unknown, and they agreed to that.
 */
export const asksNoMore = (agreed: readonly Price[], now: readonly Price[] = []): boolean =>
  now.length
    ? now.every((p) =>
        agreed.some((a) => a.tier === p.tier && a.per === p.per && a.currency === p.currency && p.amount <= a.amount * LEEWAY),
      )
    : !agreed.length

/**
 * Requests to a model that charges by the hour, about `each` for one of them: that goes by how long the model's last
 * ones took, so it moves with every one that ends while the price stays the same.
 */
export interface Hourly extends Listed {
  requests: number
  each: Cost
}

/** Why a step cannot run, by kind, when it is not a setting it lacks (`StepCheck.cause`). */
export type StepCause = 'refused' | 'fault' | 'missing' | Lack | 'waiting' | 'starting'

/**
 * How the engine here stands that would do a task nothing ready does by itself: `uninstalled`, some of it is still to
 * install; `unsupported`, it does not run on this system; `stopped`, its plugin did not start or crashed too often.
 */
export type Lack = 'uninstalled' | 'unsupported' | 'stopped'

/** What a step would do as it is now, for its card and its panel (`checkSteps`). */
export interface StepCheck {
  id: string
  /** Why it cannot run, in words for the user. */
  blocker?: string
  /**
   * What kind of blocker it is, when it is not something the step still lacks, which setting it mends: `refused`, its
   * model or the app cannot do what the step asks as it is set, such as a picture too large for the engine's memory or
   * a video step on a picture; `fault`, its plugin cannot answer, being missing, off or older than the step, or it, or
   * the check of its engine calls, failed; `missing`, the model its engine calls draw on, as the picture's own, is one no
   * engine or platform offers, which the picture's model is changed for, not the step; a `Lack`, nothing that is ready
   * does one of its engine tasks by itself, and the step's panel says what an engine here lacks for it and offers what
   * can be done (`FirstUse`); `waiting`, it lacks nothing itself but waits on a step before it that cannot run, which
   * its blocker names; `starting`, its plugin or the engine that makes its calls is still starting, or again after it
   * crashed, so it can run in a moment.
   */
  cause?: StepCause
  output?: { width: number; height: number; duration?: number }
  /** What its engine calls would cost, by currency. */
  costs: Cost[]
  /** Those of them at a price nobody knows, which `costs` leaves out. */
  unpriced?: Unpriced[]
  /** Those of them that go to models charging by the hour, whose part of `costs` moves by itself. */
  hourly?: Hourly[]
  /** About how long its engine calls would take, in seconds, one after another; left out when no check tells. */
  seconds?: number
  /** Who runs its engine calls: each model and the backend it runs on, once. */
  runs?: ModelOnBackend[]
  /** What the user should know of how it will run, such as a region drawn smaller than it is. */
  note?: string
  /** A run of it waits for an engine to start before it goes anywhere, and what the person may press instead. */
  waits?: EngineWait
  /** Where its engine calls go and what they ask there, which a run the person starts carries (`runSteps`). */
  shown?: StepPlaces
  /** For a run's own check: what trying again costs, where that is more than the person was shown, which is its `blocker`. */
  retry?: Offer
  /** Its settings brought to the contribution's version, when they were saved at an older one: what the panel shows. */
  settings?: Record<string, unknown>
}

export interface Size {
  width: number
  height: number
}

/** A part of a picture, in its pixels from the top left. */
export interface Box extends Size {
  x: number
  y: number
}

/**
 * The largest picture a step may make: 16384 on a side and 64 MP (8192 × 8192) in all. Past the engine's own limit a
 * redraw goes in tiles, but the whole picture is held in memory several times over while it does, about 1 GB here.
 */
const OUTPUT_SIDE = 16384
const OUTPUT_PIXELS = 64 * 1024 * 1024

/** Why a picture of `size` is too large to make, or null when it is not. */
export function sizeBlocker(size: Size): string | null {
  if (size.width <= OUTPUT_SIDE && size.height <= OUTPUT_SIDE && size.width * size.height <= OUTPUT_PIXELS) return null
  return `目标尺寸 ${size.width}×${size.height} 超出上限（单边 ${OUTPUT_SIDE}，总计 ${OUTPUT_PIXELS / 1024 / 1024} MP）`
}

export interface Link {
  step: Step
  /** The picture it reads: the result before it, or null when that does not exist yet. */
  input: string | null
  output: Output | undefined
  /** It has an output made from its input as it is now, with its settings as they are now. */
  fresh: boolean
}

/** Shallow-enough equality for the plain JSON of a step's call. */
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * The picture's steps in order, each with the picture it reads, its output, and whether that output is current.
 * `base` is the picture's current result; a step that is off passes its input on unchanged.
 */
export function chain(base: string | null, steps: Step[], outputs: Record<string, Output>): Link[] {
  let input = base
  return steps.map((step) => {
    const output = outputs[step.id]
    const fresh = !!output && !!input && output.made.input === input && same(output.made.step, callOf(step))
    const link = { step, input, output, fresh }
    if (step.on) input = fresh && output ? output.asset : null
    return link
  })
}

/** The steps that are on and not current, in order: what running the picture's edits would do. */
export const staleSteps = (links: Link[]): Link[] => links.filter((l) => l.step.on && !l.fresh)

/**
 * The edit step a run of a picture's steps stopped on: its id, the picture it read and its call as it ran, so the
 * failure is told from a step that has changed since (`failedAt`).
 */
export interface FailedStep {
  id: string
  input: string
  call: StepCallRecord
}

export const failedStepSchema = z.object({ id: z.string(), input: z.string(), call: callSchema }) satisfies z.ZodType<FailedStep>

/**
 * The step of `links` that a run of them stopped on (`failed`), while nothing it depends on has changed: it is the first
 * out of date, as the steps before it were stored as they were made, and still reads the picture it read with the call
 * it ran. Once that step reads another picture or has other settings, or another step comes before it, it is
 * waiting to run again, not failed; an undo that brings it back makes it the failed one again. Without `failed`, as for
 * a run that stopped before reaching a step, the first step out of date.
 */
export function failedAt(links: Link[], failed: FailedStep | undefined): Link | undefined {
  const link = staleSteps(links)[0]
  if (!link || !failed) return link
  return failed.id === link.step.id && failed.input === link.input && same(failed.call, callOf(link.step)) ? link : undefined
}

/**
 * The step picture's failed run `run` stopped at, and why (`failedAt`). Undefined while the picture's last run did not
 * fail on its steps, as when a generation failed.
 */
export function failedStep(links: Link[], run: RunState | undefined): { step: string; message: string } | undefined {
  if (run?.state !== 'failed' || run.kind !== 'steps') return undefined
  const link = failedAt(links, run.step)
  return link && { step: link.step.id, message: run.message }
}

/**
 * The steps out of date that a run up to step `until` goes through: those of `staleSteps` up to it and it; all of them
 * without `until`, none when no step is `until`.
 */
export function staleUpTo(links: Link[], until?: string): Link[] {
  if (until === undefined) return staleSteps(links)
  const last = links.findIndex((l) => l.step.id === until)
  return staleSteps(links.slice(0, last + 1))
}

/**
 * What the picture shows, and what lines leaving it carry: the output of the last step that is on, as long as every
 * step on before it is current; otherwise the last current one before the first that is not.
 */
export function shown<T extends { asset: string; width: number; height: number }>(
  base: T | undefined,
  links: Link[],
): T | Output | undefined {
  let last: T | Output | undefined = base
  for (const link of links) {
    if (!link.step.on) continue
    if (!link.fresh || !link.output) break
    last = link.output
  }
  return last
}
