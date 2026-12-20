/**
 * The servers this desktop signed in to, kept in `<userData>/servers.json` (user-only) with the one chosen last, and
 * what is decided about them without Electron: reading a pasted invite, a certificate's pin, and which requests carry
 * the device's token. Each entry keeps its token sealed by the system keychain (`safeStorage`), never in the clear.
 */
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import type { SshServer } from '@picreation/kernel/shared/calls/machines'
import { spkiPin } from '@picreation/kernel/shared/gateway'
import { INVITE_LINK, type ServerProblem, type ServersState } from '../shared/shell'

export interface ServerEntry {
  id: string
  /**
   * Its origin: `https:`, or `http:` on this machine's loopback only, where nothing crosses a network; for a server
   * reached over SSH, the local end of its tunnel, which moves when that port is taken.
   */
  url: string
  /** Reached through a tunnel this machine's kernel keeps open (`sshTunnel`), whose host key check stands for a pin. */
  ssh?: SshServer
  name: string
  /** The pin its certificate must match; none when a public authority vouches for it, or over loopback HTTP. */
  spki?: string
  account: { id: string; name: string; role: 'owner' | 'member' }
  /** This desktop's device at the server, which signing out removes there. */
  deviceId: string
  /** The device's token, sealed by the keychain. */
  sealed: string
  /**
   * The folder on this computer a download from the server was saved into last, which 保存到上次的文件夹 saves into
   * again; never told to the server, whose page learns only whether there is one.
   */
  folder?: string
}

export interface Keychain {
  seal(text: string): Promise<string>
  open(sealed: string): Promise<string>
}

/**
 * What a pasted invite names: the server's origin, the invite's id and code, and the certificate's pin if it has one.
 * Without an id it is a pairing: the server's address and a code made on a signed-in device of the person's own.
 */
export interface Invite {
  origin: string
  id?: string
  code: string
  spki?: string
}

// An address with a path is a mistyped invite link: read as a pairing, its code would count against the codes waiting.
const ADDRESS = /\b(https?:\/\/[^\s/]+)(\/\S*)?/
const PIN = /\b[0-9A-Fa-f]{4}(?:-[0-9A-Fa-f]{4}){7}\b/
// Read once the link and the pin are taken out, so no run of their digits passes for the code.
const CODE = /(?<!\d)\d{6}(?!\d)/
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/
const TOKEN = /^pd_([0-9a-f]{16})_[A-Za-z0-9_-]{43}$/
const NO_LINK = '没有找到邀请链接或服务器地址，它们形如 https://<服务器>/i/<32 位字母和数字> 或 https://<服务器>'

/**
 * The invite in `text`, as the server prints it or as copied from anywhere: the link, the code and the fingerprint; or
 * a pairing, the server's address in place of the link.
 */
export function parseInvite(text: string): Invite {
  const link = INVITE_LINK.exec(text)
  const address = link ? null : ADDRESS.exec(text)
  const found = link ?? address
  if (!found || (address && (address[2] ?? '/') !== '/')) throw new Error(NO_LINK)
  const url = new URL(found[1]!)
  // Over plain HTTP the device's token would cross the network readable to anyone on the way.
  if (url.protocol !== 'https:' && !LOOPBACK.test(url.hostname)) throw new Error(`${link ? '邀请链接' : '服务器地址'}需以 https:// 开头`)
  const rest = text.replace(found[0], ' ')
  const pin = PIN.exec(rest)
  const code = CODE.exec(rest.replace(PIN, ' '))
  if (!code) throw new Error(link ? '没有找到六位邀请码' : '没有找到六位配对码')
  return { origin: url.origin, ...(link && { id: link[2]! }), code: code[0], ...(pin && { spki: pin[0].toUpperCase() }) }
}

/** The pin of the certificate `pem`, as the server shows it (`spkiPin`). */
export function pinOf(pem: string): string {
  const key = new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' })
  return spkiPin(createHash('sha256').update(key).digest('hex'))
}

/**
 * What a certificate verify proc answers for a server pinned to `pin` presenting `presented`: 0 takes it, whoever
 * signed it, and -2 refuses any other; with no pin, -3 leaves it to the system's own check, which takes a public
 * authority's certificate.
 */
export const verdict = (pin: string | undefined, presented: string): 0 | -2 | -3 => (pin === undefined ? -3 : presented === pin ? 0 : -2)

/**
 * Why a server whose `/hello` says protocol `server` cannot be shown by an app of protocol `app`; null when they match.
 * A gateway that names none predates the protocol and is the older one.
 */
export function protocolProblem(server: number | undefined, app: number): Extract<ServerProblem, { kind: 'protocol' }> | null {
  if (server === app) return null
  const message = (server ?? 0) < app ? '服务器版本较旧，请让所有者更新服务器' : '应用版本较旧，请更新应用'
  return { kind: 'protocol', message }
}

/** The headers to send a request for `url` with: the server's token added when `url` is the server's own origin. */
export function withToken(url: string, origin: string, token: string, headers: Record<string, string>): Record<string, string> {
  return new URL(url).origin === origin ? { ...headers, Authorization: `Bearer ${token}` } : headers
}

interface Kept {
  current: string | null
  servers: ServerEntry[]
}

export class ServerList {
  readonly #file: string
  readonly #keychain: Keychain
  #kept: Kept = { current: null, servers: [] }

  constructor(file: string, keychain: Keychain) {
    this.#file = file
    this.#keychain = keychain
  }

  async load(): Promise<void> {
    const text = await readFile(this.#file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (text === null) return
    try {
      this.#kept = JSON.parse(text) as Kept
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      throw new Error(`${this.#file} 无法读取，删除这个文件会忘掉所有服务器`, { cause: error })
    }
  }

  /** The server chosen last, which the window opens on. */
  get current(): ServerEntry | undefined {
    return this.get(this.#kept.current)
  }

  get(id: string | null): ServerEntry | undefined {
    return this.#kept.servers.find((s) => s.id === id)
  }

  /**
   * The server on remote machine `machine`, signed in to when it was opened to several people: by the SSH login its
   * tunnel takes, pinned under the machine's id, or by `address`, where people reach it.
   */
  onMachine(machine: string, address: string | undefined): ServerEntry | undefined {
    return this.#kept.servers.find((s) => s.ssh?.alias === machine || (address !== undefined && s.url === address))
  }

  /** The list as this machine's page sees it, with why the window is not on a server, from `problems`. */
  view(problems: ReadonlyMap<string, ServerProblem>): ServersState {
    return {
      current: this.#kept.current,
      servers: this.#kept.servers.map(({ id, name, url, account, ssh }) => {
        const problem = problems.get(id)
        const at = ssh && { ssh: { host: ssh.host, port: ssh.port, user: ssh.user } }
        return { id, name, url, account: { name: account.name, role: account.role }, ...at, ...(problem && { problem }) }
      }),
    }
  }

  /**
   * Keeps a server signed in to with `token`; one already listed at the same address, or behind the same SSH login and
   * port, is replaced and keeps its id.
   */
  async add(server: Omit<ServerEntry, 'id' | 'deviceId' | 'sealed'>, token: string): Promise<ServerEntry> {
    const deviceId = TOKEN.exec(token)?.[1]
    if (!deviceId) throw new Error('服务器给的设备令牌格式不对')
    const at = ({ url, ssh }: Pick<ServerEntry, 'url' | 'ssh'>) => (ssh ? `ssh://${ssh.user}@${ssh.host}:${ssh.port}/${ssh.remote}` : url)
    const before = this.#kept.servers.find((s) => at(s) === at(server))
    const entry: ServerEntry = {
      ...server,
      id: before?.id ?? randomBytes(8).toString('hex'),
      deviceId,
      sealed: await this.#keychain.seal(token),
    }
    await this.#save({ ...this.#kept, servers: [...this.#kept.servers.filter((s) => s !== before), entry] })
    return entry
  }

  token(entry: ServerEntry): Promise<string> {
    return this.#keychain.open(entry.sealed)
  }

  async choose(id: string | null): Promise<void> {
    await this.#save({ ...this.#kept, current: id })
  }

  /** Pins server `id` to the certificate `spki`, after the user trusted it. */
  async pin(id: string, spki: string): Promise<ServerEntry> {
    const entry = this.get(id)
    if (!entry) throw new Error('没有这台服务器')
    const pinned = { ...entry, spki }
    await this.#save({ ...this.#kept, servers: this.#kept.servers.map((s) => (s === entry ? pinned : s)) })
    return pinned
  }

  /** Keeps `folder` as the one a download from server `id` was saved into last. */
  async keepFolder(id: string, folder: string): Promise<ServerEntry> {
    const entry = this.get(id)
    if (!entry) throw new Error('没有这台服务器')
    const kept = { ...entry, folder }
    await this.#save({ ...this.#kept, servers: this.#kept.servers.map((s) => (s === entry ? kept : s)) })
    return kept
  }

  /** Moves server `id`, reached over SSH, to `url`, its tunnel's local end now. */
  async move(id: string, url: string): Promise<ServerEntry> {
    const entry = this.get(id)
    if (!entry) throw new Error('没有这台服务器')
    const moved = { ...entry, url }
    await this.#save({ ...this.#kept, servers: this.#kept.servers.map((s) => (s === entry ? moved : s)) })
    return moved
  }

  async remove(id: string): Promise<void> {
    const { current, servers } = this.#kept
    await this.#save({ current: current === id ? null : current, servers: servers.filter((s) => s.id !== id) })
  }

  /** Writes the list whole or not at all, readable by this user alone, then keeps it. */
  async #save(kept: Kept): Promise<void> {
    await writeFile(`${this.#file}.tmp`, JSON.stringify(kept, null, 2), { mode: 0o600 })
    await rename(`${this.#file}.tmp`, this.#file)
    this.#kept = kept
  }
}
