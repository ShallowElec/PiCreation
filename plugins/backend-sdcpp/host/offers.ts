/**
 * The models this plugin recommends downloading into the app's model library, beside its engine builds. sd.cpp runs
 * them on the CPU too, so a machine with no GPU the other engines need still has one to start with. Each file is pinned
 * to a revision with its size and SHA-256, which the queue checks.
 */
import type { GpuDevice, Library, ModelOffer, PluginContext } from '@picreation/plugin-api'

/**
 * SD 1.5 at 8-bit, converted by sd.cpp's own tool into one GGUF file that holds its text encoder and VAE too: small
 * enough to download first, quick enough on a CPU, and under a licence that allows commercial use.
 */
const SD15: ModelOffer = {
  id: 'model:sd15-q8',
  name: 'Stable Diffusion 1.5',
  note: 'Q8_0 量化，只用 CPU 也能运行',
  licence: { name: 'CreativeML OpenRAIL-M', commercial: true },
  files: [
    {
      urls: [
        'https://huggingface.co/second-state/stable-diffusion-v1-5-GGUF/resolve/031b5f5df991f511b3f5fa8fed6d99048ababb69/stable-diffusion-v1-5-pruned-emaonly-Q8_0.gguf',
      ],
      // One folder per repo, as the other backends keep theirs.
      file: 'second-state--stable-diffusion-v1-5-GGUF/stable-diffusion-v1-5-pruned-emaonly-Q8_0.gguf',
      into: 'models',
      name: 'Stable Diffusion 1.5',
      size: 1763578176,
      sha256: 'd0555243938c62faeefb4ac93f6c7a053ad373a4290c5256bce229aeb193bf94',
      model: {
        kind: 'model',
        // The library's family of it, which the library cannot read from a GGUF file itself.
        architecture: 'sd1',
        card: { name: 'Stable Diffusion 1.5', licence: 'CreativeML OpenRAIL-M' },
        site: 'Hugging Face',
        page: 'https://huggingface.co/second-state/stable-diffusion-v1-5-GGUF',
      },
    },
  ],
}

/**
 * The video memory of the smallest starter plan of the other engines, Diffusers' SD 1.5, below which the first-run map
 * has none to offer. Taken to the nearest whole GiB, as the map does, since a card sold as 6 GB reports a little less.
 */
const PLAN_GIB = 6

/** An NVIDIA GPU with memory of its own enough for a starter plan of the other engines. */
const roomy = (d: GpuDevice) => d.vendor === 'nvidia' && !d.unified && Math.round(d.totalBytes / 2 ** 30) >= PLAN_GIB

/** The plugin's one library: `engines`, then the models it recommends, each call going to the one with the id. */
export function withOffers(engines: Library, { gpu, models, log }: Pick<PluginContext, 'gpu' | 'models' | 'log'>): Library {
  const listeners = new Set<() => void>()
  /**
   * Whether SD 1.5 is what this machine starts with: only where it has no NVIDIA GPU with memory enough for the other
   * engines, which run larger models far faster there. Unknown until the GPUs answer, as nothing is then.
   */
  let recommended = false
  void gpu.devices().then(
    (devices) => {
      recommended = !devices.some(roomy)
      for (const listener of listeners) listener()
    },
    (error: unknown) => log(`could not look at the GPUs: ${String(error)}`, 'warn'),
  )
  const offers = models.offers(() => [{ ...SD15, ...(recommended ? { recommended } : {}) }])
  const has = (id: string) => id === SD15.id
  return {
    state: () => {
      const state = engines.state()
      return { ...state, items: [...state.items, ...offers.state().items] }
    },
    onChange: (listener) => {
      listeners.add(listener)
      const stops = [engines.onChange(listener), offers.onChange(listener)]
      return () => {
        listeners.delete(listener)
        stops.forEach((stop) => stop())
      }
    },
    download: (id) => (has(id) ? offers : engines).download(id),
    cancel: (id) => (has(id) ? offers : engines).cancel(id),
    remove: (id) => (has(id) ? offers : engines).remove(id),
    use: (id) => engines.use!(id),
    refresh: () => engines.refresh(),
  }
}
