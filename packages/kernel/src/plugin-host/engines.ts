import { lstatSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  DownloadInfo,
  EngineBuild,
  EngineHost,
  EngineLibrary,
  EnginePlan,
  LibraryItem,
  LibraryState,
  PluginServices,
} from '@picreation/plugin-api'
import { worded } from '../shared/reason.ts'
import { EngineTransfer, marker, owned } from './engineTransfer.ts'

const update = (b: EngineBuild) => b.update ?? (!!b.installed.length && !!b.files.length && !b.installed.includes(b.dir))
const present = (path: string) => !!lstatSync(path, { throwIfNoEntry: false })
const remove = (path: string) => rm(path, { recursive: true, force: true })
const checking = (dir: string) => join(dir, '.checking')
const inactive = (dir: string) => join(dir, '.inactive')

/** The host owns transfers, staging and publication. Only the plugin knows the native release layout and how to switch servers. */
export function engineService(host: EngineHost, mask = (text: string) => text): PluginServices['engines'] {
  const safe = (text: string) =>
    mask(text).replace(
      /https?:\/\/[^\s「」]+|(?:authorization[:=\s]+(?:(?:bearer|basic)\s+)?|(?:bearer|api[_-]?key|token|password)[:=\s]+)[^\s,;]+/gi,
      '••••',
    )
  return (plan) => new Engines(host, plan, safe)
}

class Engines implements EngineLibrary {
  readonly #plan: EnginePlan
  readonly #host: EngineHost
  readonly #safe: (text: string) => string
  readonly #listeners = new Set<() => void>()
  readonly #transfers = new Map<string, EngineTransfer>()
  readonly #failures = new Map<string, Pick<LibraryItem, 'problem' | 'detail'>>()
  readonly #uses = new Map<string, Promise<void>>()
  readonly #stop = new AbortController()
  #changing?: string
  #tail = Promise.resolve()
  #opening?: Promise<void>
  #off?: () => void

  constructor(host: EngineHost, plan: EnginePlan, safe: (text: string) => string) {
    this.#host = host
    this.#plan = plan
    this.#safe = safe
  }

  #build(id: string) {
    return this.#plan.builds().find((b) => b.item.id === id)
  }

  start(): Promise<void> {
    return (this.#opening ??= this.#serial(() => this.#open()))
  }

  async #open() {
    const { dataDir, downloads } = this.#host
    const { staging, adopt } = this.#plan
    await remove(owned(dataDir, staging))
    // A same-folder upgrade cannot rename two directories atomically. Recover the one interrupted move before scanning.
    for (const build of this.#plan.builds()) {
      const dir = owned(dataDir, build.dir)
      const backup = `${dir}.previous`
      if (present(checking(dir)) && present(`${dir}.pending`)) await remove(dir)
      if (present(backup)) {
        if (!present(dir)) await rename(backup, dir)
        else await this.#clean(backup)
      }
    }
    await this.#plan.scan()
    if (this.#stop.signal.aborted) return
    const wanted = new Map<string, string>()
    for (const b of this.#plan.builds()) {
      if (b.installed.includes(b.dir) && present(inactive(b.dir))) {
        this.#failures.set(b.item.id, { problem: '此版本尚未启用，请重试' })
      }
      const id = await marker(owned(dataDir, `${b.dir}.pending`))
      if (id) wanted.set(b.item.id, id)
    }
    if (this.#stop.signal.aborted) return
    this.#off = downloads.onProgress((row) => {
      for (const transfer of this.#transfers.values()) {
        if (transfer.hear(row)) {
          this.#changed()
          return
        }
      }
      if (!adopt || row.state === 'cancelled') return
      const b = this.#plan.builds().find((b) => b.files.some((f) => join(dataDir, f.file) === row.file))
      if (b && !this.busy(b.item.id) && (!b.installed.length || update(b))) this.#begin(b, row.group, [row])
    })
    const queued = downloads.list()
    for (const b of this.#plan.builds()) {
      const group = wanted.get(b.item.id)
      const files = b.companion ? [...b.files, b.companion] : b.files
      const rows = queued.filter(
        (d) =>
          ((group && d.group === group) || (adopt && (!group || !d.group) && d.state !== 'cancelled')) &&
          files.some((f) => join(dataDir, f.file) === d.file),
      )
      const loose = adopt === 'archives' && b.files.length > 0 && b.files.every((f) => present(owned(dataDir, f.file)))
      const resume = rows.some((d) => d.state !== 'done' || present(d.file))
      if ((!b.installed.length || update(b)) && (resume || loose)) this.#begin(b, group ?? rows[0]?.group, rows, loose)
      else if (group) {
        await this.#clean(`${b.dir}.pending`)
        for (const d of rows) if (d.state === 'done') await this.#clean(owned(dataDir, d.file))
      }
    }
  }

  dispose() {
    this.#stop.abort()
    this.#off?.()
    this.#listeners.clear()
    for (const transfer of this.#transfers.values()) transfer.stop(true)
  }

  onChange(listener: () => void) {
    if (!this.#stop.signal.aborted) this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed() {
    for (const listener of this.#listeners) listener()
  }

  busy(id: string) {
    return this.#transfers.has(id) || this.changing(id)
  }

  changing(id: string) {
    return this.#changing === id
  }

  state(): LibraryState {
    return { items: this.#plan.builds().map((b) => this.#item(b)) }
  }

  #item(build: EngineBuild): LibraryItem {
    const { item, installed, files } = build
    const transfer = this.#transfers.get(item.id)
    if (this.#uses.has(item.id) && (this.#failures.has(item.id) || item.problem)) return { ...item, state: 'downloading' }
    const failure = transfer?.failure
    if (transfer && !failure) return { ...item, state: 'downloading', ...transfer.progress() }
    const problem = failure ? this.#issue(new Error(failure.problem ?? '下载失败，请重试'), failure.detail) : this.#failures.get(item.id)
    const state = installed.length ? (update(build) ? 'update' : 'installed') : problem ? 'failed' : 'available'
    const size = state === 'installed' ? 0 : files.reduce((n, f) => n + f.size, 0)
    return { ...item, state, ...(size ? { size } : {}), ...problem }
  }

  #issue(error: unknown, detail?: string) {
    const reason = worded(error)
    const extra = detail ?? reason.detail
    return { problem: this.#safe(reason.message), ...(extra ? { detail: this.#safe(extra) } : {}) }
  }

  #fail(id: string, error: unknown) {
    const issue = this.#issue(error)
    this.#failures.set(id, issue)
    this.#host.log?.(`${id}: ${issue.problem}${issue.detail ? ` (${issue.detail})` : ''}`, 'error')
    return new Error(issue.problem)
  }

  download(id: string) {
    if (this.#stop.signal.aborted || this.changing(id)) return
    const pending = this.#transfers.get(id)
    if (pending) return pending.resume()
    const build = this.#build(id)
    if (!build) return
    if (build.installed.length && !update(build)) {
      // A previously refused service can be started again without downloading or unpacking its build a second time.
      if (this.#failures.has(id) || build.item.problem) void this.use(id).catch(() => this.#changed())
      return
    }
    this.#begin(build)
  }

  #begin(build: EngineBuild, group?: string, rows?: DownloadInfo[], loose?: boolean) {
    const { id } = build.item
    if (this.busy(id) || this.#stop.signal.aborted) return
    let transfer: EngineTransfer
    try {
      if (build.unavailable) throw new Error(build.unavailable)
      if (!build.files.length) return
      owned(this.#host.dataDir, build.dir)
      transfer = new EngineTransfer(this.#host, build, () => this.#changed(), group, rows, loose)
    } catch (error) {
      this.#fail(id, error)
      this.#changed()
      return
    }
    this.#failures.delete(id)
    this.#transfers.set(id, transfer)
    this.#changed()
    void transfer
      .run(this.#plan, (source) => this.#serial(() => this.#publish(transfer, source), id))
      .catch((error: unknown) => {
        if (!transfer.signal.aborted) this.#fail(id, error)
      })
      .finally(() => {
        this.#transfers.delete(id)
        this.#changed()
      })
  }

  cancel(id: string) {
    this.#transfers.get(id)?.stop()
  }

  /** Downloads can run together, but switching the active service, scanning and changing its files must be serialized. */
  #serial(work: () => Promise<void>, id?: string) {
    const run = async () => {
      if (this.#stop.signal.aborted) return
      this.#changing = id
      try {
        await work()
      } finally {
        this.#changing = undefined
        this.#changed()
      }
    }
    return (this.#tail = this.#tail.then(run, run))
  }

  async #clean(path: string) {
    await remove(path).catch((error: unknown) => this.#host.log?.(`引擎文件清理失败：${this.#issue(error).problem}`, 'warn'))
  }

  async #publish({ build, signal }: EngineTransfer, source: string) {
    const { dir } = build
    const plan = this.#plan
    const backup = `${dir}.previous`
    signal.throwIfAborted()
    plan.guard?.(build, 'install')
    if (build.test) await writeFile(checking(source), '', { flag: 'wx' })
    if (plan.select) await writeFile(inactive(source), '', { flag: 'wx' })
    const previous = present(dir)
    if (previous) await rename(dir, backup)
    let published = false,
      tested = false
    try {
      signal.throwIfAborted()
      await rename(source, dir)
      published = true
      if (build.test) {
        await build.test(dir, signal)
        await rm(checking(dir))
      }
      await plan.scan()
      signal.throwIfAborted()
      tested = true
      await plan.select?.(build, 'install', signal)
    } catch (error) {
      // A healthy but inactive candidate can be retried. A broken one must never displace a working version.
      if (!tested || signal.aborted || previous) {
        if (published) await remove(dir)
        if (previous) await rename(backup, dir)
        await plan.scan()
      }
      throw error
    }
    if (plan.select) await this.#clean(inactive(dir))
    if (previous) await this.#clean(backup)
    await this.#prune(build)
  }

  async #prune(build: EngineBuild) {
    let changed = false
    for (const dir of build.installed) {
      if (dir === build.dir || this.#plan.keep?.(dir)) continue
      await this.#clean(owned(this.#host.dataDir, dir))
      changed = true
    }
    if (changed) await this.#plan.scan()
  }

  prune(id: string) {
    return this.#serial(async () => {
      const b = this.#build(id)
      if (b?.installed.includes(b.dir)) await this.#prune(b)
    }, id)
  }

  use(id: string) {
    const already = this.#uses.get(id)
    if (already) return already
    const use = this.#serial(async () => {
      const build = this.#build(id)
      if (!build?.installed.length || this.#transfers.has(id)) throw new Error('请先完成引擎安装')
      try {
        await this.#plan.select?.(build, 'use', this.#stop.signal)
        this.#failures.delete(id)
        if (build.installed.includes(build.dir)) {
          await this.#clean(inactive(build.dir))
          await this.#prune(build)
        }
      } catch (error) {
        throw this.#fail(id, error)
      }
    }, id).finally(() => {
      this.#uses.delete(id)
      this.#changed()
    })
    this.#uses.set(id, use)
    return use
  }

  remove(id: string) {
    return this.#serial(async () => {
      const build = this.#build(id)
      if (!build?.installed.length || this.#transfers.has(id)) throw new Error('请选择已安装的引擎或工具')
      this.#plan.guard?.(build, 'remove')
      const dirs = build.installed.map((dir) => owned(this.#host.dataDir, dir))
      await this.#plan.select?.(build, 'remove', this.#stop.signal)
      this.#stop.signal.throwIfAborted()
      try {
        await rm(owned(this.#host.dataDir, `${build.dir}.pending`), { force: true })
        for (const dir of dirs) await remove(dir)
        this.#failures.delete(id)
      } finally {
        await this.#plan.scan()
      }
    }, id)
  }

  refresh() {
    return this.#serial(() => this.#plan.scan())
  }
}
