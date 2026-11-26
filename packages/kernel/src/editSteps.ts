/**
 * The edit steps plugins contribute, as the kernel checks and runs them. A stored step's kind names its plugin and the
 * step (`<plugin>:<step>`). The plugin's process plans and runs it (target `editStep:<step>`) and asks the kernel for
 * the redraws and engine calls a run makes, under the run's id, so they end with the run and are cancelled with it.
 * Files pass by path, and everything a run writes lies in a folder of its own, which goes once its outputs are stored.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { z } from 'zod'
import {
  assetFields,
  fieldBlocker,
  settingsSchema,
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
import type { Backends, RunProgress } from './backend'
import type { Contributions } from './contributions'
import type { Codec } from './edits'
import type { StepRunScope } from './plugin-host/protocol'
import type { InvokeOptions } from './pluginHost'
import { sumCosts, type Recipe } from './shared/image'
import { costSchema, sizeBlocker } from './shared/steps'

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
  /** Null while the picture has nothing to edit yet. */
  input: StepInput | null
  steps: ContributedStep[]
  /** The picture's own description ('' for an imported one): what a redraw draws when the step says nothing. */
  description: string
  /** The picture's recipe: its model is tried first for each engine call, and the calls' sampling starts from it. */
  recipe: Recipe
}

/** What a step would do as it is now, for its card and its panel. */
export interface StepCheck {
  id: string
  /** Why it cannot run, in words for the user. */
  blocker?: string
  output?: { width: number; height: number; duration?: number }
  /** What its engine calls would cost, by currency. */
  costs: Cost[]
  /** Who runs its engine calls, e.g. 「fal · BiRefNet」. */
  runs?: string
  /** Its settings brought to the contribution's version, when they were saved at an older one: what the panel shows. */
  settings?: Record<string, unknown>
}

/** What a run of steps reports and where their outputs go. */
export interface StepHooks {
  signal: AbortSignal
  progress(progress: RunProgress): void
  /**
   * Keeps what `step` made from the asset `input`, before its files are deleted, and answers what the next step reads.
   * `step` has the settings and version that ran, which differ from the saved ones when those were migrated.
   */
  store(step: ContributedStep, made: StepMade, input: string): Promise<StepInput>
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
}

export interface EditStepsDeps {
  contributions: Pick<Contributions, 'get'>
  invoke: StepInvoke
  backends: Pick<Backends, 'checkTask' | 'task' | 'redraw'>
  codec: Codec
  /** The file of a project asset; null when the project has none of that id. */
  assetPath(asset: string): string | null
}

/** A plan or a migration is quick work; a plugin that takes longer is stuck, and its card says so. */
const ASK_TIMEOUT_MS = 3_000
const UNRESPONSIVE = '插件无响应'

const size = { width: z.int().positive(), height: z.int().positive(), duration: z.number().positive().optional() }
/** A runner's plan, as the plugin's process answers it; that process is not trusted to keep to the types. */
const planSchema = z.object({
  blocker: z.string().min(1).optional(),
  output: z.object(size),
  calls: z.array(
    z.object({
      task: z.string().min(1),
      ...size,
      count: z.int().min(1).max(8).optional(),
      masked: z.boolean().optional(),
      model: z.string().min(1).optional(),
    }),
  ),
})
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

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
/** A failure of the plugin's, in words for the card. */
const fault = (error: unknown) => (messageOf(error) === UNRESPONSIVE ? UNRESPONSIVE : `插件出错：${messageOf(error)}`)
const issues = (error: z.ZodError) => error.issues.map((i) => (i.path.length ? `${i.path.join('.')} ${i.message}` : i.message)).join('；')
const inside = (dir: string, file: string) => resolve(file).startsWith(resolve(dir) + sep)

/** A step ready to plan or run: whose it is, and the call its runner gets. */
interface Prepared {
  plugin: string
  step: string
  contribution: Omit<EditStepContribution, 'id'>
  version: number
  /** Its settings, migrated when they were saved at an older version. */
  settings: Record<string, unknown>
  migrated: boolean
  call: StepCall
}

/** A run under way: what its plugin may read, where it writes, and where its engine calls' progress and cancel go. */
interface RunScope {
  plugin: string
  dir: string
  input: StepMedia
  assets: string[]
  recipe: Recipe
  signal: AbortSignal
  progress(progress: Progress): void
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
   * What each step would do, in order: why it cannot run, the size it makes, what its engine calls cost and who runs
   * them. Each step is checked with the output of the one before it as its input, so a step after one that cannot
   * work out its output says it waits for that.
   */
  async check(job: StepJob): Promise<StepCheck[]> {
    let input: StepMedia | string = job.input
      ? { ...this.#media(job.input), path: this.#d.assetPath(job.input.asset) ?? '' }
      : '图片还没有结果'
    const checks: StepCheck[] = []
    for (const step of job.steps) {
      const { check, output } = await this.#check(step, input, job)
      checks.push(check)
      if (step.on) input = output
    }
    return checks
  }

  /**
   * Runs `job`'s steps that are on, in order, each reading what the one before it made; each step's outputs are stored
   * before the next starts, so a step that fails leaves the ones before it done. Rejects with why a step cannot run.
   */
  async run(job: StepJob & { input: StepInput }, hooks: StepHooks): Promise<void> {
    const steps = job.steps.filter((s) => s.on)
    let input = job.input
    for (const [i, step] of steps.entries()) {
      const path = this.#d.assetPath(input.asset)
      if (!path) throw new Error('要编辑的图在项目里找不到了')
      const media = { ...this.#media(input), path }
      const prepared = await this.#prepare(step, media, job)
      if (typeof prepared === 'string') throw new Error(prepared)
      const progress = stepProgress(`${prepared.contribution.name} · ${i + 1}/${steps.length}`, i, steps.length, hooks)
      const dir = await mkdtemp(join(tmpdir(), 'picreation-step-'))
      const run = randomUUID()
      const assets = Object.values(prepared.call.assets)
      this.#runs.set(run, { plugin: prepared.plugin, dir, input: media, assets, recipe: job.recipe, signal: hooks.signal, progress })
      try {
        const made = await this.#d.invoke(prepared.plugin, prepared.step, 'run', [prepared.call, { run, dir } satisfies StepRunScope], {
          signal: hooks.signal,
          progress: (kind, value) => kind === 'progress' && progress(value as Progress),
        })
        const ran = { ...step, version: prepared.version, settings: prepared.settings }
        input = await hooks.store(ran, validMade(made, dir), input.asset)
      } finally {
        this.#runs.delete(run)
        await rm(dir, { recursive: true, force: true })
      }
    }
  }

  running(plugin: string, run: string): boolean {
    return this.#runs.get(run)?.plugin === plugin
  }

  /** A redraw for a run, through the app's redraw service; what it draws is written into the run's folder. */
  async redraw(plugin: string, run: string, r: RedrawRequest): Promise<Drawn[]> {
    const scope = this.#scope(plugin, run)
    const { codec } = this.#d
    const [input, mask] = await Promise.all([codec.read(readable(scope, r.input)), r.mask ? codec.read(readable(scope, r.mask)) : null])
    const recipe = r.model ? { ...scope.recipe, model: r.model } : scope.recipe
    const spec = { input, mask, prompt: r.prompt, strength: r.strength, seed: r.seed, ...(r.count ? { count: r.count } : {}) }
    const drawn = await this.#d.backends.redraw(recipe, spec, codec, scope.signal, scope.progress)
    return Promise.all(
      drawn.map(async ({ bitmap, seed, cost }) => {
        const file = join(scope.dir, `drawn-${randomUUID()}.png`)
        await writeFile(file, await codec.encode(bitmap))
        return { file, width: bitmap.width, height: bitmap.height, ...(seed === undefined ? {} : { seed }), ...(cost ? { cost } : {}) }
      }),
    )
  }

  /** Any other engine task for a run, through the backends; it writes into a folder inside the run's. */
  async engine(plugin: string, run: string, task: string, r: TaskRequest): Promise<Made> {
    const scope = this.#scope(plugin, run)
    for (const file of r.media ?? []) readable(scope, file)
    const dir = await mkdtemp(join(scope.dir, 'engine-'))
    const call = {
      task,
      recipe: scope.recipe,
      kind: scope.input.kind,
      width: r.width ?? scope.input.width,
      height: r.height ?? scope.input.height,
      ...(r.model ? { model: r.model } : {}),
      ...(r.media ? { media: r.media } : {}),
      ...(r.prompt === undefined ? {} : { prompt: r.prompt }),
      ...(r.params ? { params: r.params } : {}),
      ...((r.duration ?? scope.input.duration) === undefined ? {} : { duration: r.duration ?? scope.input.duration }),
      ...(r.seed === undefined ? {} : { seed: r.seed }),
    }
    return this.#d.backends.task(call, dir, scope.signal, scope.progress)
  }

  #scope(plugin: string, run: string): RunScope {
    const scope = this.#runs.get(run)
    if (!scope || scope.plugin !== plugin) throw new Error('这次编辑已经结束，或者不属于这个插件')
    return scope
  }

  #media(input: StepInput): Omit<StepMedia, 'path'> {
    const { kind, width, height, duration, fps } = input
    return { kind, width, height, ...(duration === undefined ? {} : { duration }), ...(fps === undefined ? {} : { fps }) }
  }

  /** One step's check, and what the next step reads: the output it plans, or why that is not known. */
  async #check(step: ContributedStep, input: StepMedia | string, job: StepJob): Promise<{ check: StepCheck; output: StepMedia | string }> {
    const waits = '要先解决前面步骤的问题'
    const prepared = await this.#prepare(step, input, job)
    if (typeof prepared === 'string') return { check: { id: step.id, blocker: prepared, costs: [] }, output: waits }
    const shown = prepared.migrated ? { settings: prepared.settings } : {}
    const blocked = (blocker: string): { check: StepCheck; output: string } => ({
      check: { id: step.id, blocker, costs: [], ...shown },
      output: waits,
    })
    let plan: z.infer<typeof planSchema>
    try {
      const answer = planSchema.safeParse(await this.#ask(prepared, 'plan', [prepared.call]))
      if (!answer.success) return blocked(`插件出错：计划不对（${issues(answer.error)}）`)
      plan = answer.data
    } catch (error) {
      return blocked(fault(error))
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
    const base = { id: step.id, output: plan.output, ...shown }
    const blocker = plan.blocker ?? sizeBlocker(plan.output)
    if (blocker) return { check: { ...base, blocker, costs: [] }, output }
    try {
      const results = await Promise.all(
        plan.calls.map((c) =>
          this.#d.backends.checkTask({
            task: c.task,
            recipe: job.recipe,
            kind,
            width: c.width,
            height: c.height,
            ...(c.model ? { model: c.model } : {}),
            ...(c.duration === undefined ? {} : { duration: c.duration }),
          }),
        ),
      )
      const refused = results.find((r) => !r.ok)
      // A call that makes several variants at once is charged for each of them.
      const costs = sumCosts(
        results.flatMap((r, i) => (r.cost ? [{ ...r.cost, amount: r.cost.amount * (plan.calls[i]?.count ?? 1) }] : [])),
      )
      const runs = [...new Set(results.flatMap((r) => (r.runs ? [r.runs] : [])))].join('、')
      return {
        check: { ...base, costs, ...(refused ? { blocker: refused.reason ?? '后端不能运行这一步' } : {}), ...(runs ? { runs } : {}) },
        output,
      }
    } catch (error) {
      return { check: { ...base, blocker: messageOf(error), costs: [] }, output }
    }
  }

  /**
   * The call `step`'s runner gets for `input`, its settings migrated and checked; or why it cannot run, which is the
   * first of: its plugin is missing or off, its media does not fit, its settings are not valid, a required field is
   * empty, the input is not known, a file it uses is gone.
   */
  async #prepare(step: ContributedStep, input: StepMedia | string, job: Pick<StepJob, 'description'>): Promise<Prepared | string> {
    const [plugin, id] = splitKind(step.kind)
    const entry = this.#d.contributions.get('editSteps', plugin, id)
    if (!entry) return `缺少插件 ${plugin}`
    if (!entry.enabled) return `插件 ${plugin} 已关闭`
    const c = entry.data
    if (step.version > c.version) return `这一步是插件 ${plugin} 的新版本保存的，请更新插件`
    if (typeof input !== 'string' && !c.media.includes(input.kind))
      return input.kind === 'video' ? '这一步不能用于视频' : '这一步不能用于图片'
    let settings = step.settings
    const migrated = step.version < c.version
    if (migrated) {
      try {
        settings = (await this.#ask({ plugin, step: id }, 'migrate', [step.settings, step.version])) as Record<string, unknown>
      } catch (error) {
        return fault(error)
      }
    }
    const valid = settingsSchema(c).safeParse(settings)
    if (!valid.success) return `步骤设置不对：${issues(valid.error)}`
    const required = fieldBlocker(c, valid.data)
    if (required) return required
    if (typeof input === 'string') return input
    const assets: Record<string, string> = {}
    for (const key of assetFields(c)) {
      const asset = valid.data[key]
      if (typeof asset !== 'string') continue
      const file = this.#d.assetPath(asset)
      if (!file) return '这一步用到的文件在项目里找不到了'
      assets[key] = file
    }
    return {
      plugin,
      step: id,
      contribution: c,
      version: c.version,
      settings: valid.data,
      migrated,
      call: { settings: valid.data, input, description: job.description, assets },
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
function splitKind(kind: string): [string, string] {
  const at = kind.indexOf(':')
  return at < 0 ? [kind, ''] : [kind.slice(0, at), kind.slice(at + 1)]
}

/** `file` when the run may hand it to an engine: its input, a file its settings name, or one in its folder. */
function readable(scope: RunScope, file: string): string {
  const same = (other: string) => resolve(other) === resolve(file)
  if (same(scope.input.path) || scope.assets.some(same) || inside(scope.dir, file)) return file
  throw new Error('编辑步骤只能使用它的输入、它设置里的文件和它自己文件夹里的文件')
}

/** What a run made, refused when it is not what a runner answers or names a file outside the run's folder. */
function validMade(value: unknown, dir: string): StepMade {
  const made = madeSchema.safeParse(value)
  if (!made.success) throw new Error(`插件给出的结果不对：${issues(made.error)}`)
  if (!made.data.outputs.every((o) => inside(dir, o.path) && (o.poster === undefined || inside(dir, o.poster)))) {
    throw new Error('插件把结果写到了这一步的文件夹之外')
  }
  return made.data
}

/**
 * Progress of step `index` of `count`, as the run's share done and the step's name: what the plugin and the engine
 * calls it makes report, which come from a process that is not trusted to keep to the types.
 */
function stepProgress(label: string, index: number, count: number, hooks: StepHooks): (p: Progress) => void {
  let last = 0
  hooks.progress({ phase: label, fraction: index / count })
  return (value) => {
    const p: Partial<Progress> = typeof value === 'object' && value !== null ? value : {}
    if (typeof p.fraction === 'number' && Number.isFinite(p.fraction)) last = Math.max(0, Math.min(1, p.fraction))
    hooks.progress({
      phase: typeof p.phase === 'string' && p.phase ? `${label} · ${p.phase}` : label,
      fraction: (index + last) / count,
      ...(typeof p.etaSeconds === 'number' ? { etaSeconds: p.etaSeconds } : {}),
    })
  }
}
