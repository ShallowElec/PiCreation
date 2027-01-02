/**
 * The models this plugin recommends downloading into the app's model library, beside its engine builds. Each file is
 * pinned to a revision with its size and SHA-256, which the queue checks.
 */
import { posix } from 'node:path'
import type { DownloadRequest, GpuDevice, Library, LibraryItem, ModelLibrary, ModelOffer, OfferedFile } from '@picreation/plugin-api'
import type { Engines } from './engine.ts'
import { tooSmallFor } from './models.ts'

const SD15_REPO = 'second-state/stable-diffusion-v1-5-GGUF'
const KLEIN_REPO = 'leejet/FLUX.2-klein-4B-GGUF'
const QWEN_REPO = 'unsloth/Qwen-Image-Edit-2511-GGUF'

/** Where on Hugging Face a file is, at which commit, with its size and SHA-256. */
type Pinned = [repo: string, revision: string, path: string, size: number, sha256: string]

/** A file of a model, going into `folder`: one per repo unless said, as the other backends keep theirs. */
const file = (
  [repo, revision, path, size, sha256]: Pinned,
  name: string,
  model: DownloadRequest['model'],
  folder = repo.replace('/', '--'),
): OfferedFile => ({
  urls: [`https://huggingface.co/${repo}/resolve/${revision}/${path}`],
  file: `${folder}/${posix.basename(path)}`,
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
const SD15: ModelOffer & Pick<LibraryItem, 'capabilities'> = {
  id: 'model:sd15-q8',
  family: 'sd1',
  repo: SD15_REPO,
  capabilities: ['text-to-image', 'image-to-image', 'inpaint'],
  name: 'Stable Diffusion 1.5',
  note: 'Q8_0 量化，只用 CPU 也能运行',
  licence: { name: 'CreativeML OpenRAIL-M', commercial: true },
  files: [
    file(
      [
        SD15_REPO,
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

/** A model that runs on a graphics card, with each file for the family or part models.ts names so, which the user may have already. */
interface ForCard extends Omit<ModelOffer, 'files' | 'tip'>, Pick<LibraryItem, 'capabilities'> {
  family: string
  /** What comes with it, for its tip. */
  holds: string[]
  /** It was seen to run on Apple chips too. */
  apple?: true
  files: Record<string, OfferedFile>
}

/**
 * FLUX.2 klein 4B, which draws pictures and changes them as words say, with its text encoder and VAE: at 4-bit it runs
 * in 5 GiB of a card.
 */
const KLEIN: ForCard = {
  family: 'flux2',
  repo: KLEIN_REPO,
  apple: true,
  id: 'model:flux2-klein-4b',
  capabilities: ['text-to-image', 'references', 'instruct-edit'],
  name: 'FLUX.2 klein 4B',
  note: '生成和修改图片',
  holds: ['文本编码器', 'VAE'],
  licence: { name: 'Apache-2.0', commercial: true },
  files: {
    flux2: file(
      [
        KLEIN_REPO,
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

const apache = (name: string) => ({ name, licence: 'Apache-2.0' })
/** Both of its LoRAs, as sd-server takes them from one folder. */
const LORAS = 'Qwen-Image-Edit-2511-LoRA'

/**
 * Qwen-Image-Edit-2511, which changes a picture as words say and shows it from another angle, which klein cannot, with
 * all it runs with: at 4-bit it runs in 7 GiB of a card, with the rest in the computer's memory.
 */
const QWEN: ForCard = {
  family: 'qwen-image-edit',
  repo: QWEN_REPO,
  id: 'model:qwen-image-edit-2511',
  capabilities: ['instruct-edit', 'camera-angle'],
  name: 'Qwen-Image-Edit-2511',
  note: '修改图片和换机位',
  holds: ['文本编码器', 'VAE', 'LoRA'],
  licence: { name: 'Apache-2.0', commercial: true },
  files: {
    'qwen-image-edit': file(
      [
        QWEN_REPO,
        '52838251db242ddd8e8d0118de36c71006d7c397',
        'qwen-image-edit-2511-Q4_K_M.gguf',
        12842830432,
        '07951f61941a81e236cbd4a9b6f250d49626b3ba518f260135bf2e01a87cf1c8',
      ],
      'Qwen-Image-Edit-2511',
      { kind: 'model', architecture: 'qwen-image-edit', card: apache('Qwen-Image-Edit-2511') },
    ),
    'Qwen2.5-VL 7B': file(
      [
        'unsloth/Qwen2.5-VL-7B-Instruct-GGUF',
        '68bb8bc4b7df5289c143aaec0ab477a7d4051aab',
        'Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf',
        4683072384,
        'd16776dcd9a28d42758c2958ed3a752aabf20a305252cd64ff2be72b4a78c503',
      ],
      'Qwen2.5-VL 7B',
      { kind: 'text-encoder', card: apache('Qwen2.5-VL 7B') },
    ),
    'Qwen2.5-VL 7B mmproj': file(
      [
        'unsloth/Qwen2.5-VL-7B-Instruct-GGUF',
        '68bb8bc4b7df5289c143aaec0ab477a7d4051aab',
        'mmproj-F16.gguf',
        1354163040,
        '987dd0733033fb5dd9b124d1ca926ae865572e432384eee7618b2eec3e735e17',
      ],
      'Qwen2.5-VL 7B mmproj',
      { kind: 'text-encoder', card: apache('Qwen2.5-VL 7B mmproj') },
    ),
    'Qwen-Image VAE': file(
      [
        'Comfy-Org/Qwen-Image',
        '1f12b17be14c89b026c51a91d67c32f84bb047bc',
        'split_files/vae/qwen_image_vae.safetensors',
        253806246,
        'a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f',
      ],
      'Qwen-Image VAE',
      { kind: 'vae', architecture: 'qwen-image', card: apache('Qwen-Image VAE') },
    ),
    'Lightning LoRA': file(
      [
        'lightx2v/Qwen-Image-Edit-2511-Lightning',
        '107d238d68b8387e32843d0b4a2e24ceb0d3ad86',
        'Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors',
        849608296,
        '22226e8d05d354bb356627d428809f5afd7819399b077238a2b70a82883a904f',
      ],
      'Qwen-Image-Edit-2511 Lightning LoRA',
      { kind: 'lora', architecture: 'qwen-image', card: apache('Qwen-Image-Edit-2511 Lightning 4 steps') },
      LORAS,
    ),
    'Multiple-Angles LoRA': file(
      [
        'fal/Qwen-Image-Edit-2511-Multiple-Angles-LoRA',
        'e3066224ab74263f4a5b6179cd1a3b0a15577e44',
        'qwen-image-edit-2511-multiple-angles-lora.safetensors',
        295140688,
        '42426ded4e25fd22879d9e198b857556445ef4ca56e8da3246d0345155bb6765',
      ],
      'Qwen-Image-Edit-2511 Multiple-Angles LoRA',
      { kind: 'lora', architecture: 'qwen-image', card: apache('Qwen-Image-Edit-2511 Multiple Angles') },
      LORAS,
    ),
  },
}

/**
 * The video memory of the smallest starter plan of the other engines, Diffusers' SD 1.5, below which the first run has
 * none to offer. Taken to the nearest whole GiB, as the kernel does, since a card sold as 6 GB reports a little less.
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
 * those of a driver that does not answer. A model for a graphics card brings the engine build for it, so one press is all
 * it takes; where the person chose the CPU's by hand it says what that means instead.
 */
export function withOffers(engines: Engines, models: ModelLibrary, gpus: Promise<GpuDevice[] | undefined>, found: FoundParts): Library {
  const listeners = new Set<() => void>()
  let list: () => ModelOffer[] = () => [SD15]
  void gpus.then((devices) => {
    // SD 1.5 is what a machine starts with that has no NVIDIA GPU with memory enough for the other engines, which run
    // larger models far faster there.
    const sd15 = { ...SD15, ...(devices && !devices.some(roomy) ? { recommended: true } : {}) }
    const forCards = [KLEIN, QWEN]
      .filter((m) => m.apple || !devices?.some((d) => d.unified))
      .map(({ apple: _, files, ...m }) => ({
        ...m,
        files: Object.entries(files).map(([name, f]) => ({ ...f, has: () => found.has(name) })),
      }))
    list = () => {
      const engine = engines.needed()
      if (!engine) return [sd15]
      const cards = devices && engines.cards(devices)
      const fitting = forCards.filter((m) => !tooSmallFor(m.family, cards))
      const brought = engines.brings()
      const tipOf = (holds: string[]) =>
        `包含${[...holds, ...(brought ? [brought.build] : [])].join('、')}${brought?.later ? `；${brought.later}` : ''}`
      return [sd15, ...fitting.map(({ holds, ...m }) => ({ ...m, tip: tipOf(holds), files: [...m.files, engine] }))]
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
        const note = engines.slow() && i.id !== SD15.id ? { note: `${i.note}，当前使用 CPU 版引擎，生成很慢` } : {}
        return { ...i, ...note, ...(stuck ? { state: 'failed', problem: broken.problem! } : {}) }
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
