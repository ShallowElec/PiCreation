/**
 * How far one tool call goes with what it spends: by the agent's mode, and where that needs a yes, by the question the
 * call puts to the person, which it ends at (`questions.ts`). The budget gate weighs and says what a yes is needed for;
 * this has it asked, and says what a yes given before still covers.
 */
import type { CallRecord } from '../activity'
import type { AgentMode } from '../shared/agentMode'
import { OWNER } from '../auth'
import { money, sumCosts } from '../shared/image'
import { KernelError } from '../shared/rpc'
import { nameIn } from '../plain'
import type { QuestionLine } from '../shared/question'
import { askerOf, digestOf, renamed, taskOf, type Ruling, type Wanted } from '../questions'
import type { Session } from '../session'
import { HEADROOM, origin, upToCent, type Allowance, type Consent, type Need } from '../spend'
import type { Cost } from '@picreation/plugin-api'
import type { Judged } from './acts'
import { cardsAsked, readFacts, ruledOut } from './questions'
import type { Audience, CallerContext, ToolContext, ToolDef, ToolResult } from './registry'

type Request = Parameters<ToolContext['spend']>[0]

/** Among what a yes was told of (`terms`): that it goes past the budget. */
export const PAST_BUDGET = '超出预算'

/** Ends a call whose spend has no yes yet; its message says so to the model, and what to do. */
export class Waits extends KernelError {
  readonly answer: ToolResult
  constructor(answer: ToolResult) {
    super('refused', answer.text)
    this.answer = answer
  }
}

interface Parts {
  session: Session
  caller: CallerContext
  record: CallRecord
  def: ToolDef
  /** Its arguments without their secrets, and as the person reads them. */
  told: unknown
  gives: QuestionLine['gives']
  mode: AgentMode
  allowance: Allowance | undefined
  /** What the agent read from outside (`Questions.outside`), which the person is told of. */
  outside: readonly string[]
  /** The line it is made by, which the person said yes to. */
  line?: string | undefined
  /** What its runs do besides what they cost, as `mode` has them, and whether 自动 asks about any of that. */
  acts: readonly Judged[]
  auto: boolean
  audience: Audience
  turnCap(): Cost
}

export class SpendConsent {
  readonly #p: Parts
  /** What the call may spend without asking. */
  readonly allowance: Allowance | undefined
  /** What the call says where a spend of it has no yes yet. */
  waits: ToolResult | undefined
  #spent = false
  /** It did something before the spend that waits, so made again it would do that over. */
  over = false

  constructor(parts: Parts) {
    this.#p = parts
    // In 全部审核 each spend is asked about by itself, so none stands for another.
    const own = parts.mode === 'review' ? undefined : parts.allowance
    this.allowance = own ?? (parts.mode === 'auto' ? this.#ofTask() : undefined)
  }

  /** What a yes of the task lets it spend. */
  #ofTask(): Allowance | undefined {
    const { session, caller } = this.#p
    const { turn } = taskOf(caller)
    const cap = turn === undefined ? undefined : session.questions?.given(askerOf(caller), turn).cap
    return cap && turn !== undefined ? { cap, used: () => session.ledger.turn(turn).total } : undefined
  }

  of(request: Request): Consent {
    const { session, caller, mode, acts, record } = this.#p
    const { turn } = taskOf(caller)
    const sent = turn === undefined ? [] : (session.questions?.given(askerOf(caller), turn).platforms ?? [])
    // Made again after a yes, the call would do over what it did before this spend, and pay again for one before it. A
    // run can be started by itself then; anything else is held until the person answers, as a run is at a step.
    const over = this.#spent || (request.kind === 'spend' && record.changes.length > 0)
    this.#spent = true
    this.over = over || record.changes.length > 0
    return {
      mode,
      asks: acts.some(({ verdict, risks }) => verdict !== 'do' && risks.length > 0),
      sends: (platform) => sent.includes(platform),
      ...(over ? {} : { ask: (need) => this.#ask(request, need) }),
    }
  }

  async #ask(request: Request, need: Need): Promise<Allowance | undefined> {
    const { session, caller, record, def, told, gives, mode, acts, auto, audience, line, outside } = this.#p
    const { questions } = session
    if (!questions) throw new KernelError('unavailable', '现在无法询问用户')
    const { turn } = taskOf(caller)
    const terms = [...acts.flatMap((act) => [...act.risks, ...act.facts]), ...(need.past ? [PAST_BUDGET] : [])]
    const { platforms } = need
    const price = { cost: need.price.cost, unpriced: need.price.unpriced, hourly: need.price.hourly ?? [] }
    if (line !== undefined && questions.covers(line, { price, platforms, terms })) return undefined
    const { signal: _signal, ...what } = request
    const run = what.kind === 'spend' ? undefined : { ...what, nodes: [...new Set(what.nodes)].toSorted() }
    const cards = cardsAsked(session.bus.document, run?.nodes ?? (what.kind === 'spend' ? (what.targets ?? []) : []))
    const cost = sumCosts(need.price.cost)
    const cap = this.#offered(cost)
    const facts = [
      ...new Set([
        ...acts.flatMap((act) => act.facts),
        ...need.facts,
        ...readFacts(outside),
        ...(cap ? [`同意后，这个任务最多可以再花 ${money(cap)}，不再逐次询问`] : []),
      ]),
    ]
    const again =
      run && record.changes.length
        ? `start that run alone, with generate and what: ${run.kind}, as what this call changed before it is done`
        : undefined
    const digest = (made: Readonly<Record<string, string>> = {}) =>
      run
        ? digestOf('run', { ...run, nodes: run.nodes.map((id) => made[id] ?? id) })
        : digestOf(def.name, [renamed(told, made), need.title])
    const wanted: Wanted = {
      who: askerOf(caller),
      ...(turn === undefined ? {} : { turn }),
      agent: origin(caller.actor, undefined).label,
      ...(record.task.task === undefined ? {} : { task: record.task.task }),
      account: caller.account ?? OWNER,
      ...(def.admin ? { scope: 'admin' as const } : {}),
      ...(Object.keys(cards)[0] === undefined ? {} : { node: Object.keys(cards)[0] }),
      // A run that costs nothing and stays here is asked about with the rest of the task.
      joins:
        mode === 'review' &&
        !need.past &&
        !price.cost.length &&
        !price.unpriced.length &&
        !platforms.length &&
        !acts.some((act) => act.risks.length),
      ...(turn === undefined ? {} : { spent: (currency: string) => amountIn(session.ledger.turn(turn).total, currency) }),
      as: digest,
      line: {
        title: run ? need.title : nameIn(need.title),
        gives: run ? [] : gives,
        objects: Object.values(cards).map((card) => card.name),
        facts,
        irreversible: need.price.cost.length > 0 || need.price.unpriced.length > 0,
        call: record.id,
        // A run is the same run whichever tool starts it.
        digest: digest(),
        cards,
        terms: [...new Set([...terms, ...platforms])],
        modes: need.always || auto ? ['review', 'auto'] : ['review'],
        price,
        platforms,
        ...(cost.length ? { cost } : {}),
        ...(cap ? { cap } : {}),
        ...(again ? { again } : {}),
      },
    }
    const ruling = await questions.rule(wanted)
    caller.signal.throwIfAborted()
    if (ruling.is === 'free') return undefined
    if (ruling.is === 'yes') {
      record.waited = ruling.waited
      record.agreed = true
      return mode === 'auto' ? (this.#p.allowance ?? this.#ofTask()) : undefined
    }
    const unknown = [...new Set(need.price.unpriced.map(({ platform }) => platform))]
    const about = [...cost.map(money), ...unknown.map((platform) => `a price nobody knows on ${platform}`)].join(' + ')
    throw this.#waiting(ruling, about && ruling.is === 'wait' ? `${need.title}, about ${about}` : need.title, audience, again)
  }

  #waiting(ruling: Extract<Ruling, { is: 'no' | 'wait' }>, title: string, audience: Audience, again: string | undefined): Waits {
    this.#p.record.ruled = ruling
    this.waits = ruledOut(ruling, title, audience, again)
    return new Waits(this.waits)
  }

  /** What a yes lets the task spend from then on, where nothing says it yet: this and about as much more as a turn may. */
  #offered(cost: Cost[]): Cost | undefined {
    const { mode, allowance, caller, turnCap } = this.#p
    const [only, other] = cost
    if (mode !== 'auto' || allowance || taskOf(caller).turn === undefined || !only || other) return undefined
    const most = turnCap()
    const { currency } = only
    return { currency, amount: Math.max(upToCent(only.amount * HEADROOM), most.currency === currency ? most.amount : 0) }
  }
}

const amountIn = (costs: Cost[], currency: string) => costs.reduce((sum, c) => sum + (c.currency === currency ? c.amount : 0), 0)
