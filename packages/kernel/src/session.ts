/**
 * One open project: its document behind the command bus, the run queue, and saving. The kernel is the only place
 * the document changes; pages send requests and get every change back as an update. Runs that make something are kept
 * on disk while they last (see KeptRuns), so a session opened after a restart picks them up with `resume`.
 */
import { builtinCommands, CommandBus, type Effect, type Outcome } from '@picreation/core'
import type { History, Request, RunState, Update } from './shared/api'
import { FRAME, frameParamsProblem } from './shared/frame'
import {
  currentInputs,
  currentResult,
  IMAGE,
  imageParamsProblem,
  isPictureAsset,
  kindOf,
  readImage,
  runBlocker,
  stepChain,
  sumCosts,
  type Input,
  type Recipe,
  type Result,
} from './shared/image'
import { editOf, outputSize, shown, staleSteps, stepBlocker, stepName, type Output, type Size } from './shared/steps'
import type { CheckResult, Cost, Made } from '@picreation/plugin-api'
import type { Job, Runner } from './backend'
import { authorizer, type Grants } from './permissions'
import type { Redraw } from './edits'
import { appCommands } from './commands'
import { estimate } from './estimate'
import { throttleRuns } from './runsThrottle'
import type { KeptRun, KeptRuns } from './keptRuns'
import type { Project } from './project'
import { RunQueue, type Run } from './runs'

/** Sound has no picture; it shows as a strip of this size. */
const SOUND_STRIP = { width: 1024, height: 256 }

const COMMANDS = [...builtinCommands, ...appCommands]
const EFFECTS = new Map<string, Effect>(COMMANDS.map((c) => [c.id, c.effect]))

/** What a run's results have cost so far; one run's requests all go to one backend, which charges in one currency. */
function spentOn(results: Result[]): Cost | undefined {
  return sumCosts(results.flatMap((r) => r.made?.cost ?? []))[0]
}

/**
 * What a session needs from the backends: something to run its jobs, a check of a job or of one engine call of an edit
 * step before it runs, whether a model has a price, and the recipe a new picture would get, which edits of an imported
 * picture draw with.
 */
export interface SessionBackends {
  runner(assetPath: (asset: string) => string | null): Runner
  check(job: Job, assetPath: (asset: string) => string | null): Promise<CheckResult>
  priced(model: string): boolean
  checkEdit(recipe: Recipe, step: Redraw, size: Size): Promise<CheckResult>
  newRecipe(): Recipe
}

export interface SessionEvents {
  update(update: Update): void
  runs(runs: RunState[]): void
  /** A save or a subscriber failed; the change itself stands. */
  error(error: unknown): void
}

export class Session {
  readonly bus: CommandBus
  readonly runs: RunQueue
  readonly project: Project
  #closed = false
  /** Closed with its runs kept for the next start, so what they still do is kept too. */
  #keeping = false
  readonly #unsubscribe: () => void
  readonly #backends: SessionBackends
  readonly #runner: Runner
  readonly #kept: KeptRuns
  /** Where a failed save of the kept runs is reported. */
  readonly #keepError: (error: unknown) => void

  /** `grants` are the kernel's; the bus checks them for actors other than the person and the app. */
  constructor(project: Project, backends: SessionBackends, events: SessionEvents, newId: () => string, kept: KeptRuns, grants: Grants) {
    this.project = project
    this.#backends = backends
    this.#kept = kept
    // A closed session's late runs and saves must not reach the pages, which by then show another project.
    const open =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) => {
        if (!this.#closed) fn(...args)
      }
    this.bus = new CommandBus(COMMANDS, {
      newId,
      document: project.document,
      onListenerError: events.error,
      authorize: authorizer(grants),
    })
    this.#runner = backends.runner((asset) => project.assetPath(asset))
    // Held-back progress is sent later, so whether the session is still open is asked when it goes, not when it came.
    const report = throttleRuns(open(events.runs))
    this.runs = new RunQueue({
      job: (node, kind) => (kind === 'steps' ? this.#stepsRun(node) : this.#generateRun(node)),
      changed: open((runs) => {
        // A kept run is done with once its node is neither queued nor running: made, failed or cancelled.
        const live = new Set(runs.flatMap((r) => (r.state === 'failed' ? [] : [r.node])))
        this.#kept.forget((node) => live.has(node)).catch(events.error)
        report(runs)
      }),
    })
    this.#keepError = events.error
    const update = open(events.update)
    this.#unsubscribe = this.bus.subscribe((broadcast) => {
      update({ broadcast, history: this.history() })
      // A node that is gone has nothing to run for.
      for (const change of broadcast.changes) if (change.table === 'nodes' && !change.after) this.runs.cancel(change.id)
      this.project.save(this.bus.document).catch(events.error)
    })
  }

  history(): History {
    return { undo: this.bus.undoLabel, redo: this.bus.redoLabel }
  }

  /** What the command `id` does to the project, which decides the scope a page needs to send it; undefined for none such. */
  effectOf(id: string): Effect | undefined {
    return EFFECTS.get(id)
  }

  /** Runs a request from a page as the user. Image params are checked here, since the core takes any JSON. */
  execute({ command, args, baseRev }: Request): Outcome {
    const problem = this.#imageProblem(command, args)
    if (problem) return { ok: false, code: 'invalid_args', message: problem, rev: this.bus.rev }
    return this.bus.execute({ command, args, actor: 'user', ...(baseRev === undefined ? {} : { baseRev }) })
  }

  /** Runs picture `node`'s edit steps that are out of date; when none is, there is nothing to do. */
  runSteps(node: string): void {
    const p = readImage(this.bus.document.nodes[node])
    if (p && staleSteps(stepChain(p)).length === 0) return
    this.runs.start([node], 'steps')
  }

  /** Whether `node` would run as it is now, or with `recipe` instead of its own, by the backend's own check. */
  check(node: string, recipe?: Recipe): Promise<CheckResult> {
    const job = this.#job(node)
    if (typeof job === 'string') return Promise.resolve({ ok: false, reason: job })
    return this.#backends.check(recipe ? { ...job, recipe } : job, (asset) => this.project.assetPath(asset))
  }

  /**
   * What running picture `node`'s edit steps that are out of date would cost: the backend's estimate of each engine
   * call they would make, at the size it would draw (one call per tile of a picture larger than the model draws), for
   * the calls it names a cost for. The run stops at a step that cannot run, so nothing from there on is counted.
   */
  async stepsCost(node: string): Promise<Cost[]> {
    const p = readImage(this.bus.document.nodes[node])
    if (!p) return []
    const links = stepChain(p)
    const first = shown(currentResult(p), links)
    if (!first || kindOf(first) !== 'image') return []
    const recipe = p.recipe ?? this.#backends.newRecipe()
    const costs: Promise<Cost | undefined>[] = []
    let input: Size = first
    for (const { step } of staleSteps(links)) {
      if (stepBlocker(step, input, p.recipe?.prompt ?? '')) break
      const edit = editOf(step)
      if (edit.kind !== 'adjust') {
        // Calls of one size cost the same, so each size is checked once: an upscale may draw hundreds of tiles.
        const sizes = new Map<string, { size: Size; calls: number }>()
        for (const { size } of await this.#runner.passes({ recipe, step, input })) {
          const key = `${size.width}×${size.height}`
          sizes.set(key, { size, calls: (sizes.get(key)?.calls ?? 0) + 1 })
        }
        for (const { size, calls } of sizes.values()) {
          costs.push(this.#backends.checkEdit(recipe, edit, size).then((c) => c.cost && { ...c.cost, amount: c.cost.amount * calls }))
        }
      }
      input = outputSize(edit, input)
    }
    return (await Promise.all(costs)).flatMap((c) => c ?? [])
  }

  /** Waits for every save asked for so far, e.g. before the app quits or another project opens. */
  flush(): Promise<void> {
    return Promise.all([this.project.saved(), this.#kept.saved()]).then(() => undefined)
  }

  /** Queues the runs kept from before, to finish what they started. */
  resume(): void {
    for (const kept of this.#kept.list()) {
      const run = this.#generate(kept)
      this.runs.add(kept.job.node, run)
      this.#price(kept, run)
    }
  }

  /**
   * Stops the runs and stops telling the pages anything, then waits for the last save. With `keepRuns`, for when the
   * app quits, the runs stay kept for the next start; the plugins must be stopped first, so no backend hears a cancel.
   */
  close(keepRuns = false): Promise<void> {
    this.#closed = true
    this.#keeping = keepRuns
    this.#unsubscribe()
    for (const run of this.runs.states()) this.runs.cancel(run.node)
    const forgotten = keepRuns ? Promise.resolve() : this.#kept.forget(() => false)
    return Promise.all([forgotten, this.flush()]).then(() => undefined)
  }

  #imageProblem(command: string, args: unknown): string | null {
    const a = (args ?? {}) as { type?: unknown; id?: unknown; params?: unknown; recipe?: unknown }
    if (command === 'node.create' && a.type === IMAGE) return imageParamsProblem(a.params)
    if (command === 'node.create' && a.type === FRAME) return frameParamsProblem(a.params)
    if (command === 'canvas.paste') {
      const pasted = (args as { nodes?: { type?: unknown; params?: unknown }[] }).nodes ?? []
      for (const n of pasted) {
        const problem = n.type === IMAGE ? imageParamsProblem(n.params) : n.type === FRAME ? frameParamsProblem(n.params) : null
        if (problem) return problem
      }
      return null
    }
    const node = typeof a.id === 'string' ? this.bus.document.nodes[a.id] : undefined
    if (node?.type === FRAME && command === 'node.setParams' && typeof a.params === 'object')
      return frameParamsProblem({ ...node.params, ...a.params })
    if (node?.type !== IMAGE) return null
    if (command === 'node.setParams' && typeof a.params === 'object') return imageParamsProblem({ ...node.params, ...a.params })
    if (command === 'image.setSteps') return imageParamsProblem({ ...node.params, steps: (args as { steps?: unknown }).steps })
    if (command === 'image.setRecipe' && typeof a.recipe === 'object') {
      const recipe = (node.params as { recipe?: object }).recipe
      return imageParamsProblem({ ...node.params, recipe: { ...recipe, ...a.recipe } })
    }
    return null
  }

  #job(node: string): Job | string {
    const doc = this.bus.document
    const blocker = runBlocker(doc, node)
    const p = readImage(doc.nodes[node])
    if (blocker || !p?.recipe) return blocker ?? '这不是一张图'
    const inputs = currentInputs(doc, node).filter((i): i is Input => i.asset !== null)
    return { node, recipe: p.recipe, inputs }
  }

  #generateRun(node: string): Run | string {
    const job = this.#job(node)
    if (typeof job === 'string') return job
    const kept: KeptRun = { job, results: [], index: 0 }
    this.#keep(kept)
    const run = this.#generate(kept)
    this.#price(kept, run)
    return run
  }

  /**
   * Puts a cost beside a queued `run`: what it has spent, for one kept from before a restart that already made some
   * results, else an estimate once it comes. Spend is reported at once, so `run` must be in the queue by then.
   */
  #price(kept: KeptRun, run: Run): void {
    const spent = spentOn(kept.results)
    if (spent) {
      this.runs.spent(run, spent)
      return
    }
    void estimate(kept.job, {
      priced: (model) => this.#backends.priced(model),
      check: (j) => this.#backends.check(j, (asset) => this.project.assetPath(asset)),
    }).then((cost) => {
      if (cost) this.runs.estimated(run, cost)
    })
  }

  /** Makes a job's pictures from where `kept` got to, keeping each step on disk, and adds them to its node at the end. */
  #generate(start: KeptRun): Run {
    let kept = start
    const run: Run = async (signal, progress, preview) => {
      await this.#runner.generate(kept.job, {
        signal,
        progress,
        preview,
        from: { index: kept.index, ...(kept.state === undefined ? {} : { state: kept.state }) },
        submitted: (index, state) => {
          kept = { ...kept, index, state }
          this.#keep(kept)
        },
        made: async (index, made) => {
          const results = await this.#store(kept.job, made)
          kept = { job: kept.job, results: [...kept.results, ...results], index: index + 1 }
          this.#keep(kept)
          const spent = spentOn(kept.results)
          if (spent) this.runs.spent(run, spent)
        },
      })
      this.#done(kept.job, kept.results, signal)
    }
    return run
  }

  /** Keeps a run as it is now; a session closed without keeping its runs keeps nothing more. */
  #keep(kept: KeptRun): void {
    if (this.#closed && !this.#keeping) return
    this.#kept.set(kept).catch(this.#keepError)
  }

  /** Stores the files one request made as results, with what they were made from; a cost is shared among them. */
  async #store(job: Job, made: Made & { seed: number }): Promise<Result[]> {
    const share = made.cost && { ...made.cost, amount: made.cost.amount / made.outputs.length }
    const results: Result[] = []
    for (const output of made.outputs) {
      const asset = await this.project.putFile(output.file)
      if ((output.kind === 'image') !== isPictureAsset(asset)) throw new Error('后端给出的文件与它说的类型不符')
      const poster = output.kind === 'video' && output.poster ? await this.project.putFile(output.poster) : undefined
      if (poster && !isPictureAsset(poster)) throw new Error('后端给出的视频封面不是图片')
      const size = output.kind === 'audio' ? SOUND_STRIP : { width: output.width, height: output.height }
      results.push({
        ...(output.kind === 'image' ? {} : { kind: output.kind }),
        asset,
        ...size,
        ...(output.kind === 'image' ? {} : { duration: output.duration }),
        ...(output.kind === 'video' ? { fps: output.fps } : {}),
        ...(poster ? { poster } : {}),
        made: { recipe: job.recipe, inputs: job.inputs, seed: made.seed, ...(share ? { cost: share } : {}) },
      })
    }
    return results
  }

  /**
   * Runs the steps that are out of date, each reading the output of the one before, and stores each output as it is
   * made, so a later step that fails or is cancelled keeps the earlier ones. The steps are taken as they are now.
   */
  #stepsRun(node: string): Run | string {
    const p = readImage(this.bus.document.nodes[node])
    if (!p) return '这不是一张图'
    const links = stepChain(p)
    const first = shown(currentResult(p), links)
    if (!first) return '还没有图可以编辑'
    if (kindOf(first) !== 'image') return '编辑步骤只用于图片'
    const steps = staleSteps(links).map((l) => l.step)
    const recipe = p.recipe ?? this.#backends.newRecipe()
    return async (signal, progress) => {
      let input = { asset: first.asset, width: first.width, height: first.height }
      for (const [i, step] of steps.entries()) {
        const phase = `${stepName[step.kind]} · ${i + 1}/${steps.length}`
        const blocker = stepBlocker(step, input, p.recipe?.prompt ?? '')
        if (blocker) throw new Error(`${phase}：${blocker}`)
        progress({ fraction: i / steps.length, phase })
        const made = await this.#runner.edit({ recipe, step, input }, signal, (s) =>
          progress({ ...s, phase, fraction: (i + Math.max(0, Math.min(1, s.fraction))) / steps.length }),
        )
        const output: Output = {
          asset: await this.project.putAsset(made.bytes),
          width: made.width,
          height: made.height,
          made: {
            input: input.asset,
            edit: editOf(step),
            ...(made.seed === undefined ? {} : { seed: made.seed }),
            ...(made.cost ? { cost: made.cost } : {}),
          },
        }
        const now = readImage(this.bus.document.nodes[node])
        if (signal.aborted || this.#closed || !now) return
        this.#system(node, { outputs: { ...now.outputs, [step.id]: output } })
        input = output
      }
    }
  }

  /** Stores what a run made. It is the app's doing, not an edit: undo takes back the edits around a run, never the run. */
  #system(node: string, params: object): void {
    const outcome = this.bus.execute({ command: 'node.setParams', args: { id: node, params }, actor: 'system' })
    if (!outcome.ok) throw new Error(outcome.message)
  }

  /** Adds what a run made to its node. Cancelled meanwhile, or the node was deleted: the files stay in assets/ unused. */
  #done(job: Job, results: Result[], signal: AbortSignal): void {
    const p = readImage(this.bus.document.nodes[job.node])
    if (signal.aborted || this.#closed || !p) return
    this.#system(job.node, { results: [...p.results, ...results], current: p.results.length })
  }
}
