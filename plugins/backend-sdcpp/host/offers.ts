/**
 * The models this plugin recommends downloading into the app's model library, beside its engine builds. sd.cpp runs
 * them on the CPU too, so a machine with no GPU the other engines need still has one to start with. Each file is pinned
 * to a revision with its size and SHA-256, which the queue checks. Whether one is there is read from the model library
 * (by hash, or by the place it downloads to) and from the queue, so both carry on through a restart.
 */
import { join } from 'node:path'
import type { DownloadInfo, GpuDevice, Library, LibraryItem, LogLevel, PluginServices } from '@picreation/plugin-api'

export interface Offer {
  id: string
  name: string
  note: string
  /** The Hugging Face repo and the commit its file is pinned to. */
  repo: string
  revision: string
  file: string
  size: number
  sha256: string
  /** The library's family of it, which the library cannot read from a GGUF file itself. */
  architecture: string
  licence: string
  /** Whether `licence` allows commercial use. */
  commercial: boolean
}

/**
 * SD 1.5 at 8-bit, converted by sd.cpp's own tool into one GGUF file that holds its text encoder and VAE too: small
 * enough to download first, quick enough on a CPU, and under a licence that allows commercial use.
 */
export const OFFERS: Offer[] = [
  {
    id: 'model:sd15-q8',
    name: 'Stable Diffusion 1.5',
    note: 'Q8_0 量化，只用 CPU 也能运行',
    repo: 'second-state/stable-diffusion-v1-5-GGUF',
    revision: '031b5f5df991f511b3f5fa8fed6d99048ababb69',
    file: 'stable-diffusion-v1-5-pruned-emaonly-Q8_0.gguf',
    size: 1763578176,
    sha256: 'd0555243938c62faeefb4ac93f6c7a053ad373a4290c5256bce229aeb193bf94',
    architecture: 'sd1',
    licence: 'CreativeML OpenRAIL-M',
    commercial: true,
  },
]

/**
 * The video memory of the smallest starter plan of the other engines, Diffusers' SD 1.5, below which the first-run map
 * has none to offer. Taken to the nearest whole GiB, as the map does, since a card sold as 6 GB reports a little less.
 */
const PLAN_GIB = 6

/** An NVIDIA GPU with memory of its own enough for a starter plan of the other engines. */
const roomy = (d: GpuDevice) => d.vendor === 'nvidia' && !d.unified && Math.round(d.totalBytes / 2 ** 30) >= PLAN_GIB

export interface OfferHooks extends Pick<PluginServices, 'downloads' | 'models'> {
  /** The machine's GPUs, which decide whether the offers are what to start with here. */
  devices(): Promise<GpuDevice[]>
  log(message: string, level: LogLevel): void
}

const active = (d: DownloadInfo) => d.state === 'queued' || d.state === 'running' || d.state === 'paused'

/** Where an offer goes in the library's folder, one folder per repo as the other backends keep theirs. */
const pathOf = (offer: Offer) => `${offer.repo.replace('/', '--')}/${offer.file}`

export class Offers {
  readonly #hooks: OfferHooks
  readonly #offers: Offer[]
  readonly #listeners = new Set<() => void>()
  /** Why a download could not be queued. */
  readonly #failed = new Map<string, string>()
  /**
   * Whether the offers are what this machine starts with: only where it has no NVIDIA GPU with memory enough for the
   * other engines, which run larger models far faster there. Unknown until the GPUs answer, as nothing is then.
   */
  #recommended = false

  constructor(hooks: OfferHooks, offers = OFFERS) {
    this.#hooks = hooks
    this.#offers = offers
    hooks.downloads.onProgress(() => this.#changed())
    hooks.models.onChange(() => this.#changed())
    void hooks.devices().then(
      (devices) => {
        this.#recommended = !devices.some(roomy)
        this.#changed()
      },
      (error: unknown) => hooks.log(`could not look at the GPUs: ${String(error)}`, 'warn'),
    )
  }

  has(id: string): boolean {
    return this.#offers.some((o) => o.id === id)
  }

  items(): LibraryItem[] {
    return this.#offers.map((offer) => {
      const file = join(this.#hooks.models.dir, ...pathOf(offer).split('/'))
      const mine = this.#hooks.downloads.list().filter((d) => d.file === file)
      const running = mine.find(active)
      const listed = this.#hooks.models.list().some((m) => m.sha256 === offer.sha256 || m.path === file || m.copies.includes(file))
      const problem = this.#failed.get(offer.id) ?? mine.find((d) => d.state === 'failed')?.problem
      const status: Pick<LibraryItem, 'state' | 'progress' | 'problem'> = running
        ? { state: 'downloading', progress: { fraction: Math.min(1, running.bytes / offer.size) } }
        : listed
          ? { state: 'installed' }
          : problem
            ? { state: 'failed', problem }
            : { state: 'available' }
      return {
        id: offer.id,
        kind: 'model',
        name: offer.name,
        note: offer.note,
        size: offer.size,
        licence: { name: offer.licence, commercial: offer.commercial },
        ...status,
        ...(this.#recommended ? { recommended: true } : {}),
      }
    })
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }

  download(id: string): void {
    const offer = this.#offers.find((o) => o.id === id)
    if (!offer) return
    this.#failed.delete(id)
    const path = offer.file.split('/').map(encodeURIComponent).join('/')
    void this.#hooks.downloads
      .enqueue({
        urls: [`https://huggingface.co/${offer.repo}/resolve/${offer.revision}/${path}`],
        file: pathOf(offer),
        into: 'models',
        name: offer.name,
        size: offer.size,
        sha256: offer.sha256,
        model: {
          kind: 'model',
          architecture: offer.architecture,
          card: { name: offer.name, licence: offer.licence },
          site: 'Hugging Face',
          page: `https://huggingface.co/${offer.repo}`,
        },
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.#hooks.log(`download of ${id} failed: ${message}`, 'error')
        this.#failed.set(id, message)
      })
      .finally(() => this.#changed())
  }

  cancel(id: string): void {
    const offer = this.#offers.find((o) => o.id === id)
    if (!offer) return
    const file = join(this.#hooks.models.dir, ...pathOf(offer).split('/'))
    for (const d of this.#hooks.downloads.list()) if (active(d) && d.file === file) this.#hooks.downloads.cancel(d.id)
  }
}

/** The plugin's one library: `engines`, then the models `offers` recommends, each call going to the one with the id. */
export function withOffers(engines: Library, offers: Offers): Library {
  return {
    state: () => {
      const state = engines.state()
      return { ...state, items: [...state.items, ...offers.items()] }
    },
    onChange: (listener) => {
      const stops = [engines.onChange(listener), offers.onChange(listener)]
      return () => stops.forEach((stop) => stop())
    },
    download: (id) => (offers.has(id) ? offers.download(id) : engines.download(id)),
    cancel: (id) => (offers.has(id) ? offers.cancel(id) : engines.cancel(id)),
    // A downloaded model is the model library's, which deletes it.
    remove: (id) => (offers.has(id) ? Promise.reject(new Error('在「模型库」中删除模型')) : engines.remove(id)),
    use: (id) => engines.use!(id),
    refresh: () => engines.refresh(),
  }
}
