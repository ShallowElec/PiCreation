/**
 * One open project: its document behind the command bus, the run queue, and saving. The kernel is the only place
 * the document changes; pages send requests and get every change back as an update. Runs that make something are kept
 * on disk while they last (see KeptRuns), so a session opened after a restart picks them up with `resume`.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  builtinCommands,
  CommandBus,
  type Actor,
  type Change,
  type Effect,
  type Invocation,
  type Outcome,
  type ProjectDocument,
} from '@picreation/core'
import { aiLabel, APP } from './shared/aiLabel'
import type { Cancellation, History, PipelineInfo, Request, RunKind, RunState, SaveState, Update } from './shared/api'
import type { Principal } from './shared/auth'
import type { ObjectPoint } from './shared/calls/document'
import {
  currentInputs,
  currentResult,
  inputEdges,
  isPictureAsset,
  kindOf,
  madeFrom,
  madeNow,
  projectCost,
  promptSource,
  readImage,
  runBlocker,
  runRecipe,
  sendable,
  shownAsset,
  stepChain,
  sumCosts,
  type GridAxis,
  type ImageParams,
  type Input,
  type Offering,
  type Provenance,
  type Recipe,
  type Result,
} from './shared/image'
import { choicesNamed, exportedMade } from './shared/exported'
import { replacesOwn } from './shared/text'
import { pathFree, pathFreeRecipe, refHash, renamedRecipe, type ChoiceKind, type CurrentIds } from './shared/models'
import { callOf, shown, staleUpTo, type Link, type Output, type Step, type StepCallRecord, type StepCheck } from './shared/steps'
import type { CheckResult, Cost, ExportMeta, Made, ModelEntry, StepMade } from '@picreation/plugin-api'
import type { Backends, Job, Runner, TaskCall } from './backend'
import { grayMask, pictureSize } from './codec'
import { stepsProblem, type EditSteps, type StepInput, type StepJob } from './editSteps'
import { FilmJobs } from './film/jobs'
import { authorizer, type Grants } from './permissions'
import { referencedAssets, unusedFiles, type AssetFile } from './assetUsage'
import { fileSays } from './label/file'
import { madeIn } from './label/made'
import { appCommands } from './commands'
import { estimate, type Pricing } from './estimate'
import { throttleRuns } from './runsThrottle'
import { undoTarget } from './undo'
import type { KeptCancellation, KeptRun, KeptRuns } from './keptRuns'
import type { Ledger } from './ledger'
import { unpaid, type Spend } from './spend'
import type { NodeTypes } from './nodeTypes'
import type { Project } from './project'
import type { Account } from './shared/calls/worker'
import { LOCAL_LANE, originAccount, RunFailure, RunQueue, type Lane, type Run, type RunOrigin } from './runs'
import { saidOf } from './said'
import { accountOf, actorOf, isPerson, OWNER } from './auth'
import { readiness } from './shared/readiness'
import { resolveRefs } from './shared/refs'
import { KernelError } from './shared/rpc'

/** Sound has no picture; it shows as a strip of this size. */
const SOUND_STRIP = { width: 1024, height: 256 }
/** What a run the app closed on in the middle of a request says after the next start (`Session.resume`). */
const INTERRUPTED = '已中断：应用关闭时还在生成'

/** What each command does to the project, by id; the field types only name undo steps, so none are needed here. */
const EFFECTS = new Map<string, Effect>([...builtinCommands, ...appCommands(() => undefined)].map((c) => [c.id, c.effect]))

/** What a run's results have cost so far; one run's requests all go to one backend, which charges in one currency. */
function spentOn(results: Result[]): Cost | undefined {
  return sumCosts(results.flatMap((r) => r.made?.cost ?? []))[0]
}

/** The pictures a run of `node` uses now: its inputs that have one. */
const usedInputs = (doc: ProjectDocument, node: string): Input[] => currentInputs(doc, node).filter((i): i is Input => i.asset !== null)

/**
 * What picture `node`, of recipe `recipe`, runs as now: the recipe as it runs (`runRecipe`), with its own prompt beside
 * it, which a text that feeds the picture, now or once it is connected later, joins again (`ownRecipe`), and the inputs
 * it uses. While a text's words take the place of the picture's own (`replacesOwn`), its own prompt has no part in the
 * run and none is kept, so taking the result's settings back later leaves the picture's own prompt as it is then.
 */
function jobOf(doc: ProjectDocument, node: string, recipe: Recipe): Job {
  const source = promptSource(doc, node)
  const own = source && replacesOwn(source.text.text, source.mode) ? {} : { ownPrompt: recipe.prompt }
  return { node, recipe: runRecipe(doc, node, recipe), ...own, inputs: usedInputs(doc, node) }
}

/**
 * `nodes` in the order asked, except that each comes after those of them it takes an input from: a run reads its inputs
 * when it starts, so one queued after the pictures it uses reads what their runs made.
 */
function upstreamFirst(doc: ProjectDocument, nodes: string[]): string[] {
  const asked = new Set(nodes)
  // Marked on the way in, so a loop in a document that somehow has one ends instead of recursing forever.
  const seen = new Set<string>()
  const order: string[] = []
  const visit = (node: string): void => {
    if (seen.has(node)) return
    seen.add(node)
    for (const { edge } of inputEdges(doc, node)) if (asked.has(edge.from.node)) visit(edge.from.node)
    order.push(node)
  }
  nodes.forEach(visit)
  return order
}

/** `job` for `account`, whose keys it signs in with, when one is named. */
const forAccount = (job: Job, account: string | undefined): Job => (account === undefined ? job : { ...job, account })

/** `kept`'s job as it runs: for the account that started it, which is kept once with the run, as its origin's. */
const forRun = ({ job, origin }: KeptRun): Job => forAccount(job, origin?.account)

/**
 * What a session needs from the backends: something to run its jobs, a check of a job before it runs, whether a model
 * has a price, the edit steps the plugins contribute, an engine task to run, the recipe a new picture would get, which
 * edits of an imported picture draw with, what a job's results record as made by, if that is still known, that they were
 * kept, what a job would be sent as, and how a picture's recipe is written into its file.
 */
export interface SessionBackends {
  /** What a run failed with as a page may show it (`RunHooks.shown`). */
  shown?: (message: string) => string
  queryCancellation?: Backends['queryCancellation']
  runner(assetPath: (asset: string) => string | null): Runner
  /** The id a project names a model, LoRA, VAE or ControlNet by now, for one it may name it by from before; see Backends.current. */
  current: CurrentIds
  /** Whether a backend has yet to report, so an id `current` does not know may still be one it offers; see Backends.starting. */
  starting(): boolean
  check(job: Job, assetPath: (asset: string) => string | null): Promise<CheckResult>
  priced(job: Job): boolean
  /** Why a run of `recipe` for `account` would not start, so it is refused before it is queued; see Backends.blocked. */
  blocked(recipe: Recipe, account: string | undefined): string | null
  /** The models the backends list as `account` sees them, with what each takes, and what each backend offers (`Backends.info`). */
  offering(account: string | undefined): Offering
  /** The lane a generation with `model` for `account` waits in: the place it runs (`laneAt`). */
  laneOf(model: string, account: string | undefined): Lane
  /** Checks and runs edit steps in their plugins' processes; see editSteps.ts. */
  steps: Pick<EditSteps, 'check' | 'run' | 'contribution' | 'settingsProblem'>
  /** Runs an engine task on the model `Backends.task` chooses, into `dir`, an empty folder the session removes after. */
  task(call: TaskCall, dir: string): Promise<Made>
  /** Whether `task` would run `call`, and what it would cost. */
  checkTask(call: TaskCall): Promise<CheckResult>
  newRecipe(): Recipe
  provenance(job: Job): Provenance | undefined
  /** A request of `job` made results the session kept, so the models it ran with were used now. */
  used(job: Job): void
  pipeline(
    job: Job,
    assetPath: (asset: string) => string | null,
  ): Promise<Pick<PipelineInfo, 'request' | 'backend' | 'models' | 'description'>>
  /** Rewrites the picture in `file`, of type `mime`, with `meta` inside (`ImageFormats.embedFile`). */
  embed(file: string, mime: string, meta: ExportMeta): Promise<void>
}

export interface SessionEvents {
  update(update: Update): void
  runs(runs: RunState[]): void
  cancellations?(): void
  /** The ledger recorded another cost of a model call or a tool, so what the project spent outside runs changed. */
  llmSpent(): void
  /** The ledger recorded another cost, of a run or anything else, so what the project has spent changed. */
  spent(): void
  /** Whether the project's file has the changes, as that changes. */
  save(state: SaveState): void
  /** A save or a subscriber failed; the change itself stands. */
  error(error: unknown): void
}

export class Session {
  readonly bus: CommandBus
  readonly runs: RunQueue
  readonly documentId = randomUUID()
  readonly project: Project
  /** What was spent here, which the budget weighs: the document's records go when a picture does. */
  readonly ledger: Ledger
  /** What the project does with FFmpeg for its film. */
  readonly films = new FilmJobs()
  #closed = false
  /** Closed with its runs kept for the next start, so what they still do is kept too. */
  #keeping = false
  /**
   * While `resume` queues the kept runs one by one: a run kept for a node not queued yet is still to be picked up, not
   * done with, so the runs are not forgotten as the queue changes meanwhile.
   */
  #resuming = false
  /** What each run under way has put down in the ledger so far, by its node, which runs one thing at a time. */
  readonly #charged = new Map<string, Cost[]>()
  /**
   * What the budget gate weighed a run at, for a generation the job it weighed (`job`), and for a run of edit steps the
   * step it runs up to (all that are out of date when undefined) and whether it is free (`runSteps`), by its node, from
   * when it is started until its job is made.
   */
  readonly #weighed = new Map<string, { cost: Cost[]; until: string | undefined; free?: boolean; job?: Job | string }>()
  /** How many results the runs each turn started have added, by turn: a free run puts nothing in the ledger. */
  readonly #generated = new Map<string, number>()
  readonly #unsubscribe: () => void
  readonly #saveDocument: () => void
  #lastWrite = Promise.resolve()
  readonly #backends: SessionBackends
  readonly #runner: Runner
  readonly #kept: KeptRuns
  readonly #reportCancellations: () => void
  readonly #refreshing = new Map<string, Promise<void>>()
  readonly #unsaved = new Map<string, { record: KeptCancellation; release(): void }>()
  /** Where a failed save of the kept runs is reported. */
  readonly #keepError: (error: unknown) => void
  /** A server's session, where several people spend in one project (`RunHooks.accountNeeded`). */
  readonly #accountNeeded: boolean
  /**
   * A single-user project with neither a run of the person in its ledger nor a cost on its pictures when it opened: the
   * first priced picture it gets, pasted or made, writes the 「此前的花费」 of nothing, so its next open carries none over.
   */
  #uncarried = false
  /** How the project's file stands, as last told the pages, for a page that opens after. */
  #saved: SaveState = { state: 'saved' }
  readonly #pricing: Pricing = {
    priced: (job) => this.#backends.priced(job),
    check: (job) => this.#backends.check(job, (asset) => this.project.assetPath(asset)),
  }

  /**
   * `grants` are the kernel's; the bus checks them for actors other than the person and the app. Every write is checked
   * against `nodeTypes` and the settings of the edit steps it writes, and as the document opens, a node whose type can raise its params is raised to that type's
   * version. `ledger` is the project's. `accountNeeded` makes it a server's session: every run names the account it is
   * for, which its spend is put down to and its picture records as who started it.
   */
  constructor(
    project: Project,
    backends: SessionBackends,
    events: SessionEvents,
    newId: () => string,
    kept: KeptRuns,
    grants: Grants,
    nodeTypes: NodeTypes,
    ledger: Ledger,
    accountNeeded = false,
  ) {
    this.project = project
    this.ledger = ledger
    this.#accountNeeded = accountNeeded
    this.#backends = backends
    this.#kept = kept
    // A closed session's late runs and saves must not reach the pages, which by then show another project.
    const open =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) => {
        if (!this.#closed) fn(...args)
      }
    const { nodes, edges } = project.document
    const fieldType = (kind: string, key: string) => backends.steps.contribution(kind)?.settings[key]?.type
    this.bus = new CommandBus([...builtinCommands, ...appCommands(fieldType)], {
      newId,
      document: { nodes: Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, nodeTypes.migrate(node)])), edges },
      onListenerError: events.error,
      authorize: authorizer(grants),
      check: (changes, doc) => nodeTypes.check(changes, doc) ?? stepsProblem(changes, (step) => backends.steps.settingsProblem(step)),
      basis: (node) => nodeTypes.basis(node),
      restate: (node) => nodeTypes.restate(node),
      shown: (node, doc) => nodeTypes.shown(node, doc),
    })
    this.#runner = backends.runner((asset) => project.assetPath(asset))
    // Held-back progress is sent later, so whether the session is still open is asked when it goes, not when it came.
    this.#reportCancellations = open(() => events.cancellations?.())
    const report = throttleRuns(open(events.runs))
    this.runs = new RunQueue({
      accountNeeded,
      ...(backends.shown ? { shown: backends.shown } : {}),
      job: (node, kind, origin) => {
        const run = kind === 'steps' ? this.#stepsRun(node, origin) : this.#generateRun(node, origin)
        if (typeof run !== 'string') this.#startedBy(node, origin)
        return run
      },
      lane: (node, kind, origin) => {
        const p = readImage(this.bus.document.nodes[node])
        if (kind === 'steps') {
          // The run goes through the steps out of date up to the one it was asked to stop at (`runSteps`).
          const steps = p ? staleUpTo(stepChain(p), this.#weighed.get(node)?.until).map((l) => l.step) : []
          return this.#stepsLane(steps, origin?.account)
        }
        // A generation sends the job the budget gate weighed (`generate`), whose model may no longer be its picture's.
        const weighed = this.#weighed.get(node)?.job
        const model = typeof weighed === 'object' ? weighed.recipe.model : p?.recipe?.model
        return model === undefined ? LOCAL_LANE : this.#generationLane(node, model, origin)
      },
      reads: (node) => inputEdges(this.bus.document, node).map(({ edge }) => edge.from.node),
      madeFrom: (node) => madeNow(this.bus.document, node),
      steps: (node) => {
        const p = readImage(this.bus.document.nodes[node])
        return p ? stepChain(p) : []
      },
      cancelWaiting: (node) => {
        const kept = this.#kept.list().find((entry) => entry.job.node === node)
        if (!kept?.lookup || this.#keeping) return
        const watch = this.#watchCloud(AbortSignal.abort(), () => kept, kept.index, kept.lookup.platform)
        watch.finish().catch(events.error)
      },
      changed: open((runs) => {
        // A kept run is done with once its node is neither queued nor running: made, failed or cancelled.
        const live = new Set(runs.flatMap((r) => (r.state === 'failed' ? [] : [r.node])))
        if (!this.#resuming) this.#kept.forget((node) => live.has(node)).catch(events.error)
        this.#kept.fail(this.runs.failures()).catch(events.error)
        for (const node of this.#charged.keys()) if (!live.has(node)) this.#charged.delete(node)
        report(runs)
      }),
    })
    this.#keepError = events.error
    if (!accountNeeded) this.#carryOver()
    ledger.listen(
      open((entry) => {
        if (!entry.cost.length) return
        if (entry.kind !== 'run') events.llmSpent()
        events.spent()
      }),
    )
    const update = open(events.update)
    const tell = open(events.save)
    const saveState = (state: SaveState) => {
      this.#saved = state
      tell(state)
    }
    // Saves run one after another, each writing the whole document, so the last to finish says how the file stands.
    let saving = 0
    const settled = (state: SaveState) => --saving === 0 && saveState(state)
    this.#saveDocument = () => {
      if (saving++ === 0) saveState({ state: 'saving' })
      this.#lastWrite = this.project.save(this.bus.document)
      void this.#lastWrite.then(
        () => settled({ state: 'saved' }),
        (error: unknown) => {
          settled({ state: 'failed', reason: error instanceof Error ? error.message : String(error) })
          events.error(error)
        },
      )
    }
    this.#unsubscribe = this.bus.subscribe((broadcast) => {
      update({ broadcast, history: this.history() })
      if (this.#uncarried && this.#priced(broadcast.changes)) {
        this.#uncarried = false
        this.#carried([])
      }
      this.runs.recheck()
      // A node that is gone has nothing to run for.
      for (const change of broadcast.changes) if (change.table === 'nodes' && !change.after) this.runs.cancel(change.id)
      this.#saveDocument()
    })
  }

  /** Whether the project's file has the changes, as the pages were last told on `save`. */
  get saved(): SaveState {
    return this.#saved
  }

  /** Capture the write at dispatch time. A later successful save must not turn this write's failure into an acknowledgement. */
  written(rev: number): Promise<void> {
    if (rev !== this.bus.rev) throw new Error('项目版本已更改')
    return this.#lastWrite
  }

  /** The steps the undo and redo of `actor`, at a page of the person `account`, would take (`undoTarget`). */
  history(actor: Actor = 'user', account?: string): History {
    const target = undoTarget(actor, this.stepAccount(account).account)
    return { undo: this.bus.undoLabelOf(target), undoRev: this.bus.undoRevOf(target), redo: this.bus.redoLabelOf(target) }
  }

  /**
   * What a command for the person `account` adds to its invocation, so its step is kept under them: their account on
   * a server's kernel, which undoes by person (`undoTarget`); nothing elsewhere, where undo is as it always was.
   */
  stepAccount(account: string | undefined): Pick<Invocation, 'account'> {
    return this.#accountNeeded && account !== undefined ? { account } : {}
  }

  /** What the command `id` does to the project, which decides the scope a page needs to send it; undefined for none such. */
  effectOf(id: string): Effect | undefined {
    return EFFECTS.get(id)
  }

  /**
   * Runs a request from a page of `principal`'s, as them (`actorOf`) and for their person (`accountOf`); undefined is
   * an in-process caller, which is the owner. It has no default: a step left without its person on a server's kernel
   * is one nobody's undo takes.
   */
  execute({ command, args, baseRev, documentId }: Request, principal: Principal | undefined): Outcome {
    if (documentId !== undefined && documentId !== this.documentId)
      return { ok: false, code: 'stale', message: '项目已切换', rev: this.bus.rev }
    const by = { actor: actorOf(principal), ...this.stepAccount(accountOf(principal)) }
    const outcome = this.bus.execute({ command, args, ...by, ...(baseRev === undefined ? {} : { baseRev }) })
    // Retrying an identical draft after a failed write produces no changes and hence no broadcast to save it.
    if (command === 'film.save' && outcome.ok && this.#saved.state === 'failed') this.#saveDocument()
    return outcome
  }

  /** Redoes as `actor`, for the person `account`, what `history(actor, account)` names. */
  redo(actor: Actor, baseRev?: number, account?: string): Outcome {
    const travel = { actor, ...(baseRev === undefined ? {} : { baseRev }) }
    const target = undoTarget(actor, this.stepAccount(account).account)
    if (target === undefined) return this.bus.redo(travel)
    return 'account' in target ? this.bus.redoByAccount(target.account, travel) : this.bus.redoByActor(actor, travel)
  }

  /**
   * Puts in place, in each picture's recipe, the refs a choice of the backends `info` now answers to, as once the file
   * a reproduced or imported picture was waiting on has downloaded. It is the app's doing, not a step to undo. A picture
   * with no refs is left as it is, and so is a model picked since. A grid cell's LoRA axis that names a LoRA ref, as a
   * server's kernel leaves one whose path it dropped (`pathFreeRecipe`), follows it to the choice it is put in place as.
   * A step's model and a ControlNet that an export named by its file's name alone, which no ref stands for, are named
   * as the choice of that name (`choicesNamed`), once every backend has reported: the name may be the id of a choice a
   * backend still starting offers, and it cannot be undone.
   */
  fillRefs(info: Offering, models: ModelEntry[]): void {
    for (const [id, node] of this.#backends.starting() ? [] : Object.entries(this.bus.document.nodes)) {
      const p = readImage(node)
      const changed = p && choicesNamed(p, info, (kind) => this.#backends.steps.contribution(kind))
      if (changed && Object.keys(changed).length) this.#system(id, changed)
    }
    for (const [id, node] of Object.entries(this.bus.document.nodes)) {
      const p = readImage(node)
      if (!p?.recipe?.refs.length) continue
      const { recipe } = p
      // The model ref stands for the recipe's model only while the recipe keeps the name the import gave it, or the id
      // of the ref's hash, as a shared recipe names the file. A model picked since stays even once no backend offers it,
      // so the ref goes, with the fill that writes the recipe.
      const ref = recipe.refs.find((r) => r.kind === 'model')
      const picked =
        ref !== undefined && recipe.model !== ref.name.trim() && (ref.sha256 === undefined || refHash(recipe.model) !== ref.sha256)
      const ready = readiness(picked ? { ...recipe, refs: recipe.refs.filter((r) => r !== ref) } : recipe, info, models, [])
      if (!ready || !('needs' in ready) || !ready.fill) continue
      const outcome = this.bus.execute({ command: 'image.setRecipe', args: { id, recipe: ready.fill }, actor: 'system' })
      if (!outcome.ok) throw new Error(outcome.message)
      const { model } = ready.fill
      const axis = (a: GridAxis): GridAxis => {
        if (a.kind !== 'lora') return a
        const ref = recipe.refs.find((r) => r.kind === 'lora' && r.name === a.id)
        const now = ref && resolveRefs([ref], info, models, model).loras[0]?.id
        return now ? { ...a, id: now } : a
      }
      const gridAxes = p.gridAxes?.map(axis)
      if (gridAxes?.some((a, i) => a !== p.gridAxes?.[i])) this.#system(id, { gridAxes })
    }
  }

  /** How many results the runs started in `turn` have added to their pictures so far, free ones included. */
  generated(turn: string): number {
    return this.#generated.get(turn) ?? 0
  }

  /**
   * Names the models each picture uses by the ids `SessionBackends.current` gives for the ids they had: those of a
   * project made while each backend named a file its own way, or before the library hashed the file. That is the model,
   * LoRAs, VAE and ControlNet of its recipe and of the recipes and provenance its results were made with, and the models its edit steps
   * and their outputs name. An id no backend knows stays, so the recipe shows the model it needs. It is the app's doing,
   * not a step to undo, and changes nothing once every id is current. What was made changes with what it was made
   * from, so a picture or a step that was current stays current.
   *
   * A server's session keeps no path in the project, which every member who opens it is sent: an id no backend knows
   * that holds one, from before the server's ids were path-free or from a project made on someone's own machine, is
   * named as the picture knows its file instead (`pathFree`), its grid axes too. One that comes to a name alone then
   * reads as an import names a file it cannot find (`pathFreeRecipe`), so the picture says what it lacks. That waits
   * until every backend has reported: the id may be one a backend still starting offers, and it cannot be undone.
   */
  renameModels(): void {
    const known: CurrentIds = (kind, id) => this.#backends.current(kind, id)
    const named = (models: Provenance['models'], current: CurrentIds): Provenance['models'] => {
      const renamed = models.map((m) => {
        const now = current(m.kind, m.id)
        return now && now !== m.id ? { ...m, id: now } : m
      })
      return renamed.every((m, i) => m === models[i]) ? models : renamed
    }
    const server = this.#accountNeeded && !this.#backends.starting()
    for (const [id, node] of Object.entries(this.bus.document.nodes)) {
      const p = readImage(node)
      if (!p) continue
      const current: CurrentIds = server ? (kind, model) => known(kind, model) ?? pathFree(kind, model, p) : known
      const kept = (kind: ChoiceKind, model: string) => known(kind, model) !== undefined
      const renamed = (r: Recipe) => (server ? pathFreeRecipe(renamedRecipe(r, known), p, kept) : renamedRecipe(r, known))
      const recipe = p.recipe && renamed(p.recipe)
      const results = p.results.map((r) => {
        if (!r.made) return r
        const made = renamed(r.made.recipe)
        const models = r.made.provenance && named(r.made.provenance.models, current)
        if (made === r.made.recipe && models === r.made.provenance?.models) return r
        const provenance = r.made.provenance && models ? { ...r.made.provenance, models } : undefined
        return { ...r, made: { ...r.made, recipe: made, ...(provenance ? { provenance } : {}) } }
      })
      const steps = p.steps.map((step) => {
        const settings = this.#renamedSettings(step.kind, step.settings, current)
        return settings === step.settings ? step : { ...step, settings }
      })
      const outputs = Object.fromEntries(
        Object.entries(p.outputs).map(([step, o]) => {
          const settings = this.#renamedSettings(o.made.step.kind, o.made.step.settings, current)
          return [step, settings === o.made.step.settings ? o : { ...o, made: { ...o.made, step: { ...o.made.step, settings } } }]
        }),
      )
      const axis = (a: GridAxis): GridAxis => {
        if (a.kind !== 'lora') return a
        const now = current('lora', a.id)
        return now && now !== a.id ? { ...a, id: now } : a
      }
      const gridAxes = server ? p.gridAxes?.map(axis) : p.gridAxes
      const changed = {
        ...(recipe !== p.recipe ? { recipe } : {}),
        ...(results.some((r, i) => r !== p.results[i]) ? { results } : {}),
        ...(steps.some((s, i) => s !== p.steps[i]) ? { steps } : {}),
        ...(Object.entries(outputs).some(([step, o]) => o !== p.outputs[step]) ? { outputs } : {}),
        ...(gridAxes?.some((a, i) => a !== p.gridAxes?.[i]) ? { gridAxes } : {}),
      }
      if (Object.keys(changed).length) this.#system(id, changed)
    }
  }

  /** A step's `settings`, each model a model field names by an id it had before named by its id now (`current`); `settings` itself when none is. */
  #renamedSettings(kind: string, settings: StepCallRecord['settings'], current: CurrentIds): StepCallRecord['settings'] {
    const fields = this.#backends.steps.contribution(kind)?.settings ?? {}
    let renamed = settings
    for (const [key, field] of Object.entries(fields)) {
      const id = settings[key]
      // '' leaves the model to the app.
      if (field.type !== 'model' || typeof id !== 'string' || !id) continue
      const now = current('model', id)
      if (now && now !== id) renamed = { ...renamed, [key]: now }
    }
    return renamed
  }

  /**
   * Makes pictures `nodes` again for `origin`, each then running its edit steps that are on, as one run: the steps are a
   * stack on the picture, which a new picture puts out of date, so the card ends on the picture it shows. `weighed` is
   * what the budget gate weighed each at, by node; what its generation does not spend of that is left for its steps.
   * `jobs` are the jobs it weighed (`job`), which are queued as they were: a line drawn while the person was asked about
   * the cost was not weighed, so it is not sent, and the picture comes out of date. A picture runs after those of
   * `nodes` it uses (`upstreamFirst`).
   */
  generate(nodes: string[], origin?: RunOrigin, weighed = new Map<string, Cost[]>(), jobs = new Map<string, Job | string>()): void {
    for (const node of nodes) {
      const job = jobs.get(node)
      this.#weighed.set(node, { cost: weighed.get(node) ?? [], until: undefined, ...(job === undefined ? {} : { job }) })
    }
    try {
      this.runs.start(upstreamFirst(this.bus.document, nodes), 'generate', origin)
    } finally {
      for (const node of nodes) this.#weighed.delete(node)
    }
  }

  /**
   * Runs picture `node`'s edit steps that are out of date, up to step `until` when given, for `origin`; when none is,
   * there is nothing to do. `weighed` is what the budget gate weighed them at, which their engine calls use up; what
   * they cost past it is weighed again. A `free` run, as an instant one is, spends nothing: it runs none of the steps
   * once one of them, as they are when it starts, calls an engine or costs anything.
   */
  runSteps(node: string, origin?: RunOrigin, weighed: Cost[] = [], until?: string, free = false): void {
    const p = readImage(this.bus.document.nodes[node])
    if (p && staleUpTo(stepChain(p), until).length === 0) return
    // The queue makes the run's job at once, which takes what it was weighed at and how far it goes from here.
    this.#weighed.set(node, { cost: weighed, until, free })
    try {
      this.runs.start([node], 'steps', origin)
    } finally {
      this.#weighed.delete(node)
    }
  }

  /**
   * Whether `node` would run for `account` as it is now, or with `recipe` instead of its own, by the backend's own
   * check, with their keys.
   */
  check(node: string, account: string | undefined, recipe?: Recipe): Promise<CheckResult> {
    const job = this.job(node, account)
    if (typeof job === 'string') return Promise.resolve({ ok: false, reason: job })
    return this.#backends.check(forAccount(recipe ? { ...job, recipe } : job, account), (asset) => this.project.assetPath(asset))
  }

  /**
   * About what a run of `node` would cost now, for the budget to weigh: making it, by the backend's check times the
   * pictures it makes (with `recipe` in place of its own, for a picture about to be added with `node`'s inputs), and then
   * its edit steps that are on, which the new picture puts out of date (`generate`); its edit steps, the steps out of
   * date (up to step `until`, when given). Steps cost what `checkSteps` says, up to the first that cannot run, where
   * the run stops. For making it, only a priced model is checked, since a check can take seconds (an engine still
   * loading) and a free run cannot take the spend anywhere. Edit steps are always checked: a step may draw on a priced
   * model of its own, whatever the recipe's. A check that fails adds nothing: the run itself reports what goes wrong.
   * Checked as a run for `account` would be.
   */
  async estimate(node: string, kind: RunKind, account: string | undefined, recipe?: Recipe, until?: string): Promise<Cost[]> {
    if (kind === 'steps') return this.#stepsCost(node, account, (links) => staleUpTo(links, until))
    const job = this.job(node, account)
    if (typeof job === 'string') return []
    const cost = await estimate(forAccount(recipe ? { ...job, recipe } : job, account), this.#pricing)
    const made = cost ? [cost] : []
    // A picture about to be added has no steps of its own.
    if (recipe) return made
    return sumCosts([...made, ...(await this.#stepsCost(node, account, (links) => links.filter((l) => l.step.on)))])
  }

  /**
   * What `checkSteps` says picture `node`'s steps that `which` picks would cost for `account`, up to the first that
   * cannot run. The steps are checked from the picture they read now: before a picture is made again, the one it had.
   */
  async #stepsCost(node: string, account: string | undefined, which: (links: Link[]) => Link[]): Promise<Cost[]> {
    const p = readImage(this.bus.document.nodes[node])
    const run = new Set(p ? which(stepChain(p)).map((l) => l.step.id) : [])
    // Most pictures have no steps, and a check of none still reads the picture.
    if (!run.size) return []
    const costs: Cost[] = []
    for (const check of await this.checkSteps(node, account).catch(() => [])) {
      if (!run.has(check.id)) continue
      if (check.blocker) break
      costs.push(...check.costs)
    }
    return sumCosts(costs)
  }

  /**
   * What picture `node` would run as now, with the inputs that have a picture and its edit steps that are on, and why
   * it would not run, when it would not: a draft is shown as far as it goes. As it would run for `account`. With
   * `result`, what made that result instead: its recipe and the pictures it was made from, which ran, so nothing blocks.
   */
  async pipeline(node: string, account: string | undefined, result?: number): Promise<PipelineInfo> {
    const doc = this.bus.document
    const p = readImage(doc.nodes[node])
    let job: Job
    if (result === undefined) job = this.runJob(node, account)
    else {
      const made = p?.results[result]?.made
      if (!made) throw new KernelError('not-found', `this picture has no result ${result} made here`)
      job = forAccount({ node, recipe: made.recipe, inputs: made.inputs }, account)
    }
    const blocker = result === undefined ? runBlocker(doc, node, this.#backends.offering(account)) : null
    const sent = await this.#backends.pipeline(job, (asset) => this.project.assetPath(asset))
    return { ...sent, ...(blocker ? { blocker } : {}), inputs: job.inputs, steps: p?.steps.filter((s) => s.on) ?? [] }
  }

  /** What picture `node` would run as now for `account`, with the inputs that have a picture, as `pipeline` shows it. */
  runJob(node: string, account: string | undefined): Job {
    const doc = this.bus.document
    const p = readImage(doc.nodes[node])
    if (!p?.recipe) throw new Error(p ? '导入的图片没有生成流程' : '这不是图片')
    return forAccount(jobOf(doc, node, p.recipe), account)
  }

  /**
   * What each of picture `node`'s edit steps would do as they are now for `account`, in order, each from the output the
   * one before it would make: why it cannot run, the size it makes, what its engine calls cost and who runs them.
   */
  async checkSteps(node: string, account: string | undefined): Promise<StepCheck[]> {
    const p = readImage(this.bus.document.nodes[node])
    if (!p) return []
    const base = currentResult(p)
    const job = this.#stepJob(node, p, base ? stepInput(base) : null, p.steps)
    return this.#backends.steps.check(account === undefined ? job : { ...job, account })
  }

  /**
   * A mask of the object at `points` in picture `asset`, as the engine task `segment` selects it, stored as a new asset:
   * white on black, gray, at the picture's size. Nothing is kept between calls: each click of a selection sends all its
   * points again, and a backend whose model encodes the picture once keeps that itself. The model may be a cloud one
   * that charges for each click, so the task is handed to `pay`, which puts it through the budget gate. It runs for
   * `account` (`Call.account`), the one who clicked, with their keys.
   */
  async selectObject(
    asset: string,
    points: readonly ObjectPoint[],
    pay: (spend: Spend) => Promise<unknown>,
    account: Account | undefined,
  ): Promise<string> {
    const path = this.project.assetPath(asset)
    if (!path) throw new KernelError('not-found', `no asset ${asset}`)
    const { width, height } = await pictureSize(path)
    const call: TaskCall = {
      task: 'segment',
      // No picture's recipe: the model that selects is the one the app picks for the task.
      recipe: this.#backends.newRecipe(),
      media: [path],
      // The page points in shares of what it shows; the task takes the picture's pixels.
      params: { points: points.map((p) => ({ x: p.x * width, y: p.y * height, include: p.include })) },
      width,
      height,
      ...(account === undefined ? {} : { account: account.id, accountName: account.name }),
    }
    const dir = await mkdtemp(join(tmpdir(), 'picreation-segment-'))
    try {
      let made: Made | undefined
      let priced = false
      await pay({
        kind: 'spend',
        title: '选择物体',
        estimate: async () => {
          const checked = await this.#backends.checkTask(call)
          priced = checked.ok && !!checked.cost
          return checked.ok && checked.cost ? [checked.cost] : []
        },
        spend: async () => {
          made = await this.#backends.task(call, dir)
          // A priced model that does not say what it charged is put down at its estimate. One not weighed is not checked
          // for a price here either, as a check can take seconds and a click must not wait for it.
          return made.cost ? [made.cost] : priced ? undefined : []
        },
      })
      const mask = made?.outputs.find((o) => o.kind === 'image')
      if (!mask) throw new Error('引擎没有返回物体蒙版')
      return await this.project.putAsset(await grayMask(mask.file, width, height))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /**
   * What the run under way for `node` has put down in the ledger so far, per currency: the part of its estimate that is
   * spent already.
   */
  charged(node: string): Cost[] {
    return sumCosts(this.#charged.get(node) ?? [])
  }

  /** Waits for every save asked for so far, e.g. before the app quits or another project opens. */
  flush(): Promise<void> {
    return Promise.all([this.project.saved(), this.#kept.saved(), this.ledger.saved()]).then(() => undefined)
  }

  /**
   * The files of the project's assets/ that nothing uses: not the document, not `shared` (what the project's shares
   * hold), and not the runs kept on disk, whose results may be in no document yet when a run picks up after a restart.
   */
  async unusedFiles(shared: unknown): Promise<AssetFile[]> {
    const files = await this.project.assetFiles()
    // Read after the files, so a file stored while they were listed is seen with what uses it.
    const used = referencedAssets([this.bus.document, shared, this.#kept.list()])
    return unusedFiles(files, used, Date.now())
  }

  cancellations(account: string): Cancellation[] {
    return this.#kept.cancellations(account).map((c) => (this.#unsaved.has(c.id) ? { ...c, status: 'unsaved' } : c))
  }

  async refreshCancellation(account: string, id: string): Promise<void> {
    const record = this.#kept.pending(account, id)
    if (!record?.lookup?.reference || this.#unsaved.has(id)) throw new KernelError('not-found', '没有这条待核实的任务')
    const waiting = this.#refreshing.get(id)
    if (waiting) return waiting
    if (!this.#backends.queryCancellation) throw new KernelError('unavailable', '请到平台查看原任务')
    const { backend, plugin } = record.lookup
    const reference = record.lookup.reference
    const query = this.#backends
      .queryCancellation(backend, plugin, reference, account)
      .then(async (status) => {
        // Dismissal or a project switch while querying must not bring a warning back.
        if (this.#closed || status === 'unknown' || this.#kept.pending(account, id) !== record) return
        await this.#kept.cancel({ ...record, status })
        this.#reportCancellations()
      })
      .finally(() => this.#refreshing.delete(id))
    this.#refreshing.set(id, query)
    return query
  }

  async dismissCancellation(account: string, id: string): Promise<void> {
    if (this.#unsaved.has(id)) throw new KernelError('not-found', '没有这条待核实的任务')
    await this.#kept.dismiss(account, id)
    this.#reportCancellations()
  }

  async saveCancellation(account: string, id: string): Promise<void> {
    const waiting = this.#unsaved.get(id)
    if (!waiting || waiting.record.account !== account) throw new KernelError('not-found', '没有这条待保存的任务')
    await this.#kept.cancel(waiting.record)
    this.#unsaved.delete(id)
    waiting.release()
    this.#reportCancellations()
  }

  /** A cancellation belongs to one provider call, even for several pictures on the same node. */
  #watchCloud(signal: AbortSignal, current: () => KeptRun, index: number, platform: string) {
    let record: KeptCancellation | undefined
    let confirmed = false
    const cancel = () => {
      // On shutdown a submitted job is still being collected on the next start.
      if (this.#keeping) return
      const kept = current()
      record = {
        ...(kept.lookup ? { lookup: kept.lookup } : {}),
        version: 1,
        id: randomUUID(),
        account: kept.origin?.account ?? OWNER,
        node: kept.job.node,
        index,
        platform,
        at: Date.now(),
        status: 'cancelling',
      }
      this.#kept.cancel(record).catch(this.#keepError)
      this.#reportCancellations()
    }
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    return {
      receipt: () => {
        if (record) confirmed = true
      },
      finish: async () => {
        signal.removeEventListener('abort', cancel)
        if (!record) return
        const unknown: KeptCancellation = { ...record, status: 'unknown' }
        try {
          if (confirmed) await this.#kept.dismiss(record.account, record.id, true)
          else await this.#kept.cancel(unknown)
        } catch (error) {
          this.#keepError(error)
          // Do not let the next job take this slot while the only file on disk could still resume this one.
          const saved = Promise.withResolvers<void>()
          this.#unsaved.set(record.id, { record: unknown, release: saved.resolve })
          if (this.#closed) return
          this.#reportCancellations()
          await saved.promise
          return
        }
        this.#reportCancellations()
      },
    }
  }

  /** Cancels the runs, queued or running, and the film job that `account` started; a kept run is forgotten with it. */
  cancelAccount(account: string): void {
    this.films.cancelAccount(account)
    for (const { node } of this.runs.states()) if (this.runs.origin(node)?.account === account) this.runs.cancel(node)
  }

  /**
   * Queues the runs kept from before, to finish what they started, and lists the failures kept from before again. A run
   * that had sent a request nothing can find again, as the backend handed over no state for it, is not sent again, which
   * a platform may charge for twice: it keeps the pictures it made, which were charged as they came, and shows as
   * interrupted, for the person to run again, unless it had made them all. A run that had not started is held
   * (`RunState.paused`) until the person lets it go (`continueRuns`): the app may have been closed to stop it, and on a
   * platform it would spend as the project opens. One whose request the backend handed over state for is collected, as
   * that request was paid for already.
   */
  resume(): void {
    // Read first: each change to the runs below keeps the failures the queue has, which are none yet.
    const failures = this.#kept.failures()
    this.#resuming = true
    try {
      this.#requeue()
    } finally {
      this.#resuming = false
    }
    for (const failed of failures) if (this.bus.document.nodes[failed.node]) this.runs.restore(failed)
  }

  /** Queues each run kept from before, or lists it as interrupted, as `resume` says. */
  #requeue(): void {
    for (const kept of this.#kept.list()) {
      if (kept.sent && kept.state === undefined) {
        const { node } = kept.job
        if (kept.results.length) this.finishGeneration(kept, new AbortController().signal)
        this.#kept.forget((n) => n !== node).catch(this.#keepError)
        // Every request was made, so its picture is whole: what was cut off came after, its edit steps, which stay out of
        // date for the card's generate button to run. Making the picture again would spend its time and money twice.
        if (kept.index >= kept.job.recipe.count) continue
        // Listed until the picture runs again, whatever changed since: it tells what became of the run that was sent.
        if (this.bus.document.nodes[node]) this.runs.restore({ node, kind: 'generate', message: INTERRUPTED, interrupted: true })
        continue
      }
      // What it made before the restart was charged as it was stored.
      this.#charged.set(
        kept.job.node,
        kept.results.flatMap((r) => r.made?.cost ?? []),
      )
      const run = this.#generate(kept)
      const { node, recipe, inputs } = kept.job
      // It runs the recipe it was queued with, whose model may not be its picture's now.
      const lane = this.#generationLane(node, recipe.model, kept.origin)
      this.runs.add(node, run, lane, kept.origin, madeFrom(recipe, inputs), !kept.sent)
      this.#price(kept, run)
    }
  }

  /**
   * Lets the held runs of `nodes` go (`resume`), those `account` started: on a server, a held run of someone else's would
   * spend their money, so it stays held for them.
   */
  continueRuns(nodes: readonly string[], account: string | undefined): void {
    this.runs.unpause(nodes.filter((node) => !this.#accountNeeded || this.runs.origin(node)?.account === account))
  }

  /**
   * Stops the runs and the film job and stops telling the pages anything but the job's end, then waits for the run under
   * way and the job to end and for the last save: what a run stores and spends while it stops, such as an engine call
   * that came back as it was cancelled, is on disk before the project is opened again or moved. With `keepRuns`, for when
   * the app quits, the runs stay kept for the next start; the plugins must be stopped first, so no backend hears a cancel.
   */
  async close(keepRuns = false): Promise<void> {
    // Leave the session usable on a failed save so the person can free disk space and retry.
    if (this.#unsaved.size) throw new KernelError('unavailable', '取消记录还未保存。请在队列中重新保存后再关闭项目。')
    this.#closed = true
    this.#keeping = keepRuns
    this.#unsubscribe()
    for (const run of this.runs.states()) this.runs.cancel(run.node)
    await Promise.all([this.runs.settled(), this.films.close()])
    // A request still winding down above may have reported a write failure while closing.
    for (const { record } of this.#unsaved.values()) await this.saveCancellation(record.account, record.id)
    await Promise.all([keepRuns ? undefined : this.#kept.forget(() => false), this.flush()])
  }

  /**
   * The lane a generation of `node` with `model` waits in: where `model` runs, and its edit steps that are on, which the
   * generation goes on to (`#generate`), run there too (`#stepsLane`); a run that would use two places waits for the
   * kernel's machine's GPU.
   */
  #generationLane(node: string, model: string, origin: RunOrigin | undefined): Lane {
    const lane = this.#backends.laneOf(model, origin?.account)
    const steps = readImage(this.bus.document.nodes[node])?.steps.filter((s) => s.on) ?? []
    return steps.length === 0 || this.#stepsLane(steps, origin?.account).id === lane.id ? lane : LOCAL_LANE
  }

  /**
   * The lane a run of edit steps `steps` waits in, with `account`'s keys: where the models their settings name run,
   * when each step names its models and all of them run in one place. Else the kernel's machine's GPU: a step that
   * names none, or leaves one to the app, has its engine picked only as its plugin plans the run, after it is queued.
   */
  #stepsLane(steps: Step[], account: string | undefined): Lane {
    const lanes = steps.map((step) => {
      const fields = Object.entries(this.#backends.steps.contribution(step.kind)?.settings ?? {})
      const models = fields.flatMap(([key, field]) => (field.type === 'model' ? [step.settings[key]] : []))
      const named = models.filter((m): m is string => typeof m === 'string' && m !== '')
      if (!models.length || named.length < models.length) return [LOCAL_LANE]
      return named.map((m) => this.#backends.laneOf(m, account))
    })
    const [first, ...rest] = lanes.flat()
    return first && rest.every((l) => l.id === first.id) ? first : LOCAL_LANE
  }

  /** What a generation of `node` would be sent as now, or why it would not run, as the backends are for `account`. */
  job(node: string, account: string | undefined): Job | string {
    const doc = this.bus.document
    const blocker = runBlocker(doc, node, this.#backends.offering(account))
    const p = readImage(doc.nodes[node])
    if (blocker || !p?.recipe) return blocker ?? '这不是图片'
    return jobOf(doc, node, p.recipe)
  }

  #generateRun(node: string, origin: RunOrigin | undefined): Run | string {
    const job = this.#weighed.get(node)?.job ?? this.job(node, origin?.account)
    if (typeof job === 'string') return job
    const blocked = this.#backends.blocked(job.recipe, origin?.account)
    if (blocked) return blocked
    const kept: KeptRun = { job, results: [], index: 0, ...(origin ? { origin } : {}) }
    this.#keep(kept)
    const run = this.#generate(kept, this.#weighed.get(node)?.cost, true)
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
    void estimate(forRun(kept), this.#pricing).then((cost) => {
      if (cost) this.runs.estimated(run, cost)
    })
  }

  /**
   * Makes a job's pictures from where `kept` got to, keeping each step on disk, and adds them to its node at the end;
   * then runs the node's edit steps that are on (`generate`), with what is left of `weighed` once the pictures are paid.
   * A `fresh` run, one just queued, reads again as it starts the pictures its inputs show and tells the queue so
   * (`RunQueue.madeFrom`), failing when one whose source is still there is no longer a picture; one picked up after a
   * restart keeps its job.
   */
  #generate(start: KeptRun, weighed: Cost[] = [], fresh = false): Run {
    let kept = start
    const run: Run = async (signal, progress, preview) => {
      // A run ahead of it in the queue may have made a new picture it uses, so each input takes what its source shows
      // now. Its recipe and its lines stay as queued: the budget gate weighed them and the queue checked their roles, and
      // a line or an edit changed while it waited leaves its result out of date (runs.ts).
      if (fresh) {
        const doc = this.bus.document
        const { recipe, inputs: queued } = kept.job
        // A source deleted while it waited has nothing to read, so its input keeps the picture queued, which the gate
        // weighed and the kept run holds; the result then arrives out of date, as for a line taken away.
        const inputs = queued.map((i) => (doc.nodes[i.node] ? { ...i, asset: shownAsset(doc, i.node) } : i))
        // As `madeNow` puts it, so a failure holds while the node is made from the recipe sent and the inputs read.
        this.runs.madeFrom(run, madeFrom(recipe, inputs))
        const sent = sendable(doc, inputs)
        if (typeof sent === 'string') throw new Error(sent)
        kept = { ...kept, job: { ...kept.job, inputs: [...sent] } }
        this.#keep(kept)
      }
      // The queue calls a run when it starts it, so each request's time counts from then or from the last one stored.
      // A monotonic clock, because the wall clock can step back mid-request and give a negative time.
      let since = performance.now()
      kept = { ...kept, sent: true }
      this.#keep(kept)
      const account = originAccount(kept.origin)
      // A restored job is already running remotely, including while we wait for its backend to start.
      let watch = kept.lookup ? this.#watchCloud(signal, () => kept, kept.index, kept.lookup.platform) : undefined
      try {
        await this.#runner.generate(forRun(kept), {
          cloud: (index, platform) => {
            watch ??= this.#watchCloud(signal, () => kept, index, platform)
            return watch.receipt
          },
          signal,
          progress,
          preview,
          from: {
            index: kept.index,
            ...(kept.state === undefined ? {} : { state: kept.state }),
            ...(kept.lookup ? { provider: kept.lookup } : {}),
          },
          ...(account ? { account } : {}),
          submitted: (index, state, lookup) => {
            if (signal.aborted && watch) return
            kept = { ...kept, index, state, ...(lookup ? { lookup } : {}) }
            this.#keep(kept)
          },
          made: async (index, made) => {
            if (watch) {
              signal.throwIfAborted()
              await watch.finish()
              watch = undefined
            }
            const results = await this.#store(forRun(kept), made, Date.now(), Math.round(performance.now() - since))
            since = performance.now()
            const { job, origin } = kept
            kept = { job, results: [...kept.results, ...results], index: index + 1, ...(origin ? { origin } : {}), sent: true }
            this.#keep(kept)
            // Charged as it is kept, so a restart that picks the run up neither charges these results again nor misses them.
            this.#charge(origin, '生成', job.node, made.cost ? [made.cost] : [])
            const spent = spentOn(kept.results)
            if (spent) this.runs.spent(run, spent)
          },
        })
      } finally {
        await watch?.finish()
      }
      if (!this.finishGeneration(kept, signal)) return
      const chain = this.#staleChain(kept.job.node)
      // Sound has no edit steps, and a picture with none on has nothing more to run.
      if (typeof chain === 'string' || !chain.steps.length) return
      const paid = kept.results.flatMap((r) => r.made?.cost ?? [])
      // The picture it made was the run's first pass, which its progress through the steps counts.
      const counted: typeof progress = (p) => progress(p.step ? { ...p, step: { ...p.step, base: true } } : p)
      await this.#runChain(kept.job.node, kept.origin, chain, unpaid(weighed, paid), false, signal, counted)
    }
    return run
  }

  /** Keeps a run as it is now; a session closed without keeping its runs keeps nothing more. */
  #keep(kept: KeptRun): void {
    if (this.#closed && !this.#keeping) return
    this.#kept.set(kept).catch(this.#keepError)
  }

  /**
   * Stores the files one request made as results, with what they were made from, when, in how many ms and by what; a
   * cost is shared among them. A picture gets its recipe written into its file first, so a copy dragged out of the app
   * carries it, and its asset is the file with the recipe. That copy goes to others, so its recipe names no path
   * (`exportedMade`); the result keeps the project's ids. Every file, a video's poster too, gets its AI label.
   */
  async #store(asked: Job, made: Made, at: number, ms: number): Promise<Result[]> {
    // The picture's recipe follows its models' ids while the run is under way (`renameModels`), so what it made does too.
    const job = { ...asked, recipe: renamedRecipe(asked.recipe, (kind, id) => this.#backends.current(kind, id)) }
    const share = made.cost && { ...made.cost, amount: made.cost.amount / made.outputs.length }
    const provenance = this.#backends.provenance(job)
    const modelName = provenance?.models.find((m) => m.kind === 'model')?.name
    const meta: ExportMeta = {
      name: readImage(this.bus.document.nodes[job.node])?.name ?? '',
      ...exportedMade(job.recipe, provenance),
      ...(made.seed === undefined ? {} : { seed: made.seed }),
      ...(modelName ? { modelName } : {}),
      edits: [],
    }
    const producer = this.#producer(provenance?.backend)
    const label = (id: string) => aiLabel(producer, id)
    const results: Result[] = []
    for (const output of made.outputs) {
      if (output.kind === 'image') await this.#backends.embed(output.file, output.mime, meta)
      const asset = await this.project.putFile(output.file, label)
      if ((output.kind === 'image') !== isPictureAsset(asset)) throw new Error('引擎返回的文件类型不对')
      const poster = output.kind === 'video' && output.poster ? await this.project.putFile(output.poster, label) : undefined
      if (poster && !isPictureAsset(poster)) throw new Error('引擎返回的视频封面不是图片')
      const size = output.kind === 'audio' ? SOUND_STRIP : { width: output.width, height: output.height }
      results.push({
        ...(output.kind === 'image' ? {} : { kind: output.kind }),
        asset,
        ...size,
        ...(output.kind === 'image' ? {} : { duration: output.duration }),
        ...(output.kind === 'video' ? { fps: output.fps } : {}),
        ...(poster ? { poster } : {}),
        made: {
          recipe: job.recipe,
          ...(job.ownPrompt === undefined ? {} : { ownPrompt: job.ownPrompt }),
          inputs: job.inputs,
          // A document holds JSON, which has no undefined: a platform that told no seed leaves the key out.
          ...(made.seed === undefined ? {} : { seed: made.seed }),
          ...(share ? { cost: share } : {}),
          ...(made.note ? { note: made.note } : {}),
          at,
          ms,
          ...(provenance ? { provenance } : {}),
        },
      })
    }
    this.#backends.used(job)
    return results
  }

  /** Whom the AI label of a file `backend` made names: its plugin when that is a cloud platform's, else the app. */
  #producer(backend: Provenance['backend'] | undefined): string {
    const offering = this.#backends.offering(undefined)
    const cloud = 'backends' in offering && offering.backends.some((b) => b.id === backend?.id && b.cloud)
    return (cloud && backend?.plugin) || APP
  }

  /**
   * The AI label of the first of `assets` a model made; undefined when none was, as with pictures brought in that do not
   * say so. The file carries it itself, or gets a new one here of who made it by the document (`madeIn`). For a `film`,
   * which the app makes whoever made its parts, a model's part counts as well when only the file's own credentials tell of
   * it, as those of a video whose card is gone from the canvas. Elsewhere the new label would name the app as their maker.
   */
  async labelOf(assets: Iterable<string>, { film = false } = {}): Promise<string | undefined> {
    for (const asset of assets) {
      const path = this.project.assetPath(asset)
      const said =
        path &&
        (await fileSays(path).catch((error: NodeJS.ErrnoException) => {
          // Deleted by hand, say: what was made with it is there all the same, and is kept.
          if (error.code === 'ENOENT') return null
          throw error
        }))
      if (said && said.label !== undefined) return said.label
      const made = madeIn(this.bus.document, asset) ?? (film && said && said.generated ? {} : undefined)
      if (made) return aiLabel(made.producer ?? this.#producer(made.backend), asset.slice(0, 32))
    }
    return undefined
  }

  /**
   * What edit `steps` of picture `node`, `p`, read, first `input`, and draw with: its recipe as it runs, its prompt
   * joined with the words of a text that feeds it; an imported picture's, the recipe a new one would get.
   */
  #stepJob(node: string, p: ImageParams, input: StepInput | null, steps: Step[]): StepJob {
    const recipe = p.recipe && runRecipe(this.bus.document, node, p.recipe)
    return { input, steps, description: recipe?.prompt ?? '', recipe: recipe ?? this.#backends.newRecipe() }
  }

  /**
   * Runs the steps that are out of date, up to the one `runSteps` named if any, each reading the output of the one
   * before, and stores each output as it is made, so a later step that fails or is cancelled keeps the earlier ones. The
   * steps are taken as they are now. A failure names the step it stopped on, the picture that step read and its call, so
   * pages stop showing it as failed once any of those changes.
   */
  #stepsRun(node: string, origin: RunOrigin | undefined): Run | string {
    const { cost: weighed = [], until, free = false } = this.#weighed.get(node) ?? {}
    const chain = this.#staleChain(node, until)
    if (typeof chain === 'string') return chain
    return (signal, progress) => this.#runChain(node, origin, chain, weighed, free, signal, progress)
  }

  /**
   * Picture `node`'s steps out of date, up to step `until` when given, with the picture and what the first of them
   * reads; or why they cannot run.
   */
  #staleChain(node: string, until?: string): StaleChain | string {
    const p = readImage(this.bus.document.nodes[node])
    if (!p) return '这不是图片'
    const links = stepChain(p)
    const first = shown(currentResult(p), links)
    if (!first) return '还没有可编辑的图片'
    const input = stepInput(first)
    if (!input) return '编辑步骤不能用于声音'
    return { p, input, steps: staleUpTo(links, until).map((l) => l.step) }
  }

  /** Runs `chain` of picture `node` for `origin`, weighed at `weighed`, and `free` or not, as `#stepsRun` says. */
  async #runChain(
    node: string,
    origin: RunOrigin | undefined,
    { p, input, steps }: StaleChain,
    weighed: Cost[],
    free: boolean,
    signal: AbortSignal,
    progress: Parameters<Run>[1],
  ): Promise<void> {
    // An output records the step as the picture keeps it, so a step whose settings its plugin migrated to run stays current.
    const saved = new Map(steps.map((s) => [s.id, s]))
    // The step a failure stops on: the first not stored yet, reading what the one before it made.
    let at = 0
    let read = input.asset
    const job = this.#stepJob(node, p, input, steps)
    try {
      // A run of steps from here, before its check, which may wait on an engine or the network: the budget gate weighs a
      // run by its kind, and an estimate of making the pictures would count them again now that they are stored.
      progress({ fraction: 0, step: { index: 0, count: steps.length } })
      // Checked once, from the picture it starts on, the chain runs the steps before the first that cannot run and
      // counts only those, as the edit view's 运行 N 个步骤 does; it then fails on that step, with its reason.
      const checks = await this.#backends.steps.check(origin?.account === undefined ? job : { ...job, account: origin.account })
      const stop = checks.findIndex((c) => c.blocker !== undefined)
      const runnable = stop < 0 ? steps : steps.slice(0, stop)
      // A free run ends here, running nothing and failing nothing, once a step it would run calls an engine or costs
      // anything: the page found them free, and they may have changed since. They stay out of date, for their run button.
      if (free && checks.slice(0, runnable.length).some((c) => c.runs?.length || c.costs.length)) return
      if (runnable.length && runnable.length !== steps.length) progress({ fraction: 0, step: { index: 0, count: runnable.length } })
      await this.#backends.steps.run(
        { ...job, steps: runnable, input },
        {
          signal,
          progress,
          // Only a single-user session runs steps nobody named, as the kernel's own calls do; those are the owner's.
          origin: origin ?? { actor: 'user' },
          weighed,
          store: async (step, made, from, spent, producer) => {
            // A step the engine made spent its cost, even one whose output comes too late to be kept.
            this.#charge(origin, this.#backends.steps.contribution(step.kind)?.name ?? step.kind, node, spent)
            const kept = saved.get(step.id)
            if (!kept) throw new Error(`没有要运行的这一步：${step.id}`)
            const about = {
              input: from,
              // As the picture names its models now, which may have changed while it ran (`renameModels`).
              step: {
                ...callOf(kept),
                settings: this.#renamedSettings(kept.kind, kept.settings, (kind, id) => this.#backends.current(kind, id)),
              },
              ...(spent[0] ? { cost: spent[0] } : {}),
              at: Date.now(),
            }
            const output = await this.#storeOutput(made, about, producer)
            const now = readImage(this.bus.document.nodes[node])
            if (signal.aborted || this.#closed || !now) throw new Error('这次编辑已取消')
            this.#system(node, { outputs: { ...now.outputs, [step.id]: output } })
            const next = stepInput(output) ?? input
            at++
            read = next.asset
            return next
          },
        },
      )
      const blocker = checks[stop]?.blocker
      if (blocker !== undefined) throw new Error(blocker)
    } catch (error) {
      const failed = steps[at]
      if (!failed) throw error
      const message = error instanceof Error ? error.message : String(error)
      const failure = error instanceof RunFailure ? error : undefined
      throw new RunFailure(
        message,
        failure?.fixes ?? [],
        { id: failed.id, input: read, call: callOf(failed) },
        failure?.code,
        saidOf(error),
      )
    }
  }

  /**
   * Puts the files a step made into the project: its first variant as the output, with `made`, and all of them as its
   * variants when it made more than one. Their AI label is that of the files the step read, which an edit does not take
   * away; else a new one, when `producer` made something new in them.
   */
  async #storeOutput(made: StepMade, about: Omit<Output['made'], 'seed' | 'producer'>, producer: string | undefined): Promise<Output> {
    const read = await this.labelOf([about.input, ...referencedAssets([about.step.settings])])
    const label = read ?? (producer === undefined ? undefined : (id: string) => aiLabel(producer, id))
    const variants = await Promise.all(
      made.outputs.map(async (o) => {
        const asset = await this.project.putFile(o.path, label)
        if ((o.kind === 'image') !== isPictureAsset(asset)) throw new Error('插件给出的文件与它说的类型不符')
        const poster = o.kind === 'video' && o.poster ? await this.project.putFile(o.poster, label) : undefined
        if (poster && !isPictureAsset(poster)) throw new Error('插件给出的视频封面不是图片')
        return {
          asset,
          ...(o.kind === 'video' ? { kind: 'video' as const } : {}),
          width: o.width,
          height: o.height,
          ...(o.duration === undefined ? {} : { duration: o.duration }),
          ...(o.fps === undefined ? {} : { fps: o.fps }),
          ...(poster ? { poster } : {}),
          ...(o.seed === undefined ? {} : { seed: o.seed }),
          ...(o.cost ? { cost: o.cost } : {}),
        }
      }),
    )
    const [chosen] = variants
    if (!chosen) throw new Error('插件没有给出结果')
    const { seed, cost: _cost, ...media } = chosen
    return {
      ...media,
      made: { ...about, ...(seed === undefined ? {} : { seed }), ...(producer === undefined ? {} : { producer }) },
      ...(variants.length > 1 ? { variants } : {}),
    }
  }

  /**
   * Puts what a run of `node` just spent down to `origin` in the ledger, whoever that is: the budget weighs the ledger,
   * so what a picture's results record and lose when it is deleted, or gain again when it is pasted, does not count. A
   * run nobody named, as the kernel's own on a single-user kernel, is the owner's.
   */
  #charge(origin: RunOrigin | undefined, verb: string, node: string, cost: Cost[]): void {
    if (!cost.length) return
    this.#charged.set(node, [...(this.#charged.get(node) ?? []), ...cost])
    const name = readImage(this.bus.document.nodes[node])?.name
    const title = name ? `${verb}「${name}」` : verb
    this.ledger
      .add({
        at: Date.now(),
        ...(origin ?? { actor: 'user' }),
        kind: 'run',
        title,
        targets: [node],
        cost: sumCosts(cost),
        estimated: false,
      })
      .catch(this.#keepError)
  }

  /**
   * Writes down once what a single-user project's pictures recorded before the person's runs were put in the ledger, so
   * its budget does not start again. Those ledgers had runs of other actors only, which the pictures record as well, so
   * only the rest is new. The entry is written even when nothing is left, so the project is not carried over twice, as
   * when a priced picture is pasted later. A project with nothing to carry gets it with its first priced picture
   * (`#uncarried`), so an empty one keeps no ledger.
   */
  #carryOver(): void {
    const runs = this.ledger.runs()
    if (runs.some((e) => isPerson(e.actor))) return
    const recorded = projectCost(this.bus.document)
    if (!recorded.length) {
      this.#uncarried = true
      return
    }
    this.#carried(
      unpaid(
        recorded,
        runs.flatMap((e) => e.cost),
      ).filter((c) => c.amount > 0),
    )
  }

  /** Whether a picture `changes` touch records a cost: only those, as weighing the whole document each time grows with it. */
  #priced(changes: readonly Change[]): boolean {
    const nodes = this.bus.document.nodes
    return changes.some((c) => {
      const node = c.table === 'nodes' ? nodes[c.id] : undefined
      return node !== undefined && projectCost({ nodes: { [c.id]: node }, edges: {} }).length > 0
    })
  }

  /** Writes down `cost` as what the project spent before the person's runs were in its ledger. */
  #carried(cost: Cost[]): void {
    this.ledger.add({ at: Date.now(), actor: 'user', kind: 'run', title: '此前的花费', cost, estimated: false }).catch(this.#keepError)
  }

  /**
   * Has picture `node` say who started the run it is getting, on a server, where the person who made a picture is not
   * always the one looking at it.
   */
  #startedBy(node: string, origin: RunOrigin | undefined): void {
    if (!this.#accountNeeded || origin?.account === undefined) return
    this.#system(node, { startedBy: { account: origin.account, name: origin.accountName ?? origin.account } })
  }

  /** Stores what a run made. It is the app's doing, not an edit: undo takes back the edits around a run, never the run. */
  #system(node: string, params: object): void {
    const outcome = this.bus.execute({ command: 'node.setParams', args: { id: node, params }, actor: 'system' })
    if (!outcome.ok) throw new Error(outcome.message)
  }

  /**
   * Adds what a run made to its node, and counts it for the turn that started the run; whether it did. Cancelled
   * meanwhile, or the node was deleted: the files stay in assets/ unused, and the turn made nothing.
   */
  finishGeneration({ job, results, origin }: Pick<KeptRun, 'job' | 'results' | 'origin'>, signal: AbortSignal): boolean {
    const p = readImage(this.bus.document.nodes[job.node])
    if (signal.aborted || this.#closed || !p) return false
    // A picture the same as one the node has, as a fixed seed makes again, is that one: shown, but not listed twice.
    const listed = [...p.results]
    let current: number | undefined
    for (const result of results) {
      let at = listed.findIndex((r) => r.asset === result.asset)
      if (at < 0) at = listed.push(result) - 1
      current ??= at
    }
    this.#system(job.node, { results: listed, current: current ?? p.current })
    // The node has the results now, and the run may go on to its edit steps: a restart meanwhile must not add them again.
    this.#kept.forget((node) => node !== job.node).catch(this.#keepError)
    if (origin?.turn !== undefined) this.#generated.set(origin.turn, this.generated(origin.turn) + results.length)
    return true
  }
}

/** A picture's steps out of date that a run goes through, and what the first of them reads (`Session.#staleChain`). */
interface StaleChain {
  p: ImageParams
  input: StepInput
  steps: Step[]
}

/** What a step reads of a result or an output: a picture or a video, by its asset; sound has no edit steps. */
function stepInput(r: Result | Output): StepInput | null {
  const kind = kindOf(r)
  if (kind === 'audio') return null
  const { duration, fps } = 'duration' in r ? r : { duration: undefined, fps: undefined }
  return {
    asset: r.asset,
    kind,
    width: r.width,
    height: r.height,
    ...(duration === undefined ? {} : { duration }),
    ...(fps === undefined ? {} : { fps }),
  }
}
