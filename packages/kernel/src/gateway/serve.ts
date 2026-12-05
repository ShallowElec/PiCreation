/**
 * The gateway, `picreation-kernel serve --root <dir>`: the one listener of a server several people use, which knows
 * its accounts, their devices and the invites they sign in with (see `accounts.ts`, `devices.ts`, `invites.ts`).
 *
 * `<root>` holds `accounts.json`, `devices.json` and `invites.json`, a folder `people/<account>/` for each person,
 * `projects.json` with the projects (see `projects.ts`) and a folder `kernels/<project>/` for each project's kernel (see
 * `kernels.ts`), `gateway.log` with what the gateway did, never a secret, and `gateway.pid` while it runs. One gateway
 * runs on a root at a time (`<root>/.lock`).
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
 * 503 with `Retry-After`. Any other request while none runs is 503 这个项目已暂停，请重新打开页面. The
 * kernel's admin channel, pairing, MCP and `?token=` are not reachable through it. Everything else is 404. Each
 * address may try 10 codes a minute. A device is signed in by its token as `Authorization: Bearer`, or as the cookie
 * `picreation`, HttpOnly and SameSite=Lax, so a project's link opened from a chat arrives signed in;
 * every request but GET and HEAD must come from the gateway's own pages (`Origin`) or name its client in
 * `x-picreation-client`, which no other site's page can send without the gateway's leave, else 403.
 */
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { version } from '../../package.json'
import { attemptLimit, body, platform, TooLarge } from '../http'
import { Held, takeLock } from '../lock'
import { writeAtomic } from '../project'
import { PROTOCOL } from '../shared/api'
import { ROLES } from '../shared/auth'
import { CLIENT_HEADER, KernelError, PAUSED_CODE, STATUS, type ErrorCode } from '../shared/rpc'
import { NEW_PROJECT } from '../workspace'
import { Accounts, type Account } from './accounts'
import { Devices, LAPSE_MS, type Device, type DeviceKind } from './devices'
import { INVITE_MS, Invites, SERVER_WINDOW_MS, type Refusal } from './invites'
import { Full, Kernels, type KernelState } from './kernels'
import { Lifecycle } from './lifecycle'
import { failedPage, invitePage, noticePage, preparingPage } from './pages'
import { People } from './people'
import { ProjectIndex, type ProjectEntry } from './projects'
import { forward } from './proxy'

export interface GatewayOptions {
  root: string
  /** 127.0.0.1 to serve this machine only; another address or 0.0.0.0 to serve a network. */
  host: string
  /** 0 picks a free port. */
  port: number
  /** The server's name, as people see it. */
  name: string
  /** The owner's name, for the account the first start makes. */
  ownerName: string
  newOwnerInvite: boolean
  /** The file a project's kernel runs: the kernel's own `cli.js`. */
  kernel: string
  /** The built web UI the project kernels serve; without it they serve only their API. */
  web?: string
  /** How many project kernels may run at once. */
  maxProjects: number
  /** How long a project kernel with nothing under way runs on, in minutes, before it stops. */
  idleProjectMinutes: number
  /** The time in ms, for when a project was last used; `Date.now` unless a test moves it. */
  now?: () => number
  /** The console: the owner's invite is printed here and nowhere else but `owner-invite.txt`. */
  print(line: string): void
  /** What the gateway did, for its log. */
  log(line: string): void
}

export interface Gateway {
  url: string
  close(): Promise<void>
}

export const OWNER_INVITE = 'owner-invite.txt'
const COOKIE = 'picreation'
const CODE_TRIES = 10
const CODE_WINDOW_MS = 60_000

const NO_DEVICE = '请打开服务器所有者发来的邀请链接，用邀请里的验证码登录。'
const NO_INVITE = '这个邀请不存在、已经用过或已经失效，请向服务器的所有者重新获取。'
const WRONG_CODE = '验证码不对，请核对邀请里的六位数字。'
const VOIDED = '验证码错了太多次，这个邀请已经失效，请向服务器的所有者重新获取。'
const TOO_MANY = '尝试次数太多，请一分钟后再试。'
const BUSY = `尝试次数过多，请 ${SERVER_WINDOW_MS / 60_000} 分钟后再试`
const FOREIGN = '只接受来自本服务器页面的请求'
const NO_PROJECT = '没有这个项目'
const SERVER_FULL = '服务器正忙，请稍后再试'
const PAUSED = '这个项目已暂停，请重新打开页面'
/** How often idle project kernels are looked for. */
const IDLE_SWEEP_MS = 60_000

const json = (res: ServerResponse, status: number, value: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value))

/** Turns a request away: a person in a browser reads why on a page, a program gets `{ error, code }`. */
function turnAway(
  req: IncomingMessage,
  res: ServerResponse,
  code: ErrorCode | 'unauthorized' | 'busy' | typeof PAUSED_CODE,
  text: string,
): void {
  const status = code === 'unauthorized' ? 401 : code === 'busy' ? 429 : code === PAUSED_CODE ? 503 : STATUS[code]
  if (req.headers.accept?.includes('text/html')) return noticePage(res, status, status === 401 ? '需要邀请' : '无法继续', text)
  json(res, status, { error: text, code: code === 'unauthorized' ? 'forbidden' : code === 'busy' ? 'refused' : code })
}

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

/** Starts the gateway on `root`, making its owner and their invite on the first start; refused while another runs there. */
export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  const { root, host, port, name, ownerName, newOwnerInvite, print, log } = options
  await mkdir(root, { recursive: true, mode: 0o700 })
  const unlock = await takeLock(join(root, '.lock'), false).catch((error: unknown) => {
    if (error instanceof Held) throw new Error(`另一个 PiCreation 服务器（pid ${error.holder.pid}）正在使用 ${root}`)
    throw error
  })
  try {
    const accounts = new Accounts(join(root, 'accounts.json'))
    const devices = new Devices(join(root, 'devices.json'), log)
    const invites = new Invites(join(root, 'invites.json'))
    const projects = new ProjectIndex(join(root, 'projects.json'))
    await Promise.all([accounts.load(), devices.load(), invites.load(), projects.load()])
    const people = new People(root, log)
    const kernels: Kernels = new Kernels({
      root,
      entry: options.kernel,
      args: options.web ? ['--web', options.web] : [],
      max: options.maxProjects,
      idleMs: options.idleProjectMinutes * 60_000,
      log,
      ...(options.now ? { now: options.now } : {}),
      asked: (project, ask) => lifecycle.answer(project, ask),
    })
    const lifecycle = new Lifecycle({ root, version, accounts, projects, people, kernels, log })
    /** Each account's first project while it is being made, so two first visits at once make one. */
    const making = new Map<string, Promise<ProjectEntry>>()
    const server = createServer()
    const mayTry = attemptLimit(CODE_TRIES, CODE_WINDOW_MS)

    /** The responses open for each device, which its revocation ends. */
    const open = new Map<string, Set<ServerResponse>>()
    const stopRevoke = devices.onRevoke((id) => {
      for (const res of open.get(id) ?? []) res.destroy()
    })
    const track = (res: ServerResponse, id: string) => {
      const set = open.get(id) ?? new Set()
      open.set(id, set.add(res))
      res.on('close', () => {
        set.delete(res)
        if (!set.size) open.delete(id)
      })
    }

    /** The signed-in device that made `req`, and its account; null without one, or for a disabled account's. */
    const signedIn = (req: IncomingMessage): { device: Device; account: Account } | null => {
      const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
      // A token is all base64url, written into the cookie as it is.
      const cookie = req.headers.cookie
        ?.split(/;\s*/)
        .find((c) => c.startsWith(`${COOKIE}=`))
        ?.slice(COOKIE.length + 1)
      const token = bearer ?? cookie
      const device = token === undefined ? null : devices.verify(token, req.socket.remoteAddress ?? '')
      const account = device && accounts.get(device.account)
      return device && account && !account.disabled ? { device, account } : null
    }

    async function redeem(req: IncomingMessage, res: ServerResponse, id: string) {
      const address = req.socket.remoteAddress ?? ''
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
      // Control characters would break the lines the device list is shown in.
      const device = sent.name.replace(/\p{C}/gu, ' ').trim().slice(0, 40) || platform(req.headers['user-agent'])
      /** Shows the invite again with `problem`, while it still works; else turns the request away with it. */
      const again = (code: ErrorCode, problem: string) => {
        const invite = invites.find(id)
        const person = invite && accounts.get(invite.account)
        if (program || !invite || !person) return turnAway(req, res, code, problem)
        invitePage(res, { status: STATUS[code], person: person.name, expiresAt: invite.expiresAt, device, problem })
      }
      if (!invites.find(id)) return turnAway(req, res, 'not-found', NO_INVITE)
      // Six digits are all a code can be; anything else is no guess at one, and is not counted.
      if (!/^\d{6}$/.test(sent.code)) return again('invalid', WRONG_CODE)
      let result: { issued: { token: string; account: Account } } | { refused: Refusal }
      try {
        result = await invites.redeem(id, sent.code, async (accountId) => {
          const account = accounts.get(accountId)
          if (!account || account.disabled) throw new KernelError('not-found', NO_INVITE)
          const { token } = await devices.add(account.id, device, sent.kind, address)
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
      res
        .writeHead(303, {
          location: '/',
          'set-cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${LAPSE_MS / 1000}`,
        })
        .end()
    }

    /** Sends `account` on to the project it opened last, or the newest it owns; one is made on its first visit. */
    async function home(res: ServerResponse, account: Account) {
      let project = (await lifecycle.last(account.id)) ?? projects.ownedBy(account.id).at(-1)
      if (!project) {
        const made =
          making.get(account.id) ??
          (async () => {
            const folder = join('people', account.id, 'projects', NEW_PROJECT)
            await mkdir(join(root, folder), { recursive: true })
            const entry = await projects.add(NEW_PROJECT, account.id, folder)
            log(`made the first project ${entry.id} of ${account.name} (${account.id})`)
            return entry
          })().finally(() => making.delete(account.id))
        making.set(account.id, made)
        project = await made
      }
      res.writeHead(302, { location: `/p/${project.id}/` }).end()
    }

    /** Passes a request for project `id`'s `rest` (after `/p/<id>`) on to its kernel, started first when none runs. */
    function toProject(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
      id: string,
      rest: string,
      who: { device: Device; account: Account },
    ) {
      const project = projects.get(id)
      if (!project || project.owner !== who.account.id) return turnAway(req, res, 'not-found', NO_PROJECT)
      const base = `/p/${id}/`
      // Without the slash, the page's relative addresses would resolve against `/p/`.
      if (!rest) return res.writeHead(308, { location: `${base}${url.search}` }).end()
      // The kernel's own machine's ways in: its admin channel and MCP take this machine's word, and pairing and a
      // launch token in the address would hand out a token of the kernel's own.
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
        if (page) return failedPage(res, project.name, state.message, base)
        return json(res, 503, { error: state.message, code: 'unavailable' })
      }
      if (state.phase === 'starting') {
        if (page) return preparingPage(res, project.name)
        res.setHeader('retry-after', '2')
        return json(res, 503, { error: '正在准备这个项目', code: 'unavailable' })
      }
      // Its page, opened: the project the person opened last, which `/` sends them on to.
      if (page)
        lifecycle
          .opened(who.account.id, project)
          .catch((error: unknown) => log(`could not remember the project opened last: ${String(error)}`))
      if (req.method !== 'GET' && req.method !== 'HEAD') kernels.called(id)
      track(res, who.device.id)
      const { account } = who
      forward(req, res, `${url.pathname}${url.search}`, state.port, state.token, {
        account: { id: account.id, name: account.name },
        scopes: [...ROLES[account.role]],
        root: join(root, 'people', account.id),
      })
    }

    async function handle(req: IncomingMessage, res: ServerResponse) {
      const url = new URL(req.url ?? '/', 'http://gateway')
      const { pathname } = url
      const safe = req.method === 'GET' || req.method === 'HEAD'
      if (!safe && req.headers.origin !== `http://${req.headers.host}` && req.headers[CLIENT_HEADER] === undefined)
        return turnAway(req, res, 'forbidden', FOREIGN)
      if (safe && pathname === '/hello') return json(res, 200, { server: true, name, version, protocol: PROTOCOL })
      const inviteId = /^\/i\/([0-9a-f]{32})$/.exec(pathname)?.[1]
      if (inviteId !== undefined && req.method === 'POST') return redeem(req, res, inviteId)
      if (inviteId !== undefined && safe) {
        const invite = invites.find(inviteId)
        const person = invite && accounts.get(invite.account)
        if (!invite || !person) return turnAway(req, res, 'not-found', NO_INVITE)
        return invitePage(res, { person: person.name, expiresAt: invite.expiresAt, device: platform(req.headers['user-agent']) })
      }
      if (safe && pathname === '/') {
        const who = signedIn(req)
        if (!who) return turnAway(req, res, 'unauthorized', NO_DEVICE)
        return home(res, who.account)
      }
      const [, project, rest] = /^\/p\/([0-9a-f]{16})(\/.*)?$/.exec(pathname) ?? []
      if (project !== undefined) {
        const who = signedIn(req)
        if (!who) return turnAway(req, res, 'unauthorized', NO_DEVICE)
        return toProject(req, res, url, project, rest ?? '', who)
      }
      turnAway(req, res, 'not-found', '没有这个页面')
    }

    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      handle(req, res).catch((error: unknown) => {
        log(`${req.method} ${new URL(req.url ?? '/', 'http://gateway').pathname} failed: ${String(error)}`)
        if (!res.headersSent) json(res, 500, { error: error instanceof Error ? error.message : String(error), code: 'internal' })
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
    const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host
    const url = `http://${shown}:${(server.address() as AddressInfo).port}/`
    log(`PiCreation server ${JSON.stringify(name)} ${version} on ${url}`)

    let owner = accounts.owner()
    if (!owner) {
      owner = await accounts.add(ownerName, 'owner')
      await mkdir(join(root, 'people', owner.id), { recursive: true })
      log(`made the owner's account ${owner.id}`)
    } else if (newOwnerInvite) await invites.voidFor(owner.id)
    else owner = undefined
    if (owner) {
      const { id, code } = await invites.create(owner.id)
      const lines = [
        `PiCreation 服务器所有者的邀请，${INVITE_MS / 3_600_000} 小时内有效，只能用一次：`,
        `  链接    ${url}i/${id}`,
        `  验证码  ${code}`,
      ]
      await writeAtomic(join(root, OWNER_INVITE), `${lines.join('\n')}\n`, 0o600)
      for (const line of lines) print(line)
      log(`made an invite for the owner, also in ${join(root, OWNER_INVITE)}`)
    }

    const sweep = setInterval(() => void kernels.stopIdle(), IDLE_SWEEP_MS)
    sweep.unref()
    return {
      url,
      close: async () => {
        clearInterval(sweep)
        stopRevoke()
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()))
          server.closeAllConnections()
        })
        // Only once no request can start another; the root is let go only once each has saved and exited.
        await kernels.close()
        await unlock()
      },
    }
  } catch (error) {
    await unlock()
    throw error
  }
}

const USAGE = `picreation-kernel serve --root <dir> [--host 127.0.0.1] [--port 47610] [--name <server name>] [--owner-name <name>]
  [--new-owner-invite] [--web <dir>] [--max-projects 8] [--idle-project-minutes 15]`

/**
 * `picreation-kernel serve`: runs the gateway on `--root` until SIGINT or SIGTERM, with the projects' kernels run from
 * `kernel`, the kernel's own `cli.js`.
 */
export async function serveCommand(argv: string[], print: (line: string) => void, kernel: string): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' },
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '47610' },
      name: { type: 'string', default: hostname() },
      'owner-name': { type: 'string', default: '所有者' },
      'new-owner-invite': { type: 'boolean', default: false },
      web: { type: 'string' },
      'max-projects': { type: 'string', default: '8' },
      'idle-project-minutes': { type: 'string', default: '15' },
    },
  })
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
  const gateway = await startGateway({
    root,
    host: values.host,
    port,
    name: values.name,
    ownerName: values['owner-name'],
    newOwnerInvite: values['new-owner-invite'],
    kernel,
    ...(values.web ? { web: resolve(values.web) } : {}),
    maxProjects,
    idleProjectMinutes,
    print,
    log,
  })
  const pidFile = join(root, 'gateway.pid')
  await writeFile(pidFile, `${process.pid}\n`)
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve)
    process.once('SIGTERM', resolve)
  })
  await rm(pidFile, { force: true })
  await gateway.close()
  await logging
}
