/** A run handle for work that outlives its RPC, including the files that a call only queues. */
import { randomUUID } from 'node:crypto'
import { callUnderWay } from '../activity'
import { WorkCancelled, workUnderWay, type DownloadWork } from '../downloadWork'
import type { Downloads } from '../downloads'
import { background } from '../live'
import { withoutSecrets } from '../said'
import { CANCELLED, type ActivityEntry } from '../shared/activity'
import type { Session } from '../session'
import type { RunKind } from '../shared/api'
import type { CatalogueEntry } from '../shared/catalogue'
import { readFilm } from '../shared/film'
import { inWords, UNKNOWN } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import type { ToolContext } from './registry'

/** These handlers wait for IO or start work that the page follows on a channel. The gate has already let it through. */
export const LONG: ReadonlySet<string> = new Set([
  'downloadModel',
  'downloadModelAgain',
  'captureDownload',
  'resumeDownload',
  'startStarter',
  'importModels',
  'moveModels',
  'refreshModels',
  'rescanModels',
  'checkModelUpdates',
  'probeMirrors',
  'installPlugin',
  'installFromCatalog',
  'updatePlugin',
  'componentInstall',
  'componentCheck',
  'envInstall',
  'envRepair',
  'machineDownload',
  'machineUpload',
  'machineScan',
  'machineProbe',
  'machineInstall',
  'machineServerUpdate',
  'exportProject',
  'exportPictures',
  'saveSheet',
  'saveRecipes',
  'saveFilm',
  'exportFilm',
  'transcribeFilmSound',
  'checkFilm',
  'checkKey',
  'checkRequest',
  'reconnect',
  'check',
  'checkNew',
  'checkSteps',
])

/** A run handle names one picture and the exact run of it, not a later one of the same picture. */
interface Started {
  node: string
  seq: number
  kind: RunKind
  since: number
}

const started = new WeakMap<Session, Map<string, Started>>()

export function startedIn(session: Session): Map<string, Started> {
  let runs = started.get(session)
  if (!runs) started.set(session, (runs = new Map()))
  return runs
}

export function runHandle({ session, handles }: ToolContext, node: string, kind: RunKind, since: number): string {
  const seq = session.runs.latest(node) ?? 0
  const id = `${node}#${seq}`
  const runs = startedIn(session)
  if (!runs.has(id)) runs.set(id, { node, seq, kind, since })
  return handles.of('r', id)
}

interface Job {
  action: string
  status(): string
  over: boolean
  listeners: Set<() => void>
}

/** Handles are local to the actor and project, even for two calls with identical arguments. */
const jobs = new WeakMap<ToolContext['handles'], Map<string, Job>>()
const agents = new WeakMap<ToolContext['handles'], string>()

function agentOf({ handles }: ToolContext): string {
  const known = agents.get(handles)
  if (known) return known
  const id = randomUUID()
  agents.set(handles, id)
  return id
}

export const jobOf = ({ handles }: ToolContext, id: string): Job | undefined => jobs.get(handles)?.get(id)

/** A page's export replies with the starting job. The link is available only once its record is in the document. */
function exported(ctx: ToolContext, value: unknown): unknown {
  if (typeof value !== 'object' || !value || !('id' in value)) return value
  const film = readFilm(ctx.session.bus.document.nodes).film
  const record = film.episodes.flatMap((episode) => episode.exports).find((r) => r.id === value.id)
  return record ? { id: record.id, video: `picreation://asset/${record.video.asset}` } : value
}

/** Link the result to the call that only started it. The receipt counts the result rather than both. */
export function backgroundEntry(
  id: string,
  at: number,
  title: string,
  call: Pick<ActivityEntry, 'id' | 'actor' | 'name' | 'account' | 'turn' | 'task'>,
): ActivityEntry {
  const { id: of, actor, account, name, turn, task } = call
  return {
    id,
    at,
    title,
    actor,
    kind: 'run',
    of: [of],
    outside: true,
    ...(account === undefined ? {} : { account }),
    ...(name === undefined ? {} : { name }),
    ...(turn === undefined ? {} : { turn }),
    ...(task === undefined ? {} : { task }),
  }
}

export function startWork(
  entry: Pick<CatalogueEntry, 'id' | 'at' | 'title'>,
  ctx: ToolContext,
  start: (tracking: DownloadWork) => Promise<unknown>,
): { handle: string } {
  const { handles, session, actor, name, account } = ctx
  const id = randomUUID()
  const handle = handles.of('r', id)
  const at = Date.now()
  const live = background({ id, title: entry.title, at: entry.at })
  // The MCP request can close as soon as it has its handle. Only a person's stop ends the job after that.
  const signal = live?.signal ?? ctx.signal
  const activity = session.activity
  const record = callUnderWay.getStore()
  if (activity && record)
    activity.begin(
      backgroundEntry(id, at, entry.title, {
        id: record.id,
        actor,
        ...(name === undefined ? {} : { name }),
        ...(account === undefined ? {} : { account }),
        ...record.task,
      }),
    )
  const pending: Promise<{ error: unknown } | undefined>[] = []
  const states: (() => string)[] = []
  const files = new Map<Downloads, Set<string>>()
  const job: Job = {
    action: entry.id,
    over: false,
    listeners: new Set(),
    status() {
      const details = states.map((state) => state())
      for (const [queue, ids] of files)
        for (const item of queue.list())
          if (ids.has(item.id)) details.push(`${item.state} ${item.bytes}${item.size ? `/${item.size}` : ''} bytes`)
      return details.join(', ') || 'running'
    },
  }
  let known = jobs.get(handles)
  if (!known) jobs.set(handles, (known = new Map()))
  known.set(id, job)
  const follow = (done: Promise<unknown>, state?: () => string) => {
    // A file may fail while the handler is still queuing its siblings. Observe the rejection immediately.
    pending.push(
      done.then(
        () => undefined,
        (error: unknown) => ({ error }),
      ),
    )
    if (state) states.push(state)
  }
  const tracking: DownloadWork = {
    agent: agentOf(ctx),
    signal,
    follow,
    ...(live && { stopped: live.stopped }),
    file(queue, file) {
      let ids = files.get(queue)
      if (!ids) files.set(queue, (ids = new Set()))
      if (ids.has(file)) return
      ids.add(file)
      follow(queue.finished(file))
    },
  }
  const run = async () => {
    signal.throwIfAborted()
    let result: unknown
    let failure: { error: unknown } | undefined
    try {
      result = await start(tracking)
    } catch (error) {
      failure = { error }
    }
    // A component install can start another one. A failure of one file must not orphan its siblings.
    for (const done of pending) {
      const outcome = await done
      failure ??= outcome
    }
    if (failure) throw failure.error
    if (result && typeof result === 'object' && 'status' in result && result.status === 'hint')
      return { text: `waiting for the person ${JSON.stringify(result)}`, outcome: 'unanswered' as const }
    const value = entry.id === 'exportFilm' ? exported(ctx, result) : result
    return { text: value == null ? 'done' : `done ${JSON.stringify(value)}`, outcome: 'done' as const }
  }
  const finish = (text: string, outcome: 'done' | 'unanswered' | 'failed', reason?: string) => {
    job.status = () => text
    job.over = true
    if (activity && record) activity.end(id, { ms: Date.now() - at, outcome, ...(reason && { reason }) })
    live?.end()
    for (const listener of job.listeners) listener()
    job.listeners.clear()
  }
  void workUnderWay.run(tracking, run).then(
    ({ text, outcome }) => finish(text, outcome),
    (error: unknown) => {
      if (signal.aborted || error instanceof WorkCancelled) return finish('cancelled', 'failed', CANCELLED)
      const reason = error instanceof KernelError ? error.message : (inWords(error) ?? UNKNOWN)
      const safe = withoutSecrets(activity ? activity.cut(reason) : reason)
      finish(`failed: ${safe}`, 'failed', safe)
    },
  )
  return { handle }
}

/** Ordinary actions still return the handler's result and stop the batch on a failure. */
export async function longWork(entry: CatalogueEntry, args: unknown, ctx: ToolContext, start: () => Promise<unknown>): Promise<unknown> {
  if (entry.id === 'reconnect' && Array.isArray(args)) {
    const request = ctx.session.paidRequests().find((r) => r.id === args[0])
    const since = Date.now()
    const answer = await start()
    if (!request?.node) return answer
    const kind = request.of?.kind === 'step' ? 'steps' : 'generate'
    return { handle: runHandle(ctx, request.node, kind, since) }
  }
  if (entry.id === 'reproduceExample' || entry.id === 'runPluginCommand') {
    const { result, handle } = await pluginDownloads(ctx, entry.title, start)
    if (!handle) return result
    const fields = result && typeof result === 'object' && !Array.isArray(result) ? result : { result }
    return { ...fields, downloadHandle: handle }
  }
  // These reserve the connection price before the route starts the job inside that approval.
  if (['machineInstall', 'machineDownload', 'machineUpload'].includes(entry.id)) return start()
  const library = entry.id === 'libraryCall' && Array.isArray(args) && (args[0] === 'download' || args[0] === 'refresh')
  return library || LONG.has(entry.id) ? startWork(entry, ctx, start) : start()
}

/** A plugin tool still answers with its own words; a download it started can be followed separately. */
export async function pluginDownloads(ctx: ToolContext, title: string, invoke: () => Promise<unknown>) {
  const files = new Map<string, Downloads>()
  const result = await workUnderWay.run({ agent: agentOf(ctx), signal: ctx.signal, file: (queue, file) => files.set(file, queue) }, invoke)
  if (!files.size) return { result }
  const { handle } = startWork({ id: 'downloadModel', at: 'models', title }, ctx, async (tracking) => {
    for (const [file, queue] of files) tracking.file(queue, file)
  })
  return { result, handle }
}
