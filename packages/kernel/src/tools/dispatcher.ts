/**
 * Every tool call, from the built-in agent and from MCP, passes here: the tool is looked up, its arguments are checked
 * and their handles resolved, and its effect is held to what the caller may do before it runs. This is the first of two
 * lines: the bus refuses the deletes of any actor but the person that carry no grant, and only this dispatcher issues
 * grants, once its agent's mode or the person let the call through, so a call that comes around it is still stopped.
 */
import { randomUUID } from 'node:crypto'
import type { Actor, Change, EdgeRecord, Effect } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { IN_ENGLISH } from '@picreation/plugin-api/issues'
import { z } from 'zod'
import { callUnderWay, CallRecord, type Activity } from '../activity'
import { atMost, declared, nameOf, without } from '../activityChanges'
import { LimitRefusal, runCompute } from '../computeTarget'
import { workUnderWay } from '../downloadWork'
import type { Grants } from '../permissions'
import { OVER_MS, STOPPED, STOPPED_BY_PERSON, type Live } from '../live'
import type { Session } from '../session'
import { askerOf, cardState, modesThat, saidOf, taskOf, type Wanted } from '../questions'
import { origin, type Allowance, type SpendGate } from '../spend'
import type { ActivityEntry } from '../shared/activity'
import type { AskAnswer, AskRequest } from '../shared/ask'
import type { BackendInfo } from '../shared/api'
import type { Principal, Scope as TokenScope } from '../shared/auth'
import type { ActionAnswer, ActionCall } from './general'
import { agentKey } from '../agentModes'
import { OWNER } from '../auth'
import { modeNow, type AgentMode } from '../shared/agentMode'
import { inWords, messageOf, UNKNOWN } from '../shared/reason'
import { KernelError, type CallContext, type ErrorCode } from '../shared/rpc'
import { actions } from './actionIndex'
import { withoutSecrets } from '../said'
import type { Overwrites } from './fresh'
import { told } from '../told'
import { aboutOf, actsOf, judge, locationTerms, type Judged } from './acts'
import { callDigest, givenBy, toldOf } from './asked'
import { Handles, resolveHandles } from './handles'
import { checkDownload, computeScope } from './compute'
import { previewRun, SpendConsent } from './consent'
import { beforeSpend } from './once'
import { proposed, resultsAside } from './plan'
import { cardsAsked, readFacts, inNews, inWaiting, ruledOut } from './questions'
import {
  MAX_IMAGES,
  type Audience,
  type CallerContext,
  type JsonSchema,
  type ToolContext,
  type ToolDef,
  type ToolRegistry,
  type ToolResult,
} from './registry'

/** How far a caller may go without the person: a read-only MCP token, one that may edit, one that may also spend. */
export type Tier = 'read' | 'edit' | 'run'

/** The scopes each tier needs, all of them: a token with fewer is of the tier below. */
const TIERS: [Tier, TokenScope[]][] = [
  ['run', ['view', 'edit', 'run']],
  ['edit', ['view', 'edit']],
  ['read', ['view']],
]

/** How far a caller with a token of `scopes` may go; null for one that may not even look at the project. */
export const tierOf = (scopes: readonly TokenScope[]): Tier | null =>
  TIERS.find(([, needs]) => needs.every((scope) => scopes.includes(scope)))?.[0] ?? null

export interface Scope extends Pick<CallContext, 'principal' | 'remote'> {
  audience: Audience
  tier: Tier
  /** What the caller may spend on runs without asking. */
  allowance?: Allowance
  /** Whether the caller's token holds `admin`, which a tool that reaches the owner's machine or app needs. */
  admin?: boolean
  /** How far it goes without asking where the project has no mode of its own for it; 自动 when left out. */
  mode?: AgentMode
}

export interface DispatcherOptions {
  registry: ToolRegistry
  desktop?: boolean
  owner?(): Principal
  keptSource?: ToolContext['keptSource']
  pluginEffect?: ToolContext['pluginEffect']
  billed?: ToolContext['billed']
  offering?(account: string): BackendInfo
  /** The open project's session; throws when none is open. */
  session(): Session
  /** The grants the session's bus checks. */
  grants: Grants
  spend: Pick<SpendGate, 'run' | 'quote'>
  /** Explicit disclosures are never approved by an agent mode or a plan. */
  ask?(request: AskRequest, signal: AbortSignal): Promise<AskAnswer>
  /** What the person `account` lets one turn of an agent spend, which a yes to a task's first spend offers at least. */
  turnCap(account: string): Cost
  /** `ToolContext.missing`. */
  missing: ToolContext['missing']
  /** The person's own activity, for a call their agent makes while no project is open; none to do without. */
  own?(account: string | undefined): Promise<Activity | null>
  /** Which agents are at work, for the pages, and which were stopped. */
  live?: Live
  /** Whether the kernel serves members, whose agents are told no folder of the server's. */
  served?: boolean
  /** Reports a tool that failed in a way it did not name, or a call the ledger could not record, for the log. */
  error(message: string): void
  /** Makes the turn ids of tasks. */
  newId(): string
}

/** What a result may hold: past this, a model's context fills with one answer. */
export const MAX_TEXT = 32_000

const RANK: Record<Tier, number> = { read: 0, edit: 1, run: 2 }

/** The tier a call of `effect` needs; a delete is an edit that the person may have to approve too. */
const NEEDS: Record<Effect, Tier> = { read: 'read', edit: 'edit', destructive: 'edit', run: 'run' }

const TASK_OVER = 'This task is finished already, and the person was told so. Start another for what comes next.'
const REPEATED = '已收到相同请求，未再次执行'

const UNANSWERED: Record<Exclude<AskAnswer['action'], 'accept'>, string> = {
  decline: 'The person declined. Do not try again unless they ask for it.',
  cancel: 'The question was cancelled.',
  timeout: 'Nobody answered in time.',
  unavailable: 'No page is open to ask the person.',
}

/** Whether the action by this id changes something that is not of the project, as the plugins installed. */
function actsOutside(id: string): boolean {
  const entry = actions().get(id)
  return (
    !!entry &&
    entry.undo !== 'look' &&
    !['page', 'shell', 'worker'].includes(entry.source) &&
    !['canvas', 'film', 'queue'].includes(entry.at)
  )
}

type ToolCall = CallRecord & { conflicts?: Overwrites[] }

export class Dispatcher {
  readonly #options: DispatcherOptions
  /** Handles per actor, per open project: a handle of one project means nothing in the next. */
  readonly #handles = new WeakMap<Session, Map<Actor, Handles>>()
  /** The label of each task started in an open project, by its turn id; it goes when the project does. */
  readonly #tasks = new WeakMap<Session, Map<string, string>>()
  /** The tasks their agents said are done, by their turn ids. */
  readonly #finished = new Set<string>()
  /** The turn that what an outside agent calls in no task is of, and when it last called: one goes on until it pauses. */
  readonly #loose = new WeakMap<Session, Map<Actor, { turn: string; last: number }>>()

  constructor(options: DispatcherOptions) {
    this.#options = options
  }

  /**
   * Calls tool `name` with `rawArgs` as the model gave them. Never rejects: whatever goes wrong is an error result. However it ends, 活动 has it, and where
   * that cannot be the call goes on all the same.
   */
  async call(name: string, rawArgs: unknown, calling: CallerContext, scope: Scope): Promise<ToolResult> {
    const session = this.#openSession()
    const caller = session ? this.#inTurn(session, calling) : calling
    const activity = session ? session.activity : await this.#own(caller)
    const live = session && this.#options.live
    // A person who stops the agent ends the call as its own client's going away does.
    const heard = live ? { ...caller, signal: AbortSignal.any([caller.signal, live.signal(caller, session)]) } : caller
    const { record, ended } = this.#recorded(activity, session, name, rawArgs, heard)
    const stopped = live?.refuses(caller, name) ?? false
    const def = this.#options.registry.get(name)
    const over = stopped
      ? undefined
      : live?.began(caller, session!, record, def?.title ?? '未知工具', name === 'do_actions' ? [] : def?.does)
    let failure: unknown
    const result = await callUnderWay.run(record, () =>
      this.#answered(name, rawArgs, heard, scope, record, stopped, (error) => {
        failure = error
      }),
    )
    if (record.conflicts) {
      if (heard.signal.aborted) {
        const reason: unknown = caller.signal.reason
        result.text =
          reason instanceof KernelError
            ? told(reason, this.#options.served, scope.admin).message
            : 'Cancelled. Check what changed before continuing.'
        result.isError = true
      } else result.text = conflictReply(result.text, record.conflicts, this.#options.served)
      delete record.conflicts
    }
    const halted = result.isError && heard.signal.aborted && !caller.signal.aborted
    ended(result, failure)
    over?.()
    // What it does next goes on from the end of a call, which may have taken longer than a pause.
    const loose = session && this.#loose.get(session)?.get(caller.actor)
    if (loose && loose.turn === caller.turn) loose.last = Date.now()
    if (stopped || halted) return { text: STOPPED, isError: true }
    // An agent that never looks at its questions hears of the answers all the same.
    const news = (await session?.questions?.news(askerOf(caller)).catch((error: unknown) => this.#unsaid(error))) ?? []
    if (!news.length) return result
    if (name === 'find_action' || name === 'read_app' || name === 'do_actions') return { ...result, news: inNews(news) }
    return { ...result, text: `${inNews(news)}\n\n${result.text}` }
  }

  #unsaid(error: unknown): undefined {
    this.#options.error(`could not tell an agent what the person answered: ${messageOf(error)}`)
  }

  /** `caller` with a turn, which an undo names what it does by; an outside agent need not have started a task. */
  #inTurn(session: Session, caller: CallerContext): CallerContext {
    if (caller.turn !== undefined || !caller.actor.startsWith('external:')) return caller
    const loose = this.#loose.get(session) ?? new Map<Actor, { turn: string; last: number }>()
    this.#loose.set(session, loose)
    const now = Date.now()
    const had = loose.get(caller.actor)
    const previous = had ?? session.ledger.loose(caller.actor)
    const turn = previous && now - previous.last < OVER_MS ? previous.turn : randomUUID()
    loose.set(caller.actor, { turn, last: now })
    return { ...caller, turn, loose: true }
  }

  /** Records a call that was turned away before it could be made, for `error`, as one of a task there is none of. */
  turnedAway(name: string, rawArgs: unknown, caller: CallerContext, error: KernelError): void {
    const say = (activity: Activity | undefined) =>
      this.#recorded(activity, session, name, rawArgs, caller).ended({ text: error.message, isError: true }, error)
    const session = this.#openSession()
    if (session) say(session.activity)
    else void this.#own(caller).then(say)
  }

  async #own({ account }: CallerContext): Promise<Activity | undefined> {
    try {
      return (await this.#options.own?.(account)) ?? undefined
    } catch (error) {
      this.#options.error(`could not open the person's activity: ${messageOf(error)}`)
      return undefined
    }
  }

  /** What `work` gives; undefined when it throws, which the log hears: no call is held up by what is said of it. */
  #tried<T>(name: string, work: () => T): T | undefined {
    try {
      return work()
    } catch (error) {
      this.#options.error(`could not record tool ${name.slice(0, 64)} in the activity: ${messageOf(error)}`)
      return undefined
    }
  }

  /** The record of a call that begins now, and what has `activity` say how it ended. */
  #recorded(
    activity: Activity | undefined,
    session: Session | undefined,
    name: string,
    rawArgs: unknown,
    caller: CallerContext,
    action?: ActionCall,
    batch?: string,
  ) {
    const { registry } = this.#options
    const record: ToolCall = new CallRecord(randomUUID())
    record.agent = caller.name
    if (!activity)
      return {
        record,
        ended: () => {
          record.over = true
        },
      }
    const def = action?.def ?? registry.get(name)
    const at = Date.now()
    if (caller.turn !== undefined) {
      const task = caller.turnLabel?.replace(/^小派：/, '') ?? (session && this.#tasks.get(session)?.get(caller.turn))
      record.task = { turn: caller.turn, ...(task === undefined ? {} : { task }) }
    }
    // What it was given that nobody is to read, which the words of an error may hold too.
    const hidden = new Set<string>()
    const privateInput =
      name === 'learn' ||
      (name === 'propose_plan' && !!caller.learning) ||
      (name === 'read_skill' &&
        typeof rawArgs === 'object' &&
        rawArgs !== null &&
        'name' in rawArgs &&
        typeof rawArgs.name === 'string' &&
        rawArgs.name.startsWith('private:'))
    const args = this.#tried(name, () => {
      if (privateInput) return
      const kept = action ? undefined : def && declared(registry.marked(def), rawArgs, activity.cut, hidden)
      return kept !== undefined && JSON.stringify(kept).length <= MAX_TEXT ? kept : undefined
    })
    const preview = name === 'do_actions' && rawArgs !== null && typeof rawArgs === 'object' && 'check' in rawArgs && rawArgs.check === true
    const entry: ActivityEntry = {
      id: record.id,
      at,
      kind: 'tool',
      actor: caller.actor,
      ...(caller.name === undefined ? {} : { name: caller.name }),
      ...accountOf(caller),
      ...record.task,
      title: preview ? '预览操作' : (def?.title ?? '未知工具'),
      tool: name.slice(0, 64),
      ...(caller.checkpoint && { brief: caller.checkpoint }),
      ...(batch && { of: [batch] }),
      ...(def ? { effect: preview ? 'read' : def.effect } : {}),
      ...(def?.name !== 'do_actions' && (action?.def.name === 'action:runOn' || def?.does?.some(actsOutside)) ? { outside: true } : {}),
      ...(args === undefined ? {} : { args }),
    }
    // A look that never ended is nobody's loss, so it is written once, as it ends.
    const looks = entry.effect === 'read'
    if (!looks) this.#tried(name, () => activity.begin(entry))
    const ended = (result: ToolResult, failure: unknown, hint = false) => {
      record.over = true
      const ms = Date.now() - at
      const say = (more: Omit<Partial<ActivityEntry>, 'id'>) =>
        looks
          ? activity.add({ ...entry, ...(record.said === undefined ? {} : { kind: 'end', said: record.said }), ...more })
          : activity.end(record.id, more)
      const said = this.#tried(name, () => {
        const names = record.targets.length
          ? record.targets
          : record.given.slice(0, MAX_TARGETS).map((id) => ({ id, name: session ? nameOf(session.bus.document, id) : '' }))
        say({
          ms,
          ...record.task,
          ...(names.length ? { targets: names } : {}),
          ...atMost(record.changes),
          ...(action?.repeated && { title: REPEATED, outside: false }),
          ...(action?.materialsKept ? { materialsKept: action.materialsKept } : {}),
          ...(record.agreed ? { agreed: true } : {}),
          ...(record.waited ? { waited: record.waited } : {}),
          ...(record.within ? { within: record.within } : {}),
          ...(hint
            ? { outcome: 'unanswered' as const, reason: '已提示，等你操作' }
            : outcomeOf(record, result, failure, caller.signal.aborted, (text) =>
                privateInput ? '私人记忆或技能操作未完成' : activity.cut(without(text, hidden)),
              )),
        })
        return true
      })
      // How it ended at least, or it would seem to go on for good.
      if (!said) this.#tried(name, () => say({ ms, outcome: result.isError ? 'failed' : 'done' }))
    }
    return { record, ended }
  }

  #openSession(): Session | undefined {
    try {
      return this.#options.session()
    } catch {
      return undefined
    }
  }

  async #answered(
    name: string,
    rawArgs: unknown,
    caller: CallerContext,
    scope: Scope,
    record: CallRecord,
    stopped: boolean,
    failed: (error: unknown) => void,
  ): Promise<ToolResult> {
    try {
      if (stopped) throw new KernelError('forbidden', STOPPED_BY_PERSON)
      const result = await this.#call(name, rawArgs, caller, scope, record)
      if (!result.isError && !record.ruled) caller.did?.(this.#options.registry.get(name)?.title ?? name, record.given)
      return result
    } catch (error) {
      failed(error)
      if (error instanceof LimitRefusal) caller.limited?.(this.#options.registry.get(name)?.title ?? name, record.given, error.why)
      // With what the system said, as an agent mends by it what it wrote. Where that is all there is, it stands alone:
      // an agent would take the 请重试 before it at its word.
      const { message, detail } = told(error, this.#options.served, scope.admin)
      const text = [message === UNKNOWN && detail ? [] : message, detail ?? []].flat().join(': ')
      if (error instanceof KernelError) return { text, isError: true }
      if (caller.signal.aborted && caller.signal.reason === error)
        return { text: 'Cancelled. Check what changed before continuing.', isError: true }
      this.#options.error(`tool ${name} failed: ${messageOf(error)}`)
      return { text: `${name} failed: ${text}`, isError: true }
    }
  }

  /** A catalogue line goes through the very same decision and spend gate as a single-purpose tool. */
  async #action(call: ActionCall, batch: string, session: Session, caller: CallerContext, scope: Scope): Promise<ActionAnswer> {
    if (session !== this.#openSession()) throw new KernelError('conflict', '项目已切换')
    const { def } = call
    // The envelope already records a preview. Its lines must not appear as completed edits in the receipt.
    const { record, ended } = this.#recorded(
      call.check ? undefined : session.activity,
      session,
      'do_actions',
      undefined,
      caller,
      call,
      batch,
    )
    const live = this.#options.live
    // The authenticated request can predate a mode change made while another line was running.
    const over = call.check ? undefined : live?.began({ ...caller, standing: live.standing(caller) }, session, record, def.title, def.does)
    try {
      const result = await callUnderWay.run(record, () => this.#call(def.name, call.args, caller, scope, record, call, batch))
      const value = call.result
      const hint = !!value && typeof value === 'object' && 'status' in value && value.status === 'hint'
      ended(result, undefined, hint)
      if (record.ruled?.is === 'wait') return { status: 'waiting', reason: result.text }
      if (result.isError) return call.failure ?? { status: 'failed', reason: result.text }
      if (hint) return { status: 'waiting', result: value, reason: 'The person must finish this on their page. Do not retry.' }
      if (!call.check) caller.did?.(def.title, record.given)
      return call.check ? { status: 'check', result: call.preview } : { status: 'done', result: value }
    } catch (error) {
      if (error instanceof LimitRefusal) caller.limited?.(def.title, record.given, error.why)
      const { message, detail } = told(error, this.#options.served, scope.admin)
      const reason =
        call.secret && !(error instanceof KernelError)
          ? 'The private input could not be applied. Check the destination and try again.'
          : [message, detail].filter(Boolean).join(': ')
      ended({ text: reason, isError: true }, call.secret ? undefined : error)
      return { status: 'failed', reason }
    } finally {
      over?.()
    }
  }

  /** Tool `name` and its arguments, once `scope` may call it and they are right, with the ids its handles stand for in `handles`. */
  #checked(name: string, rawArgs: unknown, scope: Scope, handles: () => Pick<Handles, 'id'>): { def: ToolDef; args: unknown } {
    const { registry } = this.#options
    const def = registry.get(name)
    if (!def || !registry.list(scope.audience).includes(def)) {
      const names = registry
        .list(scope.audience)
        .map((d) => d.name)
        .join(', ')
      throw new KernelError('not-found', `There is no tool ${name}. The tools are: ${names}.`)
    }
    // Checked before the arguments, so a model is never asked to fix a call it may not make at all.
    if (RANK[scope.tier] < RANK[NEEDS[def.effect]]) {
      if (name === 'do_actions')
        throw new KernelError(
          'forbidden',
          'do_actions needs 编辑. Use read_app to look or ask the person to raise this connection’s reach.',
        )
      throw new KernelError('forbidden', `${name} ${VERB[def.effect]}, which this connection may not do.`)
    }
    if (def.admin && !scope.admin)
      throw new KernelError('forbidden', `${name} reaches this machine and the app, which this connection may not do.`)
    const parsed = def.input.safeParse(resolveHandles(registry.marked(def), rawArgs, handles()), IN_ENGLISH)
    if (!parsed.success) throw new KernelError('invalid', `Wrong arguments for ${name}:\n${z.prettifyError(parsed.error)}`)
    return { def, args: parsed.data }
  }

  async #call(
    name: string,
    rawArgs: unknown,
    caller: CallerContext,
    scope: Scope,
    record: ToolCall,
    action?: ActionCall,
    batch?: string,
  ): Promise<ToolResult> {
    const { grants, registry } = this.#options
    const { def, args } = action ?? this.#checked(name, rawArgs, scope, () => this.handlesOf(this.#options.session(), caller.actor))
    const marked = action?.schema ?? registry.marked(def)
    const finished = caller.turn !== undefined && this.#finished.has(caller.turn)
    if (finished && (def.effect !== 'read' || def.does?.some(actsOutside))) throw new KernelError('refused', TASK_OVER)
    const session = this.#options.session()
    const handles = this.handlesOf(session, caller.actor)
    const { questions } = session
    const cut = session.activity?.cut ?? ((text: string) => text)
    /** The mode by now: the person may change it, or its time may run out, while the call goes on. */
    const modeOf = (): AgentMode => {
      const here = modeNow(session.modes?.of(agentKey(caller)))
      const standing = this.#options.live?.standing(caller)
      return here ?? (standing ? modeNow(standing) : scope.mode) ?? 'auto'
    }
    const mode = modeOf()
    // What it read stays in its conversation past the turn or task it read it in, and may be what it does the next for.
    const reader = [askerOf(caller), undefined] as const
    const outside = questions?.outside(...reader) ?? []
    let approved = false
    const tasks = this.#tasks.get(session) ?? new Map<string, string>()
    this.#tasks.set(session, tasks)
    // Every tool of a task writes under its label, whichever writes first, since the turn's step keeps the first label.
    const task = caller.turn === undefined ? undefined : tasks.get(caller.turn)
    const turnLabel = caller.turnLabel ?? (task === undefined ? undefined : `${caller.name ?? '外部 Agent'}：${task}`)
    const principal = scope.principal ?? (scope.audience === 'builtin' ? this.#options.owner?.() : undefined)
    const compute = computeScope(caller)
    let install: { bytes?: number } | null = null
    const ctx: ToolContext = {
      ...caller,
      canSuggestEdits: !finished && RANK[scope.tier] >= RANK[NEEDS.edit],
      get compute() {
        return caller.limits?.compute ?? caller.compute
      },
      get downloadLimit() {
        return caller.limits?.downloadLimit ?? caller.downloadLimit
      },
      ...(principal && { principal }),
      local: !!this.#options.desktop && !this.#options.served && !scope.remote && (scope.audience === 'mcp' || principal?.kind === 'owner'),
      ...(this.#options.keptSource && { keptSource: this.#options.keptSource }),
      ...(this.#options.pluginEffect && { pluginEffect: this.#options.pluginEffect }),
      ...(this.#options.billed && { billed: this.#options.billed }),
      ...(this.#options.offering && { offering: () => this.#options.offering!(caller.account ?? OWNER) }),
      deferred: (waits) => (consent.waits ??= waits),
      conflict: (refusal) => (record.conflicts ??= []).push(refusal),
      ...(name === 'do_actions' && { action: (call: ActionCall) => this.#action(call, record.id, session, caller, scope) }),
      ...(turnLabel === undefined ? {} : { turnLabel }),
      ...(scope.remote && { remote: scope.remote }),
      session,
      get mode() {
        return modeOf()
      },
      stands: () => line !== undefined || doing.every((act) => act.spends || judge(act, modeOf()).verdict === 'do'),
      handles,
      missing: async (id) => {
        const missing = await this.#options.missing(id)
        if (missing) {
          checkDownload(caller, missing.bytes)
          install = missing
        }
        return missing
      },
      startTask: (title) => {
        const turn = this.#options.newId()
        tasks.set(turn, title)
        record.task = { turn, task: title }
        this.#options.live?.taskBegan(caller.actor, title, turn)
        return handles.of('t', turn)
      },
      outside: async (source) => questions?.reads(...reader, source),
      plan: (summary, lines) => {
        if (!questions) throw new KernelError('unavailable', '现在无法询问用户')
        if (finished) throw new KernelError('refused', TASK_OVER)
        return proposed(summary, lines, {
          ctx,
          questions,
          mode,
          outside,
          audience: scope.audience,
          asks: { agent: origin(caller.actor, undefined).label, ...saidOf(caller, record) },
          check: (tool, given, refs) => this.#checked(tool, given, scope, () => refs),
          marked: (tool) => registry.marked(tool),
          cut,
          quote: (request) =>
            this.#options.spend.quote(
              { ...request, actor: caller.actor, ...turnOf(caller), ...startedBy(caller), signal: caller.signal },
              scope.allowance,
            ),
          allowed: scope.allowance !== undefined,
        })
      },
      finishTask: (summary) => {
        if (caller.turn === undefined) throw new Error('no task to finish')
        if (finished) throw new KernelError('refused', TASK_OVER)
        this.#finished.add(caller.turn)
        // What comes after is a step of its own, so undoing the task takes back what the person was shown of it.
        session.bus.endTurn(caller.turn)
        void questions?.withdraw((q, line) => q.turn === caller.turn && line.answer?.yes !== false && !line.used, 'finished')
        // One sentence is one line: of several, one could pass for something the app says.
        record.said = summary.replace(/\s+/g, ' ')
        this.#options.live?.taskEnded(caller.actor, caller.turn)
      },
      grant(command) {
        // Only what the agent's mode or the person let through, and only once it has.
        if (action) {
          caller.signal.throwIfAborted()
          if (session.closed || !ctx.stands()) throw new KernelError('refused', 'The project or approval changed. Check this action again.')
          if (action.historyRev !== undefined && session.bus.rev !== action.historyRev)
            throw new KernelError('conflict', 'The history changed. Read the project again before undoing.')
        }
        const history = command === 'undo' || command === 'redo'
        const allowed =
          name === 'do_actions'
            ? command === 'undo'
            : action && history
              ? action.historyRev !== undefined
              : session.effectOf(command) === 'destructive'
        const declared =
          def.source === 'builtin' && def.effect === 'edit' && def.does.includes(command) && doing.some((a) => a.does === command)
        if (!approved || !allowed || (def.effect !== 'destructive' && !declared)) throw new Error(`no approval to grant ${command}`)
        return grants.issue(caller.actor, command)
      },
      spend: (request) => {
        if (def.effect !== 'run') throw new Error(`${name} is not a run tool`)
        const signal = workUnderWay.getStore()?.signal ?? caller.signal
        const reserve = beforeSpend(ctx)
        const checkpoint = caller.beforeSubmit
        const before = checkpoint
          ? async () => {
              const commit = await reserve?.()
              await checkpoint()
              return () => {
                signal.throwIfAborted()
                commit?.()
              }
            }
          : reserve
        return this.#options.spend.run(
          {
            ...request,
            ...(compute && request.kind !== 'spend' && { compute }),
            actor: caller.actor,
            ...turnOf(caller),
            ...startedBy(caller),
            call: record.id,
            ...(caller.client ? { client: caller.client } : {}),
            signal: request.signal ? AbortSignal.any([signal, request.signal]) : signal,
            consent: Object.assign(consent.of(request), { beforeSpend: before }),
          },
          consent.allowance,
        )
      },
    }
    // The envelope has no authority of its own except to roll its writes back. Never digest or display raw lines.
    if (name === 'do_actions') {
      approved = true
      caller.signal.throwIfAborted()
      return cap(def, registry.schema(def), args, await def.run(args, ctx))
    }
    const targets = def.targets?.(args, ctx) ?? []
    record.given = targets
    record.piece = def.piece?.(args, ctx)
    record.tell()
    const doing = await (def.acts?.(args, ctx) ?? actsOf(def))
    const acts = doing.map((act) => judge(act, mode))
    // Stopped or given up while that was found out: it has done nothing yet, and does nothing now.
    caller.signal.throwIfAborted()
    // What a run needs besides its price is asked with that, in one question: two would each wait for the other's yes.
    const spends = acts.filter((_, i) => doing[i]?.spends)
    const asked = acts.filter((act) => act.verdict !== 'do' && !spends.includes(act))
    const cards = cardsAsked(session.bus.document, targets)
    const title = titleOf(def, acts, asked)
    const facts = [...new Set(asked.flatMap((act) => act.facts))]
    const details = () =>
      action?.gives ? { gives: action.gives } : toldOf(def, marked, args, ctx, cut, action?.check ? action.document : undefined)
    const timeBilled = asked.some((act) => act.timeBilled)
    if (action?.check) {
      const quote = action.run
        ? await previewRun(
            this.#options.spend,
            { ...action.run, actor: caller.actor, ...turnOf(caller), ...startedBy(caller), signal: caller.signal },
            action.document,
            { session, caller, mode, allowance: scope.allowance, acts: spends, nth: action.nth, batch, spent: action.spent },
          )
        : undefined
      action.preview = {
        title,
        cost: [],
        ...quote,
        asks: asked.length > 0 || !!quote?.asks,
        risks: [...new Set([...acts.flatMap((act) => act.risks), ...(quote?.risks ?? [])])],
        ...(timeBilled && { timeBilled }),
        ...(await details()),
      }
      return { text: title }
    }
    const digest = (made: Readonly<Record<string, string>> = {}) => callDigest(def, marked, args, doing, made)
    const loose = resultsAside(def, doing)
    const wanted: Wanted = {
      who: askerOf(caller),
      ...taskOf(caller),
      agent: origin(caller.actor, undefined).label,
      ...saidOf(caller, record),
      account: caller.account ?? OWNER,
      ...(def.admin ? { scope: 'admin' as const } : {}),
      ...(targets[0] === undefined ? {} : { node: targets[0] }),
      // In 全部审核 many small changes would each be a question of its own; what risks more stands alone, to be read alone.
      ...(batch && { batch }),
      joins: !!batch || (mode === 'review' && def.effect !== 'destructive' && asked.every((act) => act.ordinary)),
      free: !asked.length,
      as: digest,
      planned: Object.fromEntries(targets.map((id) => [id, cardState(session.bus.document, id, loose)])),
      line: {
        title,
        effect: def.effect,
        gives: [],
        facts: [...facts, ...readFacts(outside)],
        ...(timeBilled && { timeBilled }),
        irreversible: asked.some((act) => act.irreversible),
        call: record.id,
        digest: digest(),
        ...(action && { nth: action.nth }),
        about: aboutOf(def, args, targets),
        cards,
        terms: [...new Set([...asked.flatMap((act) => act.risks), ...facts, ...locationTerms(doing)])],
        modes: modesThat((other) => doing.some((act) => !act.spends && judge(act, other).verdict !== 'do')),
      },
    }
    /** The line of a question that this call is, once the person said yes to it. */
    let line: string | undefined
    // What a plan says of a call holds also where the mode would not have asked: the person may have taken it out.
    const only = doing.length === 1 && doing[0]?.spends
    if (asked.length || (mode !== 'bypass' && questions?.planned(wanted, typeof only === 'object' && !only.later))) {
      if (!questions) throw new KernelError('unavailable', '现在无法询问用户')
      const more = await details()
      const ruling = await questions.rule({ ...wanted, line: { ...wanted.line, ...more } })
      caller.signal.throwIfAborted()
      if (ruling.is === 'wait' || ruling.is === 'no') {
        record.ruled = ruling
        return ruledOut(ruling, title, scope.audience)
      }
      if (ruling.is === 'yes') {
        line = ruling.line
        record.waited = ruling.waited
        record.agreed = true
      }
    }
    const consent = new SpendConsent({
      session,
      install,
      ...(batch && { batch }),
      ...(action && { nth: action.nth }),
      caller,
      record,
      def,
      mode: modeOf,
      allowance: scope.allowance,
      outside,
      line,
      digest,
      gives: () => givenBy(marked, args, session.bus.document, def.words?.(ctx)),
      targets,
      acts: (now) => doing.flatMap((act) => (act.spends ? [judge(act, now)] : [])),
      handle: (node) => handles.of('p', node),
      audience: scope.audience,
      turnCap: () => this.#options.turnCap(caller.account ?? OWNER),
    })
    const confirmation = def.confirm?.(args, ctx)
    if (confirmation) {
      if (!this.#options.ask) throw new KernelError('unavailable', '现在无法询问用户')
      const answer = await this.#options.ask(
        {
          ...confirmation,
          origin: origin(caller.actor, targets[0]),
          ...(caller.client !== undefined && { client: caller.client }),
          ...accountOf(caller),
          ...(def.admin && { scope: 'admin' as const }),
        },
        caller.signal,
      )
      caller.signal.throwIfAborted()
      if (answer.action !== 'accept') return { text: `${name} did not run. ${UNANSWERED[answer.action]}`, isError: true }
      if (session !== this.#openSession() || !ctx.stands()) throw new KernelError('conflict', '项目或权限已更改，请重新确认')
      record.agreed = true
    }
    if (caller.beforeTool) {
      const rev = session.bus.rev
      await caller.beforeTool(def, args)
      caller.signal.throwIfAborted()
      if (session !== this.#openSession() || rev !== session.bus.rev)
        throw new KernelError('conflict', '保存进度时项目已更改，请重新读取后再操作')
    }
    approved = true
    const written = caller.turn === undefined ? 0 : session.bus.turnChanges(caller.turn).length
    const before = session.bus.document
    let made: string | undefined
    const others = new Set<string>()
    const off =
      line === undefined
        ? undefined
        : session.bus.subscribe(({ changes }) => {
            if (callUnderWay.getStore() === record) made ??= changes.find((c) => c.table === 'nodes' && c.before === undefined)?.id
            else for (const id of cardsOf(changes)) others.add(id)
          })
    let ran: ToolResult
    let changes: readonly Change[]
    try {
      ran = await runCompute.run(compute, () => def.run(args, ctx))
    } catch (error) {
      // It stopped at the question, whatever a plugin's tool made of that on the way.
      const waits = consent.waits
      if (!waits || caller.signal.aborted) throw error
      ran = waits
    } finally {
      off?.()
      // Saving a review receipt can fail after the edit. Recovery still has to guard that write.
      changes = caller.turn === undefined ? [] : session.bus.turnChanges(caller.turn).slice(written)
      if (changes.length) caller.committed?.()
      if (action && changes.length) action.wroteDocument = true
    }
    if (line !== undefined) await questions?.went(record.id, { before, after: session.bus.document, made, others })
    const { spent, ...result } = ran
    if (ran === consent.waits) {
      // Made again after a yes to its price, it needs the yes it had to the rest as well.
      if (line !== undefined && !consent.over) await questions?.unused(line)
      return ran
    }
    // A plugin's tool may go on without what it could not spend, and says only so; the agent hears what waits all the same.
    if (consent.waits && !ran.text.includes(consent.waits.text))
      return { ...ran, ...consent.waits, text: `${consent.waits.text}\n\n${ran.text}` }
    // The receipt names the cards a call changed, as the one 添加图片 made rather than the one it went beside; a call
    // that changed none, such as one that starts a run, names those it was pointed at, unless it only looked at them.
    const changed = cardsOf(changes)
    const named = changed.length || def.effect === 'read' ? changed : targets
    // Every call goes in the turn's receipt, with what it spent itself; what its runs spend is in their own entries.
    const started = name === 'start_task' ? record.task.turn : undefined
    const logged = session.ledger.add({
      at: Date.now(),
      actor: caller.actor,
      ...(started
        ? { turn: started, task: 'start' as const, taskSlot: Number(handles.of('t', started).slice(1)) }
        : {
            ...turnOf(caller),
            ...(name === 'finish_task' ? { task: 'finish' as const } : caller.loose ? { task: 'loose' as const } : {}),
          }),
      ...accountOf(caller),
      call: record.id,
      kind: 'tool',
      title: action?.repeated ? REPEATED : def.title,
      ...(named.length ? { targets: named } : {}),
      cost: spent?.cost ?? [],
      estimated: spent?.estimated ?? false,
    })
    if (started || name === 'finish_task') await logged
    else void logged.catch((error: unknown) => this.#options.error(`could not record tool ${name} in the ledger: ${String(error)}`))
    return action || record.conflicts ? result : cap(def, registry.schema(def), args, result)
  }

  /**
   * The turn of the task `handle` names, one that `actor` started with `start_task` in the open project; refused with
   * what to do for any other handle.
   */
  taskTurn(actor: Actor, handle: string): string {
    return this.handlesOf(this.#options.session(), actor).id('t', handle, 'task')
  }

  /** What `actor` calls the nodes of `session`. */
  handlesOf(session: Session, actor: Actor): Handles {
    const byActor = this.#handles.get(session) ?? new Map<Actor, Handles>()
    this.#handles.set(session, byActor)
    const existing = byActor.get(actor)
    if (existing) return existing
    const handles = new Handles()
    for (const [turn, { slot, finished }] of session.ledger.tasks(actor)) {
      handles.restoreTask(turn, slot)
      if (finished) this.#finished.add(turn)
    }
    byActor.set(actor, handles)
    return handles
  }
}

const turnOf = ({ turn }: CallerContext): { turn?: string } => (turn === undefined ? {} : { turn })
const accountOf = ({ account }: CallerContext): { account?: string } => (account === undefined ? {} : { account })
const startedBy = ({ account, accountName }: CallerContext): { account?: string; accountName?: string } => ({
  ...(account === undefined ? {} : { account }),
  ...(accountName === undefined ? {} : { accountName }),
})

const VERB: Record<Effect, string> = {
  read: 'reads the project',
  edit: 'edits the project',
  destructive: 'deletes from the project',
  run: 'starts runs',
}

/**
 * How an external agent groups its calls: it passes the task's handle with each, the MCP layer turns that back into the
 * task's turn, and the dispatcher has every tool called in it write under the task's label.
 */
export const startTask: ToolDef<{ title: string }> = {
  name: 'start_task',
  title: '开始任务',
  description:
    'Starts a task: pass its handle as task with the calls that belong to it, and everything they change undoes as one step under the title. Start one per request, before changing anything.',
  effect: 'read',
  input: z.object({ title: z.string().min(1).max(80).describe('What the task does, in the person’s words, briefly.') }),
  source: 'builtin',
  does: [],
  audience: ['mcp'],
  async run({ title }, ctx) {
    const waiting = ctx.session.questions?.waiting(askerOf(ctx)) ?? []
    return { text: [`Started task ${ctx.startTask(title)}.`, ...(waiting.length ? [inWaiting(waiting)] : [])].join('\n') }
  },
}

/** How an external agent says that a task is done, which nobody could tell from its silence. */
export const finishTask: ToolDef<{ summary: string }> = {
  name: 'finish_task',
  title: '完成任务',
  description:
    'Says that a task is done, once all it started has ended: pass its handle as task, and one sentence for the person on what came of it. They then see what the task changed, made and spent, and your sentence as yours.',
  effect: 'read',
  input: z.object({
    summary: z.string().trim().min(1).max(200).describe('What came of the task, in one sentence in the person’s language.'),
  }),
  source: 'builtin',
  does: [],
  audience: ['mcp'],
  async run({ summary }, ctx) {
    if (ctx.turn === undefined || ctx.loose)
      throw new KernelError('invalid', 'Say which task is done: pass the handle start_task gave as task.')
    ctx.finishTask(summary)
    return { text: 'The task is finished. Start another for the next request.' }
  },
}

/** The most records an entry of 活动 names that a call was pointed at. */
const MAX_TARGETS = 40
/** The longest that an entry keeps of what the system said. */
const MAX_DETAIL = 300

/** Why a call failed, where its own words are for the model alone, by the code of its error. */
const REASON: Partial<Record<ErrorCode, string>> = {
  'not-found': '找不到要用的内容',
  invalid: '参数不正确',
  forbidden: '没有权限',
  conflict: '内容已被改过',
  unavailable: '现在无法使用',
}

/** How a call ended, for the person. `failure` is what it threw; `cut` takes out of its words what is not to be kept. */
function outcomeOf(
  { answer, ruled }: CallRecord,
  result: ToolResult,
  failure: unknown,
  stopped: boolean,
  cut: (text: string) => string,
): Pick<ActivityEntry, 'outcome' | 'reason' | 'detail'> {
  if (ruled?.is === 'wait') return { outcome: 'unanswered', reason: ruled.known ? '已在等待决定' : '等待决定' }
  if (answer === 'decline' || ruled?.is === 'no') return { outcome: 'declined' }
  if (answer !== undefined && answer !== 'accept')
    return {
      outcome: 'unanswered',
      reason: { cancel: '询问已取消', timeout: '超时没有回答', unavailable: '没有打开的页面可以询问' }[answer],
    }
  if (!result.isError) return { outcome: 'done' }
  const code = failure instanceof KernelError ? failure.code : undefined
  const words = failure === undefined ? undefined : inWords(failure)
  const reason = cut(stopped ? '已停止' : (words ?? (code && REASON[code]) ?? '操作未完成'))
  const said = cut(result.text)
  return {
    outcome: code === 'forbidden' ? 'refused' : 'failed',
    reason,
    ...(said.includes(reason) && said.length <= reason.length ? {} : { detail: said.slice(0, MAX_DETAIL) }),
  }
}

/** What is asked about, by name: the actions that are, where others of the call are not, else the whole of it, as where only a plan has it asked. */
const titleOf = (def: ToolDef, acts: Judged[], asked: Judged[]) =>
  asked.length && asked.length < acts.length ? [...new Set(asked.map(({ title }) => title))].join('、') : def.title

/**
 * `result` cut to what a model's context can take. The hint says how to get the rest: the next page when the tool
 * takes a `page`, else a call that asks for less.
 */
function cap(def: ToolDef, schema: JsonSchema, args: unknown, result: ToolResult): ToolResult {
  const images = result.images ?? []
  const most = def.maxImages ?? MAX_IMAGES
  const left: string[] = []
  if (result.text.length > MAX_TEXT) left.push(`${result.text.length - MAX_TEXT} more characters`)
  if (images.length > most) left.push(`${images.length - most} more images`)
  if (!left.length) return result
  const page = typeof args === 'object' && args !== null && 'page' in args && typeof args.page === 'number' ? args.page : 1
  const next = schema.properties?.page ? `again with page: ${page + 1} for the rest` : 'again asking for less'
  return {
    ...result,
    text: `${result.text.slice(0, MAX_TEXT)}\n[Cut short: ${left.join(' and ')} left out. Call ${def.name} ${next}.]`,
    ...(result.images ? { images: images.slice(0, most) } : {}),
  }
}

/** Never tell a caller to repeat an edit to get the rest of its receipt: some of it may already have run. */
function conflictReply(text: string, conflicts: Overwrites[], served = false): string {
  const details = new Set<string>()
  let size = text.length
  const fits = conflicts.every(({ error }) => {
    const detail = error.detail
    if (!detail) return false
    if (details.has(detail)) return true
    size += detail.length + 1
    if (size > MAX_TEXT || withoutSecrets(detail) !== detail || (served && told(error, true).detail !== detail)) return false
    details.add(detail)
    return true
  })
  if (fits) {
    for (const conflict of conflicts) conflict.tell()
    return [text, ...details].join('\n')
  }
  const targets = new Set(conflicts.flatMap((conflict) => conflict.targets()))
  const hint = 'Read the affected cards with inspect_item or read_app before editing. Do not repeat completed changes.'
  const summary = `Conflicts on: ${[...targets].join(', ')}. ${hint}`
  if (text.length + summary.length + 1 <= MAX_TEXT) return `${text}\n${summary}`
  const notice = '\n[Other output shortened. Check the current state.]\n'
  if (summary.length + notice.length > MAX_TEXT) return `Conflicts on ${targets.size} cards. ${hint}`
  const end = MAX_TEXT - summary.length - notice.length
  return summary + notice + text.slice(0, text.codePointAt(end - 1)! > 0xffff ? end - 1 : end)
}

/** The cards `changes` wrote, each once, in the order first written: for a line, the card it leads into. */
function cardsOf(changes: readonly Change[]): string[] {
  const cards = changes.flatMap(({ table, id, before, after }) => {
    if (table === 'nodes') return [id]
    const edge = (after ?? before) as EdgeRecord | undefined
    return edge ? [edge.to.node] : []
  })
  return [...new Set(cards)]
}
