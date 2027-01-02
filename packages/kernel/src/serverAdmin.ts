/**
 * The worker of the server a kernel runs on, as its owner administers it from that kernel's pages: the owner's calls on
 * the machine go to the worker (`forwarded`), and the worker's own news of its plugins, runtimes, models, downloads and
 * GPU (`RELAYED`) reach their pages in place of the kernel's, which has none of these of its own. A person without
 * `admin` never reaches it: their calls are refused before, and their pages hear the kernel's own.
 *
 * The kernel holds no admin's token. The gateway makes each call on the worker for it (`gateway/workerAdmin.ts`), and
 * only for the owner's request the call came in, which the kernel cites by the id the gateway gave it (`ctx.request`),
 * so no other request, nor any work of the kernel's own, can act as the owner. It relays the worker's channels only
 * while an owner's event stream is open here, each as `workerFollow` asked.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { DownloadRequest, Json } from '@picreation/plugin-api'
import { accountOf, requireScope } from './auth'
import type { ShellMessage } from './cli'
import type { WorkerLink } from './gatewayLink'
import { serverModels } from './modelQuery'
import { CALLS, type CredentialInfo, type Events, type Session } from './shared/api'
import type { Principal } from './shared/auth'
import type { AskAnswer, AskRequest } from './shared/ask'
import { SERVER_MACHINE } from './shared/calls/machines'
import type { FirstRunInfo } from './shared/firstRun'
import type { ModelsPage } from './shared/models'
import { pickleFormat, RELAYED, relayed, type Relayed, type RequestedDownload, type WorkerState } from './shared/calls/worker'
import { KernelError, parseArgs, type CallContext, type Handlers } from './shared/rpc'
import { servedByWorker } from './worker'

const ON_SERVER = `@${SERVER_MACHINE}`
const cloudId = (id: unknown) => typeof id === 'string' && id.startsWith('cloud:')

const NO_REQUEST = '只有服务器所有者打开的页面能管理服务器'
/** How long the worker's channels wait to be read again once no owner's stream could read them after it started. */
const REREAD_MS = 1000

export interface ServerAdminDeps {
  /** The kernel's line to the gateway, which makes the calls on the worker as its admin. */
  link: WorkerLink
  /** Where an archive being sent to the worker waits, on this machine. */
  staging: string
  /** Whether plugin `plugin`'s credentials are the machine's, not each person's (`personalCredentials`). */
  machineCredentials(plugin: string): boolean
  /** The worker's backends the kernel lists, as `<backend>@server`, by their ids on the worker. */
  workerBackends(): ReadonlySet<string>
  /** Asks the owner's page a question (`Ask`). */
  ask(request: AskRequest): Promise<AskAnswer>
  log(message: string): void
}

export class ServerAdmin {
  readonly #d: ServerAdminDeps
  /** What the worker last said on each channel; none before it was first read. */
  #state: Partial<Pick<WorkerState, Relayed>> = {}
  readonly #listeners = new Map<Relayed, Set<(payload: never) => void>>()
  /** The owner's event streams open here, by the ids of their requests, with how many relayed listeners each holds. */
  readonly #streams = new Map<string, number>()
  /** Only a stream the gateway follows already can keep a snapshot current. */
  readonly #following = new Set<string>()
  /** A fresh read, the end of the last stream or a restart supersedes outstanding snapshots. */
  #generation = 0
  /** Whether `#state` is what the worker says now: read once followed, until no stream follows or the worker restarts. */
  #read = false
  /** The one more read of the worker's channels after none could be read once it started, while it waits. */
  #reread: NodeJS.Timeout | undefined
  /** Set once the kernel closes: a read still under way then must not wait to read again, nor ask the gateway after. */
  #stopped = false
  readonly #unlisten: () => void

  constructor(deps: ServerAdminDeps) {
    this.#d = deps
    this.#unlisten = deps.link.on((message) => this.#heard(message))
  }

  stop(): void {
    this.#stopped = true
    this.#unlisten()
    this.#invalidate()
  }

  /**
   * The call the worker answers in place of the kernel for `ctx`, as the name and arguments it takes there; null for
   * one the kernel answers itself. Only a principal holding `admin` can act on the machine. Even for them, personal
   * keys, folders and backends stay here.
   */
  forwarded(name: string, args: unknown, ctx: CallContext): { name: string; args: unknown[] } | null {
    if (!ctx.principal?.scopes.includes('admin') || !Array.isArray(args) || !Object.hasOwn(CALLS, name)) return null
    if (name === 'serverWorker') {
      // Checked here, as a forwarded call is not checked on its way to the kernel's own handler.
      const [worker, given] = parseArgs(CALLS.serverWorker, args)
      return { name: worker, args: given }
    }
    if (!servedByWorker(name)) return null
    const { forward } = CALLS[name]
    if (forward === 'personal') return null
    if (forward === 'folder') return args.at(-1) === 'machine' ? { name, args } : null
    if (forward === 'credential') return typeof args[0] === 'string' && this.#d.machineCredentials(args[0]) ? { name, args } : null
    // A platform model's details and star belong to the account with the key, not the worker's administrator.
    if (name === 'queryModels') {
      if (cloudId((args[0] as { id?: unknown } | undefined)?.id)) return null
      return { name, args: [this.#queryThere(args[0]), ...args.slice(1)] }
    }
    if (name === 'favouriteModels' && Array.isArray(args[0]) && args[0].length && args[0].every(cloudId)) return null
    if (forward === undefined) return { name, args }
    const at = forward.backend
    // A backend of this kernel's own, such as a cloud provider's, is not the worker's to act on.
    const backend: unknown = args[at]
    if (typeof backend !== 'string' || !backend.endsWith(ON_SERVER)) return null
    return { name, args: args.map((arg, i) => (i === at ? backend.slice(0, -ON_SERVER.length) : arg)) }
  }

  /**
   * Makes call `name` of the worker's as the admin, for the owner's request of `ctx`; what it refuses comes back as it
   * said, an unreached worker as `unavailable`. A call in no request, as an agent's tool would make, is refused.
   */
  async call(name: string, args: unknown[], ctx: CallContext): Promise<unknown> {
    requireScope(ctx.principal, 'admin')
    const answer = await this.#call(name, args, ctx)
    return name === 'queryModels' ? this.#pageHere(answer as ModelsPage) : answer
  }

  /** Exact cloud ids stay here (`forwarded`); an ordinary page can contain both files and personal cloud models. */
  models(args: unknown, here: Handlers<typeof CALLS>['queryModels'], ctx: CallContext): Promise<ModelsPage> {
    requireScope(ctx.principal, 'view')
    const [query] = parseArgs(CALLS.queryModels, args)
    const worker = (q: typeof query) => this.call('queryModels', [this.#queryThere(q)], ctx) as Promise<ModelsPage>
    return query.id ? worker(query) : serverModels(query, (q) => here(q, ctx), worker)
  }

  /** A mixed selection must not send a person's platform choices to the worker. */
  async favourite(args: unknown, here: Handlers<typeof CALLS>['favouriteModels'], ctx: CallContext): Promise<void> {
    requireScope(ctx.principal, 'own')
    const [ids, on] = parseArgs(CALLS.favouriteModels, args)
    const platforms = ids.filter(cloudId)
    if (platforms.length) await here(platforms, on, ctx)
    await this.call('favouriteModels', [platforms.length ? ids.filter((id) => !cloudId(id)) : ids, on], ctx)
  }

  /**
   * The owner's search of the models as the worker takes it: the page knows the worker's backends as the kernel lists
   * them, `<backend>@server`, and asks for models by those. One that is not such a query the worker refuses as it is.
   */
  #queryThere(query: unknown): unknown {
    const runsOn = (query as { facets?: { runsOn?: unknown } } | undefined)?.facets?.runsOn
    if (!Array.isArray(runsOn)) return query
    const there = runsOn.map((id: unknown) => (typeof id === 'string' && id.endsWith(ON_SERVER) ? id.slice(0, -ON_SERVER.length) : id))
    const q = query as { facets: object }
    return { ...q, facets: { ...q.facets, runsOn: there } }
  }

  /**
   * The worker's page of models as the owner's page names its backends, `<backend>@server` for each the kernel lists,
   * so a model says where it runs by the names the page has, not the worker's ids, which it would show as they are.
   */
  #pageHere(page: ModelsPage): ModelsPage {
    const listed = this.#d.workerBackends()
    const here = (id: string) => (listed.has(id) ? `${id}${ON_SERVER}` : id)
    const models = page.models.map((m) => ({
      ...m,
      runsOn: m.runsOn.map(here),
      ...(m.missing
        ? { missing: m.missing.map((part) => ({ ...part, offers: part.offers.map((o) => ({ ...o, backend: here(o.backend) })) })) }
        : {}),
    }))
    const runsOn = Object.fromEntries(Object.entries(page.facets.runsOn).map(([id, count]) => [here(id), count]))
    return { ...page, models, facets: { ...page.facets, runsOn } }
  }

  /**
   * Starts `request` on the worker as the owner's own download, answering its id, null when the worker holds the file:
   * for an owner's page, and for their browser extension, which holds `sites` alone, never `admin`, but downloads as
   * them (`serverOwner`). This is the one call of the admin's that extension makes.
   */
  async ownersDownload(request: DownloadRequest, ctx: CallContext): Promise<string | null> {
    if (!ctx.principal?.serverOwner) requireScope(ctx.principal, 'admin')
    return (await this.#call('downloadsStart', [request], ctx)) as string | null
  }

  #call(name: string, args: unknown[], ctx: CallContext): Promise<unknown> {
    // What a call carries crossed JSON to reach the kernel, and crosses it again to the gateway.
    return this.#d.link.ask('worker', { request: requestOf(ctx), name, args: args as Json[] })
  }

  /**
   * The first run as an owner's page on the server sees it: the GPU, the plans that fit it, the model folders and the
   * models' disk are the machine's, from its worker; the sample board is this kernel's, which `here` answers.
   */
  async firstRun(here: Promise<FirstRunInfo>, ctx: CallContext): Promise<FirstRunInfo> {
    const [machine, own] = await Promise.all([this.call('firstRun', [], ctx) as Promise<FirstRunInfo>, here])
    return { ...machine, sampleBoard: own.sampleBoard }
  }

  /**
   * Approves the download `id` a person asked for (`downloadsApprove`); one of a file that may run code when loaded
   * (`pickle`) only once the owner, asked on the page that approves it, says yes knowing so.
   */
  async approve(id: unknown, ctx: CallContext): Promise<void> {
    const requested = (await this.call('downloadsRequested', [], ctx)) as RequestedDownload[]
    const found = requested.find((r) => r.id === id)
    const file = found?.file
    const format = file === undefined ? undefined : pickleFormat(file)
    if (!found || file === undefined || format === undefined) {
      await this.call('downloadsApprove', [id], ctx)
      return
    }
    const answer = await this.#d.ask({
      title: `「${basename(file)}」是 ${format} 格式，可能含有可执行代码`,
      message: `${found.account.name} 请求下载「${found.name}」。服务器加载这个文件时可能运行其中的代码，只批准来自可信来源的文件。`,
      accept: '批准',
      danger: true,
      origin: { kind: 'machine', label: '服务器' },
      scope: 'admin',
      account: accountOf(ctx.principal),
      ...(ctx.client === undefined ? {} : { client: ctx.client }),
    })
    if (answer.action !== 'accept') throw new KernelError('refused', '没有批准')
    await this.call('downloadsApprove', [id, { pickle: true }], ctx)
  }

  /**
   * Sends `body`, a plugin archive from the owner's page, to the worker's store, and answers how `installPlugin` names
   * it there. It waits in `staging` as it is hashed, since the store takes a file by its SHA-256, given first; the
   * gateway sends it on from there.
   */
  async putArchive(body: AsyncIterable<Uint8Array>, ctx: CallContext): Promise<string> {
    requireScope(ctx.principal, 'admin')
    const request = requestOf(ctx)
    const file = join(this.#d.staging, `plugin-${randomUUID()}`)
    try {
      const hash = createHash('sha256')
      let size = 0
      const count = new Transform({
        transform(chunk: Buffer, _, done) {
          hash.update(chunk)
          size += chunk.length
          done(null, chunk)
        },
      })
      await pipeline(body, count, createWriteStream(file, { mode: 0o600 }))
      const sha256 = hash.digest('hex')
      await this.#d.link.ask('workerPut', { request, file, sha256, size })
      return `store:${sha256}`
    } finally {
      await rm(file, { force: true })
    }
  }

  /**
   * What the owner's page starts from on the relayed channels: the worker's over the kernel's own, read through the
   * session call's own request while no stream follows the worker. One the worker could not answer starts from the
   * kernel's, as the page's stream reads the worker's once it can.
   */
  async session(session: Session, ctx: CallContext): Promise<Session> {
    if (!ctx.principal?.scopes.includes('admin')) return session
    if (!this.#stopped && !this.#read && ctx.request !== undefined) await this.#readState(ctx.request)
    return { ...session, ...this.#state }
  }

  /**
   * Listens to `channel` as `principal` hears it in the stream of request `request`: from the worker for an owner and a
   * relayed channel, which the kernel follows while such a stream is open; null otherwise.
   */
  on<C extends keyof Events>(
    channel: C,
    listener: (payload: Events[C]) => void,
    principal: Principal | undefined,
    request: string | undefined,
  ): (() => void) | null {
    if (!relayed(channel) || !principal?.scopes.includes('admin')) return null
    const set = this.#listeners.get(channel) ?? new Set()
    this.#listeners.set(channel, set)
    set.add(listener)
    if (request !== undefined) this.#hold(request)
    return () => {
      set.delete(listener)
      if (request !== undefined) this.#release(request)
    }
  }

  /** The machine's credentials of a plugin as the worker last told them, if it did. */
  credentials(plugin: string): CredentialInfo[] | undefined {
    return this.#state.plugins?.plugins.find((p) => p.id === plugin)?.credentials
  }

  #tell<C extends Relayed>(channel: C, payload: WorkerState[C]): void {
    this.#state = { ...this.#state, [channel]: payload }
    for (const listener of this.#listeners.get(channel) ?? []) (listener as (payload: WorkerState[C]) => void)(payload)
  }

  #heard(message: ShellMessage): void {
    if (message.type === 'worker-event' && this.#read && relayed(message.channel))
      this.#tell(message.channel, JSON.parse(message.data) as never)
    if (message.type === 'worker-started') void this.#readAnew(true)
  }

  #invalidate(): void {
    this.#generation++
    this.#read = false
    clearTimeout(this.#reread)
  }

  /**
   * Reads the worker's channels through each owner's stream open here in turn, until one may: one may have just ended.
   * When none could, as the worker just started may not answer yet, it tries `again` once a moment later: nothing reads
   * them otherwise before the worker's next start, and the open pages hear none of its news meanwhile.
   */
  async #readAnew(again: boolean): Promise<void> {
    this.#invalidate()
    const generation = this.#generation
    // Try the newest stream first: an older one may already be waiting on a request that is ending.
    for (const request of [...this.#following].reverse())
      if ((await this.#readState(request)) || generation !== this.#generation || this.#read) return
    if (again && this.#following.size) this.#reread = setTimeout(() => void this.#readAnew(false), REREAD_MS)
  }

  #hold(request: string): void {
    const held = this.#streams.get(request) ?? 0
    this.#streams.set(request, held + 1)
    if (held === 0) void this.#follow(request)
  }

  #release(request: string): void {
    const held = (this.#streams.get(request) ?? 1) - 1
    if (held > 0) return void this.#streams.set(request, held)
    this.#streams.delete(request)
    // The gateway tells the kernel nothing more once no stream it follows for is open, so what was read gets old.
    if (this.#following.delete(request) && this.#following.size === 0) this.#invalidate()
  }

  /** Has the gateway tell the worker's channels for stream `request`, then reads them, once, if not read yet. */
  async #follow(request: string): Promise<void> {
    try {
      // Followed before the state is read, so no change after it is missed; one heard before it answered is older.
      await this.#d.link.ask('workerFollow', { request })
    } catch (error) {
      this.#d.log(`could not follow the server's worker for the owner's page: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (this.#stopped || !this.#streams.has(request)) return
    this.#following.add(request)
    if (!this.#read) await this.#readAnew(true)
  }

  /** A session can also restore a failed stream read, but only if the gateway was already following when it asked. */
  async #readState(request: string): Promise<boolean> {
    const generation = this.#generation
    try {
      const state = (await this.#d.link.ask('worker', { request, name: 'workerState', args: [] })) as unknown as WorkerState
      if (generation !== this.#generation || this.#read) return true
      if (this.#following.size === 0) this.#state = pick(state)
      else {
        clearTimeout(this.#reread)
        this.#read = true
        for (const channel of RELAYED) this.#tell(channel, state[channel] as never)
      }
      return true
    } catch (error) {
      this.#d.log(`could not read the server's worker for the owner's page: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }
}

/** The id of the owner's request `ctx` is in, which the gateway makes calls on the worker for; refused without one. */
function requestOf(ctx: CallContext): string {
  if (ctx.request === undefined) throw new KernelError('unavailable', NO_REQUEST)
  return ctx.request
}

const pick = (state: WorkerState): Pick<WorkerState, Relayed> =>
  Object.fromEntries(RELAYED.map((channel) => [channel, state[channel]])) as Pick<WorkerState, Relayed>
