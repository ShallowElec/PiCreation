import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DownloadInfo, Library, LibraryItem, LibraryState, PluginContext } from '@picreation/plugin-api'
import { AUDIO_VERSION, TELA_VERSION, VERSION, type Asset, type Build, type Choices, type LocalEngine } from './release.ts'
import { names } from './server.ts'
import { executable, unpack } from './unpack.ts'

export interface Installation {
  dir: string
  build: Build
}

type Host = Pick<PluginContext, 'dataDir' | 'downloads' | 'archive' | 'process' | 'log'>
interface Attempt {
  group: string
  files: Asset[]
  completed: number
  stop: AbortController
  resuming?: boolean
}
interface Entry {
  id: string
  engine: Installation
  installed: boolean
  problem?: string
  attempt?: Attempt
  retry?: string
}

const releases = {
  multimodal: { repo: 'KittenML/multimodal.cpp', version: VERSION },
  tela: { repo: 'sfumato-ai/tela', version: TELA_VERSION },
  'audio-cpp': { repo: '0xShug0/audio.cpp', version: AUDIO_VERSION },
}
const live = (d: DownloadInfo) => d.state === 'running' || d.state === 'queued' || d.state === 'paused'
const saved = (path: string) =>
  readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })

/** The queue checked these bytes in an earlier session; they may have been replaced while the app was closed. */
async function verify(path: string, asset: Asset, signal: AbortSignal, name: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  if (hash.digest('hex') !== asset.sha256) throw new Error(`${name} 安装包校验失败，请重新下载`)
}

export class Engines implements Library {
  readonly #ctx: Host
  readonly #id: LocalEngine
  readonly #name: string
  readonly #root: string
  readonly #unsupported?: string
  readonly #change: (next: Installation | undefined) => Promise<void>
  readonly #entries = new Map<string, Entry>()
  readonly #listeners = new Set<() => void>()
  #selected?: Entry
  #off?: () => void
  #disposed = false
  #changes = Promise.resolve()

  constructor(ctx: Host, choices: Choices, change: (next: Installation | undefined) => Promise<void>, id: LocalEngine) {
    this.#ctx = ctx
    this.#id = id
    const { version } = releases[id]
    this.#name = `${names[id]} ${version}`
    this.#root = join(ctx.dataDir, id, 'engines')
    this.#unsupported = choices.unsupported
    this.#change = change
    for (const build of choices.builds) {
      const id = `engine:${build.variant}`
      const dir = join(this.#root, `${version}-${build.variant}`)
      this.#entries.set(id, { id, engine: { dir, build }, installed: false })
    }
  }

  async start(): Promise<void> {
    if (this.#off || this.#disposed) return
    await rm(join(this.#root, '.staging'), { recursive: true, force: true })
    await this.refresh()
    if (this.#disposed) return
    this.#off = this.#ctx.downloads.onProgress((d) => {
      if (!d.group) return
      for (const entry of this.#entries.values()) {
        if (entry.attempt?.group === d.group) this.#changed()
        // A failed download can be retried or discarded in the shared queue as well as in the engine library.
        else if (entry.retry === d.group && (live(d) || d.state === 'cancelled')) this.#begin(entry, d.group)
      }
    })
    for (const entry of this.#entries.values()) {
      if (entry.installed) continue
      // Completed downloads stay in the queue's history, even after an uninstall. Only an open request counts.
      const group = await saved(`${entry.engine.dir}.pending`)
      if (group && this.#ctx.downloads.list().some((d) => d.group === group && this.#asset(entry, d))) this.#begin(entry, group)
    }
  }

  current(): Installation | undefined {
    return this.#selected?.engine
  }

  dispose(): void {
    this.#disposed = true
    this.#off?.()
    this.#listeners.clear()
    for (const entry of this.#entries.values()) entry.attempt?.stop.abort()
  }

  onChange(listener: () => void): () => void {
    if (!this.#disposed) this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed() {
    for (const listener of this.#listeners) listener()
  }

  state(): LibraryState {
    const items = Array.from(this.#entries.values(), (entry): LibraryItem => {
      const { id, attempt, problem, installed } = entry
      const { build } = entry.engine
      const item: LibraryItem = {
        id,
        kind: 'engine',
        name: this.#name,
        note: build.note,
        tip: build.tip,
        recommended: build.recommended,
        state: installed ? 'installed' : problem ? 'failed' : 'available',
        ...(entry === this.#selected ? { active: true } : {}),
        ...(problem ? { problem } : {}),
      }
      if (installed && !attempt) return item
      const files = attempt?.files ?? build.files
      const size = files.reduce((sum, file) => sum + file.size, 0)
      item.size = size
      if (attempt) {
        const parts = this.#parts(attempt)
        // The user can clear a completed group while the CLI probe is deciding whether it needs another file.
        const bytes = files.reduce((sum, file, i) => {
          if (i < attempt.completed) return sum + file.size
          const part = parts.find((d) => d.file === this.#archive(file))
          return sum + Math.min(file.size, part?.bytes ?? 0)
        }, 0)
        const speed = parts.reduce((sum, d) => sum + (d.state === 'running' ? (d.bytesPerSecond ?? 0) : 0), 0)
        item.state = 'downloading'
        if (parts.some((d) => d.state === 'paused')) item.paused = true
        item.progress = { fraction: bytes / size, ...(speed ? { bytesPerSecond: speed, etaSeconds: (size - bytes) / speed } : {}) }
      }
      return item
    })
    return { items, ...(this.#unsupported ? { unsupported: this.#unsupported } : {}) }
  }

  #parts(attempt: Attempt) {
    return this.#ctx.downloads.list().filter((d) => d.group === attempt.group)
  }

  #relative(asset: Asset) {
    return `${this.#id}/downloads/${asset.name}`
  }

  #request(entry: Entry, attempt: Attempt, asset: Asset) {
    const { repo, version } = releases[this.#id]
    return this.#ctx.downloads.enqueue({
      urls: [`https://github.com/${repo}/releases/download/${version}/${asset.name}`],
      into: 'data',
      file: this.#relative(asset),
      name: asset.name,
      size: asset.size,
      sha256: asset.sha256,
      group: { id: attempt.group, name: `${this.#name}（${entry.engine.build.note}）` },
    })
  }

  download(id: string): void {
    const entry = this.#entries.get(id)
    if (!entry || this.#disposed || entry.installed) return
    const { attempt } = entry
    if (!attempt) return this.#begin(entry)
    if (attempt.resuming || attempt.stop.signal.aborted) return
    const paused = this.#parts(attempt).filter((d) => d.state === 'paused')
    if (!paused.length) return
    attempt.resuming = true
    void Promise.all(paused.map((d) => this.#request(entry, attempt, this.#asset(entry, d)!)))
      .catch((error: unknown) => {
        if (entry.attempt === attempt && !attempt.stop.signal.aborted) this.#fail(entry, error)
      })
      .finally(() => {
        attempt.resuming = false
        this.#changed()
      })
  }

  cancel(id: string): void {
    this.#entries.get(id)?.attempt?.stop.abort()
  }

  #archive(asset: Asset) {
    return join(this.#ctx.dataDir, this.#relative(asset))
  }

  #asset(entry: Entry, part: DownloadInfo) {
    const { files, runtime } = entry.engine.build
    return runtime && this.#archive(runtime) === part.file ? runtime : files.find((file) => this.#archive(file) === part.file)
  }

  #begin(entry: Entry, previous?: string) {
    if (this.#disposed || entry.attempt || entry.installed) return
    const { files, runtime } = entry.engine.build
    const attempt: Attempt = { group: previous ?? randomUUID(), files: [...files], completed: 0, stop: new AbortController() }
    if (runtime && this.#parts(attempt).some((d) => d.file === this.#archive(runtime))) attempt.files.push(runtime)
    entry.attempt = attempt
    entry.problem = entry.retry = undefined
    this.#changed()
    void this.#install(entry, attempt, previous === undefined)
      .catch((error: unknown) => {
        if (!attempt.stop.signal.aborted) this.#fail(entry, error)
      })
      .finally(() => {
        entry.attempt = undefined
        if (attempt.stop.signal.aborted) entry.problem = undefined
        this.#changed()
      })
  }

  #fail(entry: Entry, error: unknown) {
    this.#ctx.log(`${names[this.#id]} ${entry.id}: ${String(error)}`, 'error')
    entry.problem =
      (error as NodeJS.ErrnoException)?.code === 'ENOSPC'
        ? '磁盘空间不足，请腾出空间后重试'
        : error instanceof Error && /\p{Script=Han}/u.test(error.message)
          ? error.message
          : `${names[this.#id]} 安装失败，请检查网络、磁盘空间及日志后重试`
  }

  async #fetch(entry: Entry, attempt: Attempt, files: Asset[]) {
    const { downloads } = this.#ctx
    const { signal } = attempt.stop
    const parts = this.#parts(attempt)
    if (parts.some((d) => d.state === 'cancelled')) attempt.stop.abort()
    signal.throwIfAborted()
    const ids: string[] = []
    const cancel = () => {
      // The kernel cancels all members together. Closing the app only detaches this installer.
      if (!this.#disposed && ids.length) downloads.cancel(ids[0]!)
    }
    try {
      for (const file of files) {
        const queued = parts.find((d) => d.file === this.#archive(file))
        ids.push(queued?.id ?? (await this.#request(entry, attempt, file)))
        // An early cancel must reach the queue after it has assigned the id.
        if (signal.aborted || (files.length > 1 && this.#parts(attempt).some((d) => d.state === 'cancelled'))) break
      }
      if (this.#disposed) signal.throwIfAborted()
      if (signal.aborted) cancel()
      else signal.addEventListener('abort', cancel, { once: true })
      await Promise.all(ids.map((id) => downloads.finished(id)))
    } catch (error) {
      signal.removeEventListener('abort', cancel)
      const now = this.#parts(attempt)
      if (now.some((d) => d.state === 'cancelled')) attempt.stop.abort()
      if (!this.#disposed && ids.length && now.some(live)) {
        if (!signal.aborted) cancel()
        // A group cancellation settles one part at a time. Do not let a new install reuse one still being removed.
        await Promise.allSettled(now.filter(live).map((d) => downloads.finished(d.id)))
      } else if (!signal.aborted && now.some((d) => d.state === 'failed')) {
        // The queue can still resume a failed part. Keep its verified siblings until the group is retried or cancelled.
        entry.retry = attempt.group
      }
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
    signal.throwIfAborted()
    attempt.completed += files.length
    for (const file of files) {
      const path = this.#archive(file)
      if (parts.some((d) => d.file === path && d.state === 'done')) await verify(path, file, signal, names[this.#id])
    }
  }

  async #clean(path: string, recursive = false) {
    await rm(path, { recursive, force: true }).catch((error: unknown) => {
      this.#ctx.log(`${names[this.#id]} cleanup: ${String(error)}`, 'warn')
    })
  }

  async #install(entry: Entry, attempt: Attempt, fresh: boolean) {
    const { build, dir } = entry.engine
    const { signal } = attempt.stop
    const pending = `${dir}.pending`
    const stage = join(this.#root, '.staging', randomUUID())
    try {
      if (fresh) {
        await mkdir(this.#root, { recursive: true })
        await writeFile(pending, attempt.group)
      }
      await this.#fetch(entry, attempt, attempt.files)
      await mkdir(stage, { recursive: true })
      const runtime = async () => {
        if (!build.runtime) throw new Error('未找到与此版本匹配的 CUDA 运行库，请检查引擎版本')
        if (!attempt.files.includes(build.runtime)) {
          attempt.files.push(build.runtime)
          await this.#fetch(entry, attempt, [build.runtime])
        }
        return this.#archive(build.runtime)
      }
      await unpack(
        this.#ctx,
        build,
        build.files.map((file) => this.#archive(file)),
        stage,
        runtime,
        signal,
        this.#id,
      )
      await this.#serial(async () => {
        signal.throwIfAborted()
        // A damaged installation without its executable is not offered for removal, so a fresh install repairs it.
        if (!statSync(executable(dir, this.#id), { throwIfNoEntry: false })?.isFile()) await rm(dir, { recursive: true, force: true })
        await rename(stage, dir)
        entry.installed = true
        try {
          await this.#select(entry, signal)
        } catch (error) {
          // A failed start can be retried with 使用, without downloading the same build again.
          if (signal.aborted && !this.#disposed) {
            await rm(dir, { recursive: true, force: true })
            entry.installed = false
          }
          throw error
        }
      })
    } finally {
      await this.#clean(stage, true)
      if (!this.#disposed && !entry.retry) {
        await this.#clean(pending)
        for (const file of attempt.files) await this.#clean(this.#archive(file))
      }
    }
  }

  /** Starting servers and committing the selection cannot overlap, even if two downloads finish at once. */
  #serial(work: () => Promise<void>): Promise<void> {
    const run = async () => {
      if (this.#disposed) return
      try {
        await work()
      } finally {
        this.#changed()
      }
    }
    return (this.#changes = this.#changes.then(run, run))
  }

  async #select(next?: Entry, signal?: AbortSignal) {
    const active = join(this.#root, 'active')
    const temp = `${active}.${randomUUID()}`
    try {
      await writeFile(temp, next?.id ?? '', { flag: 'wx' })
      signal?.throwIfAborted()
      if (this.#disposed) return
      await this.#change(next?.engine)
      if (this.#disposed) return
      try {
        signal?.throwIfAborted()
        await rename(temp, active)
      } catch (error) {
        await this.#change(this.current())
        throw error
      }
      this.#selected = next
      if (next) next.problem = undefined
    } finally {
      await this.#clean(temp)
    }
  }

  use(id: string): Promise<void> {
    const restart = this.#selected?.id === id
    return this.#serial(async () => {
      const entry = this.#entries.get(id)
      if (!entry?.installed || entry.attempt) throw new Error('请先完成引擎安装')
      if (!restart && entry === this.#selected) return
      try {
        await this.#select(entry)
      } catch (error) {
        this.#fail(entry, error)
        throw error
      }
    })
  }

  remove(id: string): Promise<void> {
    return this.#serial(async () => {
      const entry = this.#entries.get(id)
      if (!entry?.installed || entry.attempt) throw new Error('请选择已安装的引擎')
      if (entry === this.#selected) await this.#select(undefined)
      if (this.#disposed) return
      await rm(`${entry.engine.dir}.pending`, { force: true })
      await rm(entry.engine.dir, { recursive: true, force: true })
      entry.installed = false
      entry.problem = undefined
    })
  }

  refresh(): Promise<void> {
    return this.#serial(async () => {
      const active = await saved(join(this.#root, 'active'))
      for (const entry of this.#entries.values()) {
        entry.installed = !!statSync(executable(entry.engine.dir, this.#id), { throwIfNoEntry: false })?.isFile()
      }
      const selected = active ? this.#entries.get(active) : undefined
      this.#selected = selected?.installed ? selected : undefined
    })
  }
}
