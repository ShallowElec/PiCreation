/**
 * This machine's kernel while the window moves between it and servers. A window on a server needs nothing of it but
 * the tunnel to one reached over SSH, so on any other it stops unless something else relies on it: the browser extension
 * or an external agent paired to it, a device reaching it over remote access, a remote machine or a GPU of Google Colab
 * that would go on billing with no kernel to turn it off (what quitting asks about, `quitGuard.ts`), or work under way
 * that stopping would cut short: a run, an agent turn, a film job or a download. It starts again before the window comes
 * back to 本机. A kernel that ends by itself is started again under a window that stays, as often as `Restarts` allows.
 */
import type { Work } from '@picreation/kernel/shared/admin'
import type { Principal } from '@picreation/kernel/shared/auth'
import type { ColabStatus } from '@picreation/kernel/shared/calls/colab'
import { staysBilling, type MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { messageOf } from '@picreation/kernel/shared/reason'
import { Restarts } from '@picreation/kernel/shared/restarts'
import { inFull } from '../shared/failure'
import type { Shown } from './senders'

/** What could rely on the kernel besides the window: who reaches it, and the work under way on it. */
export interface Reliance extends Work {
  /** The tokens the kernel issued (`tokens.list`). */
  tokens: Principal[]
  /** Whether remote access is on, which lets other devices reach it. */
  remote: boolean
  machines: MachineInfo[]
  colab: Pick<ColabStatus, 'held' | 'pending' | 'unread'>
}

/** Whether something besides the window relies on the kernel at `now`, so it must keep running. */
function reliedOn({ tokens, remote, machines, colab, unsaved, runs, turns, film, downloads }: Reliance, now: number): boolean {
  const paired = tokens.some(
    (t) => (t.expiresAt === null || t.expiresAt > now) && (t.kind === 'agent' || (t.kind === 'device' && t.scopes.includes('sites'))),
  )
  // Changes not saved are lost with it, a run or a turn cut short loses what was paid for it, and a download left queued waits until the window is back.
  const working =
    unsaved !== null ||
    runs.some((r) => r.state !== 'failed') ||
    turns > 0 ||
    film !== null ||
    downloads.some((d) => d.state === 'queued' || d.state === 'running' || d.state === 'verifying')
  // One that cannot be told of may be there.
  const gpus = colab.held.length + colab.pending.length > 0 || colab.unread !== undefined
  return paired || remote || machines.some(staysBilling) || gpus || working
}

/** What `rejoin` moves: the window, and the servers it can show. */
interface Joined<Server> {
  window: { window: unknown; shown: Shown; blank: boolean }
  /** The selected server, which can change while the tunnel opens. */
  current(): Server | undefined
  /** Opens the tunnel to a server again and answers where it is reached now. */
  open(server: Server): Promise<{ url: string }>
  /** Loads the page of a server, or this machine's with null, in a new window. */
  show(server: Server | null): void
}

/**
 * Joins the window to the kernel started again, on another port than before if it `moved`. A page of this machine's
 * finds it by itself on the same port, unless it was still loading as the kernel ended, and a server's page its server
 * once the tunnel there is back on its own.
 */
export async function rejoin<Server extends { id: string; ssh?: unknown }>(
  moved: boolean,
  { window, current, open, show }: Joined<Server>,
): Promise<void> {
  const before = window.window
  if (!before) return
  const { shown } = window
  if (shown.page === 'local') {
    if (moved || window.blank) show(null)
    return
  }
  // A previous kernel can have saved a new tunnel port and died before the window moved there.
  const server = current()
  if (!server?.ssh || server.id !== shown.serverId) return
  const at = await open(server).catch(() => null)
  const now = current()
  if (window.window === before && now?.id === server.id && at?.url !== shown.origin) show(now)
}

/**
 * Opens the app's first window with `open`, and once more when its page does not load, as the kernel may have ended
 * meanwhile: then it is started again (`ended`). Its connections break a moment before its exit is heard, which `gone`
 * waits for.
 */
export async function openFirst(open: () => Promise<void>, gone: () => Promise<void>, kernel: LocalKernel): Promise<void> {
  try {
    await open()
  } catch {
    await gone()
    await kernel.run()
    await open()
  }
}

type RestartChoice = 'retry' | 'quit'

export interface KernelDeps {
  /** Starts the kernel; resolves once it listens. */
  start(signal: AbortSignal): Promise<void>
  /** Stops the kernel after its last save; resolves once it exited. */
  stop(): Promise<void>
  /** Available bytes, unknown when the system cannot say. */
  available(): Promise<number | undefined>
  /** Offers a manual restart when the kernel ended too often or memory is low. Closes at `signal`. */
  askToRestart(why: string, signal: AbortSignal, low?: number): Promise<RestartChoice>
  /** Saves the server page if needed and quits unless the person stays. */
  quit(signal: AbortSignal): Promise<void>
  /** Aborted once the app is quitting, which starts no kernel. */
  quitting: AbortSignal
  /** Whether the window shows a server now that it reaches without the kernel. */
  onServer(): boolean
  reliance(): Promise<Reliance>
  log(message: string): void
}

// A local start forks the plugin hosts together with the kernel. This is headroom for that burst, not a minimum to run.
const START_ROOM = 768 * 2 ** 20

/** Starts and stops the kernel as the window moves, one step after another, so moves asked for quickly never overlap. */
export class LocalKernel {
  readonly #d: KernelDeps
  #running = true
  #returning = 0
  #attempt = 0
  #untilStop = new AbortController()
  #restarts = new Restarts()
  #steps: Promise<void> = Promise.resolve()

  /** For the kernel started with the app. */
  constructor(deps: KernelDeps) {
    this.#d = deps
  }

  get running(): boolean {
    return this.#running
  }

  /** Starts the kernel unless it runs: the window is about to show it. */
  run(): Promise<void> {
    return this.#step(async (signal) => {
      signal.throwIfAborted()
      if (!this.#running) await this.#start(signal)
    })
  }

  /** Starts the kernel again, which ended by itself for `why`: the window waits for it, and so may what relies on it. */
  ended(why: string): Promise<void> {
    const attempt = this.#attempt
    return this.#step(async (signal) => {
      // A stop or a replacement may have been ahead of this exit in the queue.
      if (!this.#running || signal.aborted || attempt !== this.#attempt) return
      this.#running = false
      await this.#start(signal, why)
    })
  }

  /** Only a measured shortage holds up a restart. Watch it while the person can retry or quit, not during normal use. */
  async #waitForRoom(why: string, signal: AbortSignal): Promise<RestartChoice> {
    const low = await this.#d.available()
    if (signal.aborted || low === undefined || low >= START_ROOM) return 'retry'
    this.#d.log(`waiting to restart: ${low} bytes available; ${why}`)
    const over = new AbortController()
    const waiting = AbortSignal.any([signal, over.signal])
    const ready = Promise.withResolvers<'retry'>()
    waiting.addEventListener('abort', () => ready.resolve('retry'), { once: true })
    const check = () => {
      this.#d.available().then((left) => {
        if (waiting.aborted || left === undefined || left >= START_ROOM) ready.resolve('retry')
        else timer = setTimeout(check, 1000)
      }, ready.reject)
    }
    let timer = setTimeout(check, 1000)
    try {
      return await Promise.race([ready.promise, this.#d.askToRestart(why, waiting, low)])
    } finally {
      clearTimeout(timer)
      over.abort()
    }
  }

  /** Starts the kernel, after it ended for `why` if given, until it runs or the app quits, which fails. */
  async #start(signal: AbortSignal, why = ''): Promise<void> {
    while (!this.#running) {
      if (signal.aborted) throw new Error(why || 'the app is quitting')
      if (why) {
        const automatic = this.#restarts.again(Date.now())
        for (;;) {
          const choice = automatic ? await this.#waitForRoom(why, signal) : await this.#d.askToRestart(why, signal)
          signal.throwIfAborted()
          if (choice === 'retry') break
          // Once quit is chosen, recovering memory must not race the page's save or the confirmation to leave.
          await this.#d.quit(signal)
          signal.throwIfAborted()
        }
        if (!automatic) this.#restarts = new Restarts()
        this.#d.log(`starting the kernel again: ${why}`)
      }
      this.#attempt++
      try {
        await this.#d.start(signal)
      } catch (error) {
        why = inFull(error)
        continue
      }
      signal.throwIfAborted()
      this.#running = true
    }
  }

  /** Stops the kernel whatever relies on it: the app is about to restart into an update. */
  stop(): Promise<void> {
    this.#untilStop.abort()
    this.#untilStop = new AbortController()
    return this.#step(async () => {
      this.#running = false
      await this.#d.stop()
    })
  }

  /** A move back to 本机 may start the kernel and then be cancelled while the server page saves. */
  async returning<T>(move: () => Promise<T>): Promise<T> {
    this.#returning++
    try {
      return await move()
    } finally {
      this.#returning--
      if (this.#canSettle) await this.settle()
    }
  }

  get #canSettle(): boolean {
    return this.#running && this.#returning === 0 && this.#d.onServer()
  }

  /** Stops the kernel if the window shows a server and nothing else relies on it. */
  settle(): Promise<void> {
    return this.#step(async () => {
      if (!this.#canSettle) return
      const relied = await this.#d.reliance().then(
        (reliance) => reliedOn(reliance, Date.now()),
        // Kept running: stopping a kernel that could not say what relies on it might cut off what does.
        (error: unknown) => {
          this.#d.log(`could not tell what relies on the kernel, so it keeps running: ${messageOf(error)}`)
          return true
        },
      )
      // The window may have come back to 本机 while the kernel was asked.
      if (relied || !this.#canSettle) return
      this.#running = false
      await this.#d.stop()
    })
  }

  #step(step: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const signal = AbortSignal.any([this.#d.quitting, this.#untilStop.signal])
    const next = this.#steps.then(() => step(signal))
    // The caller hears a step's failure; the steps after it still run.
    this.#steps = next.catch(() => undefined)
    return next
  }
}
