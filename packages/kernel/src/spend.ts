/**
 * The one budget gate: every run starts here, whoever asks for it (the person at a page, the built-in agent, an
 * external agent over MCP), and so does any other spend, such as a plugin's call to its own platform. What it would add
 * to the project's spend is weighed against the budget and, for an actor other than the person, against what it was
 * allowed; past either, the person is asked, and only a yes starts it. The budget, the spend and the question are the
 * account's the request names: on a server, where several people spend in one project, each is held to their own.
 */
import { randomUUID } from 'node:crypto'
import { equal, type Actor, type ProjectDocument } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { callUnderWay } from './activity'
import { isPerson, OWNER } from './auth'
import type { Job } from './backend'
import { computeRefusal, runCompute, targetOf, type ComputeScope } from './computeTarget'
import type { Ledger } from './ledger'
import type { Aside, RunOrigin } from './runs'
import type { AgentMode } from './shared/agentMode'
import type { RunKind, RunState, TaskPlace } from './shared/api'
import type { AskAnswer, AskOrigin, AskRequest } from './shared/ask'
import { onColab } from './shared/calls/colab'
import type { ComputeTarget } from './shared/creation'
import { cardTitle, money, pastBudget, readImage, sumCosts, type Recipe } from './shared/image'
import { givesWay, type ShownPlaces, type ShownPrice } from './shared/places'
import { spaced } from './shared/reason'
import { KernelError } from './shared/rpc'
import { hasPicture } from './shared/shots'
import type { Hourly, Listed, StepsRun, Unpriced } from './shared/steps'

/** What a run is expected to cost. */
export interface Estimate {
  cost: Cost[]
  /** Its calls on a platform at a price nobody knows, one for each, which `cost` leaves out. */
  unpriced: Unpriced[]
  /** Its requests to models that charge by the hour, whose part of `cost` moves by itself. */
  hourly?: Hourly[]
  /** The backends it runs on, by id, whether they cost anything or not. */
  goes?: string[]
  /** The two parts of a generation's. */
  generation?: { making: Making; steps: Estimate }
}

/** What making a picture is expected to cost, and where it is made; no place while nothing offers its model. */
export interface Making extends Estimate {
  at?: Listed
}

export const NOTHING: Estimate = { cost: [], unpriced: [] }

/** A picture about to be added with the inputs of picture `on` and a recipe of its own. */
interface Planned {
  on: string
  recipe: Recipe
  /** What the page that asks said it costs, as `SpendRequest.prices` says it of those that are there. */
  price?: ShownPrice
}

/** What an agent's spend needs a yes to, in place of a question that holds it. */
export interface Need {
  title: string
  facts: string[]
  /** What it was weighed at, including the paid models' destinations and rates, not just the total. */
  price: Estimate & { rates?: Listed[] }
  /** The platforms it goes to, by name. */
  platforms: string[]
  /** Whether 自动 asks about it too, as 全部审核 does about every one. */
  always: boolean
  /** It goes, or may go, past the person's budget, which a yes to its price alone does not say. */
  past: boolean
}

/** How far an agent goes with a spend by itself. */
export interface Consent {
  /** 全部放行 is held to nothing, as a person with no budget is; 全部审核 is asked about every spend. */
  readonly mode: AgentMode
  /** It needs a yes for something besides what it costs. */
  readonly asks?: boolean
  /** A pending decision ends this call immediately, without waiting for a person to reply. */
  readonly immediate?: boolean
  /** Whether the person let it send to `platform`: a yes to what a task spends is to the platforms it named alone. */
  sends(platform: string): boolean
  /**
   * Gets the yes, and what the actor may spend from then on when that gives it more; rejects without one, at once or
   * once the person has answered, while which the spend holds its cost.
   */
  ask(need: Need): Promise<Allowance | undefined>
  /** Throws where the person said no to it since it was asked for, the last thing before it starts. */
  stands?(): void
  /** After approval, reserve the agent's request on disk. Signal that it started only after the final checks. */
  beforeSpend?: (() => Promise<() => void>) | undefined
}

/** Who spends, and how to ask them. */
export interface Spender {
  actor: Actor
  /** The agent turn or task it is part of, which what its runs spend is put down to with `actor`. */
  turn?: string
  /**
   * The person (`accountOf`) whose budget it weighs on, who is asked, and whose spend it adds to; the owner's when left
   * out, except on a server, which refuses it. `accountName` is their name, as the server's gateway gave it.
   */
  account?: string
  accountName?: string
  /** What spends it, by its id in 活动 (`RunOrigin.call`). */
  call?: string
  /** The page to ask; any page when left out. */
  client?: string
  /** The caller's end: once it aborts, the question about this request ends as `cancel` and nothing starts. */
  signal?: AbortSignal
  /** For an agent's: how far it goes by itself; the budget and its allowance alone say so when left out. */
  consent?: Consent
}

/**
 * A run of pictures or of their edit steps, for which `StepsRun` says which. A `free` one spends nothing, as the run
 * itself makes sure, so it is not weighed, and nobody is asked.
 */
export interface SpendRequest extends Spender, StepsRun {
  /** One preapproved take. Check the approved snapshot both before weighing it and after any budget question. */
  only?: { job: Job; check(): void }
  /** A user restriction, not an allowance: even approval or bypass cannot lift it. */
  compute?: ComputeScope
  /**
   * `held` lets the held runs of `nodes` go on (`RunState.paused`), each weighed as it does at what is left of it. One is
   * held to what was said of it as it was started, before what is said here (`shown`, `prices`).
   */
  kind: RunKind | 'held'
  nodes: string[]
  /**
   * Pictures about to be added, weighed with `nodes` as one, so a set the person declines is never added. Approved,
   * they get a grant that starts them, once added, without asking again.
   */
  planned?: Planned[]
  /** A grant an approval of planned pictures gave, for `nodes` that are those pictures now. */
  grant?: string
  /**
   * For a generation: orders new pictures though a job of theirs that was lost may be done (`Spending.lostJob`), as the
   * person asked for at a new picture's price.
   */
  anew?: true
  /**
   * For a generation: leaves out the pictures whose shot has one by the time their turn comes, or gets it of another card
   * (`hasPicture`), as somebody else may have made it since the person was shown that it had none.
   */
  missing?: true
  /**
   * Where the page that asks said the edit steps of each of `nodes` go and what each costs, by node. What it does not say
   * of a run the person starts was not shown, so their steps go nowhere there that costs.
   */
  shown?: Record<string, ShownPlaces>
  /**
   * But for edit steps: what that page said making each of `nodes` costs, without its edit steps, by node. A run the person
   * starts stops before each picture whose price was not shown, or is another by the time it is sent, also one started by
   * a `grant`, which answers the budget alone.
   */
  prices?: Record<string, ShownPrice>
}

/**
 * Money spent outside a run: a plugin's call to its own platform, a selection on a cloud model, what an engine call of
 * an edit step costs past what its run was weighed at. It is weighed as a run is, and what it is expected to cost counts as spent while it is
 * under way.
 */
export interface OutsideSpend extends Spender {
  kind: 'spend'
  /** What is done, in words for the person, such as 「选择物体」: the question names it, and so does the ledger. */
  title: string
  /** The pictures it is done to. */
  targets?: string[]
  /** Waits until `estimate` can tell all of it, before its turn to be weighed; left out where it always can. */
  priceable?(signal: AbortSignal): Promise<void>
  /** About what it will cost; asked for only when the spend is weighed, as a run's estimate is. */
  estimate(): Promise<Cost[]>
  /** The calls the estimate leaves out as nobody knows their price, once it is made; none when left out. */
  unpriced?(): Unpriced[]
  /** What the estimate is made of, such as a machine's start and its idle wait, which a question lists in its place. */
  parts?: { label: string; cost: Cost[] }[]
  /**
   * The picture whose run under way this is more of, and what that run was weighed at, which counts as what it has to
   * come: what it would be estimated at now holds this already. With no `weighed`, this is all the run costs
   * (`WeighMore.whole`): its actor's runs that are weighed so in their turn are then left out, and of the others only
   * those being made count against the allowance. `unplanned` is for a call the run may not have planned, which is held
   * beside the run while the person is asked, as what the run would be estimated at need not hold it.
   */
  more?: { node: string; weighed?: Estimate; unplanned?: true }
  /** For one made by a run under way: how the person is asked about it, so that the question holds up no other run. */
  aside?: Aside
  /**
   * Does it, once approved, and answers what it cost, which the ledger records: undefined when that is not known, for
   * the estimate, and none when something else records it, as a run records its own engine calls.
   */
  spend(): Promise<Cost[] | undefined>
}

/** What a caller fills in of an outside spend, which whoever hands it to the gate adds the spender to. */
export type Spend = Omit<OutsideSpend, keyof Spender>

/**
 * What an actor other than the person may spend without asking, such as a turn's approved plan or an MCP token's cap.
 * The gate counts the actor's runs still under way against it as spent, at what they will cost.
 */
export interface Allowance {
  cap: Cost
  /** The paid backends and rates covered by an agent task's approvals. */
  rates?: Listed[]
  /** What the actor has spent of it, as the ledger has it, including what its runs under way have spent so far. */
  used(): Cost[]
}

/**
 * How a run that waited in the queue is weighed again as it is sent, for who started it. What nobody can weigh is not
 * free: it may cost more by then than was known when it was asked for, as when its platform was starting again.
 */
export interface WeighMore {
  /**
   * Whether all of the run is weighed, as it is when nobody was asked about it: it fitted in what its actor may spend,
   * which the runs before it may have used up since, costing more than expected.
   */
  whole: boolean
  /**
   * Weighs `past`, what a run of `node` costs past what it was `weighed` at, or all it costs when that is left out;
   * rejects with why it may not go on.
   */
  weigh(node: string, weighed: Estimate | undefined, past: Estimate, signal: AbortSignal, aside: Aside): Promise<unknown>
}

/** The job snapshots and terms of one approved press. Runs not priced in advance have no entry in `jobs`. */
export interface GenerationTerms {
  weighed: ReadonlyMap<string, Estimate>
  jobs: ReadonlyMap<string, Job | string>
  waiting: ReadonlySet<string>
  anew?: boolean
  missing?: boolean
  shown?: Record<string, ShownPlaces>
  prices?: Record<string, ShownPrice | null>
  more?: WeighMore
}

export interface StepTerms {
  weighed: Estimate
  how: StepsRun
  shown?: ShownPlaces
  more?: WeighMore
}

/** A run weighed again in full has no prior agreement to count against the budget. */
export const agreedCost = (at: Estimate, more?: WeighMore): Cost[] | null | undefined => more && (more.whole ? null : at.cost)

/** What the gate reads of the open project, and how it starts runs there; the session is one. */
export interface Spending {
  readonly bus: { readonly document: ProjectDocument }
  readonly runs: {
    states(): RunState[]
    origin(node: string): RunOrigin | undefined
    /**
     * What the person said yes to for the run waiting for `node`; null when nobody was asked, so that it is weighed whole
     * as it is sent (`WeighMore.whole`), and undefined for one nothing weighs again, as after a restart.
     */
    agreed(node: string): Cost[] | null | undefined
  }
  readonly ledger: Pick<Ledger, 'add' | 'spentBy' | 'total' | 'outsideRuns'>
  /** What a generation of `node` would be sent as now, or why it would not run, as the backends are for `account`. */
  job(node: string, account: string | undefined): Job | string
  /** Recheck the actual job snapshots before asking for money and again before releasing the queue. */
  checkCompute?(target: ComputeTarget, request: SpendRequest, terms: Pick<GenerationTerms, 'weighed' | 'jobs' | 'waiting'>): void
  /** The request a generation of `node` for `account` would wait for in place of ordering another, at no cost. */
  lostJob(node: string, account: string | undefined): string | undefined
  /** Who else has paid for what a run of `kind` would make of `nodes` and can still fetch it, by name. */
  othersJobs(nodes: string[], kind: RunKind | 'held', account: string | undefined, document?: ProjectDocument): string[]
  /**
   * What a run of `node` for `account` would cost, with `recipe` in place of its own when given, or of its edit steps
   * that `how` asks for; without `how`, what its run of them under way has still to make. Of its `held` run, what is
   * left of it, refused while its price is not known yet. The steps go where the person was `shown` they go; a picture
   * that would stop as it costs more than the `price` they were shown costs that at most.
   */
  estimate(
    node: string,
    kind: RunKind | 'held',
    account: string | undefined,
    recipe?: Recipe,
    how?: StepsRun,
    shown?: ShownPlaces,
    price?: ShownPrice | null,
    document?: ProjectDocument,
  ): Promise<Estimate>
  /**
   * Waits until what a generation with `recipe` for `account` costs can be told; refuses when that takes too long
   * (`Backends.priceable`).
   */
  priceable(recipe: Recipe, account: string | undefined, signal: AbortSignal): Promise<void>
  /** What the run under way for `node` has put down in the ledger so far. */
  charged(node: string): Cost[]
  /**
   * What each request still open at its platform may cost that no run under way waits for, and who sent it; without a
   * `cost`, nobody knows its price.
   */
  openCosts(): { origin?: RunOrigin; cost?: Cost }[]
  /**
   * Makes pictures `nodes` again for `origin`, each with its edit steps after it; `weighed` is what the gate weighed
   * each at, by node, which its steps' engine calls use up of what its pictures did not, and `jobs` the jobs it weighed
   * (`job`), which are sent as they were. Those of `waiting` it weighed at nothing, as they wait for a job that was lost:
   * with that gone, nothing is ordered in its place. `anew` orders pictures whatever was lost. `shown`
   * is where the person was told the steps go, by node, and `prices` what they were told each picture costs, for those
   * held to that. With `more`, each is weighed again as it is sent, and with `missing` it is left out then when its shot
   * has a picture.
   */
  generate(nodes: string[], origin: RunOrigin, terms: GenerationTerms): void
  /**
   * Runs `node`'s edit steps that `how` asks for, for `origin`; `weighed` is what the gate weighed them at, which their
   * engine calls use up. `shown` is where the person was told they go; a run of `node` that gives way to that ends for
   * this one. With `more`, one whose whole is weighed again is as it starts.
   */
  runSteps(node: string, origin: RunOrigin, terms: StepTerms): void
  /**
   * Lets those of the held runs of `nodes` go that `account` started; `weighed` is what the gate weighed each at. With
   * `more`, each is weighed again as it is sent. `said` is what the person was told it costs, as `generate` takes it.
   */
  continueRuns(
    nodes: string[],
    account: string | undefined,
    weighed: Map<string, Estimate>,
    more?: WeighMore,
    said?: { shown?: Record<string, ShownPlaces>; prices?: Record<string, ShownPrice | null> },
  ): void
}

export interface SpendOptions {
  /** The open project's session; throws when none is open. */
  session(): Spending
  /** The budget of the person `account`. */
  budget(account: string): Cost | null
  /** Whether the person `account` chose for its task the place `call` goes to, at a price nobody knew; left out, they never have. */
  agreed?(account: string, call: Unpriced): boolean
  /**
   * Whether this is a server's gate, where several people spend in one project: a request must name its account, and
   * what each person has spent, has under way and is asked about is weighed against their own budget only.
   */
  accountNeeded?: boolean
  ask(request: AskRequest, signal?: AbortSignal): Promise<AskAnswer>
  /** The name of the platform that backend `id` is; undefined for an engine of the person's own machines. */
  platform?(id: string): string | undefined
  /** Reports a spend the ledger could not write to disk; it counts all the same. */
  warn(message: string): void
}

/** How much above its estimate a cap starts, since an estimate is only about what a run will cost. */
export const HEADROOM = 1.2

/**
 * `amount` rounded up to a cent, so a cap is never below the estimate it is offered for, however small. The product is
 * cut to 12 digits first, so the noise of binary fractions (1.85 × 1.2 × 100 = 222.00000000000003) does not add a cent.
 */
export const upToCent = (amount: number): number => Math.ceil(Number((amount * 100).toPrecision(12))) / 100

/** How long a grant for planned pictures lasts: they are added and started right after the approval. */
const GRANT_MS = 60_000

const VERB: Record<SpendRequest['kind'], string> = { generate: '生成', steps: '运行', held: '继续' }
const verbOf = (request: SpendRequest | OutsideSpend) => (request.kind === 'spend' ? request.title : VERB[request.kind])

/** What `request` does, by how much it is of: a picture by its name, several by their number. */
function deed(request: SpendRequest | OutsideSpend, session: Pick<Spending, 'bus'>, verb: string): string {
  const cards = request.kind === 'spend' ? (request.targets ?? []) : request.nodes
  const planned = request.kind === 'spend' ? [] : (request.planned ?? [])
  const pictures = cards.map((id) => readImage(session.bus.document.nodes[id]))
  if (cards.length + planned.length > 1 && request.kind !== 'spend') {
    if (request.kind !== 'generate') return `${verb} ${cards.length} 张卡片${request.kind === 'steps' ? '的编辑步骤' : ''}`
    const recipes = [...pictures.map((p) => p?.recipe), ...planned.map(({ recipe }) => recipe)]
    return `${verb} ${recipes.reduce((sum, recipe) => sum + (recipe?.count ?? 1), 0)} ${recipes.some((r) => r?.output === 'video') ? '段' : '张图'}`
  }
  const [p] = cards.length ? pictures : planned.map(({ on }) => readImage(session.bus.document.nodes[on]))
  return `${verb}${p?.name ? `「${cardTitle(session.bus.document, p)}」` : ''}`
}

/** 「Codex 想生成 3 张图」. */
const wants = (agent: string, what: string): string => `${spaced(agent)}想${what}`

/** Why a run did not start, by how its question ended. */
const REFUSED: Record<Exclude<AskAnswer['action'], 'accept'>, string> = {
  decline: '没有同意这笔花费',
  cancel: '已取消花费确认',
  timeout: '花费确认超时',
  unavailable: '需要确认花费，打开 PiCreation 后重试',
}

const list = (costs: Cost[]) => sumCosts(costs).map(money).join(' + ')

/** Whether `costs` come to no more than `cap` in each currency; any amount in a currency `cap` does not name is too much. */
function within(cap: Cost[], costs: Cost[]): boolean {
  const caps = sumCosts(cap)
  return sumCosts(costs).every((c) => c.amount <= (caps.find((k) => k.currency === c.currency)?.amount ?? 0) + 1e-9)
}

/** What is left of `costs` once `paid` is taken off, per currency, never below nothing. */
export const unpaid = (costs: Cost[], paid: Cost[]): Cost[] =>
  sumCosts(costs).map((c) => ({
    ...c,
    amount: Math.max(0, c.amount - (sumCosts(paid).find((p) => p.currency === c.currency)?.amount ?? 0)),
  }))

const samePlace = (a: TaskPlace, b: TaskPlace) => a.on === b.on && a.model === b.model

/** A task cap covers other models at the same provider, not a move or a higher tariff hidden by a shorter run. */
export function ratesCover(agreed: readonly Listed[], now: readonly Listed[]): boolean {
  return now.every((at) => {
    if (!agreed.some((a) => samePlace(a, at))) return agreed.some((a) => a.on === at.on)
    return agreed.some(
      (a) =>
        samePlace(a, at) &&
        (at.prices.length
          ? at.prices.every((p) =>
              a.prices.some((old) => old.per === p.per && old.tier === p.tier && old.currency === p.currency && old.amount >= p.amount),
            )
          : !a.prices.length),
    )
  })
}

/**
 * What `asked` comes to past what was `agreed` to, and what it leaves of that. As many requests at the same price by
 * the hour were agreed to, whatever one is expected to take by now.
 */
export function beyond(agreed: Estimate, asked: Estimate): { past: Estimate; left: Estimate } {
  const hourly = (agreed.hourly ?? []).map((h) => ({ ...h }))
  let [room, cost] = [agreed.cost, asked.cost]
  const times = (each: Cost, n: number): Cost[] => [{ ...each, amount: each.amount * n }]
  for (const { requests, each, ...at } of asked.hourly ?? []) {
    const same = hourly.find((h) => samePlace(h, at) && equal(h.prices, at.prices) && h.requests >= requests)
    if (!same) continue
    same.requests -= requests
    room = unpaid(room, times(same.each, requests))
    cost = unpaid(cost, times(each, requests))
  }
  const unpriced = [...agreed.unpriced]
  const unknown = asked.unpriced.filter((call) => {
    const known = unpriced.findIndex((u) => samePlace(u, call))
    if (known >= 0) unpriced.splice(known, 1)
    return known < 0
  })
  const past = unpaid(cost, room).filter((c) => c.amount > 1e-9)
  return { past: { cost: past, unpriced: unknown }, left: { cost: unpaid(room, cost), unpriced, hourly } }
}

/**
 * What is still to come of a run's estimate once it was `charged` so much. What a generation was charged is taken off
 * its pictures alone: one at a price nobody knew may cost any amount, and all of its edit steps come after them.
 */
export function toCome({ cost, generation }: Estimate, charged: Cost[]): Cost[] {
  const steps = generation?.steps.cost ?? []
  return [...unpaid(unpaid(cost, steps), charged), ...steps]
}

/** What an actor may still spend of its allowance; what it spent in other currencies cannot be weighed against it. */
const left = ({ cap, used }: Allowance): Cost[] => [
  { ...cap, amount: cap.amount - used().reduce((sum, c) => sum + (c.currency === cap.currency ? c.amount : 0), 0) },
]

/** Who asks, in words for the person, when `actor` needs their yes, about the picture `node`. */
export function origin(actor: Actor, node: string | undefined): AskOrigin {
  const at = node === undefined ? {} : { node }
  if (isPerson(actor)) return { kind: 'budget', label: '预算', ...at }
  if (actor.startsWith('external:')) return { kind: 'external', label: callUnderWay.getStore()?.agent ?? '外部 Agent', ...at }
  if (actor.startsWith('plugin:')) return { kind: 'plugin', label: '插件', ...at }
  return { kind: 'agent', label: 'Agent', ...at }
}

/** What a request holds of its account's budget, and of its actor's allowance, before its runs are under way. */
interface Hold {
  actor: Actor
  account: string
  cost: Cost[]
  unpriced: Unpriced[]
}

/** A second submit can come through a different tool or an approval continuation. Fetching an existing job is not one. */
function pictureOrder(session: Spending, request: SpendRequest | OutsideSpend, { each, jobs, waiting }: Priced) {
  if (request.kind !== 'generate' || typeof request.compute !== 'object') return
  const limit = request.compute.pictures
  if (!limit) return
  let count = 0
  for (const node of each.keys()) {
    if (waiting.has(node) || (!request.anew && session.lostJob(node, request.account) !== undefined)) continue
    const job = jobs.get(node) ?? session.job(node, request.account)
    if (typeof job === 'string') throw new KernelError('refused', job)
    if (job.recipe.output === 'image') count += job.recipe.count
  }
  if (limit.remaining !== undefined && count > limit.remaining)
    throw new KernelError(
      'refused',
      limit.remaining === 1
        ? '本次只允许生成一张，请只提交一张。'
        : limit.remaining > 0
          ? `本次最多还可生成 ${limit.remaining} 张，请调整数量。`
          : '不能再生成。请先说明需要调整的地方，等用户明确要求重画。',
    )
  return { limit, count }
}

/** A preview uses these cards and counts earlier runs of the batch without reserving real funds. */
interface Draft {
  document: ProjectDocument
  spent?: Cost[] | undefined
}

/** What planned pictures were approved at, and whether the person said yes to it (`Priced.agreed`). */
interface Grant extends Hold, Estimate {
  agreed: boolean
  expires: number
}

/**
 * What a request would cost: its own pictures, each of them by its id, and its planned pictures; for a generation, the
 * jobs of its own pictures that were priced, by id, and those that wait for a job that was lost.
 */
interface Estimated {
  own: Estimate
  each: Map<string, Estimate>
  more: Estimate
  jobs: Map<string, Job | string>
  waiting: ReadonlySet<string>
}

/** What a weighing priced besides its total; `each` has every picture it lets start, `agreed` whether the person said yes to it. */
type Priced = Omit<Estimated, 'own'> & { agreed?: boolean }
/** Of a request that is not weighed, which may start all its `nodes`, those of `waiting` as a wait for a lost job. */
const notWeighed = (nodes: string[] = [], waiting: ReadonlySet<string> = new Set()): Priced => ({
  each: new Map(nodes.map((node) => [node, NOTHING])),
  more: NOTHING,
  jobs: new Map(),
  waiting,
})
export function together(parts: Estimate[]): Estimate {
  const hourly = parts.flatMap((p) => p.hourly ?? [])
  const goes = [...new Set(parts.flatMap((p) => p.goes ?? []))]
  return {
    cost: parts.flatMap((p) => p.cost),
    unpriced: parts.flatMap((p) => p.unpriced),
    ...(hourly.length ? { hourly } : {}),
    ...(goes.length ? { goes } : {}),
  }
}

/** The pictures of `request` whose run now would wait for a job that was lost. */
const waitsOf = (session: Spending, request: SpendRequest | OutsideSpend): string[] =>
  request.kind === 'generate' && !request.anew ? request.nodes.filter((node) => session.lostJob(node, request.account) !== undefined) : []

/**
 * A request weighed: it may start, or the person is asked first. `adds` is what it was weighed at, none when it was not
 * weighed, `each` that by picture, `more` what its planned pictures cost, and `jobs` and `waiting` how it was priced.
 */
type Weighed = ({ ask: null; adds: Cost[] } | { ask: () => Promise<Allowance | undefined>; hold: Hold }) & Priced

export class SpendGate {
  readonly #options: SpendOptions
  /** Grants for planned pictures, each holding what it was given until it is used or runs out. */
  readonly #grants = new Map<string, Grant>()
  /** Requests the person is being asked about, each holding what it would spend until they answer. */
  readonly #asking = new Set<Hold>()
  /** Outside spends under way, each holding its estimate until what it cost is in the ledger. */
  readonly #spending = new Set<Hold>()
  /** For each request not weighed yet, the pictures other requests have under way since it was made. */
  readonly #meanwhile = new Set<Set<string>>()
  /** The weighing of the request before, which the next one waits for. */
  #turn: Promise<unknown> = Promise.resolve()

  constructor(options: SpendOptions) {
    this.#options = options
  }

  /** About what `request` would add to the project's spend. */
  async estimate(request: SpendRequest): Promise<Estimate> {
    const session = this.#options.session()
    const waits = waitsOf(session, request)
    await this.#priceable(session, request, waits)
    const { own, more } = await this.#estimate(session, request, waits)
    return together([own, more])
  }

  /**
   * What `request` of an agent that may spend `allowance` would need a yes to now, asking nobody and holding nothing; null
   * when it would start nothing.
   */
  async quote(request: SpendRequest, allowance?: Allowance, preview?: Draft & Pick<Consent, 'sends' | 'asks'>): Promise<Need | null> {
    const session = this.#options.session()
    const draft = preview ?? { document: session.bus.document }
    const waits = waitsOf(session, request)
    await this.#priceable(session, request, waits, draft.document)
    let need: Need | null = null
    // 全部审核 tells us the price and destinations even when 自动 would let the run through (`always`).
    const consent: Consent = {
      mode: 'review',
      sends: preview?.sends ?? (() => allowance !== undefined),
      asks: preview?.asks ?? false,
      ask: async (n) => void (need = n),
    }
    const weighed = await this.#inTurn(() => this.#weigh(session, { ...request, consent }, allowance, waits, draft))
    if (weighed.each.size) await weighed.ask?.()
    return need
  }

  /**
   * What the project in `session`, the open one when left out, has spent so far, as its ledger has it: what is written
   * down there stays spent, whatever happens to the pictures that record it. On a server it is what the person
   * `account` spent.
   */
  spent(account: string, session: Spending = this.#options.session()): Cost[] {
    return this.#options.accountNeeded ? session.ledger.spentBy(account) : session.ledger.total()
  }

  /** The part of `spent` outside runs (`Ledger.outsideRuns`): on a server, what the person `account` spent there. */
  outsideRuns(account: string, session: Spending = this.#options.session()): Cost[] {
    return session.ledger.outsideRuns(this.#options.accountNeeded ? account : undefined)
  }

  /**
   * Starts `request`'s runs once approved, in the project that was open when they were weighed; otherwise refuses with
   * the reason, in words for the person. Approving and starting are one step, so whatever is weighed next sees these
   * runs under way. Returns the grant for its planned pictures. An outside spend is done the same way, and this settles
   * once it is done and what it cost is in the ledger.
   */
  async run(request: SpendRequest | OutsideSpend, allowed?: Allowance): Promise<{ grant?: string }> {
    let allowance = allowed
    const verb = verbOf(request)
    if (this.#options.accountNeeded && request.account === undefined)
      throw new KernelError('unavailable', `未${verb}：没有指明花费记在谁名下`)
    const session = this.#options.session()
    const held = request.kind === 'spend' ? undefined : heldByOthers(session, request)
    if (held !== undefined) throw new KernelError('forbidden', `未${verb}：${held}`)
    const { actor, turn, account, accountName, call } = request
    const origin: RunOrigin = {
      actor,
      ...(turn === undefined ? {} : { turn }),
      ...(account === undefined ? {} : { account }),
      ...(accountName === undefined ? {} : { accountName }),
      ...(call === undefined ? {} : { call }),
    }
    const weigh: WeighMore['weigh'] = (node, weighed, past, signal, aside) =>
      this.run(
        {
          ...origin,
          kind: 'spend',
          title: verb,
          targets: [node],
          signal,
          more: { node, ...(weighed ? { weighed } : {}) },
          aside,
          estimate: async () => past.cost,
          unpriced: () => past.unpriced,
          // The run itself records what it costs.
          spend: async () => [],
        },
        allowance,
      )
    // Read before it waits, for a platform or for its turn: a job that arrives meanwhile leaves nothing to wait for, and is
    // no reason to order another; nor is a picture that another request makes meanwhile.
    const waits = waitsOf(session, request)
    const made = new Set(goingStates(session, request).map((r) => r.node))
    this.#meanwhile.add(made)
    let outside: Promise<void> | undefined
    const start = (adds: Cost[], priced: Priced, began?: () => void, given?: Allowance) => {
      const { each, jobs, waiting, agreed } = priced
      allowance = given ?? allowance
      // Stopped while it was priced, waited for its turn or was asked about, it orders nothing: this is the last step before.
      request.signal?.throwIfAborted()
      request.consent?.stands?.()
      // The person agreed to spend on the project they were shown, not on one opened while they were asked.
      if (this.#options.session() !== session) throw new KernelError('refused', `未${verb}：询问期间打开了另一个项目`)
      const more = unheld(request) ? undefined : { whole: allowance !== undefined && !agreed, weigh }
      // Not all of `request.nodes`: one queued or running was left out of the weighing, and may have ended since.
      const nodes = [...each.keys()]
      if (request.kind !== 'spend' && request.only) {
        const { job, check } = request.only
        check()
        if (nodes.length !== 1 || nodes[0] !== job.node || waiting.size) throw new KernelError('conflict', '生成任务已变，请先查看原任务')
        // A person without a project budget normally starts from the current card, without a priced snapshot.
        if (request.kind === 'generate') jobs.set(job.node, job)
      }
      const told = <T>(of: (request: SpendRequest, node: string) => T | undefined): Record<string, T> =>
        Object.fromEntries(
          nodes.flatMap((node) => {
            const said = request.kind === 'spend' ? undefined : of(request, node)
            return said === undefined ? [] : [[node, said]]
          }),
        )
      // Debit the approved snapshots, not a later edit or a declined quote. No await before the actual submission.
      const order = pictureOrder(session, request, priced)
      began?.()
      if (order) {
        order.limit.ordered += order.count
        if (order.count && order.limit.firstBatchOnly) order.limit.remaining = 0
        else if (order.limit.remaining !== undefined) order.limit.remaining -= order.count
      }
      if (request.kind === 'spend') outside = this.#spend(session, request, adds)
      else if (request.kind === 'held')
        session.continueRuns(nodes, request.account, each, more, { shown: told(shownOf), prices: told(priceOf) })
      else if (request.kind === 'steps')
        for (const [node, weighed] of each) session.runSteps(node, origin, { weighed, how: request, shown: shownOf(request, node), more })
      else if (nodes.length) {
        session.generate(nodes, origin, {
          weighed: each,
          jobs,
          waiting,
          anew: request.anew,
          missing: request.missing,
          shown: told(shownOf),
          prices: told(priceOf),
          more,
        })
        for (const others of this.#meanwhile) for (const node of nodes) others.add(node)
      }
    }
    try {
      await this.#priceable(session, request, waits)
      const granted = await this.#approve(session, request, waits, made, allowance, start)
      await outside
      return granted
    } finally {
      this.#meanwhile.delete(made)
    }
  }

  /**
   * Does outside spend `request`, approved at `adds`, holding that as spent until what it cost is in `session`'s
   * ledger, so no request weighed meanwhile finds the room it takes.
   */
  async #spend(session: Spending, request: OutsideSpend, adds: Cost[]): Promise<void> {
    const hold: Hold = { actor: request.actor, account: whose(request), cost: adds, unpriced: request.unpriced?.() ?? [] }
    this.#spending.add(hold)
    try {
      const actual = await request.spend()
      // A spend that was not weighed, as one of the person's with no budget is not, has no estimate yet.
      const cost = sumCosts(actual ?? (adds.length ? adds : await request.estimate()))
      if (!cost.length) return
      const { actor, turn, account, call, title, targets } = request
      session.ledger
        .add({
          at: Date.now(),
          actor,
          ...(turn === undefined ? {} : { turn }),
          ...(account === undefined ? {} : { account }),
          ...(call === undefined ? {} : { call }),
          kind: 'tool',
          title,
          ...(targets?.length ? { targets } : {}),
          cost,
          estimated: actual === undefined,
        })
        .catch((error: unknown) => this.#options.warn(`could not write down in the ledger what ${title} spent: ${String(error)}`))
    } finally {
      this.#spending.delete(hold)
    }
  }

  /**
   * Waits until `request` can be priced, where that is weighed, for the person only with a budget: until each model of
   * the generations it asks for can. Not in the turn of its weighing, where it would hold up every other request. Those
   * of `waits` wait for a job that was lost, at no cost.
   */
  async #priceable(
    session: Spending,
    request: SpendRequest | OutsideSpend,
    waits: string[],
    document = session.bus.document,
  ): Promise<void> {
    if (request.consent?.mode === 'bypass' || (isPerson(request.actor) && !this.#options.budget(whose(request)))) return
    const signal = request.signal ?? new AbortController().signal
    if (request.kind === 'spend') return request.priceable?.(signal)
    // Edit steps wait as they come to each engine call, which is weighed then, and a held run is refused meanwhile.
    if (request.kind !== 'generate') return
    const { nodes, planned = [], account } = request
    const fresh = nodes.filter((node) => !waits.includes(node))
    const own = fresh.flatMap((node) => readImage(document.nodes[node])?.recipe ?? [])
    const recipes = [...own, ...planned.map((p) => p.recipe)]
    await Promise.all(recipes.map((recipe) => session.priceable(recipe, account, signal)))
  }

  /**
   * What `request`'s own pictures, then its planned ones, would cost; for an outside spend, its estimate. Those of
   * `asked`, which only waited for a lost job as it was asked for (`waitsOf`), still cost nothing once that job came.
   */
  async #estimate(session: Spending, request: SpendRequest | OutsideSpend, asked: string[], draft?: ProjectDocument): Promise<Estimated> {
    if (request.kind === 'spend') {
      const cost = (await request.estimate()).filter((c) => c.amount > 0)
      return { ...notWeighed(), own: { cost, unpriced: request.unpriced?.() ?? [] } }
    }
    const { kind, planned = [] } = request
    request.only?.check()
    const fresh = startsOf(session, request)
    // Taken in the same step as the estimates below read the document, so the jobs queued are the ones priced.
    const jobs = new Map(kind === 'generate' && !draft ? fresh.map((node) => [node, session.job(node, request.account)]) : [])
    const waiting = new Set([...asked, ...waitsOf(session, request)])
    const [own, more] = await Promise.all([
      Promise.all(
        fresh.map(async (node) =>
          waiting.has(node)
            ? NOTHING
            : session.estimate(node, kind, request.account, undefined, request, shownOf(request, node), priceOf(request, node), draft),
        ),
      ),
      Promise.all(
        planned.map(({ on, recipe, price }) =>
          session.estimate(on, 'generate', request.account, recipe, undefined, undefined, agreedPrice(request, price), draft),
        ),
      ),
    ])
    return { own: together(own), each: new Map(fresh.map((node, i) => [node, own[i] ?? NOTHING])), more: together(more), jobs, waiting }
  }

  /**
   * Weighs `request` and calls `start` the moment it may run. Requests are weighed one after another, each once the one
   * before has started or holds its cost while the person is asked: weighed side by side, two runs could each fit in
   * room left for one. The question is asked outside that order, so a person slow to answer holds up no other run.
   * Pictures that were `made` while it waited are left out, as those under way are: they would be paid again. So are those
   * `request.missing` leaves out.
   * Refuses with the reason; answers the grant for its planned pictures.
   */
  async #approve(
    session: Spending,
    request: SpendRequest | OutsideSpend,
    waits: string[],
    made: ReadonlySet<string>,
    allowance: Allowance | undefined,
    start: (adds: Cost[], priced: Priced, began?: () => void, given?: Allowance) => void,
  ): Promise<{ grant?: string }> {
    const before = request.consent?.beforeSpend
    const check = ({ each, jobs, waiting }: Priced) => {
      if (request.kind === 'spend' || !each.size) return
      const target = targetOf(request.compute)
      if (!target) return
      if (!session.checkCompute) throw computeRefusal(target)
      session.checkCompute(target, request, { weighed: each, jobs, waiting })
    }
    const isDone = (node: string) => {
      if (made.has(node) || request.kind !== 'generate' || !request.missing) return made.has(node)
      const going = session.runs.states().filter((run) => run.state === 'running' || (run.state === 'queued' && !run.paused))
      return hasPicture(session.bus.document, node, new Set(going.map((run) => run.node)))
    }
    const approved = (adds: Cost[], priced: Priced, began?: () => void, given?: Allowance) => {
      // A run can start and finish while this decision is waiting, even after its price was checked.
      if (request.kind === 'generate') for (const node of priced.each.keys()) if (isDone(node)) priced.each.delete(node)
      check(priced)
      if (request.kind !== 'spend' && request.compute) runCompute.run(request.compute, start, adds, priced, began, given)
      else start(adds, priced, began, given)
      const { more, agreed = false } = priced
      return more.cost.length || more.unpriced.length ? { grant: this.#grant(request.actor, whose(request), more, agreed) } : {}
    }
    const decide = async (weighed: Extract<Weighed, { hold: Hold }>) => {
      let given: Allowance | undefined
      const ask = async () => {
        given = await weighed.ask()
      }
      await (request.kind === 'spend' && request.aside ? request.aside(ask) : ask())
      return approved(weighed.hold.cost, { ...weighed, agreed: true }, before && (await before()), given)
    }
    const weighed = await this.#inTurn(async () => {
      const left = request.kind === 'generate' ? { ...request, nodes: request.nodes.filter((node) => !isDone(node)) } : request
      if (left.kind === 'generate' && !left.nodes.length && !left.planned?.length)
        return approved([], notWeighed(), before && (await before()))
      const w = await this.#weigh(session, left, allowance, waits)
      if (!w.ask) return approved(w.adds, w, before && (await before()))
      check(w)
      pictureOrder(session, request, w)
      // Consume a stored yes and submit in the same turn. A concurrent retry must see the order, not a spent yes.
      if (request.kind === 'generate' && request.consent?.immediate) return decide(w)
      this.#asking.add(w.hold)
      return w
    })
    if (!('hold' in weighed)) return weighed
    try {
      return await decide(weighed)
    } finally {
      this.#asking.delete(weighed.hold)
    }
  }

  /** Runs `weigh` once every request weighed before it has been. */
  #inTurn<T>(weigh: () => Promise<T>): Promise<T> {
    const turn = this.#turn.then(weigh)
    // The next request waits for this weighing however it ends; this request's caller hears how it ended from `turn`.
    this.#turn = turn.then(
      () => undefined,
      () => undefined,
    )
    return turn
  }

  async #weigh(
    session: Spending,
    request: SpendRequest | OutsideSpend,
    allowance: Allowance | undefined,
    waits: string[],
    draft?: Draft,
  ): Promise<Weighed> {
    const { consent } = request
    // A free run spends nothing, as the run itself makes sure (`Spending.runSteps`), so there is nothing to weigh; an
    // agent in 全部审核 needs a yes to it all the same.
    const review = consent?.mode === 'review'
    if (request.kind === 'steps' && request.free) {
      const none = notWeighed(request.nodes)
      const always = consent?.asks === true
      const ask = review || always ? consent?.ask : undefined
      if (!ask) return { ask: null, adds: [], ...none }
      const need = { title: verbOf(request), facts: [], price: NOTHING, platforms: [], always, past: false }
      return { ask: () => ask(need), hold: { actor: request.actor, account: whose(request), cost: [], unpriced: [] }, ...none }
    }
    if (consent?.mode === 'bypass')
      return { ask: null, adds: [], ...notWeighed(request.kind === 'spend' ? [] : startsOf(session, request), new Set(waits)) }
    const user = isPerson(request.actor)
    const account = whose(request)
    const budget = this.#options.budget(account)
    const others = request.kind === 'spend' ? [] : session.othersJobs(request.nodes, request.kind, request.account, draft?.document)
    // With no budget the person is held to nothing, so nothing is checked: a check can take seconds.
    if (user && !budget && !others.length)
      return { ask: null, adds: [], ...notWeighed(request.kind === 'spend' ? [] : request.nodes, new Set(waits)) }
    const { own, each, more, jobs, waiting } = await this.#estimate(session, request, waits, draft?.document)
    const { cost, unpriced, hourly = [] } = together([own, more])
    // A platform may say a call costs 0.
    const adds = cost.filter((c) => c.amount > 0)
    // The person at a page read 价格未知 on what they pressed, and with no budget that is enough. A budget cannot be held to
    // a price nobody knows, nor can what an agent or a plugin was allowed, which name a platform for the person.
    const unweighed = user && !budget ? [] : unpriced
    const free = !adds.length && !unweighed.length && !others.length
    const platforms = consent ? this.#platforms([own, more], unpriced) : []
    const rates: Listed[] = []
    if (consent && request.kind === 'generate' && adds.length) {
      for (const { generation } of each.values()) {
        const at = generation?.making.cost.length && generation.making.at
        if (at && !rates.some((old) => samePlace(old, at))) rates.push(at)
      }
    }
    const repriced = !!allowance?.rates && !ratesCover(allowance.rates, rates.length ? rates : hourly)
    /** Whether an agent's spend needs a yes that neither the budget nor its allowance asks for, and in 自动 too. */
    const always = !!consent && (consent.asks === true || repriced || platforms.some((platform) => !consent.sends(platform)))
    const must = always || consent?.mode === 'review'
    const needs = (facts: string[], also: boolean, over: boolean) => async (): Promise<Allowance | undefined> => {
      const sent = platforms.length ? [`图片和提示词会发送到 ${platforms.join('、')}`] : []
      return consent?.ask({
        title: verbOf(request),
        facts: [...facts.filter(Boolean), ...sent, ...(repriced ? ['运行位置或费率已超出上次确认的范围'] : [])],
        price: { cost: adds, unpriced: unweighed, hourly, ...(rates.length && { rates }) },
        platforms,
        always: always || also,
        past: over,
      })
    }
    const holding = { actor: request.actor, account, unpriced }
    // A free run needs no grant either: weighed again once added, its pictures are still free.
    if (free && must) return { ask: needs([], false, false), hold: { ...holding, cost: [] }, each, more: NOTHING, jobs, waiting }
    if (free && !must) return { ask: null, adds, each, more: NOTHING, jobs, waiting }
    const grant =
      !draft && request.kind !== 'spend' && request.grant !== undefined
        ? this.#use(request.grant, request.actor, { cost: adds, unpriced: unweighed, hourly })
        : undefined
    if (grant) return { ask: null, adds, each, more: NOTHING, jobs, waiting, agreed: grant.agreed }
    // What runs under way will cost is as good as spent, though it is in no result yet; so is what is held for runs
    // approved but not added yet, or waiting on the person, and what a request whose end is not known may cost, such as
    // one called off that its platform never said it cancelled. All are read in one step with what is spent, before the
    // estimates are awaited: a question answered meanwhile moves its cost from held to under way, and a run that ends
    // moves its own to what is spent, so read apart they would be in neither or in both.
    // On a server, another person's runs and holds weigh on their budget, not this one's.
    const theirs = (of: string | undefined) => !this.#options.accountNeeded || of === account
    const ofRun = request.kind === 'spend' ? request.more : undefined
    const whole = ofRun !== undefined && !ofRun.weighed
    // A task on Google Colab has no price, while its picture's own recipe, which the estimates below are of, may have one.
    // A run weighed whole is what this request adds, and one that goes over is no reason to ask about those weighed so in
    // their turn. A waiting run the person said yes to is not, so the budget needs room for it.
    const goingRuns = goingStates(session, request).filter((r) => {
      const by = session.runs.origin(r.node)
      if (onColab(r) || !theirs(by?.account) || (whole && r.node === ofRun.node)) return false
      if (!whole || by?.actor !== request.actor) return true
      return r.state === 'queued' ? session.runs.agreed(r.node) !== null : !r.asking
    })
    const goingNow = goingRuns.map((r) => r.node)
    // A yes is for more than the actor may spend by itself, so a waiting run leaves that as it is until it is being made.
    const ours = goingRuns.map(({ node, state }) => session.runs.origin(node)?.actor === request.actor && (!whole || state === 'running'))
    const held = this.#held().filter((h) => theirs(h.account))
    if (draft?.spent?.length) held.push({ actor: request.actor, account, cost: draft.spent, unpriced: [] })
    const open = session.openCosts().filter((o) => theirs(o.origin?.account))
    const unsettled = open.flatMap((o) => o.cost ?? [])
    const unknown = open.filter((o) => !o.cost)
    const spent = this.spent(account)
    const rest = allowance && left(allowance)
    const charged = goingNow.map((node) => session.charged(node))
    // Each run is weighed as the kind it is now: a generation that has stored its pictures and gone on to its edit steps
    // has only the steps still out of date to come, its pictures and the steps stored being spent already.
    const going =
      budget || allowance
        ? await Promise.all(
            goingRuns.map(async ({ node, kind, state }) => {
              if (node === ofRun?.node && ofRun.weighed) return ofRun.weighed
              const agreed = whole && state === 'queued' && session.runs.agreed(node)
              return agreed ? { cost: agreed, unpriced: [] } : session.estimate(node, kind, session.runs.origin(node)?.account)
            }),
          )
        : []
    // What a run has made is in the ledger already, which `spent` reads. A generation's estimate still holds it, so only
    // the rest is to come; a run of steps is estimated at the steps not stored yet, which is the rest.
    const rests = going.map((run, i) => (goingRuns[i]?.kind === 'steps' ? run.cost : toCome(run, charged[i] ?? [])))
    const under = [...rests.flat(), ...held.flatMap((h) => h.cost)]
    const past = budget && pastBudget(budget, [...spent, ...under, ...unsettled], adds)
    // The person is asked about a price nobody knows, but not at every press once they chose that place for the task so:
    // that holds for one call at a time, while their budget is known not to be used up. Several, of one press or of one
    // after another, could go past it together before any tells what it cost. An agent spends on no choice of theirs.
    const room = !!budget && !unknown.length && unpaid([budget], [...spent, ...under, ...unsettled, ...adds]).some((c) => c.amount > 1e-9)
    const beside = [...going, ...held].flatMap((g) => g.unpriced)
    const alone = unweighed.length === 1 && !beside.length ? unweighed[0] : undefined
    const unagreed = user && room && alone && this.#options.agreed?.(account, alone) ? [] : unweighed
    // The actor's runs under way are as good as spent of its allowance, as they are of the budget. What they have spent
    // so far is in the ledger, which `used` reads, so only the rest of their estimates is added to it.
    const mine = [
      ...rests.filter((_, i) => ours[i]).flat(),
      ...held.flatMap((h) => (h.actor === request.actor && (!whole || this.#spending.has(h)) ? h.cost : [])),
      ...open.flatMap((o) => (o.origin?.actor === request.actor ? (o.cost ?? []) : [])),
    ]
    // Whether an amount holds cannot be told while part of what counts against it has no price, so the person says.
    const doubt = !past && adds.length > 0 && budget && unknown.length > 0
    const allowed = rest && within(rest, [...mine, ...adds])
    const unsure = allowed && unknown.some((o) => o.origin?.actor === request.actor)
    const may = !past && !doubt && !unagreed.length && (user || !adds.length || (allowed && !unsure))
    if (may && !others.length && !must) {
      const record = callUnderWay.getStore()
      if (record && allowance && adds.length) record.within = 'allowance'
      return { ask: null, adds, each, more, jobs, waiting }
    }
    const verb = verbOf(request)
    const node = request.kind === 'spend' ? request.targets?.[0] : (request.nodes[0] ?? request.planned?.[0]?.on)
    const asker = origin(request.actor, node)
    const spends = this.#options.accountNeeded ? '你在本项目的花费' : '本项目的花费'
    const unknowns = [...new Set(unagreed.map((call) => call.platform))].join('、')
    const expected = `${ofRun?.weighed?.cost.length ? '比原来的预计多花' : '预计花费'} ${list(adds)}`
    /** Said of the person's own budget, which a price nobody knows leaves open. */
    const mayPass = user && budget ? `${spends}可能超出预算 ${money(budget)}。` : ''
    const ask: AskRequest = {
      title: others.length
        ? `${others.join('、')} 提交的任务还没有取回结果`
        : past
          ? `${verb}后会超出预算`
          : doubt || (user && unagreed.length)
            ? `${verb}后可能超出预算`
            : wants(asker.label, deed(request, session, verb)),
      message: [
        others.length && `${others.join('、')} 重新连接就能取回，不会再次计费。现在${verb}会再付一次费。`,
        (may && !must) || (!adds.length && !past)
          ? ''
          : past && budget
            ? `${verb}后，${spends}预计达到 ${money(past)}，超出预算 ${money(budget)}。`
            : doubt
              ? `队列中有 ${unknown.length} 个待确认的任务价格未知，${spends}可能超出预算 ${money(budget)}。`
              : unsure
                ? `${expected}。它还有待确认的任务价格未知，可能超出允许它花的额度。`
                : `${expected}${allowance && !allowed ? '，超出了允许它花的额度' : ''}。`,
        unknowns && (adds.length ? `另外 ${unknowns} 的价格未知。` : `会用到 ${unknowns}，价格未知。`),
        unknowns && !past && !doubt && mayPass,
      ]
        .filter(Boolean)
        .join(''),
      details: [
        {
          type: 'costs',
          rows: [
            ...(spent.length ? [{ label: '已花费', cost: sumCosts(spent) }] : []),
            ...(under.length || beside.length
              ? [{ label: '进行中', cost: sumCosts(under), ...(beside.length ? { unpriced: true } : {}) }]
              : []),
            ...(open.length ? [{ label: '待确认', cost: sumCosts(unsettled), ...(unknown.length ? { unpriced: true } : {}) }] : []),
            ...(request.kind === 'spend' && request.parts
              ? request.parts
              : [{ label: `这次${verb}`, cost: sumCosts(adds), ...(unpriced.length ? { unpriced: true } : {}) }]),
          ],
          total: sumCosts([...spent, ...under, ...unsettled, ...adds]),
        },
      ],
      accept: user ? `仍要${verb}` : `允许${verb}`,
      // Money spent cannot be taken back, so no key press says yes.
      danger: true,
      origin: asker,
      client: request.client,
      ...(request.account === undefined ? {} : { account: request.account }),
    }
    // A run under way counts at what it would cost now while it is asked about, which holds what it planned already.
    const hold = { ...holding, cost: ofRun && !ofRun.unplanned ? [] : adds }
    const inAsk = async () => {
      const { action } = await this.#options.ask(ask, request.signal)
      if (action !== 'accept') throw new KernelError('refused', `未${verb}：${REFUSED[action]}`)
      return undefined
    }
    return {
      ask: consent ? needs([ask.message ?? ''], !may || others.length > 0, !!past || !!doubt) : inAsk,
      hold,
      each,
      more,
      jobs,
      waiting,
    }
  }

  /** The platforms that what was estimated at `parts` goes to, by name, those of its calls of `unpriced` among them. */
  #platforms(parts: Estimate[], unpriced: Unpriced[]): string[] {
    const cloud = parts.flatMap((part) => part.goes ?? []).flatMap((id) => this.#options.platform?.(id) ?? [])
    return [...new Set([...cloud, ...unpriced.map((call) => call.platform)])]
  }

  /**
   * What requests hold that their runs do not show yet: the questions open, the outside spends under way, and the grants
   * neither used nor run out.
   */
  #held(): Hold[] {
    const now = Date.now()
    return [...this.#asking, ...this.#spending, ...[...this.#grants.values()].filter((grant) => grant.expires > now)]
  }

  #grant(actor: Actor, account: string, given: Estimate, agreed: boolean): string {
    const now = Date.now()
    // Grants are used at once, so the expired ones are dropped here rather than on a timer.
    for (const [id, grant] of this.#grants) if (grant.expires <= now) this.#grants.delete(id)
    const id = randomUUID()
    this.#grants.set(id, { actor, account, ...given, agreed, expires: now + GRANT_MS })
    return id
  }

  /**
   * Uses up grant `id` and answers it when it is `actor`'s, has not expired and covers `asked`. One that does not leaves
   * the request to be weighed as any other.
   */
  #use(id: string, actor: Actor, asked: Estimate): Grant | undefined {
    const grant = this.#grants.get(id)
    if (!grant || grant.actor !== actor) return undefined
    this.#grants.delete(id)
    const { past } = beyond(grant, asked)
    return grant.expires > Date.now() && !past.cost.length && !past.unpriced.length ? grant : undefined
  }
}

/** Whether what `request` starts is not weighed again as it is sent: a person's, or that of an agent let do anything. */
const unheld = ({ actor, consent }: Spender) => isPerson(actor) || consent?.mode === 'bypass'

/** Whose budget a request weighs on: its own account's, else the owner's, as on a single-user kernel. */
const whose = (request: Spender): string => request.account ?? OWNER

/** Where `request` said the steps of `node` go; nowhere for one of the person's that did not say, as they saw no place or price. */
const shownOf = (request: SpendRequest, node: string): ShownPlaces | undefined =>
  request.shown?.[node] ?? (isPerson(request.actor) ? {} : undefined)

/** What `request`, which `said` that a picture costs that, holds it to: null for one of the person's that said nothing, and no price for others. */
const agreedPrice = (request: SpendRequest, said: ShownPrice | undefined): ShownPrice | null | undefined =>
  said ?? (isPerson(request.actor) ? null : undefined)

/** What `request` holds making `node` to. */
const priceOf = (request: SpendRequest, node: string): ShownPrice | null | undefined => agreedPrice(request, request.prices?.[node])

/** Whose the held run `run` of a picture of `request` is: its own person's, who alone may let it go, or someone else's. */
const heldOf = (session: Spending, request: SpendRequest, run: RunState): 'own' | 'theirs' | undefined => {
  if (run.state !== 'queued' || !run.paused || !request.nodes.includes(run.node)) return undefined
  return (session.runs.origin(run.node)?.account ?? OWNER) === whose(request) ? 'own' : 'theirs'
}

/** Whether `run` is a held one that `request` lets go on. */
const isHeldOf = (session: Spending, request: SpendRequest | OutsideSpend, run: RunState) =>
  request.kind === 'held' && heldOf(session, request, run) === 'own'

/**
 * Why `request` starts nothing, when that is for held runs of someone else's: whose they are, and what to do with those
 * of one's own.
 */
const heldByOthers = (session: Spending, request: SpendRequest): string | undefined => {
  const states = session.runs.states()
  const theirs = states.filter((r) => heldOf(session, request, r) === 'theirs').map((r) => session.runs.origin(r.node))
  if (!theirs.length || startsOf(session, request).length) return undefined
  const names = [...new Set(theirs.map((o) => o?.accountName ?? o?.account ?? OWNER))].join('、')
  const own = states.some((r) => heldOf(session, request, r) === 'own')
  return `${names} 提交的任务已暂停，只有本人能继续${own ? '。你自己的任务也已暂停，请点「继续」' : ''}`
}

/**
 * The runs queued or running, each as the kind it is now, but for those that give way to `request` once it starts and
 * the held ones it lets go on.
 */
const goingStates = (session: Spending, request: SpendRequest | OutsideSpend) =>
  session.runs.states().flatMap((r) => {
    if (r.state === 'failed' || isHeldOf(session, request, r)) return []
    const shown = request.kind === 'steps' && request.nodes.includes(r.node) ? shownOf(request, r.node) : undefined
    return r.state === 'queued' || !shown || !givesWay(r.waits, shown) ? [r] : []
  })

/**
 * The pictures `request` starts a run of, or lets go on. One already queued or running is not queued again, so it adds
 * nothing; it counts once, as under way.
 */
const startsOf = (session: Spending, request: SpendRequest): string[] => {
  if (request.kind === 'held')
    return session.runs
      .states()
      .filter((r) => isHeldOf(session, request, r))
      .map((r) => r.node)
  const going = goingStates(session, request).map((r) => r.node)
  return [...new Set(request.nodes)].filter((node) => !going.includes(node))
}
