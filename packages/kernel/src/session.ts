/**
 * One open project: its document behind the command bus, the run queue, and saving. The kernel is the only place
 * the document changes; pages send requests and get every change back as an update.
 */
import { builtinCommands, CommandBus, type Outcome } from '@picreation/core'
import type { History, Request, RunState, Update } from './shared/api'
import { FRAME, frameParamsProblem } from './shared/frame'
import {
  currentInputs,
  currentResult,
  IMAGE,
  imageParamsProblem,
  readImage,
  runBlocker,
  stepChain,
  type Input,
  type Recipe,
  type Result,
} from './shared/image'
import { editOf, shown, staleSteps, stepBlocker, stepName, type Output } from './shared/steps'
import type { CheckResult } from '@picreation/plugin-api'
import type { Generated, Job, Runner } from './backend'
import { appCommands } from './commands'
import type { Project } from './project'
import { RunQueue, type Run } from './runs'

/**
 * What a session needs from the backends: something to run its jobs, a check of a job before it runs, and the recipe a
 * new picture would get, which edits of an imported picture draw with.
 */
export interface SessionBackends {
  runner(assetPath: (asset: string) => string | null): Runner
  check(job: Job, assetPath: (asset: string) => string | null): Promise<CheckResult>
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
  readonly #unsubscribe: () => void
  readonly #backends: SessionBackends
  readonly #runner: Runner

  constructor(project: Project, backends: SessionBackends, events: SessionEvents, newId: () => string) {
    this.project = project
    this.#backends = backends
    // A closed session's late runs and saves must not reach the pages, which by then show another project.
    const open =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) => {
        if (!this.#closed) fn(...args)
      }
    this.bus = new CommandBus([...builtinCommands, ...appCommands], { newId, document: project.document, onListenerError: events.error })
    this.#runner = backends.runner((asset) => project.assetPath(asset))
    this.runs = new RunQueue({
      job: (node, kind) => (kind === 'steps' ? this.#stepsRun(node) : this.#generateRun(node)),
      changed: open(events.runs),
    })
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

  /** Whether `node` would run as it is now, by the backend's own check. */
  check(node: string): Promise<CheckResult> {
    const job = this.#job(node)
    if (typeof job === 'string') return Promise.resolve({ ok: false, reason: job })
    return this.#backends.check(job, (asset) => this.project.assetPath(asset))
  }

  /** Waits for every save asked for so far, e.g. before the app quits or another project opens. */
  flush(): Promise<void> {
    return this.project.saved()
  }

  /** Stops the runs and stops telling the pages anything, then waits for the last save. */
  close(): Promise<void> {
    this.#closed = true
    this.#unsubscribe()
    for (const run of this.runs.states()) this.runs.cancel(run.node)
    return this.flush()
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
    return async (signal, progress, preview) => this.#done(job, await this.#runner.generate(job, signal, progress, preview), signal)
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
          made: { input: input.asset, edit: editOf(step), ...(made.seed === undefined ? {} : { seed: made.seed }) },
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

  async #done(job: Job, pictures: Generated[], signal: AbortSignal): Promise<void> {
    const results: Result[] = []
    for (const picture of pictures) {
      const asset = await this.project.putAsset(picture.bytes)
      results.push({
        asset,
        width: picture.width,
        height: picture.height,
        made: { recipe: job.recipe, inputs: job.inputs, seed: picture.seed },
      })
    }
    // Cancelled while its pictures were being stored, or the node was deleted: the pictures stay in assets/ unused.
    const p = readImage(this.bus.document.nodes[job.node])
    if (signal.aborted || this.#closed || !p) return
    this.#system(job.node, { results: [...p.results, ...results], current: p.results.length })
  }
}
