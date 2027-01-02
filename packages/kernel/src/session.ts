/**
 * One open project: its document behind the command bus, the run queue, and saving. The kernel is the only place
 * the document changes; pages send requests and get every change back as an update. Runs that make something are kept
 * on disk while they last (see KeptRuns), so a session opened after a restart picks them up with `resume`.
 */
import { randomUUID } from 'node:crypto'
import {
  equal,
  type Actor,
  type CommandBus,
  type Effect,
  type Invocation,
  type NodeRecord,
  type Outcome,
  type ProjectDocument,
  type StepNews,
} from '@picreation/core'
import type { Cost, ExportMeta, JobStatus, Made, ModelEntry } from '@picreation/plugin-api'
import { callUnderWay, type Activity } from './activity'
import { atMost, changesOf, nameOf as nameIn, pictureChange, shownOn, TurnName } from './activityChanges'
import { AgentColours } from './agentColours'
import type { AgentModes } from './agentModes'
import { referencedAssets, unusedFiles, type AssetFile } from './assetUsage'
import { OWNER } from './auth'
import type { Backends, CallCheck, Job, Runner, TaskCall } from './backend'
import { computeRefusal, matchesCompute } from './computeTarget'
import { DepthMaps } from './depthMaps'
import type { EditSteps } from './editSteps'
import { stoppedWords } from './estimate'
import { FilmJobs } from './film/jobs'
import type { ProjectPeople } from './gatewayLink'
import { GenerationRuns, upstreamFirst } from './generation'
import { GenerationResults } from './generationResults'
import type { Finished, KeptRun, KeptRuns, PaidRequest } from './keptRuns'
import type { Ledger } from './ledger'
import type { NodeTypes } from './nodeTypes'
import type { PaidRequests, Paying } from './paid'
import type { Grants } from './permissions'
import { forAccount, PictureJobs } from './pictureJobs'
import type { Project } from './project'
import { ProjectEdits } from './projectEdits'
import type { Questions } from './questions'
import { nameOf, ownerOf, RunCosts } from './runCosts'
import { RunEstimates } from './runEstimates'
import { RunRecovery } from './runRecovery'
import { callOfRun, runEntry, RunQueue, Unwatched, type Lane, type RunOrigin } from './runs'
import { throttleRuns } from './runsThrottle'
import {
  CANCELLED,
  EDIT_RUN,
  joined,
  type ActivityChange,
  type ActivityEntry,
  type ActivityPage,
  type ActivityView,
  type StepChoice,
} from './shared/activity'
import { builtinAgent, PIA } from './shared/agent'
import type { History, HistoryNews, OpenRequest, PipelineInfo, Request, RunKind, RunState, SaveState, Update } from './shared/api'
import type { Principal } from './shared/auth'
import type { Dearer, ObjectPoint } from './shared/calls/document'
import type { Account } from './shared/calls/worker'
import type { ComputeTarget } from './shared/creation'
import {
  madeFrom,
  madeNow,
  readImage,
  stepChain,
  type ImageParams,
  type Input,
  type Offering,
  type Provenance,
  type Recipe,
} from './shared/image'
import type { CurrentIds } from './shared/models'
import type { JobCheck, NamedPlaces, ShownPlaces, ShownPrice } from './shared/places'
import { KernelError } from './shared/rpc'
import type { Listed, StepCheck, StepsRun, Tool, Unpriced } from './shared/steps'
import type { Estimate, GenerationTerms, Spend, SpendRequest, StepTerms, WeighMore } from './spend'
import { StepRuns } from './stepRuns'
import { visitTurn } from './undo'

/**
 * What a session needs from the backends: something to run its jobs, a check of a job before it runs, whether a model
 * has a price, the edit steps the plugins contribute, an engine task to run, the recipe a new picture would get, which
 * edits of an imported picture draw with, what a job's results record as made by, if that is still known, that they were
 * kept, what a job would be sent as, and how a picture's recipe is written into its file.
 */
export interface SessionBackends {
  /** What a run failed with as a page may show it (`RunHooks.shown`). */
  shown?: (message: string) => string
  runner(assetPath: (asset: string) => string | null): Runner
  /** The id a project names a model, LoRA, VAE or ControlNet by now, for one it may name it by from before; see Backends.current. */
  current: CurrentIds
  /** Whether a backend has yet to report, so an id `current` does not know may still be one it offers; see Backends.starting. */
  starting(): boolean
  check(job: Job, assetPath: (asset: string) => string | null): Promise<JobCheck>
  /** Where a generation goes, with the prices listed there; see Backends.listed. */
  listed(job: Job): Listed | undefined
  /** What making `job`'s pictures leaves out of its cost, when nobody knows its price; see Backends.unpriced. */
  unpriced(job: Job): Unpriced | undefined
  /** Waits until what a run of `asked` costs can be told, and refuses when that takes too long; see Backends.priceable. */
  priceable(asked: TaskCall | Pick<Job, 'recipe' | 'account'>, signal: AbortSignal): Promise<void>
  /** Why a run of `recipe` for `account` would not start, so it is refused before it is queued; see Backends.blocked. */
  blocked(recipe: Recipe, account: string | undefined): string | null
  /** Has `model` stay where a run of it being queued goes; see Backends.keepPlace. */
  keepPlace(model: string, account: string | undefined): void
  /** The models the backends list as `account` sees them, with what each takes, and what each backend offers (`Backends.info`). */
  offering(account: string | undefined): Offering
  /** The lane a generation with `model` for `account` waits in: the place it runs (`laneAt`), which is `backend` when that is given. */
  laneOf(model: string, account: string | undefined, backend?: string): Lane
  /** The platforms requests are sent to: which a model runs at, whether what one was sent can be fetched, and how a job there stands. */
  platforms: Pick<Backends, 'platformOf' | 'holds' | 'query'>
  /** Whether the plugin of edit steps of `kind` runs. */
  running(kind: string): boolean
  /** Checks and runs edit steps in their plugins' processes; see editSteps.ts. */
  steps: Pick<EditSteps, 'check' | 'run' | 'contribution' | 'settingsProblem'>
  /** Runs an engine task on the model `Backends.task` chooses, into `dir`, an empty folder the session removes after. */
  task(call: TaskCall, dir: string, signal: AbortSignal, pay?: Paying): Promise<Made>
  /** Whether `task` would run `call`, what it would cost, and on which model and backend when that is this machine's. */
  checkTask(call: TaskCall): Promise<CallCheck>
  /** Where each engine task goes now where nobody chose a model, for a run being started to carry; see Backends.named. */
  named(recipe: Recipe, account: string | undefined): NamedPlaces
  /** `named` with what each place asks for its task; see Backends.quoted. */
  quoted(named: NamedPlaces, recipe: Recipe, account: string | undefined): Promise<NamedPlaces>
  newRecipe(): Recipe
  provenance(job: Job, sentTo?: string): Provenance | undefined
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
  update(update: Update | HistoryNews): void
  runs(runs: RunState[]): void
  /** A request that costs money left, or what is known of one changed (`Session.openRequests`). */
  openRequests(): void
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
  readonly documentId: string
  readonly project: Project
  /** What was spent here, which the budget weighs: the document's records go when a picture does. */
  readonly ledger: Ledger
  readonly colours = new AgentColours()
  /** What agents and people did here; none in a session nobody looks back on, as a test's. */
  readonly activity: Activity | undefined
  /** The modes agents go by in this project alone; their own everywhere else. */
  readonly modes: AgentModes | undefined
  /** What agents asked the person here, and the answers they have not used yet. */
  readonly questions: Questions | undefined
  /** What the project does with FFmpeg for its film. */
  readonly films = new FilmJobs()
  readonly #edits: ProjectEdits
  readonly #costs: RunCosts
  readonly #jobs: PictureJobs
  readonly #steps: StepRuns
  readonly #results: GenerationResults
  readonly #estimates: RunEstimates
  readonly #generation: GenerationRuns
  readonly #recovery: RunRecovery
  readonly #depth: DepthMaps
  /** Closed with its runs kept for the next start, so what they still do is kept too. */
  #keeping = false
  readonly #nameOf: (actor: Actor) => string | undefined
  /** The entries of 活动 each step of the undo history was made in, by the step. */
  readonly #stepEntries = new Map<number, string[]>()
  /** The steps each of those entries was made in, and the revision each step last wrote at (`ActivityView.steps`). */
  readonly #entrySteps = new Map<string, Set<number>>()
  readonly #stepRevs = new Map<number, number>()
  /** Tells the pages that another step may be the next to undo, though the document is as it was. */
  readonly #stepsMoved: () => void
  /** The turns of 小派's, with the cards each drew anew, and once it is over what it is called where what it did has no words. */
  readonly #turns = new Map<string, TurnName & { actor: Actor }>()
  /** The cards each step was taken back of one by one (`UndoParts.nodes`). */
  readonly #partsUndone = new Map<number, Set<string>>()
  /** All changes of the entries that leave some out (`atMost`). */
  readonly #long = new Map<string, ActivityChange[]>()
  /** The runs under way that 活动 follows, by their picture, with what that showed as they began. */
  readonly #runEntries = new Map<string, { call: string; at: number; shown: ReturnType<typeof shownOn>; held: boolean; cancelled?: true }>()
  readonly #unsubscribe: () => void
  readonly #backends: Pick<SessionBackends, 'priceable' | 'platforms' | 'listed' | 'offering'>
  readonly #kept: KeptRuns
  /** The requests that cost money, each kept until its platform's final answer. */
  readonly #paid: PaidRequests
  /** The questions about them under way, by request. */
  readonly #asking = new Map<string, Promise<JobStatus>>()
  /** Who may open the project on a server, once its gateway has said (`openTo`). */
  #people: ProjectPeople | undefined
  /** What goes on beside the queue: a selection, and jobs that are called off or fetched. The session's end waits for it. */
  readonly #beside = new Set<Promise<unknown>>()
  /** Aborts what goes on beside the queue as the session ends. */
  readonly #ending = new AbortController()
  /** Where a failed save of the kept runs is reported. */
  readonly #keepError: (error: unknown) => void

  /**
   * `grants` are the kernel's; the bus checks them for actors other than the person and the app. Every write is checked
   * against `nodeTypes` and the settings of the edit steps it writes, and as the document opens, a node whose type can raise its params is raised to that type's
   * version. `ledger` is the project's. `accountNeeded` makes it a server's session: every run names the account it is
   * for, which its spend is put down to and its picture records as who started it. `activity` is where the project's
   * steps and runs are recorded, and `nameOf` the name of an actor at a page of a server.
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
    activity?: Activity,
    nameOf: (actor: Actor) => string | undefined = () => undefined,
    modes?: AgentModes,
    questions?: Questions,
  ) {
    this.project = project
    this.activity = activity
    this.modes = modes
    this.questions = questions
    this.#nameOf = nameOf
    this.#depth = new DepthMaps(project)
    this.ledger = ledger
    this.#backends = backends
    this.#kept = kept
    // A closed session's late runs and saves must not reach the pages, which by then show another project.
    const open =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) => {
        if (!this.#edits.closed) fn(...args)
      }
    const { error } = events
    this.#edits = new ProjectEdits({
      project,
      backends,
      newId,
      grants,
      nodeTypes,
      accountNeeded,
      save: open(events.save),
      error,
      onStep: (step) => this.#recordStep(step),
      awaits: (node) => this.#awaits(node),
      onResult: (call, before, after) => {
        // What it could not keep only has the person asked again.
        questions?.went(call, { before, after, others: new Set() }).catch(error)
      },
    })
    const { bus, documentId } = this.#edits
    this.bus = bus
    this.documentId = documentId
    questions?.follow(bus, activity?.cut)
    const runner = backends.runner((asset) => project.assetPath(asset))
    this.#costs = new RunCosts({ bus, ledger, kept, accountNeeded, openRequests: open(events.openRequests), error })
    this.#paid = this.#costs.paid
    // Held-back progress is sent later, so whether the session is still open is asked when it goes, not when it came.
    const report = throttleRuns(open(events.runs))
    this.runs = new RunQueue({
      accountNeeded,
      ...(backends.shown ? { shown: backends.shown } : {}),
      madeFrom: (node) => madeNow(this.bus.document, node),
      steps: (node) => {
        const p = readImage(this.bus.document.nodes[node])
        return p ? stepChain(p) : []
      },
      stopped: stoppedWords,
      cancelWaiting: (node) => {
        if (!this.#keeping) this.#generation.callOff(node)
      },
      cancelled: (node) => {
        const run = this.#runEntries.get(node)
        if (run) run.cancelled = true
      },
      changed: open((runs) => {
        const live = new Set(runs.flatMap((r) => (r.state === 'failed' ? [] : [r.node])))
        if (live.size) void this.films.yieldCache()
        this.#recordRuns(runs, live)
        this.#recovery.changed(live)
        this.#costs.prune(live)
        this.#steps.prune(live)
        report(runs)
        if (this.#steps.retry(live)) this.#recovery.goOnWhereBack()
      }),
    })
    this.#keepError = events.error

    const edits = this.#edits
    const costs = this.#costs
    const paid = this.#paid
    const runs = this.runs
    const alongside = (work: Promise<unknown>) => this.#alongside(work)
    this.#jobs = new PictureJobs({ bus, project, backends, runs, depth: this.#depth, paid, ending: this.#ending, alongside })
    this.#results = new GenerationResults({
      edits,
      project,
      backends,
      kept,
      paid,
      error,
      redrawn: (origin, before) => this.#redrawn(origin, before),
    })
    this.#steps = new StepRuns({
      edits,
      project,
      backends,
      costs,
      runs,
      labelOf: (assets) => this.#results.labelOf(assets),
      stepTurn: (origin) => {
        const { turn, actor, account } = origin
        if (turn === undefined || this.#turns.get(turn)?.actor !== actor) return
        if (accountNeeded ? !account : account !== undefined && account !== OWNER) return
        if (actor !== builtinAgent(accountNeeded ? account : undefined)) return
        return (before, choice) => this.#redrawn(origin, before, choice)
      },
      estimated: (node, run, account, shown) => this.#estimates.estimated(node, 'steps', run, account, shown),
    })
    const jobs = this.#jobs
    const steps = this.#steps
    const results = this.#results
    this.#estimates = new RunEstimates({ bus, project, backends, jobs, steps, runs, costs, kept, error })
    const estimates = this.#estimates
    this.#generation = new GenerationRuns({ edits, backends, runner, kept, runs, costs, steps, jobs, estimates, results, alongside, error })
    this.#recovery = new RunRecovery({ edits, backends, kept, paid, runs, steps, estimates, generation: this.#generation, results, error })
    if (!accountNeeded) costs.carryOver()
    ledger.listen(
      open((entry) => {
        if (!entry.cost.length) return
        if (activity && entry.call !== undefined) {
          activity.retell(entry.call)
          for (const node of entry.targets ?? []) activity.retell(runEntry(entry.call, node))
        }
        if (entry.kind !== 'run') events.llmSpent()
        events.spent()
      }),
    )
    const update = open(events.update)
    this.#stepsMoved = () => update({ rev: bus.rev, history: this.history() })
    // Which jobs that were lost can be waited for follows what their cards ask for.
    const placed = () =>
      this.#paid
        .all()
        .flatMap((r) => [r.id, this.#results.placeFor(r), this.#reconnects(r), this.#outdated(r)])
        .join()
    let told = ''
    this.#unsubscribe = this.bus.subscribe((broadcast) => {
      // An export already in the project still needs its record saved, without waking the closing session.
      if (this.#edits.closed) return this.#edits.save()
      const isTravel = broadcast.command === 'undo' || broadcast.command === 'redo'
      // What is left or back of a turn may be less or more than it was last named after.
      if (isTravel) bus.nameTurns((turn, changes) => this.#turns.get(turn)?.of(changes, bus.document))
      update({ broadcast, history: this.history() })
      costs.changed(broadcast.changes)
      this.runs.recheck()
      const homes = placed()
      if (homes !== told) events.openRequests()
      told = homes
      // A node that is gone has nothing to run for.
      for (const change of broadcast.changes) if (change.table === 'nodes' && !change.after) this.runs.cancel(change.id)
      if (isTravel) for (const change of broadcast.changes) if (change.table === 'nodes') this.#steps.bringBack(change.id)
      this.#edits.save()
    })
  }

  /**
   * Whether a picture may yet come for card `id` that is being made or was asked of a platform, which may charge for it
   * whatever becomes of the card: not of one that gave nothing, charged for or not. A run still in the queue has cost
   * nothing, and is cancelled with its card.
   */
  #awaits(id: string): boolean {
    const over: ReadonlySet<PaidRequest['status']> = new Set(['completed', 'expired', 'failed'])
    return (
      this.runs.states().some((run) => run.node === id && run.state === 'running') ||
      this.#paid.all().some((request) => request.node === id && !over.has(request.status) && !request.empty)
    )
  }

  /** A project switch must not let a command finish on a session that no longer saves its document. */
  get closed(): boolean {
    return this.#edits.closed
  }

  get saved(): SaveState {
    return this.#edits.saved
  }

  unsaved(): Promise<string | undefined> {
    return this.#edits.unsaved()
  }

  written(rev: number): Promise<void> {
    return this.#edits.written(rev)
  }

  /** `actor`, 小派, is at work on `turn` till `turnEnded`: none of its turns is the person's to undo by then. */
  turnBegan(turn: string, actor: Actor): void {
    this.#turns.set(turn, Object.assign(new TurnName(), { actor }))
    this.bus.startTurn(turn, actor)
    this.#stepsMoved()
  }

  /** Ends `turn`, which is the person's to undo as one step now, called after what it did, or `label` for a private one or with nothing to say. */
  turnEnded(turn: string, label: string): void {
    const known = this.#turns.get(turn)
    if (known) known.label = label
    this.bus.endTurn(turn)
    this.#nameTurn(turn)
    this.#stepsMoved()
  }

  /** Names what stands of `turn` after what that did. */
  #nameTurn(turn: string): void {
    const label = this.#turns.get(turn)?.of(this.bus.turnChanges(turn), this.bus.document)
    this.bus.nameTurn(turn, label)
  }

  /** Has the picture a run of 小派's put in the place of another, which `before` shows, go back with its turn, though it comes after. */
  #redrawn({ turn, account, call, actor }: RunOrigin, before: NodeRecord, choice?: StepChoice): void {
    const known = turn === undefined ? undefined : this.#turns.get(turn)
    const after = this.bus.document.nodes[before.id]
    // A card the turn made goes or stays as a whole.
    if (!known || turn === undefined || !after || this.bus.turnChanges(turn).some((c) => c.id === before.id && !c.before)) return
    const step = this.bus.goesWith(
      turn,
      { table: 'nodes', id: before.id, before, after },
      { label: known.label ?? PIA, ...this.stepAccount(account) },
    )
    if (step === undefined) return
    if (!choice) known.redrawn.add(before.id)
    if (call !== undefined) {
      const entry = runEntry(call, before.id)
      this.#madeIn(step, entry)
      const run = choice && this.activity?.get(entry)
      if (choice && run?.kind === 'run' && run.title === EDIT_RUN && run.turn === turn && run.account === account && run.actor === actor)
        this.activity?.amend(entry, { stepChoices: [...(run.stepChoices ?? []), choice] })
    }
    if (known.label === undefined) return
    this.#nameTurn(turn)
    this.#stepsMoved()
  }

  history(actor: Actor = 'user', account?: string): History {
    return this.#edits.history(actor, account)
  }

  stepAccount(account: string | undefined): Pick<Invocation, 'account'> {
    return this.#edits.stepAccount(account)
  }

  effectOf(id: string): Effect | undefined {
    return this.#edits.effectOf(id)
  }

  execute(request: Request, principal: Principal | undefined): Outcome {
    return this.#edits.execute(request, principal)
  }

  redo(actor: Actor, baseRev?: number, account?: string, grant?: string, step?: number): Outcome {
    return this.#edits.redo(actor, baseRev, account, grant, step)
  }

  fillRefs(info: Offering, models: ModelEntry[]): void {
    this.#edits.fillRefs(info, models)
  }

  renameModels(): void {
    this.#edits.renameModels()
  }

  generated(by: string, node?: string): number {
    return this.#results.generated(by, node)
  }

  watchGenerated(turn: string, receive: (made: Finished) => void): () => void {
    return this.#results.watch(turn, receive)
  }

  /** The requests that cost money and have not come to their platform's final answer. */
  paidRequests(): PaidRequest[] {
    return this.#paid.all()
  }

  finishGeneration(kept: Pick<KeptRun, 'job' | 'results' | 'origin'>, shown?: number): boolean {
    return this.#results.finishGeneration(kept, shown)
  }

  labelOf(assets: Iterable<string>, options?: { film?: boolean }): Promise<string | undefined> {
    return this.#results.labelOf(assets, options)
  }

  chargeAgain(): void {
    this.#costs.chargeAgain()
  }

  charged(node: string): Cost[] {
    return this.#costs.charged(node)
  }

  openCosts(): { origin?: RunOrigin; cost?: Cost }[] {
    return this.#costs.openCosts()
  }

  /**
   * Makes pictures `nodes` again for `origin`, each then running its edit steps that are on, as one run: the steps are a
   * stack on the picture, which a new picture puts out of date, so the card ends on the picture it shows. `weighed` is
   * what the budget gate weighed each at, by node; what its generation does not spend of that is left for its steps.
   * `jobs` are the jobs it weighed (`job`), which are queued as they were: a line drawn while the person was asked about
   * the cost was not weighed, so it is not sent, and the picture comes out of date. A picture runs after those of
   * `nodes` it uses (`upstreamFirst`). One with a job that was lost waits for that (`lostJob`) unless it is made `anew`,
   * and one of `waiting`, weighed at nothing as the wait for such a job, orders nothing when that is there no more.
   * `shown` is where the person was told the edit steps go, by node (`runSteps`), and `prices` what they were told each
   * picture costs, null for nothing, for those held to that as each is sent (`dearer`). Those of several that would
   * stop for their price stop together (`GenerationRuns`). As its turn comes a picture is weighed again by `more`, when
   * given.
   */
  generate(asked: string[], origin?: RunOrigin, terms: Partial<GenerationTerms> = {}): void {
    const { jobs, anew, waiting } = terms
    const account = origin?.account ?? OWNER
    const nodes = asked.filter((node) => {
      if (anew || this.runs.has(node)) return true
      const lost = this.lostJob(node, account)
      if (lost !== undefined) this.reconnect(account, lost)
      return lost === undefined && !waiting?.has(node)
    })
    const press = nodes.length > 1 ? randomUUID() : undefined
    const ordered = upstreamFirst(this.bus.document, nodes, jobs)
    this.runs.start(ordered, (node) => this.#generation.plan(node, origin, terms, press), { origin })
  }

  runSteps(node: string, origin?: RunOrigin, terms: Partial<StepTerms> = {}): void {
    this.#steps.start(node, origin, terms)
  }

  /** A held job uses its saved recipe, not whatever its card or the current default says now. */
  checkCompute(
    target: ComputeTarget,
    { kind, account, anew }: SpendRequest,
    { weighed, jobs, waiting }: Pick<GenerationTerms, 'weighed' | 'jobs' | 'waiting'>,
  ): void {
    const info = this.#backends.offering(account)
    const check = (backend: string | undefined) => {
      const at = 'backends' in info ? info.backends.find((b) => b.id === backend) : undefined
      if (!matchesCompute(at, target)) throw computeRefusal(target)
    }
    for (const [node, estimate] of weighed) {
      if (kind === 'generate') {
        if (waiting.has(node) || (!anew && this.lostJob(node, account) !== undefined)) continue
        const job = jobs.get(node) ?? this.job(node, account)
        if (typeof job === 'string') throw new KernelError('refused', job)
        check(this.#backends.listed(forAccount(job, account))?.on)
      } else if (kind === 'held') {
        const held = this.#kept.list().find((entry) => entry.job.node === node)
        if (!held) throw computeRefusal(target)
        if (held.index < held.job.recipe.count) check(this.#backends.listed(forAccount(held.job, account))?.on)
      }
      // A step may fetch a prior order. Only the request itself can distinguish that from a new engine call.
      for (const backend of estimate.goes ?? []) {
        const fetching =
          kind !== 'generate' &&
          this.#paid
            .all()
            .some(
              (r) =>
                r.node === node &&
                r.to?.backend === backend &&
                ownerOf(r) === (account ?? OWNER) &&
                r.of?.kind === 'step' &&
                (r.status === 'made' || r.status === 'lost' || r.status === 'sent'),
            )
        if (!fetching) check(backend)
      }
    }
  }

  job(node: string, account: string | undefined, blockerOf?: Parameters<PictureJobs['job']>[2], document?: ProjectDocument): Job | string {
    return this.#jobs.job(node, account, blockerOf, document)
  }

  check(node: string, account: string | undefined, recipe?: Recipe): Promise<JobCheck> {
    return this.#jobs.check(node, account, recipe)
  }

  checkNew(
    recipe: Recipe,
    inputs: readonly Omit<Input, 'asset'>[],
    account: string | undefined,
    of: Pick<ImageParams, 'shotId' | 'cast' | 'castOut'> = {},
  ): Promise<JobCheck> {
    return this.#jobs.checkNew(recipe, inputs, account, of)
  }

  estimate(
    node: string,
    kind: RunKind | 'held',
    account: string | undefined,
    recipe?: Recipe,
    how?: StepsRun,
    shown?: ShownPlaces,
    price?: ShownPrice | null,
    document?: ProjectDocument,
  ): Promise<Estimate> {
    return this.#estimates.estimate(node, kind, account, recipe, how, shown, price, this.#recovery.weighed(node), document)
  }

  /** Waits until what a generation with `recipe` for `account` costs can be told; see Backends.priceable. */
  priceable(recipe: Recipe, account: string | undefined, signal: AbortSignal): Promise<void> {
    return this.#backends.priceable({ recipe, ...(account === undefined ? {} : { account }) }, signal)
  }

  pipeline(node: string, account: string | undefined, result?: number): Promise<PipelineInfo> {
    return this.#jobs.pipeline(node, account, result)
  }

  jobsForQuestion(document: ProjectDocument, account: string | undefined) {
    return this.#jobs.jobsForQuestion(document, account)
  }

  runJob(node: string, account: string | undefined): Job {
    return this.#jobs.runJob(node, account)
  }

  checkSteps(
    node: string,
    account: string | undefined,
    options?: { tool?: Tool | undefined; shown?: ShownPlaces | undefined; anew?: true | undefined },
    document?: ProjectDocument,
  ): Promise<StepCheck[]> {
    return this.#steps.check(node, account, options, document)
  }

  selectObject(
    asset: string,
    points: readonly ObjectPoint[],
    pay: (spend: Spend) => Promise<unknown>,
    account: Account | undefined,
    place?: Listed,
    origin?: RunOrigin,
  ): Promise<string | null | Dearer> {
    return this.#jobs.selectObject(asset, points, pay, account, place, origin)
  }

  depthMap(asset: string, account: Account | undefined): Promise<string> {
    return this.#jobs.depthMap(asset, account)
  }

  /**
   * Waits for every save asked for so far, e.g. before the app quits or another project opens; one that failed is tried
   * again, that of the list of runs too, as nothing may have changed in it since there was room.
   */
  async flush(): Promise<void> {
    if (this.saved.state === 'failed') this.#edits.save()
    // Written first, as what is kept until then (`ProjectEdits.onDisk`) is let go of only after.
    await this.project.saved()
    await Promise.all([this.#kept.saved(), this.ledger.saved(), this.activity?.saved()])
    if (this.#kept.unsaved) await this.#kept.save().catch(this.#keepError)
  }

  /**
   * The files of the project's assets/ that nothing uses: not the document, not `shared` (what the project's shares
   * hold), and not the runs kept on disk, whose results may be in no document yet when a run picks up after a restart,
   * nor what was paid for of an edit step that is not done. The depth map of a picture in use is in use.
   */
  async unusedFiles(shared: unknown): Promise<AssetFile[]> {
    const files = await this.project.assetFiles()
    // Read after the files, so a file stored while they were listed is seen with what uses it.
    const used = referencedAssets([this.bus.document, shared, this.#kept.list(), this.#kept.finished(), this.#paid.all()])
    for (const map of await this.#depth.mapsOf(used)) used.add(map)
    return unusedFiles(files, used, Date.now())
  }

  /**
   * The requests of `account` that cost money, or may, and whose run is over without their end being known, or that
   * ended in a way the person has yet to hear of.
   */
  openRequests(account: string): OpenRequest[] {
    return this.#paid.all().flatMap((r) => {
      const { id, title, at, node, to, cost, status, state } = r
      if (this.#keeperOf(r) !== account || status === 'sending' || status === 'sent') return []
      if (status === 'made' && !r.late) return []
      // The run itself shows that it is stopping.
      if (status === 'cancelling' && node !== undefined && this.runs.has(node)) return []
      // The platform answers only the account it was sent with.
      const own = ownerOf(r) === account
      return [
        {
          id,
          title,
          at,
          status,
          ...(own ? {} : { by: nameOf(r) }),
          ...(node === undefined ? {} : { node }),
          ...(r.of?.kind === 'step' ? { kind: 'steps' as const, step: r.of.step } : r.of ? { kind: r.of.kind } : {}),
          ...(r.of && !this.#results.placeFor(r) ? { homeless: true as const } : {}),
          ...(to ? { platform: to.platform } : {}),
          ...(to?.page ? { page: to.page } : {}),
          ...(cost ? { cost } : {}),
          ...(to && state !== undefined && !this.#backends.platforms.holds(to) ? { away: true as const } : {}),
          ...(r.charged && (status === 'lost' || status === 'stopped') ? { unfetched: true as const } : {}),
          ...(own && this.#reconnects(r) ? { reconnects: true as const } : {}),
          ...(this.#outdated(r) ? { outdated: true as const } : {}),
          ...(r.empty ? { empty: r.charged ? ('charged' as const) : ('unsure' as const) } : {}),
          ...(status === 'unknown' && state !== undefined ? { missing: true as const } : {}),
          ...(own && state !== undefined && ['lost', 'stopped', 'unknown'].includes(status) ? { checkable: true as const } : {}),
          ...(this.#kept.unsaved ? { unsaved: true as const } : {}),
        },
      ]
    })
  }

  /** Who sees to request `r`: who sent it, or, once they may not open the project any more, its owner. */
  #keeperOf(r: PaidRequest): string {
    const by = ownerOf(r)
    return !this.#people || by === this.#people.owner || this.#people.members.includes(by) ? by : this.#people.owner
  }

  /** Whether any request is written down, which its keeper may have to change for (`openTo`). */
  get hasRequests(): boolean {
    return this.#paid.all().length > 0
  }

  /** Takes who may open the project on a server, as its gateway says. */
  openTo(people: ProjectPeople): void {
    this.#people = people
    this.#paid.told()
  }

  /**
   * The people other than `account` who can still fetch what a run of `kind` would make of one of `nodes`, as they paid
   * for it already, by name: run now, it is paid for a second time.
   */
  othersJobs(nodes: string[], kind: RunKind | 'held', account = OWNER, document = this.bus.document): string[] {
    const jobs = this.#paid.all().filter((r) => {
      const { node, of } = r
      if (node === undefined || !nodes.includes(node) || of?.kind !== (kind === 'steps' ? 'step' : 'generate')) return false
      return ownerOf(r) !== account && this.#keeperOf(r) === ownerOf(r) && this.#reconnects(r, document)
    })
    return [...new Set(jobs.map(nameOf))]
  }

  /** Whether a run can wait for the job of `request` again, which nothing waits for, and take what it made. */
  #reconnects(request: PaidRequest, document = this.bus.document): boolean {
    const { of, status, state } = request
    if (status !== 'lost' || state === undefined) return false
    return of?.kind === 'step' ? this.#steps.asksStill(request, document) : this.#results.placeFor(request, document)
  }

  /** Whether the picture `request` was sent for is made from something else by now, its words, settings or inputs. */
  #outdated({ of, node = '' }: PaidRequest): boolean {
    if (of?.kind !== 'generate' || !readImage(this.bus.document.nodes[node])?.recipe) return false
    return !equal(madeFrom(of.job.recipe, of.job.inputs, of.job.cast), madeNow(this.bus.document, node))
  }

  /** Paid request `id` as `account`, whose it is, sees it; refused when it is not there or its run still follows it. */
  #openRequest(account: string, id: string): PaidRequest {
    const listed = this.openRequests(account).some((r) => r.id === id && r.status !== 'cancelling')
    const request = listed ? this.#paid.find(id) : undefined
    if (!request) throw new KernelError('not-found', '这个任务已结束')
    return request
  }

  /**
   * The newest request of `account` for making picture `node` whose job can be waited for again, whatever became of the
   * picture's runs since. Making the picture again would order what may be done already, so its next run waits for that
   * job in place of a new one, unless the person asks for one (`generate`'s `anew`).
   */
  lostJob(node: string, account = OWNER): string | undefined {
    return this.openRequests(account).findLast((r) => r.node === node && r.kind === 'generate' && r.reconnects)?.id
  }

  /** Goes on waiting for the job of request `id`, whose run ended without it, and takes what it made: it costs nothing. */
  reconnect(account: string, id: string): void {
    const waited = this.#paid.find(id)
    // Asked for in another window meanwhile.
    if (waited?.status === 'sent' && ownerOf(waited) === account) return
    const request = this.#openRequest(account, id)
    if (ownerOf(request) !== account || request.status !== 'lost' || !request.of || request.state === undefined)
      throw new KernelError('unavailable', '这个任务不能重新连接：到平台查看')
    const problem = this.#recovery.goOn(request)
    if (problem) throw new KernelError('unavailable', problem)
  }

  /**
   * Asks the platform where the job of request `id` stands. One that is done is fetched, as it was paid for: in the place
   * of its run when that ended without it, and as a result its picture has but does not show when the person had called
   * it off.
   */
  checkRequest(account: string, id: string): Promise<JobStatus> {
    const request = this.#openRequest(account, id)
    const { to, state } = request
    if (ownerOf(request) !== account) throw new KernelError('forbidden', '只有提交这个任务的人能查询它')
    if (!to || state === undefined) throw new KernelError('unavailable', '平台没有给出任务编号：到平台查看')
    const asking = this.#asking.get(id)
    if (asking) return asking
    const asked = this.#backends.platforms
      .query(to, state, account)
      .then((status) => {
        // Dismissed or fetched while it was asked about, it is not to come back.
        if (this.#edits.closed || this.#paid.find(id) !== request) return status
        if (status === 'failed') this.#paid.keep({ ...request, status: 'failed', at: Date.now() })
        if (status === 'completed' && (request.status === 'stopped' || this.#recovery.goOn(request))) this.#take(request)
        return status
      })
      .finally(() => this.#asking.delete(id))
    this.#asking.set(id, asked)
    return asked
  }

  /** Forgets request `id`, as the person asks: what it may still cost no longer counts. What it made stays for its step. */
  dismissRequest(account: string, id: string): void {
    const { late: _, ...request } = this.#openRequest(account, id)
    if (request.status === 'made') this.#paid.keep(request)
    else this.#paid.release(id)
    // The run that ended on it has nothing more to say either.
    if (this.runs.failures().some((run) => run.request === id)) this.runs.cancel(request.node ?? '')
  }

  /** Writes the requests down again, once that failed as on a full disk. */
  async saveRequests(): Promise<void> {
    await this.#kept.save().catch((error: unknown) => {
      this.#keepError(error)
      throw new KernelError('unavailable', '任务记录仍无法保存：检查磁盘空间后重试')
    })
    this.#paid.told()
  }

  /** The requests that left for a platform and are not answered: closed now, the project would lose what comes with that. */
  get unanswered(): number {
    return this.#paid.unanswered
  }

  /** Waits until there is none, for `ms` or until `over` at most. */
  answered(ms: number, over?: AbortSignal): Promise<void> {
    return this.#paid.answered(ms, over)
  }

  /** Lets no request leave any more, and waits for those just sent to be answered, before the plugins stop as the app quits. */
  hold(): Promise<void> {
    this.#keeping = true
    this.#edits.close()
    return this.#paid.hold()
  }

  /**
   * Goes on with the jobs whose plugin is there again, after it stopped under their runs, and with those of an app that
   * did not keep where they went. Called once the project is the one open, too, which an edit step reads its files from.
   */
  pluginsChanged(): void {
    this.#steps.pluginsChanged()
    this.#recovery.pluginsChanged()
  }

  /**
   * Takes what the finished job of `request` made beside the queue, for the person to find. With its card or its step
   * deleted it stays at the platform, as an undo brings those back; the mask of a selection is of no use any more.
   */
  #take(request: PaidRequest): void {
    if (this.#results.placeFor(request)) this.#generation.fetch(request, this.#ending.signal)
    else if (!request.of) this.#paid.expire(request)
  }

  /** Stop a model request with its project and let it finish accounting before the ledger closes. */
  alongside<T>(run: (ending: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#ending.signal.aborted) return Promise.reject(new KernelError('unavailable', '项目正在关闭'))
    const work = run(this.#ending.signal)
    this.#alongside(work)
    return work
  }

  /** Has the session's end wait for `work`, whose caller or paid request tells how it ended. */
  #alongside(work: Promise<unknown>): void {
    const done = work.then(
      () => undefined,
      () => undefined,
    )
    this.#beside.add(done)
    void done.then(() => this.#beside.delete(done))
  }

  /** Cancels the runs, queued or running, and the film job that `account` started; a kept run is forgotten with it. */
  cancelAccount(account: string): void {
    this.films.cancelAccount(account)
    for (const { node } of this.runs.states()) if (this.runs.origin(node)?.account === account) this.runs.cancel(node)
  }

  resume(): void {
    this.#recovery.resume()
  }

  continueRuns(
    nodes: readonly string[],
    account: string | undefined,
    weighed?: Map<string, Estimate>,
    more?: WeighMore,
    terms?: { shown?: Record<string, ShownPlaces>; prices?: Record<string, ShownPrice | null> },
  ): void {
    this.#recovery.continueRuns(nodes, account, weighed, more, terms)
  }

  endedByQuitting(): { runs: number; billed: boolean } {
    return this.#recovery.endedByQuitting()
  }

  /**
   * Ends the session. Its runs, its film job and the last save are waited for: what a run stores and spends while it
   * stops, such as an engine call that came back as it was cancelled, is on disk before the project is opened again or
   * moved. Requests at a platform run on, and their runs are kept with those not started, for the next opening; runs on
   * an engine or a machine are cancelled. Rejects when what is known of a paid request cannot be written, and the session
   * then goes on as before, for the person to free disk space and save it again. `quitting`, for when the app quits, it
   * never rejects and every run is kept for the next start; the plugins must be stopped first, so no engine hears a cancel.
   * `now`, as the person chose, it waits for no platform's answer to a request.
   */
  async close(quitting = false, now = false): Promise<void> {
    this.runs.hold(true)
    if (!quitting) await this.#kept.saved()
    if (!quitting && this.#kept.unsaved && this.#paid.all().length)
      await this.#kept.save().catch((error: unknown) => {
        this.runs.hold(false)
        this.#keepError(error)
        throw new KernelError('unavailable', '任务记录还未保存。请在队列中重新保存后再关闭项目。')
      })
    const unwatched = new Unwatched(now)
    // In the same tick, before the runs hear their requests fail, so they are kept rather than forgotten as failed.
    this.#keeping = true
    this.#edits.close()
    this.#paid.end()
    this.#ending.abort(unwatched)
    for (const run of this.runs.states()) if (run.state !== 'failed') this.runs.cancel(run.node, unwatched)
    await Promise.all([this.runs.settled(), this.films.close(), this.#depth.close(), ...this.#beside])
    this.#unsubscribe()
    this.#recovery.keepForNext(quitting)
    await this.flush()
  }

  /**
   * Has 活动 say what became of a step: a command of a tool call's is part of that call's entry, another starts an entry
   * or goes with the step's, and an undo or redo is one of its own, which the entries of its step then say.
   */
  #recordStep({ id, also = [], nodes, kept, kind, label, actor, turn, account, changes }: StepNews): void {
    const { activity } = this
    if (!activity) return
    const of = changesOf(changes, this.bus.document, activity.cut)
    const steps = [id, ...also]
    for (const step of steps) this.#stepRevs.set(step, this.bus.rev)
    const call = callUnderWay.getStore()
    if (kind === 'done' && call?.wrote(of)) return this.#madeIn(id, call.id)
    const at = Date.now()
    const entries = [...new Set(steps.flatMap((step) => this.#stepEntries.get(step) ?? []))].filter(
      (each) => !nodes || !!activity.get(each)?.targets?.some((target) => nodes.includes(target.id)),
    )
    const [last] = entries.slice(-1)
    const known = last === undefined ? undefined : activity.get(last)
    if (kind === 'done' && known?.kind === 'edit') {
      const targets = [...new Map([...(known.targets ?? []), ...(of.targets ?? [])].map((target) => [target.id, target])).values()]
      const all = joined(this.#long.get(known.id) ?? known.changes ?? [], of.changes ?? [])
      activity.amend(known.id, { ms: at - known.at, targets, ...this.#shortened(known.id, all) })
      return
    }
    const entry = randomUUID()
    const name = this.#nameOf(actor)
    if (kind === 'done') this.#madeIn(id, entry)
    activity.add({
      id: entry,
      at,
      kind: kind === 'done' ? 'edit' : kind,
      actor,
      ...(name === undefined ? {} : { name }),
      ...(account === undefined ? {} : { account }),
      // A visit to a field is the page's own turn, which says nothing to anyone.
      ...(turn === undefined || turn.startsWith(visitTurn('')) ? {} : { turn }),
      title: label,
      targets: of.targets ?? [],
      ...this.#shortened(entry, of.changes ?? []),
      outcome: 'done',
      ...(kept ? { kept: [...kept] } : {}),
      ...(kind === 'done' || !entries.length ? {} : { of: entries }),
    })
    if (kind === 'done') return
    for (const step of steps) {
      const undone = this.#partsUndone.get(step) ?? new Set()
      for (const node of nodes ?? []) {
        if (kind === 'undo') undone.add(node)
        else undone.delete(node)
      }
      this.#partsUndone.set(step, undone)
    }
    for (const each of entries) {
      activity.amend(each, { undone: kind === 'undo' && (!nodes || this.#allUndone(each)) })
      // Told now, not when it is written, so a page never shows the undo beside an entry that does not know of it.
      activity.retell(each)
    }
  }

  /** Whether nothing that `entry` changed is left to undo, once its steps were taken back card by card. */
  #allUndone(entry: string): boolean {
    const steps = [...(this.#entrySteps.get(entry) ?? [])]
    const left = changesOf(this.bus.partsChanges({ steps }), this.bus.document, this.activity!.cut).targets ?? []
    const undone = new Set(steps.flatMap((step) => [...(this.#partsUndone.get(step) ?? [])]))
    return !this.activity!.get(entry)?.targets?.some(({ id }) => !undone.has(id) && left.some((target) => target.id === id))
  }

  #madeIn(step: number, entry: string): void {
    const entries = this.#stepEntries.get(step) ?? []
    if (!entries.includes(entry)) this.#stepEntries.set(step, [...entries, entry])
    this.#entrySteps.set(entry, (this.#entrySteps.get(entry) ?? new Set()).add(step))
  }

  /** `changes` as `entry` holds them, all of which are remembered where it leaves some out, for those that join them. */
  #shortened(entry: string, changes: ActivityChange[]): Pick<ActivityEntry, 'changes' | 'more'> {
    const kept = atMost(changes)
    if (kept.more !== undefined) this.#long.set(entry, changes)
    return kept
  }

  /** Has 活动 say of each run that something asked for how it goes: as it begins, and once it is over what it made or why not. */
  #recordRuns(runs: readonly RunState[], live: ReadonlySet<string>): void {
    const { activity } = this
    if (!activity) return
    const shows = (node: string) => shownOn(this.bus.document.nodes[node])
    for (const [node, run] of this.#runEntries) {
      if (live.has(node) && this.runs.origin(node)?.call === run.call) continue
      this.#runEntries.delete(node)
      const failed = runs.find((r) => r.node === node && r.state === 'failed')
      const is = shows(node)
      const changes = is ? pictureChange(node, run.shown, is) : []
      activity.end(runEntry(run.call, node), {
        ms: Date.now() - run.at,
        ...(changes.length > 0 && { changes }),
        ...(failed?.state === 'failed'
          ? { outcome: 'failed' as const, reason: failed.message }
          : run.cancelled
            ? { outcome: 'failed' as const, reason: CANCELLED }
            : { outcome: 'done' as const }),
      })
    }
    for (const r of runs) {
      if (r.state === 'failed') continue
      // One held from before a restart goes on only once its person lets it.
      const held = r.state === 'queued' && !!r.paused
      const followed = this.#runEntries.get(r.node)
      if (followed && (held || !followed.held)) continue
      const origin = this.runs.origin(r.node)
      if (origin?.call === undefined) continue
      const at = Date.now()
      this.#runEntries.set(r.node, { call: origin.call, at, shown: shows(r.node), held })
      if (held) {
        activity.hold(runEntry(origin.call, r.node))
        continue
      }
      const by = activity.get(origin.call)
      const name = by?.name ?? origin.accountName
      activity.begin({
        id: runEntry(origin.call, r.node),
        at,
        kind: 'run',
        actor: origin.actor,
        ...(name === undefined ? {} : { name }),
        ...(origin.account === undefined ? {} : { account: origin.account }),
        ...(origin.turn === undefined ? {} : { turn: origin.turn }),
        ...(by?.task === undefined ? {} : { task: by.task }),
        title: r.kind === 'steps' ? EDIT_RUN : '生成',
        targets: [{ id: r.node, name: nameIn(this.bus.document, r.node) }],
        ...(by ? { of: [by.id] } : {}),
      })
    }
  }

  /**
   * The project's activity as the person `account` may see it: all of it but what others spent, on a server. `before` and
   * `limit` say which part.
   */
  activityFor(account: string, { limit, before }: { limit: number; before?: string | undefined }): ActivityPage {
    const { entries, more } = this.activity?.list(limit, before) ?? { entries: [], more: false }
    // That someone stopped an agent is theirs to see, and not what its turn cost the person whose agent it is.
    const turns = new Set(entries.flatMap((e) => (e.turn !== undefined && e.kind !== 'agent' && this.#theirs(e, account) ? [e.turn] : [])))
    return {
      entries: entries.map((entry) => this.viewOf(entry, account)),
      more,
      turns: Object.fromEntries([...turns].map((turn) => [turn, this.ledger.turn(turn).total])),
      unsaved: this.activity?.unsaved ?? false,
    }
  }

  /** `entry` with the steps it was made in and, where `account` may see that, with what it cost, as the ledger has it. */
  viewOf(entry: ActivityView, account: string): ActivityView {
    const steps = [...(this.#entrySteps.get(entry.id) ?? [])].flatMap((id) => {
      const rev = this.#stepRevs.get(id)
      return rev === undefined ? [] : [{ id, rev }]
    })
    if (steps.length) entry = { ...entry, steps }
    if (/^(?:agent|external):/.test(entry.actor)) entry = { ...entry, colour: this.colours.of(entry) }
    if (!this.#theirs(entry, account)) {
      // A live update may already have been rendered for the owner.
      if (!entry.cost) return entry
      const { cost: _, ...visible } = entry
      return visible
    }
    const [call, node] = entry.kind === 'run' ? callOfRun(entry.id) : [entry.id, undefined]
    const cost = this.ledger.call(call, node)
    return cost.length ? { ...entry, cost } : entry
  }

  #theirs(entry: ActivityView, account: string): boolean {
    return !this.#edits.accountNeeded || entry.account === account
  }
}
