import { randomUUID } from 'node:crypto'
import type { ColabHeld, ColabPlan, ColabSession, ColabVm, ColabWait } from '../shared/calls/colab'
import { worded } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { acquireGpu } from './allocation'
import type { ColabCli } from './cli'

const IDLE_MS = 10 * 60_000
const MAX_MS = 60 * 60_000

/** A single in-memory binding. Only the CLI's release records, never permission to allocate, survive a restart. */
export class ColabRuntime {
  readonly #cli: ColabCli
  readonly #changed: () => void
  readonly #check: () => void
  readonly #cancelTask: () => Promise<void>
  #reservation?: { id: string; controller: AbortController; done: Promise<void> }
  #binding?: { vm: ColabVm; account: string }
  #timer?: NodeJS.Timeout
  #releasing?: { id: string; done: Promise<void> }
  #waiting?: ColabWait
  failure?: string

  constructor(cli: ColabCli, changed: () => void, check: () => void, cancelTask: () => Promise<void>) {
    this.#cli = cli
    this.#changed = changed
    this.#check = check
    this.#cancelTask = cancelTask
  }

  get binding() {
    return this.#binding
  }

  get waiting() {
    return this.#waiting
  }

  get busy() {
    return !!this.#reservation || !!this.#releasing || this.#cli.held().some((h) => h.id !== this.#binding?.vm.id || h.releasing)
  }

  /** A future allocation also needs the desktop quit guard, but a borrowed session must never be offered for shutdown. */
  held(active?: { id: string; preparing: boolean }): ColabHeld[] {
    const held = this.#cli.held()
    const vm = this.#binding?.vm
    // Account checks can outlive a move to a server. Expose the cancellation handle before the first await.
    const waiting = this.#waiting?.id ?? this.#reservation?.id ?? (active?.preparing ? active.id : undefined)
    if (waiting && !held.some((gpu) => gpu.id === waiting)) held.push({ id: waiting, waiting: true })
    return held.map((gpu) => {
      if (this.#releasing?.id === gpu.id) return { ...gpu, releasing: true, reserved: true }
      if (gpu.releasing) return gpu
      if (vm?.owned && vm.id === gpu.id) return { ...gpu, reserved: true, ...(active && { running: true }) }
      return waiting === gpu.id ? { ...gpu, waiting: true } : gpu
    })
  }

  show(waiting?: ColabWait) {
    this.#waiting = waiting
    this.#changed()
  }

  borrow(session: ColabSession, account: string) {
    if (session.busy) throw new KernelError('conflict', '这台虚拟机正在运行，请稍后重试')
    const { id, name, gpu } = session
    this.#binding = { account, vm: { id, name, gpu, owned: false } }
    this.failure = undefined
    this.#changed()
  }

  detach() {
    if (this.#binding?.vm.owned) throw new KernelError('conflict', '请先释放预约的 GPU')
    this.#binding = undefined
    this.#changed()
  }

  async reserve(plan: ColabPlan, authorize: (signal: AbortSignal) => Promise<string>) {
    const id = randomUUID()
    const controller = new AbortController()
    const { signal } = controller
    this.failure = undefined
    const authorized = authorize(signal)
    const done = authorized
      .then(async (account) => {
        signal.throwIfAborted()
        const since = await acquireGpu(
          id,
          'reserve',
          plan,
          signal,
          (state) => this.show(state),
          (check) => {
            const allowed = () => {
              check()
              this.#check()
            }
            allowed()
            return this.#cli.reserve(id, plan.gpu, account, signal, allowed)
          },
        )
        if (signal.aborted) return
        const { gpu } = plan
        this.#binding = { account, vm: { id, gpu, name: 'PiCreation', owned: true, expiresAt: since + MAX_MS } }
        this.using(false, since)
      })
      .catch((error: unknown) => {
        if (!signal.aborted) this.failure = worded(error).message
      })
      .finally(() => {
        this.#reservation = undefined
        this.#changed()
      })
    this.#reservation = { id, controller, done }
    this.#changed()
    await authorized
  }

  /** A task suspends the idle clock, never the hard limit. */
  using(running: boolean, since = Date.now()) {
    const binding = this.#binding
    if (!binding?.vm.owned || this.#releasing) return
    const { vm } = binding
    const idleAt = running ? undefined : Math.min(since + IDLE_MS, vm.expiresAt!)
    binding.vm = { ...vm, idleAt }
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => void this.stop(), (idleAt ?? vm.expiresAt!) - Date.now()).unref()
    this.#changed()
  }

  /** Join an in-flight stop. The consumer must finish its last CLI call before we stop the VM. */
  async release(id: string): Promise<void> {
    if (this.#releasing?.id === id) return this.#releasing.done
    const reservation = this.#reservation
    if (reservation?.id === id) {
      reservation.controller.abort()
      await reservation.done
      if (!this.#cli.held().some((gpu) => gpu.id === id)) return
    }
    const vm = this.#binding?.vm
    if (vm?.id === id && !vm.owned) throw new KernelError('refused', '外部虚拟机只能解绑')
    const release = async () => {
      const released = await this.#cli.release(id)
      if (released.phase !== 'released') throw new KernelError('unavailable', released.releaseError)
    }
    if (vm?.id !== id) return release()
    clearTimeout(this.#timer)
    this.#binding = undefined
    const done = this.#cancelTask()
      .then(release)
      .finally(() => {
        this.#releasing = undefined
        this.#changed()
      })
    this.#releasing = { id, done }
    this.#changed()
    return done
  }

  /** Timers and preference changes have no calling page. The CLI also keeps failed releases for manual recovery. */
  stop() {
    const id = this.#reservation?.id ?? this.#binding?.vm.id ?? this.#releasing?.id
    if (!id) return
    if (this.#binding && !this.#binding.vm.owned) return this.detach()
    return this.release(id).catch((error: unknown) => {
      this.failure = worded(error).message
      this.#changed()
    })
  }
}
