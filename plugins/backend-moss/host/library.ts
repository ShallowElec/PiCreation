/**
 * The MOSS backend's library: the engine builds it can install and the model files it offers to download. Engines live
 * under the plugin's data folder (engines/<tag>-<build>/); models download through the app's queue into the app's
 * model library (<repo>/<files> in its folder), where every plugin finds them and the user sees them once. What is
 * installed is read from disk, so a file removed by hand simply shows as not installed, and what is downloading is
 * read from the queue, so it carries on through a restart. The rest it remembers (the engine in use, the last release
 * seen) is in library.json.
 */
import { randomUUID } from 'node:crypto'
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DownloadInfo, Library, LibraryItem, LibraryState, LogLevel, PluginServices } from '@picreation/plugin-api'
import { CATALOG_URL, newest, readCatalog, urlsOf, type Catalog, type CatalogItem } from './catalog.ts'
import { install, latestRelease, newer, machineOf, recommend, serverIn, variantName, variantOf, type Os, type Release } from './engines.ts'

const RELEASE_CHECK_MS = 6 * 3600_000

export interface LibraryHooks extends Pick<PluginServices, 'downloads' | 'models' | 'archive' | 'gpu' | 'net'> {
  /** Starts a newly unpacked moss-server and asks it what it is; rejects when it does not answer as one. */
  test(server: string): Promise<void>
  /** The engine to use changed; resolves once the old one is stopped. */
  engineChanged(): Promise<void>
  log(message: string, level: LogLevel): void
}

interface Saved {
  /** The folder under engines/ of the engine in use. */
  engine?: string
  release?: Release
  refreshed?: string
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

/** What a list that could not be refreshed shows instead, by whose it is. */
const SHOWN = { saved: '显示的是上次保存的', bundled: '显示的是应用自带的' }

const active = (d: DownloadInfo) => d.state === 'queued' || d.state === 'running' || d.state === 'paused'

export class MossLibrary implements Library {
  readonly #dir: string
  readonly #hooks: LibraryHooks
  readonly #listeners = new Set<() => void>()
  readonly #os: Os = process.platform === 'win32' ? 'windows' : 'linux'
  #saved: Saved = {}
  #saving = Promise.resolve()
  #catalog: Catalog = { updated: new Date(0).toISOString(), items: [] }
  /** The catalog files on disk with their full size. */
  #present = new Set<string>()
  #engines: { dir: string; tag: string; variant: string }[] = []
  #recommended: string | null = null
  /** Why no build runs on this machine, once its GPUs are known and none fits. */
  #unsupported: string | undefined
  /** Engines being unpacked and tested after their download. */
  readonly #installing = new Set<string>()
  /** Why an install failed after its download, or why a download could not be asked for. */
  readonly #failed = new Map<string, string>()
  #problem: string | undefined
  /** Whose model list is shown, which a failed refresh names: the one last fetched and saved, or the one the plugin ships. */
  #catalogFrom: 'saved' | 'bundled' | undefined

  constructor(dataDir: string, hooks: LibraryHooks) {
    this.#dir = dataDir
    this.#hooks = hooks
  }

  get #engineDir() {
    return join(this.#dir, 'engines')
  }

  /** Reads what is kept and installed, then looks for updates in the background. */
  async start(): Promise<void> {
    this.#saved = { ...((await readJson(join(this.#dir, 'library.json'))) as Saved | null) }
    const saved = readCatalog(await readJson(join(this.#dir, 'catalog.json')))
    const shown = newest(readCatalog(await readJson(bundled)), saved)
    if (shown) {
      this.#catalog = shown
      this.#catalogFrom = shown === saved ? 'saved' : 'bundled'
    }
    await rm(join(this.#engineDir, '.staging'), { recursive: true, force: true })
    await this.#check()
    this.#hooks.downloads.onProgress(() => this.#changed())
    this.#hooks.models.onChange(() => void this.#check().then(() => this.#changed()))
    void this.#hooks.gpu.devices().then(
      (devices) => {
        const machine = machineOf(this.#os, devices)
        this.#recommended = recommend(machine)
        // From the devices, not machine.gpu: an NVIDIA card on a driver too old to report its compute capability has no
        // machine.gpu, yet the person has the hardware and needs a newer driver or card.
        this.#unsupported = this.#recommended
          ? undefined
          : devices.some((d) => d.vendor === 'nvidia')
            ? '需要较新的 NVIDIA 显卡和驱动'
            : '需要 NVIDIA 显卡'
        this.#changed()
      },
      // Without an answer from the driver no build is marked as recommended; every build is still listed.
      (error: unknown) => this.#hooks.log(`could not look at the GPUs: ${String(error)}`, 'warn'),
    )
    void this.refresh()
    setInterval(() => void this.#checkRelease(), RELEASE_CHECK_MS).unref()
  }

  /** The moss-server of the engine in use, when one is installed. */
  engine(): string | null {
    const dir = this.#saved.engine
    return dir && this.#engines.some((e) => e.dir === dir) ? serverIn(join(this.#engineDir, dir)) : null
  }

  state(): LibraryState {
    return {
      items: [...this.#engineItems(), ...this.#catalog.items.filter((i) => !i.hidden).map((i) => this.#modelItem(i))],
      ...(this.#saved.refreshed ? { refreshed: this.#saved.refreshed } : {}),
      ...(this.#problem ? { problem: this.#problem } : {}),
      ...(this.#unsupported ? { unsupported: this.#unsupported } : {}),
    }
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }

  /** How an item stands, from the queue's downloads of its files (`targets`, with their sizes) and what is on disk. */
  #status(id: string, installed: boolean, targets: { file: string; size: number }[]): Pick<LibraryItem, 'state' | 'progress' | 'problem'> {
    const mine = this.#hooks.downloads.list().filter((d) => targets.some((t) => t.file === d.file))
    const running = mine.filter(active)
    if (this.#installing.has(id)) return { state: 'downloading', progress: { fraction: 1 } }
    if (running.length) {
      const total = targets.reduce((sum, t) => sum + t.size, 0)
      const have = targets.reduce(
        (sum, t) => sum + (this.#present.has(t.file) ? t.size : (running.find((d) => d.file === t.file)?.bytes ?? 0)),
        0,
      )
      const bytesPerSecond = running.reduce((sum, d) => sum + (d.bytesPerSecond ?? 0), 0)
      return {
        state: 'downloading',
        progress: {
          fraction: total ? Math.min(1, have / total) : 0,
          ...(bytesPerSecond ? { bytesPerSecond, etaSeconds: (total - have) / bytesPerSecond } : {}),
        },
      }
    }
    if (installed) return { state: 'installed' }
    const problem = this.#failed.get(id) ?? mine.find((d) => d.state === 'failed')?.problem
    return problem ? { state: 'failed', problem } : { state: 'available' }
  }

  /** Where an engine build's archive downloads to. */
  #archiveOf(name: string): string {
    return join(this.#engineDir, '.downloads', name)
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
      const status = this.#status(id, !!installed, asset ? [{ file: this.#archiveOf(asset.name), size: asset.size }] : [])
      const update = status.state === 'installed' && installed && release && asset && newer(release.tag, installed.tag)
      return {
        id,
        kind: 'engine',
        name: `MOSS 引擎 ${(installed?.tag ?? release?.tag ?? '').replace(/^v/i, '')}`,
        note: variantName(variant).name,
        tip: variantName(variant).tip + (update ? `；可更新至 ${release.tag.replace(/^v/i, '')}` : ''),
        ...(asset && (!installed || update) ? { size: asset.size } : {}),
        ...status,
        ...(update ? { state: 'update' as const } : {}),
        ...(installed && installed.dir === this.#saved.engine ? { active: true } : {}),
        ...(variant === this.#recommended ? { recommended: true } : {}),
      }
    })
  }

  #modelItem(item: CatalogItem): LibraryItem {
    const targets = this.#plan(item).flatMap((i) => i.files.map((f) => ({ file: this.#fileOf(i, f.path), size: f.size })))
    const installed = item.files.every((f) => this.#present.has(this.#fileOf(item, f.path)))
    // Downloading an item also fetches what it needs that is not there, which can be far more than its own files.
    const fetched = targets.filter((t) => !this.#present.has(t.file)).reduce((sum, t) => sum + t.size, 0)
    return {
      id: item.id,
      kind: item.kind,
      name: item.name,
      ...(item.note ? { note: item.note } : {}),
      size: installed ? item.files.reduce((sum, f) => sum + f.size, 0) : fetched,
      ...this.#status(item.id, installed, targets),
      ...(item.recommended ? { recommended: true } : {}),
      ...(item.licence ? { licence: item.licence } : {}),
    }
  }

  /** Where a catalog file goes in the app's model library: one folder per repo, its files as in the repo. */
  #fileOf(item: CatalogItem, path: string): string {
    return join(this.#hooks.models.dir, item.repo.replace('/', '--'), ...path.split('/'))
  }

  /** Reads what is installed from disk. */
  async #check(): Promise<void> {
    const present = new Set<string>()
    for (const item of this.#catalog.items) {
      for (const f of item.files) {
        const file = this.#fileOf(item, f.path)
        if (await exists(file, f.size)) present.add(file)
      }
    }
    this.#present = present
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

  /** Queues what an item needs; an engine is installed once its archive is in. Failures show in the item's state. */
  download(id: string): void {
    this.#failed.delete(id)
    const run = id.startsWith('engine:') ? this.#installEngine(id) : this.#downloadModel(id)
    void run
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.#hooks.log(`download of ${id} failed: ${message}`, 'error')
        this.#failed.set(id, message)
      })
      .finally(() => this.#changed())
  }

  async #installEngine(id: string): Promise<void> {
    const variant = id.slice('engine:'.length)
    const release = this.#saved.release
    const asset = release?.assets.find((a) => variantOf(a.name, this.#os) === variant)
    if (!release || !asset) throw new Error('还没有版本列表：先刷新')
    if (!asset.sha256) throw new Error('该引擎包缺少校验值，无法安装')
    const download = await this.#hooks.downloads.enqueue({
      urls: [asset.url],
      file: `engines/.downloads/${asset.name}`,
      into: 'data',
      name: `MOSS 引擎 ${release.tag.replace(/^v/i, '')}（${variantName(variant).name}）`,
      size: asset.size,
      sha256: asset.sha256,
    })
    const done = await this.#hooks.downloads.finished(download).then(
      () => true,
      () => false,
    )
    // A download that failed or was cancelled says so in the queue, which the item's state reads.
    if (!done) return
    this.#installing.add(id)
    this.#changed()
    try {
      const archive = this.#archiveOf(asset.name)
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
    } finally {
      this.#installing.delete(id)
    }
  }

  /** The item and what it needs that is not there: its configs, and a text encoder and VAE unless one of that kind is. */
  #plan(item: CatalogItem): CatalogItem[] {
    const needs = (item.needs ?? []).flatMap((need) => this.#catalog.items.filter((i) => i.id === need))
    const kept = this.#kept()
    const has = (i: CatalogItem) => i.files.every((f) => kept(this.#fileOf(i, f.path)))
    const hasKind = (kind: string) => this.#catalog.items.some((i) => i.kind === kind && !i.hidden && has(i))
    return [...needs.filter((n) => !has(n) && (n.hidden || !hasKind(n.kind))), item]
  }

  /**
   * Whether a catalog file is there to stay: there whole, and not done as a part of a download still under way, which
   * deletes it when cancelled unless another download asked for it too. The queue tells this plugin no more than its
   * own downloads, so a done file counts as such a part while any of its model downloads is under way.
   */
  #kept(): (file: string) => boolean {
    const list = this.#hooks.downloads.list()
    const live = list.some((d) => active(d) && d.file.startsWith(this.#hooks.models.dir + sep))
    const held = new Set(live ? list.filter((d) => d.state === 'done').map((d) => d.file) : [])
    return (file) => this.#present.has(file) && !held.has(file)
  }

  /**
   * Queues the files an item needs that are not there to stay; the library lists each one as it comes in. A file another
   * download holds done is asked for too, so the queue keeps it for this one if that one is cancelled.
   */
  async #downloadModel(id: string): Promise<void> {
    const item = this.#catalog.items.find((i) => i.id === id)
    if (!item) throw new Error('列表中已没有此项')
    const kept = this.#kept()
    const group = { id: `${item.id}:${randomUUID()}`, name: item.name }
    for (const owner of this.#plan(item)) {
      for (const file of owner.files) {
        if (kept(this.#fileOf(owner, file.path))) continue
        const one = owner.files.length === 1 && !owner.hidden
        await this.#hooks.downloads.enqueue({
          urls: urlsOf(owner, file),
          file: [owner.repo.replace('/', '--'), ...file.path.split('/')].join('/'),
          into: 'models',
          name: owner.files.length === 1 ? owner.name : file.path,
          // What it needs comes with the item, so the queue shows them as one download in parts; a group of its own,
          // as a cancel deletes what its group finished, and an earlier download of the item may still be listed.
          group,
          size: file.size,
          sha256: file.sha256,
          model: {
            site: 'Hugging Face',
            page: `https://huggingface.co/${owner.repo}`,
            // A file that is a model of its own says what it is; a bundle's parts are listed with their folder.
            ...(one
              ? {
                  kind: owner.kind,
                  ...(owner.kind === 'model' || owner.kind === 'lora' || owner.kind === 'control' ? { architecture: 'moss-image' } : {}),
                  card: { name: owner.name, ...(owner.note ? { notes: owner.note } : {}) },
                }
              : {}),
          },
        })
      }
    }
  }

  /**
   * Calls off an item's download through one of its files, as the queue cancels a download's files as one: the item's
   * own, else one it needs. A file it needs may be a part of another download, which cancelling it would call off.
   */
  cancel(id: string): void {
    const item = this.#catalog.items.find((i) => i.id === id)
    const files = (items: CatalogItem[]) => items.flatMap((i) => i.files.map((f) => this.#fileOf(i, f.path)))
    const list = this.#hooks.downloads.list()
    if (id.startsWith('engine:')) {
      const archives = (this.#saved.release?.assets ?? [])
        .filter((a) => `engine:${variantOf(a.name, this.#os)}` === id)
        .map((a) => this.#archiveOf(a.name))
      for (const d of list) if (active(d) && archives.includes(d.file)) this.#hooks.downloads.cancel(d.id)
      return
    }
    if (!item) return
    const own = files([item])
    const needed = files(this.#plan(item))
    const download =
      list.find((d) => d.state !== 'cancelled' && own.includes(d.file)) ?? list.find((d) => active(d) && needed.includes(d.file))
    if (download) this.#hooks.downloads.cancel(download.id)
  }

  /** Deletes an installed engine. Models are removed from the app's model library, which holds them. */
  async remove(id: string): Promise<void> {
    if (!id.startsWith('engine:')) throw new Error('在「模型库」中删除模型')
    this.#failed.delete(id)
    const dirs = this.#engines.filter((e) => `engine:${e.variant}` === id).map((e) => e.dir)
    if (this.#saved.engine && dirs.includes(this.#saved.engine)) {
      const other = this.#engines.filter((e) => !dirs.includes(e.dir)).sort((a, b) => (newer(a.tag, b.tag) ? -1 : 1))[0]
      this.#saved.engine = other?.dir
      await this.#save()
      await this.#hooks.engineChanged()
    }
    for (const dir of dirs) await rm(join(this.#engineDir, dir), { recursive: true, force: true })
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

  async refresh(): Promise<void> {
    const failed = (await Promise.all([this.#checkCatalog(), this.#checkRelease()])).filter(Boolean)
    this.#problem = failed.length ? failed.join('；') : undefined
    await this.#check()
    this.#changed()
  }

  /**
   * Fetches the model list; says why not when it cannot, which the card shows. A failed look of its own is no fault the
   * person has to see in the log before they use the engine, so it goes to the log's file only.
   */
  async #checkCatalog(): Promise<string | undefined> {
    try {
      const response = await this.#hooks.net.fetch(CATALOG_URL)
      if (response.status < 200 || response.status > 299) throw new Error(`HTTP ${response.status}`)
      const fetched = readCatalog(response.json())
      if (!fetched) throw new Error('not a catalog')
      await writeAtomic(join(this.#dir, 'catalog.json'), JSON.stringify(fetched))
      const shown = newest(this.#catalog, fetched) ?? fetched
      if (shown === fetched) this.#catalogFrom = 'saved'
      this.#catalog = shown
      this.#saved.refreshed = new Date().toISOString()
      await this.#save()
      return undefined
    } catch (error) {
      this.#hooks.log(
        `could not refresh the model list from ${CATALOG_URL}: ${error instanceof Error ? error.message : String(error)}`,
        'debug',
      )
      return this.#catalogFrom ? `模型列表更新失败，${SHOWN[this.#catalogFrom]}` : '模型列表更新失败'
    }
  }

  /** Fetches the latest engine release, which marks older installed builds as `update`. */
  async #checkRelease(): Promise<string | undefined> {
    try {
      const release = await latestRelease(this.#hooks.net)
      this.#saved.release = { tag: release.tag, assets: release.assets.filter((a) => variantOf(a.name, this.#os)) }
      await this.#save()
      this.#changed()
      return undefined
    } catch (error) {
      // As #checkCatalog's: GitHub's rate limit refusing the look is nothing the person has to see in the log.
      this.#hooks.log(`could not check for engine releases: ${error instanceof Error ? error.message : String(error)}`, 'debug')
      // No engine list ships with the plugin, so one is shown only once a check has saved it.
      return this.#saved.release ? `引擎版本列表更新失败，${SHOWN.saved}` : '引擎版本列表更新失败'
    }
  }
}
