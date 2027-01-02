/**
 * The gateway, `picreation-kernel serve --root <dir>`: the one listener of a server several people use, which knows
 * its accounts, their devices and the invites they sign in with (see `accounts.ts`, `devices.ts`, `invites.ts`).
 *
 * `<root>` holds `accounts.json`, `devices.json` and `invites.json`, a folder `people/<account>/` for each person,
 * `projects.json` with the projects (see `projects.ts`) and a folder `kernels/<project>/` for each project's kernel (see
 * `kernels.ts`), `server.json` with how its owner set it to run (`settings.ts`), `gateway.log` with what the gateway
 * did, never a secret, and `gateway.pid` while it runs. One gateway runs on a root at a time (`<root>/.lock`). It runs
 * the server's worker on `worker/`, which every project's kernel runs its pictures on (`worker.ts`), and with
 * `worker/gateway.json` keeps its owner's cost cap (`halt.ts`); it alone acts on the worker as its admin, for the
 * owner's requests to a kernel among others (`workerAdmin.ts`).
 *
 * The first start makes the owner's account and an invite for them, printed to the console and written to
 * `<root>/owner-invite.txt`: no page on the network makes the first account, as whoever reached it first would own the
 * server. A later start makes none; `--new-owner-invite` voids the owner's invites and makes a new one.
 *
 * Routes: `GET /hello` without a device (`{ server: true, name, version, protocol }`); `GET /i/<id>`, an invite's page,
 * and `POST /i/<id>`, which redeems it: a form with the code and a device name gets the cookie and goes on to `/`, and
 * JSON `{ code, name, kind? }` gets `{ token, account }`; `GET /`, which sends a signed-in device on to the project its
 * account opened last through the gateway, the first one it owns made on its first visit; and `/p/<project>/…`, a
 * project's own, which the project's kernel answers (see `proxy.ts`) to the account that owns it. Opening its page
 * starts the kernel when none runs: meanwhile the page says 正在准备这个项目 and asks again, and every other request is
 * 503 with `Retry-After`. Any other request while none runs is 503 这个项目已暂停：重新打开页面. The
 * kernel's admin channel, pairing and `?token=` are not reachable through it; uploads to it are refused while the
 * disk is below its floor (`disk.ts`). `/p/<project>/mcp` is the project's MCP, which an external agent reaches with an
 * agent token of the project's owner's (`agentTokens.ts`) and nothing else, its kernel started first as for its page. `/gateway/rpc/<name>` and `/gateway/events` are the gateway's own calls and
 * events for a signed-in device's pages (`rpc.ts`, `members.ts`). `GET /join` and `POST /join` let a new device of
 * someone with an account join it with a code from a device of theirs, and `POST /pair` the browser extension, from
 * its own pages, and the desktop app, from its main process (`pairing.ts`); `POST /rpc/<sites call>` is the extension's calls, made at its person's last project.
 * `/s/<share>…` is a share link, passed to its project's kernel (`shares.ts`). `/uploads/<id>…` is a large upload
 * in parts (`uploads.ts`). Everything else is 404. Each address may try 10 codes a minute. A device is signed in by its token as `Authorization: Bearer`, or as the cookie
 * `__Host-picreation`, Secure, over HTTPS (`picreation` over plain HTTP), HttpOnly and SameSite=Lax, so a project's
 * link opened from a chat arrives signed in; an extension's token reaches its calls alone, and an agent token MCP
 * alone. Every request but GET and HEAD must come from the gateway's own pages (`Origin`, the public URL's behind a
 * platform's proxy) or name its client in `x-picreation-client`, which no other site's page can send without the
 * gateway's leave, else 403; the extension's pairing and calls, which take no cookie, come from its own origin, and
 * MCP from no page at all. How the gateway speaks HTTPS, and
 * whom a request through a proxy is from, is `tls.ts`'s.
 */
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createSecureServer, type Server as SecureServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { hostname, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { parseArgs } from 'node:util'
import { version } from '../../package.json'
import { BUNDLE_LIMIT } from '../bundle'
import { refusal } from '../auth'
import type { FaultSink } from '../faults'
import {
  attemptLimit,
  body,
  EXTENSION_ORIGIN,
  platform,
  PLUGIN_ARCHIVE_LIMIT,
  readTls,
  renewTls,
  SITES_CALLS,
  TOO_LARGE_BUNDLE,
  TOO_LARGE_PLUGIN,
  TooLarge,
} from '../http'
import { Held, takeLock } from '../lock'
import { writeAtomic } from '../project'
import { CALLS, PROTOCOL } from '../shared/api'
import { RESERVE } from '../shared/calls/machines'
import type { IdleState } from '../shared/calls/worker'
import { ROLES, type Scope } from '../shared/auth'
import { ASK_OWNER, SHELL_HEADER, UPLOAD_PART, type DeviceKind, type ProjectRole, type SignedOutWhy } from '../shared/gateway'
import { isWorkerAsk } from '../gatewayLink'
import { DISK_FULL } from '../shared/reason'
import { CLIENT_HEADER, KernelError, PAUSED, PAUSED_CODE, STATUS, type ErrorCode } from '../shared/rpc'
import { told } from '../told'
import { Accounts, type Account } from './accounts'
import { AgentActions } from './agentActions'
import { agentScopes, agentTokenHandlers, AgentTokens } from './agentTokens'
import { Devices } from './devices'
import { Disk, diskSpace, type DiskSpace } from './disk'
import { INVITE_MS, Invites, SERVER_WINDOW_MS, type Refusal } from './invites'
import { HaltRule, readGatewayFile } from './halt'
import { Full, Kernels, type KernelState } from './kernels'
import { Archive } from './archive'
import { Lifecycle } from './lifecycle'
import { memberHandlers } from './members'
import {
  cookieOf,
  deviceCookie,
  failedPage,
  invitePage,
  joinCookie,
  joinedCookie,
  joinPage,
  json,
  preparingPage,
  turnAway,
  waitingPage,
} from './pages'
import { Pairing } from './pairing'
import { People } from './people'
import { ProjectIndex, roleIn, scopesIn, type ProjectEntry } from './projects'
import { forward, type AgentPerson, type Person } from './proxy'
import { gatewayCall, GatewayStreams, holder, type Caller } from './rpc'
import { Settings } from './settings'
import { ShareLinks } from './shares'
import { sharingHandlers } from './sharing'
import {
  clientAddress,
  execRun,
  fingerprints,
  RENEW_CHECK_MS,
  secure,
  selfSigned,
  tlsFor,
  trustedProxies,
  type Fingerprints,
  type GatewayTls,
  type Run,
} from './tls'
import { answerRequest, finishJobs, serveUntil, UPDATE_EXIT, UpdateAsks } from './update'
import { Uploads } from './uploads'
import { GatewayWorker, WORKER_DIR } from './worker'
import { WorkerAdmin } from './workerAdmin'

export interface GatewayOptions {
  root: string
  /** 127.0.0.1 to serve this machine only; another address or 0.0.0.0 to serve a network. */
  host: string
  /** 0 picks a free port. */
  port: number
  /** How people reach the gateway; without it, the default for `host` (`tlsFor`). */
  tls?: GatewayTls
  /** Runs `openssl` for a self-signed certificate: the real command unless a test stands in for it. */
  run?: Run
  /** The server's name, as people see it. */
  name: string
  /** The owner's name, for the account the first start makes. */
  ownerName: string
  newOwnerInvite: boolean
  /** The file a project's kernel runs: the kernel's own `cli.js`. */
  kernel: string
  /** The built web UI the project kernels serve; without it they serve only their API. */
  web?: string
  /** The folder of the built-in plugins, which the worker and the project kernels load. */
  builtInPlugins?: string
  /** Where the worker and the project kernels read the plugin catalog; without it, the published one (`CATALOG_URL`). */
  pluginCatalog?: string
  /** The sample board the first run offers to open, which every project kernel is given; without it, none is offered. */
  sampleBoard?: string
  /** How many project kernels may run at once. */
  maxProjects: number
  /**
   * How long a project kernel with nothing under way runs on, in minutes, before it stops, until the owner sets it in
   * 成员 › 服务器 (`server.json`).
   */
  idleProjectMinutes: number
  /** The time in ms, for when a project was last used and a certificate lapses; `Date.now` unless a test moves it. */
  now?: () => number
  /** The free and total bytes of the root's disk; `statfs`'s unless a test gives its own. */
  diskSpace?: DiskSpace
  /** The console: the owner's invite is printed here and nowhere else but `owner-invite.txt`. */
  print(line: string): void
  /** What the gateway did, for its log. */
  log(line: string): void
}

export interface Gateway {
  url: string
  /**
   * Pauses the worker's queue, exports no other film and, with `wait`, waits for the jobs and films under way, as before
   * the gateway stops for an update.
   */
  finishJobs(wait: boolean): Promise<void>
  close(): Promise<void>
}

export const OWNER_INVITE = 'owner-invite.txt'
const CODE_TRIES = 10
const CODE_WINDOW_MS = 60_000

const NO_DEVICE = '还没有登录：打开服务器所有者发来的邀请链接，用邀请码登录。'
/** Where a device just signed in goes, on to its first project, whose page is told it joined (`home`). */
const JOINED = '/?joined'
const REMOVED = '在已经登录的设备上生成配对码，即可重新配对。'
const REMOVED_DESKTOP = '重新打开 PiCreation，在本机的「服务器」里移除这台服务器，再用新的邀请连接。'
const ASK_OWNER_DESKTOP = '联系所有者重新邀请，再在本机的「服务器」里移除这台服务器，用新的邀请连接。'
const NO_INVITE = '这个邀请不存在、已用过或已失效：请向服务器所有者重新获取。'
const WRONG_CODE = '邀请码不对：核对邀请里的 6 位数字。'
const VOIDED = '邀请码错误次数过多，邀请已失效：请向服务器所有者重新获取。'
const TOO_MANY = '尝试次数过多：一分钟后再试。'
const BUSY = `尝试次数过多：${SERVER_WINDOW_MS / 60_000} 分钟后再试`
const FOREIGN = '只接受来自本服务器页面的请求'
const NO_PROJECT = '没有这个项目'
const SERVER_FULL = '服务器正忙：稍后再试'
const WRONG_PAIR_CODE = '配对码不对或已失效：在已经登录的设备上重新生成。'
const DESKTOP_PAIR = '配对码在桌面应用的「加入同事的服务器」或本服务器的「我已有账号」页面输入'
const NO_EXTENSION = '需要重新配对'
const UPDATING = '服务器正在更新，请稍后重试'
/** As the worker answers a run once its queue is closed. */
const CLOSING = '服务器即将关闭，不再接受新任务'
const NO_AGENT_TOKEN = 'MCP 需要 Agent 令牌：Authorization: Bearer <令牌>'
const AGENT_ONLY = 'Agent 令牌只能用于项目的 MCP：/p/<项目>/mcp'
/**
 * The sites calls a member's extension may make: those a member may make on their page too, such as `downloadModel`,
 * which their kernel sends the worker as a request for the owner to approve. The rest fetch with the site tokens the
 * owner saved and fill the shared library and download queue, which a member may not do without the owner's approval.
 */
const MEMBER_SITES_CALLS = new Set(
  [...SITES_CALLS].filter((name) => {
    const { scope } = CALLS[name as keyof typeof CALLS]
    return (typeof scope === 'string' ? [scope] : scope).some((one: Scope) => (ROLES.member as readonly Scope[]).includes(one))
  }),
)
/** A join's cookie: its id and the secret it is claimed with. */
const JOIN = /^([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/
/** How often idle project kernels are looked for. */
const IDLE_SWEEP_MS = 60_000
/** How long `close` waits for what is still being written, as on a network folder that no longer answers. */
const CLOSE_WAIT_MS = 10_000
/** Where a part's upload goes when whole: a project's pictures, its project files, or a plugin for the server's worker. */
const UPLOAD_TO = /^\/p\/([0-9a-f]{16})(\/assets|\/media|\/projects\/import|\/plugin-archive)$/
const TOO_LARGE_PICTURE = '图片超过 4 GB'
const TOO_LARGE_MEDIA = '媒体文件超过 4 GB'
/**
 * The most parts an upload to each place has, as many as the largest the kernel takes there sent whole, and what the
 * kernel answers one larger.
 */
const MOST_PARTS: Record<string, { parts: number; error: string }> = {
  '/assets': { parts: Math.ceil(BUNDLE_LIMIT / UPLOAD_PART), error: TOO_LARGE_PICTURE },
  '/media': { parts: Math.ceil(BUNDLE_LIMIT / UPLOAD_PART), error: TOO_LARGE_MEDIA },
  '/projects/import': { parts: Math.ceil(BUNDLE_LIMIT / UPLOAD_PART), error: TOO_LARGE_BUNDLE },
  '/plugin-archive': { parts: Math.ceil(PLUGIN_ARCHIVE_LIMIT / UPLOAD_PART), error: TOO_LARGE_PLUGIN },
}
const BAD_PART = 'a part is PUT /uploads/<id>/<n>?of=<count>&to=/p/<project>/(assets|media|projects/import|plugin-archive), at most 64 MiB'

/**
 * What a redemption posts: a page's form, a digit to a box, or a program's JSON `{ code, name?, kind? }`; null when
 * it is neither.
 */
function redemptionOf(text: string, asJson: boolean): { code: string; name: string; kind: DeviceKind } | null {
  if (!asJson) {
    const form = new URLSearchParams(text)
    return { code: form.getAll('code').join(''), name: form.get('name') ?? '', kind: 'browser' }
  }
  let sent: { code?: unknown; name?: unknown; kind?: unknown } | null
  try {
    sent = JSON.parse(text) as typeof sent
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
  const { code, name = '', kind = 'desktop' } = sent ?? {}
  const kinds: unknown[] = ['browser', 'desktop', 'extension']
  return typeof code === 'string' && typeof name === 'string' && kinds.includes(kind) ? { code, name, kind: kind as DeviceKind } : null
}

/** A device's name as given, or else as its browser names its platform. */
function deviceName(req: IncomingMessage, given: string): string {
  // Control characters would break the lines the device list is shown in.
  return given.replace(/\p{C}/gu, ' ').trim().slice(0, 40) || platform(req.headers['user-agent'])
}

/** The body of `req` as text; null when it is larger than a code and a name would be. */
async function smallBody(req: IncomingMessage): Promise<string | null> {
  try {
    return (await body(req, 4096)).toString('utf8')
  } catch (error) {
    if (error instanceof TooLarge) return null
    throw error
  }
}

/** Starts the gateway on `root`, making its owner and their invite on the first start; refused while another runs there. */
export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  const { root, host, port, name, ownerName, newOwnerInvite, print, log } = options
  const tls = tlsFor(host, options.tls)
  const trusted = tls.mode === 'platform' ? trustedProxies(tls.trustProxy) : null
  // Browsers keep a `__Host-` cookie only when it is Secure, for the whole site and from no other.
  const cookieName = secure(tls) ? '__Host-picreation' : 'picreation'
  // The join cookie is kept to /join, which a __Host- name forbids, so over HTTPS it takes the __Secure- prefix.
  const joinName = secure(tls) ? '__Secure-picreation-join' : 'picreation-join'
  const now = options.now ?? Date.now
  const run = options.run ?? execRun
  await mkdir(root, { recursive: true, mode: 0o700 })
  const lock = join(root, '.lock')
  const unlock = await takeLock(lock, 'home').catch((error: unknown) => {
    if (!(error instanceof Held)) throw error
    const { sure, holder } = error
    const who = holder.elsewhere ? `「${holder.host}」上的 PiCreation 服务器` : `另一个 PiCreation 服务器（pid ${holder.pid}）`
    const using = `${who}${sure ? '正在' : '可能正在'}使用 ${root}`
    throw new Error(sure ? using : `${using}。确认没有别的服务器在运行后，删除 ${lock}，再启动`, { cause: error })
  })
  try {
    const accounts = new Accounts(join(root, 'accounts.json'))
    const devices = new Devices(join(root, 'devices.json'), log)
    const agentTokens = new AgentTokens(join(root, 'agent-tokens.json'), log)
    const invites = new Invites(join(root, 'invites.json'))
    const projects = new ProjectIndex(join(root, 'projects.json'))
    const agentActions = new AgentActions({ accounts, devices, tokens: agentTokens, projects })
    const settings = new Settings(join(root, 'server.json'), { idleProjectMinutes: options.idleProjectMinutes })
    await Promise.all([accounts.load(), devices.load(), agentTokens.load(), invites.load(), projects.load(), settings.load()])
    const people = new People(root, log)
    const space = options.diskSpace ?? diskSpace
    const halting = await readGatewayFile(join(root, WORKER_DIR))
    const plugins = [
      ...(options.builtInPlugins ? ['--builtin-plugins', options.builtInPlugins] : []),
      ...(options.pluginCatalog ? ['--plugin-catalog', options.pluginCatalog] : []),
    ]
    const worker = new GatewayWorker({
      root,
      entry: options.kernel,
      args: plugins,
      halt: halting?.haltAllowed === true,
      // The disk's floor (`Disk`), as the worker's jobs fill the same disk as everyone's uploads.
      floor: RESERVE,
      log,
      owner: () => accounts.owner()?.id,
      started: () => {
        workerAdmin.started()
        void rule
          ?.start()
          .catch((error: unknown) =>
            log(`could not set when the machine shuts down: ${error instanceof Error ? error.message : String(error)}`),
          )
      },
      reopened: () => workerAdmin.started(),
      heard: (type, data) => {
        workerAdmin.heard(type, data)
        if (type === 'idle') rule?.heard(JSON.parse(data) as IdleState)
        else if (type === 'pluginsChanged')
          kernels.restartIdle().catch((error: unknown) => log(`could not start the idle kernels again: ${String(error)}`))
      },
    })
    const workerAdmin = new WorkerAdmin({
      root,
      call: (call, args) => worker.call(call, args),
      put: (sha256, file, size) => worker.put(sha256, file, size),
      tell: (message, project) => kernels.tell(message, project),
    })
    const rule = halting?.haltAllowed
      ? new HaltRule({
          settings: halting,
          call: (call, args) => worker.call(call, args),
          films: () => kernels.films(),
          now,
          closing: (at) => {
            kernels.closeFilms(CLOSING)
            kernels.announce({ type: 'server-closing', at, reason: 'cap' })
          },
          log,
        })
      : null
    const kernels: Kernels = new Kernels({
      root,
      entry: options.kernel,
      args: [
        '--server-name',
        name,
        '--disk-floor',
        String(RESERVE),
        ...(options.web ? ['--web', options.web] : []),
        ...(options.sampleBoard ? ['--sample-board', options.sampleBoard] : []),
        ...plugins,
      ],
      workerArgs: (project, signal) => worker.clientFor(project, projects, signal),
      max: options.maxProjects,
      idleMs: () => settings.get().idleProjectMinutes * 60_000,
      log,
      ...(options.now ? { now: options.now } : {}),
      asked: (project, ask, connection) => {
        if (isWorkerAsk(ask)) return workerAdmin.answer(project.id, ask)
        if (ask.op === 'agentAction') return finished(agentActions.answer(project, ask, handlers))
        return finished(lifecycle.answer(project, ask, connection))
      },
      cancelled: () => accounts.list().flatMap((account) => (account.disabled ? [account.id] : [])),
      shared: (project, ids) =>
        void finished(projects.share(project, ids)).catch((error: unknown) =>
          log(`could not keep the share links of ${project.id}: ${String(error)}`),
        ),
    })
    const lifecycle = new Lifecycle({
      root,
      version,
      accounts,
      devices,
      projects,
      people,
      kernels,
      agentTokens,
      letLoose: (account, device, name) =>
        streams.emit('agentLetLoose', (c) =>
          c.account.id === account && c.device.id !== device.id ? { name, device: device.name } : undefined,
        ),
      log,
    })
    await lifecycle.recover()
    /** The requests being answered, and what is written for a page or a kernel that may be gone before it is done. */
    const writing = new Set<Promise<unknown>>()
    /** `work`, which `close` waits for. */
    const finished = <T>(work: Promise<T>): Promise<T> => {
      writing.add(work)
      const done = () => void writing.delete(work)
      work.then(done, done)
      return work
    }
    /** Each account's first project while it is being made, so two first visits at once make one. */
    const making = new Map<string, Promise<ProjectEntry>>()
    /** The self-signed certificate's fingerprints, which people compare before they trust the server. */
    let shown: Fingerprints | null = null
    let server: Server | SecureServer
    if (tls.mode === 'self-signed') {
      const pair = await selfSigned(join(root, 'tls'), name, host, run, now())
      if (pair.made) log(`made a self-signed certificate in ${join(root, 'tls')}`)
      server = createSecureServer(pair)
      shown = fingerprints(pair.cert)
    } else if (tls.mode === 'own') server = createSecureServer(await readTls(tls))
    else server = createServer()
    /** Looks each day whether the self-signed certificate is due, and serves the new one on the same key once made. */
    const renewSelfSigned = (secureServer: SecureServer) => {
      const timer = setInterval(() => {
        selfSigned(join(root, 'tls'), name, host, run, now())
          .then((pair) => {
            if (!pair.made) return
            secureServer.setSecureContext(pair)
            shown = fingerprints(pair.cert)
            log(`renewed the self-signed certificate, now ${shown.certificate}`)
          })
          .catch((error: unknown) =>
            log(
              `could not renew the self-signed certificate, still serving the one before: ${error instanceof Error ? error.message : String(error)}`,
            ),
          )
      }, RENEW_CHECK_MS)
      timer.unref()
      return () => clearInterval(timer)
    }
    /** The address a request is from, which its tries are counted by. */
    const addressOf = (req: IncomingMessage) => clientAddress(req.socket.remoteAddress ?? '', req.headers['x-forwarded-for'], trusted)
    const mayTry = attemptLimit(CODE_TRIES, CODE_WINDOW_MS)
    const streams = new GatewayStreams()
    const disk = new Disk(root, space, (state) => streams.emit('server', () => state))
    const pairing = new Pairing(
      devices,
      (account, channel, news) => streams.emit(channel, (c) => (c.account.id === account ? news : undefined)),
      log,
    )
    /** The responses open for each device and agent token, which its revocation ends. */
    const open = new Map<string, Set<ServerResponse>>()
    const online = (id: string) => open.has(id)
    /** Devices being signed out already tell member pages their changed list. */
    const revoking = new Set<string>()
    /** Devices whose event stream made their online state observable to a later listener. */
    const announced = new Set<string>()
    let presenceChanged: () => void = () => undefined
    /** Where people reach the gateway behind a platform's proxy, which its own address is not. */
    const publicOrigin = tls.mode === 'platform' ? new URL(tls.publicUrl).origin : null
    /** With `--tls none`, the loopback address it listens on, once it does: where an SSH tunnel to it ends. */
    let loopback: string | undefined
    const inviteOrigin = () => publicOrigin ?? loopback
    /** Ends what device or agent token `id` has open, as it is signed out or revoked. */
    const close = (id: string) => {
      revoking.add(id)
      for (const res of open.get(id) ?? []) res.destroy()
      queueMicrotask(() => revoking.delete(id))
    }
    /** The requests passed on to the projects' kernels and not answered yet, by whom, where to and what they are (`passOn`). */
    const passing = new Map<ServerResponse, { account: string; project: string; events: boolean; upload: boolean }>()
    /**
     * Ends what `account` has under way with their rights from before, which went ahead of it, as they are `role` in
     * `project` now, or with null nothing any more; without `project`, as they are disabled. That is what has not come
     * whole, unless they may do more now; what came whole runs on to its end, but for an event stream its kernel has not
     * opened yet, which would go on until its page closes. An open one the kernel ends itself, saying why.
     */
    const endPending = (account: string, project?: string, role: ProjectRole | null = null) => {
      for (const [res, to] of passing) {
        if (to.account !== account) continue
        // The folder of a project no longer shared with them went ahead of a call to another too. An upload names no path.
        if (project !== undefined && to.project !== project && (role !== null || to.upload)) continue
        if (to.events ? !res.headersSent : role !== 'edit' && !res.req.complete) res.destroy()
      }
    }
    // Before the handlers listen to revocations too, so a device signed out is gone before anyone is told of it.
    const stopRevoke = devices.onRevoke(close)
    const stopAgentRevoke = agentTokens.onRevoke(close)
    const handlers = {
      ...memberHandlers({
        root,
        name,
        accounts,
        devices,
        agentTokens,
        invites,
        pairing,
        disk,
        settings,
        streams,
        projects,
        kernels,
        people,
        worker,
        archive: new Archive(root),
        inTurn: (account, work) => lifecycle.forAccount(account, work),
        lessened: endPending,
        online,
        presenceChanged: (notify) => {
          presenceChanged = notify
        },
        origin: inviteOrigin,
        now,
        log,
      }),
      ...sharingHandlers({
        accounts,
        projects,
        kernels,
        workerAccounts: (project) => worker.nameAccounts(project),
        roleChanged: endPending,
        shared: (account, project) => streams.emit('projectShared', (c) => (c.account.id === account ? project : undefined)),
        log,
      }),
      ...agentTokenHandlers({
        tokens: agentTokens,
        accounts,
        projects,
        origin: inviteOrigin,
        newMode: async (account) => (await people.get(account)).preferences?.newAgentMode,
        made: (account, device, name, raised) =>
          streams.emit('agentTokenMade', (c) =>
            c.account.id === account && c.device.id !== device.id ? { name, device: device.name, ...(raised && { raised }) } : undefined,
          ),
        log,
      }),
    }
    const shareLinks = new ShareLinks({ projects, kernels, ...(options.web ? { web: options.web } : {}) })
    const uploads = new Uploads(root, now)

    const stopAgentNews = agentTokens.onChange((account) =>
      streams.emit('agentTokens', (c) =>
        c.account.id === account || c.account.role === 'owner' ? { account, tokens: agentTokens.of(account) } : undefined,
      ),
    )
    const track = (res: ServerResponse, id: string, eventStream = false) => {
      const set = open.get(id) ?? new Set()
      const hasObserver = open.size > 0
      open.set(id, set.add(res))
      // The first stream has nobody to tell, yet a page that starts listening later still needs its close to be visible.
      // A stream arriving after another response still tells listeners, while ordinary proxied requests remain silent.
      if (eventStream && !announced.has(id)) {
        announced.add(id)
        if (hasObserver) presenceChanged()
      }
      res.on('close', () => {
        set.delete(res)
        if (!set.size) {
          open.delete(id)
          if (announced.delete(id) && !revoking.has(id)) presenceChanged()
        }
      })
    }
    /**
     * Passes `req` on as `path` to `kernel`, the one of `project`, as `person`'s, whose device or agent token has it open
     * until it is answered. One given up while it waited goes no further: its close, heard already, would never let go.
     */
    const passOn = (
      req: IncomingMessage,
      res: ServerResponse,
      path: string,
      project: string,
      kernel: { port: number; token: string },
      person: Person | AgentPerson,
      {
        events = false,
        upload = false,
        body,
      }: { events?: boolean; upload?: boolean; body?: { stream: Readable; length: number } | undefined } = {},
    ) => {
      if (res.destroyed) return
      track(res, 'agent' in person ? person.agent.id : person.device.id)
      passing.set(res, { account: person.account.id, project, events, upload })
      const request = workerAdmin.open(project, person, events)
      const agent = 'agent' in person ? agentActions.open(project, person.agent.id) : undefined
      if (agent) person.agentTicket = agent.ticket
      res.on('close', () => {
        passing.delete(res)
        request.close()
        agent?.close()
      })
      forward(req, res, path, kernel.port, { token: kernel.token, person, request: request.id }, body)
    }

    /** The device token a program's request carries, a desktop window's too. */
    const bearerOf = (req: IncomingMessage): string | undefined => req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
    /** The device token `req` carries, if any: a program's as a bearer, a browser's in its cookie. */
    const tokenOf = (req: IncomingMessage): string | undefined =>
      // A token is all base64url, written into the cookie as it is.
      bearerOf(req) ?? cookieOf(req.headers.cookie, cookieName)

    /**
     * Why `token`, which signs no one in, does not: its account was deleted or disabled, or its device was removed, the
     * last of theirs or not. A token the server cannot place counts as a device removed.
     */
    const signedOutWhy = (token: string): SignedOutWhy => {
      const id = devices.whose(token)
      if (id === undefined) return 'removed'
      const account = accounts.get(id)
      if (!account || account.archived) return 'deleted'
      if (account.disabled) return 'disabled'
      return devices.of(id).length ? 'removed' : 'alone'
    }

    /**
     * Turns away a request no device signs in, `link` the way on for one that never had a device. One still carrying a
     * token had a device the server signed out since, and is told why. One removed by its person or the owner needs no
     * invite but pairing again from a device of theirs still signed in; with none left, or an account disabled or
     * deleted, only the owner can let them back. A desktop window cannot pair again, as its token goes with every request
     * ahead of any cookie: the desktop removes the server and is invited again.
     */
    const notSignedIn = (req: IncomingMessage, res: ServerResponse, link?: { href: string; text: string }) => {
      const token = tokenOf(req)
      if (token === undefined) return turnAway(req, res, 'unauthorized', NO_DEVICE, link)
      if (bearerOf(req)?.startsWith('pa_')) return turnAway(req, res, 'unauthorized', AGENT_ONLY)
      const why = signedOutWhy(token)
      const desktop = bearerOf(req) !== undefined
      if (why !== 'removed') return turnAway(req, res, 'unauthorized', desktop ? ASK_OWNER_DESKTOP : ASK_OWNER, undefined, why)
      if (desktop) return turnAway(req, res, 'unauthorized', REMOVED_DESKTOP, undefined, why)
      turnAway(req, res, 'unauthorized', REMOVED, { href: '/join', text: '重新配对' }, why)
    }

    /**
     * The signed-in device that made `req`, and its account; null without one, for a disabled account's, and for a
     * browser extension's, whose token reaches its sites calls alone (`sitesCall`).
     */
    const signedIn = (req: IncomingMessage): Caller | null => {
      const token = tokenOf(req)
      const device = token === undefined ? null : devices.verify(token, addressOf(req))
      const account = device && accounts.get(device.account)
      return device && device.kind !== 'extension' && account && !account.disabled ? { device, account } : null
    }

    async function redeem(req: IncomingMessage, res: ServerResponse, id: string) {
      const address = addressOf(req)
      if (!mayTry(address)) return turnAway(req, res, 'busy', TOO_MANY)
      const program = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json'
      let text: string
      try {
        text = (await body(req, 4096)).toString('utf8')
      } catch (error) {
        if (error instanceof TooLarge) return turnAway(req, res, 'invalid', error.message)
        throw error
      }
      const sent = redemptionOf(text, program)
      if (!sent) return turnAway(req, res, 'invalid', 'an invite is redeemed with { code, name?, kind? }')
      const device = deviceName(req, sent.name)
      /** Shows the invite again with `problem`, while it still works; else turns the request away with it. */
      const again = (code: ErrorCode, problem: string) => {
        const invite = invites.find(id)
        const person = invite && accounts.get(invite.account)
        if (program || !invite || !person) return turnAway(req, res, code, problem)
        invitePage(res, { status: STATUS[code], server: name, person: person.name, expiresAt: invite.expiresAt, device, problem })
      }
      if (!invites.find(id)) return turnAway(req, res, 'not-found', NO_INVITE)
      // Six digits are all a code can be; anything else is no guess at one, and is not counted.
      if (!/^\d{6}$/.test(sent.code)) return again('invalid', WRONG_CODE)
      let result: { issued: { token: string; account: Account } } | { refused: Refusal }
      try {
        result = await invites.redeem(id, sent.code, async (accountId, { shell }) => {
          const account = accounts.get(accountId)
          if (!account || account.disabled) throw new KernelError('not-found', NO_INVITE)
          // Only a page names its origin, and none is the desktop app.
          const { token } = await devices.add(account.id, device, sent.kind, address, { shell: shell && req.headers.origin === undefined })
          return { token, account }
        })
      } catch (error) {
        if (error instanceof KernelError) return again(error.code, error.message)
        throw error
      }
      if ('refused' in result) {
        const { refused } = result
        if (refused === 'voided') log(`an invite was voided after too many wrong codes, the last from ${address}`)
        if (refused === 'busy') return turnAway(req, res, 'busy', BUSY)
        if (refused === 'wrong') return again('invalid', WRONG_CODE)
        return turnAway(req, res, 'not-found', refused === 'voided' ? VOIDED : NO_INVITE)
      }
      const { token, account } = result.issued
      log(`signed in ${account.name} (${account.id}) on device ${JSON.stringify(device)}, ${sent.kind}, from ${address}`)
      // The owner's invite is used up; its file would only keep a link that opens nothing.
      if (account.role === 'owner') await rm(join(root, OWNER_INVITE), { force: true })
      if (program) return json(res, 200, { token, account: { id: account.id, name: account.name, role: account.role } })
      res.writeHead(303, { location: JOINED, 'set-cookie': deviceCookie(cookieName, token, secure(tls)) }).end()
    }

    /**
     * A new device of someone with an account: `POST` asks to join with a code from a signed-in device of theirs and
     * keeps the join in a cookie; `GET` with that cookie waits, asking again until a device of theirs approved or
     * rejected it, and then signs the browser in or says no. Without the cookie it is the page that takes the code.
     * `POST ?cancel` gives the join up and forgets the cookie, back to the page that takes the code.
     */
    async function joinRoute(req: IncomingMessage, res: ServerResponse, url: URL) {
      const address = addressOf(req)
      const [, id, secret] = JOIN.exec(cookieOf(req.headers.cookie, joinName) ?? '') ?? []
      if (req.method === 'POST' && url.searchParams.has('cancel')) {
        if (id !== undefined && secret !== undefined) pairing.cancel(id, secret)
        return res.writeHead(303, { location: '/join', 'set-cookie': joinCookie(joinName, '', secure(tls)) }).end()
      }
      if (req.method === 'POST') {
        const text = await smallBody(req)
        if (text === null) return turnAway(req, res, 'invalid', 'the body is larger than a code and a name')
        const form = new URLSearchParams(text)
        const code = form.getAll('code').join('')
        const device = deviceName(req, form.get('name') ?? '')
        if (!mayTry(address)) return joinPage(res, { status: 429, device, problem: TOO_MANY })
        // Six digits are all a code can be; anything else is no guess at one, and is not counted.
        const joined = /^\d{6}$/.test(code) ? pairing.join(code, device, 'browser', address) : { refused: 'wrong' as const }
        if ('refused' in joined) {
          const busy = joined.refused === 'busy'
          return joinPage(res, { status: busy ? 429 : 400, device, problem: busy ? BUSY : WRONG_PAIR_CODE })
        }
        return res
          .writeHead(303, { location: '/join', 'set-cookie': joinCookie(joinName, `${joined.id}_${joined.secret}`, secure(tls)) })
          .end()
      }
      const device = platform(req.headers['user-agent'])
      if (id === undefined || secret === undefined) return joinPage(res, { device })
      const claim = pairing.claim(id, secret)
      if (claim.state === 'waiting') return waitingPage(res, claim.name)
      if (claim.state === 'approved') {
        log(`a browser at ${address} joined account ${claim.account}`)
        return res
          .writeHead(303, {
            location: JOINED,
            'set-cookie': [deviceCookie(cookieName, claim.token, secure(tls)), joinCookie(joinName, '', secure(tls))],
          })
          .end()
      }
      res.setHeader('set-cookie', joinCookie(joinName, '', secure(tls)))
      joinPage(res, { device, problem: claim.state === 'rejected' ? '没有获准加入。' : '等待已超时：重新生成配对码。' })
    }

    /**
     * A new device pairing with a code from a signed-in device of its person's, JSON `{ code, name }`: the browser
     * extension from its own pages, answered `{ token, expiresAt: null }` as the kernel's `/pair` answers, or the
     * desktop app's main process, answered `{ token, account }` as an invite redeemed is. Each answers once a device of
     * the account approved it; the request waits until then, and the device going away gives the join up.
     */
    async function pairDevice(req: IncomingMessage, res: ServerResponse, kind: 'extension' | 'desktop') {
      const address = addressOf(req)
      if (!mayTry(address)) return turnAway(req, res, 'busy', TOO_MANY)
      const text = await smallBody(req)
      const sent = text === null ? null : redemptionOf(text, true)
      if (!sent) return turnAway(req, res, 'invalid', 'a pairing is { code, name? }')
      const { code, name } = sent
      const joined = /^\d{6}$/.test(code) ? pairing.join(code, deviceName(req, name), kind, address) : { refused: 'wrong' as const }
      if ('refused' in joined) {
        const busy = joined.refused === 'busy'
        return turnAway(req, res, busy ? 'busy' : 'invalid', busy ? BUSY : WRONG_PAIR_CODE)
      }
      const gone = new AbortController()
      res.on('close', () => gone.abort())
      const claim = await pairing.settled(joined.id, joined.secret, gone.signal)
      if (claim.state === 'approved') {
        if (kind === 'extension') return json(res, 200, { token: claim.token, expiresAt: null })
        // The account was there when a device of it approved; deleted since, its new device went with it.
        const account = accounts.get(claim.account)
        if (account) return json(res, 200, { token: claim.token, account: { id: account.id, name: account.name, role: account.role } })
      }
      if (res.destroyed) return
      if (claim.state === 'rejected' || claim.state === 'approved') return turnAway(req, res, 'forbidden', '没有获准加入')
      turnAway(req, res, 'refused', '等待批准已超时：重新生成配对码')
    }

    /**
     * A call of the browser extension (`SITES_CALLS`), with its token: made as its person, holding `sites` only, at the
     * kernel of the project they opened last, which is started for it. The owner's is said to be theirs (`serverOwner`),
     * so a model it downloads starts at once as one from the owner's page does, rather than waiting for their own approval.
     */
    async function sitesCall(req: IncomingMessage, res: ServerResponse, call: string) {
      const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
      const device = bearer === undefined ? null : devices.verify(bearer, addressOf(req))
      const account = device?.kind === 'extension' ? accounts.get(device.account) : undefined
      if (!device || !account || account.disabled) return turnAway(req, res, 'unauthorized', NO_EXTENSION)
      if (account.role !== 'owner' && !MEMBER_SITES_CALLS.has(call))
        return turnAway(req, res, 'forbidden', '只有服务器所有者的浏览器扩展能读取模型页和下载模型')
      const project = await lifecycle.last(account.id)
      if (!project) return turnAway(req, res, 'not-found', '还没有打开项目：先在 PiCreation 里打开一个')
      let state: KernelState
      try {
        state = await kernels.ready(project)
      } catch (error) {
        if (error instanceof Full) return turnAway(req, res, 'unavailable', SERVER_FULL)
        throw error
      }
      if (state.phase !== 'ready')
        return turnAway(req, res, 'unavailable', state.phase === 'failed' ? state.message : '这个项目没有运行：重新打开页面')
      // The device may have been signed out, or its person disabled, while the kernel started, as for an agent (`agentMcp`).
      if (!devices.get(device.id) || accounts.get(account.id)?.disabled !== false) return turnAway(req, res, 'unauthorized', NO_EXTENSION)
      kernels.called(project.id)
      const person: Person = {
        device: { id: device.id, name: device.name, kind: device.kind },
        account: { id: account.id, name: account.name },
        scopes: ['sites'],
        root: join(root, 'people', account.id),
        ...(account.role === 'owner' ? { serverOwner: true } : {}),
      }
      passOn(req, res, `/p/${project.id}/rpc/${call}`, project.id, state, person)
    }

    /**
     * An external agent's MCP request to project `id`, with an agent token (`agentTokens.ts`): passed to the project's
     * kernel as that agent, the kernel started first and waited for, as the agent has no page to ask again. Only the
     * project's owner's tokens reach it: a project shared with them is another's, whose owner never let an agent in.
     * No page may post to it, as none may to the kernel's own `/mcp` (`mcpRefusal`): a site's page in the browser of
     * someone holding a token must not act as their agent.
     */
    async function agentMcp(req: IncomingMessage, res: ServerResponse, url: URL, id: string) {
      if (req.headers.origin !== undefined) return turnAway(req, res, 'forbidden', 'MCP 不接受来自网页的请求')
      const bearer = bearerOf(req)
      const token = bearer === undefined ? null : agentTokens.verify(bearer)
      /** The token, its person and the project while the token stands, its person is let in and owns the project. */
      const check = () => {
        const agent = token && agentTokens.get(token.id)
        const account = agent && accounts.get(agent.account)
        if (!agent || !account || account.disabled) return 'unauthorized'
        const project = projects.get(id)
        return project?.owner === account.id ? { agent, account, project } : 'not-found'
      }
      const refuse = (why: 'unauthorized' | 'not-found') => {
        if (why === 'not-found') return turnAway(req, res, why, NO_PROJECT)
        res.setHeader('www-authenticate', 'Bearer')
        return turnAway(req, res, why, NO_AGENT_TOKEN)
      }
      const first = check()
      if (typeof first === 'string') return refuse(first)
      let state: KernelState
      try {
        state = await kernels.ready(first.project)
      } catch (error) {
        if (error instanceof Full) return turnAway(req, res, 'unavailable', SERVER_FULL)
        throw error
      }
      // The token may have been revoked, or its person disabled or deleted, while the kernel started: closing what it
      // had open could not reach this request, which was not held yet.
      const still = check()
      if (typeof still === 'string') return refuse(still)
      const { agent, account } = still
      if (state.phase !== 'ready')
        return turnAway(req, res, 'unavailable', state.phase === 'failed' ? state.message : '这个项目没有运行：稍后再试')
      // Its event stream, `GET`, is no one using the project, as a page's is not.
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        kernels.called(id)
        rule?.activity()
      }
      const { scopes, limits, mode, stoppedAt, lastStop, expiresAt } = agent
      const person: AgentPerson = {
        agent: { id: agent.id, name: agent.name },
        account: { id: account.id, name: account.name },
        scopes: agentScopes(scopes, account.role),
        root: join(root, 'people', account.id),
        ...(limits ? { limits } : {}),
        ...(mode ? { mode } : {}),
        ...(stoppedAt === undefined ? {} : { stoppedAt }),
        ...(lastStop === undefined ? {} : { lastStop }),
        expiresAt,
      }
      passOn(req, res, `${url.pathname}${url.search}`, id, state, person)
    }

    /**
     * Sends a person on to the project they opened last, or the newest they own; one is made when none is there, as on their
     * first visit. A device that just signed in (`joined`) gets the cookie that has the page say so (`joinedCookie`).
     */
    async function home(req: IncomingMessage, res: ServerResponse, { account, device }: Caller, joined: boolean) {
      let project = await lifecycle.last(account.id)
      if (account.disabled || account.archived || devices.get(device.id) !== device) return notSignedIn(req, res)
      if (!project) {
        const made = making.get(account.id) ?? lifecycle.create(account.id, true).finally(() => making.delete(account.id))
        making.set(account.id, made)
        project = await made
      }
      res.writeHead(302, { location: `/p/${project.id}/`, ...(joined && { 'set-cookie': joinedCookie(secure(tls)) }) }).end()
    }

    /** Project `id` when `who` may reach it: their own, or one shared with them. */
    const reachable = (id: string, who: Caller) => {
      const project = projects.get(id)
      return project && roleIn(project, who.account.id) !== undefined ? project : undefined
    }

    /**
     * Whether the desktop app's main process sent `req`: by the bearer token of a device that has its mark, and the header
     * the desktop app keeps its pages from sending. The header alone is nothing, as any program may send it: from an app
     * without the mark it may do what a page may.
     */
    const byShell = (req: IncomingMessage, { device }: Caller): Pick<Caller, 'shell' | 'page'> => {
      if (bearerOf(req) === undefined || req.headers[SHELL_HEADER] === undefined) return {}
      return device.shell ? { shell: true } : device.kind === 'desktop' ? { page: true } : {}
    }

    /**
     * Who `device` and `account` are to `project`'s kernel: what they may do in it as it is shared with them, and besides
     * their own folder the folders of every project shared with them, whose pictures their library shows; none when
     * the project is no longer theirs nor shared with them.
     */
    const personIn = (project: ProjectEntry, { device, account, shell }: Caller): Person | undefined => {
      const role = roleIn(project, account.id)
      if (role === undefined) return
      const granted = projects.sharedWith(account.id).map((shared) => join(root, shared.folder))
      return {
        device: { id: device.id, name: device.name, kind: device.kind, ...(device.shell && { shell: true }) },
        account: { id: account.id, name: account.name },
        scopes: scopesIn(project, account),
        root: join(root, 'people', account.id),
        ...(shell && { shell }),
        ...(granted.length ? { granted } : {}),
        ...(role === 'owner' ? {} : { projectOwner: accounts.get(project.owner)?.name ?? project.owner }),
      }
    }

    /**
     * Passes a request for project `id`'s `rest` (after `/p/<id>`) on to its kernel, started first when none runs; with
     * `body`, as a POST of that body (`forward`).
     */
    async function toProject(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      id: string,
      rest: string,
      who: Caller,
      body?: { stream: Readable; length: number },
    ) {
      const project = reachable(id, who)
      if (!project) return turnAway(req, res, 'not-found', NO_PROJECT)
      const base = `/p/${id}/`
      // Without the slash, the page's relative addresses would resolve against `/p/`.
      if (!rest) return res.writeHead(308, { location: `${base}${url.search}` }).end()
      // The kernel's own machine's ways in: its admin channel and MCP take this machine's word, and pairing and a
      // launch token in the address would hand out a token of the kernel's own. Its MCP itself is `agentMcp`'s.
      if (/^\/(admin|mcp)(\/|$)|^\/pair$/.test(rest) || (rest === '/' && url.searchParams.has('token')))
        return turnAway(req, res, 'not-found', '没有这个页面')
      const page = req.method === 'GET' && req.headers.accept?.includes('text/html')
      // Only someone opening the project starts its kernel: a tab left open asks again forever once its kernel stopped,
      // and would otherwise start it anew every time it went idle.
      if (!page && !kernels.has(id)) return turnAway(req, res, PAUSED_CODE, PAUSED)
      let state: KernelState
      try {
        state = kernels.open(project)
      } catch (error) {
        if (error instanceof Full) return turnAway(req, res, 'unavailable', SERVER_FULL)
        throw error
      }
      if (state.phase === 'failed') {
        if (page && url.searchParams.has('retry')) {
          kernels.retry(id)
          return res.writeHead(303, { location: base }).end()
        }
        if (page) {
          const remedy = who.account.role === 'owner' ? state.remedy : undefined
          return failedPage(res, project.name, remedy ? `${state.message}。${remedy}` : state.message, base)
        }
        return json(res, 503, { error: state.message, code: 'unavailable' })
      }
      if (state.phase === 'starting') {
        if (page) return preparingPage(res, project.name)
        res.setHeader('retry-after', '2')
        return json(res, 503, { error: '正在准备这个项目', code: 'unavailable' })
      }
      // Its page, opened: the project the person opened last, which `/` sends them on to.
      if (page)
        finished(lifecycle.opened(who.account.id, project)).catch((error: unknown) =>
          log(`could not remember the project opened last: ${String(error)}`),
        )
      // Below the floor the server takes no more pictures, projects and plugins in: they would fill what everyone saves
      // to. An upload in parts is checked whole too: the kernel writes all of it again.
      const upload = (body !== undefined || req.method === 'POST') && Object.hasOwn(MOST_PARTS, rest)
      if (upload) {
        const length = body ? body.length : Number(req.headers['content-length']) || 0
        if (!(await disk.takes(length))) return turnAway(req, res, 'refused', DISK_FULL)
        // They may have been disabled, or this device signed out, meanwhile, as for an agent (`agentMcp`).
        if (!signedIn(req)) return notSignedIn(req, res)
      }
      // An event stream is no one using the project, whichever way it is opened.
      if (req.method !== 'GET' && req.method !== 'HEAD' && rest !== '/events') {
        kernels.called(id)
        rule?.activity()
      }
      // The project may have been unshared from them while the disk was checked.
      const person = personIn(project, who)
      if (!person) return turnAway(req, res, 'not-found', NO_PROJECT)
      // Review submissions need both personal access and an editable project: even viewers have `own`.
      if (
        req.method === 'POST' &&
        person.scopes.includes('edit') &&
        (rest === '/rpc/agentPrompt' || rest === '/rpc/agentResume' || (rest === '/rpc/agentReviewSend' && person.scopes.includes('own')))
      )
        person.agentTicket = agentActions.prompt(project, who.device)
      passOn(req, res, `${url.pathname}${url.search}`, id, state, person, { events: rest === '/events', upload, body })
    }

    /**
     * Upload `id` of `who` (`uploads.ts`): `GET` lists the parts kept; `PUT` with part `n` keeps it, and the part that
     * completes the upload sends the whole on to its project's kernel, whose answer it gets.
     */
    async function uploadPart(req: IncomingMessage, res: ServerResponse, url: URL, who: Caller, id: string, n: string | undefined) {
      const account = who.account.id
      track(res, who.device.id)
      if (n === undefined) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return turnAway(req, res, 'not-found', '没有这个页面')
        return json(res, 200, await uploads.received(account, id))
      }
      if (req.method !== 'PUT') return turnAway(req, res, 'not-found', '没有这个页面')
      const to = url.searchParams.get('to') ?? ''
      const [, project, rest] = UPLOAD_TO.exec(to) ?? []
      const count = Number(url.searchParams.get('of'))
      const length = Number(req.headers['content-length'])
      if (!project || !rest || !Number.isInteger(count) || Number(n) >= count || !(length <= UPLOAD_PART))
        return turnAway(req, res, 'invalid', BAD_PART)
      const most = MOST_PARTS[rest]!
      if (count > most.parts) return json(res, 413, { error: most.error, code: 'invalid' })
      if (!reachable(project, who)) return turnAway(req, res, 'not-found', NO_PROJECT)
      // The kernel would refuse the whole of someone who may not install plugins, so no part of theirs takes the disk.
      const why = rest === '/plugin-archive' ? refusal(holder(who), 'admin') : rest === '/media' ? refusal(holder(who), 'edit') : undefined
      if (why) return turnAway(req, res, 'forbidden', why)
      if (!(await disk.takes(length))) return turnAway(req, res, 'refused', DISK_FULL)
      // Sending the parts is using the project, as long as it takes, as its one request would be.
      if (kernels.has(project)) kernels.called(project)
      rule?.activity()
      try {
        await uploads.put(account, id, Number(n), req)
      } catch (error) {
        // A page that went mid-part sends it again.
        if (req.destroyed) return
        throw error
      }
      const whole = await uploads.whole(account, id, count)
      if (!whole) return res.writeHead(204).end()
      // Once the kernel answered, or the page went, the parts are of no more use: a page sends a failed upload anew.
      res.on('close', () => {
        uploads.remove(account, id).catch((error: unknown) => log(`could not remove upload ${id}: ${String(error)}`))
      })
      return toProject(req, res, new URL(to, url), project, rest, who, whole)
    }

    async function handle(req: IncomingMessage, res: ServerResponse) {
      const url = new URL(req.url ?? '/', 'http://gateway')
      const { pathname } = url
      const safe = req.method === 'GET' || req.method === 'HEAD'
      const own = publicOrigin ?? `${secure(tls) ? 'https' : 'http'}://${req.headers.host}`
      const sites = /^\/rpc\/([^/]+)$/.exec(pathname)?.[1]
      // Before the check of where a POST comes from: an MCP client is no page and names no client, and its token,
      // which no browser sends by itself, is what lets it in.
      const mcpOf = /^\/p\/([0-9a-f]{16})\/mcp$/.exec(pathname)?.[1]
      if (mcpOf !== undefined) return agentMcp(req, res, url, mcpOf)
      // The browser extension pairs and makes its calls from its own pages, with its token and never a cookie; these
      // headers let it read the answers, and no site's page is given them.
      const { origin } = req.headers
      if (origin && EXTENSION_ORIGIN.test(origin) && (pathname === '/pair' || (sites !== undefined && SITES_CALLS.has(sites)))) {
        res.setHeader('access-control-allow-origin', origin)
        res.setHeader('vary', 'origin')
        if (req.method === 'OPTIONS')
          return res
            .writeHead(204, {
              'access-control-allow-methods': 'POST',
              'access-control-allow-headers': 'authorization, content-type',
              'access-control-max-age': '600',
            })
            .end()
        if (req.method !== 'POST') return turnAway(req, res, 'not-found', '没有这个页面')
        return sites === undefined ? pairDevice(req, res, 'extension') : sitesCall(req, res, sites)
      }
      // Only a program may pair as a desktop app: a page always names its origin, and no other site's page may send the
      // client header. Whether it may do what the desktop app's main process does is up to who lets it in (`Device.shell`).
      if (pathname === '/pair') {
        if (req.method !== 'POST' || origin !== undefined || req.headers[CLIENT_HEADER] !== 'desktop')
          return turnAway(req, res, 'forbidden', DESKTOP_PAIR)
        return pairDevice(req, res, 'desktop')
      }
      if (!safe && origin !== own && req.headers[CLIENT_HEADER] === undefined) return turnAway(req, res, 'forbidden', FOREIGN)
      if (safe && pathname === '/hello')
        return json(res, 200, { server: true, name, version, protocol: PROTOCOL, ...(shown ? { fingerprints: shown } : {}) })
      if (pathname === '/join' && (safe || req.method === 'POST')) return joinRoute(req, res, url)
      const share = /^\/s\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(pathname)?.[1]
      if (share !== undefined) return shareLinks.serve(req, res, url, share)
      if (safe && (await shareLinks.file(res, pathname))) return
      const inviteId = /^\/i\/([0-9a-f]{32})$/.exec(pathname)?.[1]
      if (inviteId !== undefined && req.method === 'POST') return redeem(req, res, inviteId)
      if (inviteId !== undefined && safe) {
        const invite = invites.find(inviteId)
        const person = invite && accounts.get(invite.account)
        if (!invite || !person) return turnAway(req, res, 'not-found', NO_INVITE)
        return invitePage(res, {
          server: name,
          person: person.name,
          expiresAt: invite.expiresAt,
          device: platform(req.headers['user-agent']),
        })
      }
      if (safe && pathname === '/') {
        const who = signedIn(req)
        if (!who) return notSignedIn(req, res, { href: '/join', text: '我已有账号' })
        return home(req, res, who, url.searchParams.has('joined'))
      }
      const call = /^\/gateway\/rpc\/([^/]+)$/.exec(pathname)?.[1]
      if ((call !== undefined && req.method === 'POST') || (safe && pathname === '/gateway/events')) {
        const who = signedIn(req)
        if (!who) return notSignedIn(req, res)
        const page = origin === own
        const signedOut = () => {
          if (signedIn(req)) return false
          notSignedIn(req, res)
          return true
        }
        if (call !== undefined)
          return gatewayCall(call, req, res, { ...who, ...byShell(req, who), ...(page && { page }) }, handlers, signedOut)
        streams.open(res, who)
        track(res, who.device.id, true)
        return
      }
      const [, upload, part] = /^\/uploads\/([0-9a-f]{32})(?:\/(\d{1,2}))?$/.exec(pathname) ?? []
      if (upload !== undefined) {
        const who = signedIn(req)
        if (!who) return notSignedIn(req, res)
        return uploadPart(req, res, url, who, upload, part)
      }
      const [, project, rest] = /^\/p\/([0-9a-f]{16})(\/.*)?$/.exec(pathname) ?? []
      if (project !== undefined) {
        const who = signedIn(req)
        if (!who) return notSignedIn(req, res)
        return toProject(req, res, url, project, rest ?? '', { ...who, ...byShell(req, who) })
      }
      turnAway(req, res, 'not-found', '没有这个页面')
    }

    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      finished(handle(req, res)).catch((error: unknown) => {
        log(`${req.method} ${new URL(req.url ?? '/', 'http://gateway').pathname} failed: ${String(error)}`)
        const { code, message, detail } = told(error, true)
        if (!res.headersSent) json(res, STATUS[code], { error: message, code, detail })
        else res.end()
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host
    const url = `${tls.mode === 'self-signed' || tls.mode === 'own' ? 'https' : 'http'}://${address}:${(server.address() as AddressInfo).port}/`
    log(`PiCreation server ${JSON.stringify(name)} ${version} on ${url}${publicOrigin ? `, reached at ${publicOrigin}/` : ''}`)
    if (tls.mode === 'none') loopback = new URL(url).origin
    const stopRenewing =
      tls.mode === 'own'
        ? renewTls(server as SecureServer, tls, log)
        : tls.mode === 'self-signed'
          ? renewSelfSigned(server as SecureServer)
          : () => undefined

    let owner = accounts.owner()
    if (!owner) {
      owner = await accounts.add(ownerName, 'owner')
      await mkdir(join(root, 'people', owner.id), { recursive: true })
      log(`made the owner's account ${owner.id}`)
    } else if (newOwnerInvite) await invites.voidFor(owner.id)
    else owner = undefined
    const certificate = shown ? [`  桌面应用指纹  ${shown.spki}`, `  浏览器 SHA-256 指纹  ${shown.certificate}`] : []
    if (owner) {
      const { id, code } = await invites.create(owner.id, { shell: true })
      const lines = [
        `PiCreation 服务器所有者的邀请，${INVITE_MS / 3_600_000} 小时内有效，只能用一次：`,
        `  链接    ${publicOrigin ? `${publicOrigin}/` : url}i/${id}`,
        `  邀请码  ${code}`,
        ...certificate,
      ]
      await writeAtomic(join(root, OWNER_INVITE), `${lines.join('\n')}\n`, 0o600)
      for (const line of lines) print(line)
      log(`made an invite for the owner, also in ${join(root, OWNER_INVITE)}`)
    } else if (shown) for (const line of ['服务器用自签证书，连接时核对：', ...certificate]) print(line)

    await worker.start()
    const sweep = setInterval(() => {
      void kernels.stopIdle()
      if (kernels.films()) rule?.filming()
      pairing.sweep()
      uploads.sweep().catch((error: unknown) => log(`could not remove old uploads: ${String(error)}`))
      // Its pages hear once the disk falls below the floor, or rises above it again.
      disk.state().catch((error: unknown) => log(`could not read the disk: ${String(error)}`))
    }, IDLE_SWEEP_MS)
    sweep.unref()
    return {
      url,
      finishJobs: (wait) => {
        kernels.closeFilms(UPDATING)
        return finishJobs(
          (call, args) => worker.call(call, args),
          () => kernels.films(),
          wait,
          log,
        )
      },
      close: async () => {
        clearInterval(sweep)
        stopRenewing()
        stopRevoke()
        stopAgentRevoke()
        stopAgentNews()
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()))
          server.closeAllConnections()
        })
        // Only once no request can start another; the root is let go only once each has saved and exited.
        await kernels.close()
        rule?.close()
        // After the kernels, whose runs it finishes no more and whose last calls it answers.
        await worker.close()
        // While the root is this gateway's alone.
        let timer: NodeJS.Timeout | undefined
        const late = new Promise<'late'>((resolve) => {
          timer = setTimeout(() => resolve('late'), CLOSE_WAIT_MS)
        })
        const saved = Promise.all([devices.close(), agentTokens.close(), Promise.allSettled(writing)])
        if ((await Promise.race([saved, late])) === 'late') log('stopped before everything was written: a file did not take it in time')
        clearTimeout(timer)
        await unlock()
      },
    }
  } catch (error) {
    await unlock()
    throw error
  }
}

const USAGE = `picreation-kernel serve --root <dir> [--host 127.0.0.1] [--port 47610] [--name <server name>] [--owner-name <name>]
  [--tls self-signed | --tls own --tls-cert <cert.pem> --tls-key <key.pem>
    | --tls platform --public-url https://… --trust-proxy <address or range>[,…] | --tls none]
  [--new-owner-invite] [--web <dir>] [--builtin-plugins <dir>] [--plugin-catalog <url|path>]
  [--sample-board <file.picreation>] [--max-projects 8] [--idle-project-minutes 15]`

/** The `--tls` mode the flags ask for; none when they name none, so the host's default applies. */
function tlsOf(values: {
  tls?: string | undefined
  'tls-cert'?: string | undefined
  'tls-key'?: string | undefined
  'public-url'?: string | undefined
  'trust-proxy'?: string[] | undefined
}): GatewayTls | undefined {
  const { tls: mode, 'tls-cert': cert, 'tls-key': key, 'public-url': publicUrl, 'trust-proxy': trustProxy } = values
  const own = cert !== undefined || key !== undefined
  const platform = publicUrl !== undefined || trustProxy !== undefined
  if (mode === undefined && !own && !platform) return undefined
  if ((mode === 'self-signed' || mode === 'none') && !own && !platform) return { mode }
  if (mode === 'own' && cert && key && !platform) return { mode, cert: resolve(cert), key: resolve(key) }
  if (mode === 'platform' && publicUrl && trustProxy && !own)
    return { mode, publicUrl, trustProxy: trustProxy.flatMap((entry) => entry.split(',')) }
  throw new Error(USAGE)
}

/**
 * The owner's name until they change it: the system user that runs the server, which the person who set it up knows
 * as theirs, where 所有者 would only repeat the role shown beside it. A user with no entry in the system's user list,
 * as a container run under a bare uid is, has no name, and the role stands in.
 */
function systemUser(): string {
  try {
    return userInfo().username
  } catch {
    return '所有者'
  }
}

/**
 * `picreation-kernel serve`: runs the gateway on `--root` until SIGINT or SIGTERM, with the projects' kernels run from
 * `kernel`, the kernel's own `cli.js`, and answers 0; or until SIGUSR2 with `<root>/update.json` asks it to stop for
 * an update (`update.ts`), and answers `UPDATE_EXIT`.
 */
export async function serveCommand(argv: string[], print: (line: string) => void, kernel: string, faults?: FaultSink): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '47610' },
      name: { type: 'string', default: hostname() },
      'owner-name': { type: 'string' },
      'new-owner-invite': { type: 'boolean', default: false },
      web: { type: 'string' },
      'builtin-plugins': { type: 'string' },
      'plugin-catalog': { type: 'string' },
      'sample-board': { type: 'string' },
      'max-projects': { type: 'string', default: '8' },
      'idle-project-minutes': { type: 'string', default: '15' },
      tls: { type: 'string' },
      'tls-cert': { type: 'string' },
      'tls-key': { type: 'string' },
      'public-url': { type: 'string' },
      'trust-proxy': { type: 'string', multiple: true },
    },
  })
  const tls = tlsOf(values)
  const port = Number(values.port)
  const maxProjects = Number(values['max-projects'])
  const idleProjectMinutes = Number(values['idle-project-minutes'])
  if (
    !values.root ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535 ||
    !Number.isInteger(maxProjects) ||
    maxProjects < 1 ||
    !(idleProjectMinutes > 0)
  )
    throw new Error(USAGE)
  const root = resolve(values.root)
  const logFile = join(root, 'gateway.log')
  let logging = Promise.resolve()
  const log = (line: string) => {
    print(line)
    logging = logging
      .then(() => appendFile(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }))
      .catch((error: unknown) => print(`could not write ${logFile}: ${String(error)}`))
  }
  if (faults) {
    faults.log = log
    faults.last = () => logging
  }
  // Before the gateway takes the root's lock, by which `update` finds it.
  const asks = new UpdateAsks()
  const gateway = await startGateway({
    root,
    host: values.host,
    port,
    ...(tls ? { tls } : {}),
    name: values.name,
    ownerName: values['owner-name'] ?? systemUser(),
    newOwnerInvite: values['new-owner-invite'],
    kernel,
    ...(values.web ? { web: resolve(values.web) } : {}),
    ...(values['builtin-plugins'] ? { builtInPlugins: resolve(values['builtin-plugins']) } : {}),
    ...(values['plugin-catalog'] ? { pluginCatalog: values['plugin-catalog'] } : {}),
    ...(values['sample-board'] ? { sampleBoard: resolve(values['sample-board']) } : {}),
    maxProjects,
    idleProjectMinutes,
    print,
    log,
  })
  const pidFile = join(root, 'gateway.pid')
  await writeFile(pidFile, `${process.pid}\n`)
  const stopped = Promise.withResolvers<void>()
  process.once('SIGINT', () => stopped.resolve())
  process.once('SIGTERM', () => stopped.resolve())
  const request = await serveUntil(root, stopped.promise, asks, gateway.finishJobs, log)
  await rm(pidFile, { force: true })
  await gateway.close()
  if (request) {
    const error = await answerRequest(root, request)
    log(
      error
        ? `could not put the new version in place, the one before starts again: ${error}`
        : `stopped for an update, to start again on ${join(request.install, 'app')}`,
    )
  }
  await logging
  return request ? UPDATE_EXIT : 0
}
