/**
 * The kernel's one look at the machine's GPUs: which there are, their driver, compute capability and memory, and which
 * programs hold memory on them. The runtimes and every plugin ask here (plugins through `context.gpu`), so the driver
 * is asked in one place and a hung driver is told apart from a missing one the same way everywhere.
 */
import { totalmem } from 'node:os'
import type { GpuDevice } from '@picreation/plugin-api'
import type { Machine } from '../runtimes'

/** A program holding GPU memory, as nvidia-smi attributes it. */
export interface GpuProcess {
  pid: number
  name: string
  /** The device's uuid. */
  device?: string
  /** Undefined where the driver does not attribute memory per process, as under Windows WDDM. */
  bytes?: number
}

const TIMEOUT_MS = 6_000
const SILENT = 'nvidia-smi 6 秒内没有回答，无法确认显卡，请稍后重试'
const GPU_FIELDS = 'index,uuid,name,compute_cap,driver_version,memory.total,memory.used'

/**
 * nvidia-smi's rows for `query`, each field trimmed and a bracketed one such as `[N/A]` undefined. Null when the tool
 * is missing, there is no driver, or it refuses the query; rejects when it does not answer in time.
 */
async function rows(m: Machine, query: string): Promise<(string | undefined)[][] | null> {
  const out = await m.run('nvidia-smi', [query, '--format=csv,noheader,nounits'], { timeout: TIMEOUT_MS, timedOut: SILENT })
  return (
    out
      ?.split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => line.split(',').map((f) => (/^\[.*\]$/.test(f.trim()) ? undefined : f.trim()))) ?? null
  )
}

const bytes = (mib: string | undefined) => (mib === undefined || Number.isNaN(Number(mib)) ? undefined : Number(mib) * 2 ** 20)

/** [] without a GPU, the tool or a driver; rejects in words for the user when nvidia-smi does not answer in time. */
export async function probeGpus(m: Machine): Promise<GpuDevice[]> {
  if (m.platform === 'darwin') {
    // Apple's GPU shares the system's memory; the chip's name is the GPU's name.
    const name = (await m.run('sysctl', ['-n', 'machdep.cpu.brand_string']))?.trim() || 'Apple'
    return [{ index: 0, name, vendor: 'apple', totalBytes: totalmem(), unified: true }]
  }
  // A driver older than the compute_cap field refuses the whole query, and is still worth naming as too old.
  const found =
    (await rows(m, `--query-gpu=${GPU_FIELDS}`)) ??
    (await rows(m, `--query-gpu=${GPU_FIELDS.replace('compute_cap,', '')}`))?.map(([index, uuid, name, ...rest]) => [
      index,
      uuid,
      name,
      undefined,
      ...rest,
    ])
  return (found ?? []).map(([index, uuid, name, cap, driver, total, used]) => {
    const totalBytes = bytes(total)
    const usedBytes = bytes(used)
    return {
      index: Number(index),
      ...(uuid ? { uuid } : {}),
      name: name ?? 'NVIDIA',
      vendor: 'nvidia' as const,
      ...(driver ? { driver } : {}),
      ...(cap ? { computeCapability: cap } : {}),
      // A GPU that reports no memory of its own, such as the GB10 of a DGX Spark, uses the system's.
      ...(totalBytes === undefined ? { totalBytes: totalmem(), unified: true } : { totalBytes }),
      ...(usedBytes !== undefined ? { usedBytes } : {}),
    }
  })
}

/** The programs holding memory on NVIDIA GPUs; [] without any, the tool or a driver. */
export async function probeProcesses(m: Machine): Promise<GpuProcess[]> {
  if (m.platform === 'darwin') return []
  const found = await rows(m, '--query-compute-apps=pid,process_name,used_memory,gpu_uuid')
  return (found ?? []).map(([pid, name, used, device]) => {
    const held = bytes(used)
    return { pid: Number(pid), name: name ?? '', ...(device ? { device } : {}), ...(held !== undefined ? { bytes: held } : {}) }
  })
}

/**
 * The machine's GPUs: what rarely changes (names, driver, compute capability, total memory) is asked once, until
 * `forget`, the memory in use at every call. A probe that timed out is asked again next time.
 */
export class Gpu {
  readonly #m: Machine
  #known: Promise<GpuDevice[]> | undefined

  constructor(m: Machine) {
    this.#m = m
  }

  /** Asks the driver everything again next time, as after the user updated it. */
  forget(): void {
    this.#known = undefined
  }

  async devices(): Promise<GpuDevice[]> {
    if (!this.#known) {
      const probe = probeGpus(this.#m)
      this.#known = probe
      probe.catch(() => {
        if (this.#known === probe) this.#known = undefined
      })
      return probe
    }
    const known = await this.#known
    if (!known.some((d) => d.vendor === 'nvidia')) return known
    const now = new Map((await rows(this.#m, '--query-gpu=index,memory.used'))?.map(([index, used]) => [Number(index), bytes(used)]))
    return known.map(({ usedBytes: _, ...device }) => {
      const usedBytes = device.vendor === 'nvidia' ? now.get(device.index) : undefined
      return usedBytes === undefined ? device : { ...device, usedBytes }
    })
  }
}
