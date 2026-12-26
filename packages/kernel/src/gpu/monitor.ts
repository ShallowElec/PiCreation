/**
 * Who holds the GPU's memory: the kernel looks every 2 s while a runtime has its turn and every 15 s otherwise, and tells
 * the pages only when what they show moved, so settings stays current without a stream of identical states.
 */
import type { GpuDevice } from '@picreation/plugin-api'
import type { GpuState } from '../shared/api'
import { realTimers, type Measure, type Timers } from './arbiter'
import type { GpuProcess } from './probe'

export const BUSY_POLL_MS = 2_000
export const IDLE_POLL_MS = 15_000
/** Smaller moves are noise of the allocator, not news for the user. */
const MOVED_BYTES = 64 * 2 ** 20
const HIGH_PRESSURE = 0.9

export interface MonitorDeps {
  devices(): Promise<GpuDevice[]>
  processes(): Promise<GpuProcess[]>
  /** The plugin each program the kernel runs for plugins belongs to, by process id. */
  owners(): ReadonlyMap<number, string>
  /** The arbiter's holders: what each says it holds, and whether it has its turn. */
  holders(): { plugin: string; reported: number; busy: boolean }[]
  /** Whether a runtime has its turn, which makes the looks more frequent. */
  busy(): boolean
  /** The plugin's name, for the user. */
  name(plugin: string): string
  emit(state: GpuState): void
  warn(message: string): void
  timers?: Timers
}

const sum = (values: Iterable<number>) => [...values].reduce((a, b) => a + b, 0)

/** Whether the page would show `b` otherwise than `a`: someone came or went, or a figure moved by more than 64 MiB. */
function moved(a: GpuState, b: GpuState): boolean {
  const shape = (s: GpuState) =>
    JSON.stringify([
      s.pressure,
      s.devices.map((d) => [d.index, d.name, d.totalBytes, d.usedBytes === undefined]),
      s.holders.map((h) => [h.plugin, h.name, h.busy]),
      s.others.map((o) => [o.pid, o.name, o.bytes === undefined]),
    ])
  if (shape(a) !== shape(b)) return true
  const figures = (s: GpuState) => [
    ...s.devices.map((d) => d.usedBytes ?? 0),
    ...s.holders.map((h) => h.bytes),
    ...s.others.map((o) => o.bytes ?? 0),
  ]
  const before = figures(a)
  return figures(b).some((value, i) => Math.abs(value - before[i]!) > MOVED_BYTES)
}

export class GpuMonitor {
  readonly #deps: MonitorDeps
  readonly #timers: Timers
  #devices: GpuDevice[] = []
  #processes: GpuProcess[] = []
  /** A plugin's processes cannot be attributed to one request while two of its requests overlap. */
  readonly #peaks = new Map<string, { active: number; bytes: number | undefined }>()
  #sent: GpuState | undefined
  #timer: unknown
  /** The wait of the look scheduled, so a turn that starts brings it forward. */
  #interval: number | undefined
  #failing = false
  #closed = false

  constructor(deps: MonitorDeps) {
    this.#deps = deps
    this.#timers = deps.timers ?? realTimers
  }

  /** Looks now and keeps looking until `close`. */
  start(): void {
    void this.measure()
  }

  close(): void {
    this.#closed = true
    this.#timers.clearTimeout(this.#timer)
  }

  /** Looks at the GPU now, tells the pages when what they show moved, and says what is free on device 0 and who holds what. */
  async measure(): Promise<Measure> {
    // A look already under way when a request starts may belong to the preceding request.
    const watching = this.#peaks.size ? [...this.#peaks] : undefined
    try {
      const devices = await this.#deps.devices()
      // Only nvidia-smi attributes memory to processes; without an NVIDIA GPU there is nobody to ask.
      this.#processes = devices.some((d) => d.vendor === 'nvidia') ? await this.#deps.processes() : []
      this.#devices = devices
      this.#failing = false
    } catch (error) {
      // Once per spell: a driver that hangs would otherwise fill the log every few seconds.
      if (!this.#failing) this.#deps.warn(`could not look at the GPU: ${error instanceof Error ? error.message : String(error)}`)
      this.#failing = true
      this.#devices = []
      this.#processes = []
    }
    this.#schedule()
    this.changed()
    const device = this.#devices[0]
    const free = device?.usedBytes === undefined ? undefined : device.totalBytes - device.usedBytes
    const held = this.#held()
    if (
      watching &&
      device &&
      this.#devices.length === 1 &&
      !this.#processes.some((p) => device.uuid && p.device && p.device !== device.uuid)
    ) {
      for (const [plugin, peak] of watching) {
        const bytes = held.get(plugin)
        if (peak.bytes !== undefined && bytes !== undefined && bytes > peak.bytes && bytes <= device.totalBytes) peak.bytes = bytes
      }
    }
    return { ...(free !== undefined ? { free } : {}), held }
  }

  /** Stops counting when called, returning only what the driver attributed to this plugin during the request. */
  track(plugin: string): () => number | undefined {
    const peak = this.#peaks.get(plugin) ?? { active: 0, bytes: 0 }
    if (peak.active > 0) peak.bytes = undefined
    peak.active++
    this.#peaks.set(plugin, peak)
    return () => {
      if (--peak.active === 0) this.#peaks.delete(plugin)
      return peak.bytes || undefined
    }
  }

  /** The holders or a turn changed: tells the pages if that shows, and looks more often while a turn is held. */
  changed(): void {
    if (this.#deps.busy() && this.#interval !== BUSY_POLL_MS) this.#schedule()
    const state = this.state()
    if (this.#sent && !moved(this.#sent, state)) return
    this.#sent = state
    this.#deps.emit(state)
  }

  /** The devices of the last look as the probe reports them, with their vendor and whether their memory is the system's. */
  devices(): readonly GpuDevice[] {
    return this.#devices
  }

  /** As the last look found it, with the holders as they are now. */
  state(): GpuState {
    const held = this.#held()
    const own = new Map(this.#deps.holders().map((h) => [h.plugin, h]))
    const plugins = new Set([...own.keys(), ...[...held].filter(([, bytes]) => bytes > 0).map(([plugin]) => plugin)])
    const owners = this.#deps.owners()
    return {
      devices: this.#devices.map(({ index, name, totalBytes, usedBytes }) => ({
        index,
        name,
        totalBytes,
        ...(usedBytes !== undefined ? { usedBytes } : {}),
      })),
      holders: [...plugins].sort().map((plugin) => ({
        plugin,
        name: this.#deps.name(plugin),
        // Under Windows WDDM the driver attributes nothing, and the runtime's own word is all there is.
        bytes: Math.max(held.get(plugin) ?? 0, own.get(plugin)?.reported ?? 0),
        busy: own.get(plugin)?.busy ?? false,
      })),
      others: this.#processes
        .filter((p) => !owners.has(p.pid))
        .sort((a, b) => a.pid - b.pid)
        .map(({ pid, name, bytes }) => ({ pid, name, ...(bytes !== undefined ? { bytes } : {}) })),
      pressure: this.#devices.some((d) => d.usedBytes !== undefined && d.usedBytes / d.totalBytes > HIGH_PRESSURE) ? 'high' : 'ok',
    }
  }

  /** The bytes each plugin's programs hold by the last look. */
  #held(): Map<string, number> {
    const owners = this.#deps.owners()
    const held = new Map<string, number[]>()
    for (const { pid, bytes } of this.#processes) {
      const plugin = owners.get(pid)
      if (plugin !== undefined && bytes !== undefined) held.set(plugin, [...(held.get(plugin) ?? []), bytes])
    }
    return new Map([...held].map(([plugin, list]) => [plugin, sum(list)]))
  }

  #schedule(): void {
    this.#timers.clearTimeout(this.#timer)
    if (this.#closed) return
    this.#interval = this.#deps.busy() ? BUSY_POLL_MS : IDLE_POLL_MS
    this.#timer = this.#timers.setTimeout(() => void this.measure(), this.#interval)
  }
}
