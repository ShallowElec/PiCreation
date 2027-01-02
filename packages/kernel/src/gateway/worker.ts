/**
 * The server's worker, which the gateway runs as its own child: `cli.js --worker --data <root>/worker` on 127.0.0.1,
 * where the projects' kernels run their pictures and the owner's pages administer the machine. The gateway alone holds
 * its launch token, the admin's (`owner`), in memory, and makes the owner's pages' calls on the worker for their
 * kernels (`workerAdmin.ts`). Each project's kernel is a kernel client of the worker of its own (`clientFor`), naming
 * only the project's people.
 *
 * It never halts the machine (`--no-halt`) unless `gateway.json` beside its data allows it (`halt.ts`), and takes no
 * new job below the disk's floor (`--disk-floor`). One that exits is started again on the same port, which the
 * running kernels reach it at, after a wait that doubles with each start that did not last.
 */
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { KernelReport, ShellMessage } from '../cli'
import { Unreachable, WorkerClient } from '../machines/client'
import { writeAtomic } from '../project'
import { KernelError } from '../shared/rpc'
import { forkKernel } from './kernels'
import type { ProjectEntry, ProjectIndex } from './projects'

/** Where the worker keeps its data, under the root. */
export const WORKER_DIR = 'worker'
/** Where a gateway before this one kept the admin's token for its kernels, which no kernel gets any more. */
const OLD_ADMIN_TOKEN = 'worker-admin-token'
/** How long the worker has to report it is ready: it starts its plugins first, on a slow disk for tens of seconds. */
const READY_MS = 120_000
/** How long a start must last for the next to come without a wait. */
const LASTED_MS = 60_000
const FIRST_WAIT_MS = 1000
const MOST_WAIT_MS = 60_000
/** How long the worker has to exit once told, after it stopped its engines, before it is killed. */
const KILL_MS = 60_000
/** How long a stream of its events that ended waits before it is opened again, while the worker runs on. */
const REOPEN_MS = 1000

export interface GatewayWorkerOptions {
  root: string
  /** The kernel's own `cli.js`, which a worker is too. */
  entry: string
  /** Arguments it gets besides its own, such as `--builtin-plugins <dir>`. */
  args: string[]
  /** Whether it may shut its machine down; `--no-halt` otherwise. */
  halt: boolean
  /** The free bytes below which it takes no new job (`--disk-floor`). */
  floor: number
  log(line: string): void
  /** The server's owner's account; none before the server first started. */
  owner(): string | undefined
  /** It started and answers, and its events are heard from now on: again after each start. */
  started(): void
  /** Its events stopped coming while it ran on, and are heard again from now on: those in between were missed. */
  reopened(): void
  /** One of its events, as its admin hears them. */
  heard(type: string, data: string): void
}

export class GatewayWorker {
  readonly #o: GatewayWorkerOptions
  readonly #token = randomBytes(32).toString('base64url')
  #child: ChildProcess | null = null
  #port = 0
  #ready = Promise.withResolvers<string>()
  /** Ends the streams of the worker's events and the calls on it, for one start of it. */
  #connection = new AbortController()
  #waitMs = FIRST_WAIT_MS
  #restart: NodeJS.Timeout | undefined
  #closed = false

  constructor(options: GatewayWorkerOptions) {
    this.#o = options
    // A kernel that waits for it while it is not ready fails on its own; this one is not left unhandled meanwhile.
    this.#ready.promise.catch(() => undefined)
  }

  async start(): Promise<void> {
    await rm(join(this.#o.root, OLD_ADMIN_TOKEN), { force: true })
    if (!this.#closed) this.#run()
  }

  /** The worker's address once it is ready; rejects when it is not within two minutes. */
  async url(signal?: AbortSignal): Promise<string> {
    this.#connection.signal.throwIfAborted()
    signal?.throwIfAborted()
    const stopped = Promise.withResolvers<never>()
    const abort = () => stopped.reject(signal?.reason)
    signal?.addEventListener('abort', abort)
    const timer = setTimeout(() => stopped.reject(new Error('服务器的后台服务启动超时')), READY_MS)
    try {
      return await Promise.race([this.#ready.promise, stopped.promise])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }

  /** Makes call `name` of the worker's as its admin, once it is ready. */
  async call<T>(name: string, args: unknown[]): Promise<T> {
    const url = await this.url()
    return new WorkerClient(url, this.#token, this.#connection.signal).call<T>(name, args)
  }

  /** Sends `file`, `size` bytes hashing to `sha256`, into the worker's store as its admin, once it is ready. */
  async put(sha256: string, file: string, size: number): Promise<void> {
    const url = await this.url()
    await new WorkerClient(url, this.#token, this.#connection.signal).put(sha256, file, size)
  }

  /**
   * The worker's flags for `project`'s kernel: its address, the file with the token of the project's own client, and
   * its plugins. The client is made the first time, or again when its token is lost; it may name the
   * project's people only.
   */
  async clientFor(project: ProjectEntry, projects: ProjectIndex, signal: AbortSignal): Promise<string[]> {
    const url = await this.url(signal)
    const connection = AbortSignal.any([signal, this.#connection.signal])
    const worker = new WorkerClient(url, this.#token, connection)
    const dir = join(this.#o.root, 'kernels', project.id)
    const file = join(dir, 'worker-token')
    const accounts = this.#named(project)
    const known = project.workerClient
    const named = known === undefined ? false : await worker.call('clientAccounts', [known, ...accounts]).then(() => true, notFound)
    if (!named || !(await present(file))) {
      if (named && known !== undefined) await worker.call('clientRevoke', [known])
      const { id, token } = await worker.call<{ id: string; token: string }>('clientAdd', ['kernel', `project ${project.id}`])
      await worker.call('clientAccounts', [id, ...accounts])
      // Once we start writing, finish the pair before another kernel can open this project or the gateway lets go.
      connection.throwIfAborted()
      await mkdir(dir, { recursive: true })
      await writeAtomic(file, token, 0o600)
      await projects.setWorkerClient(project, id)
    }
    return [
      '--client-of',
      url,
      '--worker-token-file',
      file,
      // The plugins the owner installed on the worker, which a kernel loads those it runs itself of (`served`).
      '--plugins',
      join(this.#o.root, WORKER_DIR, 'installed-plugins'),
    ]
  }

  /** Names the people who may open `project` to its kernel's client, once it has one: a client made later names them. */
  async nameAccounts(project: ProjectEntry): Promise<void> {
    if (project.workerClient !== undefined)
      await this.call('clientAccounts', [project.workerClient, ...this.#named(project)]).catch(notFound)
  }

  /** The people who may open `project`, and the server's owner's account when they are one of them (`clientAccounts`). */
  #named(project: ProjectEntry): [string[]] | [string[], string] {
    const accounts = accountsOf(project)
    const owner = this.#o.owner()
    return owner !== undefined && accounts.includes(owner) ? [accounts, owner] : [accounts]
  }

  /** Stops the worker, after it stopped its engines, and waits until it has exited. */
  async close(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#restart)
    this.#connection.abort(new Unreachable('服务器正在关闭'))
    this.#ready.reject(new Error('服务器正在关闭'))
    const child = this.#child
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    if (child.connected) child.send({ type: 'shutdown' } satisfies ShellMessage)
    else child.kill('SIGTERM')
    const kill = setTimeout(() => child.kill('SIGKILL'), KILL_MS)
    await exited
    clearTimeout(kill)
  }

  #run(): void {
    const data = join(this.#o.root, WORKER_DIR)
    const args = [
      '--worker',
      '--data',
      data,
      ...(this.#o.halt ? [] : ['--no-halt']),
      '--disk-floor',
      String(this.#o.floor),
      '--port',
      String(this.#port),
      ...this.#o.args,
    ]
    const child = forkKernel(this.#o, args, this.#token, "the server's worker")
    this.#child = child
    // This start's connection, taken now: a `ready` heard only after the worker exited must not take the next start's.
    const signal = this.#connection.signal
    const startedAt = Date.now()
    let ready = false
    let lastLine = ''
    for (const stream of [child.stdout, child.stderr])
      if (stream)
        createInterface({ input: stream }).on('line', (line) => {
          if (line.trim()) lastLine = line.trim()
        })
    const late = setTimeout(() => {
      this.#o.log(`the server's worker was not ready within ${READY_MS / 1000} s${lastLine && `: ${lastLine}`}`)
      child.kill('SIGTERM')
    }, READY_MS)
    child.on('message', (report: KernelReport) => {
      if (report.type !== 'ready' || signal.aborted) return
      clearTimeout(late)
      this.#port = report.port
      const url = `http://127.0.0.1:${report.port}`
      this.#o.log(`started the server's worker on port ${report.port}`)
      void this.#follow(url, child, signal).then(() => {
        if (signal.aborted || child.exitCode !== null || child.signalCode !== null) return
        ready = true
        this.#ready.resolve(url)
        this.#o.started()
      })
    })
    child.on('error', (error) => {
      this.#o.log(`the server's worker: ${error.message}`)
      // One that never began gives no `exit`.
      if (child.pid === undefined) ended('did not start')
    })
    child.once('exit', (code, signal) => ended(`exited (${code ?? signal})`))
    const ended = (how: string) => {
      clearTimeout(late)
      this.#child = null
      this.#connection.abort(new Unreachable('服务器的后台服务已退出'))
      if (this.#closed) return
      this.#connection = new AbortController()
      // A failed start has callers still waiting on this promise. The next worker answers them too.
      if (ready) {
        this.#ready = Promise.withResolvers()
        this.#ready.promise.catch(() => undefined)
      }
      this.#waitMs = Date.now() - startedAt >= LASTED_MS ? FIRST_WAIT_MS : Math.min(this.#waitMs * 2, MOST_WAIT_MS)
      this.#o.log(`the server's worker ${how}${lastLine && `: ${lastLine}`}; starting it again in ${this.#waitMs / 1000} s`)
      this.#again()
    }
  }

  /** Runs the worker again after the wait; a system short of memory may refuse at once, which is tried again too. */
  #again(): void {
    this.#restart = setTimeout(() => {
      try {
        this.#run()
      } catch (error) {
        this.#waitMs = Math.min(this.#waitMs * 2, MOST_WAIT_MS)
        this.#o.log(`the server's worker did not start: ${String(error)}; trying again in ${this.#waitMs / 1000} s`)
        this.#again()
      }
    }, this.#waitMs)
  }

  /**
   * Hears the events of `child`, the worker at `url`, for as long as it runs; resolves once the stream is open, so
   * nothing said after is missed. Opened `again` after a stream that ended, it says so once open (`reopened`).
   * `signal` is the connection of `child`'s start, kept when opened again: a stream that ended as `child` crashed is
   * opened again after its exit started the next connection, which must not reach the next worker on the same port.
   */
  async #follow(url: string, child: ChildProcess, signal: AbortSignal, again = false): Promise<void> {
    // Checked before each connect, as the stream `child` broke off as it crashed may end before its `exit` is handled,
    // and the next worker listens on its port.
    const running = () => !signal.aborted && this.#child === child && child.exitCode === null && child.signalCode === null
    for (;;) {
      if (!running()) return
      try {
        const events = await new WorkerClient(url, this.#token, signal).stream('/events')
        void (async () => {
          for await (const { type, data } of events) this.#o.heard(type, data)
        })()
          .catch((error: unknown) => {
            if (running()) this.#o.log(`the server's worker's events ended: ${String(error)}`)
          })
          .finally(() => {
            if (running()) setTimeout(() => void this.#follow(url, child, signal, true), REOPEN_MS).unref()
          })
        if (again) this.#o.reopened()
        return
      } catch (error) {
        if (!running()) return
        this.#o.log(`could not hear the server's worker: ${error instanceof Error ? error.message : String(error)}`)
        await new Promise((resolve) => setTimeout(resolve, REOPEN_MS))
      }
    }
  }
}

/** The people who may open `project`, whom its kernel's client of the worker may name. */
const accountsOf = (project: ProjectEntry): string[] => [project.owner, ...project.members.map((member) => member.account)]

/** False for a client the worker does not have (any more); anything else is no answer and is thrown. */
const notFound = (error: unknown): false => {
  if (error instanceof KernelError && error.code === 'not-found') return false
  throw error
}

const present = (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    },
  )
