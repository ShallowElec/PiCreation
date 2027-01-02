/**
 * The edit steps plugins contribute, as the kernel checks and runs them. A stored step's kind names its plugin and the
 * step (`<plugin>:<step>`). The plugin's process plans and runs it (target `editStep:<step>`) and asks the kernel for
 * the redraws and engine calls a run makes, under the run's id, so they end with the run and are cancelled with it, and
 * what they cost is what the run is charged. Files pass by path, and everything a run writes lies in a folder of its
 * own, which goes once its outputs are stored.
 */
import type { Change, NodeRecord } from '@picreation/core'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  assetFields,
  fieldBlocker,
  settingsSchema,
  stepTitles,
  type CheckResult,
  type Cost,
  type Drawn,
  type EditStepContribution,
  type Made,
  type Progress,
  type RedrawRequest,
  type StepCall,
  type StepMade,
  type StepMedia,
  type TaskRequest,
} from '@picreation/plugin-api'
import { explainIssues } from '@picreation/plugin-api/issues'
import { countInputPictures } from '@picreation/provider-kit'
import { ModelMissing, Starting, type Backends, type CallCheck, type RunProgress, type TaskCall } from './backend'
import { runCompute, type ComputeScope } from './computeTarget'
import type { Contributions } from './contributions'
import type { Bitmap, Codec } from './edits'
import { pastShown } from './estimate'
import type { StepRunScope } from './plugin-host/protocol'
import type { Paying } from './paid'
import { PluginError, type InvokeOptions } from './pluginHost'
import { maskBox, noted, type Redrawn } from './redraw'
import type { RequestFolders } from './requestFolders'
import { originAccount, PluginGone, RunFailure, Unwatched, type Aside, type RunOrigin } from './runs'
import { STRUCK_REASON, type Contribution } from './shared/api'
import { readImage, sumCosts, takesNoMask, type Recipe } from './shared/image'
import { dearerWords, placesShown, type EngineWait, type NamedPlace, type NamedPlaces, type ShownStep } from './shared/places'
import { because, UNKNOWN, worded } from './shared/reason'
import {
  costSchema,
  invalidSettings,
  sizeBlocker,
  type Hourly,
  type Step,
  type StepCause,
  type StepCheck,
  type Unpriced,
} from './shared/steps'
import { beyond, NOTHING, together, type Estimate, type SpendGate } from './spend'

/** A step as a picture keeps it: which plugin's step it is, and its settings, at the version they were saved at. */
export interface ContributedStep {
  id: string
  on: boolean
  /** `<plugin>:<step>`. */
  kind: string
  version: number
  settings: Record<string, unknown>
}

/** A picture or video of the project that a step reads. */
export interface StepInput {
  asset: string
  kind: 'image' | 'video'
  width: number
  height: number
  duration?: number
  fps?: number
}

/** Steps of one picture, in order, and what the first of them reads. */
export interface StepJob {
  /** The picture they are steps of. */
  node: string
  /** Null while the picture has nothing to edit yet; without an `asset`, for a check, one still to be made (`pictureToCome`). */
  input: StepInput | Omit<StepInput, 'asset'> | null
  steps: ContributedStep[]
  /** What each step that is up to date made, by its id: a check of the steps after it goes on from that, as their run would. */
  made?: ReadonlyMap<string, StepInput>
  /** The picture's own description ('' for an imported one): what a redraw draws when the step says nothing. */
  description: string
  /** The picture's recipe: its model is tried first for each engine call, and the calls' sampling starts from it. */
  recipe: Recipe
  /** The account a check is for: whose keys its engine calls would sign in with and where they run its models. */
  account?: string
  /** For a check of what a run would do: where each step goes, by its id (`TaskCall.named`), and what the person was told it costs. */
  named?: Record<string, Omit<ShownStep, 'places'> & { places: NamedPlaces }>
}

/** What a step's run made, with what the app's redraws said of the pictures among it (`Redrawn.note`). */
export interface NotedMade {
  outputs: (StepMade['outputs'][number] & { note?: string })[]
}

/** What a run of steps reports and where their outputs go. */
export interface StepHooks {
  signal: AbortSignal
  /** Who started the run, who pays for its engine calls past what it was weighed at, and whose questions its plugin asks. */
  origin: RunOrigin
  /**
   * What the budget gate weighed the run at, which its engine calls use up as they are made; none when it was not
   * weighed, as a run of the person's with no budget is not.
   */
  weighed?: Estimate
  /** What its checks said each step costs, by its id: an engine call past its step's plan leaves the later ones theirs. */
  planned?: Record<string, Estimate>
  /** Whether `step` is still to be made as its turn comes: the person may have switched it off or deleted it meanwhile. */
  wanted?(step: ContributedStep): boolean
  /** Hears what an engine call may cost as the gate lets it go, and what of that is `past` what the run was weighed at. */
  lets?(call: Estimate, past: Estimate): void
  /** How the run asks the person, so that its question holds up no other run; left out where none waits behind it. */
  aside?: Aside
  /** What its checks named as it was started, which each step's engine calls go to (`TaskCall.named`), by the step's id. */
  named: Record<string, NamedPlaces>
  progress(progress: RunProgress): void
  /**
   * Keeps what `step` made from the asset `input`, before its files are deleted, and answers what the next step reads.
   * `step` has the settings and version that ran, which differ from the saved ones when those were migrated. `spent`
   * is what the step cost, by currency, the figure to record rather than the outputs' own `cost`: what the kernel paid
   * for its engine calls, or what the plugin says its outputs cost where that is more. `producer` is who made something
   * new in it with a model, as an AI label names them; none when no model did.
   */
  store(step: ContributedStep, made: NotedMade, input: string, spent: Cost[], producer?: string): Promise<StepInput>
  /** Hears what the engine calls of `step` cost that failed after them and has nothing to store: that money is spent too. */
  failed?(step: ContributedStep, spent: Cost[]): void
  /** What follows the requests `step` makes to platforms, which cost money (paid.ts). */
  pay(step: ContributedStep): Paying
  /** The run only fetches what its steps were sent before, which costs nothing more, so nothing of it is weighed. */
  collects?: boolean
}

/** Calls `method` of edit step `step` in plugin `plugin`'s process. */
export type StepInvoke = (
  plugin: string,
  step: string,
  method: 'plan' | 'migrate' | 'run',
  args: unknown[],
  options?: InvokeOptions,
) => Promise<unknown>

/** The runs under way, as the plugins' redraws and engine calls reach them through the kernel's facade. */
export interface StepRuns {
  /** Whether `run` is a run of one of `plugin`'s steps that has not ended. */
  running(plugin: string, run: string): boolean
  redraw(plugin: string, run: string, request: RedrawRequest): Promise<Drawn[]>
  engine(plugin: string, run: string, task: string, request: TaskRequest): Promise<Made>
  /** `StepRunContext.image`, which the kernel runs, so that no plugin's process needs native code. */
  read(plugin: string, run: string, path: string): Promise<Bitmap>
  write(plugin: string, run: string, bitmap: Bitmap, path: string): Promise<void>
  resize(plugin: string, run: string, bitmap: Bitmap, width: number, height: number): Promise<Bitmap>
}

export interface EditStepsDeps {
  contributions: Pick<Contributions, 'get'>
  invoke: StepInvoke
  backends: Pick<
    Backends,
    'checkTask' | 'checkRedraw' | 'checkInstruct' | 'priceable' | 'modelOf' | 'task' | 'redraw' | 'instruct' | 'erase' | 'producer'
  >
  /** The kernel's picture codec, with writing in the format a path's extension names. */
  codec: Codec & { write(bitmap: Bitmap, path: string): Promise<void> }
  /** The file to hand on for a project asset, a picture's upright; null when the project has none of that id. */
  assetPath(asset: string): Promise<string | null>
  /** Where a run's folder is made, in its plugin's folder of calls. */
  requests: Pick<RequestFolders, 'folder'>
  /** The budget gate, which each engine call a step makes goes through. */
  spend: Pick<SpendGate, 'run'>
  /** `error`, with which a plugin said why its work failed, as the run's failure, with what the person can do about it. */
  failure(error: PluginError): Error
}

/** A plan or a migration is quick work; a plugin that takes longer is stuck, and its card says so. */
const ASK_TIMEOUT_MS = 3_000
const UNRESPONSIVE = '插件无响应'
/** Why a call its model's check refuses without a reason is not made. */
const CANNOT_RUN = '当前模型不能运行这一步：换一个模型'
/** The tasks `ctx.redraw` runs, which a plan's calls for them are checked as: on the model that runs them, tile by tile. */
const REDRAWS = new Set(['image-to-image', 'inpaint'])
/** The task `ctx.redraw` runs in instruct mode, which a plan's calls for it are checked as: at the size it draws. */
const INSTRUCT = 'instruct-edit'
/** The tasks that make nothing new: what they answer is cut from the picture they read, or says where to cut. */
const CUTTING = new Set(['remove-background', 'segment'])

const size = { width: z.int().positive(), height: z.int().positive(), duration: z.number().positive().optional() }
/** A runner's plan, as the plugin's process answers it; that process is not trusted to keep to the types. */
const planSchema = z.object({
  blocker: z.string().min(1).optional(),
  output: z.object(size),
  calls: z.array(
    z
      .object({
        task: z.string().min(1),
        ...size,
        count: z.int().min(1).max(8).optional(),
        inputPictures: z.int().min(0).optional(),
        masked: z.boolean().optional(),
        extend: z.boolean().optional(),
        mask: z.string().min(1).optional(),
        region: z.object({ x: z.int().min(0), y: z.int().min(0), width: z.int().positive(), height: z.int().positive() }).optional(),
        model: z.string().min(1).optional(),
      })
      .refine(({ region: r, width, height }) => !r || (r.x + r.width <= width && r.y + r.height <= height), {
        message: '重绘区域超出了图片',
        path: ['region'],
      }),
  ),
})
/** One engine call of a plan. */
type PlannedCall = z.infer<typeof planSchema>['calls'][number]
const madeSchema = z.object({
  outputs: z
    .array(
      z.object({
        path: z.string().min(1),
        kind: z.enum(['image', 'video']),
        width: z.int().positive(),
        height: z.int().positive(),
        duration: z.number().positive().optional(),
        fps: z.number().positive().optional(),
        seed: z.int().optional(),
        cost: costSchema.optional(),
        poster: z.string().min(1).optional(),
      }),
    )
    .min(1, '插件没有给出结果'),
})

/** A failure of the plugin's, in words for the card. */
const inside = (dir: string, file: string) => resolve(file).startsWith(resolve(dir) + sep)

/** Engine call `c` as the task the backends are asked about for `account`, drawing with `recipe` on media of `kind`. */
const taskOf = (
  c: PlannedCall,
  recipe: Recipe,
  kind: StepMedia['kind'],
  account: string | undefined,
  named: NamedPlaces | undefined,
  stepIndex?: number,
): TaskCall => ({
  task: c.task,
  ...(stepIndex === undefined ? {} : { stepIndex }),
  recipe,
  kind,
  width: c.width,
  height: c.height,
  ...(c.inputPictures === undefined ? {} : { inputPictures: c.inputPictures }),
  ...(c.model ? { model: c.model } : {}),
  ...(named ? { named } : {}),
  ...(c.duration === undefined ? {} : { duration: c.duration }),
  ...(account === undefined ? {} : { account }),
})

/** A step ready to plan or run: whose it is, and the call its runner gets. */
interface Prepared {
  plugin: string
  step: string
  contribution: Omit<EditStepContribution, 'id'>
  version: number
  /** Its settings, migrated when they were saved at an older version. */
  settings: Record<string, unknown>
  migrated: boolean
  /** The required field left empty, in the plugin's words: it is neither planned nor run, but what runs it is known. */
  lacks?: string
  call: StepCall
}

/** Why a step is not ready to plan or run, and of what kind (`StepCheck.cause`). */
interface Unready {
  blocker: string
  detail?: string
  cause?: StepCause
  /** Its settings, migrated from an older version, once they are. */
  settings?: Record<string, unknown>
}

/** What `error`, which a step's plugin answered a quick call with, says of the step. */
const unanswered = (error: unknown): Unready => {
  if (error instanceof Starting) return { blocker: error.message, cause: 'starting' }
  const { message } = error instanceof Error ? error : { message: '' }
  // These two say what became of the plugin themselves.
  return message === UNRESPONSIVE || message === STRUCK_REASON ? { blocker: message, cause: 'fault' } : faulty(because('插件出错', error))
}

/** `error`, which keeps a step from running, as its card tells it. */
function faulty(error: unknown): Unready {
  const { message: blocker, ...rest } = worded(error)
  return { blocker, ...rest, cause: 'fault' }
}

/** Resolves once `signal` ends a run that is to wait for no platform's answer (`Unwatched.now`). */
const goneOn = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const heard = () => {
      if (signal.reason instanceof Unwatched && signal.reason.now) resolve()
    }
    if (signal.aborted) heard()
    else signal.addEventListener('abort', heard, { once: true })
  })

type EngineWork<T> = (pay: Paying, stepIndex: number | undefined, reserved: Cost | undefined) => Promise<T>

/** A run under way: what its plugin may read, where it writes, and where its engine calls' progress and cancel go. */
interface RunScope {
  plugin: string
  compute: ComputeScope | undefined
  dir: string
  input: StepMedia
  assets: string[]
  recipe: Recipe
  /** What the step lacks should its model take no mask, where its engine had not told that yet (`Going.lacks`). */
  lacks: string | undefined
  /** Aborts when the run is cancelled or ends, so no engine call outlives it. */
  signal: AbortSignal
  /** Of its engine calls, which may also say that they wait for an engine (`RunProgress.waits`). */
  progress(progress: RunProgress): void
  /** How many engine calls it plans. */
  calls: number
  /** What its engine calls cost so far. */
  spent: Cost[]
  /** Who made something new in it with a model so far, as an AI label names them. */
  producer?: string
  /** The step's name, for the person. */
  name: string
  /** What is left of what the run was weighed at, shared by its steps: what its engine calls cost past it is weighed again. */
  room: Estimate
  /** What of it the steps after this one are planned to cost. */
  later: Estimate
  /** The step's known subtotal, including any previously confirmed calls, and the next request's ordinal. */
  quoted: Estimate | undefined
  next: number
  lets: (call: Estimate, past: Estimate) => void
  /** The picture whose run it is, and each call at a price nobody knows that the run was let make so far, made or not. */
  node: string
  unpriced: Unpriced[]
  named: NamedPlaces
  origin: RunOrigin
  /** Settles once the engine calls and questions so far have ended. */
  before: Promise<unknown>
  /** Asks the person (`StepHooks.aside`); a no ends the run. */
  aside: Aside
  pay: Paying
  collects: boolean
  /** Why its last engine call that failed did. */
  failed?: unknown
  /** How an engine call ended that left its paid request open, or paid for nothing: the plugin hears its words only. */
  open?: RunFailure
  /** Its engine calls that went to a platform, each resolved as it has ended, when `open` says how. */
  paying: Promise<void>[]
  /** What the redraws said of the pictures they drew (`Redrawn.note`), by their files: the plugin is not told. */
  notes: Map<string, string>
  /** What the engine said of each file its other tasks made for it, if anything. */
  heard: Map<string, string | undefined>
}

/**
 * Does `work` once `scope`'s engine calls and questions so far have ended, so that no engine works for a run that stands
 * aside for an answer (`Aside`).
 */
function inTurn<T>(scope: RunScope, work: () => Promise<T>): Promise<T> {
  const done = scope.before.then(() => {
    scope.signal.throwIfAborted()
    return work()
  })
  scope.before = done.catch(() => undefined)
  return done
}

export class EditSteps implements StepRuns {
  readonly #d: EditStepsDeps
  readonly #runs = new Map<string, RunScope>()

  constructor(deps: EditStepsDeps) {
    this.#d = deps
  }

  /** The contribution a step of `kind` runs by, or null when no plugin found declares it. */
  contribution(kind: string): EditStepContribution | null {
    const [plugin, step] = splitKind(kind)
    const entry = this.#d.contributions.get('editSteps', plugin, step)
    return entry ? { id: entry.id, ...entry.data } : null
  }

  /**
   * Why `step`'s settings cannot be saved, in words for the person; null when they can, and when they cannot be checked
   * here: its plugin is missing or off, or it was saved at another version than the plugin's, which a run migrates or
   * refuses. A required field left empty is not refused: a step is added before its fields are filled in.
   */
  settingsProblem(step: Pick<ContributedStep, 'kind' | 'version' | 'settings'>): string | null {
    const [plugin, id] = splitKind(step.kind)
    const entry = this.#d.contributions.get('editSteps', plugin, id)
    if (!entry?.enabled || step.version !== entry.data.version) return null
    const valid = settingsSchema(entry.data).safeParse(step.settings)
    return valid.success ? null : settingsMessage(entry.data, valid.error)
  }

  /**
   * What each step would do, in order: why it cannot run, the size it makes, what its engine calls cost and who runs
   * them. Each step is checked with the output of the one before it as its input, so a step after one that cannot
   * work out its output says it waits for that, unless that one is up to date (`StepJob.made`).
   */
  async check(job: StepJob): Promise<StepCheck[]> {
    let input: StepMedia | string = '图片还没有结果'
    try {
      if (job.input) input = await this.#stored(job.input)
    } catch (error) {
      // The picture they work on cannot be handed to any of them.
      return job.steps.map((step) => ({ id: step.id, ...faulty(error), costs: [] }))
    }
    const checks: StepCheck[] = []
    for (const step of job.steps) {
      const { check, output } = await this.#check(step, input, job)
      checks.push(check)
      const made = job.made?.get(step.id)
      if (step.on) input = made ? await this.#stored(made).catch((error: unknown) => worded(error).message) : output
    }
    return checks
  }

  /**
   * Runs `job`'s steps that are on, in order, each reading what the one before it made; each step's outputs are stored
   * before the next starts, so a step that fails leaves the ones before it done. One no longer `wanted` is left out.
   * Rejects with why a step cannot run.
   */
  async run(job: StepJob & { input: StepInput }, hooks: StepHooks): Promise<void> {
    const steps = job.steps.filter((s) => s.on)
    let input = job.input
    const room: Estimate = { ...(hooks.weighed ?? NOTHING) }
    const unpriced = [...room.unpriced]
    for (const [i, step] of steps.entries()) {
      if (hooks.wanted?.(step) === false) {
        // Others may have been let go on what it was to cost, so the steps after it do not have that to spend.
        Object.assign(room, beyond(room, hooks.planned?.[step.id] ?? NOTHING).left)
        continue
      }
      const path = await this.#d.assetPath(input.asset)
      if (!path) throw new Error('要编辑的图在项目里找不到了')
      const media = { ...this.#media(input), path }
      const prepared = await this.#prepare(step, media, job, hooks.origin.account)
      if ('blocker' in prepared) throw prepared.cause === 'starting' ? new Starting(prepared.blocker) : new Error(prepared.blocker)
      if (prepared.lacks !== undefined) throw new Error(prepared.lacks)
      // What its card says stops a run too, so no step starts work it cannot finish, such as a picture past the size cap.
      const plan = planSchema.safeParse(await this.#ask(prepared, 'plan', [prepared.call]))
      if (!plan.success) throw new Error(`插件出错：${explainIssues(plan.error)}`)
      const blocker = plan.data.blocker ?? sizeBlocker(plan.data.output)
      if (blocker) throw new Error(blocker)
      const progress = stepProgress({ id: step.id, index: i, count: steps.length }, hooks)
      const dir = await this.#d.requests.folder(prepared.plugin, 'step')
      const run = randomUUID()
      const ended = new AbortController()
      /** Settles once the run is back from the last question it stood aside for. */
      let back: Promise<unknown> = Promise.resolve()
      const pay = hooks.pay(step)
      const calls = plan.data.calls
      const scope: RunScope = {
        plugin: prepared.plugin,
        compute: runCompute.getStore(),
        dir,
        input: media,
        assets: Object.values(prepared.call.assets),
        recipe: job.recipe,
        lacks: fieldBlocker(prepared.contribution, prepared.settings, true) ?? undefined,
        signal: AbortSignal.any([hooks.signal, ended.signal]),
        progress: (p) => progress(p, p.waits && calls.length > 1 ? { why: p.waits.why } : p.waits),
        calls: calls.length,
        spent: [],
        name: prepared.contribution.name,
        room,
        later: together(steps.slice(i + 1).map((s) => hooks.planned?.[s.id] ?? NOTHING)),
        quoted: hooks.planned?.[step.id],
        next: 0,
        lets: (call, past) => hooks.lets?.(call, past),
        node: job.node,
        unpriced,
        named: hooks.named[step.id] ?? {},
        origin: hooks.origin,
        before: Promise.resolve(),
        aside: (ask) => {
          const answered = (hooks.aside ? hooks.aside(ask) : ask()).catch((error: unknown) => {
            // It has no place in the queue to go on in, whatever the plugin makes of the refusal.
            ended.abort(error)
            throw error
          })
          back = answered.catch(() => undefined)
          return answered
        },
        pay: async (...asked) => {
          // A step that is over orders nothing more, but one the person cancelled may have a job to call off.
          if (!hooks.signal.aborted) ended.signal.throwIfAborted()
          return pay(...asked)
        },
        collects: !!hooks.collects,
        paying: [],
        notes: new Map(),
        heard: new Map(),
      }
      const aside: Aside = (ask) => inTurn(scope, () => scope.aside(ask))
      this.#runs.set(run, scope)
      const ran = { ...step, version: prepared.version, settings: prepared.settings }
      let stored = false
      try {
        const made = await this.#d.invoke(prepared.plugin, prepared.step, 'run', [prepared.call, { run, dir } satisfies StepRunScope], {
          // Like a generation, a step's run may take as long as it takes; the user sees its progress and can cancel it.
          timeoutMs: null,
          signal: hooks.signal,
          progress: (kind, value) => kind === 'progress' && progress(value as Progress),
          // What the step spends on its plugin's own platform is the run's starter's, as its engine calls are, and so are
          // the questions it asks.
          ...(scope.origin.account === undefined ? {} : { account: scope.origin.account }),
          aside,
          spend: ({ signal, ...spend }) => {
            scope.producer ??= scope.plugin
            return this.#d.spend.run({
              ...scope.origin,
              ...spend,
              aside,
              signal: signal ? AbortSignal.any([scope.signal, signal]) : scope.signal,
            })
          },
        })
        // While a question the plugin did not wait for is open, the next step would work without a place in the queue.
        await back
        scope.signal.throwIfAborted()
        const valid = validMade(made, dir)
        stored = true
        const outputs = valid.outputs.map((o) => {
          // A plugin may have made its output from several of the engine's files, so what was said of any may be of it.
          const heard = scope.heard.has(o.path) ? [scope.heard.get(o.path)] : scope.heard.values()
          return { ...o, ...noted([scope.notes.get(o.path), ...heard]) }
        })
        input = await hooks.store(ran, { outputs }, input.asset, charged(scope.spent, valid), scope.producer)
      } catch (error) {
        if (error instanceof PluginGone) {
          // Before the end below: a job at a platform is not called off because the step's own plugin went.
          ended.abort(error)
          // What that job may cost is known as its call ends, within the time a platform is given for that.
          await Promise.race([Promise.all(scope.paying), goneOn(hooks.signal)])
        }
        if (!stored) hooks.failed?.(ran, sumCosts(scope.spent))
        throw this.#why(scope, error)
      } finally {
        // A call the plugin left running would go on spending, and writing into a folder that is about to go.
        ended.abort(new Error('这次编辑已经结束'))
        this.#runs.delete(run)
        await rm(dir, { recursive: true, force: true })
      }
    }
  }

  /**
   * Why a run failed with `error`. Its plugin hears of an engine call that failed in words alone, so where it passes them
   * on, the failure is the call's own, which says what can be done about it; `UNKNOWN` is anyone's, and tells of no call.
   * Whatever it says, a paid request left open is told of.
   */
  #why({ failed, open, calls, named, quoted }: RunScope, error: unknown): unknown {
    const words = error instanceof Error && error.message !== UNKNOWN ? error.message : undefined
    const passedOn = failed !== undefined && worded(failed).message === words
    const cause = open ?? (passedOn ? failed : error)
    if (cause instanceof PluginError) return this.#d.failure(cause)
    if (!(cause instanceof RunFailure) || !(cause.retry ?? cause.instead) || calls < 2) return cause
    const { detail, retry: { to, places } = {} } = cause
    // An old plan can discover a price only when it has made its inputs. Ask for just that missing
    // approval, retaining the other calls and showing the confirmed subtotal for the whole step.
    for (const [key, place] of Object.entries(places ?? {})) {
      const prior = named[key]
      if (!prior?.paid?.calls) continue
      const [entry] = Object.entries(place.paid?.calls ?? {})
      if (!entry || !quoted || prior.backend !== place.backend || prior.model !== place.model || prior.tier !== place.tier)
        return new RunFailure(cause.message, { detail })
      const [index, quote] = entry
      const before = prior.paid.calls[index]
      if (!quote.cost || !before || before.cost) return new RunFailure(cause.message, { detail })
      const costs = sumCosts([...quoted.cost, quote.cost])
      const paid = { calls: { ...prior.paid.calls, [index]: quote } }
      const retry = retryAt(to, costs, { ...named, [key]: { ...prior, paid } })
      return new RunFailure(dearerWords({ why: '运行前未显示这次调用的价格' }, costs), { detail, ...retry })
    }
    // What one of several calls would cost is not what the step would.
    return new RunFailure(cause.message, { detail, ...(places ? { retry: { ...(to === undefined ? {} : { to }), places } } : {}) })
  }

  running(plugin: string, run: string): boolean {
    return this.#runs.get(run)?.plugin === plugin
  }

  /** A redraw for a run, through the app's redraw service; what it draws is written into the run's folder. */
  async redraw(plugin: string, run: string, r: RedrawRequest): Promise<Drawn[]> {
    const scope = this.#scope(plugin, run)
    const { codec } = this.#d
    const files = runFiles(scope)
    const [input, mask] = await Promise.all([codec.read(readable(files, r.input)), r.mask ? codec.read(readable(files, r.mask)) : null])
    const account = originAccount(scope.origin)
    const on = { width: input.width, height: input.height, ...(r.model ? { model: r.model } : {}) }
    if (r.mode === 'erase') {
      if (!mask) throw new Error('擦除需要选区')
      const { recipe, named, signal, progress } = scope
      const erased = (pay: Paying) => this.#d.backends.erase(recipe, account, r.model, named, { input, mask }, codec, signal, progress, pay)
      const call = { task: 'erase', ...on }
      return this.#keep(scope, call, [await this.#paid(scope, call, erased)])
    }
    const ask = { input, mask, prompt: r.prompt, seed: r.seed, ...(r.count ? { count: r.count } : {}) }
    const call: PlannedCall = {
      task: r.mode === 'instruct' ? INSTRUCT : r.mask ? 'inpaint' : 'image-to-image',
      ...on,
      ...(r.count ? { count: r.count } : {}),
      ...(r.mask ? { mask: r.mask } : {}),
      ...(r.mode === 'extend' ? { extend: true } : {}),
    }
    const drawn = await this.#paid(scope, call, (pay) =>
      r.mode === 'instruct'
        ? this.#d.backends.instruct(scope.recipe, account, r.model, scope.named, ask, codec, scope.signal, scope.progress, pay)
        : this.#d.backends.redraw(
            scope.recipe,
            account,
            { model: r.model, named: scope.named, extend: call.extend, lacks: scope.lacks },
            { ...ask, strength: r.strength, ...(r.feather === undefined ? {} : { feather: r.feather }) },
            codec,
            scope.signal,
            scope.progress,
            pay,
          ),
    )
    // A redraw with no model of its own is the picture's model's, but the app chooses who follows an instruction.
    const model = r.model ?? (r.mode === 'instruct' ? undefined : scope.recipe.model)
    return this.#keep(scope, { ...call, ...(model ? { model } : {}) }, drawn)
  }

  /** Counts what `drawn`, the pictures `call` made, cost towards the run's, and writes them into its folder. */
  async #keep(scope: RunScope, call: PlannedCall, drawn: Redrawn[]): Promise<Drawn[]> {
    const { recipe, named } = scope
    const account = originAccount(scope.origin)
    scope.spent.push(...drawn.flatMap((d) => (d.cost ? [d.cost] : [])))
    scope.producer ??= this.#d.backends.producer({ ...call, recipe, named, ...(account ? { account: account.id } : {}) })
    scope.signal.throwIfAborted()
    return Promise.all(
      drawn.map(async ({ bitmap, seed, cost, note }) => {
        const file = join(scope.dir, `drawn-${randomUUID()}.png`)
        await writeFile(file, await this.#d.codec.encode(bitmap))
        if (note !== undefined) scope.notes.set(file, note)
        return { file, width: bitmap.width, height: bitmap.height, ...(seed === undefined ? {} : { seed }), ...(cost ? { cost } : {}) }
      }),
    )
  }

  /** Any other engine task for a run, through the backends; it writes into a folder inside the run's. */
  async engine(plugin: string, run: string, task: string, r: TaskRequest): Promise<Made> {
    const scope = this.#scope(plugin, run)
    const files = runFiles(scope)
    for (const file of r.media ?? []) readable(files, file)
    const dir = await mkdtemp(join(scope.dir, 'engine-'))
    const account = originAccount(scope.origin)
    const call = {
      task,
      recipe: scope.recipe,
      named: scope.named,
      kind: scope.input.kind,
      width: r.width ?? scope.input.width,
      height: r.height ?? scope.input.height,
      ...(r.model ? { model: r.model } : {}),
      ...(r.media ? { media: r.media } : {}),
      ...(r.prompt === undefined ? {} : { prompt: r.prompt }),
      ...(r.params ? { params: r.params } : {}),
      ...((r.duration ?? scope.input.duration) === undefined ? {} : { duration: r.duration ?? scope.input.duration }),
      ...(r.seed === undefined ? {} : { seed: r.seed }),
      ...(account ? { account: account.id, accountName: account.name } : {}),
    }
    const planned: PlannedCall = {
      task,
      width: call.width,
      height: call.height,
      inputPictures: !scope.collects && call.media ? await countInputPictures(call.media) : 0,
      ...(call.duration === undefined ? {} : { duration: call.duration }),
      ...(r.model ? { model: r.model } : {}),
    }
    const made = await this.#paid(scope, planned, (pay, stepIndex, reserved) =>
      this.#d.backends.task(
        { ...call, ...(stepIndex === undefined ? {} : { stepIndex }), ...(reserved && { reserved }) },
        dir,
        scope.signal,
        scope.progress,
        pay,
      ),
    )
    if (made.cost) scope.spent.push(made.cost)
    for (const { file } of made.outputs) scope.heard.set(file, made.note)
    if (!CUTTING.has(task)) scope.producer ??= this.#d.backends.producer(call)
    return made
  }

  /** Makes engine call `call` of a run by `work`, once its calls and questions before that have ended (`#pay`). */
  #paid<T>(scope: RunScope, call: PlannedCall, work: EngineWork<T>): Promise<T> {
    return inTurn(scope, () =>
      // An engine call arrives from the plugin process, outside the context of its originating run.
      runCompute
        .run(scope.compute, () => this.#pay(scope, call, work))
        .catch((error: unknown) => {
          scope.failed = error
          throw error
        }),
    )
  }

  /**
   * Makes engine call `call` of a run by `work`, through the budget gate as the run's starter's. The call is checked as
   * it is made, not as its plan said, since the plugin is not trusted to keep to the plan; what it costs is taken out of
   * what the run was weighed at, but for what the steps after it are planned to cost, and only what is past that is
   * weighed on its own: past the budget or what the starter may spend, the person is asked, and a no fails the run with
   * why. So is one at a price nobody knows that the run was not weighed with, and one whose check refuses it is not made.
   * The gate weighs it only once who would run it has started, which it waits for before its turn at the gate,
   * where the wait would hold up every other request. A yes adds the call to what the run was weighed at, and it
   * is checked again, as its price may have changed until the run had its place back. It is made once the gate
   * is done with it, as the run counts what it may cost from there on, and records what it did.
   */
  async #pay<T>(scope: RunScope, call: PlannedCall, work: EngineWork<T>): Promise<T> {
    const { recipe, input, origin, signal, named } = scope
    const stepIndex = scope.calls > 1 ? scope.next++ : undefined
    let reserved: Cost | undefined
    const made = async () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      try {
        const pay: Paying = (...asked) => {
          scope.paying.push(promise)
          return scope.pay(...asked)
        }
        return await work(pay, stepIndex, reserved)
      } catch (error) {
        if (error instanceof RunFailure && (error.request ?? error.code === 'expired')) scope.open = error
        throw error
      } finally {
        resolve()
      }
    }
    if (scope.collects) return made()
    const by = origin.account === undefined ? {} : { account: origin.account }
    const asked = REDRAWS.has(call.task)
      ? { recipe: call.model ? { ...recipe, model: call.model } : recipe, ...by }
      : taskOf(call, recipe, input.kind, origin.account, named, stepIndex)
    let agreed = NOTHING
    let stood: boolean
    do {
      stood = false
      let [costs, past] = [NOTHING, NOTHING]
      await this.#d.spend.run({
        ...origin,
        kind: 'spend',
        title: `${scope.name}调用估算之外的模型`,
        signal,
        aside: (ask) => {
          stood = true
          return scope.aside(ask)
        },
        more: { node: scope.node, weighed: { cost: scope.room.cost, unpriced: [...scope.unpriced] }, unplanned: true },
        priceable: (signal) => this.#d.backends.priceable(asked, signal, scope.progress, call.count),
        estimate: async () => {
          const checked = await this.#price(call, recipe, origin.account, runFiles(scope), input.kind, named, stepIndex)
          if (!checked.ok) throw new Error(checked.reason ?? CANNOT_RUN)
          // The backend refuses a dearer call with its offer. A file can change while the gate waits, so
          // dispatch also has to fit what was reserved, not just what the person originally saw.
          costs = checked.dearer ? NOTHING : callEstimate(call, checked)
          reserved = checked.dearer || checked.hourly?.length ? undefined : checked.cost
          const { past: over, left } = beyond(scope.room, costs)
          const theirs = beyond(beyond(scope.room, scope.later).past, beyond(left, scope.later).past).past
          Object.assign(scope.room, together([left, theirs]))
          past = together([over, theirs])
          scope.unpriced.push(...past.unpriced)
          return past.cost
        },
        unpriced: () => past.unpriced,
        spend: async () => {
          scope.lets(beyond(agreed, costs).past, past)
          if (stood) {
            Object.assign(scope.room, together([scope.room, costs]))
            agreed = costs
          }
          return []
        },
      })
    } while (stood)
    return made()
  }

  async read(plugin: string, run: string, path: string): Promise<Bitmap> {
    return this.#d.codec.read(readable(runFiles(this.#scope(plugin, run)), path))
  }

  /** Writes into the run's folder only, as a run's outputs are taken from there. */
  async write(plugin: string, run: string, bitmap: Bitmap, path: string): Promise<void> {
    const { dir } = this.#scope(plugin, run)
    if (!inside(dir, path)) throw new Error('编辑步骤只能写进它自己的文件夹')
    await this.#d.codec.write(bitmap, path)
  }

  async resize(plugin: string, run: string, bitmap: Bitmap, width: number, height: number): Promise<Bitmap> {
    this.#scope(plugin, run)
    return this.#d.codec.resize(bitmap, width, height)
  }

  #scope(plugin: string, run: string): RunScope {
    const scope = this.#runs.get(run)
    if (!scope || scope.plugin !== plugin) throw new Error('这次编辑已经结束，或者不属于这个插件')
    return scope
  }

  /** `input` with where its file is; '' for one the project has no more, and for one still to be made. */
  async #stored(input: StepInput | Omit<StepInput, 'asset'>): Promise<StepMedia> {
    return { ...this.#media(input), path: ('asset' in input && (await this.#d.assetPath(input.asset))) || '' }
  }

  #media(input: Omit<StepInput, 'asset'>): Omit<StepMedia, 'path'> {
    const { kind, width, height, duration, fps } = input
    return { kind, width, height, ...(duration === undefined ? {} : { duration }), ...(fps === undefined ? {} : { fps }) }
  }

  /** One step's check, and what the next step reads: the output it plans, or why that is not known. */
  async #check(step: ContributedStep, input: StepMedia | string, job: StepJob): Promise<{ check: StepCheck; output: StepMedia | string }> {
    const prepared = await this.#prepare(step, input, job, job.account)
    if ('blocker' in prepared) return { check: { id: step.id, ...prepared, costs: [] }, output: this.#waitsOn(step, input, prepared.cause) }
    const current = prepared.migrated ? { settings: prepared.settings } : {}
    const unplanned = (why: Unready): { check: StepCheck; output: string } => ({
      check: { id: step.id, ...why, costs: [], ...current },
      output: this.#waitsOn(step, input, why.cause),
    })
    // What the step lacks itself says nothing against its engine: who would run it, and for what, is told beside it. No
    // other place is offered meanwhile, as the step could not run there either. That nothing would run it comes first, as
    // no setting mends that; what refuses it as it is may take it once it is set.
    const lacking = async (blocker: string, calls: PlannedCall[]) => {
      const { waits: _waits, ...weighed } = await this.#weigh(step, calls, prepared, job)
      if (weighed.blocker === undefined) return { ...weighed, blocker }
      return weighed.runs || weighed.cause === 'starting' ? { costs: [], blocker } : { ...weighed, blocker: weighed.blocker }
    }
    if (prepared.lacks !== undefined) {
      const why = await lacking(prepared.lacks, likelyCalls(prepared))
      const { check, output } = unplanned(why)
      return { check: { ...check, ...why }, output }
    }
    let plan: z.infer<typeof planSchema>
    try {
      const answer = planSchema.safeParse(await this.#ask(prepared, 'plan', [prepared.call]))
      if (!answer.success) return unplanned({ blocker: `插件出错：${explainIssues(answer.error)}`, cause: 'fault' })
      plan = answer.data
    } catch (error) {
      return unplanned(unanswered(error))
    }
    const { kind, fps, duration } = prepared.call.input
    const out = plan.output.duration ?? duration
    const output: StepMedia = {
      path: '',
      kind,
      width: plan.output.width,
      height: plan.output.height,
      ...(out === undefined ? {} : { duration: out }),
      ...(fps === undefined ? {} : { fps }),
    }
    const base = { id: step.id, output: plan.output, ...current }
    // A plan's own blocker is the plugin's word on what the step lacks; past the size cap, the app refuses.
    if (plan.blocker) return { check: { ...base, ...(await lacking(plan.blocker, plan.calls)) }, output }
    const tooLarge = sizeBlocker(plan.output)
    if (tooLarge) return { check: { ...base, blocker: tooLarge, cause: 'refused', costs: [] }, output }
    return { check: { ...base, ...(await this.#weigh(step, plan.calls, prepared, job)) }, output }
  }

  /** What engine calls `calls` of `step` cost and take, who runs them and where they go, or why they cannot be made. */
  async #weigh(
    step: ContributedStep,
    calls: PlannedCall[],
    { call }: Prepared,
    job: StepJob,
  ): Promise<Omit<StepCheck, 'id' | 'output' | 'settings'>> {
    // What a plan's redraw may read, as a run may: its input, when it has run, and the files its settings name.
    const files = { paths: [call.input.path, ...Object.values(call.assets)].filter(Boolean) }
    try {
      const named = job.named && (job.named[step.id] ?? { places: {}, cost: [] })
      const results = await Promise.all(
        calls.map((c, i) =>
          this.#price(c, job.recipe, job.account, files, call.input.kind, named?.places, calls.length > 1 ? i : undefined),
        ),
      )
      const refused = results.find((r) => !r.ok)
      const { cost, unpriced, hourly = [] } = together(calls.map((c, i) => callEstimate(c, results[i] ?? {})))
      const costs = sumCosts(cost)
      const dearer = named && (results.find((r) => r.dearer)?.dearer ?? pastShown({ cost, hourly }, named, costs))
      const timed = calls.flatMap((c, i) => callSeconds(c, results[i] ?? {}))
      const runs = results
        .flatMap((r) => (r.runs ? [r.runs] : []))
        .filter((r, i, all) => all.findIndex((o) => o.model === r.model && o.backend === r.backend) === i)
      const note = [...new Set(results.flatMap((r) => (r.note ? [r.note] : [])))].join('；')
      const waits = calls.flatMap((c, i) => waitOf(c, results[i] ?? {}))
      // Calls on one model share a destination, never each other's approval or unpriced request.
      const places = new Map<string, NamedPlace | null>()
      for (const result of results) {
        for (const [key, at] of Object.entries(result.shown ?? {})) {
          const prior = places.get(key)
          if (prior?.paid?.calls && at?.paid?.calls) {
            if (prior.backend !== at.backend || prior.model !== at.model || prior.tier !== at.tier)
              throw new Error('运行位置或模型已更改，请重新确认价格')
            Object.assign(prior.paid.calls, at.paid.calls)
          } else places.set(key, at)
        }
      }
      const shown = Object.fromEntries(places)
      return {
        costs,
        ...(unpriced.length ? { unpriced } : {}),
        ...(hourly.length ? { hourly } : {}),
        ...(timed.length ? { seconds: timed.reduce((a, b) => a + b, 0) } : {}),
        ...(refused
          ? {
              blocker: refused.reason ?? CANNOT_RUN,
              cause: refused.starting ? ('starting' as const) : (refused.lacks ?? ('refused' as const)),
            }
          : dearer
            ? { blocker: dearerWords(dearer, costs), cause: 'refused' as const, ...retryAt(dearer.to, costs, placesShown(shown)) }
            : {}),
        ...(runs.length ? { runs } : {}),
        ...(note ? { note } : {}),
        // What one of several calls would cost elsewhere is not what the step would, so then nothing is offered.
        ...(waits[0] ? { waits: waits.length === 1 ? waits[0] : { why: waits[0].why } } : {}),
        ...(Object.keys(shown).length ? { shown } : {}),
      }
    } catch (error) {
      const cause = error instanceof ModelMissing ? 'missing' : error instanceof Starting ? 'starting' : 'fault'
      return { ...faulty(error), cause, costs: [] }
    }
  }

  /**
   * Why the steps after `step`, which plans no output from `input` as its blocker of `cause` says, cannot run: they wait
   * on the step that holds them up, named, so each of them says which one to see to, as the card of that one says why.
   * Past a step that waits itself, on the one before it that holds it up.
   */
  #waitsOn(step: ContributedStep, input: StepMedia | string, cause: StepCause | undefined): string {
    if (typeof input === 'string') return input
    const name = this.contribution(step.kind)?.name
    if (name === undefined) return '要先解决前面步骤的问题'
    if (cause === 'starting') return `「${name}」还没有准备好`
    return cause === undefined ? `先设置「${name}」` : `先解决「${name}」的问题`
  }

  /**
   * Engine call `c` checked as a run makes it for `account`, drawing with `recipe` on media of `kind` and reading
   * `files`: whether it can run, and what it costs once. With `named` for a call of a run (`TaskCall.named`).
   */
  async #price(
    c: PlannedCall,
    recipe: Recipe,
    account: string | undefined,
    files: { paths: string[]; dir?: string },
    kind: StepMedia['kind'],
    named?: NamedPlaces,
    stepIndex?: number,
  ): Promise<CallCheck> {
    if (REDRAWS.has(c.task) || c.task === INSTRUCT) {
      // A mask painted before a step ahead of it changed size is drawn through at this size, as a run's would be.
      let mask = c.mask ? await this.#d.codec.read(readable(files, c.mask)) : null
      if (mask && (mask.width !== c.width || mask.height !== c.height)) mask = await this.#d.codec.resize(mask, c.width, c.height)
      const region = mask ?? c.region ?? null
      // As `redraw` runs it: an instruction edit at the size its model draws, any other on the call's model or else the
      // recipe's, with the tiles it would draw.
      if (c.task === INSTRUCT) return this.#d.backends.checkInstruct(recipe, account, c.model, c, region, named)
      return this.#d.backends.checkRedraw(recipe, account, c, region, !!region || !!c.masked || c.task === 'inpaint', {
        model: c.model,
        named,
        extend: c.extend,
      })
    }
    // The app's erase runs through its own redraw service, not a plugin's numbered media requests.
    const index = c.task === 'erase' && c.inputPictures === undefined ? undefined : stepIndex
    return this.#d.backends.checkTask(taskOf(c, recipe, kind, account, named, index))
  }

  /** Editing an older step needs the same migration as a run, but no input file, engine plan or price check. */
  async currentSettings(
    step: ContributedStep,
    { plugin, id, data }: Contribution<'editSteps'>,
    media?: StepMedia['kind'],
  ): Promise<{ settings: Step['settings'] } | Unready> {
    if (step.version > data.version) return { blocker: `这一步来自插件「${plugin}」的新版本：更新插件后重试`, cause: 'fault' }
    if (media && !data.media.includes(media))
      return { blocker: media === 'video' ? '这一步不能用于视频' : '这一步不能用于图片', cause: 'refused' }
    let settings: unknown = step.settings
    if (step.version < data.version) {
      try {
        settings = await this.#ask({ plugin, step: id }, 'migrate', [step.settings, step.version])
      } catch (error) {
        return unanswered(error)
      }
    }
    const valid = settingsSchema(data).safeParse(settings)
    return valid.success ? { settings: valid.data as Step['settings'] } : { blocker: settingsMessage(data, valid.error) }
  }

  /**
   * The call `step`'s runner gets for `input`, its settings migrated and checked, with the required field it lacks, if
   * any; or why it cannot run, which is the first of: its plugin is missing or off, its media does not fit, its settings
   * are not valid, the input is not known, a file it uses is gone. Its plugin's state or fault is a `fault`, unless it is only
   * `starting`, a media it cannot take a refusal; the rest are what the step lacks.
   */
  async #prepare(
    step: ContributedStep,
    input: StepMedia | string,
    { description, recipe }: Pick<StepJob, 'description' | 'recipe'>,
    account: string | undefined,
  ): Promise<Prepared | Unready> {
    const [plugin, id] = splitKind(step.kind)
    const entry = this.#d.contributions.get('editSteps', plugin, id)
    if (!entry) return { blocker: `插件「${plugin}」未安装`, cause: 'fault' }
    if (!entry.enabled) return { blocker: `插件「${plugin}」已停用：启用后重试`, cause: 'fault' }
    const c = entry.data
    const current = await this.currentSettings(step, entry, typeof input === 'string' ? undefined : input.kind)
    if ('blocker' in current) return current
    const { settings } = current
    const migrated = step.version < c.version
    const shown = migrated ? current : {}
    const unmasked = takesNoMask(c.settings, settings, recipe.model, (id) => this.#d.backends.modelOf(id, account))
    let lacks = fieldBlocker(c, settings, unmasked)
    if (typeof input === 'string') return { ...(lacks ? { blocker: lacks } : { blocker: input, cause: 'waiting' }), ...shown }
    const assets: Record<string, string> = {}
    for (const key of assetFields(c)) {
      const asset = settings[key]
      if (typeof asset !== 'string') continue
      try {
        const file = await this.#d.assetPath(asset)
        if (!file) return { blocker: '这一步用到的文件在项目里找不到了', ...shown }
        const field = c.settings[key]
        // Wiped clean, a mask is as good as none: a run would come back with the picture as it was.
        if (field && 'required' in field && field.required && !maskBox(await this.#d.codec.read(file))) lacks ??= field.required
        else assets[key] = file
      } catch (error) {
        return { ...faulty(error), ...shown }
      }
    }
    return {
      plugin,
      step: id,
      contribution: c,
      version: c.version,
      settings,
      migrated,
      ...(lacks ? { lacks } : {}),
      call: { settings, input, description, assets },
    }
  }

  /** A quick call to a step's runner, given up after ASK_TIMEOUT_MS. */
  async #ask(target: { plugin: string; step: string }, method: 'plan' | 'migrate', args: unknown[]): Promise<unknown> {
    const abort = new AbortController()
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(UNRESPONSIVE)
        abort.abort(error)
        reject(error)
      }, ASK_TIMEOUT_MS)
    })
    try {
      return await Promise.race([this.#d.invoke(target.plugin, target.step, method, args, { signal: abort.signal }), late])
    } finally {
      clearTimeout(timer)
    }
  }
}

/** A step kind's plugin and step ids; a kind with no plugin part names no plugin found. */
const settingsMessage = (c: Pick<EditStepContribution, 'settings'>, error: z.ZodError): string =>
  invalidSettings(explainIssues(error, stepTitles(c)))

/**
 * Why the steps a command leaves on its pictures cannot be kept: the first step it adds or changes the settings of that
 * `problem` refuses. Steps it leaves as they were are not checked again, so a picture saved before a plugin tightened
 * its settings can still be edited otherwise.
 */
export function stepsProblem(
  changes: readonly Change[],
  problem: (step: Pick<ContributedStep, 'kind' | 'version' | 'settings'>) => string | null,
): string | null {
  for (const { table, before, after } of changes) {
    if (table !== 'nodes' || !after) continue
    const steps = readImage(after as NodeRecord)?.steps ?? []
    const was = new Map((readImage(before as NodeRecord | undefined)?.steps ?? []).map((s) => [s.id, s]))
    for (const step of steps) {
      const old = was.get(step.id)
      if (old && old.kind === step.kind && old.version === step.version && isDeepStrictEqual(old.settings, step.settings)) continue
      const found = problem(step)
      if (found) return found
    }
  }
  return null
}

function splitKind(kind: string): [string, string] {
  const at = kind.indexOf(':')
  return at < 0 ? [kind, ''] : [kind.slice(0, at), kind.slice(at + 1)]
}

/**
 * The engine call a step that still lacks a setting will make, as far as its settings tell without its plugin: the task
 * of the model it chooses, on all of its picture or through the mask it has. None where it chooses no model.
 */
function likelyCalls({ contribution, call }: Prepared): PlannedCall[] {
  const fields = Object.entries(contribution.settings)
  const count = fields.find(([, f]) => f.type === 'count')?.[0]
  const [mask] = Object.values(call.assets)
  const { width, height, duration } = call.input
  return fields.flatMap(([key, f]) => {
    if (f.type !== 'model') return []
    const model = call.settings[key]
    return [
      {
        task: f.task,
        width,
        height,
        ...(duration === undefined ? {} : { duration }),
        ...(count === undefined ? {} : { count: call.settings[count] as number }),
        ...(mask === undefined ? {} : { mask }),
        ...(typeof model === 'string' && model ? { model } : {}),
      },
    ]
  })
}

/** What engine call `c` costs by its check: a call that makes several variants at once is charged for each of them. */
const callEstimate = (
  { count = 1 }: PlannedCall,
  { cost, unpriced = [], hourly }: Pick<CheckResult, 'cost'> & { unpriced?: Unpriced[]; hourly?: Hourly[] },
): Estimate => ({
  cost: cost ? [{ ...cost, amount: cost.amount * count }] : [],
  unpriced: Array.from({ length: count }, () => unpriced).flat(),
  hourly: (hourly ?? []).map((h) => ({ ...h, requests: h.requests * count })),
})

/** The offer to run a step again for `costs`; none in two currencies, which the plain 重试 names once the page checked it. */
const retryAt = (to: string | undefined, costs: Cost[], places: NamedPlaces): Pick<StepCheck, 'retry'> =>
  costs.length > 1 ? {} : { retry: { ...(to === undefined ? {} : { to }), ...(costs[0] ? { cost: costs[0] } : {}), places } }

/** What engine call `c` waits for by its check, with what all its variants cost at the place offered instead. */
const waitOf = (c: PlannedCall, { waits }: Pick<CallCheck, 'waits'>): EngineWait[] => {
  if (!waits?.instead?.cost) return waits ? [waits] : []
  const {
    cost: [cost],
  } = callEstimate(c, { cost: waits.instead.cost })
  return [{ ...waits, instead: { ...waits.instead, ...(cost ? { cost } : {}) } }]
}

/** How long engine call `c` takes by its check: a call's variants are drawn one after another, as a picture's count is. */
const callSeconds = (c: PlannedCall, checked: Pick<CheckResult, 'seconds'>): number[] =>
  checked.seconds === undefined ? [] : [checked.seconds * (c.count ?? 1)]

/** The files a run may hand to an engine: its input, the files its settings name, and any in its folder. */
const runFiles = (scope: RunScope) => ({ paths: [scope.input.path, ...scope.assets], dir: scope.dir })

/** `file` when it is one of `files`, or inside their folder. */
function readable(files: { paths: string[]; dir?: string }, file: string): string {
  if (files.paths.some((p) => resolve(p) === resolve(file)) || (files.dir !== undefined && inside(files.dir, file))) return file
  throw new Error('编辑步骤只能使用它的输入、它设置里的文件和它自己文件夹里的文件')
}

/**
 * What a run is charged, by currency: what the kernel paid for its engine calls, or what the plugin says its outputs
 * cost where that is more. A plugin can add what it spent elsewhere, but never take off what the kernel saw it spend.
 */
function charged(spent: Cost[], made: StepMade): Cost[] {
  const amounts = new Map(sumCosts(spent).map((c) => [c.currency, c.amount]))
  for (const c of sumCosts(made.outputs.flatMap((o) => (o.cost ? [o.cost] : [])))) {
    amounts.set(c.currency, Math.max(amounts.get(c.currency) ?? 0, c.amount))
  }
  return [...amounts].map(([currency, amount]) => ({ amount, currency }))
}

/** What a run made, refused when it is not what a runner answers or names a file outside the run's folder. */
function validMade(value: unknown, dir: string): StepMade {
  const made = madeSchema.safeParse(value)
  if (!made.success) throw new Error(`插件给出的结果不对：${explainIssues(made.error)}`)
  if (!made.data.outputs.every((o) => inside(dir, o.path) && (o.poster === undefined || inside(dir, o.poster)))) {
    throw new Error('插件把结果写到了这一步的文件夹之外')
  }
  return made.data
}

/**
 * Progress of `step` of a run, as the run's share done, which step it is and what its engine is doing: what the
 * plugin and the engine calls it makes report, which come from a process that is not trusted to keep to the types. The
 * step's name is left to the page, which shows it as the step's own; the phase is the engine's alone. That an engine call
 * `waits` comes from the kernel, never from the plugin, as it offers something that costs.
 */
function stepProgress(step: { id: string; index: number; count: number }, hooks: StepHooks): (p: Progress, waits?: EngineWait) => void {
  let last = 0
  const { index, count } = step
  hooks.progress({ fraction: index / count, step })
  return (value, waits) => {
    const p: Partial<Progress> = typeof value === 'object' && value !== null ? value : {}
    if (typeof p.fraction === 'number' && Number.isFinite(p.fraction)) last = Math.max(0, Math.min(1, p.fraction))
    hooks.progress({
      ...(typeof p.phase === 'string' && p.phase ? { phase: p.phase } : {}),
      fraction: (index + last) / count,
      step,
      ...(typeof p.etaSeconds === 'number' ? { etaSeconds: p.etaSeconds } : {}),
      ...(waits ? { waits } : {}),
    })
  }
}
