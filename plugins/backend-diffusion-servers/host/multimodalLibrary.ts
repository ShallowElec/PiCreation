import { isDeepStrictEqual } from 'node:util'
import type { Library, LibraryItem, LibraryState } from '@picreation/plugin-api'
import type { Engines } from './engines.ts'
import { events } from './events.ts'
import { object, type Json, type Server } from './server.ts'

interface Pull {
  attempt?: number
  early?: Json
  cancel?: boolean
}

/** The server owns the queue and partial files. Disconnecting stops observation, not the downloads. */
export class MultimodalLibrary implements Library {
  readonly refresh: () => Promise<void>
  readonly #listeners = new Set<() => void>()
  readonly #pulls = new Map<string, Pull>()
  readonly #engines?: Engines
  readonly #off?: () => void
  #external = false
  #items = new Map<string, LibraryItem>()
  #server?: Server
  #connection = new AbortController()
  #stream?: AbortController
  #disposed = false

  constructor(refresh: () => Promise<void>, engines?: Engines) {
    this.refresh = refresh
    this.#engines = engines
    this.#off = engines?.onChange(() => this.#changed())
  }

  get pulling(): boolean {
    return this.#pulls.size > 0
  }

  state(): LibraryState {
    // An external service's offers do not depend on whether this computer can install a build.
    const builds = this.#engines?.state()
    if (!builds || (this.#external && !builds.items.some((i) => i.state === 'downloading'))) return { items: [...this.#items.values()] }
    return { ...builds, items: [...builds.items, ...this.#items.values()] }
  }

  onChange(listener: () => void) {
    if (!this.#disposed) this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed() {
    if (!this.#pulls.size) {
      this.#stream?.abort()
      this.#stream = undefined
    }
    for (const listener of this.#listeners) listener()
  }

  update(server: Server | undefined, items: LibraryItem[], external = false): void {
    if (this.#disposed) return
    const switched = this.#external !== external
    this.#external = external
    if (!server?.local) server = undefined
    if (!server && !this.#server && !switched) return
    const same = server && this.#server?.sameConnection(server)
    if (!same) {
      this.#connection.abort()
      this.#connection = new AbortController()
      this.#items.clear()
      this.#pulls.clear()
    }
    this.#server = server
    const next = new Map<string, LibraryItem>()
    let changed = switched || !same || this.#items.size !== items.length
    if (server) {
      const previous = this.#items.values()
      for (const item of items) {
        const old = this.#items.get(item.id)
        const keep = item.state === 'available' && (old?.state === 'downloading' || old?.state === 'failed')
        const current = keep ? { ...item, state: old.state, progress: old.progress, problem: old.problem } : item
        changed ||= !isDeepStrictEqual(previous.next().value, current)
        next.set(item.id, current)
      }
    }
    if (!changed) return
    for (const id of this.#pulls.keys()) if (next.get(id)?.state !== 'downloading') this.#pulls.delete(id)
    this.#items = next
    this.#changed()
  }

  dispose(): void {
    this.#off?.()
    this.#listeners.clear()
    this.update(undefined, [])
    this.#disposed = true
  }

  #show(id: string, state: LibraryItem['state'], problem?: string, progress?: LibraryItem['progress']) {
    const previous = this.#items.get(id)!
    if (previous.state === state && previous.progress?.fraction === progress?.fraction && previous.problem === problem) return previous
    const item = { ...previous, state, problem, progress }
    this.#items.set(id, item)
    if (state !== 'downloading') this.#pulls.delete(id)
    this.#changed()
    return item
  }

  download(id: string): void {
    if (id.startsWith('engine:')) {
      if (this.#external) throw new Error('请先清空 Multimodal.cpp 的外部地址和密钥，再安装本机引擎')
      return this.#engines?.download(id)
    }
    const state = this.#items.get(id)?.state
    if (state !== 'available' && state !== 'failed') return
    const pull: Pull = {}
    this.#pulls.set(id, pull)
    void this.#post(id, pull, false)
    this.#show(id, 'downloading')
  }

  cancel(id: string): void {
    if (id.startsWith('engine:')) return this.#engines?.cancel(id)
    const pull = this.#pulls.get(id)
    if (!pull || pull.cancel) return
    pull.cancel = true
    // A cancel sent before the server accepted the pull could arrive first and miss it.
    if (pull.attempt !== undefined) void this.#post(id, pull, true)
  }

  #deadline() {
    return AbortSignal.any([this.#connection.signal, AbortSignal.timeout(10_000)])
  }

  async #post(id: string, pull: Pull, cancel: boolean) {
    const server = this.#server!
    try {
      const reply = await server.json(cancel ? '/models/pull/cancel' : '/models/pull', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: id }),
        signal: this.#deadline(),
      })
      if (this.#pulls.get(id) !== pull) return
      if (reply.model !== id || typeof reply.attempt !== 'number') throw new Error('无效的下载任务')
      const cancelNow = !cancel && pull.cancel
      pull.attempt ??= reply.attempt
      const early = pull.early
      pull.early = undefined
      this.#apply(id, pull.attempt, early && typeof early.attempt === 'number' && early.attempt >= pull.attempt ? early : reply)
      if (this.#pulls.get(id) !== pull) return
      if (cancelNow) return void this.#post(id, pull, true)
      if (!this.#stream) {
        this.#stream = new AbortController()
        void this.#watch(server, this.#stream.signal)
      }
    } catch {
      if (this.#pulls.get(id) === pull)
        this.#show(id, 'failed', cancel ? '无法确认已取消，请在 Multimodal.cpp 中查看下载' : '无法启动下载，请检查本机服务和模型权限')
    }
  }

  async #watch(server: Server, signal: AbortSignal) {
    let problem = '下载进度连接已断开，请刷新模型列表或在 Multimodal.cpp 中查看下载'
    try {
      const response = await server.call('/events', { signal })
      if (signal.aborted) return void (await response.body?.cancel())
      for await (const event of events(response)) {
        if (signal.aborted) return
        if (event.type !== 'pull' || typeof event.model !== 'string') continue
        const pull = this.#pulls.get(event.model)
        if (!pull) continue
        // A shared stream may report a second pull before its POST returns, or replay an earlier attempt.
        if (pull.attempt === undefined) pull.early = event
        else this.#apply(event.model, pull.attempt, event)
        if (signal.aborted) return
      }
    } catch {
      problem = '无法读取下载进度，请检查本机服务并刷新模型列表'
    }
    if (signal.aborted) return
    this.#stream = undefined
    for (const [id, pull] of this.#pulls) if (pull.attempt !== undefined) this.#show(id, 'failed', problem)
  }

  #apply(id: string, attempt: number, event: Json) {
    const { state, done, total } = event
    if (typeof event.attempt === 'number' && event.attempt < attempt) return
    if (event.attempt !== attempt) {
      // A later attempt superseded ours between updates; there will be no further events for it.
      this.#show(id, 'failed', '下载任务已变更，请在 Multimodal.cpp 中查看下载')
    } else if (state === 'done') {
      const installed = this.#show(id, 'installed')
      void this.refresh().catch(() => {
        if (this.#items.get(id) === installed) this.#show(id, 'failed', '下载已完成，请刷新模型列表确认安装状态')
      })
    } else if (state === 'cancelled') this.#show(id, 'available')
    else if (state === 'queued' || state === 'downloading' || state === 'cancelling') {
      const known = typeof done === 'number' && done >= 0 && typeof total === 'number' && total > 0
      this.#show(id, 'downloading', undefined, known ? { fraction: Math.min(1, done / total) } : undefined)
    } else this.#show(id, 'failed', '模型下载失败，请检查磁盘空间、网络和 Multimodal.cpp 日志')
  }

  async use(id: string): Promise<void> {
    if (this.#external || !this.#engines) throw new Error('请先清空 Multimodal.cpp 的外部地址和密钥，再使用本机引擎')
    await this.#engines.use(id)
  }

  async remove(id: string): Promise<void> {
    if (id.startsWith('engine:')) {
      if (this.#external || !this.#engines) throw new Error('请先清空 Multimodal.cpp 的外部地址和密钥，再管理本机引擎')
      return this.#engines.remove(id)
    }
    const server = this.#server
    if (!server || this.#items.get(id)?.state !== 'installed') throw new Error('请选择本机已安装的模型')
    const signal = this.#deadline()
    try {
      const reply = await server.json(`/models/${encodeURIComponent(id)}`, { method: 'DELETE', signal })
      if (reply.deleted !== true || reply.id !== id) throw new Error('无法确认删除结果')
    } catch (cause) {
      if (object(cause) && cause.status === 409) throw new Error('模型正在使用或下载，请先在 Multimodal.cpp 中卸载或取消下载', { cause })
      throw new Error('无法确认模型已移除，请检查本机服务并刷新模型列表', { cause })
    }
    if (signal.aborted) return
    this.#items.delete(id)
    this.#changed()
    await this.refresh()
  }
}
