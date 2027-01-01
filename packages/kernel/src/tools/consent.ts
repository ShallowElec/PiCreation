/**
 * How far one tool call goes with what it spends: by the agent's mode, and where that needs a yes, by the question the
 * call puts to the person, which it ends at (`questions.ts`). The budget gate weighs and says what a yes is needed for;
 * this has it asked, and says what a yes given before still covers.
 */
import type { ProjectDocument, Risk } from '@picreation/core'
import type { CallRecord } from '../activity'
import type { AgentMode } from '../shared/agentMode'
import { OWNER } from '../auth'
import { LimitRefusal } from '../computeTarget'
import { cardTitle, money, readImage, sumCosts } from '../shared/image'
import { stepsOf } from '../shared/steps'
import { studioSummary } from '../shared/studio'
import { KernelError } from '../shared/rpc'
import { nameIn } from '../plain'
import type { QuestionLine } from '../shared/question'
import {
  askerOf,
  cardState,
  digestOf,
  runDigest,
  runsOf,
  saidOf,
  taskOf,
  without,
  type Questions,
  type Ruling,
  type Wanted,
} from '../questions'
import type { Session } from '../session'
import { HEADROOM, origin, upToCent, type Allowance, type Consent, type Need, type SpendGate, type SpendRequest } from '../spend'
import type { Cost } from '@picreation/plugin-api'
import type { Judged } from './acts'
import { checkDownload } from './compute'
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
  /** The component a run told the person it would install before running. */
  install: { bytes?: number } | null
  /** Lines of a single batch are asked together, never with an unrelated tool's question. */
  batch?: string | undefined
  nth?: number | undefined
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

type Authority = Pick<Parts, 'session' | 'caller' | 'allowance'>

/** A token's allowance covers sending too. A task's only covers the platforms the person saw. */
function authority({ session, caller, allowance }: Authority, mode: AgentMode) {
  const { turn } = taskOf(caller)
  const given = !allowance && turn !== undefined ? session.questions?.given(askerOf(caller), turn) : undefined
  const cap = given?.cap
  const task =
    mode === 'auto' && cap && turn !== undefined
      ? { cap, ...(given?.rates && { rates: given.rates }), used: () => session.ledger.turn(turn).total }
      : undefined
  return {
    allowance: mode === 'review' ? undefined : (allowance ?? task),
    sends: (platform: string) => allowance !== undefined || !!given?.platforms.includes(platform),
  }
}

const asksBesidesPrice = (acts: readonly Judged[]) => acts.some(({ verdict, risks }) => verdict !== 'do' && risks.length > 0)

function termsOf(acts: readonly Judged[], need: Need) {
  const { platforms, past, price } = need
  const { cost, unpriced, hourly = [], rates } = price
  const terms = [...acts.flatMap((act) => [...act.risks, ...act.facts]), ...(past ? [PAST_BUDGET] : []), ...platforms]
  return { terms: [...new Set(terms)], price: { cost, unpriced, hourly, ...(rates && { rates }) }, platforms }
}

function identified(document: ProjectDocument, nodes: string[], as: Wanted['as']) {
  return {
    as,
    planned: Object.fromEntries(nodes.map((id) => [id, cardState(document, id, true)])),
    line: { digest: as({}), cards: cardsAsked(document, nodes, true) },
  }
}

/** The same decision as at spend time, but with the draft's cards, without taking a yes or making a question. */
export async function previewRun(
  gate: Pick<SpendGate, 'quote'>,
  request: SpendRequest,
  document: ProjectDocument,
  parts: Authority & Pick<Parts, 'batch' | 'nth'> & { mode: AgentMode; acts: readonly Judged[]; spent?: Cost[] | undefined },
) {
  const { session, caller, mode, acts, batch, nth, spent } = parts
  const { questions } = session
  const who = askerOf(caller)
  const { allowance, sends } = authority(parts, mode)
  const need = await gate.quote(request, allowance, { document, spent, sends, asks: asksBesidesPrice(acts) })
  // A backend still starting when the preview began may only be known once it was priced.
  const before = questions?.refusedRun(
    { who, ...taskOf(caller) },
    runsOf(document, request.kind, request.nodes, request, { session, account: caller.account }),
  )
  const { cost, unpriced } = need?.price ?? { cost: [], unpriced: [] }
  const platforms = need?.platforms ?? []
  const risks: Risk[] = []
  if (cost.length || unpriced.length) risks.push('money')
  if (platforms.length) risks.push('send')
  let asks = !!need && !before?.same && mode !== 'bypass' && (mode === 'review' || need.always || !!before)
  if (asks && need && !before && questions) {
    const call = identified(document, request.nodes, (made) => runDigest(request, made))
    asks = !questions.approved({ who, ...(batch && { batch }), ...call, line: { ...call.line, nth, ...termsOf(acts, need) } })
  }
  if (spent && cost.length && !asks && !before?.same) spent.splice(0, spent.length, ...sumCosts([...spent, ...cost]))
  return { asks, risks, cost, platforms, ...(unpriced.length && { unpriced }), ...(before?.same && { refused: true as const }) }
}

/** A person choosing between two runs of the same card needs to see where each stops. */
function stepOptions(document: ProjectDocument, run: Extract<Request, { nodes: string[] }>): QuestionLine['gives'] {
  if (run.kind === 'generate')
    return run.nodes.flatMap((id) => {
      const card = readImage(document.nodes[id])
      const studio = card?.recipe?.creation?.studio
      return card && studio
        ? [{ title: nameIn(cardTitle(document, card)), value: `${studioSummary(studio)} · 使用 ${studio.media.length} 份已保存的项目素材` }]
        : []
    })
  if (run.kind !== 'steps') return []
  const gives: QuestionLine['gives'] = []
  if (run.until !== undefined) {
    const picture = readImage(document.nodes[run.nodes[0]!])
    const index = picture ? stepsOf(picture).findIndex((step) => step.id === run.until) : -1
    gives.push({ title: '运行到', value: index < 0 ? '指定步骤不存在' : `第 ${index + 1} 步` })
  }
  if (run.again && run.until !== undefined) gives.push({ title: '重新运行', value: '最后一步' })
  if (run.free) gives.push({ title: '运行范围', value: '仅免费步骤' })
  return gives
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
    return authority(this.#p, this.#p.mode()).allowance
  }

  /** The runs `request` starts, as a no to any of them knows them. */
  #runsOf(request: Request, cards?: Wanted['line']['cards']): Record<string, string> {
    const { session, def, targets, digest, caller } = this.#p
    const { document } = session.bus
    if (request.kind !== 'spend') return runsOf(document, request.kind, request.nodes, request, { session, account: caller.account, cards })
    return runsOf(document, def.name, [...targets, ...(request.targets ?? [])], digest(without(targets)))
  }

  /** What `request` is known by. */
  #call(request: Request): Pick<Wanted, 'as' | 'planned'> & { line: Pick<Wanted['line'], 'digest' | 'cards' | 'runs'> } {
    const { document } = this.#p.session.bus
    const nodes = (request.kind === 'spend' ? request.targets : request.nodes) ?? []
    // A run is the same run whichever tool starts it.
    const as: Wanted['as'] = (made) =>
      request.kind === 'spend' ? digestOf(this.#p.def.name, [this.#p.digest(made), request.title]) : runDigest(request, made)
    const call = identified(document, nodes, as)
    return { ...call, line: { ...call.line, runs: this.#runsOf(request, call.line.cards) } }
  }

  /** The no that stands to what `request` starts (`Questions.refusedRun`). */
  #refused(request: Request) {
    const { session, caller } = this.#p
    return session.questions?.refusedRun({ who: askerOf(caller), ...taskOf(caller) }, this.#runsOf(request))
  }

  of(request: Request): Consent {
    const { record, caller } = this.#p
    const compute = caller.limits?.compute
    const before = this.#refused(request)
    if (before?.same) throw this.#waiting(before, before.title, this.#p.audience, undefined)
    const { mode, acts } = this.#p
    const { sends } = authority(this.#p, mode())
    // A production take already has its own card and one-shot approval. Replaying the tool would create another
    // card, not finish the approved edit. Ordinary canvas runs can still be started on their own.
    const held = this.#spent || (request.kind === 'spend' ? record.changes.length > 0 : request.only !== undefined)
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
        return before !== undefined || asksBesidesPrice(acts(now))
      },
      sends,
      immediate: !held,
      ask: (need) => this.#ask(request, need, held, mode()),
      stands: () => {
        // Outside spends, such as a billed machine connection, have no job snapshot to recheck against the new location.
        if (request.kind === 'spend' && compute !== caller.limits?.compute)
          throw new LimitRefusal('运行位置已更改，请按新限制重新确认这次操作')
        // Said while the price was looked up: made again, the call is put to them beside it.
        const no = this.#refused(request)
        if (no && no.id !== before?.id) throw this.#waiting(no, no.title, this.#p.audience, undefined)
        if (this.#p.install) checkDownload(caller, this.#p.install.bytes)
      },
    }
  }

  async #ask(request: Request, need: Need, held: boolean, mode: AgentMode): Promise<Allowance | undefined> {
    const { session, caller, record, def, gives, audience, line, outside } = this.#p
    const { questions } = session
    const acts = this.#p.acts(mode)
    if (!questions) throw new KernelError('unavailable', '现在无法询问用户')
    const { turn } = taskOf(caller)
    const { terms, platforms, price } = termsOf(acts, need)
    if (line !== undefined && !this.#refused(request) && questions.covers(line, { price, platforms, terms })) return undefined
    const { signal, ...what } = request
    const run = what.kind === 'spend' ? undefined : what
    const call = this.#call(request)
    const { cards } = call.line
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
    const wanted: Wanted = {
      who: askerOf(caller),
      ...(turn === undefined ? {} : { turn }),
      agent: origin(caller.actor, undefined).label,
      ...saidOf(caller, record),
      account: caller.account ?? OWNER,
      ...(def.admin ? { scope: 'admin' as const } : {}),
      ...(Object.keys(cards)[0] === undefined ? {} : { node: Object.keys(cards)[0] }),
      // A run that costs nothing and stays here is asked about with the rest of the task.
      ...(this.#p.batch && { batch: this.#p.batch }),
      joins:
        !held &&
        (this.#p.batch !== undefined ||
          (mode === 'review' &&
            !need.past &&
            !price.cost.length &&
            !price.unpriced.length &&
            !platforms.length &&
            !acts.some((act) => act.risks.length))),
      ...call,
      line: {
        ...call.line,
        title: run ? need.title : nameIn(need.title),
        effect: def.effect,
        ...(this.#p.nth === undefined ? {} : { nth: this.#p.nth }),
        gives: run ? stepOptions(session.bus.document, run) : gives(),
        facts,
        irreversible: need.price.cost.length > 0 || need.price.unpriced.length > 0,
        call: record.id,
        terms,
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
      ? await this.#held(questions, () => ({ ...wanted, line: { ...wanted.line, ...this.#call(request).line } }), signal)
      : await questions.rule(wanted)
    caller.signal.throwIfAborted()
    if (ruling.is === 'free') return undefined
    if (ruling.is === 'yes') {
      record.waited = ruling.waited
      record.agreed = true
      return mode === 'auto' ? authority(this.#p, mode).allowance : undefined
    }
    const unknown = [...new Set(need.price.unpriced.map(({ platform }) => platform))]
    const dear = [...cost.map(money), ...unknown.map((platform) => `a price nobody knows on ${platform}`)].join(' + ')
    throw this.#waiting(ruling, dear && ruling.is === 'wait' ? `${need.title}, about ${dear}` : need.title, audience, again)
  }

  /** Holds the call until the person answers, and takes the question back when the call ends first. */
  async #held(questions: Questions, asks: () => Wanted, stop?: AbortSignal): Promise<Ruling> {
    const { caller, record } = this.#p
    const signal = stop ? AbortSignal.any([caller.signal, stop]) : caller.signal
    const who = askerOf(caller)
    let answered: (() => void) | undefined
    try {
      for (;;) {
        const ruling = await questions.rule(asks())
        if (ruling.is !== 'wait') return ruling
        const id = questions.waiting(who).find(({ no }) => no === ruling.no)?.id
        if (id !== undefined) answered ??= record.asked(id)
        const stands = await questions.settled(who, ruling.no, AGES_MS, signal)
        signal.throwIfAborted()
        if (stands === 'gone') throw new KernelError('refused', '询问已取消')
      }
    } finally {
      answered?.()
      // Two conversations can be waiting for the same run. Only this call's unused approval expires with it.
      await questions.withdraw((q, line) => q.who === who && line.call === record.id && !line.used && line.answer?.yes !== false, 'gone')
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

const amountIn = (costs: Cost[], currency: string) => costs.reduce((sum, c) => sum + (c.currency === currency ? c.amount : 0), 0)
