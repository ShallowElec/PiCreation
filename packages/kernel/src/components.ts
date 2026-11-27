/**
 * The runtimes plugins share, kept by the app: each is looked for on the machine first and downloaded only when it is
 * missing, once for every plugin, under userData/components. A plugin asks with `need`, which waits for a download
 * when there must be one; the settings show where each one stands and let the user install, update or remove it.
 */
import { rm } from 'node:fs/promises'
import type { ComponentId } from '@picreation/plugin-api'
import type { ComponentInfo } from './shared/api'
import type { Progress } from './net/service'
import { Gpu } from './gpu/probe'
import { newer, runtimes, thisMachine, type Found, type Machine, type Runtime, type RuntimeNet } from './runtimes'

interface Status {
  system: Found | null
  ours: Found | null
  latest?: { version: string; size: number }
  job?: { done: Promise<void>; abort: AbortController; fraction: number; bytesPerSecond?: number; etaSeconds?: number }
  problem?: string
  /** Why it cannot be used on this machine at all, e.g. the NVIDIA driver is missing or too old. */
  unusable?: { reason: string; link?: string } | null
}

export class Components {
  readonly #runtimes: Runtime[]
  readonly #gpu: Pick<Gpu, 'forget'>
  readonly #status = new Map<ComponentId, Status>()
  readonly #changed: (list: ComponentInfo[]) => void
  /** The last look on the machine; `need` waits for it so it never downloads what is there. */
  #detected: Promise<void> | null = null

  constructor(
    root: string,
    net: RuntimeNet,
    changed: (list: ComponentInfo[]) => void,
    machine: Machine = thisMachine,
    gpu: Pick<Gpu, 'devices' | 'forget'> = new Gpu(machine),
  ) {
    this.#gpu = gpu
    this.#runtimes = runtimes(machine, root, net, gpu)
    this.#changed = changed
    for (const r of this.#runtimes) this.#status.set(r.id, { system: null, ours: null })
  }

  list(): ComponentInfo[] {
    return this.#runtimes.map((r) => {
      const s = this.#status.get(r.id)!
      const found = s.ours ?? s.system
      const base = {
        id: r.id,
        name: r.name,
        purpose: r.purpose,
        ...(found ? { path: found.path, ...(found.version ? { version: found.version } : {}) } : {}),
        ...(s.latest && !s.ours ? { size: s.latest.size } : {}),
        ...(s.problem ? { problem: s.problem } : {}),
      }
      if (s.job) {
        const { fraction, bytesPerSecond, etaSeconds } = s.job
        return {
          ...base,
          state: 'downloading',
          progress: { fraction, ...(bytesPerSecond ? { bytesPerSecond } : {}), ...(etaSeconds ? { etaSeconds } : {}) },
        }
      }
      if (s.ours) {
        const update = s.latest && s.ours.version && newer(s.latest.version, s.ours.version)
        return { ...base, state: update ? 'update' : 'installed', ...(update ? { latest: s.latest!.version, size: s.latest!.size } : {}) }
      }
      if (s.unusable && !s.system)
        return { ...base, state: 'unavailable', problem: s.unusable.reason, ...(s.unusable.link ? { link: s.unusable.link } : {}) }
      return { ...base, state: s.system ? 'system' : s.problem ? 'failed' : 'missing' }
    })
  }

  #emit(): void {
    this.#changed(this.list())
  }

  /** Looks on the machine and in the app's own folder again, asking the GPU driver again too. */
  detect(): Promise<void> {
    this.#gpu.forget()
    this.#detected = Promise.all(
      this.#runtimes.map(async (r) => {
        const s = this.#status.get(r.id)!
        ;[s.ours, s.system, s.unusable] = await Promise.all([r.ours(), r.system(), r.unusable?.() ?? null])
      }),
    ).then(() => this.#emit())
    return this.#detected
  }

  /** Asks what the newest versions are, which marks older downloads as `update`; a source that cannot be reached is skipped. */
  async check(): Promise<void> {
    await Promise.all(
      this.#runtimes.map(async (r) => {
        const latest = await r.latest?.().catch(() => null)
        if (latest) this.#status.get(r.id)!.latest = latest
      }),
    )
    this.#emit()
  }

  /** The runtime's path: found on the machine, downloaded earlier, or downloaded now. */
  async need(id: ComponentId): Promise<string> {
    return (await this.found(id)).path
  }

  /**
   * What `need` gives, with its version. When `fits` refuses both the app's download and the one found on the machine,
   * e.g. a Python of another version than a lock is made for, the app's own is downloaded and given instead.
   */
  async found(id: ComponentId, fits: (found: Found) => boolean = () => true): Promise<Found> {
    const s = this.#statusOf(id)
    await (this.#detected ?? this.detect())
    // The app's download is given even when it does not fit: downloading it again would give the same.
    const found = [s.ours, s.system].find((f) => f && fits(f)) ?? s.ours
    if (found && !s.job) return found
    if (s.unusable) throw new Error(s.unusable.reason)
    await this.install(id)
    if (!s.ours) throw new Error(s.problem ?? `${id} 没有装好`)
    return s.ours
  }

  /** Downloads it (again, for an update); resolves when done, and says why it failed in the state as well. */
  install(id: ComponentId): Promise<void> {
    const s = this.#statusOf(id)
    if (s.job) return s.job.done
    const runtime = this.#runtimes.find((r) => r.id === id)!
    const abort = new AbortController()
    let shown = 0
    const job: NonNullable<Status['job']> = { abort, fraction: 0, done: Promise.resolve() }
    const progress = ({ bytes, total, bytesPerSecond, etaSeconds }: Progress) => {
      job.fraction = total ? bytes / total : 0
      job.bytesPerSecond = bytesPerSecond
      job.etaSeconds = etaSeconds
      const now = Date.now()
      // The page needs a download's progress a few times a second, not once per network packet.
      if (now - shown >= 250) {
        shown = now
        this.#emit()
      }
    }
    job.done = runtime
      .install({ signal: abort.signal, progress, need: (other) => this.need(other) })
      .then(async () => {
        delete s.problem
        s.ours = await runtime.ours()
      })
      .catch((error: unknown) => {
        s.problem = error instanceof Error ? error.message : String(error)
        console.warn(`[components] ${id} did not install: ${s.problem}`)
      })
      .finally(() => {
        delete s.job
        this.#emit()
      })
    s.job = job
    delete s.problem
    this.#emit()
    return job.done
  }

  /** Deletes what the app downloaded; a runtime found on the machine is never touched. */
  async remove(id: ComponentId): Promise<void> {
    const s = this.#statusOf(id)
    s.job?.abort.abort()
    await s.job?.done
    await rm(this.#runtimes.find((r) => r.id === id)!.dir, { recursive: true, force: true })
    s.ours = null
    this.#emit()
  }

  #statusOf(id: ComponentId): Status {
    const s = this.#status.get(id)
    if (!s) throw new Error(`没有叫 ${id} 的组件`)
    return s
  }
}
