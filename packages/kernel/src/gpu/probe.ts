/**
 * The kernel's one look at the machine's GPUs: which there are, their driver, compute capability and memory, and which
 * programs hold memory on them. The CUDA libraries' check asks here, and plugins can through `context.gpu`, so each
 * tells a hung driver apart from a missing one the same way.
 */
import { totalmem } from 'node:os'
import type { GpuDevice } from '@picreation/plugin-api'
import type { Machine } from '../runtimes'
import { inUseOf, probeCards, type Card } from './cards'

/** A program holding GPU memory, as nvidia-smi attributes it. */
export interface GpuProcess {
  pid: number
  /** The program alone, without its folder or arguments. */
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

/**
 * NVIDIA's GPUs, or Apple's: [] without one, the tool or a driver; rejects in words for the user when nvidia-smi does
 * not answer in time.
 */
async function probeGpus(m: Machine): Promise<GpuDevice[]> {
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

/**
 * A program's name, from what the driver says started it: the path of its executable on Windows, its whole command line
 * on Linux. The folder and the arguments go before the name leaves the kernel: a browser's arguments run past a
 * thousand characters, tell the user nothing and may be private.
 */
function programName(started: string): string {
  const text = started.trim()
  // A Windows path may hold spaces, so it ends at its extension rather than at the first space.
  const executable = /^.*?\.exe\b/i.exec(text)?.[0] ?? text.split(/\s/, 1)[0] ?? text
  return executable.split(/[\\/]/).pop() || executable
}

/** The programs holding memory on NVIDIA GPUs; [] without any, the tool or a driver. */
export async function probeProcesses(m: Machine): Promise<GpuProcess[]> {
  if (m.platform === 'darwin') return []
  const found = await rows(m, '--query-compute-apps=pid,process_name,used_memory,gpu_uuid')
  return (found ?? []).map(([pid, ...fields]) => {
    // nvidia-smi does not quote its fields, and a command line may hold commas: the name is all between the pid and the
    // last two fields.
    const [used, device] = fields.splice(-2)
    const held = bytes(used)
    return {
      pid: Number(pid),
      name: programName(fields.join(',')),
      ...(device ? { device } : {}),
      ...(held !== undefined ? { bytes: held } : {}),
    }
  })
}

/** `device` with `usedBytes` in use, or without a figure where its driver gives none. */
function using<D extends { usedBytes?: number }>({ usedBytes: _, ...device }: D, usedBytes: number | undefined) {
  return usedBytes === undefined ? device : { ...device, usedBytes }
}

/**
 * The machine's GPUs, NVIDIA's before other cards: what rarely changes (names, driver, compute capability, total memory)
 * is asked once, until `forget`, the memory in use at every call. A probe that timed out is asked again next time.
 */
export class Gpu {
  readonly #m: Machine
  #known: Promise<[GpuDevice[], Card[]]> | undefined

  constructor(m: Machine) {
    this.#m = m
  }

  /** Asks the driver everything again next time, as after the user updated it. */
  forget(): void {
    this.#known = undefined
  }

  async devices(): Promise<GpuDevice[]> {
    const known = this.#known
    let [gpus, cards] = await (known ?? this.#probe())
    if (known) {
      if (gpus.some((d) => d.vendor === 'nvidia')) {
        const now = new Map((await rows(this.#m, '--query-gpu=index,memory.used'))?.map(([index, used]) => [Number(index), bytes(used)]))
        gpus = gpus.map((d) => using(d, now.get(d.index)))
      }
      cards = await Promise.all(cards.map(async (c) => using(c, await inUseOf(this.#m, c))))
    }
    return [...gpus, ...cards.map(({ used: _, ...card }, i): GpuDevice => ({ index: gpus.length + i, vendor: 'other', ...card }))]
  }

  #probe(): Promise<[GpuDevice[], Card[]]> {
    const probe = Promise.all([probeGpus(this.#m), probeCards(this.#m)])
    this.#known = probe
    probe.catch(() => {
      if (this.#known === probe) this.#known = undefined
    })
    return probe
  }
}
