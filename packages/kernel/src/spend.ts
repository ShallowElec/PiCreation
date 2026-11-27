/**
 * The one budget gate: every run starts here, whoever asks for it (the person at a page, the built-in agent, an
 * external agent over MCP). What a run would add to the project's spend is weighed against the budget and, for an
 * actor other than the person, against what it was allowed; past either, the person is asked, and only a yes starts it.
 */
import { randomUUID } from 'node:crypto'
import type { Actor, ProjectDocument } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import type { AskVia } from './ask'
import type { RunKind, RunOrigin } from './runs'
import type { RunState } from './shared/api'
import type { AskAnswer, AskOrigin, AskRequest } from './shared/ask'
import { money, pastBudget, projectCost, readImage, sumCosts, type Recipe } from './shared/image'
import { KernelError } from './shared/rpc'

/** A picture about to be added with the inputs of picture `on` and a recipe of its own. */
interface Planned {
  on: string
  recipe: Recipe
}

export interface SpendRequest {
  actor: Actor
  /** The agent turn or task it is part of, which what its runs spend is put down to with `actor`. */
  turn?: string
  /** The page to ask; any page when left out. */
  client?: string
  /** How to ask the person when no page can; see `Ask.ask`. */
  via?: AskVia
  /** The caller's end: once it aborts, the question about this request ends as `cancel` and nothing starts. */
  signal?: AbortSignal
  kind: RunKind
  nodes: string[]
  /**
   * Pictures about to be added, weighed with `nodes` as one, so a set the person declines is never added. Approved,
   * they get a grant that starts them, once added, without asking again.
   */
  planned?: Planned[]
  /** A grant an approval of planned pictures gave, for `nodes` that are those pictures now. */
  grant?: string
}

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
    start(nodes: string[], kind: 'generate', origin: RunOrigin): void
    origin(node: string): RunOrigin | undefined
  }
  readonly ledger: { outsideRuns(): Cost[] }
  estimate(node: string, kind: RunKind, recipe?: Recipe): Promise<Cost[]>
  /** What the run under way for `node` has put down in the ledger so far. */
  charged(node: string): Cost[]
  runSteps(node: string, origin: RunOrigin): void
}

export interface SpendOptions {
  /** The open project's session; throws when none is open. */
  session(): Spending
  budget(): Cost | null
  ask(request: AskRequest, signal?: AbortSignal, via?: AskVia): Promise<AskAnswer>
}

/** How long a grant for planned pictures lasts: they are added and started right after the approval. */
const GRANT_MS = 60_000

const VERB: Record<RunKind, string> = { generate: '生成', steps: '运行' }

/** Why a run did not start, by how its question ended. */
const REFUSED: Record<Exclude<AskAnswer['action'], 'accept'>, string> = {
  decline: '没有同意这笔花费',
  cancel: '询问花费时取消了',
  timeout: '询问花费时没有人回答',
  unavailable: '这笔花费要先经过同意，但没有打开的页面可以询问',
}

const list = (costs: Cost[]) => sumCosts(costs).map(money).join(' + ')

/** Whether `costs` come to no more than `cap` in each currency; any amount in a currency `cap` does not name is too much. */
function within(cap: Cost[], costs: Cost[]): boolean {
  const caps = sumCosts(cap)
  return sumCosts(costs).every((c) => c.amount <= (caps.find((k) => k.currency === c.currency)?.amount ?? 0) + 1e-9)
}

/** What is left of `costs` once `paid` is taken off, per currency, never below nothing. */
const unpaid = (costs: Cost[], paid: Cost[]): Cost[] =>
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
  if (actor === 'user') return { kind: 'budget', label: '预算', ...at }
  if (actor.startsWith('external:')) return { kind: 'external', label: '外部 Agent', ...at }
  if (actor.startsWith('plugin:')) return { kind: 'plugin', label: '插件', ...at }
  return { kind: 'agent', label: 'Agent', ...at }
}

/** What a request holds of the budget, and of its actor's allowance, before its runs are under way. */
interface Hold {
  actor: Actor
  cost: Cost[]
}

/** A request weighed: it may start, or the person is asked first. `more` is what its planned pictures cost. */
type Weighed = { ask: null; more: Cost[] } | { ask: AskRequest; hold: Hold; more: Cost[] }

export class SpendGate {
  readonly #options: SpendOptions
  /** Grants for planned pictures, each holding what it was given until it is used or runs out. */
  readonly #grants = new Map<string, Hold & { expires: number }>()
  /** Requests the person is being asked about, each holding what it would spend until they answer. */
  readonly #asking = new Set<Hold>()
  /** The weighing of the request before, which the next one waits for. */
  #turn: Promise<unknown> = Promise.resolve()

  constructor(options: SpendOptions) {
    this.#options = options
  }

  /** About what `request` would add to the project's spend. */
  async estimate(request: SpendRequest): Promise<Cost[]> {
    return (await this.#estimate(this.#options.session(), request)).flat()
  }

  /**
   * What the project has spent so far: what its pictures record, and what the ledger has spent outside runs, which no
   * picture does. What runs spent is in the pictures already, so the ledger's entries for runs are not added again.
   */
  spent(): Cost[] {
    const session = this.#options.session()
    return sumCosts([...projectCost(session.bus.document), ...session.ledger.outsideRuns()])
  }

  /**
   * Starts `request`'s runs once approved, in the project that was open when they were weighed; otherwise refuses with
   * the reason, in words for the person. Approving and starting are one step, so whatever is weighed next sees these
   * runs under way. Returns the grant for its planned pictures.
   */
  async run(request: SpendRequest, allowance?: Allowance): Promise<{ grant?: string }> {
    const session = this.#options.session()
    const verb = VERB[request.kind]
    const origin: RunOrigin = { actor: request.actor, ...(request.turn === undefined ? {} : { turn: request.turn }) }
    const verdict = await this.#approve(session, request, allowance, () => {
      // The person agreed to spend on the project they were shown, not on one opened while they were asked.
      if (this.#options.session() !== session) throw new KernelError('refused', `没有${verb}：询问期间打开了另一个项目`)
      if (request.kind === 'steps') for (const node of request.nodes) session.runSteps(node, origin)
      else session.runs.start(request.nodes, 'generate', origin)
    })
    if (!verdict.ok) throw new KernelError('refused', verdict.reason)
    return verdict.grant === undefined ? {} : { grant: verdict.grant }
  }

  /** What `request`'s own pictures, then its planned ones, would cost. */
  async #estimate(session: Spending, { nodes, kind, planned = [] }: SpendRequest): Promise<[Cost[], Cost[]]> {
    // A picture already queued or running is not queued again, so it adds nothing; it counts once, as under way.
    const going = goingNodes(session)
    const fresh = [...new Set(nodes)].filter((node) => !going.includes(node))
    const [own, more] = await Promise.all([
      Promise.all(fresh.map((node) => session.estimate(node, kind))),
      Promise.all(planned.map(({ on, recipe }) => session.estimate(on, 'generate', recipe))),
    ])
    return [own.flat(), more.flat()]
  }

  /**
   * Weighs `request` and calls `start` the moment it may run. Requests are weighed one after another, each once the one
   * before has started or holds its cost while the person is asked: weighed side by side, two runs could each fit in
   * room left for one. The question is asked outside that order, so a person slow to answer holds up no other run.
   */
  async #approve(session: Spending, request: SpendRequest, allowance: Allowance | undefined, start: () => void): Promise<Verdict> {
    const approved = (more: Cost[]): Verdict => {
      start()
      return more.length ? { ok: true, grant: this.#grant(request.actor, more) } : { ok: true }
    }
    const weighed = await this.#inTurn(async () => {
      const w = await this.#weigh(session, request, allowance)
      if (!w.ask) return approved(w.more)
      this.#asking.add(w.hold)
      return w
    })
    if ('ok' in weighed) return weighed
    try {
      const answer = await this.#options.ask(weighed.ask, request.signal, request.via)
      return answer.action === 'accept'
        ? approved(weighed.more)
        : { ok: false, reason: `没有${VERB[request.kind]}：${REFUSED[answer.action]}` }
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

  async #weigh(session: Spending, request: SpendRequest, allowance?: Allowance): Promise<Weighed> {
    const user = request.actor === 'user'
    const budget = this.#options.budget()
    // With no budget the person is held to nothing, so nothing is checked: a check can take seconds.
    if (user && !budget) return { ask: null, more: [] }
    const [own, more] = await this.#estimate(session, request)
    const adds = [...own, ...more]
    // A free run needs no grant either: weighed again once added, its pictures are still free.
    if (!adds.length) return { ask: null, more: [] }
    if (request.grant !== undefined && this.#use(request.grant, request.actor, adds)) return { ask: null, more: [] }
    // What runs under way will cost is as good as spent, though it is in no result yet; so is what is held for runs
    // approved but not added yet, or waiting on the person. Both are read in one step, before the estimates are awaited:
    // a question answered meanwhile moves its cost from held to under way, and read apart it would be in neither.
    const goingNow = goingNodes(session)
    const ours = goingNow.map((node) => session.runs.origin(node)?.actor === request.actor)
    const held = this.#held()
    const going = budget || allowance ? await Promise.all(goingNow.map((node) => session.estimate(node, 'generate'))) : []
    const under = [...going.flat(), ...held.flatMap((h) => h.cost)]
    const spent = this.spent()
    const past = budget && pastBudget(budget, [...spent, ...under], adds)
    // The actor's runs under way are as good as spent of its allowance, as they are of the budget. What they have spent
    // so far is in the ledger, which `used` reads, so only the rest of their estimates is added to it.
    const mine = [
      ...goingNow.flatMap((node, i) => (ours[i] ? unpaid(going[i] ?? [], session.charged(node)) : [])),
      ...held.flatMap((h) => (h.actor === request.actor ? h.cost : [])),
    ]
    if (!past && (user || (allowance && within(left(allowance), [...mine, ...adds])))) return { ask: null, more }
    const verb = VERB[request.kind]
    const node = request.nodes[0] ?? request.planned?.[0]?.on
    const asker = origin(request.actor, node)
    const name = node === undefined ? undefined : readImage(session.bus.document.nodes[node])?.name
    const ask: AskRequest = {
      title: past ? `${verb}后会超出预算` : `${asker.label}想${verb}${name ? `「${name}」` : ''}`,
      message:
        past && budget
          ? `${verb}后，本项目的花费预计达到 ${money(past)}，超出预算 ${money(budget)}。`
          : `预计花费 ${list(adds)}${allowance ? '，超出了允许它花的额度' : ''}。`,
      details: [
        {
          type: 'costs',
          rows: [
            ...(spent.length ? [{ label: '已花费', cost: sumCosts(spent) }] : []),
            ...(under.length ? [{ label: '进行中', cost: sumCosts(under) }] : []),
            { label: `这次${verb}`, cost: sumCosts(adds) },
          ],
          total: sumCosts([...spent, ...under, ...adds]),
        },
      ],
      accept: user ? `仍要${verb}` : `允许${verb}`,
      // Money spent cannot be taken back, so no key press says yes.
      danger: true,
      origin: asker,
      client: request.client,
    }
    return { ask, hold: { actor: request.actor, cost: adds }, more }
  }

  /** What requests hold that their runs do not show yet: the questions open, and the grants neither used nor run out. */
  #held(): Hold[] {
    const now = Date.now()
    return [...this.#asking, ...[...this.#grants.values()].filter((grant) => grant.expires > now)]
  }

  #grant(actor: Actor, cost: Cost[]): string {
    const now = Date.now()
    // Grants are used at once, so the expired ones are dropped here rather than on a timer.
    for (const [id, grant] of this.#grants) if (grant.expires <= now) this.#grants.delete(id)
    const id = randomUUID()
    this.#grants.set(id, { actor, cost, expires: now + GRANT_MS })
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

const goingNodes = (session: Spending): string[] => session.runs.states().flatMap((r) => (r.state === 'failed' ? [] : [r.node]))
