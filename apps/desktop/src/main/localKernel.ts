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
interface Joined<Server extends { url: string; ssh?: unknown }> {
  window: { window: unknown; shown: Shown; blank: boolean }
  /** The server the window is on, if any. */
  current: Server | undefined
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
export async function rejoin<Server extends { url: string; ssh?: unknown }>(
  moved: boolean,
  { window, current, open, show }: Joined<Server>,
): Promise<void> {
  if (!window.window) return
  const { page, origin } = window.shown
  if (page === 'local') {
    if (moved || window.blank) show(null)
  } else if (current?.ssh && current.url === origin) {
    const at = await open(current).catch(() => null)
    if (at?.url !== origin) show(current)
  }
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

export interface KernelDeps {
  /** Starts the kernel; resolves once it listens. */
  start(): Promise<void>
  /** Stops the kernel after its last save; resolves once it exited. */
  stop(): Promise<void>
  /** Says that the kernel ended too often, last for `why`, and waits until the person has it started again or quits. */
  gaveUp(why: string): Promise<void>
  /** Whether the app is quitting, which starts no kernel. */
  quitting(): boolean
  /** Whether the window shows a server now that it reaches without the kernel. */
  onServer(): boolean
  reliance(): Promise<Reliance>
  log(message: string): void
}

/** Starts and stops the kernel as the window moves, one step after another, so moves asked for quickly never overlap. */
export class LocalKernel {
  readonly #d: KernelDeps
  #running = true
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
    return this.#step(async () => {
      if (!this.#running) await this.#start()
    })
  }

  /** Starts the kernel again, which ended by itself for `why`: the window waits for it, and so may what relies on it. */
  ended(why: string): Promise<void> {
    return this.#step(async () => {
      // Stopped meanwhile, it was no longer needed.
      if (!this.#running) return
      this.#running = false
      await this.#start(why)
    })
  }

  /** Starts the kernel, after it ended for `why` if given, until it runs or the app quits, which fails. */
  async #start(why = ''): Promise<void> {
    while (!this.#running) {
      if (why && !this.#d.quitting() && !this.#restarts.again(Date.now())) {
        await this.#d.gaveUp(why)
        this.#restarts = new Restarts()
      }
      if (this.#d.quitting()) throw new Error(why || 'the app is quitting')
      if (why) this.#d.log(`starting the kernel again: ${why}`)
      try {
        await this.#d.start()
        this.#running = true
      } catch (error) {
        why = inFull(error)
      }
    }
  }

  /** Stops the kernel whatever relies on it: the app is about to restart into an update. */
  stop(): Promise<void> {
    return this.#step(async () => {
      this.#running = false
      await this.#d.stop()
    })
  }

  /** Stops the kernel if the window shows a server and nothing else relies on it. */
  settle(): Promise<void> {
    return this.#step(async () => {
      if (!this.#running || !this.#d.onServer()) return
      const relied = await this.#d.reliance().then(
        (reliance) => reliedOn(reliance, Date.now()),
        // Kept running: stopping a kernel that could not say what relies on it might cut off what does.
        (error: unknown) => {
          this.#d.log(`could not tell what relies on the kernel, so it keeps running: ${messageOf(error)}`)
          return true
        },
      )
      // The window may have come back to 本机 while the kernel was asked.
      if (relied || !this.#d.onServer()) return
      this.#running = false
      await this.#d.stop()
    })
  }

  #step(step: () => Promise<void>): Promise<void> {
    const next = this.#steps.then(step)
    // The caller hears a step's failure; the steps after it still run.
    this.#steps = next.catch(() => undefined)
    return next
  }
}
