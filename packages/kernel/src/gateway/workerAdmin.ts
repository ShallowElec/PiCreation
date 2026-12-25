/**
 * The owner's power over the server's worker, which the gateway alone holds: no project kernel gets the worker's admin
 * token. The gateway gives each request it forwards an id (`open`, sent as `REQUEST_HEADER`), and a kernel that needs
 * the worker's admin cites the id of the request it is answering: a call (`worker`), a plugin archive for the store
 * (`workerPut`), or the worker's channels for an owner's event stream (`workerFollow`). The gateway does it only while
 * it still forwards that request, to that same kernel, from a person holding `admin`, and only what `ownerPageCall`
 * lists; for the server owner's browser extension (`serverOwner`), only a download, as theirs. So a member's request,
 * or a kernel's work in no request at all, never acts as the owner, whatever a kernel's own checks get wrong.
 */
import { randomBytes } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { Json } from '@picreation/plugin-api'
import type { ShellMessage } from '../cli'
import type { WorkerAsk } from '../gatewayLink'
import { Unreachable } from '../machines/client'
import type { Scope } from '../shared/auth'
import { SERVER_WORKER_CALLS } from '../shared/calls/machines'
import { relayed } from '../shared/calls/worker'
import { because } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { servedByWorker } from '../worker'

/**
 * The worker's calls an owner's page may have made as its admin: those it serves in place of the kernel, those of 成员
 * (`serverWorker`), its channels' state and the owner's own download. Any other, a client's token or the machine's
 * shutdown among them, no kernel gets made, including one added later until it is listed here.
 */
const ownerPageCall = (name: string): boolean =>
  servedByWorker(name) || (SERVER_WORKER_CALLS as readonly string[]).includes(name) || name === 'workerState' || name === 'downloadsStart'

const NOT_LIVE = '这个请求已结束：重新打开页面'
const NOT_ALLOWED = '只有服务器所有者能管理服务器'

/** What a request may have done as the worker's admin: anything an owner's page may, or the owner's extension's download. */
type Power = 'owner' | 'extension'

interface Live {
  project: string
  power: Power
  /** Whether it is the kernel's event stream, which the worker's channels may be told for. */
  events: boolean
  /** Whether the kernel asked them told for it (`workerFollow`). */
  following: boolean
}

export interface WorkerAdminOptions {
  /** The server's root, under which each project's kernel has its data folder, `kernels/<id>`. */
  root: string
  /** Makes the worker's call `name` as its admin. */
  call(name: string, args: Json[]): Promise<Json>
  /** Sends `file`, `size` bytes hashing to `sha256`, into the worker's store as its admin. */
  put(sha256: string, file: string, size: number): Promise<void>
  /** Tells project `project`'s kernel `message`. */
  tell(message: ShellMessage, project: string): void
}

export class WorkerAdmin {
  readonly #o: WorkerAdminOptions
  /** The requests being forwarded that may act as the worker's admin, by id. */
  readonly #live = new Map<string, Live>()

  constructor(options: WorkerAdminOptions) {
    this.#o = options
  }

  /**
   * Gives a request to `project`'s kernel from `person` an id, which it keeps until `close`, as the answer ends; the
   * request may act as the worker's admin meanwhile when `person` holds `admin`, or is the owner's extension, and never
   * for an agent of theirs, as the worker is the admin's while a page of theirs asks. `events`
   * says it is the kernel's event stream.
   */
  open(
    project: string,
    person: { agent?: object; scopes: readonly Scope[]; serverOwner?: true },
    events: boolean,
  ): { id: string; close(): void } {
    const id = randomBytes(16).toString('base64url')
    const power: Power | null = person.agent ? null : person.scopes.includes('admin') ? 'owner' : person.serverOwner ? 'extension' : null
    if (power) this.#live.set(id, { project, power, events, following: false })
    return { id, close: () => this.#live.delete(id) }
  }

  /** Does what `project`'s kernel asked of the worker, as its admin, when the request it cites may (see above). */
  async answer(project: string, ask: WorkerAsk): Promise<Json> {
    const live = this.#live.get(ask.request)
    if (!live || live.project !== project) throw new KernelError('forbidden', NOT_LIVE)
    switch (ask.op) {
      case 'worker': {
        const { name, args } = ask
        if (!Array.isArray(args)) throw new KernelError('invalid', 'the arguments are not an array')
        // The extension's download is the owner's alone: no account is named for it, which the worker takes as theirs.
        const allowed = live.power === 'owner' ? ownerPageCall(name) : name === 'downloadsStart' && args.length === 1
        if (!allowed) throw new KernelError('forbidden', NOT_ALLOWED)
        return this.#reached(() => this.#o.call(name, args))
      }
      case 'workerPut': {
        if (live.power !== 'owner') throw new KernelError('forbidden', NOT_ALLOWED)
        // Followed through links, so a kernel cannot have the gateway send another file of the server's as one of its own.
        const dir = await realpath(join(this.#o.root, 'kernels', project))
        const file = await realpath(ask.file)
        if (!file.startsWith(dir + sep)) throw new KernelError('forbidden', '只能发送项目数据文件夹里的文件')
        await this.#reached(() => this.#o.put(ask.sha256, file, ask.size))
        return null
      }
      case 'workerFollow':
        if (live.power !== 'owner' || !live.events) throw new KernelError('forbidden', NOT_ALLOWED)
        live.following = true
        return null
    }
  }

  /** Tells event `type` of the worker's, `data` as it said it, to each kernel following it, if it is a relayed one. */
  heard(type: string, data: string): void {
    if (!relayed(type)) return
    for (const project of this.#following()) this.#o.tell({ type: 'worker-event', channel: type, data }, project)
  }

  /** Tells each kernel following the worker that it started again, or that its events broke off, so they read it anew. */
  started(): void {
    for (const project of this.#following()) this.#o.tell({ type: 'worker-started' }, project)
  }

  #following(): Set<string> {
    return new Set([...this.#live.values()].flatMap((live) => (live.following ? [live.project] : [])))
  }

  /** What `work` on the worker answers; an unreached worker as `unavailable`, which the kernel passes on to its page. */
  async #reached<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      if (error instanceof Unreachable) throw because('无法连接服务器的后台服务', error.cause ?? error)
      throw error
    }
  }
}
