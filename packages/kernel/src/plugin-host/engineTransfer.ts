import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, lstatSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { DownloadInfo, EngineBuild, EngineHost, EngineInstall, EnginePlan, LibraryItem, OfferedFile } from '@picreation/plugin-api'
import { extract } from '../extract.ts'

/** Only the dedicated directories inside the plugin's own data folder may be moved or deleted. */
export function owned(root: string, path: string): string {
  const base = resolve(root)
  const target = resolve(base, path)
  if (!target.startsWith(base + sep)) throw new Error('引擎文件必须位于插件数据目录内')
  for (let current = target; current !== base; current = dirname(current)) {
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('引擎文件夹不能是符号链接')
  }
  return target
}

interface Part {
  request: OfferedFile
  path: string
  id?: string
  info?: DownloadInfo
  retry?: boolean
  /** Already complete before we attached to the queue. The file may have changed in the meantime. */
  verify: boolean
  verified?: boolean
}

const live = (d: DownloadInfo) => d.state === 'running' || d.state === 'queued' || d.state === 'paused'
const retryable = (d?: DownloadInfo) => d?.state === 'paused' || d?.state === 'failed'
const done = (p: Part) => p.verify || p.info?.state === 'done'
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile()

export async function marker(path: string): Promise<string | undefined> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

/** Bounded-memory assembly of split releases. Wait for an uninterruptible extraction before cleaning its stage. */
export async function extractEngine(
  files: string[],
  stage: string,
  concatenate: boolean,
  signal: AbortSignal,
  archive: EngineHost['archive'] = { extract },
) {
  const unpack = async (file: string) => {
    signal.throwIfAborted()
    await archive.extract(file, stage)
    signal.throwIfAborted()
  }
  if (!concatenate) {
    for (const file of files) await unpack(file)
    return
  }
  const joined = join(stage, '.joined.tar.gz')
  try {
    for (const [i, file] of files.entries()) {
      signal.throwIfAborted()
      await pipeline(createReadStream(file), createWriteStream(joined, { flags: i ? 'a' : 'wx' }), { signal })
    }
    await unpack(joined)
  } finally {
    await rm(joined, { force: true })
  }
}

/** Native checks interpret their own exit codes and lines, but never forward the diagnostic output. */
export function engineProbe(programs: EngineHost['process'], signal: AbortSignal): EngineInstall['probe'] {
  return async (spec) => {
    signal.throwIfAborted()
    if (!programs) throw new Error('无法运行引擎探测程序')
    const { code } = await programs.run({ ...spec, signal, timeoutMs: 15_000, log: { skip: true } })
    signal.throwIfAborted()
    return code
  }
}

/** One immutable release and its queue group, including an optional runtime discovered by a native probe. */
export class EngineTransfer {
  readonly build: EngineBuild
  readonly #host: EngineHost
  readonly #group: string
  readonly #parts: Part[]
  readonly #pending: string
  readonly #stop = new AbortController()
  readonly #changed: () => void
  #wake?: () => void
  #detached = false
  #closing = false
  #cancelled?: Promise<void>

  constructor(
    host: EngineHost,
    build: EngineBuild,
    changed: () => void,
    group: string = randomUUID(),
    rows: DownloadInfo[] = [],
    loose = false,
  ) {
    this.#host = host
    this.build = { ...build, item: { ...build.item } }
    this.#changed = changed
    this.#group = group
    this.#pending = owned(host.dataDir, `${build.dir}.pending`)
    this.#parts = build.files.map((file) => this.#part(file, rows, loose))
    if (build.companion) {
      const extra = this.#part(build.companion, rows)
      if (extra.info) this.#parts.push(extra)
    }
  }

  #part(request: OfferedFile, rows: DownloadInfo[], loose = false): Part {
    if (request.into !== 'data' || !/^[\da-f]{64}$/i.test(request.sha256) || !(request.size > 0))
      throw new Error('引擎包缺少大小或校验值，无法安装')
    const path = owned(this.#host.dataDir, request.file)
    const info = rows.find((d) => d.file === path)
    return { request, path, ...(info ? { info, id: info.id } : {}), verify: info?.state === 'done' || (!info && loose && !!exists(path)) }
  }

  get signal() {
    return this.#stop.signal
  }

  get failure() {
    return this.#parts.find((p) => !p.retry && p.info?.state === 'failed')?.info
  }

  progress(): Pick<LibraryItem, 'size' | 'progress' | 'paused'> {
    let size = 0,
      bytes = 0,
      speed = 0,
      paused = false
    for (const part of this.#parts) {
      size += part.request.size
      bytes += done(part) ? part.request.size : Math.min(part.info?.bytes ?? 0, part.request.size)
      if (part.info?.state === 'running') speed += part.info.bytesPerSecond ?? 0
      if (!part.retry && part.info?.state === 'paused') paused = true
    }
    return {
      size,
      ...(paused ? { paused } : {}),
      progress: { fraction: bytes / size, ...(speed ? { bytesPerSecond: speed, etaSeconds: (size - bytes) / speed } : {}) },
    }
  }

  hear(info: DownloadInfo): boolean {
    const part = this.#parts.find((p) => p.path === info.file && (p.id === info.id || info.group === this.#group))
    if (!part) return false
    part.info = info
    if (!retryable(info)) delete part.retry
    if (!this.#closing && info.state === 'cancelled') this.stop()
    this.#wake?.()
    return true
  }

  resume() {
    // Tracked installs read state immediately, before the fetch loop can requeue any failed part.
    let changed = false
    for (const part of this.#parts) {
      if (part.retry || !retryable(part.info)) continue
      part.retry = true
      changed = true
    }
    if (!changed) return
    this.#wake?.()
    this.#changed()
  }

  stop(detach = false) {
    if (this.signal.aborted) return
    this.#detached = detach
    // Quitting detaches the installer. A user's cancellation must not come back even if extraction is still writing.
    if (!detach) this.#cancelled = this.#clean(this.#pending)
    this.#stop.abort()
    this.#wake?.()
  }

  /** Pauses and failures stay attached: either the library or the queue may resume them, including after a restart. */
  async #fetch() {
    const { downloads } = this.#host
    const group = { id: this.#group, name: this.build.groupName ?? this.build.item.name }
    while (true) {
      this.signal.throwIfAborted()
      if (this.#parts.some((p) => p.info?.state === 'cancelled')) {
        this.stop()
        this.signal.throwIfAborted()
      }
      if (this.#parts.every(done)) break
      if (this.#parts.some((p) => p.retry) || !this.#parts.some((p) => retryable(p.info))) {
        for (const part of this.#parts) {
          const retry = part.retry
          if (done(part) || (part.id && !retry)) continue
          this.signal.throwIfAborted()
          const { file, urls, name, sha256, size } = part.request
          part.id = await downloads.enqueue({ file, urls, name, sha256, size, into: 'data', group })
          const row = downloads.list().find((d) => d.id === part.id)
          if (row) part.info = row
          else if (part.info?.id !== part.id) delete part.info
          if (retry && part.retry) {
            delete part.retry
            this.#changed()
          }
          this.signal.throwIfAborted()
          if (row?.state === 'cancelled') break
        }
      }
      if (this.#parts.every(done) || this.#parts.some((p) => p.retry || p.info?.state === 'cancelled')) continue
      await new Promise<void>((resolve) => {
        this.#wake = resolve
      })
      this.#wake = undefined
    }
    for (const part of this.#parts) {
      if (!part.verify || part.verified) continue
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(part.path, { signal: this.signal })) hash.update(chunk)
      if (hash.digest('hex') !== part.request.sha256.toLowerCase()) throw new Error(`${part.request.name} 校验失败，请重新下载`)
      part.verified = true
    }
  }

  /** Do not cancel the queue until enqueue has returned an id, or a new attempt could inherit a cancelled file. */
  async #cancelQueue() {
    // Aborting accepted siblings after an enqueue refusal must not hide the original error.
    this.#closing = true
    const { downloads } = this.#host
    const issued = this.#parts.filter((p) => p.id && !done(p))
    if (!issued.length) return
    if (!issued.some((p) => p.info?.state === 'cancelled')) downloads.cancel(issued[0]!.id!)
    await Promise.allSettled(issued.filter((p) => !p.info || live(p.info)).map((p) => downloads.finished(p.id!)))
  }

  async #clean(path: string, recursive = false) {
    await rm(path, { force: true, recursive }).catch(() => this.#host.log?.(`${this.build.item.name} 临时文件清理失败`, 'warn'))
  }

  async run(plan: EnginePlan, publish: (source: string) => Promise<void>) {
    const { build, signal } = this
    const stage = join(plan.staging, randomUUID())
    try {
      await mkdir(dirname(this.#pending), { recursive: true })
      signal.throwIfAborted()
      await writeFile(this.#pending, this.#group)
      await this.#fetch()
      await mkdir(stage, { recursive: true })
      await extractEngine(
        build.files.map((_, i) => this.#parts[i]!.path),
        stage,
        !!build.concatenate,
        signal,
        this.#host.archive,
      )
      const companion = async () => {
        if (!build.companion) throw new Error('未找到与此版本匹配的运行库，请检查引擎版本')
        const index = build.files.length
        if (!this.#parts[index]) {
          this.#parts.push(this.#part(build.companion, []))
          this.#changed()
          await this.#fetch()
        }
        await extractEngine([this.#parts[index]!.path], stage, false, signal, this.#host.archive)
      }
      const top = await build.prepare?.({ stage, signal, companion, probe: engineProbe(this.#host.process, signal) })
      signal.throwIfAborted()
      await publish(top && top !== stage ? owned(stage, top) : stage)
    } catch (error) {
      if (!this.#detached) await this.#cancelQueue()
      throw error
    } finally {
      await this.#clean(stage, true)
      if (!this.#detached) {
        await this.#cancelled
        await this.#clean(this.#pending)
        for (const part of this.#parts) if (part.id || done(part)) await this.#clean(part.path)
      }
    }
  }
}
