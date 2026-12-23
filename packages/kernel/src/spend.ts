/**
 * The one budget gate: every run starts here, whoever asks for it (the person at a page, the built-in agent, an
 * external agent over MCP), and so does any other spend, such as a plugin's call to its own platform. What it would add
 * to the project's spend is weighed against the budget and, for an actor other than the person, against what it was
 * allowed; past either, the person is asked, and only a yes starts it. The budget, the spend and the question are the
 * account's the request names: on a server, where several people spend in one project, each is held to their own.
 */
import { randomUUID } from 'node:crypto'
import type { Actor, ProjectDocument } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import type { AskVia } from './ask'
import { isPerson, OWNER } from './auth'
import type { Job } from './backend'
import type { Ledger } from './ledger'
import type { RunOrigin } from './runs'
import type { RunKind, RunState } from './shared/api'
import type { AskAnswer, AskOrigin, AskRequest } from './shared/ask'
import { onColab } from './shared/calls/colab'
import { money, pastBudget, readImage, sumCosts, type Recipe } from './shared/image'
import { givesWay, type ShownPlaces } from './shared/places'
import { KernelError } from './shared/rpc'
import type { StepsRun } from './shared/steps'

/** A picture about to be added with the inputs of picture `on` and a recipe of its own. */
interface Planned {
  on: string
  recipe: Recipe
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
  /** The page to ask; any page when left out. */
  client?: string
  /** How to ask the person when no page can; see `Ask.ask`. */
  via?: AskVia
  /** The caller's end: once it aborts, the question about this request ends as `cancel` and nothing starts. */
  signal?: AbortSignal
}

/**
 * A run of pictures or of their edit steps, for which `StepsRun` says which. A `free` one spends nothing, as the run
 * itself makes sure, so it is not weighed, and nobody is asked.
 */
export interface SpendRequest extends Spender, StepsRun {
  /** `held` lets the held runs of `nodes` go on (`RunState.paused`), each weighed as it does at what is left of it. */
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
   * Where the page that asks said the edit steps of each of `nodes` go and what each costs, by node. What it does not say
   * of a run the person starts was not shown, so their steps go nowhere there that costs.
   */
  shown?: Record<string, ShownPlaces>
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
  /** About what it will cost; asked for only when the spend is weighed, as a run's estimate is. */
  estimate(): Promise<Cost[]>
  /** What the estimate is made of, such as a machine's start and its idle wait, which a question lists in its place. */
  parts?: { label: string; cost: Cost[] }[]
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
  /** What the actor has spent of it, as the ledger has it, including what its runs under way have spent so far. */
  used(): Cost[]
}

type Verdict = { ok: true; grant?: string } | { ok: false; reason: string }

/** What the gate reads of the open project, and how it starts runs there; the session is one. */
export interface Spending {
  readonly bus: { readonly document: ProjectDocument }
  readonly runs: {
    states(): RunState[]
    origin(node: string): RunOrigin | undefined
  }
  readonly ledger: Pick<Ledger, 'add' | 'spentBy' | 'total' | 'outsideRuns'>
  /** What a generation of `node` would be sent as now, or why it would not run, as the backends are for `account`. */
  job(node: string, account: string | undefined): Job | string
  /** The request a generation of `node` for `account` would wait for in place of ordering another, at no cost. */
  lostJob(node: string, account: string | undefined): string | undefined
  /** Who else has paid for what a run of `kind` would make of `nodes` and can still fetch it, by name. */
  othersJobs(nodes: string[], kind: RunKind | 'held', account: string | undefined): string[]
  /**
   * What a run of `node` for `account` would cost, with `recipe` in place of its own when given, or of its edit steps
   * that `how` asks for; without `how`, what its run of them under way has still to make. Of
   * its `held` run, what is left of it, refused while its price is not known yet. The steps go where the person
   * was `shown` they go.
   */
  estimate(
    node: string,
    kind: RunKind | 'held',
    account: string | undefined,
    recipe?: Recipe,
    how?: StepsRun,
    shown?: ShownPlaces,
  ): Promise<Cost[]>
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
   * is where the person was told the steps go, by node.
   */
  generate(
    nodes: string[],
    origin: RunOrigin,
    weighed: Map<string, Cost[]>,
    jobs: Map<string, Job | string>,
    how: { waiting: ReadonlySet<string>; anew?: boolean; shown?: Record<string, ShownPlaces> },
  ): void
  /**
   * Runs `node`'s edit steps that `how` asks for, for `origin`; `weighed` is what the gate weighed them at, which their
   * engine calls use up. `shown` is where the person was told they go; a run of `node` that gives way to that ends for
   * this one.
   */
  runSteps(node: string, origin: RunOrigin, weighed: Cost[], how: StepsRun, shown?: ShownPlaces): void
  /** Lets those of the held runs of `nodes` go that `account` started; `weighed` is what the gate weighed each at. */
  continueRuns(nodes: string[], account: string | undefined, weighed: Map<string, Cost[]>): void
}

export interface SpendOptions {
  /** The open project's session; throws when none is open. */
  session(): Spending
  /** The budget of the person `account`. */
  budget(account: string): Cost | null
  /**
   * Whether this is a server's gate, where several people spend in one project: a request must name its account, and
   * what each person has spent, has under way and is asked about is weighed against their own budget only.
   */
  accountNeeded?: boolean
  ask(request: AskRequest, signal?: AbortSignal, via?: AskVia): Promise<AskAnswer>
  /** Reports a spend the ledger could not write to disk; it counts all the same. */
  warn(message: string): void
}

/** How long a grant for planned pictures lasts: they are added and started right after the approval. */
const GRANT_MS = 60_000

const VERB: Record<SpendRequest['kind'], string> = { generate: '生成', steps: '运行', held: '继续' }
const verbOf = (request: SpendRequest | OutsideSpend) => (request.kind === 'spend' ? request.title : VERB[request.kind])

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

/** What an actor may still spend of its allowance; what it spent in other currencies cannot be weighed against it. */
const left = ({ cap, used }: Allowance): Cost[] => [
  { ...cap, amount: cap.amount - used().reduce((sum, c) => sum + (c.currency === cap.currency ? c.amount : 0), 0) },
]

/** Who asks, in words for the person, when `actor` needs their yes, about the picture `node`. */
export function origin(actor: Actor, node: string | undefined): AskOrigin {
  const at = node === undefined ? {} : { node }
  if (isPerson(actor)) return { kind: 'budget', label: '预算', ...at }
  if (actor.startsWith('external:')) return { kind: 'external', label: '外部 Agent', ...at }
  if (actor.startsWith('plugin:')) return { kind: 'plugin', label: '插件', ...at }
  return { kind: 'agent', label: 'Agent', ...at }
}

/** What a request holds of its account's budget, and of its actor's allowance, before its runs are under way. */
interface Hold {
  actor: Actor
  account: string
  cost: Cost[]
}

/**
 * What a request would cost: its own pictures, each of them by its id, and its planned pictures; for a generation, the
 * jobs of its own pictures that were priced, by id, and those that wait for a job that was lost.
 */
interface Estimated {
  own: Cost[]
  each: Map<string, Cost[]>
  more: Cost[]
  jobs: Map<string, Job | string>
  waiting: ReadonlySet<string>
}

/** What a weighing priced besides its total; `each` has every picture it lets start. */
type Priced = Omit<Estimated, 'own'>
/** Of a request that is not weighed, which may start all its `nodes`, those of `waiting` as a wait for a lost job. */
const unpriced = (nodes: string[] = [], waiting: ReadonlySet<string> = new Set()): Priced => ({
  each: new Map(nodes.map((node) => [node, []])),
  more: [],
  jobs: new Map(),
  waiting,
})

/** The pictures of `request` whose run now would wait for a job that was lost. */
const waitsOf = (session: Spending, request: SpendRequest | OutsideSpend): string[] =>
  request.kind === 'generate' && !request.anew ? request.nodes.filter((node) => session.lostJob(node, request.account) !== undefined) : []

/**
 * A request weighed: it may start, or the person is asked first. `adds` is what it was weighed at, none when it was not
 * weighed, `each` that by picture, `more` what its planned pictures cost, and `jobs` and `waiting` how it was priced.
 */
type Weighed = ({ ask: null; adds: Cost[] } | { ask: AskRequest; hold: Hold }) & Priced

export class SpendGate {
  readonly #options: SpendOptions
  /** Grants for planned pictures, each holding what it was given until it is used or runs out. */
  readonly #grants = new Map<string, Hold & { expires: number }>()
  /** Requests the person is being asked about, each holding what it would spend until they answer. */
  readonly #asking = new Set<Hold>()
  /** Outside spends under way, each holding its estimate until what it cost is in the ledger. */
  readonly #spending = new Set<Hold>()
  /** The weighing of the request before, which the next one waits for. */
  #turn: Promise<unknown> = Promise.resolve()

  constructor(options: SpendOptions) {
    this.#options = options
  }

  /** About what `request` would add to the project's spend. */
  async estimate(request: SpendRequest): Promise<Cost[]> {
    const { own, more } = await this.#estimate(this.#options.session(), request, [])
    return [...own, ...more]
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
  async run(request: SpendRequest | OutsideSpend, allowance?: Allowance): Promise<{ grant?: string }> {
    const verb = verbOf(request)
    if (this.#options.accountNeeded && request.account === undefined)
      throw new KernelError('unavailable', `未${verb}：没有指明花费记在谁名下`)
    const session = this.#options.session()
    const held = request.kind === 'spend' ? undefined : heldByOthers(session, request)
    if (held !== undefined) throw new KernelError('forbidden', `未${verb}：${held}`)
    const { actor, turn, account, accountName } = request
    const origin: RunOrigin = {
      actor,
      ...(turn === undefined ? {} : { turn }),
      ...(account === undefined ? {} : { account }),
      ...(accountName === undefined ? {} : { accountName }),
    }
    let outside: Promise<void> | undefined
    const verdict = await this.#approve(session, request, allowance, (adds, { each, jobs, waiting }) => {
      // The person agreed to spend on the project they were shown, not on one opened while they were asked.
      if (this.#options.session() !== session) throw new KernelError('refused', `未${verb}：询问期间打开了另一个项目`)
      // Not all of `request.nodes`: one queued or running was left out of the weighing, and may have ended since.
      if (request.kind === 'spend') outside = this.#spend(session, request, adds)
      else if (request.kind === 'held') session.continueRuns([...each.keys()], request.account, each)
      else if (request.kind === 'steps')
        for (const [node, cost] of each) session.runSteps(node, origin, cost, request, shownOf(request, node))
      else {
        const shown = [...each.keys()].flatMap((node) => {
          const places = shownOf(request, node)
          return places ? [[node, places] as const] : []
        })
        session.generate([...each.keys()], origin, each, jobs, {
          waiting,
          ...(request.anew ? { anew: true } : {}),
          shown: Object.fromEntries(shown),
        })
      }
    })
    if (!verdict.ok) throw new KernelError('refused', verdict.reason)
    await outside
    return verdict.grant === undefined ? {} : { grant: verdict.grant }
  }

  /**
   * Does outside spend `request`, approved at `adds`, holding that as spent until what it cost is in `session`'s
   * ledger, so no request weighed meanwhile finds the room it takes.
   */
  async #spend(session: Spending, request: OutsideSpend, adds: Cost[]): Promise<void> {
    const hold: Hold = { actor: request.actor, account: whose(request), cost: adds }
    this.#spending.add(hold)
    try {
      const actual = await request.spend()
      // A spend that was not weighed, as one of the person's with no budget is not, has no estimate yet.
      const cost = sumCosts(actual ?? (adds.length ? adds : await request.estimate()))
      if (!cost.length) return
      const { actor, turn, account, title, targets } = request
      session.ledger
        .add({
          at: Date.now(),
          actor,
          ...(turn === undefined ? {} : { turn }),
          ...(account === undefined ? {} : { account }),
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
   * What `request`'s own pictures, then its planned ones, would cost; for an outside spend, its estimate. Those of
   * `asked`, which only waited for a lost job as it was asked for (`waitsOf`), still cost nothing once that job came.
   */
  async #estimate(session: Spending, request: SpendRequest | OutsideSpend, asked: string[]): Promise<Estimated> {
    if (request.kind === 'spend') return { ...unpriced(), own: (await request.estimate()).filter((c) => c.amount > 0) }
    const { kind, planned = [] } = request
    const fresh = startsOf(session, request)
    // Taken in the same step as the estimates below read the document, so the jobs queued are the ones priced.
    const jobs = new Map(kind === 'generate' ? fresh.map((node) => [node, session.job(node, request.account)]) : [])
    const waiting = new Set([...asked, ...waitsOf(session, request)])
    const [own, more] = await Promise.all([
      Promise.all(
        fresh.map(async (node) =>
          waiting.has(node) ? [] : session.estimate(node, kind, request.account, undefined, request, shownOf(request, node)),
        ),
      ),
      Promise.all(planned.map(({ on, recipe }) => session.estimate(on, 'generate', request.account, recipe))),
    ])
    return { own: own.flat(), each: new Map(fresh.map((node, i) => [node, own[i] ?? []])), more: more.flat(), jobs, waiting }
  }

  /**
   * Weighs `request` and calls `start` the moment it may run. Requests are weighed one after another, each once the one
   * before has started or holds its cost while the person is asked: weighed side by side, two runs could each fit in
   * room left for one. The question is asked outside that order, so a person slow to answer holds up no other run.
   */
  async #approve(
    session: Spending,
    request: SpendRequest | OutsideSpend,
    allowance: Allowance | undefined,
    start: (adds: Cost[], priced: Priced) => void,
  ): Promise<Verdict> {
    // Read before its turn comes: a job that arrives meanwhile leaves nothing to wait for, and is no reason to order another.
    const waits = waitsOf(session, request)
    const approved = (adds: Cost[], priced: Priced): Verdict => {
      start(adds, priced)
      const { more } = priced
      return more.length ? { ok: true, grant: this.#grant(request.actor, whose(request), more) } : { ok: true }
    }
    const weighed = await this.#inTurn(async () => {
      const w = await this.#weigh(session, request, allowance, waits)
      if (!w.ask) return approved(w.adds, w)
      this.#asking.add(w.hold)
      return w
    })
    if ('ok' in weighed) return weighed
    try {
      const answer = await this.#options.ask(weighed.ask, request.signal, request.via)
      return answer.action === 'accept'
        ? approved(weighed.hold.cost, weighed)
        : { ok: false, reason: `未${verbOf(request)}：${REFUSED[answer.action]}` }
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
  ): Promise<Weighed> {
    // A free run spends nothing, as the run itself makes sure (`Spending.runSteps`), so there is nothing to weigh.
    if (request.kind === 'steps' && request.free) return { ask: null, adds: [], ...unpriced(request.nodes) }
    const user = isPerson(request.actor)
    const account = whose(request)
    const budget = this.#options.budget(account)
    const others = request.kind === 'spend' ? [] : session.othersJobs(request.nodes, request.kind, request.account)
    // With no budget the person is held to nothing, so nothing is checked: a check can take seconds.
    if (user && !budget && !others.length)
      return { ask: null, adds: [], ...unpriced(request.kind === 'spend' ? [] : request.nodes, new Set(waits)) }
    const { own, each, more, jobs, waiting } = await this.#estimate(session, request, waits)
    const adds = [...own, ...more]
    // A free run needs no grant either: weighed again once added, its pictures are still free.
    if (!adds.length && !others.length) return { ask: null, adds, each, more: [], jobs, waiting }
    if (request.kind !== 'spend' && request.grant !== undefined && this.#use(request.grant, request.actor, adds))
      return { ask: null, adds, each, more: [], jobs, waiting }
    // What runs under way will cost is as good as spent, though it is in no result yet; so is what is held for runs
    // approved but not added yet, or waiting on the person, and what a request whose end is not known may cost, such as
    // one called off that its platform never said it cancelled. All are read in one step with what is spent, before the
    // estimates are awaited: a question answered meanwhile moves its cost from held to under way, and a run that ends
    // moves its own to what is spent, so read apart they would be in neither or in both.
    // On a server, another person's runs and holds weigh on their budget, not this one's.
    const theirs = (of: string | undefined) => !this.#options.accountNeeded || of === account
    // A task on Google Colab has no price, while its picture's own recipe, which the estimates below are of, may have one.
    const goingRuns = goingStates(session, request).filter((r) => !onColab(r) && theirs(session.runs.origin(r.node)?.account))
    const goingNow = goingRuns.map((r) => r.node)
    const ours = goingNow.map((node) => session.runs.origin(node)?.actor === request.actor)
    const held = this.#held().filter((h) => theirs(h.account))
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
        ? await Promise.all(goingRuns.map(({ node, kind }) => session.estimate(node, kind, session.runs.origin(node)?.account)))
        : []
    // What a run has made is in the ledger already, which `spent` reads. A generation's estimate still holds it, so only
    // the rest is to come; a run of steps is estimated at the steps not stored yet, which is the rest.
    const toCome = (i: number): Cost[] => (goingRuns[i]?.kind === 'steps' ? (going[i] ?? []) : unpaid(going[i] ?? [], charged[i] ?? []))
    const under = [...goingNow.flatMap((_, i) => toCome(i)), ...held.flatMap((h) => h.cost)]
    const past = budget && pastBudget(budget, [...spent, ...under, ...unsettled], adds)
    // The actor's runs under way are as good as spent of its allowance, as they are of the budget. What they have spent
    // so far is in the ledger, which `used` reads, so only the rest of their estimates is added to it.
    const mine = [
      ...goingNow.flatMap((_, i) => (ours[i] ? toCome(i) : [])),
      ...held.flatMap((h) => (h.actor === request.actor ? h.cost : [])),
      ...open.flatMap((o) => (o.origin?.actor === request.actor ? (o.cost ?? []) : [])),
    ]
    // Whether an amount holds cannot be told while part of what counts against it has no price, so the person says.
    const doubt = !past && adds.length > 0 && budget && unknown.length > 0
    const allowed = rest && within(rest, [...mine, ...adds])
    const unsure = allowed && unknown.some((o) => o.origin?.actor === request.actor)
    const may = !past && !doubt && (user || !adds.length || (allowed && !unsure))
    if (may && !others.length) return { ask: null, adds, each, more, jobs, waiting }
    const verb = verbOf(request)
    const node = request.kind === 'spend' ? request.targets?.[0] : (request.nodes[0] ?? request.planned?.[0]?.on)
    const asker = origin(request.actor, node)
    const name = node === undefined ? undefined : readImage(session.bus.document.nodes[node])?.name
    const whole = this.#options.accountNeeded ? '你在本项目的花费' : '本项目的花费'
    const ask: AskRequest = {
      title: others.length
        ? `${others.join('、')} 提交的任务还没有取回结果`
        : past
          ? `${verb}后会超出预算`
          : doubt
            ? `${verb}后可能超出预算`
            : `${asker.label}想${verb}${name ? `「${name}」` : ''}`,
      message: [
        others.length && `${others.join('、')} 重新连接就能取回，不会再次计费。现在${verb}会再付一次费。`,
        may
          ? ''
          : past && budget
            ? `${verb}后，${whole}预计达到 ${money(past)}，超出预算 ${money(budget)}。`
            : doubt
              ? `队列中有 ${unknown.length} 个待确认的任务价格未知，${whole}可能超出预算 ${money(budget)}。`
              : unsure
                ? `预计花费 ${list(adds)}。它还有待确认的任务价格未知，可能超出允许它花的额度。`
                : `预计花费 ${list(adds)}${allowance ? '，超出了允许它花的额度' : ''}。`,
      ]
        .filter(Boolean)
        .join(''),
      details: [
        {
          type: 'costs',
          rows: [
            ...(spent.length ? [{ label: '已花费', cost: sumCosts(spent) }] : []),
            ...(under.length ? [{ label: '进行中', cost: sumCosts(under) }] : []),
            ...(open.length ? [{ label: '待确认', cost: sumCosts(unsettled), ...(unknown.length ? { unpriced: true } : {}) }] : []),
            ...(request.kind === 'spend' && request.parts ? request.parts : [{ label: `这次${verb}`, cost: sumCosts(adds) }]),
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
    return { ask, hold: { actor: request.actor, account, cost: adds }, each, more, jobs, waiting }
  }

  /**
   * What requests hold that their runs do not show yet: the questions open, the outside spends under way, and the grants
   * neither used nor run out.
   */
  #held(): Hold[] {
    const now = Date.now()
    return [...this.#asking, ...this.#spending, ...[...this.#grants.values()].filter((grant) => grant.expires > now)]
  }

  #grant(actor: Actor, account: string, cost: Cost[]): string {
    const now = Date.now()
    // Grants are used at once, so the expired ones are dropped here rather than on a timer.
    for (const [id, grant] of this.#grants) if (grant.expires <= now) this.#grants.delete(id)
    const id = randomUUID()
    this.#grants.set(id, { actor, account, cost, expires: now + GRANT_MS })
    return id
  }

  /**
   * Uses up grant `id` when it is `actor`'s, has not expired and covers `costs`. One that does not leaves the request
   * to be weighed as any other.
   */
  #use(id: string, actor: Actor, costs: Cost[]): boolean {
    const grant = this.#grants.get(id)
    if (!grant || grant.actor !== actor) return false
    this.#grants.delete(id)
    return grant.expires > Date.now() && within(grant.cost, costs)
  }
}

/** Whose budget a request weighs on: its own account's, else the owner's, as on a single-user kernel. */
const whose = (request: Spender): string => request.account ?? OWNER

/** Where `request` said the steps of `node` go; nowhere for one of the person's that did not say, as they saw no place or price. */
const shownOf = (request: SpendRequest, node: string): ShownPlaces | undefined =>
  request.shown?.[node] ?? (isPerson(request.actor) ? {} : undefined)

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
  session.runs.states().filter((r) => {
    if (r.state === 'failed' || isHeldOf(session, request, r)) return false
    const shown = request.kind === 'steps' && request.nodes.includes(r.node) ? shownOf(request, r.node) : undefined
    return r.state === 'queued' || !shown || !givesWay(r.waits, shown)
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
