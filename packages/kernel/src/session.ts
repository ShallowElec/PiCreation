/**
 * One open project: its document behind the command bus, the run queue, and saving. The kernel is the only place
 * the document changes; pages send requests and get every change back as an update. Runs that make something are kept
 * on disk while they last (see KeptRuns), so a session opened after a restart picks them up with `resume`.
 */
import type { Questions } from './questions'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  builtinCommands,
  CommandBus,
  equal,
  type Actor,
  type Change,
  type Effect,
  type Invocation,
  type NodeRecord,
  type Outcome,
  type ProjectDocument,
  type StepNews,
} from '@picreation/core'
import { callUnderWay, type Activity } from './activity'
import { currentBatch } from './tools/documentActions'
import type { AgentModes } from './agentModes'
import { atMost, changesOf, nameOf as nameIn } from './activityChanges'
import { AgentColours } from './agentColours'
import { CANCELLED, joined, type ActivityChange, type ActivityEntry, type ActivityPage, type ActivityView } from './shared/activity'
import { aiLabel, APP } from './shared/aiLabel'
import type { History, OpenRequest, PipelineInfo, Request, RunKind, RunState, SaveState, Update } from './shared/api'
import type { Principal } from './shared/auth'
import type { Dearer, ObjectPoint } from './shared/calls/document'
import {
  castAmong,
  castOf,
  currentInputs,
  currentResult,
  inputEdges,
  isSettingNode,
  isPictureAsset,
  kindOf,
  madeFrom,
  madeNow,
  offersFor,
  pictureToCome,
  projectCost,
  promptOf,
  promptSource,
  readImage,
  readsDepth,
  runBlocker,
  blockerButWords,
  runRecipe,
  settingNode,
  sendable,
  shownAsset,
  shownResult,
  stepChain,
  stillOf,
  sumCosts,
  type GridAxis,
  type ImageParams,
  type CastMember,
  type Input,
  type Offering,
  type Provenance,
  type Recipe,
  type Result,
} from './shared/image'
import { choicesNamed, exportedMade } from './shared/exported'
import { replacesOwn } from './shared/text'
import { pathFree, pathFreeRecipe, refHash, renamedRecipe, type ChoiceKind, type CurrentIds } from './shared/models'
import {
  callOf,
  madeAsNow,
  mapCalls,
  newestOnly,
  resultsOf,
  shown,
  stepsOf,
  stepsToRun,
  withResults,
  worksAtOnce,
  type Link,
  type Listed,
  type Output,
  type Step,
  type StepCallRecord,
  type StepCheck,
  type StepResult,
  type StepsRun,
  type Tool,
  type Unpriced,
} from './shared/steps'
import {
  dearerWords,
  offerOfAll,
  placesShown,
  priceOf,
  stepsShown,
  type JobCheck,
  type NamedPlaces,
  type RunPlaces,
  type ShownPlaces,
  type ShownPrice,
  type ShownRun,
} from './shared/places'
import type { Cost, ExportMeta, JobStatus, Made, ModelEntry, Output as MadeFile } from '@picreation/plugin-api'
import { drawsAlike, Starting, type Backends, type CallCheck, type Job, type Runner, type TaskCall } from './backend'
import type { ProjectPeople } from './gatewayLink'
import { grayMask, pictureSize } from './codec'
import { DepthMaps } from './depthMaps'
import { mediaSeconds } from './mediaLength'
import { stepsProblem, type ContributedStep, type EditSteps, type NotedMade, type StepInput, type StepJob } from './editSteps'
import { FilmJobs, untilStopped } from './film/jobs'
import { authorizer, type Grants } from './permissions'
import { referencedAssets, unusedFiles, type AssetFile } from './assetUsage'
import { fileSays } from './label/file'
import { madeIn } from './label/made'
import { appCommands } from './commands'
import { byTheHour, dearer, estimate, shareOf, stoppedWords, type Pricing } from './estimate'
import { throttleRuns } from './runsThrottle'
import { keepWordsOnUndo } from './shotCommands'
import { undoTarget, visitTurn } from './undo'
import { lacks, type Due, type Finished, type KeptRun, type KeptRuns, type PaidRequest, type StepFrom } from './keptRuns'
import type { Ledger, LedgerEntry } from './ledger'
import { beyond, NOTHING, toCome, together, unpaid, type Estimate, type Making, type Spend, type WeighMore } from './spend'
import type { NodeTypes } from './nodeTypes'
import { PaidRequests, requestKey, type About, type Followed, type Paying } from './paid'
import { folderThere, type Project } from './project'
import type { Account } from './shared/calls/worker'
import {
  LOCAL_LANE,
  laneAt,
  orEnded,
  originAccount,
  PluginGone,
  RunFailure,
  RunQueue,
  Unwatched,
  type Aside,
  type Held,
  type Lane,
  type Run,
  type RunOrigin,
} from './runs'
import { accountOf, actorOf, isPerson, OWNER } from './auth'
import { readiness } from './shared/readiness'
import { resolveRefs } from './shared/refs'
import { cardSettings } from './shared/shotPlaces'
import { because, inWords, UNKNOWN, worded } from './shared/reason'
import { KernelError } from './shared/rpc'

/** Sound has no picture; it shows as a strip of this size. */
const SOUND_STRIP = { width: 1024, height: 256 }
/** What asking for a job says while a run of its picture is under way. */
const BUSY = '这张图片正在运行：结束后再试'
/** How long after the project could not be saved it is saved again. */
const SAVE_AGAIN_MS = 10_000
/** How long after a check of what a held run costs could not be made it is made again, twice as long each time, and at most. */
const PRICE_AGAIN_MS = 400
const PRICE_AGAIN_MAX_MS = 15_000
/** What a run the app closed on in the middle of a request says after the next start (`Session.resume`). */
const INTERRUPTED = '已中断：应用关闭时还在生成'
/** What it was cut off on may cost money: nobody knows whether the platform had it. */
const INTERRUPTED_PAID = '已中断：平台可能已经计费'

/** What each command does to the project, by id; the field types only name undo steps, so none are needed here. */
const EFFECTS = new Map<string, Effect>([...builtinCommands, ...appCommands(() => null)].map((c) => [c.id, c.effect]))

/** What a run's results have cost so far; one run's requests all go to one backend, which charges in one currency. */
function spentOn(results: Result[]): Cost | undefined {
  return sumCosts(results.flatMap((r) => r.made?.cost ?? []))[0]
}

const unitOf = ({ recipe }: Job): string => (recipe.output === 'image' ? '张' : '段')

/** The pictures a run of `node` uses now: its inputs that have one. */
const usedInputs = (doc: ProjectDocument, node: string): Input[] => currentInputs(doc, node).filter((i): i is Input => i.asset !== null)

/**
 * What picture `node`, of recipe `recipe`, runs as now: the recipe as it runs (`runRecipe`), with its own prompt beside
 * it, which a text that feeds the picture, now or once it is connected later, joins again (`ownRecipe`), and the inputs
 * it uses. While a text's words take the place of the picture's own (`replacesOwn`), its own prompt has no part in the
 * run and none is kept, so taking the result's settings back later leaves the picture's own prompt as it is then. One
 * that follows its shot has the shot's words kept instead (`promptOf`). A card of a shot, or with settings of its own, is
 * made with those as `offering` has room for their pictures (`castOf`).
 */
function jobOf(doc: ProjectDocument, node: string, recipe: Recipe, offering: Offering): Job {
  const source = promptSource(doc, node)
  const { text, follows } = promptOf(doc, node, recipe)
  const own = source && replacesOwn(source.text.text, source.mode) ? {} : follows ? { followed: text } : { ownPrompt: recipe.prompt }
  const run = runRecipe(doc, node, recipe)
  const negative = run.negative === recipe.negative ? {} : { ownNegative: recipe.negative }
  return { node, recipe: run, ...own, ...negative, ...inputsOf(doc, node, recipe, offering) }
}

/** The pictures that `cast` adds, as inputs. */
const castInputs = (cast: readonly CastMember[]): Input[] =>
  cast.flatMap(({ entityId, adds }) => adds.map((asset): Input => ({ role: 'reference', node: settingNode(entityId), asset })))

/** The pictures `node` is made from with `recipe`, which its model decides with: those of its lines, then its settings'. */
function inputsOf(doc: ProjectDocument, node: string, recipe: Recipe, offering: Offering): Pick<Job, 'inputs' | 'cast'> {
  const { shotId, cast: own } = readImage(doc.nodes[node]) ?? {}
  const cast = castOf(doc, node, recipe, offering)
  return {
    inputs: [...usedInputs(doc, node), ...castInputs(cast)],
    ...((shotId !== undefined || own) &&
      recipe.output !== 'audio' && {
        cast: cast.map(({ entityId, revisionId, pictures }) => ({ entityId, revisionId, pictures: [...pictures] })),
      }),
  }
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

/** The picture whose depth `job` follows (`readsDepth`), when it has one. */
const depthInput = (job: Job): Input | undefined => (readsDepth(job.recipe) ? job.inputs.find((i) => i.role === 'control') : undefined)

/** `job` for `account`, whose keys it signs in with, when one is named. */
const forAccount = (job: Job, account: string | undefined): Job => (account === undefined ? job : { ...job, account })

/** `kept`'s job as it runs: for the account that started it, which is kept once with the run, as its origin's. */
const forRun = ({ job, origin }: KeptRun): Job => forAccount(job, origin?.account)

/** What is left of `kept` once its card has what it made: a run of its other pictures and its edit steps, not started. */
const restOf = ({ job, index, origin, named, told, press }: KeptRun): KeptRun => ({
  job: { ...job, skip: index },
  results: [],
  index,
  ...(origin ? { origin } : {}),
  ...(named ? { named } : {}),
  ...(told === undefined || index >= job.recipe.count
    ? {}
    : { told: told && shareOf(told, job.recipe.count - index, job.recipe.count - (job.skip ?? 0)) }),
  ...(press === undefined ? {} : { press }),
})

/** Those of `places` that cost nothing: where a step may go that the person was not told goes there. */
const freeOf = (places: NamedPlaces = {}): NamedPlaces => Object.fromEntries(Object.entries(places).filter(([, place]) => !place.paid))

/**
 * Held run `kept` as the person lets it go, whose press said that making its pictures costs `price` and its edit steps
 * what they were `shown`: it is held to that where nothing held it as it was started, as an agent's run.
 */
const letGo = (kept: KeptRun, price: ShownPrice | null | undefined, shown: ShownPlaces | undefined): KeptRun => ({
  ...kept,
  ...(kept.told === undefined && price !== undefined ? { told: price } : {}),
  ...(!kept.named?.shown && shown ? { named: { tasks: freeOf(kept.named?.tasks), shown } } : {}),
})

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
  update(update: Update): void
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

/** Where the edit steps go of a run that nobody was shown a price for: only where it costs nothing. */
const NOWHERE: RunPlaces = { tasks: {}, shown: {} }

/** Where each of `steps` goes in a run that goes to `places`, and what the person was told it costs there, for its check. */
const agreed = (steps: Step[], { tasks, shown = {} }: RunPlaces): NonNullable<StepJob['named']> =>
  Object.fromEntries(
    steps.map(({ id }) => {
      const { places, cost = [], hourly } = shown[id] ?? {}
      return [id, { places: { ...tasks, ...placesShown(places) }, cost, hourly }]
    }),
  )

/** What a step's check says it costs. */
const planOf = ({ costs, unpriced = [], hourly = [], shown }: StepCheck): Estimate => ({
  cost: costs,
  unpriced,
  hourly,
  goes: Object.values(placesShown(shown)).map((place) => place.backend),
})

/** Where the step of `check`, made as a run of it starts, goes in a run that goes to `places`. */
const placesOf = ({ id, shown }: StepCheck, places: RunPlaces): NamedPlaces =>
  places.shown ? { ...places.tasks, ...placesShown(places.shown[id]?.places) } : { ...placesShown(shown), ...places.tasks }

/**
 * Where `request`, of an edit step of a picture made with `recipe`, was sent, for a run that fetches what it made there
 * (`#goOn`). It names no price: that was paid, whatever the platform asks by now.
 */
function sentTo({ to, request }: PaidRequest, { output, model, tier, width, height, duration }: Recipe): NamedPlaces {
  if (!to || !request) return {}
  const card = { output, model, tier, width, height, duration }
  const place = { backend: to.backend, name: to.platform, model: request.model, tier: request.tier, card, paid: {} }
  // A model shown a selection is asked for an edit from words, whichever of these the step makes (`ModelChoice.selection`).
  const tasks =
    request.task === 'instruct-edit'
      ? ['instruct-edit', 'inpaint', 'erase']
      : [request.task ?? (request.mask ? 'inpaint' : 'image-to-image')]
  return Object.fromEntries(tasks.map((task) => [task, place]))
}

/** Whether a card has got pictures, or edit steps of it have, since a step made it as `made`: a run may have been paid for them. */
function hasMadeSince(node: NodeRecord, made: NodeRecord | undefined): boolean {
  const filesOf = (record: NodeRecord | undefined) => {
    const p = readImage(record)
    return p ? [...p.results, ...Object.values(p.outputs)].map((result) => result.asset) : []
  }
  const had = new Set(filesOf(made))
  return filesOf(node).some((asset) => !had.has(asset))
}

export class Session {
  readonly bus: CommandBus
  readonly runs: RunQueue
  readonly documentId = randomUUID()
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
  /** How often the plugins changed (`pluginsChanged`). */
  #pluginNews = 0
  /** The nodes whose run ended on a plugin that came meanwhile: once they left the queue, their lost jobs go on. */
  readonly #unheard = new Set<string>()
  readonly #depth: DepthMaps
  /** The last look at a picture of each account (`#lookAt`). */
  readonly #looking = new Map<string | undefined, AbortController>()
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
   * Of each node's run of edit steps, what the step under way was charged so far, until it is stored, and which paid
   * requests that is for, or it waits for (`#payStep`): the others it may take of a run before cost nothing (`#ordered`).
   */
  readonly #bought = new Map<string, Bought>()
  /** The nodes whose run under way failed: it orders nothing more, though it takes a moment to end. */
  readonly #over = new Set<string>()
  /** What the budget gate weighed the run under way of each node at, which stands in for a price (`#noted`). */
  readonly #weighedAt = new Map<string, Estimate>()
  /**
   * What the budget gate weighed a run at and how it is weighed again (`more`), for a generation with the job it weighed
   * (`job`), what the person was told the picture itself costs (`price`) and the `press` that started it with others, and
   * for a run of edit steps with which it was asked for (`how`), what it takes of runs before, weighed at nothing
   * (`ordered`), whether it only fetches what the steps were sent before (`#goOn`), and where the person was told the
   * steps go (`shown`), by its node, from when it is started until its job is made.
   */
  readonly #weighed = new Map<
    string,
    {
      at: Estimate
      how?: StepsRun
      ordered?: Estimate
      collects?: boolean
      job?: Job | string
      shown?: ShownPlaces | undefined
      price?: ShownPrice | null | undefined
      press?: string | undefined
      more?: WeighMore | undefined
    }
  >()
  /** Each node's run that is held (`resume`). */
  readonly #held = new Map<string, HeldRun>()
  /**
   * The steps each run of edit steps has still to make, by its node, each with what the run's check said it costs, once
   * that is back. One may be current, asked for again (`StepsRun.again`), and one switched off or deleted since counts
   * until its turn, as it may be put back before that.
   */
  readonly #toMake = new Map<string, Map<string, Estimate | undefined>>()
  /** How many results the runs each turn, actor and call started have added, a call's by picture: a free run puts nothing in the ledger. */
  readonly #generated = new Map<string, number>()
  /**
   * The results the document let go of steps that work at once (`newestOnly`), by picture and step, for an undo or a redo
   * back to the settings that made one to find it again: kept as long as that history is, until the project closes.
   */
  readonly #left = new Map<string, StepResult[]>()
  readonly #nameOf: (actor: Actor) => string | undefined
  /** The entries of 活动 each step of the undo history was made in, by the step. */
  readonly #stepEntries = new Map<number, string[]>()
  /** The steps each of those entries was made in, and the revision each step last wrote at (`ActivityView.steps`). */
  readonly #entrySteps = new Map<string, Set<number>>()
  readonly #stepRevs = new Map<number, number>()
  /** The cards each step was taken back of one by one (`UndoParts.nodes`). */
  readonly #partsUndone = new Map<number, Set<string>>()
  /** All changes of the entries that leave some out (`atMost`). */
  readonly #long = new Map<string, ActivityChange[]>()
  /** The runs under way that 活动 follows, by their picture, with what that showed as they began. */
  readonly #runEntries = new Map<string, { call: string; at: number; shown: string | undefined; held: boolean; cancelled?: true }>()
  readonly #unsubscribe: () => void
  readonly #saveDocument: (again?: boolean) => void
  #lastWrite = Promise.resolve()
  /** What waits for the document as it is now to be on disk, once a write of it failed; the next that succeeds has it too. */
  readonly #unwritten = new Set<() => void>()
  readonly #backends: SessionBackends
  readonly #runner: Runner
  readonly #kept: KeptRuns
  /** The requests that cost money, each kept until its platform's final answer. */
  readonly #paid: PaidRequests
  /** The questions about them under way, by request. */
  readonly #asking = new Map<string, Promise<JobStatus>>()
  /** The pictures whose run under way may have sent a request, as the first it was to send costs no more than was shown (`#agree`). */
  readonly #agreed = new Set<string>()
  /** By press, the last stop of one of its pictures for its price, which the next waits for (`#stopTogether`). */
  readonly #stops = new Map<string, Promise<unknown>>()
  /** Who may open the project on a server, once its gateway has said (`openTo`). */
  #people: ProjectPeople | undefined
  /** What goes on beside the queue: a selection, and jobs that are called off or fetched. The session's end waits for it. */
  readonly #beside = new Set<Promise<unknown>>()
  /** Aborts what goes on beside the queue as the session ends. */
  readonly #ending = new AbortController()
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
    // A platform that lists no price may charge all the same, and its check may name what.
    priced: (job) => !!this.#backends.listed(job)?.prices.length || this.#backends.unpriced(job) !== undefined,
    check: (job) => this.#backends.check(job, (asset) => this.project.assetPath(asset)),
  }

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
    this.bus = new CommandBus([...builtinCommands, ...appCommands((kind) => backends.steps.contribution(kind))], {
      newId,
      idFor: (request) => createHash('sha256').update(request).digest('hex').slice(0, 32),
      document: { nodes: Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, nodeTypes.migrate(node)])), edges },
      onListenerError: events.error,
      onStep: (step) => this.#recordStep(step),
      batch: currentBatch,
      authorize: authorizer(grants),
      check: (changes, doc) => nodeTypes.check(changes, doc) ?? stepsProblem(changes, (step) => backends.steps.settingsProblem(step)),
      basis: (node) => nodeTypes.basis(node),
      restate: (node) => nodeTypes.restate(node),
      prose: (node) => nodeTypes.prose(node),
      shown: (node, doc) => nodeTypes.shown(node, doc),
      holds: (node, made, maker) => /^(?:agent|external):/.test(maker) && (hasMadeSince(node, made) || this.#awaits(node.id)),
    })
    keepWordsOnUndo(this.bus)
    questions?.follow(this.bus, activity?.cut)
    this.#runner = backends.runner((asset) => project.assetPath(asset))
    // Held-back progress is sent later, so whether the session is still open is asked when it goes, not when it came.
    this.#paid = new PaidRequests(
      kept,
      open(events.openRequests),
      events.error,
      ({ origin, title, node, late }, owed) => this.#charge(origin, title, node, owed.cost, late, owed.entry),
      accountNeeded,
    )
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
          const steps = p ? stepsToRun(stepChain(p), this.#weighed.get(node)?.how).map((l) => l.step) : []
          return this.#stepsLane(steps, origin?.account, this.#weighed.get(node)?.shown)
        }
        // A generation sends the job the budget gate weighed (`generate`), whose model may no longer be its picture's.
        const weighed = this.#weighed.get(node)?.job
        const model = typeof weighed === 'object' ? weighed.recipe.model : p?.recipe?.model
        return model === undefined ? LOCAL_LANE : this.#generationLane(node, model, origin, this.#weighed.get(node)?.shown)
      },
      agreed: (node) => {
        const weighed = this.#weighed.get(node)
        return weighed?.more && (weighed.more.whole ? null : weighed.at.cost)
      },
      reads: (node) => inputEdges(this.bus.document, node).map(({ edge }) => edge.from.node),
      madeFrom: (node) => madeNow(this.bus.document, node),
      steps: (node) => {
        const p = readImage(this.bus.document.nodes[node])
        return p ? stepChain(p) : []
      },
      stopped: stoppedWords,
      cancelWaiting: (node) => {
        if (!this.#keeping) this.#callOff(node)
      },
      cancelled: (node) => {
        const run = this.#runEntries.get(node)
        if (run) run.cancelled = true
      },
      changed: open((runs) => {
        this.#recordRuns(runs)
        // A kept run is done with once its node is neither queued nor running: made, failed or cancelled.
        const live = new Set(runs.flatMap((r) => (r.state === 'failed' ? [] : [r.node])))
        if (!this.#resuming) this.#kept.forget((node) => live.has(node)).catch(events.error)
        this.#kept.fail(this.runs.failures()).catch(events.error)
        for (const of of [this.#charged, this.#bought, this.#held, this.#over, this.#weighedAt, this.#toMake])
          for (const node of of.keys()) if (!live.has(node)) of.delete(node)
        report(runs)
        const over = [...this.#unheard].filter((node) => !live.has(node))
        for (const node of over) this.#unheard.delete(node)
        if (over.length) this.#goOnWhereBack()
      }),
    })
    this.#keepError = events.error
    if (!accountNeeded) this.#carryOver()
    ledger.listen(
      open((entry) => {
        if (entry.call !== undefined && entry.cost.length)
          for (const id of [entry.call, ...(entry.targets ?? []).map((node) => runEntry(entry.call!, node))]) activity?.retell(id)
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
    let again: NodeJS.Timeout | undefined
    const settled = (state: SaveState) => {
      if (--saving > 0) return
      saveState(state)
      // Whoever made room on the disk need not change the project as well.
      if (state.state === 'failed' && !this.#closed) again = setTimeout(() => this.#saveDocument(true), SAVE_AGAIN_MS).unref()
    }
    this.#saveDocument = (retrying = false) => {
      clearTimeout(again)
      const write = this.project.save(this.bus.document)
      // It took the place of one that waits, which tells how the write went.
      if (write === this.#lastWrite) return
      this.#lastWrite = write
      if (saving++ === 0 && !retrying) saveState({ state: 'saving' })
      void write.then(
        () => {
          for (const then of this.#unwritten) then()
          this.#unwritten.clear()
          settled({ state: 'saved' })
        },
        (error: unknown) => {
          settled({ state: 'failed', reason: inWords(error, accountNeeded) ?? UNKNOWN })
          events.error(error)
        },
      )
    }
    // Which jobs that were lost can be waited for follows what their cards ask for.
    const placed = () =>
      this.#paid
        .all()
        .flatMap((r) => [r.id, this.#placeFor(r), this.#reconnects(r), this.#outdated(r)])
        .join()
    let told = ''
    this.#unsubscribe = this.bus.subscribe((broadcast) => {
      update({ broadcast, history: this.history() })
      if (this.#uncarried && this.#priced(broadcast.changes)) {
        this.#uncarried = false
        this.#carried([])
      }
      this.runs.recheck()
      const homes = placed()
      if (homes !== told) events.openRequests()
      told = homes
      // A node that is gone has nothing to run for.
      for (const change of broadcast.changes) if (change.table === 'nodes' && !change.after) this.runs.cancel(change.id)
      if (broadcast.command === 'undo' || broadcast.command === 'redo')
        for (const change of broadcast.changes) if (change.table === 'nodes') this.#bringBack(change.id)
      this.#saveDocument()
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
    return this.#closed
  }

  /** Whether the project's file has the changes, as the pages were last told on `save`. */
  get saved(): SaveState {
    return this.#saved
  }

  /**
   * Why the project's file lacks the last changes, in words, once one more try to write them failed as well; undefined
   * when it has them. A project closed without them loses them.
   */
  async unsaved(): Promise<string | undefined> {
    await this.project.saved()
    if (this.#saved.state === 'failed') {
      this.#saveDocument(true)
      await this.project.saved()
    }
    if (this.#saved.state !== 'failed') return undefined
    const { reason } = this.#saved
    const { dir } = this.project
    // One that cannot be told of, as on a disk that does not answer, may be there.
    if (!(await folderThere(dir).catch(() => true))) return `找不到文件夹「${basename(dir)}」，可能已删除或磁盘已断开`
    return reason === UNKNOWN ? '检查项目文件夹是否可以写入' : reason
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

  /** Does `then` once the project's file has the document as it is now. */
  #onDisk(then: () => void): void {
    void this.#lastWrite.then(then, () => this.#unwritten.add(then))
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
  execute({ command, args, baseRev, documentId, id, visit }: Request, principal: Principal | undefined): Outcome {
    // This project's revision would tell the sender of another nothing, or that what it sent earlier was not done there.
    if (documentId !== undefined && documentId !== this.documentId) return { ok: false, code: 'stale', message: '项目已切换', rev: -1 }
    const by = { ...(principal?.acting ?? { actor: actorOf(principal) }), ...this.stepAccount(accountOf(principal)) }
    const outcome = this.bus.execute({
      command,
      args,
      ...by,
      ...(baseRev === undefined ? {} : { baseRev }),
      ...(id === undefined ? {} : { id }),
      ...(visit === undefined ? {} : { turn: visitTurn(visit) }),
    })
    // A save sent again after a failed write changes nothing, so no broadcast has it written.
    if (command === 'film.save' && outcome.ok && this.#saved.state === 'failed') this.#saveDocument()
    return outcome
  }

  /** Redoes as `actor`, for the person `account`, what `history(actor, account)` names. */
  redo(actor: Actor, baseRev?: number, account?: string, grant?: string): Outcome {
    const travel = { actor, ...(baseRev === undefined ? {} : { baseRev }), ...(grant && { grant }) }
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

  /**
   * How many results the runs started in turn `by`, or by the actor `by`, have added to their pictures so far, free ones
   * included; with `node`, how many call `by` added to that picture.
   */
  generated(by: string, node?: string): number {
    return this.#generated.get(node === undefined ? by : runEntry(by, node)) ?? 0
  }

  /** The requests that cost money and have not come to their platform's final answer. */
  paidRequests(): PaidRequest[] {
    return this.#paid.all()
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
      const renamedCall = (call: StepCallRecord) => {
        const settings = this.#renamedSettings(call.kind, call.settings, current)
        return settings === call.settings ? call : { ...call, settings }
      }
      const outputs = Object.fromEntries(Object.entries(p.outputs).map(([step, o]) => [step, mapCalls(o, renamedCall)]))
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

  /**
   * Puts what the platforms have made in the ledger once more: what is kept beside the project may say that it was paid
   * for where the ledger does not, as the app ended while only the project's disk was full. Once the project is the one
   * open, as the pages are told of what is spent.
   */
  chargeAgain(): void {
    const charged = this.#chargedAlone()
    for (const entry of this.#kept.due()) this.#book(entry)
    for (const { id, origin, title, node, cost } of charged) this.#charge(origin, title, node, [cost], true, id)
  }

  /** The requests that were paid for and have no entry waiting: the ledger has theirs, unless it is one from before that. */
  #chargedAlone() {
    const due = new Set(this.#kept.due().map((entry) => entry.request))
    return this.#paid.all().flatMap((r) => (r.charged && r.cost && !due.has(r.id) ? [{ ...r, cost: r.cost }] : []))
  }

  /** Puts `entry` in the ledger, and keeps it beside the project until the ledger has it on disk. */
  #book(entry: Due): void {
    this.#kept.owe(entry)
    this.ledger.add(entry).then(() => this.#kept.booked(entry.request), this.#keepError)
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
   * `nodes` it uses (`upstreamFirst`). One with a job that was lost waits for that (`lostJob`) unless it is made `anew`,
   * and one of `waiting`, weighed at nothing as the wait for such a job, orders nothing when that is there no more.
   * `shown` is where the person was told the edit steps go, by node (`runSteps`), and `prices` what they were told each
   * picture costs, null for nothing, for those held to that as each is sent (`dearer`). Those of several that would
   * stop for their price stop together (`#stopTogether`). As its turn comes a picture is weighed again by `more`, when
   * given.
   */
  generate(
    asked: string[],
    origin?: RunOrigin,
    weighed = new Map<string, Estimate>(),
    jobs = new Map<string, Job | string>(),
    {
      waiting = new Set(),
      anew = false,
      shown = {},
      prices = {},
    }: {
      waiting?: ReadonlySet<string>
      anew?: boolean
      shown?: Record<string, ShownPlaces>
      prices?: Record<string, ShownPrice | null>
    } = {},
    more?: WeighMore,
  ): void {
    const account = origin?.account ?? OWNER
    const nodes = asked.filter((node) => {
      if (anew || this.runs.has(node)) return true
      const lost = this.lostJob(node, account)
      if (lost !== undefined) this.reconnect(account, lost)
      return lost === undefined && !waiting.has(node)
    })
    const press = nodes.length > 1 ? randomUUID() : undefined
    for (const node of nodes) {
      const job = jobs.get(node)
      const at = weighed.get(node) ?? NOTHING
      this.#weighed.set(node, { at, ...(job === undefined ? {} : { job }), shown: shown[node], price: prices[node], press, more })
    }
    try {
      this.runs.start(upstreamFirst(this.bus.document, nodes), 'generate', origin)
    } finally {
      for (const node of nodes) this.#weighed.delete(node)
    }
  }

  /**
   * Runs the edit steps of picture `node` that `how` asks for (`stepsToRun`), for `origin`; when that is none, there is
   * nothing to do. `weighed` is what the budget gate weighed them at, which their engine calls use up; what they cost
   * past it is weighed again. Whether a `free` run spends nothing is told by the steps as they are when it starts.
   * `shown` is where the person was told the steps go (`StepCheck.shown`), which the run holds to (`TaskCall.named`),
   * taking the place of a run that waits for an engine where it goes on at once elsewhere (`givesWay`).
   */
  runSteps(node: string, origin?: RunOrigin, weighed = NOTHING, how: StepsRun = {}, shown?: ShownPlaces, more?: WeighMore): void {
    const steps = this.#stepsOf(node, (links) => stepsToRun(links, how))
    if (!steps.length && readImage(this.bus.document.nodes[node])) return
    // The queue makes the run's job at once, which takes what it was weighed at and how far it goes from here.
    // What it takes of its last run was weighed at nothing, and yet its engine calls are for that too.
    const ordered = this.#ordered(node, steps, origin?.account)
    this.#weighed.set(node, { at: weighed, how, ordered, shown, more })
    try {
      this.runs.start([node], 'steps', origin, shown, how.until)
    } finally {
      this.#weighed.delete(node)
    }
  }

  /**
   * Whether `node` would run for `account` as it is now, or with `recipe` instead of its own, by the backend's own
   * check, with their keys, and by whether an engine can read the depth of its layout input when that is still to do.
   * Words it has none of yet refuse nothing here: they decide neither, so what it costs is told before they are typed,
   * and its run asks for them.
   */
  async check(node: string, account: string | undefined, recipe?: Recipe): Promise<JobCheck> {
    const own = this.job(node, account, blockerButWords)
    if (typeof own === 'string') return { ok: false, reason: own }
    // Another model takes other pictures of its settings.
    const other = recipe && { ...own, recipe, ...inputsOf(this.bus.document, node, recipe, this.#backends.offering(account)) }
    return this.#checkJob(forAccount(other ?? own, account))
  }

  async #checkJob(job: Job): Promise<JobCheck> {
    const checked = await this.#backends.check(job, (asset) => this.project.assetPath(asset))
    const photo = depthInput(job)
    if (!checked.ok || !photo || (await this.#depth.known(photo.asset))) return checked
    const { width, height } = job.recipe
    const { account } = job
    const depth = await this.#backends.checkTask({ ...this.#depthCall(), width, height, ...(account === undefined ? {} : { account }) })
    return depth.ok ? checked : depth
  }

  /**
   * As `check`, of a picture not added yet: `recipe` with the pictures its `inputs` show, those that have one, and those of
   * the settings it is to go by as one `of` a shot (`cardSettings`).
   */
  checkNew(
    recipe: Recipe,
    inputs: readonly Omit<Input, 'asset'>[],
    account: string | undefined,
    of: Pick<ImageParams, 'shotId' | 'cast' | 'castOut'> = {},
  ): Promise<JobCheck> {
    const doc = this.bus.document
    const shown = inputs.map((input) => ({ ...input, asset: shownAsset(doc, input.node) }))
    const settings = recipe.output === 'audio' ? [] : cardSettings(doc.nodes, of)
    const cast = castInputs(castAmong(settings, shown, recipe, this.#backends.offering(account)))
    const job = { node: '', recipe, inputs: [...shown.filter((i): i is Input => i.asset !== null), ...cast] }
    return this.#checkJob(forAccount(job, account))
  }

  /**
   * About what a run of `node` would cost now, for the budget to weigh: making it, by the backend's check times the
   * pictures it makes (with `recipe` in place of its own, for a picture about to be added with `node`'s inputs), and then
   * its edit steps that are on, which the new picture puts out of date (`generate`); its edit steps, the ones `how` asks
   * for, or for its run under way those it still has to make. Steps cost what `checkSteps` says, up to the first that
   * cannot run, where the run stops. For making it, only a priced model is checked, since a check can take seconds (an
   * engine still loading) and a free run cannot take the spend anywhere. Edit steps are always checked: a step may draw
   * on a priced model of its own, whatever the recipe's. A check that fails adds nothing: the run itself reports what
   * goes wrong. Checked as a run for `account` would be, its steps going where the person was `shown` they go
   * (`runSteps`). What a step paid for or ordered before costs nothing more (`#ordered`); a run under way that only waits
   * for a job costs what the job does, and one called off or over nothing more (`openCosts`). One that would stop now, as
   * the picture costs more than the `price` shown, costs that at most, should it have come down again by the time it is
   * sent; nothing where none was shown. A `held` one keeps to what the person was shown as they started it before `shown`
   * and `price`. It costs what is left of it, which is refused while the place it runs at
   * has yet to say its price; any other run under way costs what was noted of it at least (`#noted`), when a check fails
   * or while a plugin that starts cannot say. A call on a platform that tells no cost is named instead (`Unpriced`).
   */
  async estimate(
    node: string,
    kind: RunKind | 'held',
    account: string | undefined,
    recipe?: Recipe,
    how?: StepsRun,
    shown?: ShownPlaces,
    price?: ShownPrice | null,
    document?: ProjectDocument,
  ): Promise<Estimate> {
    if (!recipe && (this.#over.has(node) || this.runs.stopping(node))) return NOTHING
    // Read before the check is awaited, though that may tell: a plugin that stops meanwhile fails the check, and ends the
    // run after the gate read what was open.
    const noted = recipe || kind === 'held' ? NOTHING : this.#noted(node, kind)
    const starting = this.#backends.starting()
    const { untold, missed: _missed, asks: _asks, ...told } = await this.#told(node, kind, account, recipe, how, shown, price, document)
    if (!untold && !starting && !this.#backends.starting()) return told
    const { past } = beyond(told, noted)
    return { ...told, cost: sumCosts([...told.cost, ...past.cost]), unpriced: [...told.unpriced, ...past.unpriced] }
  }

  /**
   * What the run under way for `node` still costs by what it was weighed at, or by what the queue shows for one nobody
   * weighed, and what its request was noted to cost as it left, for a generation with what it has spent, as its estimate
   * is; but for the requests of its step that ended without an answer, which count as open (`openCosts`).
   */
  #noted(node: string, kind: RunKind): Estimate {
    const spent = this.#charged.get(node) ?? []
    const weighed = this.#held.get(node)?.weighed ?? this.#weighedAt.get(node) ?? NOTHING
    const run = this.runs.states().find((r) => r.node === node)
    const shown = run && run.state !== 'failed' && run.cost
    const { taken } = this.#bought.get(node) ?? {}
    const lost = this.#paid.all().filter((r) => taken?.has(r.id) && !r.charged && (r.status === 'lost' || r.status === 'unknown'))
    const cost = weighed.cost.length || !shown ? toCome(weighed, spent) : unpaid([shown], spent)
    const { past: left } = beyond(askedFor(lost), { cost, unpriced: weighed.unpriced })
    const { past } = beyond(left, this.#onOrder(node))
    return {
      cost: [...(kind === 'steps' ? [] : spent), ...left.cost, ...past.cost].filter((c) => c.amount > 0),
      unpriced: [...left.unpriced, ...past.unpriced],
    }
  }

  /**
   * What the request that the run under way for `node`, or its edit step `step`, waits for may cost until that is spent,
   * or that nobody knows it.
   */
  #onOrder(node: string, step?: string): Estimate {
    const waited = (r: PaidRequest) => r.node === node && !r.late && !r.charged && (r.status === 'sending' || r.status === 'sent')
    const ofStep = ({ of }: PaidRequest) => step === undefined || (of?.kind === 'step' && of.step === step)
    return askedFor(this.#paid.all().filter((r) => waited(r) && ofStep(r)))
  }

  /** `estimate` by what the places say now, and what they did not (`Told`). */
  async #told(
    node: string,
    kind: RunKind | 'held',
    account: string | undefined,
    recipe: Recipe | undefined,
    how: StepsRun | undefined,
    shown: ShownPlaces | undefined,
    price?: ShownPrice | null,
    document = this.bus.document,
  ): Promise<Told> {
    if (kind === 'steps') {
      // Read before the check is awaited, in one step with what the gate reads: each cost is in one place at any moment.
      const due = how ? undefined : this.#toMake.get(node)
      const steps = due ? [...due.keys()] : this.#stepsOf(node, (links) => stepsToRun(links, how), document)
      // The one under way has what it ordered to pay, though the person deleted it meanwhile.
      const making = this.#bought.get(node)?.step ?? []
      const left = new Map(steps.concat(making).map((step) => [step, this.#leftOf(node, step, account, document)]))
      return this.#stepsCost(node, account, shown, left, document)
    }
    const going = !recipe && this.runs.has(node)
    const kept = going && this.#kept.list().find((k) => k.job.node === node)
    // Every generation is kept from when it is queued but one that waits for a job (`#goOn`).
    if (going && !kept) return { ...this.#onOrder(node), untold: false }
    if (kind === 'held' && kept && this.#backends.starting()) {
      const place = this.#backends.platforms.platformOf(kept.job.recipe.model, account)
      if (place === undefined) throw new KernelError('unavailable', '引擎正在启动：稍后再继续')
    }
    const { named, told: said } = kind === 'held' && kept ? letGo(kept, price, shown) : { named: { shown }, told: price }
    const to = named?.shown
    if (kept && !kept.sent && kept.index >= kept.job.recipe.count)
      return this.#told(node, 'steps', account, undefined, how, to, undefined, document)
    // One under way is sent as it was queued, whatever its card says now.
    const job = kept ? kept.job : this.job(node, account, runBlocker, document)
    if (typeof job === 'string') return { ...NOTHING, untold: false }
    const { skip = 0 } = recipe ? {} : job
    const asked = forAccount({ ...job, recipe: recipe ?? job.recipe, skip }, account)
    const stops =
      said !== undefined &&
      this.#pricing.priced(asked) &&
      (await dearer(asked, said, (r) => this.#pricing.check({ ...asked, recipe: r })).catch(() => null))
    const {
      untold,
      missed,
      asks: making,
      ...made
    }: Making & Told = stops ? { cost: said?.cost ? [said.cost] : [], unpriced: [], untold: false } : await this.#makingCost(asked)
    // A picture about to be added has no steps of its own.
    if (recipe) return { ...made, untold }
    const on = this.#stepsOf(node, (links) => links.filter((l) => l.step.on), document)
    const {
      untold: more,
      missed: failed,
      asks: after,
      ...steps
    } = await this.#stepsCost(node, account, to, new Map(on.map((step) => [step, (plan) => plan])), document, true)
    const all = together([made, steps])
    return {
      ...all,
      cost: sumCosts(all.cost),
      generation: { making: made, steps },
      untold: untold || more,
      missed: missed || failed,
      asks: { ...making, steps: { ...after?.steps } },
    }
  }

  /** What making `job`'s pictures would cost now, or that nobody knows it, and where they would be made. */
  async #makingCost(job: Job): Promise<Making & Told> {
    const at = this.#backends.listed(job)
    const price = await estimate(job, this.#pricing)
    const cost = price?.cost
    const unknown = cost ? undefined : this.#backends.unpriced(job)
    // Each picture is a request of its own.
    const requests = job.recipe.count - (job.skip ?? 0)
    return {
      cost: cost ? [cost] : [],
      unpriced: unknown ? Array.from({ length: requests }, () => unknown) : [],
      ...byTheHour(at, requests, cost),
      ...(at ? { at, goes: [at.on] } : {}),
      untold: price !== null && !cost,
      missed: price === undefined,
      ...(price ? { asks: { price, steps: {} } } : {}),
    }
  }

  /** Waits until what a generation with `recipe` for `account` costs can be told; see Backends.priceable. */
  priceable(recipe: Recipe, account: string | undefined, signal: AbortSignal): Promise<void> {
    return this.#backends.priceable({ recipe, ...(account === undefined ? {} : { account }) }, signal)
  }

  /** The steps of picture `node` that `which` picks, by their ids. */
  #stepsOf(node: string, which: (links: Link[]) => Link[], document = this.bus.document): string[] {
    const p = readImage(document.nodes[node])
    return p ? which(stepChain(p)).map((l) => l.step.id) : []
  }

  /**
   * What is left as of now of what `step` of `node` is planned to cost, in a run for `account`: what it was charged and
   * lost is taken off that, or off what its engine calls came to where that is more, as they may be past its plan. What
   * it waits for at its platform is left in any case, as the calls of a run that was not weighed are not known.
   */
  #leftOf(node: string, step: string, account: string | undefined, document: ProjectDocument): (plan: Estimate) => Estimate {
    const bought = this.#bought.get(node)
    const { charged, calls } = bought?.step === step ? bought : { charged: [], calls: NOTHING }
    const paid = together([{ cost: charged, unpriced: [] }, this.#ordered(node, [step], account, bought?.taken, document)])
    const waits = this.#onOrder(node, step)
    return (plan) => {
      const { past: left } = beyond(paid, together([plan, beyond(plan, calls).past]))
      return together([left, beyond(left, waits).past])
    }
  }

  /**
   * What `steps` of `node` were charged for before in a run for `account`, or have at their platform, which the run takes
   * in place of ordering it again (`#payStep`), whether its price is known or not. Of the requests the run has `taken`,
   * what those cost that ended without an answer: they count as open (`openCosts`), and the step may go on without them.
   */
  #ordered(node: string, steps: string[], account = OWNER, taken?: ReadonlySet<string>, document = this.bus.document): Estimate {
    const before = this.#paid.all().filter((r) => {
      const { of, status } = r
      if (r.node !== node || ownerOf(r) !== account || of?.kind !== 'step' || !steps.includes(of.step) || !this.#asksStill(r, document))
        return false
      if (taken?.has(r.id)) return !r.charged && (status === 'lost' || status === 'unknown')
      return (status === 'made' && !this.#isUsed(r, document)) || status === 'lost'
    })
    return {
      cost: before.flatMap(({ status, made, cost }) => (status === 'made' ? made?.cost : cost) ?? []),
      unpriced: before.map(unpricedOf),
    }
  }

  /**
   * What is `left` of what `checkSteps` says each of these steps of picture `node` would cost for `account`, up to the
   * first that cannot run, or that stops as it costs more than was `shown`. Of the rest, such as one deleted under its
   * run, it takes what the check of the run under way said, and leaves the others untold; with `anew`, after a run that
   * makes the picture first.
   */
  async #stepsCost(
    node: string,
    account: string | undefined,
    shown: ShownPlaces | undefined,
    left: ReadonlyMap<string, (plan: Estimate) => Estimate>,
    document: ProjectDocument,
    anew?: true,
  ): Promise<Told> {
    // Most pictures have no steps, and a check of none still reads the picture.
    if (!left.size) return { ...NOTHING, untold: false }
    const plans = new Map(this.#toMake.get(node))
    const all = await this.checkSteps(node, account, { shown, anew }, document).catch(() => undefined)
    const checks = (all ?? []).filter((c) => left.has(c.id))
    const stop = checks.findIndex((c) => c.blocker)
    const may = stop < 0 ? checks : checks.slice(0, stop)
    for (const c of may) plans.set(c.id, planOf(c))
    const told = [...left].flatMap(([id, of]) => {
      const plan = plans.get(id)
      return plan ? [{ ...plan, ...of(plan) }] : []
    })
    const sum = together(told)
    // A step's failed check comes back as its blocker, so it is as worth making again as one that rejected; and so is one
    // whose plugin or engine still starts.
    const cause = checks[stop]?.cause
    const missed = !all || cause === 'fault' || cause === 'starting'
    return { ...sum, cost: sumCosts(sum.cost), untold: told.length < left.size, missed, asks: { steps: stepsShown(may) } }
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
    const asked = await this.#withDepth(job, (photo) => this.#depth.known(photo))
    const sent = await this.#backends.pipeline(asked, (asset) => this.project.assetPath(asset))
    return { ...sent, ...(blocker ? { blocker } : {}), inputs: job.inputs, steps: p?.steps.filter((s) => s.on) ?? [] }
  }

  /** Use the same blockers and partial results as pricing: a yes to a blocked, free draft cannot lift a paid refusal. */
  jobsForQuestion(document: ProjectDocument, account: string | undefined) {
    const offering = this.#backends.offering(account)
    return (node: string) => {
      const asked = this.#job(node, document, offering)
      if (typeof asked === 'string') return null
      const job = forAccount(asked, account)
      const on = this.#backends.listed(job)?.on
      const backend = 'backends' in offering && offering.backends.find((b) => b.id === on)
      const engine = backend && !backend.cloud ? (backend.name ?? backend.id) : undefined
      return { job, on, engine, controls: offersFor(offering, job.recipe.model).controls }
    }
  }

  /** What picture `node` would run as now for `account`, with the inputs that have a picture, as `pipeline` shows it. */
  runJob(node: string, account: string | undefined): Job {
    const doc = this.bus.document
    const p = readImage(doc.nodes[node])
    if (!p?.recipe) throw new Error(p ? '导入的图片没有生成流程' : '这不是图片')
    return forAccount(jobOf(doc, node, p.recipe, this.#backends.offering(account)), account)
  }

  /**
   * What each of picture `node`'s edit steps would do as they are now for `account`, in order, each from the output the
   * one before it would make: why it cannot run, the size it makes, what its engine calls cost and who runs them. What
   * the system said goes to a page, as a failed run's does (`Backends.shown`). With `tool`, the steps up to where it
   * works and then the step it would add, on, whether or not the document has it as a draft; none when the step it works
   * after is gone. With `shown`, as a run started by what a page showed would go (`runSteps`); with `anew`, as they would
   * after a run that makes the picture first (`pictureToCome`).
   */
  async checkSteps(
    node: string,
    account: string | undefined,
    { tool, shown: told, anew }: { tool?: Tool | undefined; shown?: ShownPlaces | undefined; anew?: true | undefined } = {},
    document = this.bus.document,
  ): Promise<StepCheck[]> {
    const p = readImage(document.nodes[node])
    if (!p) return []
    const base = currentResult(p)
    let steps = stepsOf(p)
    if (tool) {
      const before = tool.after === null ? 0 : steps.findIndex((s) => s.id === tool.after) + 1
      if (before === 0 && tool.after !== null) return []
      steps = [...steps.slice(0, before), { ...tool.step, on: true }]
    }
    // With another picture, what the steps have made is made again too.
    const made = new Map(
      (anew ? [] : stepChain(p)).flatMap(({ step, fresh, used }) => {
        const input = fresh && used ? stepInput(used) : null
        return input ? [[step.id, input] as const] : []
      }),
    )
    const checks = await this.#backends.steps.check({
      ...this.#stepJob(node, p, (anew && pictureToCome(p)) ?? (base ? stepInput(base) : null), steps, document),
      made,
      ...(account === undefined ? {} : { account }),
      ...(told ? { named: agreed(steps, { tasks: {}, shown: told }) } : {}),
    })
    const cut = this.#backends.shown ?? ((text: string) => text)
    return checks.map((check) => (check.detail === undefined ? check : { ...check, detail: cut(check.detail) }))
  }

  /**
   * A mask of the object at `points` in picture `asset`, as the engine task `segment` selects it, stored as a new asset:
   * white on black, gray, at the picture's size. Nothing is kept between calls: each click of a selection sends all its
   * points again, and a backend whose model encodes the picture once keeps that itself. The model may be a cloud one
   * that charges for each click, so the task is handed to `pay`, which puts it through the budget gate. It runs for
   * `account` (`Call.account`), the one who clicked, with their keys. With no points the engine only looks at the
   * picture (`#lookAt`), and there is no mask. `place` is what the person chose for it at the prices it listed then;
   * once it asks more, it is not sent, and the answer says what it asks now. Else the app picks what is free.
   */
  async selectObject(
    asset: string,
    points: readonly ObjectPoint[],
    pay: (spend: Spend) => Promise<unknown>,
    account: Account | undefined,
    place?: Listed,
    origin?: RunOrigin,
  ): Promise<string | null | Dearer> {
    const path = this.project.assetPath(asset)
    if (!path) throw new KernelError('not-found', `no asset ${asset}`)
    const { width, height } = await pictureSize(path)
    // No picture's recipe: the model that selects is the one the app picks for the task.
    const recipe = this.#backends.newRecipe()
    const call: TaskCall = {
      task: 'segment',
      recipe,
      named: {},
      ...place,
      media: [path],
      // The page points in shares of what it shows; the task takes the picture's pixels.
      params: { points: points.map((p) => ({ x: p.x * width, y: p.y * height, include: p.include })) },
      width,
      height,
      ...(account === undefined ? {} : { account: account.id, accountName: account.name }),
    }
    const dir = await mkdtemp(join(tmpdir(), 'picreation-segment-'))
    const title = '选择物体'
    const by = origin ?? (account && { actor: 'user' as const, account: account.id, accountName: account.name })
    const about = { title, ...(by && { origin: by }) }
    const { signal } = this.#ending
    try {
      if (!points.length) {
        await this.#lookAt(call, dir)
        return null
      }
      let made: Made | undefined
      let checked: CallCheck | undefined
      await pay({
        kind: 'spend',
        title,
        // Only a place the person chose may cost anything.
        ...(place ? { priceable: (signal) => this.#backends.priceable(call, signal) } : {}),
        estimate: async () => {
          const told = await this.#backends.checkTask(call)
          // One that asks more than the person agreed to is refused as it is sent, which spends nothing.
          checked = told.dearer ? undefined : told
          return checked?.ok && checked.cost ? [checked.cost] : []
        },
        unpriced: () => checked?.unpriced ?? [],
        spend: async () => {
          const work = this.#backends.task(call, dir, signal, async (to, request, price) => {
            const followed = this.#paid.follow(about, to, request, signal, undefined, price)
            return {
              ...followed,
              // A mask is of no use to anything later, so nothing is kept but what it cost, which the gate writes down.
              finished: async (mask) => {
                this.#paid.release(followed.id)
                return mask
              },
            }
          })
          this.#alongside(work)
          made = await work
          // A priced model that does not say what it charged is put down at its estimate. One not weighed is not checked
          // for a price here either, as a check can take seconds and a click must not wait for it.
          return made.cost ? [made.cost] : checked?.ok && checked.cost ? undefined : []
        },
      })
      const mask = made?.outputs.find((o) => o.kind === 'image')
      if (!mask) throw new Error('引擎没有返回物体蒙版')
      return await this.project.putAsset(await grayMask(mask.file, width, height))
    } catch (error) {
      if (!place || !(error instanceof RunFailure) || !error.retry) throw error
      const { cost } = error.retry
      return { why: error.message, ...(cost && { cost }) }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /**
   * Has the engine `call` selects with look at its picture before the first click, which then waits for the mask alone.
   * Nobody clicked, so only an engine of this machine that charges nothing is asked. A new look ends the person's one
   * before it: the picture they looked at last is the one about to be clicked.
   */
  async #lookAt(call: TaskCall, dir: string): Promise<void> {
    this.#looking.get(call.account)?.abort()
    const look = new AbortController()
    this.#looking.set(call.account, look)
    const { signal } = look
    const { ok, cost, here } = await this.#backends.checkTask(call)
    if (!ok || cost?.amount || here === undefined || signal.aborted) return
    // An engine may refuse to look, and whatever else is wrong with it the click will say.
    await this.#backends.task({ ...call, ...here }, dir, signal).catch(() => undefined)
  }

  /**
   * The depth map of the project's picture `asset`, gray, the nearest white, as an asset of its own: what a layout input
   * that is a photo is followed by. An engine reads it the first time it is asked for, and it is kept (`DepthMaps`). It
   * runs for `account`, the one who asked.
   */
  async depthMap(asset: string, account: Account | undefined): Promise<string> {
    const path = this.project.assetPath(asset)
    if (!path || !isPictureAsset(asset)) throw new KernelError('not-found', `no picture ${asset}`)
    return this.#depth.of(asset, async (signal) => {
      const { width, height } = await pictureSize(path)
      const by = account === undefined ? {} : { account: account.id, accountName: account.name }
      const dir = await mkdtemp(join(tmpdir(), 'picreation-depth-'))
      try {
        const made = await this.#backends.task({ ...this.#depthCall(), media: [path], width, height, ...by }, dir, signal)
        const map = made.outputs.find((o) => o.kind === 'image')
        if (!map) throw new Error('引擎没有返回深度图')
        return await this.project.putAsset(await grayMask(map.file, width, height))
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }

  /** The call that reads a picture's depth: no picture's recipe, and free, as nobody is asked what it may cost. */
  #depthCall(): Pick<TaskCall, 'task' | 'recipe' | 'free'> {
    return { task: 'depth', recipe: this.#backends.newRecipe(), free: true }
  }

  /** `job` as it is sent: following the depth of its layout input, where it reads that, by the map `map` finds of it. */
  async #withDepth(job: Job, map: (photo: string) => Promise<string | undefined>): Promise<Job> {
    const photo = depthInput(job)
    const asset = photo && (await map(photo.asset))
    return asset ? { ...job, inputs: job.inputs.map((i) => (i === photo ? { ...i, asset } : i)) } : job
  }

  /**
   * What the run under way for `node` has put down in the ledger so far, per currency: the part of its estimate that is
   * spent already.
   */
  charged(node: string): Cost[] {
    return sumCosts(this.#charged.get(node) ?? [])
  }

  /**
   * What the requests may still cost that are open at their platforms and no run under way waits for, each with who sent
   * it: as good as spent until the platform gives its final answer or the person takes the request off the list. What one
   * whose result is still to be fetched cost is in the ledger, as it was made. One without a `cost` has a price nobody
   * knows. What a run under way was sent is in its estimate, until it is called off or ends without its answer.
   */
  openCosts(): { origin?: RunOrigin; cost?: Cost }[] {
    return this.#paid.all().flatMap(({ status, late, origin, cost, charged }) => {
      const beside = late && status === 'sent'
      const open = !charged && (beside || ['cancelling', 'unknown', 'lost', 'stopped'].includes(status))
      return open ? [{ ...(cost ? { cost } : {}), ...(origin ? { origin } : {}) }] : []
    })
  }

  /**
   * Waits for every save asked for so far, e.g. before the app quits or another project opens; one that failed is tried
   * again, that of the list of runs too, as nothing may have changed in it since there was room.
   */
  async flush(): Promise<void> {
    if (this.#saved.state === 'failed') this.#saveDocument()
    // Written first, as what is kept until then (`#onDisk`) is let go of only after.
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
          ...(r.of && !this.#placeFor(r) ? { homeless: true as const } : {}),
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

  /** Whether what `request` makes still has a place: its picture, and for one of an edit step the step. */
  #placeFor({ of, node }: PaidRequest, document = this.bus.document): boolean {
    const p = node === undefined ? null : readImage(document.nodes[node])
    return !!p && !!of && (of.kind === 'generate' || p.steps.some((s) => s.id === of.step))
  }

  /** Whether a run can wait for the job of `request` again, which nothing waits for, and take what it made. */
  #reconnects(request: PaidRequest, document = this.bus.document): boolean {
    const { of, status, state } = request
    if (status !== 'lost' || state === undefined) return false
    return of?.kind === 'step' ? this.#asksStill(request, document) : this.#placeFor(request, document)
  }

  /** Whether the picture `request` was sent for is made from something else by now, its words, settings or inputs. */
  #outdated({ of, node = '' }: PaidRequest): boolean {
    if (of?.kind !== 'generate' || !readImage(this.bus.document.nodes[node])?.recipe) return false
    return !equal(madeFrom(of.job.recipe, of.job.inputs, of.job.cast), madeNow(this.bus.document, node))
  }

  /**
   * Whether what `request` of an edit step made is among the step's results, which were stored after it came. It is kept
   * until they are on disk, and the step can run once more meanwhile, for others.
   */
  #isUsed({ at, of, node = '' }: PaidRequest, document = this.bus.document): boolean {
    const outputs = readImage(document.nodes[node])?.outputs
    return of?.kind === 'step' && resultsOf(outputs?.[of.step]).some((r) => (r.made.at ?? 0) >= at)
  }

  /**
   * Whether the edit step `request` was sent for would run next, reading and drawing with what it did then (`StepFrom`).
   * One that is current by now would too: it may have been run for more results, and what the request makes is one.
   */
  #asksStill({ of, node, request }: PaidRequest, document = this.bus.document): boolean {
    const p = node === undefined ? null : readImage(document.nodes[node])
    if (node === undefined || !p || of?.kind !== 'step') return false
    const { input, call, recipe } = of.from
    const link = this.#nextAs(p, of.step, input, call)
    if (!link) return false
    const current: CurrentIds = (kind, id) => this.#backends.current(kind, id)
    if (!recipe || !p.recipe) return !recipe && !p.recipe
    const now = runRecipe(document, node, p.recipe)
    const [before, after] = [renamedRecipe({ ...now, ...recipe }, current), renamedRecipe(now, current)]
    if (!request) return equal(before, after)
    const { kind } = link.step
    const model = current('model', request.model) ?? request.model
    const settings = this.#renamedSettings(kind, link.step.settings, current)
    const fields = Object.entries(this.#backends.steps.contribution(kind)?.settings ?? {})
    const own = fields.some(([key, field]) => field.type === 'model' && settings[key] === model)
    return drawsAlike({ ...request, model }, before, after, own)
  }

  /** Step `id` of picture `p`, when it would be the next to run, current or not, and would read `input` with call `call`. */
  #nextAs(p: ImageParams, id: string, input: string, call: StepCallRecord): Link | undefined {
    const link = stepsToRun(stepChain(p), { until: id, again: true })[0]
    const current: CurrentIds = (kind, model) => this.#backends.current(kind, model)
    const named = ({ kind, settings, version }: StepCallRecord) => [kind, version, this.#renamedSettings(kind, settings, current)]
    return link?.step.id === id && link.input === input && equal(named(callOf(link.step)), named(call)) ? link : undefined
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
    const problem = this.#goOn(request)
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
        if (this.#closed || this.#paid.find(id) !== request) return status
        if (status === 'failed') this.#paid.keep({ ...request, status: 'failed', at: Date.now() })
        if (status === 'completed' && (request.status === 'stopped' || this.#goOn(request))) this.#take(request)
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
    this.#end()
    return this.#paid.hold()
  }

  /**
   * Goes on with the jobs whose plugin is there again, after it stopped under their runs, and with those of an app that
   * did not keep where they went. Called once the project is the one open, too, which an edit step reads its files from.
   */
  pluginsChanged(): void {
    this.#pluginNews++
    this.#placeHeld()
    this.#goOnWhereBack()
  }

  #goOnWhereBack(): void {
    for (const request of this.#paid.all()) {
      const { to, of, status, gone, node } = request
      if (to) {
        if (status !== 'lost' || !gone || !this.#backends.platforms.holds(to)) continue
        const steps = node === undefined ? undefined : readImage(this.bus.document.nodes[node])?.steps
        const step = of?.kind === 'step' ? steps?.find((s) => s.id === of.step) : undefined
        if (!step || this.#backends.running(step.kind)) this.#goOn(request)
        continue
      }
      if (of?.kind !== 'generate') continue
      const known = this.#backends.platforms.platformOf(of.job.recipe.model, request.origin?.account)
      if (known === null) this.#paid.release(request.id)
      else if (known) this.#fetch({ ...request, to: known, status: 'cancelling' }, AbortSignal.abort(new Error('cancelled')))
    }
    // Which of them can be asked about now is what changed.
    if (this.#paid.all().length) this.#paid.told()
    this.#priceHeld()
  }

  /**
   * Queues a run that waits for the job of `request` and takes what it made; or answers why it cannot. A picture's goes
   * to its card, and an edit step's to the step, whose other requests are not made. The edit steps after it run as far as
   * they are free.
   */
  #goOn(request: PaidRequest): string | undefined {
    const { id, node, of, to, origin } = request
    const p = node === undefined ? null : readImage(this.bus.document.nodes[node])
    if (!to || !of || !p || node === undefined) return '原来的卡片已删除：到平台查看'
    if (this.runs.has(node)) return BUSY
    if (of.kind === 'step' && !this.#asksStill(request)) return '这个编辑步骤已更改或删除：到平台查看'
    const { gone: _, late: __, ...rest } = request
    // What came after this request is still to make, unless the picture was run or changed since.
    const ended = this.runs.failures().some((run) => run.node === node && run.request === id)
    this.#paid.keep({ ...rest, status: 'sent', at: Date.now() })
    if (of.kind === 'generate') {
      const { recipe, inputs, cast } = of.job
      const lane = laneAt({ plugin: to.plugin, cloud: true })
      this.runs.add(node, (...run) => this.#collect(rest, of, ended, ...run), lane, origin, madeFrom(recipe, inputs, cast))
      return undefined
    }
    const { recipe } = this.#stepJob(node, p, null, [])
    const shown = { [of.step]: { places: sentTo(request, recipe), cost: [] } }
    this.#weighed.set(node, { at: NOTHING, how: { until: of.step, again: true }, collects: true, shown })
    try {
      this.runs.start([node], 'steps', origin, undefined, of.step)
    } finally {
      this.#weighed.delete(node)
    }
    // A step that cannot run now ends its run before it asks for anything.
    if (!this.runs.has(node)) this.#paid.unfollowed(id)
    return undefined
  }

  /**
   * Waits for the job of `request`, of generation `of`, and shows what it made on its picture, then runs its free edit
   * steps. It ends saying what of the run that `ended` on the job was not ordered, which the next one makes.
   */
  async #collect(
    request: PaidRequest,
    of: PaidRequest['of'] & { kind: 'generate' },
    ended: boolean,
    signal: AbortSignal,
    progress: Parameters<Run>[1],
    preview: Parameters<Run>[2],
    aside: Aside,
  ): Promise<void> {
    const { node } = of.job
    try {
      await this.#fetched(request, signal, progress, preview)
    } catch (error) {
      // It may have ended before the platform was asked, as with no room for the files it brings.
      throw this.#paid.unfollowed(request.id, error)
    } finally {
      this.#paid.unfollowed(request.id)
    }
    if (signal.aborted) return
    await this.#runFree(node, request.origin, signal, progress, aside)
    const { count } = of.job.recipe
    const made = of.index + 1
    // Going on by itself would spend what nobody weighed.
    if (!ended || made >= count) return
    const rest = made + 1 === count ? count : `${made + 1} 到 ${count}`
    const unit = unitOf(of.job)
    throw new RunFailure(`已生成 ${made} ${unit}，第 ${rest} ${unit}未生成`, { partial: { made, of: count }, interrupted: true })
  }

  /**
   * Takes what the finished job of `request` made beside the queue, for the person to find. With its card or its step
   * deleted it stays at the platform, as an undo brings those back; the mask of a selection is of no use any more.
   */
  #take(request: PaidRequest): void {
    if (this.#placeFor(request)) this.#fetch(request, this.#ending.signal)
    else if (!request.of) this.#paid.expire(request)
  }

  /** As `#fetched`, beside the queue. */
  #fetch(asked: PaidRequest, signal: AbortSignal): void {
    const request = { ...asked, late: true as const }
    this.#paid.keep(request)
    this.#alongside(
      this.#fetched(request, signal)
        .catch(() => undefined)
        .then(() => this.#paid.unfollowed(request.id)),
    )
  }

  /**
   * Waits for the job of `request` and puts what it made where it belongs: a generation's on its picture, which shows it
   * unless it is `late`, made after the person had called it off; an edit step's aside, for the step to use as it runs
   * again. Cancelled, the job is called off at its platform.
   */
  async #fetched(
    request: PaidRequest,
    signal: AbortSignal,
    progress: Parameters<Run>[1] = () => undefined,
    preview: Parameters<Run>[2] = () => undefined,
  ): Promise<void> {
    const { node = '', of, to, origin, title, late = false } = request
    if (!to) return
    const account = originAccount(origin)
    const since = performance.now()
    let call: Followed | undefined
    // The platform is asked for the job alone, so of what an edit step sent only its account matters.
    const job = of?.kind === 'generate' ? of.job : { node, recipe: { ...this.#backends.newRecipe(), count: 1 }, inputs: [] }
    const index = of?.kind === 'generate' ? of.index : 0
    const { request: sent } = request
    await this.#runner.generate(forAccount({ ...job, recipe: { ...job.recipe, count: index + 1 } }, origin?.account), {
      signal,
      progress,
      preview,
      from: { index, sent: { to, ...(sent ? { request: sent } : {}) } },
      ...(account ? { account } : {}),
      submitted: () => undefined,
      paid: (_index, at) => (call = this.#paid.follow(request, at, undefined, signal, request)),
      made: async (_index, made) => {
        const followed = call
        // The project closed meanwhile takes nothing more: the job is fetched again once it is open. Nor does a card or a
        // step deleted meanwhile, until an undo brings it back.
        if (!followed || this.#closed) return
        const owed = followed.owed(made)
        this.#charge(origin, title, job.node, owed.cost, late, owed.entry)
        if (!this.#placeFor(request)) return
        if (of?.kind === 'step') {
          await this.#buy(followed, made, request, late || signal.aborted)
          return
        }
        const results = await this.#storePaid(followed, forAccount(job, origin?.account), made, since)
        if (this.#closed || !this.#placeFor(request)) return
        const unseen = late || signal.aborted
        this.#finish({ node: job.node, results, shown: unseen ? 0 : results.length }, origin, { paid: followed.stored(unseen) })
      },
    })
  }

  /**
   * Calls off the job a run of `node` taken out of the queue was to collect, which runs at its platform all the while.
   * What the run's earlier requests made was paid for, so its picture gets it.
   */
  #callOff(node: string): void {
    const kept = this.#kept.list().find((entry) => entry.job.node === node)
    if (kept?.results.length) this.finishGeneration(kept)
    const cancelled = AbortSignal.abort(new Error('cancelled'))
    const sent = this.#paid.all().filter((r) => r.node === node && r.status === 'sent')
    for (const request of sent) this.#fetch({ ...request, status: 'cancelling', at: Date.now() }, cancelled)
    if (!sent.length && kept) this.#callOffOld(kept)
  }

  /** Calls off the job an app that kept it only as the `state` of its run left at a platform, if `kept` has one. */
  #callOffOld(kept: KeptRun): void {
    const before = this.#adopted(kept)
    if (before?.to) this.#fetch(before, AbortSignal.abort(new Error('cancelled')))
    else if (before) this.#paid.keep(before)
  }

  /**
   * What an app that kept a platform's job only as the `state` of its run (`KeptRun.state`) would have kept of it now,
   * called off; none for a job on a machine. Until its plugin has started, where it went is not known.
   */
  #adopted(
    { job, index, state, origin }: KeptRun,
    to = this.#backends.platforms.platformOf(job.recipe.model, origin?.account),
  ): PaidRequest | undefined {
    if (state === undefined) return undefined
    // The form the app's own platforms keep a job in; a machine's and an engine's are others.
    const platform = typeof state === 'object' && state !== null && 'operation' in state
    if (to === null || (!to && !platform)) return undefined
    return {
      ...this.#sending(job, index, origin),
      id: randomUUID(),
      at: Date.now(),
      status: to ? 'cancelling' : 'stopped',
      state,
      ...(to ? { to } : {}),
    }
  }

  /** What request `index` of generation `job` is kept as being for. */
  #sending(job: Job, index: number, origin: RunOrigin | undefined): About {
    return { title: '生成', node: job.node, of: { kind: 'generate', job, index }, ...(origin ? { origin } : {}) }
  }

  /** The paid request `kept` is waiting for, if a platform has it. */
  #sentOf({ job, index, sent }: KeptRun): PaidRequest | undefined {
    return this.#paid
      .all()
      .find((r) => sent && r.status === 'sent' && r.node === job.node && r.of?.kind === 'generate' && r.of.index === index)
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

  /**
   * Queues the runs kept from before, to finish what they started, and lists the failures kept from before again. A
   * request a platform has is waited for, as it was paid for already; so is one of an edit step, whose run is not kept.
   * One that may have been sent, which nothing can find again, is not sent again, as a platform may charge for it twice:
   * its run keeps the pictures it made, which were charged as they came, and shows as interrupted, for the person to run
   * again, unless it had made them all. A run that had not started is held (`RunState.paused`) until the person lets it
   * go (`continueRuns`): the app may have been closed to stop it, and on a platform it would spend as the project opens.
   * So is the rest of one that has a request to fetch, once that has come (`#generate`).
   */
  resume(): void {
    // Read first: each change to the runs below keeps the failures the queue has, which are none yet.
    const failures = this.#kept.failures()
    this.#resuming = true
    try {
      for (const made of this.#kept.finished()) this.#putBack(made)
      this.#requeue()
    } finally {
      this.#resuming = false
    }
    for (const failed of failures) if (this.bus.document.nodes[failed.node]) this.runs.restore(failed)
    for (const request of this.#paid.all()) {
      const { id, node, status, of, late } = request
      if (status === 'made' && (!this.#placeFor(request) || (this.#isUsed(request) && !late))) this.#paid.release(id)
      // An edit step's run is not kept, so its card says what became of one the app was stopped on as it left.
      if (this.#kept.wasCut(id) && node !== undefined && of?.kind === 'step' && this.#asksStill(request)) {
        const { input, call } = of.from
        const step = { id: of.step, input, call }
        this.runs.restore({ node, kind: 'steps', message: INTERRUPTED_PAID, step, until: of.step, interrupted: true, request: id })
      }
      // Its run was not kept, so it goes on as one whose plugin was gone, once that is there.
      if (status === 'sent' && !(node !== undefined && this.runs.has(node))) this.#paid.keep({ ...request, status: 'lost', gone: true })
    }
  }

  /** Has the card of `made`, kept from before, show it if the project was not written with it. */
  #putBack(made: Finished): void {
    if (lacks(this.bus.document, made)) this.#addResults(made.node, made.results, undefined, made.shown)
    this.#onDisk(() => void this.#kept.written(made).catch(this.#keepError))
  }

  /** Queues each run kept from before, or lists it as interrupted, as `resume` says. */
  #requeue(): void {
    for (const kept of this.#kept.list()) {
      if (kept.sent && kept.state === undefined && !this.#sentOf(kept)) {
        const { node } = kept.job
        if (kept.results.length) this.finishGeneration(kept)
        this.#kept.forget((n) => n !== node).catch(this.#keepError)
        // Every request was made, so its picture is whole: what was cut off came after, its edit steps, which stay out of
        // date for the card's generate button to run. Making the picture again would spend its time and money twice.
        if (kept.index >= kept.job.recipe.count) continue
        // Listed until the picture runs again, whatever changed since: it tells what became of the run that was sent.
        const cut = this.#paid
          .all()
          .findLast((r) => r.status === 'unknown' && r.node === node && r.of?.kind === 'generate' && r.of.index === kept.index)
        // A plugin that says nothing of its requests leaves none, but the person was told a price for this one.
        const message = cut || kept.told ? INTERRUPTED_PAID : INTERRUPTED
        if (this.bus.document.nodes[node])
          this.runs.restore({
            node,
            kind: 'generate',
            message,
            interrupted: true,
            ...(cut ? { request: cut.id } : {}),
            ...(kept.index ? { partial: { made: kept.index, of: kept.job.recipe.count } } : {}),
          })
        continue
      }
      if (!kept.sent) {
        // Its card shows what it made before the person decides about the others.
        this.#hold(kept.results.length && this.finishGeneration(kept) ? restOf(kept) : kept)
        continue
      }
      // What it made before the restart was charged as it was stored.
      this.#charged.set(
        kept.job.node,
        kept.results.flatMap((r) => r.made?.cost ?? []),
      )
      const run = this.#generate(kept)
      const { node, recipe, inputs, cast } = kept.job
      // It runs the recipe it was queued with, whose model may not be its picture's now.
      this.runs.add(
        node,
        run,
        this.#generationLane(node, recipe.model, kept.origin, kept.named?.shown),
        kept.origin,
        madeFrom(recipe, inputs, cast),
      )
      this.#price(kept, run)
    }
  }

  /**
   * Holds `kept`, a run that makes pictures or only runs the edit steps of those made, until the person lets it go; with
   * `after`, the run under way it is the rest of, once that has ended. One with nothing left to do is let go of.
   */
  #hold(kept: KeptRun, after?: Run): void {
    const { job, index, origin } = kept
    const { node, recipe, inputs, cast } = job
    const making = index < recipe.count
    const chain = this.#chainToRun(node)
    if (!making && (typeof chain === 'string' || !chain.steps.length)) {
      this.#kept.forget((n) => n !== node).catch(this.#keepError)
      return
    }
    if (!this.#kept.list().includes(kept)) this.#keep(kept)
    this.#charged.set(
      node,
      kept.results.flatMap((r) => r.made?.cost ?? []),
    )
    const run = this.#generate(kept)
    const held: Held = { kind: making ? 'generate' : 'steps', ...(making && index ? { partial: { made: index, of: recipe.count } } : {}) }
    if (after) this.runs.leave(after, run, held)
    else this.runs.add(node, run, this.#backends.laneOf(recipe.model, origin?.account), origin, madeFrom(recipe, inputs, cast), held)
    this.#held.set(node, { run })
    const spent = spentOn(kept.results)
    if (spent) this.runs.spent(run, spent)
    this.#priceHeld()
  }

  /**
   * Puts about what is left of each held run costs beside it, again as plugins start, until every place it goes to has
   * said its price.
   */
  #priceHeld(): void {
    const wait = this.#backends.starting() ? undefined : PRICE_AGAIN_MS
    for (const [node, held] of this.#held) if (!held.priced && !held.weighed) void this.#askOf(node, held.run, wait)
  }

  /**
   * Puts beside held `run` of `node` about what is left of it costs, as its 继续 says, and what of that the press carries
   * (`RunState.asks`): not what the run is held to already, nor what that one price leaves out, as it is money of another
   * currency. While a check cannot be made it asks again after `wait`, until the person lets the run go; with none, as
   * while the backends start, one that has started asks again (`#priceHeld`). Meanwhile a run held to what it was started at,
   * which its 继续 lets spend that, says what is known and that the rest is not; any other says no price, as its press
   * would be a yes to that one.
   */
  async #askOf(node: string, run: Run, wait?: number): Promise<void> {
    const told = await this.#told(node, 'held', this.runs.origin(node)?.account, undefined, undefined, undefined).catch(() => undefined)
    const held = this.#held.get(node)
    const kept = this.#kept.list().find((k) => k.job.node === node)
    // One asked before the answer that settled it knows no more than that.
    if (this.#closed || held?.run !== run || held.priced || !kept) return
    const missed = !told || !!told.missed
    if (wait !== undefined && !held.weighed) {
      held.priced = !missed
      clearTimeout(held.again)
      if (missed) held.again = setTimeout(() => void this.#askOf(node, run, Math.min(wait * 2, PRICE_AGAIN_MAX_MS)), wait).unref()
    }
    const places = Object.values(kept.named?.shown ?? {})
    const pays = !!kept.told || places.some((s) => s.cost.length || Object.values(s.places).some((place) => place?.paid))
    if (!told || (!pays && (missed || wait === undefined))) return
    const { untold: _untold, missed: _missed, asks, ...costs } = told
    held.said = costs
    const [cost] = costs.cost
    const unpriced = missed || costs.unpriced.length > 0
    const isSaid = (c: Cost | undefined) => (c ? c.currency === cost?.currency : unpriced)
    const price = kept.told === undefined && asks?.price && isSaid(asks.price.cost) ? asks.price : undefined
    const steps = kept.named?.shown ? [] : Object.entries(asks?.steps ?? {}).filter(([, step]) => step.cost.every(isSaid))
    const carried = price || steps.length ? { ...(price && { price }), steps: Object.fromEntries(steps) } : undefined
    this.runs.estimated(run, cost, { unpriced: unpriced || costs.cost.length > 1, asks: carried })
  }

  /**
   * Lets the held runs of `nodes` go (`resume`), each `weighed` as the budget gate did and again by `more` as it is sent,
   * those `account` started: on a server, a held run of someone else's would spend their money, so it stays held for them.
   * What the press said each costs, its steps in `shown` and its pictures in `prices`, holds one that nothing did (`letGo`).
   * One the gate did not weigh, as a person with no budget pressed, goes on at what its 继续 said: they said yes to that,
   * so what an agent's run costs of it is no reason to ask them again.
   */
  continueRuns(
    nodes: readonly string[],
    account: string | undefined,
    weighed?: Map<string, Estimate>,
    more?: WeighMore,
    { shown = {}, prices = {} }: { shown?: Record<string, ShownPlaces>; prices?: Record<string, ShownPrice | null> } = {},
  ): void {
    const own = nodes.filter((node) => !this.#accountNeeded || this.runs.origin(node)?.account === account)
    for (const node of own) {
      const held = this.#held.get(node)
      if (!held || held.weighed) continue
      const at = weighed?.get(node) ?? NOTHING
      this.#held.set(node, { ...held, weighed: at === NOTHING ? (held.said ?? NOTHING) : at, more })
      const kept = this.#kept.list().find((k) => k.job.node === node)
      if (kept) this.#keep(letGo(kept, prices[node], shown[node]))
    }
    this.runs.unpause(own, (node) => {
      const kept = this.#kept.list().find((k) => k.job.node === node)
      return kept && this.#generationLane(node, kept.job.recipe.model, kept.origin, kept.named?.shown)
    })
  }

  /**
   * Names where each held run makes its picture, which nothing knew as it was held before its plugin started. It holds
   * no place in any lane, so the one its edit steps may need is told only once it is let go. A model no plugin offers
   * now, as one that stopped, says nothing of where it runs.
   */
  #placeHeld(): void {
    this.runs.place((node) => {
      const kept = this.#kept.list().find((k) => k.job.node === node)
      const lane = kept && this.#backends.laneOf(kept.job.recipe.model, kept.origin?.account)
      return lane?.id === LOCAL_LANE.id ? undefined : lane
    })
  }

  /**
   * The runs that quitting ends for good: how many of those under way nothing picks up as the app starts again, and
   * whether a platform may charge for one. A request a platform, a machine or an engine has a job for is waited for
   * again; one that answers with the picture itself comes only to the app that asked. What has not started is held.
   * One for a platform whose plugin says nothing of its requests may be charged for as well.
   */
  endedByQuitting(): { runs: number; billed: boolean } {
    let [runs, billed] = [0, false]
    for (const run of this.runs.states()) {
      if (run.state !== 'running' || run.asking || run.stopping) continue
      const requests = this.#paid.all().filter((r) => r.node === run.node)
      const leaving = requests.some((r) => r.status === 'sending')
      const kept = this.#kept.list().find((k) => k.job.node === run.node)
      const making = kept && kept.index < kept.job.recipe.count ? kept : undefined
      if (!leaving && (requests.some((r) => r.status === 'sent') || making?.state !== undefined)) continue
      runs++
      billed ||=
        leaving || (making && this.#backends.laneOf(making.job.recipe.model, making.origin?.account).id.startsWith('cloud:')) === true
    }
    return { runs, billed }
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
    this.#end()
    this.#paid.end()
    this.#ending.abort(unwatched)
    for (const run of this.runs.states()) if (run.state !== 'failed') this.runs.cancel(run.node, unwatched)
    await Promise.all([this.runs.settled(), this.films.close(), this.#depth.close(), ...this.#beside])
    this.#keepForNext(quitting)
    await this.flush()
  }

  /** Of the runs kept, lets go of those on an engine or a machine that were under way, unless the app is `quitting`. */
  #keepForNext(quitting: boolean): void {
    const over = new Set<string>()
    for (const kept of this.#kept.list()) {
      const { job, index, sent, origin } = kept
      const open = this.#paid.all().some((r) => r.node === job.node && r.of?.kind === 'generate' && r.of.index === index)
      if (!sent || open || index >= job.recipe.count) continue
      const { sent: _, ...unsent } = kept
      // With nothing kept of the request it is on, that never left for its platform, so the run is held as one not started.
      if (this.#generationLane(job.node, job.recipe.model, origin).id.startsWith('cloud:')) this.#kept.set(unsent).catch(this.#keepError)
      else if (!quitting) over.add(job.node)
    }
    this.#kept.forget((node) => !over.has(node)).catch(this.#keepError)
  }

  /** Stops telling the pages anything and saving the document. */
  #end(): void {
    this.#closed = true
    this.#unsubscribe()
  }

  /**
   * The lane a generation of `node` with `model` waits in: where `model` runs, and its edit steps that are on, which the
   * generation goes on to (`#generate`), run there too (`#stepsLane`); a run that would use two places waits for the
   * kernel's machine's GPU.
   */
  #generationLane(node: string, model: string, origin: RunOrigin | undefined, shown?: ShownPlaces): Lane {
    const lane = this.#backends.laneOf(model, origin?.account)
    const steps = readImage(this.bus.document.nodes[node])?.steps.filter((s) => s.on) ?? []
    return steps.length === 0 || this.#stepsLane(steps, origin?.account, shown).id === lane.id ? lane : LOCAL_LANE
  }

  /**
   * The lane a run of edit steps `steps` waits in, with `account`'s keys: where the models their settings name run,
   * when each step names its models, or the page that started the run `shown` where it goes, and all of them run in one
   * place. Else the kernel's machine's GPU: where a step goes that says neither is picked only as its plugin plans the
   * run, after it is queued.
   */
  #stepsLane(steps: Step[], account: string | undefined, shown: ShownPlaces = {}): Lane {
    const lanes = steps.map((step) => {
      const fields = Object.entries(this.#backends.steps.contribution(step.kind)?.settings ?? {})
      const models = fields.flatMap(([key, field]) => (field.type === 'model' ? [step.settings[key]] : []))
      const named = models.filter((m): m is string => typeof m === 'string' && m !== '')
      if (models.length && named.length === models.length) return named.map((m) => this.#backends.laneOf(m, account))
      // By the backend named, not its model: that may run elsewhere too, where this step does not go.
      const told = Object.values(shown[step.id]?.places ?? {})
      return told.length
        ? told.map((place) => (place ? this.#backends.laneOf(place.model, account, place.backend) : LOCAL_LANE))
        : [LOCAL_LANE]
    })
    const [first, ...rest] = lanes.flat()
    return first && rest.every((l) => l.id === first.id) ? first : LOCAL_LANE
  }

  /**
   * What a generation of `node` would be sent as now, or why it would not run (`blockerOf`), as the backends are for
   * `account`. After one that made some of its pictures it makes the others, unless the card asks for more or fewer by now.
   */
  job(node: string, account: string | undefined, blockerOf = runBlocker, doc = this.bus.document): Job | string {
    return this.#job(node, doc, this.#backends.offering(account), blockerOf)
  }

  #job(node: string, doc: ProjectDocument, offering: Offering, blockerOf = runBlocker): Job | string {
    const blocker = blockerOf(doc, node, offering)
    const p = readImage(doc.nodes[node])
    if (blocker || !p?.recipe) return blocker ?? '这不是图片'
    const partial = this.runs.partial(node, doc === this.bus.document ? undefined : () => madeNow(doc, node))
    return { ...jobOf(doc, node, p.recipe, offering), ...(partial?.of === p.recipe.count ? { skip: partial.made } : {}) }
  }

  #generateRun(node: string, origin: RunOrigin | undefined): Run | string {
    const { at: weighed = NOTHING, job = this.job(node, origin?.account), more } = this.#weighed.get(node) ?? {}
    if (typeof job === 'string') return job
    const blocked = this.#backends.blocked(job.recipe, origin?.account)
    if (blocked) return blocked
    const places = this.#namedFor(node, origin)
    const { price: told, press } = this.#weighed.get(node) ?? {}
    const kept: KeptRun = {
      job,
      results: [],
      index: job.skip ?? 0,
      ...(origin ? { origin } : {}),
      ...(places ? { named: places.named } : {}),
      ...(told === undefined ? {} : { told, ...(press === undefined ? {} : { press }) }),
    }
    this.#keep(kept)
    this.#weighedAt.set(node, weighed)
    const run = this.#generate(kept, weighed, true, places?.quoted, more)
    this.#price(kept, run)
    return run
  }

  /**
   * Puts a cost beside a queued `run`: what it has spent, for one kept from before a restart that already made some
   * results, and about what it comes to (`#estimated`). Spend is reported at once, so `run` must be in the queue by then.
   */
  #price(kept: KeptRun, run: Run): void {
    const spent = spentOn(kept.results)
    if (spent) this.runs.spent(run, spent)
    this.#estimated(kept.job.node, 'generate', run, kept.origin?.account, kept.named?.shown)
  }

  /**
   * Puts beside `run` of `node`, once it can be told, about what all of it costs, its edit steps' with its picture's, as
   * its button said and the budget gate weighs it (`#told`).
   */
  #estimated(node: string, kind: RunKind, run: Run, account: string | undefined, shown: ShownPlaces | undefined): void {
    this.#told(node, kind, account, undefined, undefined, shown).then((told) => {
      const { steps = {} } = told.asks ?? {}
      const nameless = Object.values(steps).some((s) => !s.cost.length && Object.values(s.places).some((place) => place?.paid))
      const hasSteps = kind === 'steps' || !!readImage(this.bus.document.nodes[node])?.steps.some((s) => s.on)
      // It shows one currency.
      const unpriced = told.cost.length > 1 || told.unpriced.length > 0 || nameless || (hasSteps && !!told.missed)
      if (told.cost.length || unpriced) this.runs.estimated(run, told.cost[0], { unpriced, after: told.generation?.steps.cost[0] })
    }, this.#keepError)
  }

  /**
   * Makes a job's pictures from where `kept` got to, keeping each step on disk, and adds them to its node at the end;
   * then runs the node's edit steps that are on (`generate`), with their part of `weighed` and what the pictures left.
   * A `fresh` run, one just queued, reads again as it starts the pictures its inputs show and tells the queue so
   * (`RunQueue.madeFrom`), failing when one whose source is still there is no longer a picture; one picked up after a
   * restart keeps its job. One picked up with a request to fetch, which a restart cut off, makes nothing after that but
   * the steps that are free, and leaves the rest held (`#hold`). What the places of its edit steps ask comes as `quoted`.
   * `again` weighs it once more then: all of it, or what it costs past `weighed` once its place or the prices listed there
   * have changed (`WeighMore.whole`). One that was held is weighed as it is let go (`#held`).
   */
  #generate(start: KeptRun, weighed = NOTHING, fresh = false, quoted?: Promise<RunPlaces>, again?: WeighMore): Run {
    let kept = start
    const fetches = !!start.sent
    const known = quoted?.then((named) => {
      // One cancelled meanwhile is kept no more.
      const still = this.#kept.list().includes(kept)
      kept = { ...kept, named }
      if (still) this.#keep(kept)
    })
    const run: Run = async (signal, progress, preview, aside) => {
      const held = this.#held.get(kept.job.node)
      const { weighed: at = weighed, more = again } = held ?? {}
      // Kept again as the person let it go, with what they were shown then.
      if (held) kept = this.#kept.list().find((k) => k.job.node === kept.job.node) ?? kept
      const { making, steps }: NonNullable<Estimate['generation']> = at.generation ?? { making: NOTHING, steps: at }
      // A run ahead of it in the queue may have made a new picture it uses, so each input takes what its source shows
      // now. Its recipe and its lines stay as queued: the budget gate weighed them and the queue checked their roles, and
      // a line or an edit changed while it waited leaves its result out of date (runs.ts).
      if (fresh) {
        const doc = this.bus.document
        const { recipe, inputs: queued, cast } = kept.job
        // A source deleted while it waited has nothing to read, so its input keeps the picture queued, which the gate
        // weighed and the kept run holds; the result then arrives out of date, as for a line taken away. So does a
        // setting's, which no run ahead of it makes.
        const inputs = queued.map((i) => (doc.nodes[i.node] && !isSettingNode(i.node) ? { ...i, asset: shownAsset(doc, i.node) } : i))
        // As `madeNow` puts it, so a failure holds while the node is made from the recipe sent and the inputs read.
        this.runs.madeFrom(run, madeFrom(recipe, inputs, cast))
        const sent = sendable(doc, inputs)
        if (typeof sent === 'string') throw new Error(sent)
        kept = { ...kept, job: { ...kept.job, inputs: [...sent] } }
        this.#keep(kept)
      }
      const account = originAccount(kept.origin)
      // Before the run counts as sent, so the app closing meanwhile leaves the whole of it for the next start. What it
      // keeps names the photo, as its results do, which the picture's lines are compared with.
      const asked = forRun(kept)
      const follow = async (photo: string) => {
        const known = await this.#depth.known(photo)
        if (known) return known
        progress({ fraction: 0, phase: '生成深度图' })
        const map = await untilStopped(() => this.depthMap(photo, account), signal)
        progress({ fraction: 0 })
        return map
      }
      const job = !depthInput(asked)
        ? asked
        : await this.#withDepth(asked, follow).catch((error: unknown) => {
            // One picked up after a restart may have a job at its platform, which is then left there.
            const sent = this.#sentOf(kept)
            throw sent ? this.#paid.unfollowed(sent.id, error) : error
          })
      // Until nothing it is sent at has changed since it was weighed: an answer, and the place in the queue after it, may
      // take as long as the wait before.
      for (let agreed = more?.whole ? undefined : making; more;) {
        // While it waited its platform may have gone away and come back with another price, or its model may run elsewhere.
        await this.#backends.priceable(job, signal)
        // Cancelled while it was weighed, it is not sent.
        signal.throwIfAborted()
        // What was agreed to is the place with the prices it lists. What a run is expected to cost there moves by itself, as
        // a server's does with every picture it ends, and a check can fail; neither is a reason to ask again.
        if (agreed && equal(this.#backends.listed(job), agreed.at)) break
        const now = await this.#makingCost(job)
        if (agreed) {
          const { past } = beyond(agreed, now)
          if (past.cost.length || past.unpriced.length) await more.weigh(job.node, together([agreed, steps]), past, signal, aside)
          agreed = now
        } else {
          agreed = now.unpriced.length && equal(now.at, making.at) ? making : now
          await more.weigh(job.node, undefined, together([agreed, steps]), signal, aside)
        }
      }
      // The queue calls a run when it starts it, so each request's time counts from then or from the last one stored.
      // A monotonic clock, because the wall clock can step back mid-request and give a negative time.
      let since = performance.now()
      kept = { ...kept, sent: true }
      this.#keep(kept)
      const { index: first, state, origin, told, press } = kept
      const sent = this.#sentOf(kept)
      let call: Followed | undefined
      /** How many of its results came after it was called off. */
      let unseen = 0
      try {
        await this.#runner.generate(fetches ? { ...job, recipe: { ...job.recipe, count: first + 1 } } : job, {
          signal,
          progress,
          preview,
          from: {
            index: first,
            ...(state === undefined ? {} : { state }),
            ...(sent?.to ? { sent: { to: sent.to, ...(sent.request ? { request: sent.request } : {}) } } : {}),
          },
          ...(account ? { account } : {}),
          ...(told === undefined ? {} : { agreed: (_, check) => this.#agree(kept, told, check, signal) }),
          submitted: (index, state) => {
            kept = { ...kept, index, state }
            // Waited for by what goes on with the job (`JobContext.submitted`): a job not written down would be made again.
            return this.#kept.set(kept).catch(this.#keepError)
          },
          paid: (index, to, request, price) => {
            const about = this.#sending(kept.job, index, origin)
            // An app from before paid requests were kept left a platform's job with its run.
            const known = index !== first ? undefined : (sent ?? this.#adopted(kept, to))
            const followed = this.#paid.follow(about, to, request, signal, known, price)
            call = followed
            // A generation ends on a request that fails, which counts as open from the same moment (`openCosts`).
            return { ...call, failed: (shown, error) => (this.#ends(kept.job.node, signal), followed.failed(shown, error)) }
          },
          made: async (index, made) => {
            const { job, named } = kept
            // Before it is stored, which may fail, and before the run goes on, which a restart may cut off.
            const owed = call?.owed(made) ?? { cost: made.cost ? [made.cost] : [], entry: undefined }
            this.#charge(origin, '生成', job.node, owed.cost, false, owed.entry)
            const asked = call && this.#paid.find(call.id)
            if (asked && !this.#placeFor(asked)) {
              // Its card was deleted meanwhile. An undo brings that back, so a job stays at its platform to be fetched
              // then, and what came with the answer to its request is lost.
              if (asked.state === undefined) this.#paid.expire(asked)
              return
            }
            const results = await this.#storePaid(call, forRun(kept), made, since)
            since = performance.now()
            if (signal.aborted) unseen += results.length
            kept = {
              job,
              results: [...kept.results, ...results],
              index: index + 1,
              ...(origin ? { origin } : {}),
              ...(named ? { named } : {}),
              ...(told === undefined ? {} : { told }),
              ...(press === undefined ? {} : { press }),
              sent: true,
            }
            this.#keep(kept, call?.stored())
            call = undefined
            const spent = spentOn(kept.results)
            if (spent) this.runs.spent(run, spent)
          },
        })
      } catch (error) {
        this.#ends(kept.job.node, signal)
        // What the requests before it made was paid for, so it stays when a later one fails or is cancelled.
        if (kept.results.length && !this.finishGeneration(kept, kept.results.length - unseen)) throw error
        const { job, index: made } = kept
        if (!made || signal.aborted) throw error
        const { fixes = [], code, request, retry, stopped } = error as Partial<RunFailure>
        const partial = { made, of: job.recipe.count }
        if (stopped) throw new RunFailure((error as Error).message, { retry, stopped, partial })
        const unit = unitOf(job)
        // One still open at its platform did not fail, nor did one that was not sent for its price.
        const words = `已生成 ${made} ${unit}，第 ${made + 1} ${unit}${request ? '' : retry ? '未生成' : '失败'}`
        const { message, detail } = worded(because(words, error), this.#accountNeeded)
        throw new RunFailure(message, { fixes, code, detail, request, retry, partial })
      } finally {
        this.#agreed.delete(kept.job.node)
        const left = sent?.id ?? call?.id
        if (left !== undefined) this.#paid.unfollowed(left)
        // Cancelled while its plugin was still starting, nothing has told its platform.
        else if (state !== undefined && signal.aborted && !(signal.reason instanceof Unwatched)) this.#callOffOld(kept)
      }
      if (!this.finishGeneration(kept, kept.results.length - unseen) || signal.aborted) return
      await known
      const { node, recipe } = kept.job
      // The picture it made was the run's first pass, which its progress through the steps counts.
      const counted: typeof progress = (p) => progress(p.step ? { ...p, step: { ...p.step, base: true } } : p)
      if (fetches) {
        if (kept.index >= recipe.count) await this.#runFree(node, kept.origin, signal, counted, aside)
        if (!signal.aborted) this.#hold(restOf(kept), run)
        return
      }
      this.renameModels()
      const chain = this.#chainToRun(node)
      // Sound has no edit steps, and a picture with none on has nothing more to run.
      if (typeof chain === 'string' || !chain.steps.length) return
      const paid = kept.results.flatMap((r) => r.made?.cost ?? [])
      const left = { ...steps, cost: sumCosts([...steps.cost, ...unpaid(making.cost, paid)]) }
      // With what its pictures were charged, whatever they were weighed at, as that is taken off again (`#noted`).
      this.#weighedAt.set(node, { ...left, cost: [...left.cost, ...this.charged(node)] })
      await this.#runChain(node, kept.origin, chain, { weighed: left, named: kept.named ?? NOWHERE }, signal, counted, aside)
    }
    return run
  }

  /**
   * Stops run `kept` before its next picture where that costs something other than the person was `told` as `check` says
   * now: it orders nothing more, and its 重试 names what those left cost.
   */
  async #agree(kept: KeptRun, told: ShownPrice | null, check: (recipe: Recipe) => Promise<JobCheck>, signal: AbortSignal): Promise<void> {
    const { job, index, press } = kept
    const now = await orEnded(() => dearer(job, told, check), signal)
    if (!now) return void this.#agreed.add(job.node)
    const price = priceOf(job.recipe, job.recipe.count - index, now.one)
    if (press !== undefined) {
      // The one that stops first takes the others along, one after another, so that no two take the same.
      const before = this.#stops.get(press)
      const stop = orEnded(async () => {
        await before
        signal.throwIfAborted()
        return this.#stopTogether(kept, press, told, price, now.why, signal)
      }, signal)
      const over = stop.catch(() => undefined)
      this.#stops.set(press, over)
      void over.then(() => this.#stops.get(press) === over && this.#stops.delete(press))
      const together = await stop
      if (together) throw together
    }
    throw new RunFailure(dearerWords(now, price.cost ? [price.cost] : []), { retry: offerOfAll({ [job.node]: price }) })
  }

  /**
   * Stops with run `first`, whose pictures cost `price` and not what the person was `told`, those the same `press`
   * started that would stop as it does and have ordered nothing yet, so that it is said once: they leave the queue, and
   * the 重试 of `first` runs them all, at what they cost together. Undefined where there are none: a run whose price
   * holds goes on, one held after a restart waits for the person (`continueRuns`), and one that made some of its
   * pictures before, costs money of another currency or differs in whether its price was shown says so itself.
   */
  async #stopTogether(
    first: KeptRun,
    press: string,
    told: ShownPrice | null,
    price: ShownPrice,
    why: string,
    signal: AbortSignal,
  ): Promise<RunFailure | undefined> {
    const waiting = () =>
      this.#kept.list().filter((kept) => {
        const { node } = kept.job
        if (kept.press !== press || node === first.job.node || kept.index || kept.state !== undefined || this.#sentOf(kept)) return false
        const place = this.runs.where(node, this.runs.latest(node) ?? 0)
        return place.state === 'queued' ? !place.paused : place.state === 'running' && !this.#agreed.has(node)
      })
    const stopping = await Promise.all(
      waiting().map(async (kept) => {
        const job = forRun(kept)
        if (kept.told === undefined || !this.#pricing.priced(job)) return []
        const now = await dearer(job, kept.told, (r) => this.#pricing.check({ ...job, recipe: r })).catch(() => null)
        const its = now && priceOf(job.recipe, job.recipe.count, now.one)
        const alike = its?.cost?.currency === price.cost?.currency && !kept.told?.cost === !told?.cost
        return its && alike ? [{ job, left: job.recipe.count, price: its, told: kept.told }] : []
      }),
    )
    signal.throwIfAborted()
    const still = new Set(waiting().map((kept) => kept.job.node))
    const others = stopping.flat().filter(({ job }) => still.has(job.node))
    if (!others.length) return undefined
    for (const { job } of others) this.runs.cancel(job.node)
    const all = [{ job: first.job, left: first.job.recipe.count - first.index, price, told }, ...others]
    const of = all.map((o) => ({ node: o.job.node, left: o.left, unit: unitOf(o.job), price: o.price, told: o.told?.cost }))
    const { message, retry } = stoppedWords({ why, of }, first.index)
    return new RunFailure(message, { retry, stopped: { why, of } })
  }

  /** Says that the run of `node` under `signal` orders nothing more; one called off says so itself (`RunQueue.stopping`). */
  #ends(node: string, signal: AbortSignal): void {
    if (!signal.aborted) this.#over.add(node)
  }

  /** Keeps a run as it is now, and lets go of the paid request `done`, whose results it has. */
  #keep(kept: KeptRun, done?: string): void {
    this.#kept.set(kept, done).catch(this.#keepError)
    if (done !== undefined) this.#paid.told()
  }

  /**
   * Stores what a request of a generation for `job` made since `since`, as `#store` does. What `call` paid for and cannot
   * be stored, as on a full disk, is fetched again later when its platform keeps the job.
   */
  async #storePaid(call: Followed | undefined, job: Job, made: Made, since: number): Promise<Result[]> {
    try {
      const sentTo = call && this.#paid.find(call.id)?.to?.backend
      return await this.#store(job, made, Date.now(), Math.round(performance.now() - since), sentTo)
    } catch (error) {
      throw call ? call.unstored(error) : error
    }
  }

  /**
   * Puts what paid request `call` of an edit step made into the project, for the step to use now or as it runs again, and
   * writes down what it cost: a step whose later request fails pays for this one all the same, and only once.
   */
  async #buy(call: Followed, made: Made, { origin, title, node }: About, late: boolean): Promise<void> {
    const owed = call.owed(made)
    this.#charge(origin, title, node, owed.cost, late, owed.entry)
    try {
      const outputs = made.outputs.map(async (o): Promise<MadeFile> => {
        const file = await this.project.putFile(o.file)
        return o.kind === 'video' && o.poster ? { ...o, file, poster: await this.project.putFile(o.poster) } : { ...o, file }
      })
      call.bought({ ...made, outputs: await Promise.all(outputs) }, late)
    } catch (error) {
      throw call.unstored(error)
    }
  }

  /** What `bought` holds of the project's files, as copies in `dir` for a step to read as if it had just been made. */
  async #unpacked(bought: Made, dir: string): Promise<Made> {
    const copy = async (asset: string) => {
      const from = this.project.assetPath(asset)
      if (!from) throw new Error('这一步之前的结果在项目里找不到了')
      const to = join(dir, basename(from))
      await copyFile(from, to)
      return to
    }
    const outputs = bought.outputs.map(async (o): Promise<MadeFile> => {
      const file = await copy(o.file)
      return o.kind === 'video' && o.poster ? { ...o, file, poster: await copy(o.poster) } : { ...o, file }
    })
    return { ...bought, outputs: await Promise.all(outputs) }
  }

  /**
   * What follows the paid requests edit step `step` of picture `node` makes as it runs `from` what it does. One like a
   * request of the step whose run for the same person ended before it was done, made or still at its platform, is taken
   * from there in place of ordering it again; a run that only `collects` orders none. Each is put down as spent when it
   * is made, and noted in `bought`.
   */
  #payStep(
    node: string,
    step: Pick<ContributedStep, 'id' | 'kind'>,
    from: StepFrom,
    origin: RunOrigin | undefined,
    signal: AbortSignal,
    collects: boolean,
    { charged, taken }: Bought,
  ): Paying {
    const title = this.#backends.steps.contribution(step.kind)?.name ?? step.kind
    const account = origin?.account ?? OWNER
    const before = this.#paid.all().flatMap((r) => {
      const taken = r.node === node && ownerOf(r) === account && ['made', 'sent', 'lost'].includes(r.status)
      const used = r.status === 'made' && this.#isUsed(r)
      return taken && !used && r.of?.kind === 'step' && r.of.step === step.id ? [{ ...r, of: r.of }] : []
    })
    return async (to, request, price) => {
      const key = await requestKey(request)
      const same = before.filter((r) => r.of.key === key && r.to?.backend === to.backend)
      // Another seed asks for another picture, unless the step draws one each time it runs: its settings are the same then.
      const known = same.find((r) => r.request?.seed === request.seed) ?? same.find((r) => collects || equal(r.of.from.call, from.call))
      if (known) before.splice(before.indexOf(known), 1)
      else if (collects) throw new Error('这一步还有未生成的部分：重新运行这一步')
      if (known?.made) {
        taken.add(known.id)
        charged.push(...(known.made.cost ? [known.made.cost] : []))
        return { made: await this.#unpacked(known.made, request.dir) }
      }
      const about = { title, node, of: { kind: 'step' as const, step: step.id, key, from }, ...(origin ? { origin } : {}) }
      const call = this.#paid.follow(about, to, request, signal, known, price)
      taken.add(call.id)
      // Weighed at nothing while it counted as open (`#ordered`), it is the run's from here.
      const weighed = this.#weighedAt.get(node)
      if (known && !known.charged && weighed) this.#weighedAt.set(node, together([weighed, askedFor([known])]))
      return {
        ...call,
        finished: async (answer) => {
          const made = await call.finished(answer)
          // In the same step as the ledger has it.
          charged.push(...(made.cost ? [made.cost] : []))
          await this.#buy(call, made, about, signal.aborted)
          return made
        },
      }
    }
  }

  /**
   * Stores the files one request made as results, with what they were made from, when, in how many ms and by what; a
   * cost is shared among them. A picture gets its recipe written into its file first, so a copy dragged out of the app
   * carries it, and its asset is the file with the recipe. That copy goes to others, so its recipe names no path
   * (`exportedMade`); the result keeps the project's ids. A video or sound lasts as long as its file does, as the engine
   * may tell what it was asked for (`mediaSeconds`). Every file, a video's poster too, gets its AI label.
   */
  async #store(asked: Job, made: Made, at: number, ms: number, sentTo: string | undefined): Promise<Result[]> {
    // The picture's recipe follows its models' ids while the run is under way (`renameModels`), so what it made does too.
    const job = { ...asked, recipe: renamedRecipe(asked.recipe, (kind, id) => this.#backends.current(kind, id)) }
    const share = made.cost && { ...made.cost, amount: made.cost.amount / made.outputs.length }
    const provenance = this.#backends.provenance(job, sentTo)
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
      const seconds = output.kind === 'image' ? undefined : await mediaSeconds(output.file, output)
      results.push({
        ...(output.kind === 'image' ? {} : { kind: output.kind }),
        asset,
        ...size,
        ...(seconds === undefined ? {} : { duration: seconds }),
        ...(output.kind === 'video' ? { fps: output.fps } : {}),
        ...(poster ? { poster } : {}),
        made: {
          recipe: job.recipe,
          ...(job.ownPrompt === undefined ? {} : { ownPrompt: job.ownPrompt }),
          ...(job.followed === undefined ? {} : { followed: job.followed }),
          ...(job.ownNegative === undefined ? {} : { ownNegative: job.ownNegative }),
          inputs: job.inputs,
          ...(job.cast ? { cast: job.cast } : {}),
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
  #stepJob<I extends StepJob['input']>(
    node: string,
    p: ImageParams,
    input: I,
    steps: Step[],
    document = this.bus.document,
  ): StepJob & { input: I } {
    const recipe = p.recipe && runRecipe(document, node, p.recipe)
    return { node, input, steps, description: recipe?.prompt ?? '', recipe: recipe ?? this.#backends.newRecipe() }
  }

  /**
   * Runs the steps `runSteps` was asked for, each reading the result of the one before, and stores each one's results as
   * they are made, so a later step that fails or is cancelled keeps the earlier ones'. The steps are taken as they are
   * now. A failure names the step it stopped on, the picture that step read and its call, so pages stop showing it as
   * failed once any of those changes.
   */
  #stepsRun(node: string, origin: RunOrigin | undefined): Run | string {
    const { at: weighed = NOTHING, how: asked = {}, ordered, collects, more } = this.#weighed.get(node) ?? {}
    // A card that an undo brought back may name its models as they were called before. What a step makes names them as
    // they are now, so the step would be out of date at once.
    this.renameModels()
    const chain = this.#chainToRun(node, asked)
    if (typeof chain === 'string') return chain
    this.#toMake.set(node, new Map(chain.steps.map((s) => [s.id, undefined])))
    const quoted = this.#namedFor(node, origin)?.quoted
    this.#weighedAt.set(node, weighed)
    const how = { weighed, ordered, more, ...(asked.free ? { free: true } : {}), ...(collects ? { collects } : {}) }
    const run: Run = async (signal, progress, _preview, aside) => {
      try {
        await this.#runChain(node, origin, chain, { ...how, named: (await quoted) ?? NOWHERE }, signal, progress, aside)
        if (collects && !signal.aborted) await this.#runFree(node, origin, signal, progress, aside)
      } finally {
        for (const r of this.#paid.all()) if (r.node === node && r.of?.kind === 'step') this.#paid.unfollowed(r.id)
      }
    }
    this.#estimated(node, 'steps', run, origin?.account, this.#weighed.get(node)?.shown)
    return run
  }

  /**
   * Where picture `node`'s edit steps go as a run of it for `origin` is started (`TaskCall.named`), and what they ask
   * there: as the page that started it `shown` the person, and where that has nothing, only places that cost nothing; a
   * run no page started, as an agent's, goes where it would by itself, at what the places' checks tell, which takes a
   * moment. None when no step is on.
   */
  #namedFor(node: string, origin: RunOrigin | undefined): { named: RunPlaces; quoted: Promise<RunPlaces> } | undefined {
    const p = readImage(this.bus.document.nodes[node])
    if (!p?.steps.some((s) => s.on)) return undefined
    const { recipe } = this.#stepJob(node, p, null, [])
    const own = this.#backends.named(recipe, origin?.account)
    const shown = this.#weighed.get(node)?.shown
    if (!shown) return { named: { tasks: own }, quoted: this.#backends.quoted(own, recipe, origin?.account).then((tasks) => ({ tasks })) }
    const named = { tasks: freeOf(own), shown }
    return { named, quoted: Promise.resolve(named) }
  }

  /** The steps of picture `node` that `how` asks for, with the picture and what the first of them reads; or why they cannot run. */
  #chainToRun(node: string, how?: StepsRun): ChainRun | string {
    const p = readImage(this.bus.document.nodes[node])
    if (!p) return '这不是图片'
    const links = stepChain(p)
    const steps = stepsToRun(links, how)
    const before = steps[0] ? links.slice(0, links.indexOf(steps[0])) : links
    const first = shown(currentResult(p), before)
    if (!first) return '还没有可编辑的图片'
    const input = stepInput(first)
    if (!input) return '编辑步骤不能用于声音'
    return { p, input, steps: steps.map((l) => l.step) }
  }

  /** Runs the steps of picture `node` that are out of date as far as they are free, for a run nobody weighed them for. */
  async #runFree(
    node: string,
    origin: RunOrigin | undefined,
    signal: AbortSignal,
    progress: Parameters<Run>[1],
    aside: Aside,
  ): Promise<void> {
    const chain = this.#chainToRun(node)
    if (typeof chain === 'string' || !chain.steps.length) return
    await this.#runChain(node, origin, chain, { weighed: NOTHING, named: NOWHERE, free: true }, signal, progress, aside)
  }

  /**
   * Runs `chain` of picture `node` for `origin`, weighed at `weighed` besides what it takes of the run before (`ordered`)
   * and going to `named`, and `free` or not, as `#stepsRun` says; once `more` has weighed it again, when that weighs all
   * of it. One that `collects` makes nothing but what its steps were sent before (`#goOn`).
   */
  async #runChain(
    node: string,
    origin: RunOrigin | undefined,
    { p, input, steps }: ChainRun,
    { weighed, ordered = NOTHING, named, free = false, collects = false, more }: ChainTerms,
    signal: AbortSignal,
    progress: Parameters<Run>[1],
    aside: Aside,
  ): Promise<void> {
    // A result records the step as the picture keeps it, so a step whose settings its plugin migrated to run stays current.
    const saved = (id: string): Step => {
      const step = steps.find((s) => s.id === id)
      if (!step) throw new Error(`没有要运行的这一步：${id}`)
      return step
    }
    // What stands on the card as a step's turn comes is what is asked for: it would be out of date at once were it, or a
    // step before it, changed since. That is of the picture the run began on, whichever is chosen by then, as its steps'
    // results come back with it; an imported one was replaced. What was sent before is paid, and fetched whatever stands
    // there; a free run may follow a slider, and shows where that was a moment ago.
    const stands = (id: string): boolean => {
      const now = readImage(this.bus.document.nodes[node])
      if (collects || !now) return collects
      if (free) return stepsOf(now).some((s) => s.id === id && s.on)
      const current = now.recipe ? now.results.findIndex((r) => r.asset === currentResult(p)?.asset) : now.current
      return !!this.#nextAs({ ...now, current }, id, read, callOf(saved(id)))
    }
    const leftOut = new Set<string>()
    // The step a failure stops on: the first not stored or left out yet, reading what the one before it made.
    let at = 0
    let read = input.asset
    const news = this.#pluginNews
    const taken = new Set<string>()
    const job = this.#stepJob(node, p, input, steps)
    try {
      // A run of steps from here, before its check, which may wait on an engine or the network: the budget gate weighs a
      // run by its kind, and an estimate of making the pictures would count them again now that they are stored.
      const starting = (count: number) => steps[0] && progress({ fraction: 0, step: { id: steps[0].id, index: 0, count } })
      starting(steps.length)
      if (more?.whole) await more.weigh(node, undefined, weighed, signal, aside)
      // Checked once, from the picture it starts on, the chain runs the steps before the first that cannot run and
      // counts only those, as 全部更新 does; it then fails on that step, with its reason. So does one
      // that costs more than the person was shown, as of a larger picture or more of them than there were then.
      const checks = await this.#backends.steps.check({
        ...job,
        ...(origin?.account === undefined ? {} : { account: origin.account }),
        ...(named.shown && !free && !collects ? { named: agreed(steps, named) } : {}),
      })
      // A free run ends before the first that calls an engine or costs anything, or cannot run, and fails nothing: nobody
      // asked for that one now. It stays out of date, for its run button.
      const stop = checks.findIndex((c) => c.blocker !== undefined || (free && (c.runs?.length || c.costs.length || c.waits)))
      const runnable = stop < 0 ? steps : steps.slice(0, stop)
      const planned = Object.fromEntries(checks.map((c) => [c.id, planOf(c)]))
      // What a free run leaves may be held for the person, who is then told what it costs.
      if (!free) this.#toMake.set(node, new Map(runnable.map((s) => [s.id, planned[s.id]])))
      /** Puts down what `step` spent besides its paid requests, each of which is as it is made (`#payStep`). */
      const charge = (step: ContributedStep, spent: Cost[]) => {
        const { charged = [] } = this.#bought.get(node) ?? {}
        const rest = unpaid(spent, charged).filter((c) => c.amount > 0)
        charged.push(...rest)
        this.#charge(origin, this.#backends.steps.contribution(step.kind)?.name ?? step.kind, node, rest)
      }
      if (runnable.length && runnable.length !== steps.length) starting(runnable.length)
      await this.#backends.steps.run(
        { ...job, steps: runnable, input },
        {
          signal,
          progress,
          // Only a single-user session runs steps nobody named, as the kernel's own calls do; those are the owner's.
          origin: origin ?? { actor: 'user' },
          weighed: together([weighed, ordered]),
          planned,
          wanted: ({ id }) => {
            if (stands(id)) return true
            this.#toMake.get(node)?.delete(id)
            leftOut.add(id)
            at++
            return false
          },
          lets: (call, past) => {
            const [bought, at] = [this.#bought.get(node), this.#weighedAt.get(node)]
            if (bought) bought.calls = together([bought.calls, call])
            if (at) this.#weighedAt.set(node, together([at, past]))
          },
          aside,
          named: Object.fromEntries(checks.map((c) => [c.id, placesOf(c, named)])),
          collects,
          pay: (step) => {
            const bought = { step: step.id, charged: [], taken, calls: NOTHING }
            this.#bought.set(node, bought)
            const from = { input: read, call: callOf(saved(step.id)), recipe: p.recipe && drawn(job.recipe) }
            return this.#payStep(node, step, from, origin, signal, collects, bought)
          },
          store: async (step, made, from, spent, producer) => {
            // A step the engine made spent its cost, even one whose output comes too late to be kept.
            charge(step, spent)
            const kept = saved(step.id)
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
            const results = await this.#storeResults(made, about, producer)
            const now = readImage(this.bus.document.nodes[node])
            if (signal.aborted || this.#closed || !now) throw new Error('这次编辑已取消')
            this.#toMake.get(node)?.delete(step.id)
            this.#keepResults(node, now, step, withResults(now.outputs[step.id], results), origin?.call)
            this.#bought.delete(node)
            const used = this.#paid
              .all()
              .filter((r) => r.status === 'made' && r.node === node && r.of?.kind === 'step' && r.of.step === step.id)
            this.#onDisk(() => this.#paid.release(...used.map((r) => r.id)))
            // The settings may have gone back to others while it ran.
            this.#bringBack(node)
            const next = stepInput(results[0]) ?? input
            at++
            read = next.asset
            return next
          },
          failed: charge,
        },
      )
      const { id, blocker, cause, detail, retry } = checks[stop] ?? {}
      if (id !== undefined && blocker !== undefined && !free && stands(id))
        throw cause === 'starting' ? new Starting(blocker) : new RunFailure(blocker, { detail, retry })
      for (const s of steps.slice(runnable.length)) leftOut.add(s.id)
    } catch (error) {
      this.#ends(node, signal)
      const failed = steps[at]
      if (!failed) throw error
      const waiting = this.#paid
        .all()
        .find((r) => r.status === 'sent' && r.node === node && r.of?.kind === 'step' && r.of.step === failed.id)
      const ends = waiting && !signal.aborted ? this.#paid.unfollowed(waiting.id, error) : error
      const { message: why, detail } = worded(ends, this.#accountNeeded)
      const account = origin?.account ?? OWNER
      // Asked for before its plugin was up, a job lost earlier is waited for once that is (`pluginsChanged`). So is one of
      // a step refused for its price, as where the platform came after the page asked: what that orders was paid already.
      const refused = error instanceof RunFailure && error.retry !== undefined && !collects
      if ((error instanceof Starting || refused) && !signal.aborted) {
        for (const r of this.#paid.all())
          if (r.status === 'lost' && r.state !== undefined && r.node === node && ownerOf(r) === account)
            if (r.of?.kind === 'step' && r.of.step === failed.id && (!refused || this.#asksStill(r))) this.#paid.keep({ ...r, gone: true })
        // Those it waits for may be there by now, and tell nothing more.
        if (refused || this.#pluginNews !== news) this.#unheard.add(node)
      }
      const kept = (r: PaidRequest) => r.status === 'made' && r.node === node && ownerOf(r) === account && this.#asksStill(r)
      // What was paid for is not lost with the plugin: the step takes it as it runs again (`#payStep`).
      const bought = ends instanceof PluginGone && this.#paid.all().some(kept)
      const message = bought ? `${why.replace(/。$/, '')}。已生成的结果已保留，再次运行时直接使用` : why
      const failure = ends instanceof RunFailure ? ends : undefined
      const where = { id: failed.id, input: read, call: callOf(failed) }
      throw new RunFailure(message, {
        fixes: failure?.fixes,
        step: where,
        code: failure?.code,
        detail,
        request: failure?.request,
        retry: failure?.retry,
        instead: failure?.instead,
      })
    }
    // Steps left out that the card still has to make are not left without a word; the first of them says it.
    const now = free ? null : readImage(this.bus.document.nodes[node])
    const left = now && stepsToRun(stepChain(now)).find((l) => leftOut.has(l.step.id))
    if (left?.input) {
      const step = { id: left.step.id, input: left.input, call: callOf(left.step) }
      throw new RunFailure('其余步骤未运行：图片或步骤已更改', { step, interrupted: true })
    }
  }

  /** Has `step` of picture `node`, which is `p` now, keep the results `output` has: of a step that works at once, the newest. */
  #keepResults(node: string, p: ImageParams, step: Pick<Step, 'id' | 'kind'>, output: Output, call?: string): void {
    const c = this.#backends.steps.contribution(step.kind)
    const next = c && worksAtOnce(c) ? newestOnly(output, this.#goneBefore(node, p, step.id)) : { output, left: [] }
    const key = `${node} ${step.id}`
    if (next.left.length) this.#left.set(key, [...next.left, ...(this.#left.get(key) ?? [])])
    this.#system(node, { outputs: { ...p.outputs, [step.id]: next.output } }, call)
  }

  /** The pictures the steps before `step` of picture `node`, which is `p` now, made and let go of. */
  #goneBefore(node: string, p: ImageParams, step: string): Set<string> {
    const steps = stepsOf(p)
    const before = steps.slice(
      0,
      steps.findIndex((s) => s.id === step),
    )
    const gone = new Set(before.flatMap(({ id }) => (this.#left.get(`${node} ${id}`) ?? []).map((r) => r.asset)))
    for (const { id } of before) for (const { asset } of resultsOf(p.outputs[id])) gone.delete(asset)
    return gone
  }

  /** Gives each step of picture `node` back the result its settings made, where the document let it go (`#left`). */
  #bringBack(node: string): void {
    for (const id of stepsOf(readImage(this.bus.document.nodes[node]) ?? { steps: [] }).map((s) => s.id)) {
      const key = `${node} ${id}`
      const left = this.#left.get(key)
      // Read again for each: what one gets back is what the next reads.
      const p = readImage(this.bus.document.nodes[node])
      const link = p && stepChain(p).find((l) => l.step.id === id)
      const result = left && link ? madeAsNow(link, left) : undefined
      if (!p || !link || !result) continue
      this.#left.set(
        key,
        left!.filter((r) => r !== result),
      )
      // Cleaned out as unused meanwhile, its file comes back from the trash; from an emptied one it cannot.
      const file = this.project.assetPath(result.asset)
      if (file && existsSync(file)) this.#keepResults(node, p, link.step, withResults(link.output, [result]))
    }
  }

  /**
   * Puts the files a step made into the project, each as a result made from what `about` says. A video lasts as long as
   * its file does, as one a run makes (`#store`). Their AI label is that of the files the step read, which an edit does
   * not take away; else a new one, when `producer` made something new in them.
   */
  async #storeResults(
    made: NotedMade,
    about: Omit<StepResult['made'], 'seed' | 'producer' | 'note'>,
    producer: string | undefined,
  ): Promise<[StepResult, ...StepResult[]]> {
    const read = await this.labelOf([about.input, ...referencedAssets([about.step.settings])])
    const label = read ?? (producer === undefined ? undefined : (id: string) => aiLabel(producer, id))
    const [first, ...rest] = await Promise.all(
      made.outputs.map(async (o) => {
        const asset = await this.project.putFile(o.path, label)
        if ((o.kind === 'image') !== isPictureAsset(asset)) throw new Error('插件给出的文件与它说的类型不符')
        const poster = o.kind === 'video' && o.poster ? await this.project.putFile(o.poster, label) : undefined
        if (poster && !isPictureAsset(poster)) throw new Error('插件给出的视频封面不是图片')
        const seconds = o.kind === 'video' ? await mediaSeconds(o.path) : undefined
        return {
          asset,
          ...(o.kind === 'video' ? { kind: 'video' as const } : {}),
          width: o.width,
          height: o.height,
          ...(seconds === undefined ? {} : { duration: seconds }),
          ...(o.fps === undefined ? {} : { fps: o.fps }),
          ...(poster ? { poster } : {}),
          made: {
            ...about,
            ...(o.seed === undefined ? {} : { seed: o.seed }),
            ...(producer === undefined ? {} : { producer }),
            ...(o.note === undefined ? {} : { note: o.note }),
          },
        }
      }),
    )
    if (!first) throw new Error('插件没有给出结果')
    return [first, ...rest]
  }

  /**
   * Puts what a run of `node` just spent down to `origin` in the ledger, whoever that is: the budget weighs the ledger,
   * so what a picture's results record and lose when it is deleted, or gain again when it is pasted, does not count. A
   * run nobody named, as the kernel's own on a single-user kernel, is the owner's. What was spent `beside` the queue is
   * no part of a run `node` may have under way. What a paid request owes is put down once, by its `request` (`Owed`).
   */
  #charge(origin: RunOrigin | undefined, verb: string, node: string | undefined, cost: Cost[], beside = false, request?: string): void {
    if (!cost.length) return
    if (node !== undefined && !beside) this.#charged.set(node, [...(this.#charged.get(node) ?? []), ...cost])
    const name = node === undefined ? undefined : readImage(this.bus.document.nodes[node])?.name
    const title = name ? `${verb}「${name}」` : verb
    const entry: LedgerEntry = {
      at: Date.now(),
      ...(origin ?? { actor: 'user' }),
      kind: 'run',
      title,
      ...(node === undefined ? {} : { targets: [node] }),
      cost: sumCosts(cost),
      estimated: false,
    }
    if (request === undefined) this.ledger.add(entry).catch(this.#keepError)
    else this.#book({ ...entry, request })
  }

  /**
   * Writes down once what a single-user project's pictures recorded before the person's runs were put in the ledger, so
   * its budget does not start again. Those ledgers had runs of other actors only, which the pictures record as well, so
   * only the rest is new, less what `chargeAgain` is about to put in. The entry is written even when nothing is left, so
   * the project is not carried over twice, as when a priced picture is pasted later. A project with nothing to carry gets
   * it with its first priced picture (`#uncarried`), so an empty one keeps no ledger.
   */
  #carryOver(): void {
    const runs = this.ledger.runs()
    if (runs.some((e) => isPerson(e.actor))) return
    const recorded = projectCost(this.bus.document)
    if (!recorded.length) {
      this.#uncarried = true
      return
    }
    const again = [...this.#kept.due(), ...this.#chargedAlone().map((r) => ({ request: r.id, cost: [r.cost] }))]
    const due = again.filter((d) => !runs.some((e) => e.request === d.request))
    this.#carried(
      unpaid(
        recorded,
        [...runs, ...due].flatMap((e) => e.cost),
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
    this.#system(node, { startedBy: { account: origin.account, name: origin.accountName ?? origin.account } }, origin.call)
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
    for (const each of entries) activity.amend(each, { undone: kind === 'undo' && (!nodes || this.#allUndone(each)) })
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
  #recordRuns(runs: readonly RunState[]): void {
    const { activity } = this
    if (!activity) return
    const live = new Set(runs.flatMap((r) => (r.state === 'failed' ? [] : [r.node])))
    const shows = (node: string) => {
      const p = readImage(this.bus.document.nodes[node])
      const result = p && shownResult(p)
      return (result && stillOf(result)) ?? undefined
    }
    for (const [node, run] of this.#runEntries) {
      if (live.has(node) && this.runs.origin(node)?.call === run.call) continue
      this.#runEntries.delete(node)
      const failed = runs.find((r) => r.node === node && r.state === 'failed')
      const is = shows(node)
      activity.end(runEntry(run.call, node), {
        ms: Date.now() - run.at,
        ...(is !== undefined && is !== run.shown
          ? {
              changes: [
                { node, field: 'picture', ...(run.shown === undefined ? {} : { before: { asset: run.shown } }), after: { asset: is } },
              ],
            }
          : {}),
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
        title: r.kind === 'steps' ? '运行编辑步骤' : '生成',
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
    if (!this.#theirs(entry, account)) return entry
    const [call, node] = entry.kind === 'run' ? callOfRun(entry.id) : [entry.id, undefined]
    const cost = this.ledger.call(call, node)
    return cost.length ? { ...entry, cost } : entry
  }

  #theirs(entry: ActivityView, account: string): boolean {
    return !this.#accountNeeded || entry.account === account
  }

  /** Stores what a run made, one that `call` started. It is the app's doing, not an edit: undo takes back the edits around a run, never the run. */
  #system(node: string, params: object, call?: string): void {
    const before = this.bus.document
    const outcome = this.bus.execute({ command: 'node.setParams', args: { id: node, params }, actor: 'system' })
    if (!outcome.ok) throw new Error(outcome.message)
    if (call === undefined) return
    const went = this.questions?.went(call, { before, after: this.bus.document, others: new Set() })
    // What it could not keep only has the person asked again.
    went?.catch(this.#keepError)
  }

  /** Adds what a run made to its node, whether it did, and forgets the run. Of the results, it shows the first of the `shown` ones. */
  finishGeneration({ job, results, origin }: Pick<KeptRun, 'job' | 'results' | 'origin'>, shown = results.length): boolean {
    return this.#finish({ node: job.node, results, shown }, origin, { run: true })
  }

  /**
   * Adds `made` to its node, whether it did, and lets go of what it came from, the node's `run` or request `paid`: a
   * restart must not add it again. What it made stays kept until the project's file has it.
   */
  #finish(made: Finished, origin: RunOrigin | undefined, from: { run?: boolean; paid?: string | undefined }): boolean {
    if (!this.#addResults(made.node, made.results, origin, made.shown)) return false
    this.#kept.finish(made, from).catch(this.#keepError)
    this.#onDisk(() => void this.#kept.written(made).catch(this.#keepError))
    // One the person had called off names no request, and is news all the same: what became of it.
    if ('paid' in from) this.#paid.told()
    return true
  }

  /**
   * Adds `results` to `node`, which shows the first of the `shown` ones, and counts them for the turn that started their
   * run; whether it did. When the node was deleted meanwhile the files stay in assets/ unused, and the turn made nothing.
   */
  #addResults(node: string, results: Result[], origin: RunOrigin | undefined, shown: number): boolean {
    const p = readImage(this.bus.document.nodes[node])
    if (this.#closed || !p) return false
    // A picture the same as one the node has, as a fixed seed makes again, is that one: shown, but not listed twice.
    const listed = [...p.results]
    let current: number | undefined
    for (const [i, result] of results.entries()) {
      let at = listed.findIndex((r) => r.asset === result.asset)
      if (at < 0) at = listed.push(result) - 1
      if (i < shown) current ??= at
    }
    this.#system(node, { results: listed, current: current ?? p.current }, origin?.call)
    const call = origin?.call === undefined ? undefined : runEntry(origin.call, node)
    for (const by of [origin?.turn, origin?.actor, call]) if (by !== undefined) this.#generated.set(by, this.generated(by) + results.length)
    return true
  }
}

/**
 * What the places say a run costs, and whether one of them could not say (`Session.estimate`), or a check was `missed`,
 * as it could not be made, so that it is worth making again; and the same as a page that shows it carries it.
 */
interface Told extends Estimate {
  untold: boolean
  missed?: boolean | undefined
  asks?: ShownRun
}

/**
 * A run that is held: its work, whether every place it goes to has said its price, or when they are asked `again`, what
 * its 继续 `said` that it costs, and what the budget gate weighed it at as the person let it go, with how it is weighed again (`more`).
 */
interface HeldRun {
  run: Run
  priced?: boolean
  again?: NodeJS.Timeout
  said?: Estimate
  weighed?: Estimate
  more?: WeighMore | undefined
}

/**
 * The edit step under way, what it was charged so far, the paid requests its run ordered or took up, and what the engine
 * calls the budget gate let the step make were weighed at (`Session.#bought`).
 */
interface Bought {
  step: string
  charged: Cost[]
  taken: Set<string>
  calls: Estimate
}

/** The steps of a picture a run goes through, and what the first of them reads (`Session.#chainToRun`). */
interface ChainRun {
  p: ImageParams
  input: StepInput
  steps: Step[]
}

/** How a run goes through a picture's steps (`Session.#runChain`). */
interface ChainTerms {
  weighed: Estimate
  ordered?: Estimate | undefined
  named: RunPlaces
  free?: boolean
  collects?: boolean
  more?: WeighMore | undefined
}

/** The call that request `r` is, as one at a price nobody knows. */
const unpricedOf = ({ of, to, request }: PaidRequest): Unpriced => ({
  on: to?.backend ?? '',
  model: request?.model ?? '',
  task: request?.task ?? (of?.kind === 'step' ? 'image-to-image' : 'generate'),
  platform: to?.platform ?? '',
})

/** What `requests` were noted to cost, or that nobody knows it. */
const askedFor = (requests: PaidRequest[]): Estimate => ({
  cost: requests.flatMap((r) => r.cost ?? []),
  unpriced: requests.filter((r) => !r.cost).map(unpricedOf),
})

/** The id in 活动 of the run of picture `node` that `call` asked for, the same after a restart, and the two of such an id. */
const runEntry = (call: string, node: string): string => `${call}/${node}`
const callOfRun = (entry: string): [call: string, node: string] => [entry.slice(0, entry.indexOf('/')), entry.slice(entry.indexOf('/') + 1)]

/** The person whose request `r` is. */
const ownerOf = (r: PaidRequest): string => r.origin?.account ?? OWNER
const nameOf = (r: PaidRequest): string => r.origin?.accountName ?? ownerOf(r)

/** What of `recipe` an edit step draws with, as its requests are kept with it. */
function drawn({ prompt, negative, model, tier, vae, loras, sampler, scheduler, steps, cfg, shift }: Recipe): StepFrom['recipe'] {
  return { prompt, negative, model, tier, vae, loras, sampler, scheduler, steps, cfg, shift }
}

/** What a step reads of a result, the picture's own or a step's: a picture or a video, by its asset; sound has no edit steps. */
function stepInput(r: Result | StepResult): StepInput | null {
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
