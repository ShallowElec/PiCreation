/**
 * Every tool call, from the built-in agent and from MCP, passes here: the tool is looked up, its arguments are checked
 * and their handles resolved, and its effect is held to what the caller may do before it runs. This is the first of two
 * lines: the bus refuses the deletes of any actor but the person that carry no grant, and only this dispatcher issues
 * grants, once a plan or the person approved, so a call that comes around it is still stopped.
 */
import { randomUUID } from 'node:crypto'
import type { Actor, Change, EdgeRecord, Effect } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { IN_ENGLISH } from '@picreation/plugin-api/issues'
import { z } from 'zod'
import { callUnderWay, CallRecord, type Activity } from '../activity'
import { atMost, declared, nameOf, without } from '../activityChanges'
import type { AskVia } from '../ask'
import type { Grants } from '../permissions'
import { OVER_MS, STOPPED, STOPPED_BY_PERSON, type Live } from '../live'
import type { Session } from '../session'
import { origin, wants, type Allowance, type SpendGate } from '../spend'
import type { ActivityEntry } from '../shared/activity'
import type { AskAnswer, AskRequest } from '../shared/ask'
import type { Scope as TokenScope } from '../shared/auth'
import { CALLS } from '../shared/api'
import { readImage } from '../shared/image'
import { inWords, messageOf, UNKNOWN } from '../shared/reason'
import { KernelError, type CallTable, type ErrorCode } from '../shared/rpc'
import { told } from '../told'
import { Handles, resolveHandles } from './handles'
import type { Audience, CallerContext, Confirm, JsonSchema, ToolContext, ToolDef, ToolRegistry, ToolResult } from './registry'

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

export interface Scope {
  audience: Audience
  tier: Tier
  /** What the caller may spend on runs without asking. */
  allowance?: Allowance
  /** Whether the caller's token holds `admin`, which a tool that reaches the owner's machine or app needs. */
  admin?: boolean
}

/** What the person approved for a turn: what it may spend, and the pictures it may delete without asking again. */
export interface ApprovedPlan {
  turn: string
  cap: Cost
  destructive: string[]
}

/**
 * The plans the person approved, each for one actor's turn in one project. Only the tool that asks the person about a
 * plan is handed this, so no other tool can approve one for itself.
 */
export class Plans {
  readonly #plans = new WeakMap<Session, Map<string, ApprovedPlan>>()

  /** Makes `plan` the one `actor`'s turn goes by in `session`, in place of any approved before. */
  approve(session: Session, actor: Actor, plan: ApprovedPlan): void {
    const plans = this.#plans.get(session) ?? new Map<string, ApprovedPlan>()
    this.#plans.set(session, plans)
    plans.set(key(actor, plan.turn), plan)
  }

  /** Takes back the plan of `actor`'s `turn`, as when the person declines a new one for it. */
  withdraw(session: Session, actor: Actor, turn: string): void {
    this.#plans.get(session)?.delete(key(actor, turn))
  }

  of(session: Session, actor: Actor, turn: string): ApprovedPlan | undefined {
    return this.#plans.get(session)?.get(key(actor, turn))
  }
}

const key = (actor: Actor, turn: string) => `${actor}\n${turn}`

export interface DispatcherOptions {
  registry: ToolRegistry
  /** The open project's session; throws when none is open. */
  session(): Session
  /** The grants the session's bus checks. */
  grants: Grants
  plans: Plans
  spend: Pick<SpendGate, 'run'>
  ask(request: AskRequest, signal?: AbortSignal, via?: AskVia): Promise<AskAnswer>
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
export const MAX_TEXT = 8000
const MAX_IMAGES = 2

const RANK: Record<Tier, number> = { read: 0, edit: 1, run: 2 }

/** The tier a call of `effect` needs; a delete is an edit that the person or the plan must also approve. */
const NEEDS: Record<Effect, Tier> = { read: 'read', edit: 'edit', destructive: 'edit', run: 'run' }

/** Why a call the person was asked about did not run, by how its question ended, for the model. */
const UNANSWERED: Record<Exclude<AskAnswer['action'], 'accept'>, string> = {
  decline: 'The person declined. Do not try again unless they ask for it.',
  cancel: 'The question was cancelled.',
  timeout: 'Nobody answered in time.',
  unavailable: 'No page is open to ask the person.',
}

const TASK_OVER = 'This task is finished already, and the person was told so. Start another for what comes next.'

/** Whether the action by this id changes something that is not of the project, as the plugins installed. */
function actsOutside(id: string): boolean {
  const said = Object.hasOwn(CALLS, id) ? (CALLS as CallTable)[id]!.said : undefined
  return !!said && 'at' in said && said.undo !== 'look' && !['canvas', 'film', 'queue'].includes(said.at)
}

/** What a model can do about a delete no page could be asked about. */
const PLAN_FIRST = ' Include these pictures in a plan the person approves first.'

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
   * Calls tool `name` with `rawArgs` as the model gave them. A plan approved for the caller's turn takes the place of the
   * scope's allowance. Never rejects: whatever goes wrong is an error result. However it ends, 活动 has it, and where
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
    const over = stopped ? undefined : live?.began(caller, session!, record, def?.title ?? '未知工具', def?.does)
    let failure: unknown
    const result = await callUnderWay.run(record, () =>
      this.#answered(name, rawArgs, heard, scope, record, stopped, (error) => {
        failure = error
      }),
    )
    ended(result, failure)
    over?.()
    // What it does next goes on from the end of a call, which may have taken longer than a pause.
    const loose = session && this.#loose.get(session)?.get(caller.actor)
    if (loose && loose.turn === caller.turn) loose.last = Date.now()
    const halted = result.isError && heard.signal.aborted && !caller.signal.aborted
    return stopped || halted ? { text: STOPPED, isError: true } : result
  }

  /** `caller` with a turn, which an undo names what it does by; an outside agent need not have started a task. */
  #inTurn(session: Session, caller: CallerContext): CallerContext {
    if (caller.turn !== undefined || !caller.actor.startsWith('external:')) return caller
    const loose = this.#loose.get(session) ?? new Map<Actor, { turn: string; last: number }>()
    this.#loose.set(session, loose)
    const now = Date.now()
    const had = loose.get(caller.actor)
    const turn = had && now - had.last < OVER_MS ? had.turn : randomUUID()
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
  #recorded(activity: Activity | undefined, session: Session | undefined, name: string, rawArgs: unknown, caller: CallerContext) {
    const { registry } = this.#options
    const record = new CallRecord(randomUUID())
    record.agent = caller.name
    if (!activity)
      return {
        record,
        ended: () => {
          record.over = true
        },
      }
    const def = registry.get(name)
    const at = Date.now()
    if (caller.turn !== undefined) {
      const task = caller.turnLabel?.replace(/^Agent：/, '') ?? (session && this.#tasks.get(session)?.get(caller.turn))
      record.task = { turn: caller.turn, ...(task === undefined ? {} : { task }) }
    }
    // What it was given that nobody is to read, which the words of an error may hold too.
    const hidden = new Set<string>()
    const args = this.#tried(name, () => {
      const kept = def && declared(registry.marked(def), rawArgs, activity.cut, hidden)
      return kept !== undefined && JSON.stringify(kept).length <= MAX_TEXT ? kept : undefined
    })
    const entry: ActivityEntry = {
      id: record.id,
      at,
      kind: 'tool',
      actor: caller.actor,
      ...(caller.name === undefined ? {} : { name: caller.name }),
      ...accountOf(caller),
      ...record.task,
      title: def?.title ?? '未知工具',
      tool: name.slice(0, 64),
      ...(def ? { effect: def.effect } : {}),
      ...(def?.does?.some(actsOutside) ? { outside: true } : {}),
      ...(args === undefined ? {} : { args }),
    }
    // A look that never ended is nobody's loss, so it is written once, as it ends.
    const looks = def?.effect === 'read'
    if (!looks) this.#tried(name, () => activity.begin(entry))
    const ended = (result: ToolResult, failure: unknown) => {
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
          ...(record.agreed ? { agreed: true } : {}),
          ...(record.waited ? { waited: record.waited } : {}),
          ...(record.within ? { within: record.within } : {}),
          ...outcomeOf(record, result, failure, caller.signal.aborted, (text) => activity.cut(without(text, hidden))),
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
      return await this.#call(name, rawArgs, caller, scope, record)
    } catch (error) {
      failed(error)
      // With what the system said, as an agent mends by it what it wrote. Where that is all there is, it stands alone:
      // an agent would take the 请重试 before it at its word.
      const { message, detail } = told(error, this.#options.served, scope.admin)
      const text = [message === UNKNOWN && detail ? [] : message, detail ?? []].flat().join(': ')
      if (error instanceof KernelError) return { text, isError: true }
      this.#options.error(`tool ${name} failed: ${messageOf(error)}`)
      return { text: `${name} failed: ${text}`, isError: true }
    }
  }

  async #call(name: string, rawArgs: unknown, caller: CallerContext, scope: Scope, record: CallRecord): Promise<ToolResult> {
    const { registry, grants } = this.#options
    const def = registry.get(name)
    if (!def || !registry.list(scope.audience).includes(def)) {
      const names = registry
        .list(scope.audience)
        .map((d) => d.name)
        .join(', ')
      throw new KernelError('not-found', `There is no tool ${name}. The tools are: ${names}.`)
    }
    // Checked before the arguments, so a model is never asked to fix a call it may not make at all.
    if (RANK[scope.tier] < RANK[NEEDS[def.effect]])
      throw new KernelError('forbidden', `${name} ${VERB[def.effect]}, which this connection may not do.`)
    if (def.admin && !scope.admin)
      throw new KernelError('forbidden', `${name} reaches this machine and the app, which this connection may not do.`)
    if (caller.turn !== undefined && this.#finished.has(caller.turn) && (def.effect !== 'read' || def.does?.some(actsOutside)))
      throw new KernelError('refused', TASK_OVER)
    const session = this.#options.session()
    const handles = this.#handlesOf(session, caller.actor)
    const parsed = def.input.safeParse(resolveHandles(registry.marked(def), rawArgs, handles), IN_ENGLISH)
    if (!parsed.success) throw new KernelError('invalid', `Wrong arguments for ${name}:\n${z.prettifyError(parsed.error)}`)
    const args = parsed.data
    const plan = caller.turn === undefined ? undefined : this.#options.plans.of(session, caller.actor, caller.turn)
    // What the person approved for the turn, less what the turn has spent: the ledger has its runs that are over and its
    // model calls, and the gate adds what the actor's runs under way will still cost.
    const allowance: Allowance | undefined = plan
      ? { by: 'plan', cap: plan.cap, used: () => session.ledger.turn(plan.turn).total }
      : scope.allowance
    let approved = false
    const tasks = this.#tasks.get(session) ?? new Map<string, string>()
    this.#tasks.set(session, tasks)
    // Every tool of a task writes under its label, whichever writes first, since the turn's step keeps the first label.
    const task = caller.turn === undefined ? undefined : tasks.get(caller.turn)
    const turnLabel = caller.turnLabel ?? (task === undefined ? undefined : `${caller.name ?? '外部 Agent'}：${task}`)
    const ctx: ToolContext = {
      ...caller,
      ...(turnLabel === undefined ? {} : { turnLabel }),
      session,
      handles,
      startTask: (title) => {
        const turn = this.#options.newId()
        tasks.set(turn, title)
        record.task = { turn, task: title }
        this.#options.live?.taskBegan(caller.actor, title, turn)
        return handles.of('t', turn)
      },
      finishTask: (summary) => {
        if (caller.turn === undefined) throw new Error('no task to finish')
        if (this.#finished.has(caller.turn)) throw new KernelError('refused', TASK_OVER)
        this.#finished.add(caller.turn)
        // What comes after is a step of its own, so undoing the task takes back what the person was shown of it.
        session.bus.endTurn(caller.turn)
        // One sentence is one line: of several, one could pass for something the app says.
        record.said = summary.replace(/\s+/g, ' ')
        this.#options.live?.taskEnded(caller.actor, caller.turn)
      },
      grant(command) {
        // A grant is the person's yes to a delete; it must never stand in for a yes nobody gave.
        if (!approved || session.effectOf(command) !== 'destructive') throw new Error(`no approval to grant ${command}`)
        return grants.issue(caller.actor, command)
      },
      spend: (request) => {
        if (def.effect !== 'run') throw new Error(`${name} is not a run tool`)
        return this.#options.spend.run(
          {
            ...request,
            actor: caller.actor,
            ...turnOf(caller),
            ...startedBy(caller),
            call: record.id,
            ...(caller.client ? { client: caller.client } : {}),
            ...(caller.via ? { via: caller.via } : {}),
            signal: request.signal ? AbortSignal.any([caller.signal, request.signal]) : caller.signal,
          },
          allowance,
        )
      },
    }
    const targets = def.targets?.(args, ctx) ?? []
    record.given = targets
    record.tell()
    if (def.effect === 'destructive') {
      // A tool that names no targets is approved for nothing in particular, so it always asks.
      const planned = plan !== undefined && targets.length > 0 && targets.every((t) => plan.destructive.includes(t))
      if (!planned) {
        const answer = await this.#ask(def, question(def, targets, caller.actor, session), targets, caller)
        if (answer.action !== 'accept')
          return {
            text: `${name} did not run. ${UNANSWERED[answer.action]}${answer.action === 'unavailable' ? PLAN_FIRST : ''}`,
            isError: true,
          }
      }
      approved = true
      record.agreed = true
      if (planned) record.within = 'plan'
    } else {
      const confirm = def.confirm?.(args, ctx)
      if (confirm) {
        const answer = await this.#ask(def, confirm, targets, caller)
        if (answer.action !== 'accept') return { text: `${name} did not run. ${UNANSWERED[answer.action]}`, isError: true }
      }
    }
    const written = caller.turn === undefined ? 0 : session.bus.turnChanges(caller.turn).length
    const { spent, ...result } = await def.run(args, ctx)
    // The receipt names the cards a call changed, as the one 添加图片 made rather than the one it went beside; a call
    // that changed none, such as one that starts a run, names those it was pointed at, unless it only looked at them.
    const changed = caller.turn === undefined ? [] : cardsOf(session.bus.turnChanges(caller.turn).slice(written))
    const named = changed.length || def.effect === 'read' ? changed : targets
    // Every call goes in the turn's receipt, with what it spent itself; what its runs spend is in their own entries.
    session.ledger
      .add({
        at: Date.now(),
        actor: caller.actor,
        ...turnOf(caller),
        ...accountOf(caller),
        call: record.id,
        kind: 'tool',
        title: def.title,
        ...(named.length ? { targets: named } : {}),
        cost: spent?.cost ?? [],
        estimated: spent?.estimated ?? false,
      })
      .catch((error: unknown) => this.#options.error(`could not record tool ${name} in the ledger: ${String(error)}`))
    return cap(def, registry.schema(def), args, result)
  }

  /**
   * The turn of the task `handle` names, one that `actor` started with `start_task` in the open project; refused with
   * what to do for any other handle.
   */
  taskTurn(actor: Actor, handle: string): string {
    return this.#handlesOf(this.#options.session(), actor).id('t', handle, 'task')
  }

  /**
   * Asks the caller's page about a call of `def`, or the person the caller's way when no page can; for an `admin` tool,
   * only a page that holds `admin` may answer.
   */
  #ask(def: ToolDef, confirm: Confirm, targets: string[], caller: CallerContext): Promise<AskAnswer> {
    const { actor, client, signal, via } = caller
    const request: AskRequest = {
      ...confirm,
      origin: origin(actor, targets[0]),
      ...(client === undefined ? {} : { client }),
      ...accountOf(caller),
      ...(def.admin ? { scope: 'admin' as const } : {}),
    }
    return this.#options.ask(request, signal, via)
  }

  #handlesOf(session: Session, actor: Actor): Handles {
    const byActor = this.#handles.get(session) ?? new Map<Actor, Handles>()
    this.#handles.set(session, byActor)
    const handles = byActor.get(actor) ?? new Handles()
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
    return { text: `Started task ${ctx.startTask(title)}.` }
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
  { answer }: CallRecord,
  result: ToolResult,
  failure: unknown,
  stopped: boolean,
  cut: (text: string) => string,
): Pick<ActivityEntry, 'outcome' | 'reason' | 'detail'> {
  if (answer === 'decline') return { outcome: 'declined' }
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

/** The question a destructive call puts to the person: what the agent wants to do, to which pictures. */
function question(def: ToolDef, targets: string[], actor: Actor, session: Session): Confirm {
  const names = targets.map((id) => {
    const node = session.bus.document.nodes[id]
    const name = node && (readImage(node)?.name ?? node.params.name)
    return typeof name === 'string' && name !== '' ? `「${name}」` : '未命名图片'
  })
  return {
    title: wants(origin(actor, undefined).label, def.title),
    ...(names.length ? { details: names.map((text) => ({ type: 'text' as const, text })) } : {}),
    accept: '允许',
    decline: '不允许',
    danger: true,
  }
}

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

/** The cards `changes` wrote, each once, in the order first written: for a line, the card it leads into. */
function cardsOf(changes: readonly Change[]): string[] {
  const cards = changes.flatMap(({ table, id, before, after }) => {
    if (table === 'nodes') return [id]
    const edge = (after ?? before) as EdgeRecord | undefined
    return edge ? [edge.to.node] : []
  })
  return [...new Set(cards)]
}
