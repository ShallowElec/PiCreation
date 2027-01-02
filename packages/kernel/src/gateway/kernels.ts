/**
 * The project kernels of a server: one process per open project, each today's kernel serving that project alone under
 * its address `/p/<id>/` (`--project`, `--base`), on 127.0.0.1 behind the gateway, which names the person of each
 * request (`--principal-header`) with the launch token only the gateway knows. Its data folder is `kernels/<id>/`. It
 * runs its pictures on the server's worker, as a client of its own (`KernelsOptions.workerArgs`).
 *
 * A kernel starts when the gateway opens its project, and the server holds at most `max` of them. A kernel is busy
 * while it reports runs, agent turns, film jobs or exports under way (`KernelReport` `busy`), or while a page made a
 * call that changes something in the last 10 minutes: a page left open with its event stream alone is not. While its
 * last changes could not be saved, which it tries again meanwhile, it counts as idle 10 minutes later than else. When the
 * server is full, the kernel idle longest stops for the next; when none is idle, the next is refused. A kernel with no
 * such call for `idleMs` and nothing under way stops (`stopIdle`). One that ends by itself is started again, as often as
 * `Restarts` allows, for the pages open on its project. Stopping tells it `shutdown`, which it does after its
 * last save; one that has not exited a minute later is killed, as a kernel that hangs would hold its slot, and the
 * gateway's close, for good. The kernel that takes its place waits at most 30 s for it, and fails with why after that.
 *
 * Off Windows a kernel leads a process group of its own, which is killed once it has exited: one that was killed itself
 * leaves its programs running, its FFmpeg beside that of the project whose turn is next. Ctrl+C at the gateway's
 * terminal so reaches no kernel, and each stops as the gateway tells it to.
 *
 * Each kernel gets the gateway's IPC channel and stops when it goes, as the gateway's own children; a gateway started
 * again waits for the lock on a kernel's folder (`dataFolderHeld`) before it starts the folder's kernel anew. Over the
 * channel a kernel asks the gateway what is not its own to answer (`GatewayLink`, `KernelsOptions.asked`): a person's
 * state, the other projects, and the calls an owner's page makes on the server's worker as its admin (`workerAdmin.ts`);
 * and it asks for the server's turn to export a film (`FilmTurns`).
 */
import { fork, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import type { KernelReport, ShellMessage } from '../cli'
import { hearKernel } from '../faults'
import type { GatewayAnswer, GatewayAsk, TurnAsk } from '../gatewayLink'
import type { Busy } from '../kernel'
import { dataFolderHeld, LOCK } from '../lock'
import { inWords, messageOf, worded } from '../shared/reason'
import { Restarts } from '../shared/restarts'
import { KernelError } from '../shared/rpc'
import { told } from '../told'
import { withoutPaths } from '../withoutPaths'
import { FilmTurns } from './filmTurns'
import type { ProjectEntry } from './projects'

export type KernelState =
  | { phase: 'starting' }
  | { phase: 'ready'; port: number; token: string }
  /**
   * `message` is why, in the kernel's last words: what it reported, or the last line it printed. `remedy` is what only
   * someone at the server can do about it, for its owner and its log, as it names a path there.
   */
  | { phase: 'failed'; message: string; remedy?: string }

/** Refuses a kernel while the server runs as many as it may, none of them idle. */
export class Full extends Error {
  constructor() {
    super('every project kernel the server may run is busy')
    this.name = 'Full'
  }
}

export interface KernelsOptions {
  root: string
  /** The file a project kernel runs: the kernel's own `cli.js`. */
  entry: string
  /** Arguments every project kernel gets besides its own, such as `--web <dir>`. */
  args: string[]
  /** The arguments that make `project`'s kernel run on the server's worker, a client of it of its own (`worker.ts`). */
  workerArgs(project: ProjectEntry, signal: AbortSignal): Promise<string[]>
  /** How many kernels may run at once. */
  max: number
  /** How long a kernel with nothing under way and no call that changes something runs on before it stops, as the owner set it now. */
  idleMs(): number
  /** What the gateway did, for its log. */
  log(line: string): void
  /** The time in ms, for when calls were made; `Date.now` unless a test moves it. */
  now?: () => number
  /** Answers what the kernel of `project` asks besides turns; a `KernelError` it throws is the kernel's to pass on. */
  asked(project: ProjectEntry, ask: Exclude<GatewayAsk, TurnAsk>, connection: AbortSignal): Promise<GatewayAnswer>
  /** Hears the ids of the share links of `project`, as its kernel reports them at start and after each change. */
  shared(project: ProjectEntry, ids: string[]): void
  /**
   * The accounts whose runs, questions and agent turns each kernel cancels once it is ready (`cancelAccount`), as the
   * people disabled: a kernel picks up the runs kept from before its start, a disabled person's among them.
   */
  cancelled(): string[]
}

/** A project kernel or the server's worker leads its own group so even a crash leaves no engine or export running. */
export function forkKernel(options: Pick<KernelsOptions, 'entry' | 'log'>, args: string[], token: string, name: string): ChildProcess {
  const child = fork(options.entry, args, {
    serialization: 'json',
    env: { ...process.env, PICREATION_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    // On Windows it would open a console window of its own.
    detached: process.platform !== 'win32',
  })
  child.once('exit', () => {
    if (!child.pid || process.platform === 'win32') return
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (error) {
      // Most leave nothing running.
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') options.log(`could not end what ${name} left running: ${String(error)}`)
    }
  })
  return child
}

/** How long a kernel counts as in use after a page's call that changes something. */
const ACTIVE_MS = 10 * 60_000
/** How much longer a kernel runs on while its last changes could not be saved: for good, it would hold its place. */
const UNSAVED_MS = 10 * 60_000
/** How long a kernel has to report it is ready, and how long the one before it is waited for before it starts. */
const START_MS = 30_000
const LOCK_POLL_MS = 250
/** How long a kernel told to stop has to exit, its last save included, before it is killed. */
const KILL_MS = 60_000

interface Kernel {
  project: ProjectEntry
  state: KernelState
  child?: ChildProcess
  /** When a page last made a call that changes something; when it started, before any. */
  lastCall: number
  /** What it last reported under way. */
  busy: Busy
  /** Since when its last changes could not be saved, while they are not. */
  unsavedAt?: number | undefined
  /** The last line it printed, which says why when it stops before it is ready. */
  lastLine: string
  connection: AbortController
  /** Before the fork, the worker client's files must finish saving just as the child must exit after it. */
  exited: Promise<void>
  /** What the gateway asked it and waits for, by id. */
  waiting: Map<number, { resolve(): void; reject(error: Error): void }>
  /** Settles once it is no longer starting: ready, failed, or never started as it was stopped first. */
  started: PromiseWithResolvers<void>
}

const underWay = ({ busy }: Kernel): boolean => busy.runs > 0 || busy.turns > 0 || busy.films > 0 || busy.exports.length > 0

/** From when `kernel`, with nothing under way, is idle, as one is `after` its last call. */
const idleFrom = ({ lastCall, unsavedAt }: Kernel, after: number): number =>
  unsavedAt === undefined ? lastCall + after : Math.max(lastCall + after, unsavedAt) + UNSAVED_MS

export class Kernels {
  readonly #o: KernelsOptions
  readonly #now: () => number
  readonly #kernels = new Map<string, Kernel>()
  readonly #filmTurns = new FilmTurns()
  /** The kernels being stopped, by project, until they exited: one of a project starts only after. */
  readonly #stopping = new Map<string, Promise<void>>()
  /** How often each project's kernel was started again, by project. */
  readonly #restarts = new Map<string, Restarts>()
  /** What every kernel is told once it is ready (`announce`). */
  readonly #announced: ShellMessage[] = []
  #closed = false
  #next = 0

  constructor(options: KernelsOptions) {
    this.#o = options
    this.#now = options.now ?? Date.now
  }

  /**
   * The state of `project`'s kernel, started when none runs: starting, ready, or failed until `retry`. Throws `Full`
   * when the server runs as many kernels as it may and none is idle.
   */
  open(project: ProjectEntry): KernelState {
    if (this.#closed) return { phase: 'failed', message: '服务器正在关闭' }
    const running = this.#kernels.get(project.id)
    if (running) return running.state
    const live = [...this.#kernels.values()].filter((k) => k.state.phase !== 'failed')
    let freed: Promise<void> | undefined
    if (live.length >= this.#o.max) {
      const idle = live.filter((k) => !this.#busy(k)).sort((a, b) => a.lastCall - b.lastCall)[0]
      if (!idle) throw new Full()
      this.#o.log(`stopping the kernel of project ${idle.project.id}, idle longest, for project ${project.id}`)
      freed = this.#stop(idle)
    }
    const kernel: Kernel = {
      project,
      state: { phase: 'starting' },
      lastCall: this.#now(),
      busy: { runs: 0, turns: 0, films: 0, exports: [], unsaved: false },
      lastLine: '',
      connection: new AbortController(),
      exited: this.#stopping.get(project.id) ?? Promise.resolve(),
      waiting: new Map(),
      started: Promise.withResolvers(),
    }
    this.#kernels.set(project.id, kernel)
    this.#start(kernel, freed).catch((error: unknown) => {
      const { signal } = kernel.connection
      if (signal.aborted && error === signal.reason) return kernel.started.resolve()
      const { message, ...rest } = worded(error, true)
      this.#fail(kernel, message, rest)
    })
    return kernel.state
  }

  /**
   * The state of `project`'s kernel once it is no longer starting, started when none runs, for a request that cannot
   * ask again meanwhile. Throws `Full` as `open` does.
   */
  async ready(project: ProjectEntry): Promise<KernelState> {
    const state = this.open(project)
    const kernel = this.#kernels.get(project.id)
    if (state.phase !== 'starting' || !kernel) return state
    await kernel.started.promise
    return kernel.state
  }

  /** Whether `project` has a kernel, starting, ready or failed to start. */
  has(project: string): boolean {
    return this.#kernels.has(project)
  }

  /** Counts a page's call that changes something in `project`, which keeps its kernel from counting as idle. */
  called(project: string): void {
    const kernel = this.#kernels.get(project)
    if (kernel) kernel.lastCall = this.#now()
  }

  /** Forgets that `project`'s kernel failed to start, so the next `open` starts it again. */
  retry(project: string): void {
    if (this.#kernels.get(project)?.state.phase === 'failed') this.#kernels.delete(project)
  }

  /** Tells every kernel that is ready `message`, or with `project` that project's alone. */
  tell(message: ShellMessage, project?: string): void {
    for (const kernel of this.#kernels.values())
      if (kernel.state.phase === 'ready' && (project === undefined || kernel.project.id === project)) this.#send(kernel, message)
  }

  /** Tells `message` to every kernel that is ready, and to each kernel from now on once it is. */
  announce(message: ShellMessage): void {
    this.#announced.push(message)
    this.tell(message)
  }

  /**
   * Starts again the kernels that are ready and not in use (`#busy`), as after the owner changed the plugins they run,
   * which a kernel reads at its start.
   */
  async restartIdle(): Promise<void> {
    const idle = [...this.#kernels.values()].filter((k) => k.state.phase === 'ready' && !this.#busy(k))
    for (const kernel of idle) this.#o.log(`starting the kernel of project ${kernel.project.id} again, for the plugins changed`)
    await Promise.all(
      idle.map(async (kernel) => {
        await this.#stop(kernel)
        if (this.#closed || this.#kernels.has(kernel.project.id)) return
        try {
          this.open(kernel.project)
        } catch (error) {
          if (!(error instanceof Full)) throw error
          // Its next page starts it, once there is room.
          this.#o.log(`the kernel of project ${kernel.project.id} was not started again: the server is full`)
        }
      }),
    )
  }

  /**
   * Has `project`'s kernel rename its project `name`, as its session writes the project's file; false when none is
   * ready to. Refused while it is starting, when what it reads of the file may be from before.
   */
  async rename(project: string, name: string): Promise<boolean> {
    const kernel = this.#kernels.get(project)
    if (!kernel || kernel.state.phase === 'failed') return false
    if (kernel.state.phase === 'starting') throw new KernelError('refused', '这个项目正在打开：稍后再试')
    const id = this.#next++
    await new Promise<void>((resolve, reject) => {
      kernel.waiting.set(id, { resolve, reject })
      this.#send(kernel, { type: 'rename', id, name })
    })
    return true
  }

  /**
   * Runs `work` on `project`'s folder with no kernel of it running: one that runs is stopped first, its pages told
   * `closed`, and one opened meanwhile starts only once `work` is done.
   */
  alone<T>(project: string, work: () => Promise<T>, closed?: string): Promise<T> {
    const running = this.#kernels.get(project)
    const before = running ? this.#stop(running, closed) : this.#stopping.get(project)
    const done = Promise.resolve(before).then(work)
    const settled = done.then(
      () => undefined,
      () => undefined,
    )
    this.#stopping.set(project, settled)
    void settled.then(() => {
      if (this.#stopping.get(project) === settled) this.#stopping.delete(project)
    })
    return done
  }

  /** Whether taking `project` away from `at`, its folder, would cut off an export: one of it, or one its kernel makes. */
  exporting(project: string, at: string): boolean {
    return [...this.#kernels.values()].some(({ project: { id }, busy }) =>
      id === project ? busy.exports.length > 0 : busy.exports.includes(at),
    )
  }

  /** How many film jobs the kernels have under way, which work this machine without the worker knowing. */
  films(): number {
    return [...this.#kernels.values()].reduce((sum, { busy }) => sum + busy.films, 0)
  }

  /** Has no other film exported, as the server stops soon: an export that waits, or is asked for later, ends with `why`. */
  closeFilms(why: string): void {
    this.#filmTurns.close(why)
  }

  /** Stops the kernels idle for `idleMs`; the gateway calls it every minute. */
  async stopIdle(): Promise<void> {
    const now = this.#now()
    const idleMs = this.#o.idleMs()
    const idle = [...this.#kernels.values()].filter((k) => k.state.phase === 'ready' && !underWay(k) && now >= idleFrom(k, idleMs))
    for (const kernel of idle) this.#o.log(`stopping the kernel of project ${kernel.project.id}, idle`)
    await Promise.all(idle.map((kernel) => this.#stop(kernel)))
  }

  /** Stops every kernel and waits until each has exited. */
  async close(): Promise<void> {
    this.#closed = true
    await Promise.all([...[...this.#kernels.values()].map((kernel) => this.#stop(kernel)), ...this.#stopping.values()])
  }

  #busy(kernel: Kernel): boolean {
    return kernel.state.phase === 'starting' || underWay(kernel) || this.#now() < idleFrom(kernel, ACTIVE_MS)
  }

  /**
   * Sends `message` to `kernel`. One that went meanwhile no longer needs it, and its going is told by its exit; so is
   * one whose channel failed, which a kernel never outlives.
   */
  #send(kernel: Kernel, message: ShellMessage): void {
    const { child } = kernel
    if (!child?.connected) return
    child.send(message, (error) => {
      if (error) this.#o.log(`could not tell the kernel of project ${kernel.project.id} ${message.type}: ${error.message}`)
    })
  }

  /**
   * Ends `kernel`: one that is ready after its last save, its pages told `closed` first if given, one still starting at
   * once, as it saves nothing yet.
   */
  #stop(kernel: Kernel, closed?: string): Promise<void> {
    const { id } = kernel.project
    if (this.#kernels.get(id) === kernel) this.#kernels.delete(id)
    const { child } = kernel
    if (!child) kernel.connection.abort()
    else if (child.exitCode === null && child.signalCode === null) {
      if (kernel.unsavedAt !== undefined)
        this.#o.log(`project ${id} has changes that could not be saved: they are lost unless its kernel saves them as it stops`)
      if (kernel.state.phase === 'ready' && child.connected)
        this.#send(kernel, closed === undefined ? { type: 'shutdown' } : { type: 'shutdown', closed })
      // Until it is ready a kernel hears no shutdown; its signal's default ends it.
      else child.kill('SIGTERM')
      const kill = setTimeout(() => {
        this.#o.log(`killing the kernel of project ${id}, which had not exited ${KILL_MS / 1000} s after it was told to stop`)
        child.kill('SIGKILL')
      }, KILL_MS)
      void kernel.exited.then(() => clearTimeout(kill))
    }
    const stopped = kernel.exited.finally(() => {
      if (this.#stopping.get(id) === stopped) this.#stopping.delete(id)
    })
    this.#stopping.set(id, stopped)
    return stopped
  }

  /** Starts the kernel of `project`, which went on its own, again, so that the pages open there keep what is typed in them. */
  #again(project: ProjectEntry): void {
    const { id } = project
    const restarts = this.#restarts.get(id) ?? new Restarts()
    this.#restarts.set(id, restarts)
    if (this.#closed || !restarts.again(this.#now())) return
    this.ready(project).then(
      // Forgotten if it did not start: its pages say it is paused, and one opened then starts it and says why it fails.
      () => this.retry(id),
      (error: unknown) => this.#o.log(`the kernel of project ${id} was not started again: ${messageOf(error)}`),
    )
  }

  /** Has `kernel` failed: `message` for whoever opens the project, and `detail`, what the system or it said, for the log. */
  #fail(kernel: Kernel, message: string, { detail, remedy }: { detail?: string; remedy?: string } = {}): void {
    kernel.state = { phase: 'failed', message: withoutPaths(message, []), ...(remedy ? { remedy } : {}) }
    kernel.started.resolve()
    this.#o.log(
      `the kernel of project ${kernel.project.id} did not start: ${message}${detail ? `: ${detail}` : ''}${remedy ? `。${remedy}` : ''}`,
    )
  }

  /** Starts `kernel` once `freed`, the kernel it takes the place of, has exited. */
  async #start(kernel: Kernel, freed?: Promise<void>): Promise<void> {
    const { root } = this.#o
    const { id, owner, folder } = kernel.project
    const data = join(root, 'kernels', id)
    const until = this.#now() + START_MS
    // The server holds no more kernels than it may at any moment. The project's kernel before, stopped by this gateway
    // or left by one before it, saves to the folder until it exits.
    const before = Promise.all([freed, this.#stopping.get(id)]).then(() => true)
    while (!(await Promise.race([before, delay(LOCK_POLL_MS, false)]))) {
      if (kernel.connection.signal.aborted) return kernel.started.resolve()
      if (this.#now() >= until) return this.#fail(kernel, '项目关闭超时')
    }
    for (let held; (held = await dataFolderHeld(data)); await delay(LOCK_POLL_MS)) {
      if (kernel.connection.signal.aborted) return kernel.started.resolve()
      if (this.#now() < until) continue
      const who = `另一个进程（pid ${held.holder.pid}）`
      if (held.sure) return this.#fail(kernel, `${who}正在使用这个项目`)
      return this.#fail(kernel, `${who}可能正在使用这个项目`, {
        remedy: `确认它不是 PiCreation 后，删除 ${join(data, LOCK)}，再点「重试」`,
      })
    }
    if (this.#closed || this.#kernels.get(id) !== kernel) return kernel.started.resolve()
    const { connection } = kernel
    kernel.exited = kernel.started.promise
    const worker = await this.#o.workerArgs(kernel.project, connection.signal)
    if (this.#closed || this.#kernels.get(id) !== kernel) return kernel.started.resolve()
    const token = randomBytes(32).toString('base64url')
    const args = [
      '--data',
      data,
      '--projects',
      join(root, 'people', owner, 'projects'),
      '--project',
      join(root, folder),
      '--base',
      `/p/${id}/`,
      '--principal-header',
      '--people',
      join(root, 'people'),
      '--vault-key',
      join(root, 'vault.key'),
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--next-free-port',
      '--person-store',
      'gateway',
      ...worker,
      ...this.#o.args,
    ]
    const child = forkKernel(this.#o, args, token, `the kernel of project ${id}`)
    kernel.child = child
    kernel.exited = new Promise((resolve) => {
      child.once('exit', () => resolve())
      child.on('error', (error) => {
        this.#o.log(`the kernel of project ${id}: ${error.message}`)
        // One that never began gives no `exit`.
        if (child.pid !== undefined) return
        clearTimeout(late)
        this.#fail(kernel, '服务器暂时无法启动这个项目，请稍后重试')
        resolve()
      })
    })
    for (const stream of [child.stdout, child.stderr])
      if (stream)
        createInterface({ input: stream }).on('line', (line) => {
          if (line.trim()) kernel.lastLine = line.trim()
        })
    const late = setTimeout(() => {
      if (kernel.state.phase !== 'starting') return
      this.#fail(kernel, '项目启动超时', { detail: kernel.lastLine })
      child.kill('SIGTERM')
    }, START_MS)
    const hear = (report: KernelReport) => {
      if (report.type === 'ready' && kernel.state.phase === 'starting') {
        clearTimeout(late)
        kernel.state = { phase: 'ready', port: report.port, token }
        kernel.started.resolve()
        this.#o.log(`started the kernel of project ${id} on port ${report.port}`)
        for (const message of this.#announced) this.#send(kernel, message)
        for (const account of this.#o.cancelled()) this.#send(kernel, { type: 'cancelAccount', account })
      } else if (report.type === 'failed' && kernel.state.phase === 'starting') {
        clearTimeout(late)
        this.#fail(kernel, report.message, report)
      } else if (report.type === 'shares') {
        this.#o.shared(kernel.project, report.ids)
      } else if (report.type === 'busy') {
        kernel.busy = report
        kernel.unsavedAt = report.unsaved ? (kernel.unsavedAt ?? this.#now()) : undefined
        if (!report.films) this.#filmTurns.end(kernel)
      } else if (report.type === 'ask') {
        const { id: asked, ask } = report
        const answer: Promise<GatewayAnswer> =
          ask.op === 'filmTurn' ? this.#filmTurns.wait(kernel) : this.#o.asked(kernel.project, ask, connection.signal)
        answer.then(
          (value) => this.#send(kernel, { type: 'answer', id: asked, value }),
          (error: unknown) => {
            if (!(error instanceof KernelError)) this.#o.log(`could not answer the kernel of project ${id}: ${String(error)}`)
            const { code, message, detail } = told(error)
            this.#send(kernel, { type: 'answer', id: asked, error: { code, message, detail } })
          },
        )
      } else if (report.type === 'answer') {
        const waiting = kernel.waiting.get(report.id)
        kernel.waiting.delete(report.id)
        if (report.error) waiting?.reject(new KernelError(report.error.code, report.error.message, { detail: report.error.detail }))
        else waiting?.resolve()
      }
    }
    hearKernel(child, hear, (status) => {
      if (kernel.state.phase === 'starting')
        this.#fail(kernel, inWords(kernel.lastLine, true) ?? `项目已停止运行（${status}）`, { detail: kernel.lastLine })
    })
    // Its last messages, an ask for a turn among them, may come after its exit, but not after this.
    child.once('disconnect', () => {
      connection.abort()
      this.#filmTurns.end(kernel)
    })
    child.once('exit', (code, signal) => {
      connection.abort()
      clearTimeout(late)
      for (const waiting of kernel.waiting.values()) waiting.reject(new KernelError('unavailable', '项目已停止运行：重新打开'))
      kernel.waiting.clear()
      if (kernel.state.phase === 'ready' && this.#kernels.get(id) === kernel) {
        this.#kernels.delete(id)
        this.#o.log(`the kernel of project ${id} exited (${code ?? signal})${kernel.lastLine && `: ${kernel.lastLine}`}`)
        this.#again(kernel.project)
      }
    })
  }
}
