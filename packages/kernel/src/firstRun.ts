/**
 * What the first run needs from the machine: the GPU the plugins' starter plans are fitted to and which of them fit,
 * how many models each of the other tools' folders found here holds, and the free space where downloads go.
 */
import { readdir, statfs } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import type { GpuDevice } from '@picreation/plugin-api'
import { MODEL_FORMATS } from './shared/models'

/**
 * The GPU starter plans run on: the NVIDIA one with the most memory of its own. The plans' engines run PyTorch on
 * CUDA (`gpu/torch.ts`), so an Apple chip, and an NVIDIA device whose figure is the system's memory, run none.
 */
export function cudaDevice(devices: readonly GpuDevice[]): GpuDevice | undefined {
  return devices.filter((d) => d.vendor === 'nvidia' && !d.unified).sort((a, b) => b.totalBytes - a.totalBytes)[0]
}

/**
 * The share of the memory installed that the system reports at least. Linux's MemTotal leaves out what the firmware
 * and the kernel keep (32 GB installed reports 31.1 GiB), and integrated graphics may keep a gigabyte or two more.
 */
const RAM_REPORTED = 0.9

/**
 * Whether a plan fits `vramBytes` of video memory and `ramBytes` of system memory. A card sold as 12 GB reports a
 * little less (12 282 MiB), so video memory is taken to the nearest whole GiB.
 */
export function fits(plan: { vramGb: number; ramGb?: number }, vramBytes: number, ramBytes: number): boolean {
  return plan.vramGb <= Math.round(vramBytes / 2 ** 30) && (plan.ramGb ?? 0) * 2 ** 30 * RAM_REPORTED <= ramBytes
}

/** Deep enough for ComfyUI's models/<kind>/<subfolder> and the Hugging Face cache's models--x/snapshots/<sha>/<part>. */
const COUNT_DEPTH = 6

/**
 * How many models `dir` holds: each model file, and each diffusers folder once. Files may be links, as in the
 * Hugging Face cache, where every file is a link into its blobs.
 */
export async function countModels(dir: string, depth = 0): Promise<number> {
  // A folder that went away or cannot be read holds nothing the app could use.
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  if (entries.some((e) => e.name === 'model_index.json')) return 1
  let count = 0
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (entry.isDirectory() && depth < COUNT_DEPTH) count += await countModels(join(dir, entry.name), depth + 1)
    else if ((entry.isFile() || entry.isSymbolicLink()) && MODEL_FORMATS[extname(entry.name).toLowerCase()]) count++
  }
  return count
}

/** The free and total bytes of the disk `path` is on; a folder not made yet is on its nearest parent's. */
export async function diskOf(path: string): Promise<{ freeBytes: number; totalBytes: number }> {
  for (let at = path; ; at = dirname(at)) {
    const stats = await statfs(at).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' || dirname(at) === at) throw error
      return null
    })
    if (stats) return { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize }
  }
}
