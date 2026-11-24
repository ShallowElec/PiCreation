/**
 * The MOSS backend's library: the engine builds it can install, the model files it can download, and the files and
 * folders the user pointed it at. Everything it fetches lives under the plugin's data folder (engines/<tag>-<build>/,
 * models/<repo>/<files>); what is installed is read from there, so a file removed by hand simply shows as not
 * installed. Imported files are used where they are and never copied. The rest it remembers (imports, the engine in
 * use, the last release seen) is in library.json.
 */
import { randomUUID } from 'node:crypto'
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FoundFolder, ImportedPath, Library, LibraryItem, LibraryState, LogLevel, PluginServices } from '@picreation/plugin-api'
import { CATALOG_URL, newest, probeSources, readCatalog, urlOf, type Catalog, type CatalogItem, type Source } from './catalog.ts'
import {
  install,
  latestRelease,
  newer,
  probeMachine,
  recommend,
  serverIn,
  variantName,
  variantOf,
  type Os,
  type Release,
} from './engines.ts'
import { findToolFolders, usualPlaces } from './tools.ts'

const RELEASE_CHECK_MS = 6 * 3600_000

export interface LibraryHooks extends Pick<PluginServices, 'net' | 'archive'> {
  /** Starts a newly unpacked moss-server and asks it what it is; rejects when it does not answer as one. */
  test(server: string): Promise<void>
  /** The engine to use changed; resolves once the old one is stopped. */
  engineChanged(): Promise<void>
  /** Model files came or went. */
  modelsChanged(): void
  /** The download source the user picked: auto, huggingface, hf-mirror or modelscope. */
  source(): unknown
  log(message: string, level: LogLevel): void
}

interface Saved {
  imports: { path: string; tool?: string }[]
  /** The folder under engines/ of the engine in use. */
  engine?: string
  /** Whether the old `modelRoots` setting was taken over as imports. */
  migrated?: boolean
  release?: Release
  refreshed?: string
}

interface Job {
  abort: AbortController
  fraction: number
  bytesPerSecond?: number
  etaSeconds?: number
}

const exists = async (path: string, size?: number) => {
  const info = await stat(path).catch(() => null)
  return !!info && (size === undefined || info.size === size)
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`
  await writeFile(temp, text)
  await rename(temp, path)
}

const bundled = fileURLToPath(new URL('../catalog.json', import.meta.url))
const readJson = (path: string) =>
  readFile(path, 'utf8')
    .then((text) => JSON.parse(text) as unknown)
    .catch(() => null)

export class MossLibrary implements Library {
  readonly #dir: string
  readonly #hooks: LibraryHooks
  readonly #listeners = new Set<() => void>()
  readonly #os: Os = process.platform === 'win32' ? 'windows' : 'linux'
  #saved: Saved = { imports: [] }
  #saving = Promise.resolve()
  #catalog: Catalog = { updated: new Date(0).toISOString(), items: [] }
  #installed = new Set<string>()
  #engines: { dir: string; tag: string; variant: string }[] = []
  #recommended: string | null = null
  #found: FoundFolder[] = []
  #counts = new Map<string, number>()
  #missing = new Set<string>()
  readonly #jobs = new Map<string, Job>()
  readonly #failed = new Map<string, string>()
  #problem: string | undefined
  /** Which download sources answer, fastest first; probed once a session. */
  #sources: Promise<Source[]> | null = null

  constructor(dataDir: string, hooks: LibraryHooks) {
    this.#dir = dataDir
    this.#hooks = hooks
  }

  get #engineDir() {
    return join(this.#dir, 'engines')
  }

  get #modelDir() {
    return join(this.#dir, 'models')
  }

  /** Reads what is kept and installed, takes over the old setting's folders once, then looks for updates in the background. */
  async start(oldRoots: string[]): Promise<void> {
    this.#saved = { imports: [], ...((await readJson(join(this.#dir, 'library.json'))) as Saved | null) }
    if (!this.#saved.migrated) {
      if (!this.#saved.imports.length) this.#saved.imports = oldRoots.map((path) => ({ path }))
      this.#saved.migrated = true
      await this.#save()
    }
    this.#catalog =
      newest(readCatalog(await readJson(bundled)), readCatalog(await readJson(join(this.#dir, 'catalog.json')))) ?? this.#catalog
    await rm(join(this.#engineDir, '.staging'), { recursive: true, force: true })
    await this.#check()
    void probeMachine().then((machine) => {
      this.#recommended = recommend(machine)
      this.#changed()
    })
    void this.refresh()
    setInterval(() => void this.#checkRelease(), RELEASE_CHECK_MS).unref()
  }

  /** The folders and files to look for models in: what was downloaded, and what was imported. */
  roots(): string[] {
    return [this.#modelDir, ...this.#saved.imports.map((i) => i.path)]
  }

  /** The moss-server of the engine in use, when one is installed. */
  engine(): string | null {
    const dir = this.#saved.engine
    return dir && this.#engines.some((e) => e.dir === dir) ? serverIn(join(this.#engineDir, dir)) : null
  }

  /** The usable model files and bundles a scan found, to say how many each import holds. */
  async scanned(paths: string[]): Promise<void> {
    this.#counts = new Map(this.#saved.imports.map((i) => [i.path, paths.filter((p) => p === i.path || p.startsWith(i.path + sep)).length]))
    this.#missing = new Set()
    for (const i of this.#saved.imports) if (!(await exists(i.path))) this.#missing.add(i.path)
    this.#changed()
  }

  state(): LibraryState {
    const imported = (path: string) => this.#saved.imports.some((i) => path === i.path || path.startsWith(i.path + sep))
    return {
      items: [...this.#engineItems(), ...this.#catalog.items.filter((i) => !i.hidden).map((i) => this.#modelItem(i))],
      imports: this.#saved.imports.map((i): ImportedPath => {
        const count = this.#counts.get(i.path)
        return {
          ...i,
          ...(count !== undefined ? { count } : {}),
          ...(this.#missing.has(i.path) ? { problem: '路径不存在，可能已被移动或删除' } : {}),
        }
      }),
      found: this.#found.filter((f) => !imported(f.path)),
      ...(this.#saved.refreshed ? { refreshed: this.#saved.refreshed } : {}),
      ...(this.#problem ? { problem: this.#problem } : {}),
    }
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }

  #status(id: string, installed: boolean): Pick<LibraryItem, 'state' | 'progress' | 'problem'> {
    const job = this.#jobs.get(id)
    const problem = this.#failed.get(id)
    if (job) {
      const { fraction, bytesPerSecond, etaSeconds } = job
      return {
        state: 'downloading',
        progress: { fraction, ...(bytesPerSecond ? { bytesPerSecond } : {}), ...(etaSeconds ? { etaSeconds } : {}) },
      }
    }
    return { state: installed ? 'installed' : problem ? 'failed' : 'available', ...(problem ? { problem } : {}) }
  }

  #engineItems(): LibraryItem[] {
    const release = this.#saved.release
    const variants = new Set([
      ...(release?.assets.map((a) => variantOf(a.name, this.#os)).filter((v): v is string => !!v) ?? []),
      ...this.#engines.map((e) => e.variant),
    ])
    return [...variants].map((variant) => {
      const id = `engine:${variant}`
      const installed = this.#engines.filter((e) => e.variant === variant).sort((a, b) => (newer(a.tag, b.tag) ? -1 : 1))[0]
      const asset = release?.assets.find((a) => variantOf(a.name, this.#os) === variant)
      const status = this.#status(id, !!installed)
      const update = status.state === 'installed' && installed && release && asset && newer(release.tag, installed.tag)
      return {
        id,
        kind: 'engine',
        name: `MOSS 引擎 ${(installed?.tag ?? release?.tag ?? '').replace(/^v/i, '')}`,
        note: variantName(variant) + (update ? `；可更新至 ${release.tag.replace(/^v/i, '')}` : ''),
        ...(asset && (!installed || update) ? { size: asset.size } : {}),
        ...status,
        ...(update ? { state: 'update' as const } : {}),
        ...(installed && installed.dir === this.#saved.engine ? { active: true } : {}),
        ...(variant === this.#recommended ? { recommended: true } : {}),
      }
    })
  }

  #modelItem(item: CatalogItem): LibraryItem {
    return {
      id: item.id,
      kind: item.kind,
      name: item.name,
      ...(item.note ? { note: item.note } : {}),
      size: item.files.reduce((sum, f) => sum + f.size, 0),
      ...this.#status(item.id, this.#installed.has(item.id)),
      ...(item.recommended ? { recommended: true } : {}),
    }
  }

  #fileOf(item: CatalogItem, path: string): string {
    return join(this.#modelDir, item.repo.replace('/', '--'), ...path.split('/'))
  }

  /** Reads what is installed from disk. */
  async #check(): Promise<void> {
    this.#installed = new Set()
    for (const item of this.#catalog.items) {
      let all = true
      for (const f of item.files) all &&= await exists(this.#fileOf(item, f.path), f.size)
      if (all) this.#installed.add(item.id)
    }
    this.#engines = []
    for (const entry of await readdir(this.#engineDir, { withFileTypes: true }).catch(() => [])) {
      const match = /^(v?[\d.]+(?:-[\w.]+?)?)-(cu1[23](?:-sm7[05])?(?:-system-cuda)?)$/.exec(entry.name)
      if (entry.isDirectory() && match && (await exists(serverIn(join(this.#engineDir, entry.name))))) {
        this.#engines.push({ dir: entry.name, tag: match[1]!, variant: match[2]! })
      }
    }
  }

  #save(): Promise<void> {
    const text = JSON.stringify(this.#saved, null, 2)
    // Saves run one after another; one that failed was reported to its caller and does not stop the next.
    const write = () => writeAtomic(join(this.#dir, 'library.json'), text)
    this.#saving = this.#saving.then(write, write)
    return this.#saving
  }

  download(id: string): void {
    if (this.#jobs.has(id)) return
    const job: Job = { abort: new AbortController(), fraction: 0 }
    this.#jobs.set(id, job)
    this.#failed.delete(id)
    this.#changed()
    let total = 0
    let last = { at: Date.now(), bytes: 0 }
    const progress = (bytes: number) => {
      job.fraction = total ? Math.min(1, bytes / total) : 0
      const now = Date.now()
      if (now - last.at >= 1000) {
        job.bytesPerSecond = ((bytes - last.bytes) * 1000) / (now - last.at)
        if (job.bytesPerSecond > 0) job.etaSeconds = (total - bytes) / job.bytesPerSecond
        last = { at: now, bytes }
      }
      this.#changed()
    }
    const run = id.startsWith('engine:')
      ? this.#installEngine(id.slice('engine:'.length), job.abort.signal, (size) => (total = size), progress)
      : this.#downloadModel(id, job.abort.signal, (size) => (total = size), progress)
    void run
      .catch((error: unknown) => {
        if (job.abort.signal.aborted) return
        const message = error instanceof Error ? error.message : String(error)
        this.#hooks.log(`download of ${id} failed: ${message}`, 'error')
        this.#failed.set(id, message)
      })
      .finally(() => {
        this.#jobs.delete(id)
        this.#changed()
      })
  }

  async #installEngine(
    variant: string,
    signal: AbortSignal,
    sized: (total: number) => void,
    progress: (bytes: number) => void,
  ): Promise<void> {
    const release = this.#saved.release
    const asset = release?.assets.find((a) => variantOf(a.name, this.#os) === variant)
    if (!release || !asset) throw new Error('尚未获取引擎版本列表，请先刷新')
    if (!asset.sha256) throw new Error('该引擎包缺少校验值，无法安装')
    sized(asset.size)
    const archive = join(this.#engineDir, '.downloads', asset.name)
    await this.#hooks.net.download(asset.url, archive, { size: asset.size, sha256: asset.sha256, signal, onProgress: progress })
    const dir = `${release.tag}-${variant}`
    await install(archive, this.#engineDir, dir, this.#hooks.test, this.#hooks.archive)
    await rm(archive, { force: true })
    const older = this.#engines.filter((e) => e.variant === variant && e.dir !== dir)
    await this.#check()
    if (!this.engine() || older.some((e) => e.dir === this.#saved.engine)) {
      this.#saved.engine = dir
      await this.#save()
      await this.#hooks.engineChanged()
    }
    for (const e of older) await rm(join(this.#engineDir, e.dir), { recursive: true, force: true })
    await this.#check()
  }

  /** The item and what it needs that is not there: its configs, and a text encoder and VAE unless one of that kind is. */
  #plan(item: CatalogItem): CatalogItem[] {
    const needs = (item.needs ?? []).flatMap((need) => this.#catalog.items.filter((i) => i.id === need))
    const has = (kind: string) => this.#catalog.items.some((i) => i.kind === kind && !i.hidden && this.#installed.has(i.id))
    return [...needs.filter((n) => !this.#installed.has(n.id) && (n.hidden || !has(n.kind))), item]
  }

  async #downloadModel(id: string, signal: AbortSignal, sized: (total: number) => void, progress: (bytes: number) => void): Promise<void> {
    const item = this.#catalog.items.find((i) => i.id === id)
    if (!item) throw new Error('列表中已没有此项')
    const files = this.#plan(item).flatMap((i) => i.files.map((file) => ({ item: i, file })))
    sized(files.reduce((sum, f) => sum + f.file.size, 0))
    let done = 0
    for (const { item: owner, file } of files) {
      const target = this.#fileOf(owner, file.path)
      // A file gets its name only after its checksum passed, so one there with the right size is good.
      if (!(await exists(target, file.size))) {
        const urls = (await this.#sourcesFor(owner)).map((s) => urlOf(owner, file, s)).filter((u): u is string => !!u)
        const onProgress = (bytes: number) => progress(done + bytes)
        await this.#hooks.net.download(urls, target, { size: file.size, sha256: file.sha256, signal, onProgress })
      }
      done += file.size
      progress(done)
    }
    await this.#check()
    this.#hooks.modelsChanged()
  }

  /** The sources to fetch `item` from: the one the user picked, else those that answer, fastest first. */
  async #sourcesFor(item: CatalogItem): Promise<Source[]> {
    const picked = this.#hooks.source()
    if ((picked === 'huggingface' || picked === 'hf-mirror' || picked === 'modelscope') && (picked !== 'modelscope' || item.modelscope))
      return [picked]
    this.#sources ??= probeSources()
    return (await this.#sources).filter((s) => s !== 'modelscope' || item.modelscope)
  }

  cancel(id: string): void {
    this.#jobs.get(id)?.abort.abort(new Error('cancelled'))
  }

  async remove(id: string): Promise<void> {
    if (this.#jobs.has(id)) throw new Error('正在下载，先取消')
    this.#failed.delete(id)
    if (id.startsWith('engine:')) {
      const dirs = this.#engines.filter((e) => `engine:${e.variant}` === id).map((e) => e.dir)
      if (this.#saved.engine && dirs.includes(this.#saved.engine)) {
        const other = this.#engines.filter((e) => !dirs.includes(e.dir)).sort((a, b) => (newer(a.tag, b.tag) ? -1 : 1))[0]
        this.#saved.engine = other?.dir
        await this.#save()
        await this.#hooks.engineChanged()
      }
      for (const dir of dirs) await rm(join(this.#engineDir, dir), { recursive: true, force: true })
    } else {
      const item = this.#catalog.items.find((i) => i.id === id)
      for (const f of item?.files ?? []) {
        const file = this.#fileOf(item!, f.path)
        for (const path of [file, `${file}.part`, `${file}.part.json`]) await rm(path, { force: true })
      }
      this.#hooks.modelsChanged()
    }
    await this.#check()
    this.#changed()
  }

  async use(id: string): Promise<void> {
    const engine = this.#engines.filter((e) => `engine:${e.variant}` === id).sort((a, b) => (newer(a.tag, b.tag) ? -1 : 1))[0]
    if (!engine) throw new Error('这个引擎还没有安装')
    this.#saved.engine = engine.dir
    await this.#save()
    this.#changed()
    await this.#hooks.engineChanged()
  }

  async import(paths: string[]): Promise<void> {
    for (const path of paths) {
      if (this.#saved.imports.some((i) => i.path === path)) continue
      if (!(await exists(path))) throw new Error(`找不到 ${path}`)
      const tool = this.#found.find((f) => f.path === path)?.tool
      this.#saved.imports.push({ path, ...(tool ? { tool } : {}) })
    }
    await this.#save()
    this.#changed()
    this.#hooks.modelsChanged()
  }

  async forget(path: string): Promise<void> {
    this.#saved.imports = this.#saved.imports.filter((i) => i.path !== path)
    await this.#save()
    this.#changed()
    this.#hooks.modelsChanged()
  }

  async refresh(): Promise<void> {
    const { places, profiles } = usualPlaces()
    const [catalog, release, found] = await Promise.all([this.#checkCatalog(), this.#checkRelease(), findToolFolders(places, profiles)])
    this.#found = found
    const failed = [catalog, release].filter(Boolean)
    this.#problem = failed.length ? `${failed.join('，')}，显示的是上次保存的` : undefined
    await this.#check()
    this.#changed()
  }

  /** Fetches the model list; says why not when it cannot. */
  async #checkCatalog(): Promise<string | undefined> {
    try {
      const response = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(15_000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const fetched = readCatalog(await response.json())
      if (!fetched) throw new Error('not a catalog')
      await writeAtomic(join(this.#dir, 'catalog.json'), JSON.stringify(fetched))
      this.#catalog = newest(this.#catalog, fetched) ?? fetched
      this.#saved.refreshed = new Date().toISOString()
      await this.#save()
      return undefined
    } catch (error) {
      this.#hooks.log(
        `could not refresh the model list from ${CATALOG_URL}: ${error instanceof Error ? error.message : String(error)}`,
        'warn',
      )
      return '模型列表没能更新'
    }
  }

  /** Fetches the latest engine release, which marks older installed builds as `update`. */
  async #checkRelease(): Promise<string | undefined> {
    try {
      const release = await latestRelease(AbortSignal.timeout(15_000))
      this.#saved.release = { tag: release.tag, assets: release.assets.filter((a) => variantOf(a.name, this.#os)) }
      await this.#save()
      this.#changed()
      return undefined
    } catch (error) {
      this.#hooks.log(`could not check for engine releases: ${error instanceof Error ? error.message : String(error)}`, 'warn')
      return '引擎版本没能更新'
    }
  }
}
