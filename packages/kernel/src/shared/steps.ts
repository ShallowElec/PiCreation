/**
 * The edits a picture goes through after it is made, in order. Each step is of a kind some plugin contributes
 * (`<plugin>:<step>`, see plugin-api's contributions/editSteps.ts), with its settings at the version of that step's
 * settings they were saved at. They belong to the picture and change nothing in place: each step reads the result in use
 * of the step before it (the first reads the picture's current result) and adds results of its own to those it has, so
 * a step can be changed, turned off, moved or removed, and only the steps after it run again. The canvas, and every line
 * leaving the picture, see the last step's result in use.
 */
import type { Cost, EditStepContribution, Price } from '@picreation/plugin-api'
import { z } from 'zod'
import type { RunState, TaskPlace } from './api'
import { visualAssetSchema } from './media'
import type { EngineWait, Offer, StepPlaces } from './places'

const seed = z.int().optional()
export const costSchema = z.object({ amount: z.number().min(0), currency: z.string().min(1) })

/** What a step's output depends on, besides its input: which step it is, and its settings at their version. */
const callSchema = z.object({
  kind: z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+:[a-z][a-z0-9-]*$/, 'a step kind is <plugin>:<step>'),
  version: z.int().min(1),
  settings: z.record(z.string(), z.json()),
})
export type StepCallRecord = z.infer<typeof callSchema>

export const stepSchema = z.object({
  id: z.string().min(1),
  on: z.boolean(),
  /**
   * Set on what a person's tool is set to before it runs, which is no step yet: their account, `owner` on one's own
   * computer. Each person has one in a picture at most, which is off and stands after the step the tool works on; only
   * their own pages show it, and all that lists, counts, copies or exports a picture's steps leaves it out (`stepsOf`).
   */
  draft: z.string().min(1).optional(),
  ...callSchema.shape,
})
export type Step = z.infer<typeof stepSchema>

/** The edit steps of a picture, in order, without the drafts of its people (`Step.draft`). */
export const stepsOf = ({ steps }: { steps: Step[] }): Step[] => steps.filter((s) => s.draft === undefined)

/** A step as `placeAfter` reads it, one a page sent, of which nothing is checked yet, too. */
type Placed = { id?: unknown; draft?: unknown }

/** Where in `steps` one goes that comes after step `after`, or first: past the drafts that stand there; -1 when `after` is none of them. */
export function placeAfter(steps: readonly Placed[], after: string | null): number {
  let at = after === null ? 0 : steps.findIndex((s) => s.id === after) + 1
  if (at === 0 && after !== null) return -1
  while (steps[at]?.draft !== undefined) at++
  return at
}

/**
 * The steps `next` of a picture whose steps were `had`, with the drafts of those (`Step.draft`) but for one that is a step
 * by now: each after the step it stood after, or the nearest before that one still there.
 */
export function withDrafts<T extends Placed>(next: readonly T[], had: readonly (T & { id: string })[]): T[] {
  const [all, kept] = [[...next], new Set(next.map((s) => s.id))]
  let after: string | null = null
  for (const s of had) {
    if (s.draft === undefined) after = kept.has(s.id) ? s.id : after
    else if (!kept.has(s.id)) all.splice(placeAfter(all, after), 0, s)
  }
  return all
}

/** A step a tool would add to a picture after its step `after`, or before the first, for `checkSteps` to answer for. */
export const toolSchema = z.strictObject({ after: z.string().nullable(), step: stepSchema })
export type Tool = z.infer<typeof toolSchema>

/** Why a step's settings cannot be kept, in the words the page shows as they are: the first issue. */
export const invalidSettings = (why: string): string => `步骤设置无效：${why}`

/** A step's call, without its id and on/off: what its output depends on. */
export const callOf = (step: Step): StepCallRecord => ({ kind: step.kind, version: step.version, settings: step.settings })

/** What a run of a step made its results from, so a change to either shows them out of date, and what that cost. */
const madeSchema = z.object({
  input: visualAssetSchema.shape.asset,
  step: callSchema,
  seed,
  /** What the run cost, all its results together. */
  cost: costSchema.optional(),
  /** When the run was stored, in ms since the epoch, which its results share; none from before the app kept it. */
  at: z.int().nonnegative().optional(),
  /** Either side of a turn's choice. These survive later slider previews and reopening the project. */
  kept: z.literal(true).optional(),
  /** Who made something new in it, as an AI label names them; absent when nobody did, as in a crop or a cut-out. */
  producer: z.string().optional(),
  /** What may be wrong with it, in words for the person, as a picture's own `made.note`. */
  note: z.string().optional(),
})
const resultSchema = visualAssetSchema.extend({ made: madeSchema })
/** One picture or video a step made. */
export type StepResult = z.infer<typeof resultSchema>

/**
 * What a step's runs made. Its own fields are the result chosen: the newest run's first, until the person chooses
 * another. `variants` are all its results, that one too, newest first, once there is more than one; one with no `made`
 * is from before runs added to those before them: it is of the output's run, with a seed of its own.
 */
export const outputSchema = resultSchema.extend({
  variants: z.array(visualAssetSchema.extend({ made: madeSchema.optional(), seed })).optional(),
})
export type Output = z.infer<typeof outputSchema>

/** All the results a step has, newest first, each with what it was made from. */
export function resultsOf(output: Output | undefined): StepResult[] {
  if (!output?.variants) return output ? [output] : []
  const { seed: _seed, ...run } = output.made
  return output.variants.map(({ made, seed, ...result }) => ({
    ...result,
    made: made ?? { ...run, ...(seed === undefined ? {} : { seed }) },
  }))
}

/** Whether results `a` and `b` of one step are the same one: two runs may have made the same file, with other settings. */
export const isSame = (a: StepResult, b: StepResult | undefined): boolean => a.asset === b?.asset && a.made.at === b.made.at

/** The first result of each run whose results `output` has, newest first: its `made` says what that run cost. */
export const runsOf = (output: Output | undefined): StepResult[] =>
  resultsOf(output).filter((r, i, all) => all.findIndex((other) => other.made.at === r.made.at) === i)

/**
 * `output` with what a run just made before the results it has, the first of it chosen. A result that comes back as the
 * same file from the same call takes the older one's place.
 */
export function withResults(output: Output | undefined, made: readonly [StepResult, ...StepResult[]]): Output {
  const all = [...made, ...resultsOf(output)]
  const twice = (a: StepResult, b: StepResult) => a.asset === b.asset && a.made.input === b.made.input && same(a.made.step, b.made.step)
  const variants = all.filter((r, i) => all.findIndex((other) => twice(r, other)) === i)
  // A deterministic rerun may replace a result the turn kept with the very same file.
  for (let i = 0; i < made.length && i < variants.length; i++) {
    const result = variants[i]!
    if (!result.made.kept && all.some((other) => other.made.kept && twice(result, other)))
      variants[i] = { ...result, made: { ...result.made, kept: true } }
  }
  return { ...variants[0]!, ...(variants.length > 1 ? { variants } : {}) }
}

/**
 * Whether a change to a step of a contribution runs by itself: it calls no engine and no model and leaves nothing to
 * chance. Told from the kind alone, so the page's foot is known before anything is checked and never turns into another.
 */
export const worksAtOnce = ({ needs, settings }: Pick<EditStepContribution, 'needs' | 'settings'>): boolean =>
  !needs.length && !Object.values(settings).some((f) => f.type === 'model' || f.type === 'seed')

/**
 * `output` with the results of the newest run on each input alone, and those that go (`left`), as do those made from a
 * picture the steps before it let go of (`gone`), but for what it read last. A step that works at once makes a file with
 * every move of a slider, and makes it again for nothing; one that cost something stays.
 */
export function newestOnly(output: Output, gone: ReadonlySet<string> = new Set()): { output: Output; left: StepResult[] } {
  const all = resultsOf(output)
  const stays = ({ made }: StepResult) => {
    if (made.cost !== undefined || made.kept) return true
    return all.find((o) => o.made.input === made.input)?.made.at === made.at && (made.input === output.made.input || !gone.has(made.input))
  }
  const kept = all.filter(stays)
  const { variants: _variants, ...chosen } = output
  return { output: { ...chosen, ...(kept.length > 1 ? { variants: kept } : {}) }, left: all.filter((r) => !stays(r)) }
}

/** The one of `results` that step `link` as it is now made of what it reads now, while another stands for it. */
export const madeAsNow = (link: Link, results: readonly StepResult[]): StepResult | undefined =>
  link.used === undefined || isChanged(link)
    ? results.find((r) => r.made.input === link.input && same(r.made.step, callOf(link.step)))
    : undefined

/** `output` with `change` applied to the call each of its results was made with; `output` itself when that changes none. */
export function mapCalls(output: Output, change: (call: StepCallRecord) => StepCallRecord): Output {
  let changed = false
  const mapped = <M extends Output['made']>(made: M): M => {
    const step = change(made.step)
    if (step === made.step) return made
    changed = true
    return { ...made, step }
  }
  const next = {
    ...output,
    made: mapped(output.made),
    ...(output.variants ? { variants: output.variants.map((v) => (v.made ? { ...v, made: mapped(v.made) } : v)) } : {}),
  }
  return changed ? next : output
}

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
  prices: z.array(
    costSchema.extend({
      tier: z.string(),
      per: z.enum(['run', 'second', 'megapixel', 'hour']),
      inputPrice: costSchema.shape.amount.optional(),
    }),
  ),
}) satisfies z.ZodType<Listed>

/**
 * How far past the price shown something may come and still be paid: a file is often made a little larger or longer than
 * the step before it planned.
 */
export const LEEWAY = 1.02

/** Where the person has a task run that costs: `Listed` as they chose it, or with no `prices` in a choice older than those. */
export type Kept = TaskPlace & { prices?: Price[] | undefined }
export const keptSchema = listedSchema.partial({ prices: true }) satisfies z.ZodType<Kept>

/**
 * Whether a model that lists the prices `now` asks no more than it did when a person agreed to it at `agreed`. One that
 * listed none then must list none now: its price was unknown, and they agreed to that.
 */
export const asksNoMore = (agreed: readonly Price[], now: readonly Price[] = [], leeway = LEEWAY): boolean =>
  now.length
    ? now.every((p) =>
        agreed.some(
          (a) =>
            a.tier === p.tier &&
            a.per === p.per &&
            a.currency === p.currency &&
            p.amount <= a.amount * leeway &&
            (p.inputPrice ?? 0) <= (a.inputPrice ?? 0) * leeway,
        ),
      )
    : !agreed.length

/** `cost` of one run as a price a model would list, where it lists none and only the check of a run tells it. */
export const perRun = (cost: Cost): Price => ({ ...cost, tier: '', per: 'run' })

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
  /** What the system or the plugin said of a `fault`, for 「详情」. */
  detail?: string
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
  /**
   * What its engine calls would cost, by currency. This, its time and who runs them are told of a step that only lacks a
   * setting too, as far as they are known without it.
   */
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
 * redraw goes in tiles, but the whole picture is held in memory several times over while it does, up to 2.5 GB here.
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
  /** The picture it reads: the result before it, or null when the picture itself has none. */
  input: string | null
  output: Output | undefined
  /** Its result in use, which the picture and the steps after it go by: one made from the picture it reads. */
  used: StepResult | undefined
  /** Its result in use was made with its settings as they are now, and so was that of every step on before it. */
  fresh: boolean
}

/** Shallow-enough equality for the plain JSON of a step's call. */
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * The result of a step in use, of those made from `input`: the one chosen, when the step's present `call` made it, else
 * the newest that call made, else the one chosen, else the newest. So changed settings leave the picture as it is until
 * they run, and a picture put back before the step brings back what was made from it. The output only names the one
 * chosen: an undo of the choice, once the step ran again, leaves the new file there beside the old one's size and call.
 */
export function usedOf(output: Output | undefined, input: string, call: StepCallRecord): StepResult | undefined {
  const made = resultsOf(output)
  const chosen = made.find((r) => isSame(r, output)) ?? made.find((r) => r.asset === output?.asset)
  const from = [...(chosen ? [chosen] : []), ...made].filter((r) => r.made.input === input)
  return from.find((r) => same(r.made.step, call)) ?? from[0]
}

/**
 * The picture's steps in order, each with the picture it reads, its result in use, and whether that is current. `base`
 * is the picture's current result; a step that is off, or has nothing made from its input, passes that on unchanged.
 */
export function chain(base: string | null, steps: Step[], outputs: Record<string, Output>): Link[] {
  let input = base
  let current = true
  return steps.map((step) => {
    const output = outputs[step.id]
    const used = input === null ? undefined : usedOf(output, input, callOf(step))
    const link = { step, input, output, used, fresh: current && used !== undefined && same(used.made.step, callOf(step)) }
    if (step.on) {
      input = used?.asset ?? input
      current = link.fresh
    }
    return link
  })
}

/** The results of step `link` made from the picture it reads now, newest first: those one of which can be chosen. */
export const choicesOf = (link: Link): StepResult[] => resultsOf(link.output).filter((r) => r.made.input === link.input)

/** Whether step `link` has other settings now than its result in use was made with. */
export const isChanged = (link: Link): boolean => link.used !== undefined && !same(link.used.made.step, callOf(link.step))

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
 * The step of `links` that a run of them stopped on (`failed`), while nothing it depends on has changed: it is on and
 * still reads the picture it read with the call it ran. Once it reads another picture or has other settings, it is
 * waiting to run again, not failed; an undo that brings it back makes it the failed one again. Without `failed`, as for
 * a run that stopped before reaching a step, the first step out of date.
 */
export function failedAt(links: Link[], failed: FailedStep | undefined): Link | undefined {
  if (!failed) return staleSteps(links)[0]
  const link = links.find((l) => l.step.id === failed.id)
  return link?.step.on && failed.input === link.input && same(failed.call, callOf(link.step)) ? link : undefined
}

/**
 * The step picture's failed run `run` stopped at, and why (`failedAt`): it failed there, or was `interrupted`
 * (`RunState`). Undefined while the picture's last run did not fail on its steps, as when a generation failed.
 */
export function failedStep(
  links: Link[],
  run: RunState | undefined,
): { step: string; message: string; detail?: string; interrupted?: true } | undefined {
  if (run?.state !== 'failed' || run.kind !== 'steps') return undefined
  const link = failedAt(links, run.step)
  if (!link) return undefined
  const { message, detail, interrupted } = run
  return { step: link.step.id, message, ...(detail === undefined ? {} : { detail }), ...(interrupted && { interrupted }) }
}

/** Which of a picture's steps a run is asked for, and how it runs them. */
export interface StepsRun {
  /** The step it stops at, instead of the last out of date. */
  until?: string
  /** That step runs even when it is current, for more results of it. */
  again?: true
  /** It spends nothing: it ends before the first of the steps that calls an engine or costs anything, or cannot run. */
  free?: true
}

/** The steps a run goes through, in order: those out of date, and with `again` the one it stops at; none for an `until` not there. */
export function stepsToRun(links: Link[], { until, again }: StepsRun = {}): Link[] {
  if (until === undefined) return staleSteps(links)
  const last = links.findIndex((l) => l.step.id === until)
  return links.slice(0, last + 1).filter((l, i) => l.step.on && (!l.fresh || (again && i === last)))
}

/** What the picture shows, and what lines leaving it carry: the last result in use of a step that is on, else `base`. */
export const shown = <T extends { asset: string; width: number; height: number }>(
  base: T | undefined,
  links: Link[],
): T | StepResult | undefined => links.findLast((l) => l.step.on && l.used)?.used ?? base
