/**
 * The servers the window can move to (the 服务器 place). Each loads in a session of its own, `persist:server-<id>`,
 * which takes no certificate for the server's host but the pinned one and adds the device's token to the requests for
 * the server's origin alone, as `Authorization`, never in a URL. Adding one reads the server's certificate in a
 * throwaway session first: it must match the invite's fingerprint, or, with none, the user compares and trusts it,
 * unless a public authority vouches for it. A person's own new desktop pairs the same way, with the server's address
 * and a code from a signed-in device of theirs in place of the invite's link and code. Main's own requests to a server go through its session, pin and all, and
 * only they keep the shell's header, which a server takes making an agent token on (`SHELL_HEADER`).
 *
 * A server reached over SSH is at the local end of a tunnel this machine's kernel keeps (`sshTunnel`), its host keys
 * pinned there standing for the certificate's pin. The tunnel is open while the server is the one chosen and shown, or
 * while main asks it something, and closed otherwise.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { promisify } from 'node:util'
import { session, type Session } from 'electron'
import { PROTOCOL } from '@picreation/kernel/shared/api'
import { MEDIA_ID } from '@picreation/kernel/shared/mediaId'
import { cleanName } from '@picreation/kernel/shared/delivery'
import type { LetLoose, TokenRequest } from '@picreation/kernel/shared/admin'
import {
  SHELL_HEADER,
  type AgentMcp,
  type AgentTokenInfo,
  type DeviceInfo,
  type InviteInfo,
  type JoinInfo,
  type MemberInfo,
} from '@picreation/kernel/shared/gateway'
import { because, messageOf, worded } from '@picreation/kernel/shared/reason'
import { CLIENT_HEADER } from '@picreation/kernel/shared/rpc'
import type { SshServer } from '@picreation/kernel/shared/calls/machines'
import type { ServerAdded, ServerProblem, ServerStatus, SshLogin } from '../shared/shell'
import { GESTURE_MS, type Gesture } from './pasteGate'
import {
  parseInvite,
  pinOf,
  protocolProblem,
  ServerList,
  verdict,
  withToken,
  type Invite,
  type Keychain,
  type ServerEntry,
} from './serverList'

const HELLO_MS = 10_000
/** A project's picture on a server, which a drag out may fetch. */
const PICTURE = /^\/p\/[0-9a-f]{16}\/assets\/([^/]+)$/
/** Where on a server an upload may go: a project's pictures, or its bundles to import. */
const UPLOAD = /^\/p\/[0-9a-f]{16}\/(assets|projects\/import)$/
/** A download a project's page readied on a server (`prepareDownload`), with the name it is served under. */
const DOWNLOAD = /^\/p\/[0-9a-f]{16}\/export\/[0-9a-f-]{36}\/([^/]+)$/
/**
 * The names Windows keeps for devices, which no file may have, with an extension or without, and with spaces before
 * it: the consoles, and the ports numbered 0 to 9 or with a superscript ¹, ² or ³.
 */
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(\.|$)/i
/** The file types a prepared export makes, including a self-contained model but not an external-resource glTF. */
const EXPORTED = /\.(png|jpe?g|webp|gif|mp4|webm|wav|mp3|glb|zip|json|txt)$/i
/**
 * How long after a click or key press a save may still open the save dialog with it, once: time for a slow server to
 * ready the download, and no click of long ago opens one later.
 */
const DIALOG_MS = 30_000

/**
 * The name to save download `path` of a server under on this computer: the last part of the name it is served under,
 * without what some system would refuse (`cleanName`), and never one Windows keeps for a device. Only a type an export
 * makes is saved, so no page saves a program or a shortcut as such. What is in a zip is not looked at, as a browser
 * does not look: the mark the file gets (`markDownloaded`) has the system ask before running what comes out of it.
 */
function downloadName(path: string): string {
  const served = DOWNLOAD.exec(path)?.[1]
  if (served === undefined) throw new Error('expected a download of a project')
  const name = cleanName(decodeURIComponent(served).split(/[\\/]/).at(-1) ?? '')
  if (!EXPORTED.test(name)) throw new Error(`不能保存这种文件：${name}`)
  return RESERVED.test(name) ? `_${name}` : name
}

/**
 * Writes `body` to `file` as it arrives, so no download is ever held whole in memory; with `wx`, only where no file is.
 * A file not written whole is deleted, so no part of a download is left to pass for all of it.
 */
async function writeStreamed(file: string, body: ReadableStream<Uint8Array>, flags: 'w' | 'wx'): Promise<void> {
  const handle = await open(file, flags)
  try {
    await pipeline(Readable.fromWeb(body as NodeReadableStream), handle.createWriteStream())
  } catch (error) {
    await rm(file, { force: true })
    throw error
  }
}

/** What marking a saved download takes of the system: which one it is, and running a program, as macOS's xattr. */
export interface DownloadMarks {
  platform: NodeJS.Platform
  run(file: string, args: string[]): Promise<unknown>
}

const THIS_SYSTEM: DownloadMarks = { platform: process.platform, run: promisify(execFile) }

/**
 * Marks `file`, saved from a server at `origin`, as a browser marks a download from the internet, so the system asks
 * before running a program that is it or comes out of it, as out of a zip: on Windows with the Zone.Identifier stream
 * of the Internet zone, as Chromium writes it (components/services/quarantine/quarantine_win.cc); on macOS with the
 * quarantine attribute, flagged as downloaded, which Chromium leaves to a service Electron does not connect, so a
 * download of Electron's own would have none. Linux has no such mark.
 */
async function markDownloaded(file: string, origin: string, { platform, run }: DownloadMarks): Promise<void> {
  if (platform === 'win32') await writeFile(`${file}:Zone.Identifier`, `[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=${origin}\r\n`)
  if (platform !== 'darwin') return
  // Flags (0x0001 is downloaded, as browsers set it), when in seconds, and by what, each as the attribute keeps it.
  const now = Math.floor(Date.now() / 1000).toString(16)
  await run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0081;${now};PiCreation;`, file])
}

/** Writes `body` into `folder` as `name`, or 「名字 (2).png」 and on, never over a file there; answers the file written. */
async function writeNew(folder: string, name: string, body: ReadableStream<Uint8Array>): Promise<string> {
  const ext = extname(name)
  for (let n = 1; ; n++) {
    const file = join(folder, n === 1 ? name : `${name.slice(0, name.length - ext.length)} (${n})${ext}`)
    try {
      await writeStreamed(file, body, 'wx')
      return file
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

/** How often main asks this machine's kernel whether the tunnel of the server the window shows still stands. */
const WATCH_MS = 5000

/** This machine's kernel's tunnels to servers reached over SSH. */
export interface Tunnels {
  /** Opens the tunnel to `server`, on `local` when that port is free, and answers its port. */
  open(server: SshServer, local?: number): Promise<number>
  close(alias: string): Promise<void>
  /** Resolves while the tunnel stands, up or being opened again; rejects with why it closed for good. */
  check(alias: string): Promise<void>
}

/** The server's answer, or its error as the gateway words it. */
async function answer<T>(res: Response): Promise<T> {
  const body = (await res.json()) as T & { error?: string }
  if (!res.ok) throw new Error(body.error ?? `服务器出错（状态码 ${res.status}）`)
  return body
}

/**
 * This desktop as the person's list of devices names it, as a browser is named after itself and its system: the
 * computer's own name is often its user's, which on an approval card reads as another person asking to join.
 */
const SYSTEMS: Partial<Record<NodeJS.Platform, string>> = { linux: 'Linux', win32: 'Windows', darwin: 'Mac' }
const DEVICE = `桌面版（${SYSTEMS[process.platform] ?? process.platform}）`

/**
 * Signs this desktop in at `origin` through session `probe`: by redeeming `invite`, or for a pairing, by asking to join
 * with its code, which waits until a signed-in device of the person's lets this one in.
 */
async function signIn(probe: Session, origin: string, invite: Invite) {
  const ask = (path: string, body: object) =>
    probe.fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CLIENT_HEADER]: 'desktop' },
      body: JSON.stringify({ code: invite.code, name: DEVICE, ...body }),
    })
  return answer<{ token: string; account: ServerEntry['account'] }>(
    await (invite.id === undefined ? ask('/pair', {}) : ask(`/i/${invite.id}`, { kind: 'desktop' })),
  )
}

export class Servers {
  readonly list: ServerList
  /**
   * Why the window is not on a server it was sent to, by server. One that could not be reached is forgotten at the next
   * move; a changed certificate only once it is trusted, the server removed, or reached: the network service keeps a
   * session's refusal and does not ask the proc again, so it would not be found a second time.
   */
  readonly problems = new Map<string, ServerProblem>()
  /** The server just added, whose first page is told it joined (`joined`). */
  #added: string | null = null
  /** The pictures fetched for dragging out, by their path on the server. */
  readonly #fetched = new Map<string, string>()
  readonly #temp: string
  readonly #ownProxy: (session: Session) => Promise<void>
  readonly #tunnels: Tunnels
  readonly #marks: DownloadMarks
  /** How many of main's asks are under way, by server reached over SSH, each keeping its tunnel open. */
  readonly #asking = new Map<string, number>()
  /** The latest watch on a tunnel (`watch`); any before it stops. */
  #watch = 0
  /**
   * The value main's own requests carry the shell's header with. A request that has no web contents is not always
   * main's: a service worker the server's page registers has none either, and it cannot know this.
   */
  readonly #mark = randomBytes(16).toString('hex')

  /**
   * `ownProxy` takes a session out of the proxy the user set for this machine's kernel: a server is reached the way the
   * system reaches it, whether or not this machine's kernel runs. `marks` is how downloads saved are marked.
   */
  constructor(
    file: string,
    keychain: Keychain,
    temp: string,
    ownProxy: (session: Session) => Promise<void>,
    tunnels: Tunnels,
    marks: DownloadMarks = THIS_SYSTEM,
  ) {
    this.list = new ServerList(file, keychain)
    this.#temp = temp
    this.#ownProxy = ownProxy
    this.#tunnels = tunnels
    this.#marks = marks
  }

  /**
   * Runs `ask` on server `entry` as it is reachable now: one reached over SSH through its tunnel, opened first, and
   * moved to the tunnel's port when its own was taken.
   */
  async #reach<T>(entry: ServerEntry, ask: (at: ServerEntry) => Promise<T>): Promise<T> {
    const { ssh } = entry
    if (!ssh) return ask(entry)
    this.#asking.set(entry.id, (this.#asking.get(entry.id) ?? 0) + 1)
    try {
      const url = `http://127.0.0.1:${await this.#tunnels.open(ssh, Number(new URL(entry.url).port))}`
      return await ask(url === entry.url ? entry : await this.list.move(entry.id, url))
    } finally {
      const left = (this.#asking.get(entry.id) ?? 1) - 1
      if (left) this.#asking.set(entry.id, left)
      else this.#asking.delete(entry.id)
      await this.#settle(entry)
    }
  }

  /** Whether the window is on server `entry`, or on its way there. */
  #shows(entry: ServerEntry): boolean {
    return this.list.current?.id === entry.id && !this.problems.has(entry.id)
  }

  /** Closes the tunnel of server `entry` unless the window is on it, or on its way there, or main is asking it something. */
  async #settle(entry: ServerEntry): Promise<void> {
    if (!entry.ssh || this.#asking.has(entry.id) || this.#shows(entry)) return
    await this.#tunnels.close(entry.ssh.alias)
  }

  /**
   * Watches the tunnel of server `entry`, reached over SSH, while the window shows it: once the tunnel closes for good,
   * such as for a host key that changed, `lost` hears why. The kernel's own retries after a drop go on meanwhile.
   */
  watch(entry: ServerEntry, lost: (error: unknown) => void): void {
    const { ssh } = entry
    if (!ssh) return
    const mine = ++this.#watch
    const live = () => mine === this.#watch && this.#shows(entry)
    const next = () =>
      void setTimeout(() => {
        if (!live()) return
        this.#tunnels.check(ssh.alias).then(next, (error: unknown) => {
          if (live()) lost(error)
        })
      }, WATCH_MS).unref()
    next()
  }

  /**
   * The session of `entry` under its pin: the network service keeps the verdicts a session's proc gave, a refusal too,
   * so a key trusted after it was refused gets a session that has not refused it.
   */
  partition = (entry: ServerEntry): string => `persist:server-${entry.id}${entry.spki ? `-${entry.spki.replaceAll('-', '')}` : ''}`

  /** The session `entry` loads in, pinned to its certificate and signed in as this desktop. */
  async session(entry: ServerEntry): Promise<Session> {
    const ses = session.fromPartition(this.partition(entry))
    await this.#ownProxy(ses)
    const host = new URL(entry.url).hostname
    ses.setCertificateVerifyProc((request, callback) => {
      if (request.hostname !== host) return callback(-3)
      const presented = pinOf(request.certificate.data)
      const said = verdict(entry.spki, presented)
      if (said === -2) this.problems.set(entry.id, { kind: 'certificate', pinned: entry.spki!, presented })
      callback(said)
    })
    const token = await this.list.token(entry)
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = withToken(details.url, entry.url, token, details.requestHeaders)
      // The page sends this desktop's token as main does, so the shell's header is all that tells main's request apart.
      const main = details.webContentsId === undefined
      const requestHeaders = Object.fromEntries(
        Object.entries(headers).filter(([name, value]) => name.toLowerCase() !== SHELL_HEADER || (main && value === this.#mark)),
      )
      callback({ requestHeaders })
    })
    // The server's page may write to the clipboard and go full screen; it is not given the camera, the microphone, the
    // location or notifications without the user's say. Nor may it read the clipboard: a read needs no gesture, so the
    // owner's plugins could read what the user copied, passwords too. Its 粘贴 asks the shell to paste instead, which
    // hands the clipboard over in a paste event once for each click or key press of the user's (`pasteGate.ts`).
    ses.setPermissionRequestHandler((_contents, permission, callback) =>
      callback(permission === 'clipboard-sanitized-write' || permission === 'fullscreen'),
    )
    ses.setPermissionCheckHandler((_contents, permission) => permission !== 'clipboard-read')
    return ses
  }

  /** Fetches `path` of server `entry` through its session, as this desktop. */
  async #fetch(entry: ServerEntry, path: string, init: RequestInit = {}): Promise<Response> {
    const ses = await this.session(entry)
    const headers = { ...(init.headers as Record<string, string>), [CLIENT_HEADER]: 'desktop' }
    return ses.fetch(`${entry.url}${path}`, { ...init, headers: withToken(entry.url, entry.url, await this.list.token(entry), headers) })
  }

  /**
   * Chooses server `id`, or 本机 with null, for the window and the next start, forgetting why servers were not shown but
   * for a changed certificate: the next move finds the rest again.
   */
  async choose(id: string | null): Promise<void> {
    if (id !== null && !this.list.get(id)) throw new Error('没有这台服务器')
    for (const [server, problem] of this.problems) if (problem.kind !== 'certificate') this.problems.delete(server)
    const before = this.list.current
    await this.list.choose(id)
    if (before) await this.#settle(before)
  }

  /** Keeps why server `entry` could not be shown, as the window goes back to 本机, and closes its tunnel. */
  async unreachable(entry: ServerEntry, error: unknown): Promise<void> {
    if (!this.problems.has(entry.id)) this.problems.set(entry.id, { kind: 'unreachable', ...worded(because('无法连接', error)) })
    await this.#settle(entry)
  }

  /**
   * Gets server `entry` ready to show: its tunnel, its session, and its `/hello` read through it; answers the entry as
   * it is now. One that speaks another protocol than this app, or no longer signs this desktop in, is refused, keeping
   * why, rather than shown to fail in ways the person cannot act on: a page turned away for a revoked token offers
   * pairing again, which a desktop cannot do, as the token goes with every request.
   */
  open(entry: ServerEntry): Promise<ServerEntry> {
    return this.#reach(entry, async (at) => {
      const hello = await answer<{ protocol?: number }>(await this.#fetch(at, '/hello', { signal: AbortSignal.timeout(HELLO_MS) }))
      const problem = protocolProblem(hello.protocol, PROTOCOL) ?? (await this.#signedOut(at))
      if (!problem) return at
      this.problems.set(entry.id, problem)
      throw new Error(problem.message)
    })
  }

  /** Why server `entry` will not show this desktop's page: it signed this desktop out, its device removed or its account disabled. */
  async #signedOut(entry: ServerEntry): Promise<Extract<ServerProblem, { kind: 'signed-out' }> | null> {
    const res = await this.#fetch(entry, '/gateway/rpc/devices.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
      signal: AbortSignal.timeout(HELLO_MS),
    })
    return res.status === 401 ? { kind: 'signed-out', message: '这台电脑已在服务器上登出：移除这台服务器，再用新的邀请连接。' } : null
  }

  async status(id: string): Promise<ServerStatus> {
    const entry = this.list.get(id)
    if (!entry) throw new Error('没有这台服务器')
    try {
      const hello = await this.#reach(entry, async (at) => {
        const res = await this.#fetch(at, '/hello', { signal: AbortSignal.timeout(HELLO_MS) })
        return res.ok ? ((await res.json()) as { protocol?: number }) : null
      })
      if (hello) {
        const problem = protocolProblem(hello.protocol, PROTOCOL)
        if (problem) this.problems.set(id, problem)
        // Answering `/hello` does not sign the desktop in again: only connecting asks that (`open`).
        else if (this.problems.get(id)?.kind !== 'signed-out') this.problems.delete(id)
      }
      return hello ? 'online' : 'offline'
    } catch (error) {
      if (this.problems.get(id)?.kind === 'certificate') return 'changed'
      console.error(`[servers] ${entry.url} did not answer: ${messageOf(error)}`)
      return 'offline'
    }
  }

  /**
   * Signs this desktop in with the invite or pairing in `text` (`parseInvite`); `trust` is a fingerprint the user
   * compared and accepted. A pairing answers once a signed-in device of the person's approved it.
   */
  async add(text: string, trust?: string): Promise<ServerAdded> {
    const invite = parseInvite(text)
    const expected = invite.spki ?? trust
    const probe = session.fromPartition(`probe-${randomBytes(8).toString('hex')}`)
    await this.#ownProxy(probe)
    const host = new URL(invite.origin).hostname
    let presented: string | undefined
    let vouched = false
    probe.setCertificateVerifyProc((request, callback) => {
      if (request.hostname !== host) return callback(-3)
      presented = pinOf(request.certificate.data)
      vouched = request.verificationResult === 'net::OK'
      callback(verdict(expected, presented))
    })
    let hello: { server?: boolean; name?: string }
    try {
      hello = await answer(await probe.fetch(`${invite.origin}/hello`, { signal: AbortSignal.timeout(HELLO_MS) }))
    } catch (error) {
      if (presented && expected && presented !== expected) return { state: 'mismatch', expected, presented }
      if (presented && !expected && !vouched) return { state: 'trust', presented }
      throw because(`无法连接 ${invite.origin}`, error)
    }
    if (hello.server !== true) throw new Error(`${invite.origin} 不是 PiCreation 服务器`)
    const issued = await signIn(probe, invite.origin, invite)
    const server = { url: invite.origin, name: hello.name ?? host, account: issued.account, ...(expected && { spki: expected }) }
    const entry = await this.list.add(server, issued.token)
    this.problems.delete(entry.id)
    this.#added = entry.id
    return { state: 'added', id: entry.id }
  }

  /** Whether server `id` was just added, once: its first page says the device joined, and the next does not. */
  joined(id: string): boolean {
    const just = this.#added === id
    if (just) this.#added = null
    return just
  }

  /**
   * Signs this desktop in with the invite in `text` at a server reached over SSH as `login`, through a tunnel to the
   * port of the invite's link on the server's own loopback; answers the server's id. The tunnel closes after: the window
   * opens it again once it moves there.
   */
  async addSsh(text: string, login: SshLogin): Promise<string> {
    const invite = parseInvite(text)
    const link = new URL(invite.origin)
    // A gateway that speaks HTTPS would need its certificate pinned as well, and the tunnel already hides the traffic.
    if (link.protocol !== 'http:') throw new Error('经 SSH 连接的服务器要用 --tls none 启动，它的地址形如 http://127.0.0.1:端口')
    const ssh: SshServer = { ...login, remote: Number(link.port || 80) }
    const url = `http://127.0.0.1:${await this.#tunnels.open(ssh)}`
    try {
      const probe = session.fromPartition(`probe-${randomBytes(8).toString('hex')}`)
      const hello = await answer<{ server?: boolean; name?: string }>(
        await probe.fetch(`${url}/hello`, { signal: AbortSignal.timeout(HELLO_MS) }),
      )
      if (hello.server !== true) throw new Error(`${login.host} 上的端口 ${ssh.remote} 不是 PiCreation 服务器`)
      const issued = await signIn(probe, url, invite)
      const entry = await this.list.add({ url, name: hello.name ?? login.host, account: issued.account, ssh }, issued.token)
      this.problems.delete(entry.id)
      this.#added = entry.id
      return entry.id
    } finally {
      await this.#tunnels.close(ssh.alias)
    }
  }

  /** Makes agent token `request` of this desktop's account at server `entry`, as only main may (`SHELL_HEADER`). */
  agentToken(entry: ServerEntry, request: TokenRequest): Promise<{ token: string; info: AgentTokenInfo; mcp: AgentMcp }> {
    return this.#ask(entry, 'agentTokens.create', request)
  }

  /** The agent tokens of this desktop's account at server `entry`. */
  agentTokens(entry: ServerEntry): Promise<AgentTokenInfo[]> {
    return this.#ask(entry, 'agentTokens.list', null)
  }

  /** Has this desktop's account's agent token `id` at server `entry` reach all they may, as main makes one. */
  async raiseToken(entry: ServerEntry, id: string): Promise<void> {
    await this.#ask(entry, 'agentTokens.raise', id)
  }

  /** Has an agent of this desktop's account go by 全部放行 as `request` says, set at the kernel of its project `project`. */
  async letLoose(entry: ServerEntry, project: string, request: LetLoose): Promise<void> {
    await this.#ask(entry, 'setAgentMode', { ...request, mode: 'bypass' }, `/p/${project}/rpc`)
  }

  /** The devices asking to join this desktop's account at server `entry`. */
  joins(entry: ServerEntry): Promise<JoinInfo[]> {
    return this.#ask(entry, 'devices.joins')
  }

  /** Lets in the device asking as join `id` at server `entry`, as one that may ask the person as this desktop does. */
  async approveJoin(entry: ServerEntry, id: string): Promise<void> {
    await this.#ask(entry, 'devices.approve', id)
  }

  /** Whether server `entry` lets this desktop do what only the system's dialog confirms, and pass that on (`DeviceInfo.shell`). */
  async marked(entry: ServerEntry): Promise<boolean> {
    return (await this.#ask<DeviceInfo[]>(entry, 'devices.list')).some((device) => device.current && device.shell)
  }

  /** The people of server `entry`, whose owner this desktop is signed in as. */
  members(entry: ServerEntry): Promise<MemberInfo[]> {
    return this.#ask(entry, 'members.list')
  }

  /** Makes a member called `name` at server `entry`, whose invite lets their desktop app ask them as this one does. */
  invite(entry: ServerEntry, name: string): Promise<{ member: MemberInfo; invite: InviteInfo }> {
    return this.#ask(entry, 'members.invite', name)
  }

  /** Makes such an invite for member `id` of server `entry`. */
  reinvite(entry: ServerEntry, id: string): Promise<InviteInfo> {
    return this.#ask(entry, 'members.reinvite', id)
  }

  /** What server `entry` answers call `name` of main's own, the gateway's or at `path` a project's, marked as only main may (`SHELL_HEADER`). */
  #ask<T>(entry: ServerEntry, name: string, arg?: unknown, path = '/gateway/rpc'): Promise<T> {
    return this.#reach(entry, async (at) =>
      answer<T>(
        await this.#fetch(at, `${path}/${name}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', [SHELL_HEADER]: this.#mark },
          body: JSON.stringify(arg === undefined ? [] : [arg]),
        }),
      ),
    )
  }

  /** The names of the people other than this desktop's account with a page or call open at server `entry` now. */
  async online(entry: ServerEntry): Promise<string[]> {
    const members = await this.#reach(entry, async (at) =>
      answer<{ id: string; name: string; online: boolean }[]>(
        await this.#fetch(at, '/gateway/rpc/members.list', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '[]',
          signal: AbortSignal.timeout(HELLO_MS),
        }),
      ),
    )
    return members.filter((m) => m.online && m.id !== entry.account.id).map((m) => m.name)
  }

  /**
   * Signs this desktop out at server `id`, then forgets the server and its session; false when the server was not told.
   * One that no longer signs the desktop in has signed it out already.
   */
  async remove(id: string): Promise<boolean> {
    const entry = this.list.get(id)
    if (!entry) return true
    const signOut = (at: ServerEntry) =>
      this.#fetch(at, '/gateway/rpc/devices.remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([entry.deviceId]),
        signal: AbortSignal.timeout(HELLO_MS),
      })
    const told = await this.#reach(entry, signOut).then(
      (res) => res.ok || res.status === 401,
      (error: unknown) => {
        console.error(`[servers] could not sign out at ${entry.url}: ${messageOf(error)}`)
        return false
      },
    )
    await session.fromPartition(this.partition(entry)).clearStorageData()
    await this.list.remove(id)
    this.problems.delete(id)
    await this.#settle(entry)
    return told
  }

  /** Pins the certificate server `id` presents now, once `typed` is the first group of its fingerprint. */
  async trust(id: string, typed: string): Promise<void> {
    const problem = this.problems.get(id)
    if (problem?.kind !== 'certificate') throw new Error('这台服务器的证书没有改变')
    if (typed.trim().toUpperCase() !== problem.presented.slice(0, 4)) throw new Error('输入的不是新指纹的第一组')
    const before = this.list.get(id)!
    await this.list.pin(id, problem.presented)
    this.problems.delete(id)
    await session.fromPartition(this.partition(before)).clearStorageData()
  }

  /** Uploads each of `files` to `target` on server `entry`, a project's pictures or imports; the server's answers. */
  async upload(entry: ServerEntry, target: string, files: string[]): Promise<unknown[]> {
    if (!UPLOAD.test(target)) throw new Error('expected a project’s assets or projects/import')
    const answers: unknown[] = []
    // One after another, as the page's own uploads go: each is read whole, as Electron sends a body.
    for (const file of files) answers.push(await answer(await this.#fetch(entry, target, { method: 'POST', body: await readFile(file) })))
    return answers
  }

  /** Fetches picture `path` of server `entry` to a file named `name`, for `fetched` to drag out. */
  async prefetch(entry: ServerEntry, path: string, name: string): Promise<void> {
    const asset = PICTURE.exec(path)?.[1]
    if (!asset || !MEDIA_ID.test(asset)) throw new Error('expected a picture of a project')
    const res = await this.#fetch(entry, path)
    if (!res.ok) throw new Error(`服务器出错（状态码 ${res.status}）`)
    // A dropped file keeps the name it is dragged with, and an asset's own name is the hash of its bytes; pictures share
    // a name when they come from one description, so each is kept in a folder of its own hash.
    const ext = extname(asset)
    const folder = join(this.#temp, 'picreation-drag', basename(asset, ext))
    await mkdir(folder, { recursive: true })
    const file = join(folder, `${cleanName(basename(name))}${ext}`)
    await writeFile(file, Buffer.from(await res.arrayBuffer()))
    this.#fetched.set(path, file)
  }

  /**
   * Saves download `path` of server `entry` (a project's `<base>export/<id>/<name>`, as `prepareDownload` answers) on
   * this computer, fetched through the server's session as a picture to drag out is and written as it comes
   * (`writeStreamed`). Each save uses up a click or key press of the person's in the window, as a paste does: `gesture`
   * answers the last one nothing used. With `again`, within `GESTURE_MS` of one that presses a button, the download
   * goes into the folder one was saved into last from that server, under its name there (`downloadName`), never over a
   * file; else, within `DIALOG_MS` of any, to the file `choose` picks, offered that name in that folder, which becomes
   * the folder saved into last. Answers the name it went under, null when `choose` picks none, and then fetches nothing.
   */
  async saveDownload(
    entry: ServerEntry,
    path: string,
    again: boolean,
    gesture: () => Gesture | undefined,
    choose: (name: string, folder: string | undefined) => Promise<string | null>,
  ): Promise<string | null> {
    // Judged as fetched: resolved as a URL, `..` and a backslash, which a URL takes for a slash, have gone.
    const url = new URL(path, entry.url)
    if (url.origin !== new URL(entry.url).origin || url.search || url.hash) throw new Error('expected a download of a project')
    const name = downloadName(url.pathname)
    // Any script on the page can ask, its owner's plugins too: so a file goes into a folder unasked only right after the
    // person's own click or key press, and the dialog opens no more often than they give one.
    const given = gesture()
    if (given === undefined || given.since > DIALOG_MS) throw new Error('请再点一次保存')
    const fetched = async () => {
      const res = await this.#fetch(entry, url.pathname)
      if (!res.ok || !res.body) throw new Error(`服务器出错（状态码 ${res.status}），请稍后再试`)
      return res.body
    }
    const { folder } = entry
    if (again) {
      if (folder === undefined) throw new Error('先用「保存…」选一个文件夹')
      // Only what presses 保存到上次的文件夹 writes unasked, a click or Enter or Space on it, as the app has no shortcut
      // for it: a key typed anywhere else, and one the server readied too long after, go through the dialog instead.
      if (given.presses && given.since <= GESTURE_MS) {
        const written = await writeNew(folder, name, await fetched()).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') throw new Error('上次的文件夹已不在，请用「保存…」另选一个')
          throw error
        })
        await this.#markSaved(entry, written)
        return basename(written)
      }
    }
    const file = await choose(name, folder)
    if (file === null) return null
    await writeStreamed(file, await fetched(), 'w')
    await this.#markSaved(entry, file)
    if (dirname(file) !== folder) await this.list.keepFolder(entry.id, dirname(file))
    return basename(file)
  }

  /**
   * Marks `file`, saved from server `entry`, as downloaded (`markDownloaded`). A disk that takes no mark, such as a FAT
   * drive, keeps the file unmarked, which is logged: Chromium lets a download finish then too, as such a failure does
   * not pass and no server can bring it about (components/download/internal/common/base_file.cc).
   */
  async #markSaved(entry: ServerEntry, file: string): Promise<void> {
    await markDownloaded(file, new URL(entry.url).origin, this.#marks).catch((error: unknown) =>
      console.error(`[servers] could not mark ${file} as downloaded: ${messageOf(error)}`),
    )
  }

  /** The file `prefetch` fetched picture `path` to. */
  fetched(path: string): string {
    const file = this.#fetched.get(path)
    if (!file) throw new Error('the picture was not fetched first')
    return file
  }
}
