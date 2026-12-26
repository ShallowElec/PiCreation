/** Successful requests on this desktop, kept outside projects and never collected on a worker or server. */
import { readFile } from 'node:fs/promises'
import type { GpuDevice } from '@picreation/plugin-api'
import { z } from 'zod'
import type { GpuMonitor } from './gpu/monitor'
import { writeAtomic } from './project'
import { shownWith } from './said'
import { pathIn } from './shared/models'
import { runSampleSchema, type RunSample, type Workload } from './shared/performance'

// A busy engine should not push another's samples out. Bound the number of engines too, as plugins come and go.
const ENGINES = 16
const PER_ENGINE = 32
const saved = z.record(z.string(), z.unknown())
const shown = shownWith(() => [])
// Never shorten a path to a name: that could let two different models or builds compare as one.
const safeLabel = (value: string) => value.length <= 512 && !pathIn(value) && shown(value) === value

interface HistoryDeps {
  file: string
  monitor(): Pick<GpuMonitor, 'devices' | 'track'>
  changed(): void
  warn(message: string): void
}

/** The probes can return a maker alone, or a range of possible capacities. Neither identifies the hardware. */
function single(devices: readonly GpuDevice[]): GpuDevice | undefined {
  const [gpu] = devices
  if (!gpu || devices.length !== 1 || gpu.mostBytes !== undefined || !Number.isSafeInteger(gpu.totalBytes) || gpu.totalBytes <= 0) return
  if (/^(nvidia|amd|intel|apple|unknown|gpu)?$/i.test(gpu.name.trim())) return
  return gpu
}

function sampleOf(value: unknown): RunSample | undefined {
  const read = runSampleSchema.safeParse(value)
  if (!read.success) return
  const { model, name, build, gpu, work, peakBytes, totalBytes } = read.data
  if (!model || !name || !build || !gpu || (peakBytes !== undefined && peakBytes > totalBytes)) return
  if (![model, name, build, gpu, work.tier].every(safeLabel)) return
  return read.data
}

export class RunHistory {
  readonly #deps: HistoryDeps
  /** Least recently used engine first, newest sample first within each. */
  readonly #runs = new Map<string, RunSample[]>()
  #saving = Promise.resolve()
  #queued = false

  constructor(deps: HistoryDeps) {
    this.#deps = deps
  }

  async load(): Promise<void> {
    let groups: Record<string, unknown>
    try {
      groups = saved.parse(JSON.parse(await readFile(this.#deps.file, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.#deps.warn('could not read the local engine timings')
      return
    }
    for (const [backend, group] of Object.entries(groups).slice(-ENGINES)) {
      if (!Array.isArray(group) || !safeLabel(backend)) continue
      const samples = group
        .slice(0, PER_ENGINE)
        .map(sampleOf)
        .filter((s) => s !== undefined)
      if (samples.length) this.#runs.set(backend, samples)
    }
  }

  devices(): readonly Pick<GpuDevice, 'name' | 'totalBytes'>[] {
    return this.#deps.monitor().devices()
  }

  list(backend: string): RunSample[] {
    return this.#runs.get(backend) ?? []
  }

  /** Brackets one request, not its time waiting in the queue or saving the result. Always finish, even on cancellation. */
  begin(backend: string, plugin: string, model: { id: string; name: string }, build: string, work: Workload): (success: boolean) => void {
    const monitor = this.#deps.monitor()
    const device = single(monitor.devices())
    let stop = device && monitor.track(plugin)
    const started = performance.now()
    return (success) => {
      if (!device || !stop) return
      const peakBytes = stop()
      stop = undefined
      if (!success) return
      const seconds = (performance.now() - started) / 1000
      if (!safeLabel(backend)) return
      const now = single(monitor.devices())
      if (!now || now.name !== device.name || now.totalBytes !== device.totalBytes || now.uuid !== device.uuid) return
      const sample = sampleOf({
        at: Date.now(),
        model: model.id,
        name: model.name,
        build,
        gpu: device.name,
        totalBytes: device.totalBytes,
        work,
        seconds,
        ...(peakBytes ? { peakBytes } : {}),
      })
      if (!sample) return
      const recent = [sample, ...this.list(backend)]
      if (recent.length > PER_ENGINE) recent.pop()
      this.#runs.delete(backend)
      this.#runs.set(backend, recent)
      if (this.#runs.size > ENGINES) this.#runs.delete(this.#runs.keys().next().value!)
      this.#save()
      // Failing to notify a page must not turn a completed generation into a failed one.
      try {
        this.#deps.changed()
      } catch {
        this.#deps.warn('could not show the local engine timings')
      }
    }
  }

  /** The queued write takes the newest snapshot, including any requests that ended before it started. */
  #save(): void {
    if (this.#queued) return
    this.#queued = true
    this.#saving = this.#saving
      .then(() => {
        this.#queued = false
        return writeAtomic(this.#deps.file, JSON.stringify(Object.fromEntries(this.#runs)), 0o600)
      })
      .catch(() => this.#deps.warn('could not save the local engine timings'))
  }

  saved(): Promise<void> {
    return this.#saving
  }
}
