/**
 * The plugin's library: its models, to download into the app's model library, a folder each. Whether one is there is
 * read from the model library, wherever the person keeps it, and from the download queue, so both carry on through a
 * restart. Its engine is no item: it is the Python environment of the manifest, which the kernel installs.
 */
import { join } from 'node:path'
import type { DownloadInfo, Library, LibraryItem, LibraryState, PluginContext, RunError } from '@picreation/plugin-api'
import { capabilities, MODELS, type Model } from './models.ts'

const active = (d: DownloadInfo) => d.state === 'queued' || d.state === 'running' || d.state === 'paused'
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
/** Where a model goes in the library's folder: one folder per repo, as the other engines keep theirs. */
const folderOf = (model: Model) => model.repo.replace('/', '--')

export class Offers implements Library {
  readonly #app: Pick<PluginContext, 'downloads' | 'models' | 'log'>
  /** Why the engine does not run on this system, which leaves its models with nothing to run them. */
  readonly #unsupported: string | undefined
  readonly #listeners = new Set<() => void>()
  /** Why a model's download could not be queued, by the model's id. */
  readonly #refused = new Map<string, Pick<LibraryItem, 'problem' | 'detail'>>()

  constructor(app: Pick<PluginContext, 'downloads' | 'models' | 'log'>, unsupported?: string) {
    this.#app = app
    this.#unsupported = unsupported
    app.downloads.onProgress(() => this.#changed())
    app.models.onChange(() => this.#changed())
  }

  state(): LibraryState {
    return {
      items: MODELS.map((model) => this.#item(model)),
      ...(this.#unsupported ? { unsupported: this.#unsupported } : {}),
    }
  }

  #item(model: Model): LibraryItem {
    const size = sum(model.files.map((f) => f.size))
    const files = this.#queued(model)
    const { problem, detail } = this.#refused.get(model.id) ?? files.find((d) => d.state === 'failed') ?? {}
    const coming = files.filter(active)
    const bytes = Math.min(
      size,
      sum(files.map((d) => (d.state === 'cancelled' || (d.state === 'failed' && d.bytes === d.size) ? 0 : d.bytes))),
    )
    const speed = files.some((d) => d.state === 'paused' || d.state === 'failed' || d.state === 'cancelled')
      ? 0
      : sum(coming.map((d) => (d.state === 'running' ? (d.bytesPerSecond ?? 0) : 0)))
    const status: Pick<LibraryItem, 'state' | 'progress' | 'paused' | 'problem' | 'detail'> = coming.length
      ? {
          state: 'downloading',
          ...(coming.every((d) => d.state === 'paused') ? { paused: true } : {}),
          progress: {
            fraction: bytes / size,
            ...(speed > 0 && bytes < size ? { bytesPerSecond: speed, etaSeconds: (size - bytes) / speed } : {}),
          },
        }
      : this.#app.models.list().some((m) => m.architecture === model.id)
        ? { state: 'installed' }
        : problem
          ? { state: 'failed', problem, ...(detail && { detail }), ...(bytes && { progress: { fraction: bytes / size } }) }
          : { state: 'available' }
    return {
      id: model.id,
      kind: 'model',
      name: model.name,
      note: model.note,
      size,
      licence: { name: model.licence, commercial: true },
      capabilities: capabilities(model),
      ...status,
    }
  }

  /** The files of `model` the download queue knows of. */
  #queued(model: Model): DownloadInfo[] {
    const files = new Set(model.files.map((f) => join(this.#app.models.dir, folderOf(model), f.name)))
    return this.#app.downloads.list().filter((d) => files.has(d.file))
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }

  download(id: string): void {
    const model = MODELS.find((m) => m.id === id)
    if (!model) return
    this.#refused.delete(id)
    const { repo, revision, name } = model
    void Promise.all(
      model.files.map((f) =>
        this.#app.downloads.enqueue({
          urls: [f.path.startsWith('https://') ? f.path : `https://huggingface.co/${repo}/resolve/${revision}/${f.path}`],
          file: `${folderOf(model)}/${f.name}`,
          into: 'models',
          name: f.name,
          group: { id, name },
          size: f.size,
          sha256: f.sha256,
          model: { site: 'Hugging Face', page: `https://huggingface.co/${repo}` },
        }),
      ),
    )
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.#app.log(`download of ${id} failed: ${message}`, 'error')
        // What the system said, which the app sends beside its own sentence.
        const { said } = error as Partial<RunError>
        this.#refused.set(id, { problem: message, ...(said ? { detail: said } : {}) })
      })
      .finally(() => this.#changed())
  }

  cancel(id: string): void {
    const model = MODELS.find((m) => m.id === id)
    // One file called off takes the rest of its download with it.
    const file = model && this.#queued(model).find(active)
    if (file) this.#app.downloads.cancel(file.id)
  }

  // A downloaded model is the model library's, which deletes it.
  remove(): Promise<void> {
    return Promise.reject(new Error('在「模型库」中删除模型'))
  }

  // The models are the ones this version was made with.
  refresh(): Promise<void> {
    return Promise.resolve()
  }
}
