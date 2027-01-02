/**
 * The MOSS backend's library: the engine builds it can install and the model files it offers to download. Engines live
 * under the plugin's data folder (engines/<tag>-<build>/); models download through the app's queue into the app's
 * model library (<repo>/<files> in its folder), where every plugin finds them and the user sees them once. What is
 * installed is read from disk, so a file removed by hand simply shows as not installed, and what is downloading is
 * read from the queue, so it carries on through a restart. The rest it remembers (the engine in use, the last release
 * seen) is in library.json.
 */
import { randomUUID } from 'node:crypto'
import { readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  DownloadInfo,
  EngineBuild,
  EngineInstall,
  EngineLibrary,
  Library,
  LibraryItem,
  LibraryState,
  LogLevel,
  PluginServices,
} from '@picreation/plugin-api'
import { CATALOG_URL, newest, readCatalog, urlsOf, type Catalog, type CatalogItem } from './catalog.ts'
import {
  hasServer,
  latestRelease,
  machineOf,
  newer,
  prepare,
  recommend,
  serverIn,
  variantName,
  variantOf,
  type Os,
  type Release,
} from './engines.ts'

const RELEASE_CHECK_MS = 6 * 3600_000

export interface LibraryHooks extends Pick<PluginServices, 'downloads' | 'models' | 'engines' | 'gpu' | 'net'> {
  /** Starts a newly unpacked moss-server and asks it what it is; rejects when it does not answer as one. */
  test(server: string): Promise<void>
  /** Switch to the selected engine, rejecting if it fails to start. Restoring the previous choice is not cancellable. */
  engineChanged(signal?: EngineInstall['signal']): Promise<void>
  log(message: string, level: LogLevel): void
}

interface Registration {
  cancelled: boolean
  /** The exact group to withdraw and the file whose enqueue may still be on its way to the queue. */
  group?: string
  awaiting?: string
}

interface Saved {
  /** The folder under engines/ of the engine in use. */
  engine?: string
  release?: Release
  refreshed?: string
}

/** Both the cached and the live release supply names used under engines/. */
function releaseFor(release: Release | undefined, os: Os): Release | undefined {
  if (!release || typeof release.tag !== 'string' || !/^v?\d+(?:\.\d+)*(?:-[\w.]+)?$/.test(release.tag) || !Array.isArray(release.assets))
    return
  return { tag: release.tag, assets: release.assets.filter((a) => a && variantOf(a.name, os)) }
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
  readonly #life: EngineLibrary
  readonly #listeners = new Set<() => void>()
  readonly #os: Os = process.platform === 'win32' ? 'windows' : 'linux'
  #saved: Saved = {}
  /** The backend sees a candidate during activation, but a concurrent catalog refresh must still save the last working choice. */
  #selected: string | undefined
  #saving = Promise.resolve()
  #catalog: Catalog = { updated: new Date(0).toISOString(), items: [] }
  /** The catalog files on disk with their full size. */
  #present = new Set<string>()
  #engines: { dir: string; tag: string; variant: string }[] = []
  #recommended: string | null = null
  /** Why no build runs on this machine, once its GPUs are known and none fits. */
  #unsupported: string | undefined
  /** Why a model download could not be asked for. */
  readonly #failed = new Map<string, string>()
  /** Registration spans several queue calls. A second click must not register another group in the meantime. */
  readonly #registering = new Map<string, Registration>()
  #problem: string | undefined
  /** Whose model list is shown, which a failed refresh names: the one last fetched and saved, or the one the plugin ships. */
  #catalogFrom: 'saved' | 'bundled' | undefined

  constructor(dataDir: string, hooks: LibraryHooks) {
    this.#dir = dataDir
    this.#hooks = hooks
    this.#life = hooks.engines({
      staging: join(this.#engineDir, '.staging'),
      adopt: 'queued',
      builds: () => this.#builds(),
      scan: () => this.#scanEngines(),
      select: (build, action, signal) => this.#select(build, action, signal),
    })
    this.#life.onChange(() => this.#changed())
  }

  get #engineDir() {
    return join(this.#dir, 'engines')
  }

  /** Reads what is kept and installed, then looks for updates in the background. */
  async start(): Promise<void> {
    this.#saved = { ...((await readJson(join(this.#dir, 'library.json'))) as Saved | null) }
    this.#saved.release = releaseFor(this.#saved.release, this.#os)
    this.#selected = this.#saved.engine
    const saved = readCatalog(await readJson(join(this.#dir, 'catalog.json')))
    const shown = newest(readCatalog(await readJson(bundled)), saved)
    if (shown) {
      this.#catalog = shown
      this.#catalogFrom = shown === saved ? 'saved' : 'bundled'
    }
    await Promise.all([this.#check(), this.#life.start()])
    this.#hooks.downloads.onProgress((d) => {
      if (d.file.startsWith(this.#hooks.models.dir + sep)) this.#changed()
    })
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
    const dir = this.#selected
    return dir && this.#engines.some((e) => e.dir === dir) ? serverIn(join(this.#engineDir, dir)) : null
  }

  state(): LibraryState {
    return {
      items: [...this.#life.state().items, ...this.#catalog.items.filter((i) => !i.hidden).map((i) => this.#modelItem(i))],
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

  /** A model that needs only shared files has no primary file. Its cancellation id is the request's, never the other model's. */
  #request(item: CatalogItem, part: DownloadInfo): Pick<DownloadInfo, 'id' | 'group'> | undefined {
    if (part.state === 'cancelled') return
    const owns = (group: string) => group.lastIndexOf(':') === item.id.length && group.startsWith(item.id)
    if (part.group && owns(part.group)) return part
    const shared = part.shared?.find((r) => owns(r.group))
    if (shared) return shared
    if (!part.group && item.files.some((f) => this.#fileOf(item, f.path) === part.file)) return part
  }

  /** How an item stands, from the queue's downloads of its files (`targets`, with their sizes) and what is on disk. */
  #status(
    item: CatalogItem,
    installed: boolean,
    targets: { file: string; size: number }[],
  ): Pick<LibraryItem, 'state' | 'progress' | 'problem' | 'detail' | 'paused'> {
    if (this.#registering.has(item.id)) return { state: 'downloading' }
    const own = this.#hooks.downloads.list().filter((d) => targets.some((t) => t.file === d.file) && this.#request(item, d))
    const failed = own.find((d) => d.state === 'failed' && !this.#present.has(d.file))
    const problem = this.#failed.get(item.id) ?? failed?.problem
    const paused = own.some((d) => d.state === 'paused')
    const running = own.filter(active)
    if (running.length && (!problem || paused)) {
      const total = targets.reduce((sum, t) => sum + t.size, 0)
      const have = targets.reduce(
        (sum, t) => sum + (this.#present.has(t.file) ? t.size : (running.find((d) => d.file === t.file)?.bytes ?? 0)),
        0,
      )
      const bytesPerSecond =
        paused || failed ? 0 : running.reduce((sum, d) => sum + (d.state === 'running' ? (d.bytesPerSecond ?? 0) : 0), 0)
      return {
        state: 'downloading',
        ...(paused && { paused }),
        progress: {
          fraction: total ? Math.min(1, have / total) : 0,
          ...(bytesPerSecond > 0 && have < total ? { bytesPerSecond, etaSeconds: (total - have) / bytesPerSecond } : {}),
        },
      }
    }
    if (installed) return { state: 'installed' }
    if (!problem) return { state: 'available' }
    // The item's size counts incomplete files in full. Preserve the share already saved for a retry.
    let size = 0
    let kept = 0
    for (const target of targets) {
      if (this.#present.has(target.file)) continue
      size += target.size
      const part = own.find((d) => d.file === target.file && d.state === 'failed')
      if (part && part.bytes < target.size) kept += part.bytes
    }
    return {
      state: 'failed',
      problem,
      ...(failed && failed.problem === problem && failed.detail && { detail: failed.detail }),
      ...(kept && { progress: { fraction: kept / size } }),
    }
  }

  #builds(): EngineBuild[] {
    const release = this.#saved.release
    const assets = new Map(release?.assets.map((asset) => [variantOf(asset.name, this.#os)!, asset]))
    const variants = new Set([...assets.keys(), ...this.#engines.map((e) => e.variant)])
    return [...variants].map((variant): EngineBuild => {
      const versions = this.#engines.filter((e) => e.variant === variant)
      const installed = versions[0]
      const selected = versions.find((e) => e.dir === this.#selected)
      const asset = assets.get(variant)
      const update = !!(installed && asset && release && newer(release.tag, installed.tag))
      const target = !installed || update ? `${release!.tag}-${variant}` : installed.dir
      const { name, tip } = variantName(variant)
      const build: EngineBuild = {
        item: {
          id: `engine:${variant}`,
          kind: 'engine',
          name: `MOSS 引擎 ${(installed?.tag ?? release!.tag).replace(/^v/i, '')}`,
          note: name,
          tip: tip + (update ? `；可更新至 ${release!.tag.replace(/^v/i, '')}` : ''),
          ...(selected && selected === installed ? { active: true } : {}),
          ...(selected && selected !== installed ? { problem: `新版尚未启用，仍在使用 ${selected.tag}` } : {}),
          ...(variant === this.#recommended ? { recommended: true } : {}),
        },
        dir: join(this.#engineDir, target),
        installed: versions.map((e) => join(this.#engineDir, e.dir)),
        files: [],
        update,
        prepare,
        // Windows cannot move a folder while the test server is still exiting.
        test: (dir) => this.#hooks.test(serverIn(dir)),
      }
      if (asset && release && target === `${release.tag}-${variant}`) {
        if (!asset.sha256 || !/^[a-f0-9]{64}$/i.test(asset.sha256)) build.unavailable = '该引擎包缺少校验值，无法安装'
        else {
          build.groupName = `MOSS 引擎 ${release.tag.replace(/^v/i, '')}（${name}）`
          build.files.push({
            urls: [asset.url],
            file: `engines/.downloads/${asset.name}`,
            into: 'data',
            name: build.groupName,
            size: asset.size,
            sha256: asset.sha256,
          })
        }
      }
      return build
    })
  }

  #modelItem(item: CatalogItem): LibraryItem {
    const targets = this.#plan(item).flatMap((i) => i.files.map((f) => ({ file: this.#fileOf(i, f.path), size: f.size })))
    // A DiT already on disk can still need the tokenizer, a text encoder or a VAE.
    const missing = targets.filter((t) => !this.#present.has(t.file))
    const installed = missing.length === 0
    return {
      id: item.id,
      kind: item.kind,
      name: item.name,
      ...(item.kind === 'model' && { repo: item.repo, family: 'moss-image' }),
      ...(item.note ? { note: item.note } : {}),
      size: (installed ? item.files : missing).reduce((sum, f) => sum + f.size, 0),
      ...this.#status(item, installed, targets),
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
  }

  /** Publish one complete snapshot, newest version first, without disturbing a server that's still running. */
  async #scanEngines(): Promise<void> {
    const engines = []
    const entries = await readdir(this.#engineDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries) {
      const match = /^(v?[\d.]+(?:-[\w.]+?)?)-(cu1[23](?:-sm7[05])?(?:-system-cuda)?)$/.exec(entry.name)
      if (entry.isDirectory() && match && (await hasServer(join(this.#engineDir, entry.name)))) {
        engines.push({ dir: entry.name, tag: match[1]!, variant: match[2]! })
      }
    }
    this.#engines = engines.sort((a, b) => (newer(a.tag, b.tag) ? -1 : newer(b.tag, a.tag) ? 1 : 0))
  }

  async #select(build: EngineBuild, action: 'install' | 'use' | 'remove', signal: EngineInstall['signal']): Promise<void> {
    const variant = build.item.id.slice('engine:'.length)
    const previous = this.#saved.engine
    const current = this.#engines.find((e) => e.dir === previous)
    let next: string | undefined
    if (action === 'remove') {
      if (current?.variant !== variant) return
      next = this.#engines.find((e) => e.variant !== variant)?.dir
    } else {
      // Only the first installation and an update of the selected variant take over automatically.
      if (action === 'install' && current && current.variant !== variant) return
      const target = action === 'install' ? basename(build.dir) : undefined
      next = this.#engines.find((e) => e.variant === variant && (!target || e.dir === target))?.dir
      if (!next) throw new Error('这个引擎还没有安装')
    }

    signal.throwIfAborted()
    this.#selected = next
    try {
      await this.#hooks.engineChanged(signal)
      signal.throwIfAborted()
      this.#saved.engine = next
      await this.#save()
      signal.throwIfAborted()
    } catch (error) {
      this.#selected = previous
      try {
        if (this.#saved.engine !== previous) {
          this.#saved.engine = previous
          await this.#save()
        }
      } finally {
        await this.#hooks.engineChanged()
      }
      throw error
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
    if (id.startsWith('engine:')) return this.#life.download(id)
    if (this.#registering.has(id)) return
    const registration: Registration = { cancelled: false }
    this.#registering.set(id, registration)
    this.#failed.delete(id)
    void this.#downloadModel(id, registration)
      .catch((error: unknown) => {
        if (registration.cancelled) return
        const message = error instanceof Error ? error.message : String(error)
        this.#hooks.log(`download of ${id} failed: ${message}`, 'error')
        this.#failed.set(id, message)
      })
      .finally(() => {
        this.#registering.delete(id)
        if (registration.cancelled && registration.group) this.#withdraw(registration.group)
        this.#changed()
      })
  }

  /** The item and what it needs that is not there: its configs, and a text encoder and VAE unless one of that kind is. */
  #plan(item: CatalogItem, kept = this.#kept()): CatalogItem[] {
    const needs = (item.needs ?? []).flatMap((need) => this.#catalog.items.filter((i) => i.id === need))
    const has = (i: CatalogItem) => i.files.every((f) => kept(this.#fileOf(i, f.path)))
    const hasKind = (kind: string) => this.#catalog.items.some((i) => i.kind === kind && !i.hidden && has(i))
    return [...needs.filter((n) => !has(n) && (n.hidden || !hasKind(n.kind))), item]
  }

  /**
   * Whether a catalog file is there to stay: there whole, and not done as a part of a download still under way, which
   * deletes it when cancelled unless another download asked for it too. Ungrouped files stand alone; the group
   * being resumed already owns its completed parts and need not ask for them again.
   */
  #kept(list = this.#hooks.downloads.list(), resuming?: string): (file: string) => boolean {
    const live = new Set<string>()
    for (const d of list) {
      if (!active(d)) continue
      if (d.group && d.group !== resuming) live.add(d.group)
      for (const r of d.shared ?? []) if (r.group !== resuming) live.add(r.group)
    }
    const held = new Set<string>()
    for (const d of list) if (d.state === 'done' && d.group && live.has(d.group)) held.add(d.file)
    return (file) => this.#present.has(file) && !held.has(file)
  }

  /**
   * Queues the files an item needs that are not there to stay; the library lists each one as it comes in. A file another
   * download holds done is asked for too, so the queue keeps it for this one if that one is cancelled.
   */
  async #downloadModel(id: string, registration: Registration): Promise<void> {
    const item = this.#catalog.items.find((i) => i.id === id)
    if (!item) throw new Error('列表中已没有此项')
    // A fresh group on resume would be a second requester, keeping the files alive after this item is cancelled.
    const list = this.#hooks.downloads.list()
    const current = list.find((d) => (active(d) || d.state === 'failed') && this.#request(item, d))
    const existing = current && this.#request(item, current)?.group
    const kept = this.#kept(list, existing)
    const group = { id: existing ?? `${item.id}:${randomUUID()}`, name: item.name }
    registration.group = group.id
    for (const owner of this.#plan(item, kept)) {
      for (const file of owner.files) {
        if (registration.cancelled) return
        const path = this.#fileOf(owner, file.path)
        if (kept(path)) continue
        const part = list.find((d) => d.file === path)
        if (part && this.#request(item, part) && (part.state === 'running' || part.state === 'queued' || this.#present.has(path))) continue
        const one = owner.files.length === 1 && !owner.hidden
        registration.awaiting = path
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
        delete registration.awaiting
      }
    }
  }

  /** The queue can publish a file before enqueue resolves. Withdraw immediately once the last request is visible. */
  #withdraw(group: string, awaiting?: string): boolean {
    for (const part of this.#hooks.downloads.list()) {
      if (part.state === 'cancelled') continue
      if (awaiting && (part.file !== awaiting || part.state === 'paused' || part.state === 'failed')) continue
      const request = part.group === group ? part : part.shared?.find((r) => r.group === group)
      if (!request) continue
      this.#hooks.downloads.cancel(request.id)
      return true
    }
    return false
  }

  cancel(id: string): void {
    if (id.startsWith('engine:')) return this.#life.cancel(id)
    const pending = this.#registering.get(id)
    if (pending) {
      if (pending.cancelled) return
      pending.cancelled = true
      if (pending.group && this.#withdraw(pending.group, pending.awaiting)) delete pending.group
      return
    }
    const item = this.#catalog.items.find((i) => i.id === id)
    if (!item) return
    const own = this.#hooks.downloads.list().filter((d) => this.#request(item, d))
    const part = own.find(active) ?? own.find((d) => d.state === 'failed')
    const request = part && this.#request(item, part)
    if (request) this.#hooks.downloads.cancel(request.id)
  }

  /** Deletes an installed engine. Models are removed from the app's model library, which holds them. */
  async remove(id: string): Promise<void> {
    if (!id.startsWith('engine:')) throw new Error('在「模型库」中删除模型')
    await this.#life.remove(id)
  }

  use(id: string): Promise<void> {
    return this.#life.use(id)
  }

  async refresh(): Promise<void> {
    const failed = (await Promise.all([this.#checkCatalog(), this.#checkRelease()])).filter(Boolean)
    this.#problem = failed.length ? failed.join('；') : undefined
    await Promise.all([this.#check(), this.#life.refresh()])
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
      const release = releaseFor(await latestRelease(this.#hooks.net), this.#os)
      if (!release) throw new Error('引擎版本号无效')
      // An interrupted update must be recoverable with the same filenames and hashes after a restart.
      if (this.#saved.release?.assets.some((a) => this.#life.busy(`engine:${variantOf(a.name, this.#os)}`))) return undefined
      this.#saved.release = release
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
