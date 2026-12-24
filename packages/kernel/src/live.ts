/**
 * The agents at work in the open project: who, on what, and whether a person stopped them. It hears of each call from
 * the dispatcher, with the record 活动 is written from, and reads the rest where it is kept, the runs in the queue and the
 * money in the ledger, so it never says other than those do.
 */
import type { Actor, Place } from '@picreation/core'
import { nameOf } from './activityChanges'
import { callUnderWay, type CallRecord } from './activity'
import type { PaidRequest } from './keptRuns'
import type { Session } from './session'
import { CALLS } from './shared/api'
import { filmPlace } from './shared/film'
import type { AgentAtWork, AgentStep, AgentStopped } from './shared/live'
import { KernelError, type CallTable } from './shared/rpc'

/** How long an external agent does nothing before it is said, and before its task counts as over. */
export const SILENT_MS = 2 * 60_000
export const OVER_MS = 10 * 60_000
/** The least time between two lists told to the pages. */
export const TELL_MS = 100

/** Why a call of a stopped agent is refused, in words for the person. */
export const STOPPED_BY_PERSON = '用户停止了这个任务'
/** What the agent is told then, in the person's words too, as it may quote them. */
export const STOPPED = `${STOPPED_BY_PERSON}。The person stopped this task: do not go on with it, and do not call again for it. They can let you go on in PiCreation (继续); only for something new they ask of you, call start_task first.`

/** Who calls, as far as it matters here. */
export interface LiveCaller {
  actor: Actor
  name?: string
  turn?: string
  account?: string
  accountName?: string
}

/** A run a stop called off: the paid requests it had out then, by their ids. */
interface CalledOff {
  node: string
  requests: string[]
}

interface Stop {
  at: number
  runs: CalledOff[]
  downloads: number
  kept: number
  /** Whatever it calls is refused, but for a new task; once it began one, only what is of these tasks. */
  all: boolean
  turns: Set<string>
}

interface Work {
  id: string
  caller: LiveCaller
  session: Session
  since: number
  /** When it last did anything. */
  last: number
  /** The turns and tasks it has called in. */
  turns: Set<string>
  /** The pictures it had made before this task (`Session.generated`). */
  before: number
  task?: string
  /** The downloads it started, by their ids. */
  downloads: Set<string>
  calls: Map<string, { record: CallRecord; title: string; at?: Place }>
  step?: AgentStep
  /** Aborts what it does now. */
  halt: AbortController
  /** For a turn of the built-in agent under way: ends it. */
  end?: () => void
  stop?: Stop
}

/**
 * What became of `runs`, as `requests`, the paid requests there still are, and `charged`, whether anything was put down
 * for a run since, have it: a request that is gone and was not charged was called off in time. The rest is told as given.
 */
export function stoppedOf(
  runs: readonly CalledOff[],
  requests: readonly Pick<PaidRequest, 'id' | 'status' | 'charged'>[],
  charged: (node: string) => boolean,
  { downloads, kept }: Pick<AgentStopped, 'downloads' | 'kept'>,
): AgentStopped {
  const by = new Map(requests.map((r) => [r.id, r]))
  const counts = { cancelled: 0, submitted: 0, unsure: 0, downloads, kept }
  for (const { node, requests: ids } of runs) {
    const open = ids.flatMap((id) => by.get(id) ?? [])
    if (charged(node) || open.some((r) => r.charged || r.status === 'lost' || r.status === 'stopped')) counts.submitted += 1
    else if (open.some((r) => ['sending', 'sent', 'cancelling', 'unknown'].includes(r.status))) counts.unsure += 1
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

const rank = ({ waiting, step, runs }: AgentAtWork): number => (waiting !== undefined ? 0 : runs || (step && !step.over) ? 1 : 2)

const isBuiltin = (actor: Actor) => actor.startsWith('agent:')

/** The machine's downloads: whether one is still to finish, and what calls it off. */
export interface LiveDownloads {
  underWay(id: string): boolean
  cancel(id: string): void
}

export class Live {
  readonly #emit: () => void
  readonly #open: () => Session | null
  readonly #downloads: LiveDownloads
  readonly #works = new Map<string, Work>()
  /** The stops still held, which outlast their agent's being listed, by who it is. */
  readonly #stops = new Map<string, Stop>()
  readonly #heard = new WeakSet<Session>()
  #telling: NodeJS.Timeout | undefined
  #again = false
  #waking: NodeJS.Timeout | undefined

  constructor(options: { open(): Session | null; emit(): void; downloads: LiveDownloads }) {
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

  /** What aborts when a person stops `caller`; heard from before its call is recorded. */
  signal(caller: LiveCaller, session: Session): AbortSignal {
    return this.#workOf(caller, session).halt.signal
  }

  /** Whether a person stopped what `caller` is at, so its call `name` is refused; one that begins a new task goes through. */
  isStopped({ actor, turn }: LiveCaller, name: string): boolean {
    const stop = this.#stops.get(actor)
    return !!stop && name !== 'start_task' && (stop.all || (turn !== undefined && stop.turns.has(turn)))
  }

  /** `caller` calls a tool that does `does`; answers what hears that the call ended. */
  began(caller: LiveCaller, session: Session, record: CallRecord, title: string, does?: readonly string[]): () => void {
    const work = this.#workOf(caller, session)
    work.last = Date.now()
    if (record.task.task !== undefined) work.task = record.task.task
    const at = placeOf(does)
    work.calls.set(record.id, { record, title, ...(at === undefined ? {} : { at }) })
    record.tell = () => {
      this.#takeStep(work, record)
      this.#tell()
    }
    record.tell()
    return () => {
      this.#takeStep(work, record)
      work.calls.delete(record.id)
      work.last = Date.now()
      if (work.step?.id === record.id) work.step.over = true
      // What the call still started while it was being stopped is called off too.
      if (work.stop?.all) this.#callOff(work, work.stop)
      this.#tell()
    }
  }

  /** The call under way queued downloads `ids`, which are its agent's to have called off. */
  downloading(ids: readonly string[]): void {
    const call = callUnderWay.getStore()?.id
    const work = call === undefined ? undefined : [...this.#works.values()].find(({ calls }) => calls.has(call))
    for (const id of ids) work?.downloads.add(id)
  }

  /** A new task of `actor` begins, so what it calls next is no longer of the one a person stopped. */
  taskBegan(actor: Actor, title: string): void {
    const stop = this.#stops.get(actor)
    const work = this.#works.get(actor)
    if (stop) stop.all = false
    if (!work) return
    // A task has its own time, cost and pictures.
    Object.assign(work, { task: title, since: Date.now(), before: work.session.generated(actor) })
    delete work.stop
    this.#tell()
  }

  /** Stops agent `id`: what it does is aborted, its runs that are not over are called off, and what it calls next is refused. */
  stop(id: string): void {
    const work = this.#mine(id)
    const { session, caller } = work
    const stop: Stop = {
      at: Date.now(),
      runs: [],
      downloads: 0,
      kept: session.generated(id) - work.before,
      all: true,
      turns: new Set([...(this.#stops.get(caller.actor)?.turns ?? []), ...work.turns]),
    }
    work.stop = stop
    work.last = stop.at
    // A turn of the built-in agent is over once stopped, so there is nothing of it to refuse later.
    if (!isBuiltin(caller.actor)) this.#stops.set(caller.actor, stop)
    work.halt.abort(new Error('stopped'))
    work.halt = new AbortController()
    work.end?.()
    this.#callOff(work, stop)
    this.#tell()
  }

  /** Calls off the runs and downloads of `work` that are not over, and counts them to `stop`. */
  #callOff(work: Work, stop: Stop): void {
    const { session } = work
    const nodes = this.#runsOf(work)
    const paid = session.paidRequests()
    stop.runs.push(...nodes.map((node) => ({ node, requests: paid.flatMap((r) => (r.node === node && !r.charged ? [r.id] : [])) })))
    for (const node of nodes) session.runs.cancel(node)
    for (const id of this.#downloadsOf(work)) {
      // The files of one model are one download, so the first of them called off takes the rest along.
      if (!this.#downloads.underWay(id)) continue
      stop.downloads += 1
      this.#downloads.cancel(id)
    }
    work.downloads.clear()
  }

  /** Lets agent `id` go on that was stopped. */
  resume(id: string): void {
    const work = this.#mine(id)
    this.#stops.delete(work.caller.actor)
    delete work.stop
    work.last = Date.now()
    this.#tell()
  }

  /** The person whose agent `id` is, for whoever wants to stop it. */
  ownerOf(id: string): string | undefined {
    return this.#mine(id).caller.account
  }

  /** The agents at work in the open project: those that wait for an answer first, then those with something under way, each the one begun last. */
  list(): AgentAtWork[] {
    const session = this.#open()
    const now = Date.now()
    for (const [id, work] of this.#works) if (work.session !== session || this.#isOver(work, now)) this.#works.delete(id)
    return [...this.#works.values()]
      .sort((a, b) => b.since - a.since)
      .map((work) => this.#viewOf(work, now))
      .sort((a, b) => rank(a) - rank(b))
  }

  /** Something the agents did elsewhere moved, such as a run's request or the ledger. */
  changed(): void {
    if (this.#works.size) this.#tell()
  }

  #mine(id: string): Work {
    const work = this.#works.get(id)
    if (!work || work.session !== this.#open()) throw new KernelError('not-found', '这个 Agent 已经不在工作了')
    return work
  }

  #workOf(caller: LiveCaller, session: Session): Work {
    const { actor, turn } = caller
    const id = isBuiltin(actor) && turn !== undefined ? turn : actor
    const now = Date.now()
    const had = this.#works.get(id)
    if (had && had.session === session && !this.#isOver(had, now)) {
      had.caller = { ...had.caller, ...caller }
      if (turn !== undefined) had.turns.add(turn)
      had.last = now
      return had
    }
    const stop = isBuiltin(actor) ? undefined : this.#stops.get(actor)
    const work: Work = {
      id,
      caller,
      session,
      since: now,
      last: now,
      turns: new Set(turn === undefined ? [] : [turn]),
      before: session.generated(id),
      downloads: new Set(),
      calls: new Map(),
      halt: new AbortController(),
      ...(stop?.all ? { stop } : {}),
    }
    this.#works.set(id, work)
    if (!this.#heard.has(session)) {
      this.#heard.add(session)
      session.runs.listen(() => this.changed())
      session.ledger.listen(() => this.changed())
    }
    return work
  }

  /** `record` is what `work` does now: at the card it wrote to last, or at the first it was pointed at. */
  #takeStep(work: Work, record: CallRecord): void {
    const call = work.calls.get(record.id)
    if (!call) return
    const given = record.given.map((id) => ({ id, name: nameOf(work.session.bus.document, id) }))
    const all = record.targets.length ? record.targets : given
    const target = record.targets.at(-1) ?? given[0]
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

  #downloadsOf = (work: Work): string[] => [...work.downloads].filter((id) => this.#downloads.underWay(id))

  #isOver(work: Work, now: number): boolean {
    if (work.end || work.calls.size || this.#runsOf(work).length || this.#downloadsOf(work).length) return false
    if (!isBuiltin(work.caller.actor)) return now - work.last >= OVER_MS
    return !work.stop || now - work.stop.at >= SILENT_MS
  }

  #viewOf(work: Work, now: number): AgentAtWork {
    const { id, caller, session, step, task, stop, calls } = work
    const runs = this.#runsOf(work)
    const downloads = this.#downloadsOf(work)
    const [waiting] = [...calls.values()].flatMap(({ record }) => [...record.asking])
    const busy = calls.size > 0 || runs.length > 0 || downloads.length > 0 || work.end !== undefined
    const builtin = isBuiltin(caller.actor)
    // With no call under way, what it does is what it had made.
    const making: AgentStep | undefined =
      !calls.size && runs[0] !== undefined
        ? {
            id: `run:${runs[0]}`,
            title: '生成',
            at: 'canvas',
            target: { id: runs[0], name: nameOf(session.bus.document, runs[0]) },
            ...(runs.length > 1 ? { more: runs.length - 1 } : {}),
          }
        : !calls.size && downloads.length
          ? { id: 'downloads', title: '正在下载模型', at: 'models' }
          : undefined
    const chargedSince = (node: string) =>
      session.ledger.runs().some((e) => e.at >= (stop?.at ?? 0) && !!e.targets?.includes(node) && e.cost.some((c) => c.amount > 0))
    return {
      id,
      actor: caller.actor,
      ...(caller.name === undefined ? {} : { name: caller.name }),
      ...(caller.account === undefined ? {} : { account: caller.account }),
      ...(caller.accountName === undefined ? {} : { person: caller.accountName }),
      ...(task === undefined ? {} : { task }),
      ...((making ?? step) ? { step: { ...(making ?? step)! } } : {}),
      runs: runs.length,
      ...(waiting === undefined ? {} : { waiting }),
      ...(!busy && !stop && now - work.last >= SILENT_MS ? { silent: true } : {}),
      spent: builtin ? session.ledger.turn(id).total : session.ledger.spent(caller.actor, work.since),
      ...(stop ? { stopped: stoppedOf(stop.runs, session.paidRequests(), chargedSince, stop) } : {}),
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
    const next = [...this.#works.values()].flatMap(({ last, stop }) => [last + SILENT_MS, last + OVER_MS, (stop?.at ?? 0) + SILENT_MS])
    const at = Math.min(...next.filter((t) => t > now))
    if (at < Infinity) this.#waking = setTimeout(() => this.#tell(), at - now).unref()
  }
}
