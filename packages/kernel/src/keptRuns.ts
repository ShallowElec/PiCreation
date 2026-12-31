/**
 * What a project's runs leave on disk while they last, one file per project in the data folder: it is the app's state,
 * not part of the project. The runs that make something, so that a restart picks them up: each with its job as it was
 * queued, the results of the requests already finished (stored in the project), the request it is on, and whether it
 * started. What those that are over made, until the project's own file has it (`Finished`). The requests that cost money
 * (`PaidRequest`), which outlive their runs, and what they cost until the project's ledger has it (`Due`), which outlives
 * them. And the project's failed runs (`RunQueue.failures`), so a picture whose run failed still says why after a restart.
 */
import { randomUUID } from 'node:crypto'
import { readdir, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { projectFile } from './projectFiles'
import type { ProjectDocument } from '@picreation/core'
import type { GenerateRequest, JobState, Made } from '@picreation/plugin-api'
import type { Job } from './backend'
import { journalScene } from './formats'
import { ledgerEntrySchema } from './ledger'
import { writeAtomic } from './project'
import { failureCode, originSchema, type FailedRun, type RunOrigin } from './runs'
import { migrateCreation, migrateSubmitted } from './shared/creationMigration'
import { sameGeneration } from './shared/delivery'
import { drawingSchema } from './shared/drawing'
import { inputSchema, readImage, recipeSchema, resultSchema, type Result } from './shared/image'
import { offerSchema, runPlacesSchema, shownPriceSchema, type RunPlaces, type ShownPrice } from './shared/places'
import { costSchema, failedStepSchema } from './shared/steps'

export interface KeptRun {
  job: Job
  results: Result[]
  /** The request it is on, counting from 0. */
  index: number
  /**
   * What finds the request again on a remote machine or a local engine that keeps its jobs; a platform's is in its
   * `PaidRequest`. An app before those kept a platform's here as well.
   */
  state?: JobState
  origin?: RunOrigin
  /** Where its edit steps may go and what they ask, as it was started (`TaskCall.named`). */
  named?: RunPlaces
  /** What the person was shown that making its pictures costs, null for nothing, for a run held to that as it sends each. */
  told?: ShownPrice | null
  /** The press that started it with others, which stop together where they cost more than that. */
  press?: string
  /** It is left out when its shot has a picture by the time it starts (`SpendRequest.missing`). */
  missing?: true
  /** It started: the request it is on may have been sent, which without `state` nothing can find again. */
  sent?: true
}

/**
 * Results a run or a fetched job put on card `node`, whose write to the project's file has yet to succeed: without them
 * a crash or a full disk then would lose what was paid for. The card shows the first of the `shown` ones.
 */
export interface Finished {
  node: string
  results: Result[]
  shown: number
}

const readRecipe = (recipe: unknown) => journalScene(migrateCreation(recipe), 'read')

// A failed run's comparison key also holds a recipe, with count zero, so it is not itself a run or a result.
function mapRecord(record: unknown, change: (recipe: unknown) => unknown): unknown {
  if (typeof record !== 'object' || !record || !('recipe' in record)) return record
  const recipe = change(record.recipe)
  return recipe === record.recipe ? record : { ...record, recipe }
}

const migrateRecord = (record: unknown) => mapRecord(record, readRecipe)
const storeRecipe = (recipe: unknown) => journalScene(recipe, 'write')
const storeRecord = (record: unknown) => mapRecord(record, storeRecipe)

function storeRun(run: KeptRun | Finished) {
  const job = 'job' in run ? storeRecord(run.job) : undefined
  let results: unknown[] | undefined
  for (const [i, result] of run.results.entries()) {
    if (!result.made) continue
    const made = storeRecord(result.made)
    if (made !== result.made) (results ??= run.results.slice())[i] = { ...result, made }
  }
  if (!results && (!('job' in run) || job === run.job)) return run
  return { ...run, ...(job !== undefined && { job }), ...(results && { results }) }
}

// Migrate the record before checking the complete result, including restrictions on its linked files.
const savedResults = z.array(
  z.preprocess((result) => {
    if (typeof result !== 'object' || !result || !('made' in result)) return result
    const made = migrateRecord(result.made)
    return made === result.made ? result : { ...result, made }
  }, resultSchema),
)

const jobSchema = z.object({
  node: z.string(),
  recipe: z.preprocess(readRecipe, recipeSchema),
  drawing: drawingSchema.optional(),
  ownPrompt: z.string().optional(),
  followed: z.string().optional(),
  ownNegative: z.string().optional(),
  inputs: z.array(inputSchema),
  cast: resultSchema.shape.made.unwrap().shape.cast,
  skip: z.int().optional(),
  bound: z
    .object({
      on: z.string(),
      plugin: z.string(),
      cloud: z.boolean(),
      machine: z.string().optional(),
      cost: costSchema.optional(),
      design: z.string().optional(),
    })
    .optional(),
})

const keptSchema = z.object({
  job: jobSchema,
  results: savedResults,
  index: z.int().min(0),
  state: z.json().optional(),
  origin: originSchema.optional(),
  named: runPlacesSchema.optional(),
  told: shownPriceSchema.nullable().optional(),
  missing: z.literal(true).optional(),
  press: z.string().optional(),
  sent: z.literal(true).optional(),
})

const finishedSchema = z.object({ node: z.string(), results: savedResults, shown: z.int().min(0) })

const isObject = (value: unknown) => typeof value === 'object' && value !== null

/** The platform a request went to: its backend and the plugin that offers it, its name, and its own page of requests. */
const platformSchema = z.object({ backend: z.string(), plugin: z.string(), platform: z.string(), page: z.string().optional() })
export type Platform = z.infer<typeof platformSchema>

/** What an engine takes for an edit step from its card's recipe (`sampling` in backend.ts). */
const drawnSchema = recipeSchema.pick({
  prompt: true,
  negative: true,
  model: true,
  tier: true,
  vae: true,
  loras: true,
  sampler: true,
  scheduler: true,
  steps: true,
  cfg: true,
  shift: true,
})

/** What a request asked for, without the folder it wrote into, which is gone by the time it is read again. */
type Asked = Omit<GenerateRequest, 'dir' | 'preview'>

const stepFromSchema = failedStepSchema.omit({ id: true }).extend({ recipe: drawnSchema.nullable() })
export type StepFrom = z.infer<typeof stepFromSchema>

// Local 3D jobs never have a platform order, including in older versions of the journal.
const localScene = (kind?: string) => kind === 'model3d' || kind === 'scene3d'

const paidSchema = z
  .object({
    id: z.string().min(1),
    /**
     * `sending`: it is leaving, and no answer came yet. `sent`: the platform has it, and a run waits for it.
     * `unknown`: it left, and whether the platform got it is not known. `lost`: no run waits for it any more.
     * `cancelling` and `stopped`: the person called it off, and the platform has yet to say that it is cancelled, or never
     * did. `made`: an edit step's, whose files wait in `made` for the rest of its step. `completed`, `expired` and
     * `failed`: over, and kept for the person to read; what an `expired` one made cannot be had any more.
     */
    status: z.enum(['sending', 'sent', 'unknown', 'lost', 'cancelling', 'stopped', 'made', 'completed', 'expired', 'failed']),
    /** When it came to this, in ms since the epoch. */
    at: z.int().nonnegative(),
    /** Unknown for a job from an app that did not keep it, until the backend of its model is there. */
    to: platformSchema.optional(),
    /** What it is for, as the ledger titles it, and the card it is for. */
    title: z.string(),
    node: z.string().optional(),
    origin: originSchema.optional(),
    /**
     * A generation's request `index`, or one of edit step `step`, which `key` tells from the step's others. `from` is what
     * the step read and drew with, its card's recipe among it when that has one: once any of it changed, the step asks for
     * something else.
     */
    of: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('generate'), job: jobSchema, index: z.int().min(0) }),
        z.object({ kind: z.literal('step'), step: z.string(), key: z.string(), from: stepFromSchema }),
      ])
      .optional(),
    /** As it was sent, less the folder it wrote into. */
    request: z.preprocess(migrateSubmitted, z.custom<Asked>(isObject)).optional(),
    /** About what it costs. */
    cost: costSchema.optional(),
    /** Its platform made it, so what it cost is in the ledger; see `Followed.owed`. */
    charged: z.literal(true).optional(),
    /** Its platform answered that it is over, with nothing made: `charged` for all the same, or perhaps so. */
    empty: z.literal(true).optional(),
    /** What finds it again at the platform (`JobContext.submitted`). */
    state: z.json().optional(),
    /** What it made, each file an asset of the project. */
    made: z.custom<Made>((made) => isObject(made) && Array.isArray((made as Made).outputs)).optional(),
    /** It is lost because its plugin stopped, so it goes on by itself once the plugin is back. */
    gone: z.literal(true).optional(),
    /** It was made after the person had called it off, which they have yet to be told. */
    late: z.literal(true).optional(),
  })
  .refine(({ of, request, made }) => {
    return (
      request?.meshes === undefined &&
      request?.meshPlacements === undefined &&
      made?.mesh === undefined &&
      !localScene(request?.creation?.studio?.kind) &&
      !(of?.kind === 'generate' && localScene(of.job.recipe.creation?.studio?.spec.kind))
    )
  })
/** One request that costs money, from before it leaves until its platform's final answer; see paid.ts. */
export interface PaidRequest extends Omit<z.infer<typeof paidSchema>, 'of'> {
  of?: { kind: 'generate'; job: Job; index: number } | { kind: 'step'; step: string; key: string; from: StepFrom }
}

/** The ledger's entry of what paid request `request` cost, which a full disk or a crash can keep from the ledger. */
const dueSchema = ledgerEntrySchema.required({ request: true })
export type Due = z.infer<typeof dueSchema>

const failedSchema = z.object({
  node: z.string(),
  kind: z.enum(['generate', 'steps']),
  message: z.string(),
  code: failureCode.optional(),
  detail: z.string().optional(),
  step: failedStepSchema.optional(),
  until: z.string().optional(),
  retry: offerSchema.optional(),
  stopped: z
    .object({
      why: z.string(),
      of: z.array(z.object({ node: z.string(), left: z.int(), unit: z.string(), price: shownPriceSchema, told: costSchema.optional() })),
      missing: z.literal(true).optional(),
    })
    .optional(),
  instead: offerSchema.optional(),
  lane: z.object({ id: z.string(), slots: z.int().min(1) }).optional(),
  from: z.preprocess(migrateRecord, z.json()).optional(),
  interrupted: z.literal(true).optional(),
  request: z.string().optional(),
  partial: z.object({ made: z.int(), of: z.int() }).optional(),
}) satisfies z.ZodType<FailedRun>

/** What an unreleased build kept of a job at a platform beside its run, and of one that was cancelled. */
const lookupSchema = platformSchema.extend({ reference: z.object({ operation: z.string(), id: z.string() }).optional() })
const cancellationSchema = z.object({
  id: z.string().min(1),
  account: z.string().min(1),
  node: z.string(),
  platform: z.string(),
  at: z.int().nonnegative(),
  status: z.enum(['cancelling', 'unknown', 'cancelled', 'failed', 'completed']),
  lookup: lookupSchema.optional(),
})

const entrySchema = z.union([
  keptSchema
    .extend({ lookup: lookupSchema.optional() })
    .refine(({ job, lookup }) => !lookup || !localScene(job.recipe.creation?.studio?.spec.kind)),
  z.object({ finished: finishedSchema }),
  z.object({ failed: failedSchema }),
  z.object({ paid: paidSchema }),
  z.object({ due: dueSchema }),
  z.object({ cancellation: cancellationSchema }),
])

/** What `cancellation` tells of its request, whose job only its reference finds again; none once it was cancelled. */
function cancelledRequest({ id, account, node, platform, at, status, lookup }: z.infer<typeof cancellationSchema>): PaidRequest[] {
  if (status === 'cancelled') return []
  const { reference, ...to } = lookup ?? { backend: '', plugin: '', platform }
  return [
    {
      id,
      at,
      node,
      to,
      title: '生成',
      status: status === 'completed' || status === 'failed' ? status : 'stopped',
      origin: { actor: 'user', account },
      ...(reference ? { state: { operation: reference.operation, job: { id: reference.id } } } : {}),
    },
  ]
}

/** `request` as the app finds it when it starts again: one cut off as it left, or as it was called off, ended there. */
function cutOff(request: PaidRequest): PaidRequest {
  if (request.status === 'sending') return { ...request, status: 'unknown' }
  return request.status === 'cancelling' ? { ...request, status: 'stopped' } : request
}

/** Whether the card of `made` is in `document` without what was made for it. */
export function lacks(document: ProjectDocument, made: Finished): boolean {
  const listed = readImage(document.nodes[made.node])?.results
  return !!listed && !made.results.every((result) => listed.some((r) => sameGeneration(r, result)))
}

/** What the name of a file kept as it was damaged has after the file's own (`KeptRuns.open`). */
const DAMAGED = '.damaged-'

/** Before each entry of the file: none of these stands so in a prompt, whose quotes are escaped. */
const ENTRY = /(?=\{"(?:job|finished|failed|paid|due|cancellation)":)/

/**
 * The entries in `text` that is no JSON as a whole, such as a list cut short, each read by itself, and what of it could
 * not be read: '' for an end that is missing, with whatever came after.
 */
function readable(text: string): { entries: unknown[]; lost: string[] } {
  const entries: unknown[] = []
  const lost: string[] = []
  /** What stands outside the entries is lost but for what parts them: whether there was any. */
  const drop = (between: string) => /[^\s,[\]]/.test(between) && lost.push(between) > 0
  let isCut = false
  // Each from its own start on, so a quote missing in one leaves those after it whole.
  for (const part of text.split(ENTRY)) {
    let [read, from, depth] = [0, 0, 0]
    // A string is one token, so the braces in a prompt count for nothing.
    for (const { 0: token, index } of part.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
      if (token === '{' && depth++ === 0) {
        from = index
        drop(part.slice(read, from))
      }
      if (token !== '}' || depth === 0 || --depth > 0) continue
      const entry = part.slice(from, index + 1)
      read = index + 1
      try {
        entries.push(JSON.parse(entry))
      } catch {
        lost.push(entry)
      }
    }
    isCut = drop(part.slice(read)) || isCut
  }
  if (isCut || !text.trimEnd().endsWith(']')) lost.push('')
  return { entries, lost }
}

/**
 * Whether `entry`, which could not be read, may have been of a request that a platform charges for: only what a run, its
 * results or its failure is kept as surely is not, but for a run of an unreleased build, which kept its job beside it,
 * and for one that damage runs together with a paid request after it, whose platform or purpose still stands in it.
 */
const mayBill = (entry: string): boolean => !/^\{"(job|finished|failed)":/.test(entry) || /"(lookup|to|of)":\{/.test(entry)

/** What the name of the file that takes a damaged one's place has after that one's, until it does. */
const NEXT = '.next'

/** The names of what stands beside `file` as it was damaged. */
async function besideOf(file: string): Promise<string[]> {
  const there = await readdir(dirname(file)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return there.filter((name) => name.startsWith(basename(file) + DAMAGED))
}

/** Where the damaged `file` was put as the app was killed before the new one took its place; undefined when it was not. */
async function takenAside(file: string): Promise<string | undefined> {
  const names = await besideOf(file)
  const name = names.find((name) => names.includes(name + NEXT))
  return name && join(dirname(file), name)
}

export class KeptRuns {
  readonly #file: string
  /** By node: a node runs one thing at a time. */
  readonly #runs: Map<string, KeptRun>
  readonly #finished = new Set<Finished>()
  #failures: FailedRun[] = []
  readonly #paid = new Map<string, PaidRequest>()
  /** The paid requests the app was stopped on before it knew whether they arrived. */
  readonly #cut = new Set<string>()
  /** By request. */
  readonly #due = new Map<string, Due>()
  #saving: Promise<void> = Promise.resolve()
  #unsaved = false
  /** Where the file goes as it was damaged, before the next write takes its place. */
  #aside: string | undefined
  #lost: { mayBill: boolean } | undefined

  private constructor(file: string) {
    this.#file = file
    this.#runs = new Map()
  }

  /** The file in the data folder `dataDir` that keeps the runs of the project in `project`. */
  static fileOf(dataDir: string, project: string): string {
    return projectFile(dataDir, 'runs', project)
  }

  /**
   * Gives the project now in `to` the runs and failures kept in the data folder `dataDir` for the one that was in
   * `from`, which moved there; with none kept, nothing changes. A damaged file put beside goes along, as it is all there
   * is when the app was killed before the new one took its place. Only for a project not open, whose runs nothing saves.
   */
  static async move(dataDir: string, from: string, to: string): Promise<void> {
    const [old, file] = [KeptRuns.fileOf(dataDir, from), KeptRuns.fileOf(dataDir, to)]
    const beside = await besideOf(old)
    await rename(old, file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    for (const name of beside) await rename(join(dirname(old), name), file + name.slice(basename(old).length))
  }

  /** Deletes what is kept in the data folder `dataDir` for the project that was in `project`, which is gone for good. */
  static async drop(dataDir: string, project: string): Promise<void> {
    const file = KeptRuns.fileOf(dataDir, project)
    await rm(file, { force: true })
    const beside = await besideOf(file)
    await Promise.all(beside.map((name) => rm(join(dirname(file), name), { force: true })))
  }

  /**
   * `read`s the runs kept in `file` for the project to go on with. A damaged file then stays beside the new one, which is
   * written at once, as what was given up may be a request a platform charges for; the next opening finds nothing
   * damaged. Where that cannot be written, as on a full disk, `trouble` hears why: the damaged file stays as it is, for
   * the next write to try again.
   */
  static async open(file: string, trouble: (error: unknown) => void): Promise<KeptRuns> {
    const kept = await KeptRuns.read(file, trouble)
    if (kept.#aside !== undefined) await kept.#save().catch(trouble)
    return kept
  }

  /**
   * Reads the runs kept in `file`, which it leaves as it is; none when it is not there. What cannot be read of it, as the
   * file is damaged or an older app kept a run differently, is reported to `trouble` and given up (`lost`), so the project
   * still opens, with the runs that can be read.
   */
  static async read(file: string, trouble: (error: unknown) => void): Promise<KeptRuns> {
    let aside: string | undefined
    const text = await readFile(file, 'utf8').catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      aside = await takenAside(file)
      return aside === undefined ? '[]' : readFile(aside, 'utf8')
    })
    let entries: unknown[]
    const kept = new KeptRuns(file)
    let whole = true
    const gaveUp = (error: unknown, ...lost: string[]) => {
      whole = false
      if (lost.length) kept.#lost = { mayBill: lost.some(mayBill) || !!kept.#lost?.mayBill }
      trouble(error)
    }
    try {
      const list: unknown = JSON.parse(text)
      if (!Array.isArray(list)) throw new Error(`${file} holds no list of runs`)
      entries = list
    } catch (error) {
      const found = readable(text)
      entries = found.entries
      gaveUp(error, ...found.lost)
    }
    for (const entry of entries) {
      const read = entrySchema.safeParse(entry)
      if (!read.success) gaveUp(read.error, JSON.stringify(entry))
      else if ('finished' in read.data) kept.#finished.add(read.data.finished)
      else if ('failed' in read.data) kept.#failures.push(read.data.failed)
      else if ('due' in read.data) kept.owe(read.data.due)
      else if ('paid' in read.data) {
        const { paid } = read.data
        kept.#paid.set(paid.id, cutOff(paid))
        if (paid.status === 'sending') kept.#cut.add(paid.id)
      } else if ('cancellation' in read.data)
        for (const request of cancelledRequest(read.data.cancellation)) kept.#paid.set(request.id, request)
      else {
        const { lookup, ...run } = read.data
        kept.#runs.set(run.job.node, run)
        if (!lookup || run.state === undefined) continue
        const { reference: _, ...to } = lookup
        const { node } = run.job
        const { state, origin } = run
        const of = { kind: 'generate' as const, job: run.job, index: run.index }
        const id = randomUUID()
        kept.#paid.set(id, { id, status: 'sent', at: Date.now(), to, title: '生成', node, of, state, ...(origin ? { origin } : {}) })
      }
    }
    if (!whole) kept.#aside = aside ?? `${file}${DAMAGED}${randomUUID()}`
    return kept
  }

  list(): KeptRun[] {
    return [...this.#runs.values()]
  }

  /** The requests that cost money, in the order they were made. */
  paid(): PaidRequest[] {
    return [...this.#paid.values()]
  }

  /** Whether something in the file could not be read, and a request that a platform charges for may have been among it. */
  get lost(): { mayBill: boolean } | undefined {
    return this.#lost
  }

  /** Whether the app was stopped as paid request `id` left, in the run before this one. */
  wasCut(id: string): boolean {
    return this.#cut.has(id)
  }

  /** What is on its card and may not be in the project's file yet. */
  finished(): Finished[] {
    return [...this.#finished]
  }

  /**
   * Keeps `made`, now on its card, until `written`. In the same write its node's run is forgotten, when `run`, and so is
   * the paid request `paid`, which it came from.
   */
  finish(made: Finished, { run = false, paid }: { run?: boolean; paid?: string | undefined }): Promise<void> {
    this.#finished.add(made)
    if (run) this.#runs.delete(made.node)
    if (paid !== undefined) this.#paid.delete(paid)
    return this.#save()
  }

  /** The project's file has `made`, or nothing is to have it any more. */
  written(made: Finished): Promise<void> {
    this.#finished.delete(made)
    return this.#save()
  }

  /** Keeps paid request `request` as it is now. */
  keepPaid(request: PaidRequest): Promise<void> {
    this.#paid.set(request.id, request)
    return this.#save()
  }

  /** Forgets the paid requests `ids`, which are over. */
  releasePaid(...ids: string[]): Promise<void> {
    const known = ids.filter((id) => this.#paid.delete(id))
    return known.length ? this.#save() : this.#saving
  }

  /** What is not known to be in the ledger. */
  due(): Due[] {
    return [...this.#due.values()]
  }

  /** Keeps `entry` until it is `booked`, from the next write on: until then its paid request is kept as charged. */
  owe(entry: Due): void {
    this.#due.set(entry.request, entry)
  }

  /** The ledger has what `request` cost. The next write leaves it out; the ledger takes no second entry of it meanwhile. */
  booked(request: string): void {
    this.#due.delete(request)
  }

  /** The failed runs, as `fail` was last given them. */
  failures(): FailedRun[] {
    return this.#failures
  }

  /** Keeps `failures` in place of the failed runs kept; the file is written only when they changed. */
  fail(failures: FailedRun[]): Promise<void> {
    if (JSON.stringify(failures) === JSON.stringify(this.#failures)) return this.#saving
    this.#failures = failures
    return this.#save()
  }

  /** Keeps a node's run as it is now, in one write with letting go of the paid request `done`, whose results it has. */
  set(run: KeptRun, done?: string): Promise<void> {
    this.#runs.set(run.job.node, run)
    if (done !== undefined) this.#paid.delete(done)
    return this.#save()
  }

  /** Forgets the runs of every node `keep` says no to. */
  forget(keep: (node: string) => boolean): Promise<void> {
    const before = this.#runs.size
    for (const node of this.#runs.keys()) if (!keep(node)) this.#runs.delete(node)
    return this.#runs.size === before ? this.#saving : this.#save()
  }

  /** Waits for every save asked for so far. */
  saved(): Promise<void> {
    return this.#saving
  }

  /** The last write failed, so the file lacks what changed; `save` writes it all again. */
  get unsaved(): boolean {
    return this.#unsaved
  }

  save(): Promise<void> {
    return this.#save()
  }

  /** Saves one after another, so an older list never lands after a newer one. */
  #save(): Promise<void> {
    const data = JSON.stringify([
      ...Array.from(this.#runs.values(), storeRun),
      ...this.finished().map((finished) => ({ finished: storeRun(finished) })),
      ...this.#failures.map((failed) => {
        const from = storeRecord(failed.from)
        return { failed: from === failed.from ? failed : { ...failed, from } }
      }),
      ...this.paid().map((paid) => ({ paid })),
      ...this.due().map((due) => ({ due })),
    ])
    const saved = this.#saving.then(() => this.#write(data))
    this.#saving = saved.then(
      () => void (this.#unsaved = false),
      () => void (this.#unsaved = true),
    )
    return saved
  }

  /** Writes `data` to the file, one that was damaged first put `#aside`: only once the new one is whole beside it (`takenAside`). */
  async #write(data: string): Promise<void> {
    const aside = this.#aside
    if (aside === undefined) return writeAtomic(this.#file, data)
    await writeAtomic(aside + NEXT, data)
    await rename(this.#file, aside).catch((error: NodeJS.ErrnoException) => {
      // Put there already, before the write of the new one was cut short.
      if (error.code !== 'ENOENT') throw error
    })
    await rename(aside + NEXT, this.#file)
    this.#aside = undefined
  }
}
