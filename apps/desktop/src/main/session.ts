/**
 * One open project: its document behind the command bus, the run queue, and saving. Main is the only place the
 * document changes; the window sends requests and gets every change back as an update.
 */
import { builtinCommands, CommandBus, type Outcome } from '@picreation/core'
import type { History, Request, RunState, Update } from '../shared/api'
import { currentInputs, IMAGE, imageParamsProblem, readImage, runBlocker, type Input, type Result } from '../shared/image'
import type { Generated, ImageBackend, Job } from './backend'
import { appCommands } from './commands'
import type { Project } from './project'
import { RunQueue } from './runs'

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

  constructor(project: Project, backend: ImageBackend, events: SessionEvents, newId: () => string) {
    this.project = project
    // A closed session's late runs and saves must not reach the window, which by then shows another project.
    const open =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) => {
        if (!this.#closed) fn(...args)
      }
    this.bus = new CommandBus([...builtinCommands, ...appCommands], { newId, document: project.document, onListenerError: events.error })
    this.runs = new RunQueue(backend, {
      job: (node) => this.#job(node),
      done: (job, pictures, signal) => this.#done(job, pictures, signal),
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

  /** Runs a request from the window as the user. Image params are checked here, since the core takes any JSON. */
  execute({ command, args, baseRev }: Request): Outcome {
    const problem = this.#imageProblem(command, args)
    if (problem) return { ok: false, code: 'invalid_args', message: problem, rev: this.bus.rev }
    return this.bus.execute({ command, args, actor: 'user', ...(baseRev === undefined ? {} : { baseRev }) })
  }

  /** Waits for every save asked for so far, e.g. before the app quits or another project opens. */
  flush(): Promise<void> {
    return this.project.saved()
  }

  /** Stops the runs and stops telling the window anything, then waits for the last save. */
  close(): Promise<void> {
    this.#closed = true
    this.#unsubscribe()
    for (const run of this.runs.states()) this.runs.cancel(run.node)
    return this.flush()
  }

  #imageProblem(command: string, args: unknown): string | null {
    const a = (args ?? {}) as { type?: unknown; id?: unknown; params?: unknown; recipe?: unknown }
    if (command === 'node.create' && a.type === IMAGE) return imageParamsProblem(a.params)
    const node = typeof a.id === 'string' ? this.bus.document.nodes[a.id] : undefined
    if (node?.type !== IMAGE) return null
    if (command === 'node.setParams' && typeof a.params === 'object') return imageParamsProblem({ ...node.params, ...a.params })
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
    // A run's pictures are the app's doing, not an edit: undo takes back the edits around a run, never the run itself.
    const outcome = this.bus.execute({
      command: 'node.setParams',
      args: { id: job.node, params: { results: [...p.results, ...results], current: p.results.length } },
      actor: 'system',
    })
    if (!outcome.ok) throw new Error(outcome.message)
  }
}
