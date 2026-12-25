/**
 * How far one tool call goes with what it spends: by the agent's mode, and where that needs a yes, by the question the
 * call puts to the person, which it ends at (`questions.ts`). The budget gate weighs and says what a yes is needed for;
 * this has it asked, and says what a yes given before still covers.
 */
import type { ProjectDocument } from '@picreation/core'
import type { CallRecord } from '../activity'
import type { AgentMode } from '../shared/agentMode'
import { OWNER } from '../auth'
import { money, sumCosts } from '../shared/image'
import { KernelError } from '../shared/rpc'
import { nameIn } from '../plain'
import type { QuestionLine } from '../shared/question'
import { askerOf, cardState, digestOf, runDigest, runsOf, taskOf, type Questions, type Ruling, type Wanted } from '../questions'
import type { Session } from '../session'
import { HEADROOM, origin, upToCent, type Allowance, type Consent, type Need } from '../spend'
import type { Cost } from '@picreation/plugin-api'
import type { Judged } from './acts'
import { cardsAsked, readFacts, ruledOut } from './questions'
import type { Audience, CallerContext, ToolContext, ToolDef, ToolResult } from './registry'

type Request = Parameters<ToolContext['spend']>[0]

/** The longest a timer goes, after which a call that is held looks again. */
const AGES_MS = 2 ** 31 - 1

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
  /** Its digest, its cards that are of `made` named so, and its arguments as the person reads them. */
  digest(made: Readonly<Record<string, string>>): string
  gives(): QuestionLine['gives']
  /** The mode by now, which the person may have changed since the call began. */
  mode(): AgentMode
  /** What its agent was given to spend, by which it does not go in 全部审核. */
  allowance: Allowance | undefined
  /** What the agent read from outside (`Questions.outside`), which the person is told of. */
  outside: readonly string[]
  /** The line it is made by, which the person said yes to. */
  line?: string | undefined
  /** The cards it was pointed at. */
  targets: readonly string[]
  /** What its runs do besides what they cost, as `mode` has them. */
  acts(mode: AgentMode): readonly Judged[]
  /** What the agent calls a card. */
  handle(node: string): string
  audience: Audience
  turnCap(): Cost
}

export class SpendConsent {
  readonly #p: Parts
  /** What the call says where a spend of it has no yes yet. */
  waits: ToolResult | undefined
  #spent = false
  /** It did something before the spend that waits, so made again it would do that over. */
  over = false

  constructor(parts: Parts) {
    this.#p = parts
  }

  /** What the call may spend without asking, by now. */
  get allowance(): Allowance | undefined {
    const mode = this.#p.mode()
    // In 全部审核 each spend is asked about by itself, so none stands for another.
    return mode === 'review' ? undefined : (this.#p.allowance ?? (mode === 'auto' ? this.#ofTask() : undefined))
  }

  /** What a yes of the task lets it spend. */
  #ofTask(): Allowance | undefined {
    const { session, caller } = this.#p
    const { turn } = taskOf(caller)
    const cap = turn === undefined ? undefined : session.questions?.given(askerOf(caller), turn).cap
    return cap && turn !== undefined ? { cap, used: () => session.ledger.turn(turn).total } : undefined
  }

  /** The runs `request` starts, as a no to any of them knows them. */
  #runsOf(request: Request): string[] {
    if (request.kind !== 'spend') return runsOf(request.kind, request.nodes)
    return runsOf(this.#p.def.name, [...this.#p.targets, ...(request.targets ?? [])])
  }

  /** The no that is the person's last word on what `request` starts (`Questions.refusedRun`). */
  #refused(request: Request) {
    const { session, caller } = this.#p
    const { document } = session.bus
    const call = request.kind === 'spend' ? undefined : request
    return session.questions?.refusedRun(
      { who: askerOf(caller), ...taskOf(caller) },
      this.#runsOf(request),
      call && {
        as: (made) => runDigest(call, made),
        planned: runState(document, call.nodes),
        line: { digest: runDigest(call), cards: cardsAsked(document, call.nodes) },
      },
    )
  }

  of(request: Request): Consent {
    const { session, caller, record } = this.#p
    const before = this.#refused(request)
    if (before?.same) throw this.#waiting(before, before.title, this.#p.audience, undefined)
    const { mode, acts } = this.#p
    const { turn } = taskOf(caller)
    const sent = turn === undefined ? [] : (session.questions?.given(askerOf(caller), turn).platforms ?? [])
    // Made again after a yes, the call would do over what it did before this spend, and pay again for one before it. A
    // run can be started by itself then; anything else is held until the person answers, however long.
    const held = this.#spent || (request.kind === 'spend' && record.changes.length > 0)
    this.#spent = true
    this.over = held || record.changes.length > 0
    return {
      // It may wait for a price or its turn, while which the person sets another mode or the time of one ends.
      get mode() {
        return mode()
      },
      get asks() {
        const now = mode()
        if (now === 'bypass') return false
        return before !== undefined || acts(now).some(({ verdict, risks }) => verdict !== 'do' && risks.length > 0)
      },
      // Whoever let it spend by itself let it send, too.
      sends: (platform) => this.#p.allowance !== undefined || sent.includes(platform),
      ask: (need) => this.#ask(request, need, held, mode()),
      stands: () => {
        // Said while the price was looked up: made again, the call is put to them beside it.
        const no = this.#refused(request)
        if (no && no.id !== before?.id) throw this.#waiting(no, no.title, this.#p.audience, undefined)
      },
    }
  }

  async #ask(request: Request, need: Need, held: boolean, mode: AgentMode): Promise<Allowance | undefined> {
    const { session, caller, record, def, gives, audience, line, outside } = this.#p
    const { questions } = session
    const acts = this.#p.acts(mode)
    if (!questions) throw new KernelError('unavailable', '现在无法询问用户')
    const { turn } = taskOf(caller)
    const terms = [...acts.flatMap((act) => [...act.risks, ...act.facts]), ...(need.past ? [PAST_BUDGET] : [])]
    const { platforms } = need
    const price = { cost: need.price.cost, unpriced: need.price.unpriced, hourly: need.price.hourly ?? [] }
    if (line !== undefined && !this.#refused(request) && questions.covers(line, { price, platforms, terms })) return undefined
    const { signal: _signal, ...what } = request
    const run = what.kind === 'spend' ? undefined : what
    const about = run?.nodes ?? (what.kind === 'spend' ? (what.targets ?? []) : [])
    const cards = cardsAsked(session.bus.document, about, run !== undefined)
    const cost = sumCosts(need.price.cost)
    const cap = mode === 'auto' ? this.#offered(cost) : undefined
    const facts = [
      ...new Set([
        ...acts.flatMap((act) => act.facts),
        ...need.facts,
        ...readFacts(outside),
        ...(cap ? [`这个任务里最多花 ${money(cap)}，不再问`] : []),
      ]),
    ]
    const again =
      run && record.changes.length
        ? `start that run alone, with generate and what: ${run.kind}, as what this call changed before it is done`
        : undefined
    const digest = (made: Readonly<Record<string, string>> = {}) =>
      run ? runDigest(run, made) : digestOf(def.name, [this.#p.digest(made), need.title, ...(held ? [record.id] : [])])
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
        !held &&
        mode === 'review' &&
        !need.past &&
        !price.cost.length &&
        !price.unpriced.length &&
        !platforms.length &&
        !acts.some((act) => act.risks.length),
      as: digest,
      planned: runState(session.bus.document, about),
      line: {
        title: run ? need.title : nameIn(need.title),
        effect: def.effect,
        gives: run ? [] : gives(),
        facts,
        irreversible: need.price.cost.length > 0 || need.price.unpriced.length > 0,
        call: record.id,
        // A run is the same run whichever tool starts it.
        digest: digest(),
        runs: this.#runsOf(request),
        cards,
        terms: [...new Set([...terms, ...platforms])],
        modes: need.always || this.#p.acts('auto').some(({ verdict }) => verdict !== 'do') ? ['review', 'auto'] : ['review'],
        price,
        platforms,
        ...(cost.length ? { cost } : {}),
        ...(cap ? { cap } : {}),
        ...(again ? { again } : {}),
        ...(held ? { held } : {}),
      },
    }
    const ruling = held
      ? await this.#held(questions, () => ({
          ...wanted,
          line: { ...wanted.line, cards: cardsAsked(session.bus.document, about, run !== undefined) },
        }))
      : await questions.rule(wanted)
    caller.signal.throwIfAborted()
    if (ruling.is === 'free') return undefined
    if (ruling.is === 'yes') {
      record.waited = ruling.waited
      record.agreed = true
      return mode === 'auto' ? (this.#p.allowance ?? this.#ofTask()) : undefined
    }
    const unknown = [...new Set(need.price.unpriced.map(({ platform }) => platform))]
    const dear = [...cost.map(money), ...unknown.map((platform) => `a price nobody knows on ${platform}`)].join(' + ')
    throw this.#waiting(ruling, dear && ruling.is === 'wait' ? `${need.title}, about ${dear}` : need.title, audience, again)
  }

  /** Holds the call until the person answers, and takes the question back when the call ends first. */
  async #held(questions: Questions, asks: () => Wanted): Promise<Ruling> {
    const { caller, record } = this.#p
    const { who, line } = asks()
    let answered: (() => void) | undefined
    try {
      for (;;) {
        const ruling = await questions.rule(asks())
        if (ruling.is !== 'wait') return ruling
        const id = questions.waiting(who).find(({ no }) => no === ruling.no)?.id
        if (id !== undefined) answered ??= record.asked(id)
        const stands = await questions.settled(who, ruling.no, AGES_MS, caller.signal)
        caller.signal.throwIfAborted()
        if (stands === 'gone') throw new KernelError('refused', '询问已取消')
      }
    } finally {
      answered?.()
      await questions.withdraw((_, { digest, answer }) => digest === line.digest && !answer, 'gone')
    }
  }

  #waiting(ruling: Extract<Ruling, { is: 'no' | 'wait' }>, title: string, audience: Audience, again: string | undefined): Waits {
    this.#p.record.ruled = ruling
    this.waits = ruledOut(ruling, title, audience, again)
    return new Waits(this.waits)
  }

  /**
   * What a yes lets the task spend in all, where nothing says it yet: what it has spent, and then this and about as much
   * more as a turn may.
   */
  #offered(cost: Cost[]): Cost | undefined {
    const { caller, turnCap, session } = this.#p
    const { turn } = taskOf(caller)
    const [only, other] = cost
    if (this.#p.allowance || turn === undefined || !only || other) return undefined
    const most = turnCap()
    const { currency } = only
    const more = Math.max(upToCent(only.amount * HEADROOM), most.currency === currency ? most.amount : 0)
    return { currency, amount: upToCent(amountIn(session.ledger.turn(turn).total, currency) + more) }
  }
}

/** The cards of a run as a line of a plan knows them (`Line.planned`). */
const runState = (document: ProjectDocument, nodes: readonly string[]) =>
  Object.fromEntries(nodes.map((id) => [id, cardState(document, id, true)]))
const amountIn = (costs: Cost[], currency: string) => costs.reduce((sum, c) => sum + (c.currency === currency ? c.amount : 0), 0)
