/**
 * The agents at work in the open project: who, on what, and whether a person stopped them. It hears of each call from
 * the dispatcher, with the record 活动 is written from, and reads the rest where it is kept, the runs in the queue and the
 * money in the ledger, so it never says other than those do.
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Actor, Place } from '@picreation/core'
import { nameOf } from './activityChanges'
import { callUnderWay, type CallRecord } from './activity'
import { OWNER } from './auth'
import type { PaidRequest } from './keptRuns'
import { askerOf, isNo } from './questions'
import type { RunOrigin } from './runs'
import type { Session } from './session'
import { agentKey } from './agentModes'
import { modeShown, type ModeSet } from './shared/agentMode'
import { CALLS } from './shared/api'
import { filmPlace } from './shared/film'
import { filmUnderWay } from './shared/filmExport'
import { type AgentAtWork, type AgentStep, type AgentStopped } from './shared/live'
import { KernelError, type CallTable } from './shared/rpc'

/** How long an external agent does nothing before it is said, and before its task counts as over. */
export const SILENT_MS = 2 * 60_000
export const OVER_MS = 10 * 60_000
/** The least time between two lists told to the pages. */
export const TELL_MS = 100

/** Why a call of a stopped agent is refused, in words for the person. */
export const STOPPED_BY_PERSON = '用户停止了这个 Agent'
/** What the agent is told then, in the person's words too, as it may quote them. */
export const STOPPED =
  '用户停止了你在这里的工作，等用户点「继续」。The person stopped your work in PiCreation: every call you make is refused, start_task as well, until they press 继续 there. Tell them so, and call nothing until they say you may go on.'

/** Who calls, as far as it matters here. */
export interface LiveCaller {
  actor: Actor
  name?: string
  turn?: string
  client?: string
  account?: string
  accountName?: string
  /** Its token says it is stopped, since then. */
  stoppedAt?: number
  /** Its token says it was last stopped then, let go on since or not. */
  lastStop?: number
  /** The mode its person set for it as a whole, as its token or their preferences have it. */
  standing?: ModeSet
}

/** A run a stop called off, by its number in the queue (`RunQueue.latest`), as it goes on ending after the stop. */
interface CalledOff {
  node: string
  run?: number
  /** The call that started it (`RunOrigin.call`), which tells what is its own from what the picture gets later. */
  call?: string | undefined
  /** The pictures that call had added to its card by the stop. */
  made: number
  /**
   * The paid requests it had out then, by their ids, and what its platform was last seen to do with each, once that is
   * known: that stays so when the person takes it off the list.
   */
  requests: Map<string, 'submitted' | 'charged' | undefined>
}

interface Stop {
  at: number
  caller: LiveCaller
  /** What it came to, as last counted. */
  counts: AgentStopped
  /** When it last called, which was refused; else when it was stopped. */
  last: number
  /** Its entry in the activity of that project, which says so too. */
  entry: string
  runs: CalledOff[]
  downloads: number
  /** The exports asked to stop. Only a terminal cancellation counts. */
  films?: string[]
  /** The files of those downloads, by their ids, which take a moment to end. */
  files: Set<string>
  /** The pictures the agent had made in the task that was stopped by then. */
  made: number
  /** It called `start_task` since, which was refused as well. */
  wants?: true
}

interface Work {
  id: string
  colour: number
  caller: LiveCaller
  session: Session
  since: number
  /** When it last did anything. */
  last: number
  film?: { stop(): string[]; done: Promise<void> }
  /** The pictures it had made before this task (`Session.generated`). */
  before: number
  task?: string
  calls: Map<string, { record: CallRecord; title: string; at?: Place }>
  jobs: Map<string, { call: string; step: AgentStep }>
  step?: AgentStep
  /** The tasks its agent began and has not said are done. */
  tasks: Set<string>
  /** The turns it called in, those tasks and what is of none. */
  turns: Set<string>
  /** Its agent said that its last task is done, and has called nothing since. */
  done?: true
  /** Aborts what it does now. */
  halt: AbortController
  /** For a turn of the built-in agent under way: ends it. */
  end?: () => void
  stop?: Stop
}

/**
 * What became of `runs`, as `requests`, the paid requests there still are, and `charged`, whether anything was put down
 * for a run since, have it: a request that is gone and was not charged was called off in time. A charged one whose
 * pictures, or some of them, `came` since is told by those, which are among the `kept`. The rest is told as given.
 */
export function stoppedOf(
  runs: CalledOff[],
  requests: readonly Pick<PaidRequest, 'id' | 'status' | 'charged'>[],
  charged: (run: CalledOff) => boolean,
  came: (run: CalledOff) => boolean,
  { downloads, kept }: Pick<AgentStopped, 'downloads' | 'kept'>,
): AgentStopped {
  const by = new Map(requests.map((r) => [r.id, r]))
  const counts = { cancelled: 0, submitted: 0, charged: 0, unsure: 0, downloads, kept }
  for (const run of runs) {
    const had = run.requests
    const open = [...had.keys()].flatMap((id) => by.get(id) ?? [])
    for (const { id, status, charged } of open)
      had.set(id, charged ? 'charged' : status === 'lost' || status === 'stopped' ? 'submitted' : undefined)
    const known = [...had.values()]
    if (known.includes('submitted') && !charged(run)) counts.submitted += 1
    else if (open.some((r) => !r.charged && ['sending', 'sent', 'cancelling', 'unknown'].includes(r.status))) counts.unsure += 1
    else if (charged(run) || known.includes('charged')) counts.charged += came(run) ? 0 : 1
    else counts.cancelled += 1
  }
  return counts
}

/** The place of the first action in `does`, by its id, which says so; one that changes a card or a film is where that is. */
function placeOf([id = '']: readonly string[] = []): Place | undefined {
  if (id.startsWith('setting.')) return 'settings'
  const said = Object.hasOwn(CALLS, id) ? (CALLS as CallTable)[id]!.said : undefined
  return said && 'at' in said ? said.at : undefined
}

/** Those that wait for the person, those with something under way, those between two calls, then those long silent. */
function rank({ waiting, stopped, step, runs, silent }: AgentAtWork): number {
  if (waiting !== undefined || stopped?.wants) return 0
  if (runs || (step && !step.over)) return 1
  return silent === undefined ? 2 : 3
}

/** What a stop comes to that found nothing under way. */
const NOTHING: AgentStopped = { cancelled: 0, submitted: 0, charged: 0, unsure: 0, downloads: 0, kept: 0 }

/** The id of the token an external agent acts with. */
const tokenOf = (actor: Actor) => actor.replace(/^external:/, '')
const isBuiltin = (actor: Actor) => actor.startsWith('agent:')

/** What tells the agent at work from others (`AgentAtWork.id`): a turn of the built-in one is an agent of its own. */
const idOf = ({ actor, turn }: LiveCaller): string => (isBuiltin(actor) && turn !== undefined ? turn : actor)

/** The machine's downloads, each a file by its id. */
export interface LiveDownloads {
  /** Whether it is still to finish. */
  underWay(id: string): boolean
  /** The files that `cancel` calls off with it, itself among them, those done included. */
  filesOf(id: string): string[]
  cancel(id: string): void
}

/** The dispatcher can finish before a handler queues even its first file. Keep its owner until the job ends. */
interface Background {
  signal: AbortSignal
  stopped(): void
  end(): void
}

const startedBy = new WeakMap<CallRecord, (step: AgentStep) => Background>()

export function background(step: AgentStep): Background | undefined {
  const record = callUnderWay.getStore()
  return record && startedBy.get(record)?.(step)
}

export class Live {
  readonly #emit: () => void
  readonly #open: () => Session | null
  readonly #downloads: LiveDownloads
  readonly #works = new Map<string, Work>()
  /** The external agents a person stopped, by who each is: in whatever project is open, until they let it go on. */
  readonly #stops = new Map<string, Stop>()
  /** When the last stop of each agent began that was taken back: a call sent before that may still say it is stopped. */
  readonly #lifted = new Map<Actor, number>()
  readonly #keep: (account: string, id: string, at: number | null) => Promise<void>
  /** The stops in the project open now, those let go on too: what a platform says late still changes what they came to. */
  readonly #counted = new Map<Stop, Session>()
  /** The files each agent alone had downloaded, by their ids: in whatever project is open, as they are the machine's. */
  readonly #fetched = new Map<string, { caller: LiveCaller; files: Set<string> }>()
  readonly #heard = new WeakSet<Session>()
  #telling: NodeJS.Timeout | undefined
  #again = false
  #waking: NodeJS.Timeout | undefined

  constructor(options: {
    open(): Session | null
    emit(): void
    downloads: LiveDownloads
    /** Keeps that the external agent of token `id` was stopped at `at`, or let go on with null, past a restart. */
    keepStopped(account: string, id: string, at: number | null): Promise<void>
  }) {
    this.#keep = options.keepStopped
    this.#downloads = options.downloads
    this.#open = options.open
    this.#emit = options.emit
  }

  /** The built-in agent began `turn`; `end` stops it. */
  turnBegan(caller: LiveCaller & { turn: string }, session: Session, end: () => void): void {
    const work = this.#workOf(caller, session)
    work.end = end
    this.#tell()
  }

  turnEnded(turn: string): void {
    const work = this.#works.get(turn)
    if (!work) return
    delete work.end
    this.#tell()
  }

  /** A person set the mode of the agent `key` (`agentKey`): `own` as a whole, or for the open project alone where left out. */
  modeSet(key: string, own?: ModeSet): void {
    if (own) for (const { caller } of this.#works.values()) if (agentKey(caller) === key) caller.standing = own
    this.#tell()
  }

  /** The mode the person set `caller` to as a whole by now, which they may have changed since its call began. */
  standing(caller: LiveCaller): ModeSet | undefined {
    return this.#works.get(idOf(caller))?.caller.standing
  }

  /** What aborts when a person stops `caller`; heard from before its call is recorded. */
  signal(caller: LiveCaller, session: Session): AbortSignal {
    const { actor, stoppedAt, lastStop } = caller
    if (stoppedAt === undefined) this.wasStopped(actor, lastStop)
    else if (stoppedAt > (this.#lifted.get(actor) ?? 0)) this.heardStopped(caller, stoppedAt)
    return this.#workOf(caller, session).halt.signal
  }

  /**
   * Agent `actor`, which may go on, was last stopped at `at`, as its token says, which may have been in another project or before a restart:
   * what it had asked here by then is over.
   */
  wasStopped(actor: Actor, at = 0): void {
    if (at <= (this.#lifted.get(actor) ?? 0)) return
    this.#lifted.set(actor, at)
    void this.#open()?.questions?.withdraw((q, line) => q.who === actor && q.at <= at && !isNo(line), 'stopped')
  }

  /** Whether agent `actor` was stopped after `at`, let go on since or not. */
  stoppedSince(actor: string, at: number): boolean {
    return at <= Math.max(this.#stops.get(actor)?.at ?? 0, this.#lifted.get(actor as Actor) ?? 0)
  }

  /** Whether a person stopped `caller`, so its call `name` is refused; the pages then have its 继续 to press. */
  refuses({ actor }: LiveCaller, name: string): boolean {
    const stop = this.#stops.get(actor)
    if (!stop) return false
    stop.last = Date.now()
    if (name === 'start_task') stop.wants = true
    this.#tell()
    return true
  }

  /** `caller` calls a tool that does `does`; answers what hears that the call ended. */
  began(caller: LiveCaller, session: Session, record: CallRecord, title: string, does?: readonly string[]): () => void {
    const work = this.#workOf(caller, session)
    work.last = Date.now()
    delete work.done
    if (caller.turn !== undefined) work.turns.add(caller.turn)
    if (record.task.task !== undefined) work.task = record.task.task
    const at = placeOf(does)
    work.calls.set(record.id, { record, title, ...(at === undefined ? {} : { at }) })
    const { signal } = work.halt
    startedBy.set(record, (step) => {
      work.jobs.set(step.id, { call: record.id, step })
      return {
        signal,
        stopped: () => {
          if (!work.stop) return
          work.stop.downloads++
          this.#tell()
        },
        end: () => {
          work.jobs.delete(step.id)
          work.last = Date.now()
          if (work.stop) this.#callOff(work, work.stop)
          this.#tell()
        },
      }
    })
    record.tell = () => {
      this.#takeStep(work, record)
      this.#tell()
    }
    record.tell()
    return () => {
      this.#takeStep(work, record)
      work.calls.delete(record.id)
      startedBy.delete(record)
      work.last = Date.now()
      if (work.step?.id === record.id) work.step.over = true
      // What the call still started while it was being stopped is called off too.
      if (work.stop) this.#callOff(work, work.stop)
      this.#tell()
    }
  }

  /**
   * Download `id` was asked for, by the agent whose call is under way or by anyone else: that agent's to have called off
   * when it was `queued` for it, and no other agent's any more.
   */
  downloadAsked(id: string, queued: boolean): void {
    const call = callUnderWay.getStore()?.id
    const work =
      call === undefined
        ? undefined
        : [...this.#works.values()].find(({ calls, jobs }) => calls.has(call) || [...jobs.values()].some((job) => job.call === call))
    for (const [agent, { files }] of this.#fetched) if (agent !== work?.id) files.delete(id)
    if (!work || !queued) return
    const fetched = this.#fetched.get(work.id) ?? { caller: work.caller, files: new Set() }
    fetched.files.add(id)
    this.#fetched.set(work.id, fetched)
  }

  /** The export outlives the call. A later stop is of this batch alone, not another of the person's exports. */
  filming(batch: NonNullable<Work['film']>): void {
    const call = callUnderWay.getStore()?.id
    const work = call === undefined ? undefined : [...this.#works.values()].find(({ calls }) => calls.has(call))
    if (!work) return
    work.film = batch
    const unwatch = work.session.films.watch(() => this.changed())
    void batch.done.then(() => {
      unwatch()
      if (work.film !== batch) return
      delete work.film
      if (work.stop && work.session === this.#open()) this.#count(work.stop, work.session)
      work.last = Date.now()
      this.#tell()
    })
  }

  /** A new task of `actor` begins, which has its own time, cost and pictures. */
  taskBegan(actor: Actor, title: string, turn: string): void {
    const work = this.#works.get(actor)
    if (!work) return
    work.tasks.add(turn)
    work.turns.add(turn)
    Object.assign(work, { task: title, since: Date.now(), before: work.session.generated(actor) })
    this.#tell()
  }

  /** `actor` said that its task is done: with none left it is no longer at work once what it started is over, unless it goes on. */
  taskEnded(actor: Actor, turn: string): void {
    const work = this.#works.get(actor)
    work?.tasks.delete(turn)
    if (work && !work.tasks.size) work.done = true
  }

  /**
   * Stops agent `id` for the person `by`: what it does is aborted, its runs that are not over are called off, and what it
   * calls next is refused, after a restart too once this is over: it stays stopped here should that not be saved.
   */
  async stop(id: string, by: RunOrigin): Promise<void> {
    const work = this.#mine(id)
    // From another page, or by a second press: what the first came to stays told.
    if (work.stop) return
    const { actor, account = OWNER } = work.caller
    const at = Date.now()
    this.#halt(work, by, at)
    if (!isBuiltin(actor)) await this.#keep(account, tokenOf(actor), at)
    // It is over once what it asked is off the file too.
    await work.session.questions?.withdraw(() => false, 'stopped')
  }

  /**
   * The external agent `caller` was stopped at `at`, or let go on with null, elsewhere or before a restart: so it is here,
   * and what it is still doing here ends.
   */
  heardStopped(caller: LiveCaller, at: number | null): void {
    const { actor, account = OWNER } = caller
    const stop = this.#stops.get(actor)
    if (at === null) {
      if (stop) this.#lift(actor, stop)
      return
    }
    if (stop) return
    const work = this.#works.get(actor)
    if (work && work.session === this.#open()) return this.#halt(work, { actor: `user:${account}`, account }, at)
    void this.#open()?.questions?.withdraw(({ who }, line) => who === actor && !isNo(line), 'stopped')
    this.#stops.set(actor, { at, last: at, caller, runs: [], downloads: 0, files: new Set(), made: 0, counts: { ...NOTHING }, entry: '' })
    this.#tell()
  }

  #halt(work: Work, by: RunOrigin, at: number): void {
    const { id, session, caller } = work
    const stop: Stop = {
      at,
      last: at,
      caller,
      runs: [],
      downloads: 0,
      files: new Set(),
      made: session.generated(id) - work.before,
      counts: { ...NOTHING },
      entry: '',
    }
    work.stop = stop
    work.last = stop.at
    // A turn of the built-in agent is over once stopped, so there is nothing of it to refuse later.
    if (!isBuiltin(caller.actor)) this.#stops.set(caller.actor, stop)
    work.halt.abort(new Error('stopped'))
    work.halt = new AbortController()
    work.end?.()
    // Whatever it asks for once it goes on is asked anew.
    void session.questions?.withdraw(
      ({ who, turn }, line) => (isBuiltin(caller.actor) ? turn === id : who === caller.actor) && !isNo(line),
      'stopped',
    )
    this.#callOff(work, stop)
    this.#count(stop, session)
    stop.entry = this.#record(by, session, '停止', caller, stop.counts)
    this.#counted.set(stop, session)
    this.#tell()
  }

  /** Calls off the runs and downloads of `work` that are not over, and counts each to `stop` once, however often it looks. */
  #callOff(work: Work, stop: Stop): void {
    const { session } = work
    if (work.film && !stop.films) stop.films = work.film.stop()
    // Not one a run before it left open, which no run waits for.
    const out = session.paidRequests().filter((r) => !r.charged && ['sending', 'sent', 'cancelling'].includes(r.status))
    for (const node of this.#runsOf(work)) {
      const run = session.runs.latest(node)
      const known = stop.runs.find((r) => r.node === node && r.run === run)
      const requests: CalledOff['requests'] = known?.requests ?? new Map()
      for (const r of out) if (r.node === node && !stop.runs.some((o) => o.requests.has(r.id))) requests.set(r.id, undefined)
      if (known) continue
      const call = session.runs.origin(node)?.call
      const made = call === undefined ? 0 : session.generated(call, node)
      stop.runs.push({ node, ...(run === undefined ? {} : { run }), call, made, requests })
      session.runs.cancel(node)
    }
    const own = this.#fetched.get(work.id)?.files
    for (const id of this.#downloadsOf(work)) {
      if (!own?.has(id) || stop.files.has(id)) continue
      const files = this.#downloads.filesOf(id)
      if (!files.every((file) => own.has(file))) {
        // Someone else wants part of it, so it goes on, and is not this agent's any more.
        for (const file of files) own.delete(file)
        continue
      }
      // One more file of a download that was called off already is no further download.
      if (!files.some((file) => stop.files.has(file))) stop.downloads += 1
      for (const file of files) stop.files.add(file)
      this.#downloads.cancel(id)
    }
  }

  /** Lets agent `id` go on that was stopped, whichever project it was stopped in, as the person `by` says. */
  async resume(id: string, by: RunOrigin): Promise<void> {
    const actor = id as Actor
    const stop = this.#stops.get(actor)
    if (!stop) throw new KernelError('not-found', '这个 Agent 没有被停止')
    this.#lift(actor, stop)
    try {
      await this.#keep(stop.caller.account ?? OWNER, tokenOf(actor), null)
    } catch (error) {
      // It would be stopped again after a restart, so it is still.
      this.#lifted.delete(actor)
      this.#stops.set(actor, stop)
      const work = this.#works.get(actor)
      if (work) work.stop = stop
      this.#tell()
      throw error
    }
    const session = this.#open()
    if (session) this.#record(by, session, '继续', stop.caller)
  }

  #lift(actor: Actor, stop: Stop): void {
    this.#stops.delete(actor)
    this.#lifted.set(actor, stop.at)
    const work = this.#works.get(actor)
    if (work) {
      delete work.stop
      work.last = Date.now()
    }
    this.#tell()
  }

  /** Has the activity of `session` say that `by` did `what` to the agent of `caller`; answers its entry. */
  #record(by: RunOrigin, session: Session, what: string, { name = 'Agent', turn }: LiveCaller, stopped?: AgentStopped): string {
    const id = randomUUID()
    session.activity?.add({
      id,
      at: Date.now(),
      kind: 'agent',
      actor: by.actor,
      // Of the one person at a computer nothing more is said, as of what they edit.
      ...(by.accountName === undefined ? {} : { name: by.accountName, account: by.account }),
      ...(turn === undefined ? {} : { turn }),
      title: `${what}「${name}」`,
      ...(stopped ? { stopped } : {}),
      outcome: 'done',
    })
    return id
  }

  /** Forgets that `actor` was stopped, whose token is no more. */
  gone(actor: Actor): void {
    const work = this.#works.get(actor)
    work?.halt.abort(new Error('stopped'))
    work?.film?.stop()
    if (this.#stops.has(actor)) this.#fetched.delete(actor)
    if (this.#stops.delete(actor) && this.#works.delete(actor)) this.#tell()
  }

  /** The person whose agent `id` is, for whoever wants to stop it or let it go on. */
  ownerOf(id: string): string | undefined {
    return (this.#stops.get(id) ?? this.#mine(id)).caller.account
  }

  /** The agents at work in the open project and those stopped: those the person has something to do with first (`rank`), each the one begun last. */
  list(): AgentAtWork[] {
    const session = this.#open()
    const now = Date.now()
    for (const [stop, its] of this.#counted) {
      // A closed project is not held in memory for its counts, which stay as last told.
      if (its === session) this.#count(stop, its)
      else this.#counted.delete(stop)
    }
    for (const [id, work] of this.#works)
      if (work.session !== session) this.#works.delete(id)
      else if (this.#isOver(work, now)) this.#leave(work)
    // One stopped has its 继续 there until it counts as gone, and again once it calls.
    if (session)
      for (const [actor, stop] of this.#stops)
        if (!this.#works.has(actor) && now - stop.last < OVER_MS) this.#workOf(stop.caller, session).last = stop.last
    for (const [agent, { caller, files }] of this.#fetched) {
      if (!session || this.#works.has(agent)) continue
      if ([...files].some((id) => this.#downloads.underWay(id))) this.#workOf(caller, session)
      else this.#fetched.delete(agent)
    }
    return [...this.#works.values()]
      .sort((a, b) => b.since - a.since)
      .map((work) => this.#viewOf(work, now))
      .sort((a, b) => rank(a) - rank(b))
  }

  /** Something the agents did elsewhere moved, such as a run's request or the ledger. */
  changed(): void {
    if (this.#works.size || this.#counted.size) this.#tell()
  }

  #mine(id: string): Work {
    const work = this.#works.get(id)
    if (!work || work.session !== this.#open()) throw new KernelError('not-found', '这个 Agent 已经不在工作了')
    return work
  }

  #workOf(caller: LiveCaller, session: Session): Work {
    const { actor } = caller
    const id = idOf(caller)
    const now = Date.now()
    const had = this.#works.get(id)
    if (had && had.session === session && !this.#isOver(had, now)) {
      had.caller = { ...had.caller, ...caller }
      had.last = now
      return had
    }
    if (had && had.session === session) this.#leave(had)
    const stop = isBuiltin(actor) ? undefined : this.#stops.get(actor)
    const others = [...this.#works.values()].flatMap((work) => (work.id === id ? [] : [work.colour]))
    const work: Work = {
      id,
      colour: session.colours.of(caller, others),
      caller,
      session,
      since: now,
      last: now,
      before: session.generated(id),
      tasks: new Set(),
      turns: new Set(),
      calls: new Map(),
      jobs: new Map(),
      halt: new AbortController(),
      ...(stop ? { stop } : {}),
    }
    this.#works.set(id, work)
    if (!this.#heard.has(session)) {
      this.#heard.add(session)
      session.runs.listen(() => this.changed())
      session.ledger.listen(() => this.changed())
    }
    return work
  }

  /**
   * `work` is over. Has 活动 say so of each task whose agent never said it was done, as one that left or was stopped:
   * what it came to is then shown as of any other. One that only looked at things has nothing to show.
   */
  #leave({ id, caller, session, turns, stop, last }: Work): void {
    this.#works.delete(id)
    if (isBuiltin(caller.actor)) return
    const entries = turns.size ? (session.activity?.newest(Infinity) ?? []) : []
    for (const turn of turns) {
      const its = entries.filter((e) => e.turn === turn && e.actor === caller.actor)
      // The newest come first, so nothing it did is older than its end once that was said, but for runs that went on after.
      const did = its.find((e) => e.kind === 'end' || (e.kind === 'tool' && e.effect !== 'read'))
      if (!did || did.kind === 'end') continue
      const { actor, name, account, task } = did
      session.activity?.add({
        id: randomUUID(),
        // When it was last there: nobody waited for the time it was silent.
        at: last,
        kind: 'end',
        actor,
        ...(name === undefined ? {} : { name }),
        ...(account === undefined ? {} : { account }),
        turn,
        ...(task === undefined ? {} : { task }),
        title: '任务结束',
        ...(stop ? { outcome: 'declined', reason: '已停止' } : { outcome: 'unanswered', reason: '已离开' }),
      })
    }
  }

  /** `record` is what `work` does now: at the card it wrote to last, or at the first it was pointed at. */
  #takeStep(work: Work, record: CallRecord): void {
    const call = work.calls.get(record.id)
    if (!call) return
    const given = record.given.map((id) => ({ id, name: nameOf(work.session.bus.document, id) }))
    const all = record.targets.length ? record.targets : given
    const changed = record.targets.findLast(({ piece }) => piece) ?? record.targets.at(-1)
    const target = changed ?? (given[0] && { ...given[0], ...(record.piece && { piece: record.piece }) })
    work.step = {
      id: record.id,
      title: call.title,
      ...(target ? { at: filmPlace(target.id) ? ('film' as const) : ('canvas' as const), target } : call.at && { at: call.at }),
      ...(all.length > 1 ? { more: all.length - 1 } : {}),
    }
  }

  /** The pictures whose runs `work` started that are not over; one held since a restart waits for its person, not for it. */
  #runsOf({ id, caller, session }: Work): string[] {
    const states = session.runs.states().filter((r) => r.state === 'running' || (r.state === 'queued' && !r.paused))
    return states
      .sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running'))
      .flatMap(({ node }) => {
        const origin = session.runs.origin(node)
        return (isBuiltin(caller.actor) ? origin?.turn === id : origin?.actor === caller.actor) ? [node] : []
      })
  }

  #downloadsOf = (work: Work): string[] => [...(this.#fetched.get(work.id)?.files ?? [])].filter((id) => this.#downloads.underWay(id))

  #isOver(work: Work, now: number): boolean {
    if (work.end || work.film || work.calls.size || work.jobs.size || this.#runsOf(work).length || this.#downloadsOf(work).length)
      return false
    if (this.#asked(work) !== undefined) return false
    if (!isBuiltin(work.caller.actor)) return (!work.stop && !!work.done) || now - work.last >= OVER_MS
    return !work.stop || now - work.stop.at >= SILENT_MS
  }

  /** The question of `work` the person has to answer first, by its id: one a call is held by, or one it goes on without. */
  #asked({ id, caller, session, calls }: Work): string | undefined {
    const [held] = [...calls.values()].flatMap(({ record }) => [...record.asking])
    if (held !== undefined) return held
    const waiting = session.questions?.waiting(askerOf(caller)) ?? []
    return waiting.find(({ turn }) => !isBuiltin(caller.actor) || turn === id)?.id
  }

  /** Counts what `stop` came to by now, and has its entry say so. */
  #count(stop: Stop, session: Session): void {
    const { caller, runs, downloads } = stop
    const since = session.ledger.runs().filter((e) => e.at >= stop.at && e.actor === caller.actor && e.cost.some((c) => c.amount > 0))
    const late = ({ call, node, made }: CalledOff) => (call === undefined ? 0 : session.generated(call, node) - made)
    const counts = stoppedOf(
      runs,
      session.paidRequests(),
      ({ call, node }) => since.some((e) => e.call === call && !!e.targets?.includes(node)),
      (run) => late(run) > 0,
      { downloads, kept: runs.reduce((sum, run) => sum + late(run), stop.made) },
    )
    if (stop.films) for (const id of stop.films) if (session.films.get(id)?.state === 'cancelled') counts.cancelled++
    if (stop.entry && !isDeepStrictEqual(counts, stop.counts)) session.activity?.amend(stop.entry, { stopped: counts })
    stop.counts = counts
  }

  #viewOf(work: Work, now: number): AgentAtWork {
    const { id, caller, session, step, task, stop, calls, jobs } = work
    const waiting = this.#asked(work)
    const runs = this.#runsOf(work)
    const downloads = this.#downloadsOf(work)
    const busy = calls.size > 0 || runs.length > 0 || downloads.length > 0 || jobs.size > 0 || !!work.film || work.end !== undefined
    const builtin = isBuiltin(caller.actor)
    // With no call under way, what it does is what it had made.
    let made: AgentStep | undefined
    if (!calls.size) {
      const film = work.film && session.films.job
      if (runs[0] !== undefined) {
        // Those being made come first, so none is where the first only waits.
        const making = session.runs.states().some((r) => r.node === runs[0] && r.state === 'running')
        made = {
          id: `run:${runs[0]}`,
          title: making ? '正在生成' : '排队中',
          at: 'canvas',
          target: { id: runs[0], name: nameOf(session.bus.document, runs[0]) },
          ...(runs.length > 1 ? { more: runs.length - 1 } : {}),
        }
      } else if (filmUnderWay(film)) made = { id: film.id, title: film.state === 'queued' ? '排队导出' : '正在导出', at: 'film' }
      else if (downloads.length) made = { id: 'downloads', title: '正在下载模型', at: 'models' }
      else made = jobs.values().next().value?.step
    }
    return {
      id,
      actor: caller.actor,
      colour: work.colour,
      ...(caller.name === undefined ? {} : { name: caller.name }),
      ...(caller.account === undefined ? {} : { account: caller.account }),
      ...(caller.accountName === undefined ? {} : { person: caller.accountName }),
      mode: modeShown(session.modes?.of(agentKey(caller)), caller.standing),
      ...(task === undefined ? {} : { task }),
      ...((made ?? step) ? { step: { ...(made ?? step)! } } : {}),
      runs: runs.length,
      ...(waiting === undefined ? {} : { waiting }),
      ...(!busy && !stop && waiting === undefined && now - work.last >= SILENT_MS ? { silent: work.last } : {}),
      spent: builtin ? session.ledger.turn(id).total : session.ledger.spent(caller.actor, work.since),
      ...(stop ? { stopped: { ...stop.counts, ...(stop.wants ? { wants: true } : {}) } } : {}),
    }
  }

  /** Tells the pages, `TELL_MS` apart at the least; what came to be meanwhile is told at the end of that. */
  #tell(): void {
    this.#wake()
    if (this.#telling) {
      this.#again = true
      return
    }
    this.#emit()
    this.#telling = setTimeout(() => {
      this.#telling = undefined
      if (!this.#again) return
      this.#again = false
      this.#tell()
    }, TELL_MS).unref()
  }

  /** Looks again when the next agent will have been silent for so long that it is said, or that it is over. */
  #wake(): void {
    clearTimeout(this.#waking)
    const now = Date.now()
    const next = [...this.#works.values()].flatMap(({ last, stop, caller, session }) => [
      ...[last + SILENT_MS, last + OVER_MS, (stop?.at ?? 0) + SILENT_MS],
      modeShown(session.modes?.of(agentKey(caller)), caller.standing).until ?? 0,
    ])
    const at = Math.min(...next.filter((t) => t > now))
    // Node takes a longer time for none at all; it looks again by then.
    if (at < Infinity) this.#waking = setTimeout(() => this.#tell(), Math.min(at - now, 2 ** 31 - 1)).unref()
  }
}
