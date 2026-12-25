/** A project kernel follows only the downloads it asked this worker for, across the owner's approval. */
import { workUnderWay, type DownloadWork } from './downloadWork'
import type { Downloads } from './downloads'
import type { DownloadRef, DownloadTask } from './shared/calls/worker'
import { KernelError } from './shared/rpc'
import type { DownloadRequests } from './workerRequests'

type Queue = Pick<Downloads, 'list' | 'solelyFor' | 'filesOf' | 'cancel'>

interface Task {
  client: string
  account: string
  agent: string
  controller: AbortController
  request?: string
  files: Set<string>
  starting?: Promise<unknown>
  shared?: boolean
  installing: number
  failed?: boolean
}

/** The worker may queue more than one file for one library item, and its plugin chooses the ids. */
export class WorkerDownloads {
  readonly #tasks = new Map<string, Task>()
  readonly #requests: DownloadRequests
  readonly #queue: Queue

  constructor(requests: DownloadRequests, queue: Queue) {
    this.#requests = requests
    this.#queue = queue
  }

  /** Scope both the id used to ask for progress and the identity used to decide whether a file is shared. */
  async start(ref: DownloadRef | undefined, client: string, account: string, submit: () => Promise<string | null>): Promise<string | null> {
    if (!ref) return submit()
    const { key } = ref
    if (this.#tasks.has(key)) throw new KernelError('conflict', '下载任务已经存在')
    const task: Task = {
      client,
      account,
      agent: JSON.stringify([client, account, ref.agent]),
      controller: new AbortController(),
      files: new Set(),
      installing: 0,
    }
    this.#tasks.set(key, task)
    try {
      const submitted = workUnderWay.run(this.#tracking(task), submit)
      task.starting = submitted
      const id = await submitted
      if (id && !task.files.size) task.request = id
      delete task.starting
      return id
    } catch (error) {
      this.#tasks.delete(key)
      throw error
    }
  }

  #tracking(task: Task): DownloadWork {
    return {
      agent: task.agent,
      signal: task.controller.signal,
      file: (_, id) => task.files.add(id),
      follow: (done) => this.#install(task, done),
    }
  }

  #install(task: Task, done: Promise<unknown>): void {
    task.installing++
    const end = (failed: boolean) => {
      if (failed) task.failed = true
      if (--task.installing === 0) this.#requests.settled()
    }
    void done.then(
      () => end(false),
      () => end(true),
    )
  }

  /** When the request was shared, approval must not make any one of its agents the exclusive owner. */
  async approve(id: string, start: () => Promise<void>): Promise<void> {
    const tasks = [...this.#tasks.values()].filter((task) => task.request === id)
    const [first] = tasks
    if (!first) return start()
    const agent = this.#requests.agentOf(id)
    const tracking: DownloadWork = {
      agent: agent ?? '',
      signal: agent ? first.controller.signal : new AbortController().signal,
      file: (_, file) => {
        for (const task of tasks) task.files.add(file)
      },
      follow: (done) => {
        for (const task of tasks) this.#install(task, done)
      },
    }
    const approved = workUnderWay.run(tracking, start)
    for (const task of tasks) {
      task.starting = approved
      task.shared = !agent
    }
    try {
      await approved
      for (const task of tasks) delete task.request
    } finally {
      for (const task of tasks) delete task.starting
    }
  }

  async read(key: string, client: string, allowed: (account: string) => boolean, stop: boolean): Promise<DownloadTask> {
    const task = this.#tasks.get(key)
    if (!task || task.client !== client || !allowed(task.account)) throw new KernelError('not-found', '没有这个下载')
    const end = (state: DownloadTask['state']) => {
      this.#tasks.delete(key)
      return { state }
    }
    // A reconnect may ask before the worker has even saved the request. There is nothing to withdraw until then.
    if (task.starting && !task.request) await task.starting
    const { request, agent, files, controller } = task
    if (request && this.#requests.find(request)) {
      if (!stop) return { state: 'waiting' }
      if (!(await this.#requests.withdraw(request, agent))) {
        if (this.#requests.find(request)) return end('shared')
      } else if (!files.size) {
        controller.abort()
        return end('cancelled')
      }
    } else if (request && !task.starting) {
      return end(this.#requests.whose(request) ? 'declined' : 'cancelled')
    }
    if (task.starting && !stop) return { state: 'queued' }
    const parts = this.#queue.list().filter((d) => files.has(d.id))
    const active = parts.filter((d) => ['queued', 'running', 'paused'].includes(d.state))
    if (!active.length) {
      if (task.installing) {
        if (!stop) return { state: 'running' }
        if (task.shared) return end('shared')
        controller.abort()
        return end('cancelled')
      }
      if (task.failed || parts.some((d) => d.state === 'failed')) return end('failed')
      if (parts.some((d) => d.state === 'cancelled')) return end('cancelled')
      return end('done')
    }
    if (!stop) return { state: active[0]!.state, bytes: parts.reduce((n, d) => n + d.bytes, 0) }
    const stopped = new Set<string>()
    for (const { id } of active) {
      if (stopped.has(id) || !this.#queue.solelyFor(id, agent)) continue
      for (const file of this.#queue.filesOf(id)) stopped.add(file)
      await this.#queue.cancel(id)
    }
    if (stopped.size) controller.abort()
    return end(stopped.size ? 'cancelled' : 'shared')
  }
}
