/**
 * What the first run needs from the machine: the starter plans that fit its GPU, how many models each of the other
 * tools' folders found here holds, the image tools' servers answering on their default addresses, and the free space
 * where downloads go.
 */
import { readdir, statfs } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import type { FoundServer, StarterPlan } from './shared/firstRun'
import { MODEL_FORMATS } from './shared/models'

/** The Diffusers engine every plan runs on: its environment's download, PyTorch with CUDA and diffusers, is about this. */
const DIFFUSERS = { plugin: 'picreation.backend-diffusers', env: 'diffusers', name: 'Diffusers', bytes: 2.6e9 }

/**
 * One plan per tier of video memory, each the best first model that is free to download without signing in and runs
 * well in that much memory. 24 GB and more takes the 16 GB plan, which then needs no offloading. Model sizes are the
 * fp16 (bf16 for FLUX) files of each repository's diffusers folder.
 */
export const STARTER_PLANS: readonly StarterPlan[] = [
  {
    id: 'sd15',
    vramGb: 6,
    engine: DIFFUSERS,
    model: { name: 'Stable Diffusion 1.5', page: 'https://huggingface.co/stable-diffusion-v1-5/stable-diffusion-v1-5', bytes: 2.75e9 },
  },
  {
    id: 'sdxl-turbo',
    vramGb: 8,
    engine: DIFFUSERS,
    model: { name: 'SDXL Turbo', page: 'https://huggingface.co/stabilityai/sdxl-turbo', bytes: 6.94e9 },
  },
  {
    id: 'sdxl',
    vramGb: 12,
    engine: DIFFUSERS,
    model: { name: 'SDXL 1.0', page: 'https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0', bytes: 6.94e9 },
  },
  {
    id: 'flux-schnell',
    vramGb: 16,
    engine: DIFFUSERS,
    model: { name: 'FLUX.1 schnell', page: 'https://huggingface.co/black-forest-labs/FLUX.1-schnell', bytes: 33.7e9 },
  },
]

/**
 * The plans that run in `vramBytes`, the largest first. A card sold as 12 GB reports a little less (12 282 MiB), so
 * the memory is taken to the nearest whole GiB. Unknown memory, as with no NVIDIA GPU, fits none.
 */
export function plansFor(vramBytes: number | undefined): StarterPlan[] {
  if (vramBytes === undefined) return []
  const gb = Math.round(vramBytes / 2 ** 30)
  return STARTER_PLANS.filter((p) => p.vramGb <= gb).sort((a, b) => b.vramGb - a.vramGb)
}

/** An image tool's server: where it answers by default, and the path that lists its models as a JSON array. */
export interface ServerKind {
  tool: string
  backend: string
  url: string
  models: string
}

const DEFAULT_SERVERS: readonly ServerKind[] = [
  { tool: 'ComfyUI', backend: 'comfyui', url: 'http://127.0.0.1:8188', models: '/models/checkpoints' },
  { tool: 'Stable Diffusion WebUI', backend: 'a1111', url: 'http://127.0.0.1:7860', models: '/sdapi/v1/sd-models' },
]

/** A server on this machine answers at once; one that takes longer is busy elsewhere or is not the tool. */
const PROBE_MS = 1500

/** The servers of `kinds` that answer with their list of models. */
export async function findServers(kinds: readonly ServerKind[] = DEFAULT_SERVERS): Promise<FoundServer[]> {
  const found = await Promise.all(
    kinds.map(async ({ tool, backend, url, models }): Promise<FoundServer | null> => {
      // A refused connection or a timeout is the usual answer: no such server runs here.
      const response = await fetch(url + models, { signal: AbortSignal.timeout(PROBE_MS) }).catch(() => null)
      const list: unknown = response?.ok ? await response.json().catch(() => null) : null
      return Array.isArray(list) ? { tool, url, backend, models: list.length } : null
    }),
  )
  return found.filter((s) => s !== null)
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
