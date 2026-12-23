/**
 * The models this plugin recommends downloading into the app's model library, beside its engine builds. Each file is
 * pinned to a revision with its size and SHA-256, which the queue checks.
 */
import type { DownloadRequest, GpuDevice, Library, LibraryItem, ModelLibrary, ModelOffer, OfferedFile } from '@picreation/plugin-api'
import type { Engines } from './engine.ts'
import { tooSmallFor } from './models.ts'

/** Where on Hugging Face a file is, at which commit, with its size and SHA-256. */
type Pinned = [repo: string, revision: string, path: string, size: number, sha256: string]

/** A file of a model, going into one folder per repo, as the other backends keep theirs. */
const file = ([repo, revision, path, size, sha256]: Pinned, name: string, model: DownloadRequest['model']): OfferedFile => ({
  urls: [`https://huggingface.co/${repo}/resolve/${revision}/${path}`],
  file: `${repo.replace('/', '--')}/${path}`,
  into: 'models',
  name,
  size,
  sha256,
  // The library cannot read a GGUF file's family itself.
  model: { ...model, site: 'Hugging Face', page: `https://huggingface.co/${repo}` },
})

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
    file(
      [
        'second-state/stable-diffusion-v1-5-GGUF',
        '031b5f5df991f511b3f5fa8fed6d99048ababb69',
        'stable-diffusion-v1-5-pruned-emaonly-Q8_0.gguf',
        1763578176,
        'd0555243938c62faeefb4ac93f6c7a053ad373a4290c5256bce229aeb193bf94',
      ],
      'Stable Diffusion 1.5',
      { kind: 'model', architecture: 'sd1', card: { name: 'Stable Diffusion 1.5', licence: 'CreativeML OpenRAIL-M' } },
    ),
  ],
}

/**
 * FLUX.2 klein 4B, which draws pictures and changes them as words say, with its text encoder and VAE: at 4-bit it runs
 * in 5 GiB of a card. Each file is for a family or a part as models.ts names them, which the user may have already.
 */
const KLEIN = {
  id: 'model:flux2-klein-4b',
  name: 'FLUX.2 klein 4B',
  note: '生成和修改图片',
  tip: '包含文本编码器和 VAE',
  licence: { name: 'Apache-2.0', commercial: true },
  files: {
    flux2: file(
      [
        'leejet/FLUX.2-klein-4B-GGUF',
        '3b1f5a9dc3abb32238b053aeb3d823c30afdacbd',
        'flux-2-klein-4b-Q4_0.gguf',
        2460378560,
        'd1023499ef3f2f82ff7c50e6778495195c1b6cc34835741778868428111f9ff4',
      ],
      'FLUX.2 klein 4B',
      { kind: 'model', architecture: 'flux2', card: { name: 'FLUX.2 klein 4B', licence: 'Apache-2.0' } },
    ),
    'Qwen3 4B': file(
      [
        'unsloth/Qwen3-4B-GGUF',
        '22c9fc8a8c7700b76a1789366280a6a5a1ad1120',
        'Qwen3-4B-Q4_K_M.gguf',
        2497281312,
        'f6f851777709861056efcdad3af01da38b31223a3ba26e61a4f8bf3a2195813a',
      ],
      'Qwen3 4B',
      { kind: 'text-encoder', card: { name: 'Qwen3 4B', licence: 'Apache-2.0' } },
    ),
    'Flux.2 VAE': file(
      [
        'black-forest-labs/FLUX.2-small-decoder',
        'a3efc24f613ef42d9428af62fdbd6f5fd8856c4a',
        'full_encoder_small_decoder.safetensors',
        249519092,
        'ea4273f02d1fafbf8e1d1c2cf6018ed8748652eb0bf34f2dd91171f16f15ab62',
      ],
      'Flux.2 VAE',
      { kind: 'vae', architecture: 'flux2', card: { name: 'Flux.2 VAE', licence: 'Apache-2.0' } },
    ),
  },
}

/**
 * The video memory of the smallest starter plan of the other engines, Diffusers' SD 1.5, below which the first-run map
 * has none to offer. Taken to the nearest whole GiB, as the map does, since a card sold as 6 GB reports a little less.
 */
const PLAN_GIB = 6

/** An NVIDIA GPU with memory of its own enough for a starter plan of the other engines. */
const roomy = (d: GpuDevice) => d.vendor === 'nvidia' && !d.unified && Math.round(d.totalBytes / 2 ** 30) >= PLAN_GIB

/** What the plugin made of the model library: whether it has a model of a family or a part, both by name. */
export interface FoundParts {
  has(name: string): boolean
  onChange(listener: () => void): () => void
}

/**
 * The plugin's one library: `engines`, then the models it recommends for the machine's `gpus`, undefined ones being
 * those of a driver that does not answer. A model for a graphics card brings the engine where none is installed, so one
 * press is all it takes.
 */
export function withOffers(engines: Engines, models: ModelLibrary, gpus: Promise<GpuDevice[] | undefined>, found: FoundParts): Library {
  const listeners = new Set<() => void>()
  let list: () => ModelOffer[] = () => [SD15]
  void gpus.then((devices) => {
    // SD 1.5 is what a machine starts with that has no NVIDIA GPU with memory enough for the other engines, which run
    // larger models far faster there.
    const sd15 = { ...SD15, ...(devices && !devices.some(roomy) ? { recommended: true } : {}) }
    const klein = Object.entries(KLEIN.files).map(([name, f]) => ({ ...f, has: () => found.has(name) }))
    list = () => {
      const engine = engines.needed()
      return tooSmallFor('flux2', devices) || !engine ? [sd15] : [sd15, { ...KLEIN, files: [...klein, engine] }]
    }
    for (const listener of listeners) listener()
  })
  const offers = models.offers(() => list())
  const of = (id: string) => (id.startsWith('engine:') ? engines : offers)
  return {
    state: () => {
      const state = engines.state()
      // An engine that came whole and could not be unpacked is all its model still lacks, and says why.
      const broken = state.items.find((i) => i.recommended && i.state === 'failed')
      const offered = offers.state().items.map((i): LibraryItem => {
        const stuck = broken?.problem && i.state === 'available' && i.size === broken.size
        return stuck ? { ...i, state: 'failed', problem: broken.problem! } : i
      })
      return { ...state, items: [...state.items, ...offered] }
    },
    onChange: (listener) => {
      listeners.add(listener)
      const stops = [engines, offers, found].map((part) => part.onChange(listener))
      return () => {
        listeners.delete(listener)
        stops.forEach((stop) => stop())
      }
    },
    download: (id) => of(id).download(id),
    cancel: (id) => of(id).cancel(id),
    remove: (id) => of(id).remove(id),
    use: (id) => engines.use(id),
    refresh: () => engines.refresh(),
  }
}
