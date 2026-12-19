/**
 * Who may call a worker besides the holder of its launch token, the owner's computer that started it (`worker.json`),
 * which is the admin client `owner` and is never written here. Each other client has a token of its own, made at the
 * worker's machine by `picreation-kernel worker-client add` and kept in `<data>/clients.json` as a SHA-256 only, so the
 * file opens nothing. An `admin` client may do anything the owner may; a `kernel` client, such as a project kernel of a
 * server, may only see the worker and run on it, for the accounts in its list.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { writeAtomic } from './project'
import { ROLES, type Principal } from './shared/auth'
import { KernelError } from './shared/rpc'
import { lockWorker, WorkerRunning } from './worker'

const FILE = 'clients.json'
const TOKEN = /^pcw_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/
/** What a kernel client may do: see the worker's machine and run on it, nothing that changes it. */
const KERNEL_SCOPES: Principal['scopes'] = ['view', 'run']

const clientSchema = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{16}$/),
  kind: z.enum(['admin', 'kernel']),
  name: z.string().min(1).max(200),
  /** The SHA-256 of its token's secret, in hex. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  /** For a kernel client: the accounts it may name (`jobsSubmit`, `downloadsStart`); none until set. */
  accounts: z.array(z.string().min(1).max(100)).optional(),
  /** For a kernel client: which of `accounts` is the server's owner's, if one is. */
  owner: z.string().min(1).max(100).optional(),
  createdAt: z.number(),
})
type Client = z.infer<typeof clientSchema>
export type ClientKind = Client['kind']
/** A client as it is listed: never its hash. */
export type ClientInfo = Omit<Client, 'hash'>

const fileSchema = z.strictObject({ clients: z.array(clientSchema) })

const sha256 = (text: string) => createHash('sha256').update(text).digest()

export class WorkerClients {
  readonly #file: string
  /** This process's changes of the file, one after the other, so none is lost to another made meanwhile. */
  #writing: Promise<unknown> = Promise.resolve()
  /** The principals `verify` made, told so from the owner's and those of `tokens.json`, which share their ids' form. */
  readonly #made = new WeakSet<Principal>()

  constructor(dataDir: string) {
    this.#file = join(dataDir, FILE)
  }

  /**
   * The clients as the file holds them now, read every time, synchronously: tokens are checked on every request, and
   * a token revoked at the command line, by another process, must stop working at its next request.
   */
  #current(): Map<string, Client> {
    let text: string
    try {
      text = readFileSync(this.#file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return new Map()
    }
    return new Map(fileSchema.parse(JSON.parse(text)).clients.map((c) => [c.id, c]))
  }

  /** Writes the clients `change` makes of those the file holds when this process's earlier changes are written. */
  #change<T>(change: (clients: Map<string, Client>) => T): Promise<T> {
    const changed = this.#writing.then(async () => {
      const clients = this.#current()
      const result = change(clients)
      await writeAtomic(this.#file, JSON.stringify({ clients: [...clients.values()] }), 0o600)
      return result
    })
    this.#writing = changed.catch(() => undefined)
    return changed
  }

  /** Who holds `token`: a principal whose id is the client's; null for a token of no client. */
  verify(token: string): Principal | null {
    const [, id, secret] = TOKEN.exec(token) ?? []
    const client = id === undefined ? undefined : this.#current().get(id)
    if (!client || secret === undefined || !timingSafeEqual(sha256(secret), Buffer.from(client.hash, 'hex'))) return null
    const principal: Principal = {
      id: client.id,
      name: client.name,
      kind: client.kind === 'admin' ? 'person' : 'device',
      scopes: client.kind === 'admin' ? [...ROLES.owner] : [...KERNEL_SCOPES],
      createdAt: client.createdAt,
      expiresAt: null,
    }
    this.#made.add(principal)
    return principal
  }

  /**
   * Whether `principal`, as `verify` made it, is of a client revoked since: a revoke at the command line is another
   * process's, which no listener hears, so the streams it holds open are looked at again.
   */
  revoked(principal: Principal): boolean {
    return this.#made.has(principal) && !this.#current().has(principal.id)
  }

  /** The accounts client `id` may name; empty for one that is no kernel client. */
  accountsOf(id: string): string[] {
    return this.#current().get(id)?.accounts ?? []
  }

  /** The server's owner's account among those client `id` may name; undefined when it names none of the owner's. */
  ownerOf(id: string): string | undefined {
    return this.#current().get(id)?.owner
  }

  /** Makes a client and keeps its token's hash; the token itself is in this answer only. */
  async add(kind: ClientKind, name: string): Promise<{ client: ClientInfo; token: string }> {
    const id = randomBytes(8).toString('hex')
    const secret = randomBytes(32).toString('base64url')
    const client: Client = clientSchema.parse({ id, kind, name, hash: sha256(secret).toString('hex'), createdAt: Date.now() })
    await this.#change((clients) => clients.set(id, client))
    const { hash: _, ...info } = client
    return { client: info, token: `pcw_${id}_${secret}` }
  }

  list(): ClientInfo[] {
    return [...this.#current().values()].map(({ hash: _, ...info }) => info)
  }

  async revoke(id: string): Promise<void> {
    await this.#change((clients) => {
      if (!clients.delete(id)) throw new KernelError('not-found', `没有客户端 ${id}`)
    })
  }

  /**
   * Sets the accounts kernel client `id` may name, as the gateway keeps them to the people with access to its project,
   * and which of them is the server's owner's (`owner`), if one is.
   */
  async setAccounts(id: string, accounts: string[], owner?: string): Promise<void> {
    if (owner !== undefined && !accounts.includes(owner)) throw new KernelError('invalid', '所有者的账号不在这个客户端的账号里')
    await this.#change((clients) => {
      const client = clients.get(id)
      if (client?.kind !== 'kernel') throw new KernelError('not-found', `没有这个项目内核客户端 ${id}`)
      const { owner: _owner, ...rest } = client
      clients.set(id, { ...rest, accounts: [...new Set(accounts)], ...(owner === undefined ? {} : { owner }) })
    })
  }
}

const USAGE = `picreation-kernel worker-client add --data <dir> --kind kernel|admin --name <name>
picreation-kernel worker-client list --data <dir>
picreation-kernel worker-client revoke --data <dir> <id>
picreation-kernel worker-client accounts --data <dir> <id> [<account>...]`

/**
 * `picreation-kernel worker-client …` on the worker data folder `--data`, at the worker's machine. A change is refused
 * while a worker runs there, which a server's gateway does with the clients of its project kernels, by the worker's
 * calls (`clientAdd`); the command holds the worker's lock while it writes, so none starts meanwhile.
 */
export async function workerClientCommand(argv: string[], print: (line: string) => void): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { data: { type: 'string' }, kind: { type: 'string' }, name: { type: 'string' } },
  })
  const [command, id, ...rest] = positionals
  const { data, kind, name } = values
  if (!data) throw new Error(USAGE)
  const clients = new WorkerClients(data)
  if (command === 'list' && id === undefined) {
    for (const c of clients.list()) print([c.id, c.kind, c.name, ...(c.accounts ?? [])].join('\t'))
    return
  }
  const unlock = await lockWorker(data).catch((error: unknown) => {
    if (error instanceof WorkerRunning) throw new Error('worker 正在运行，请在应用里管理客户端')
    throw error
  })
  try {
    if (command === 'add') {
      if ((kind !== 'kernel' && kind !== 'admin') || !name || id !== undefined) throw new Error(USAGE)
      // The token is shown this once; only its hash is kept.
      return print((await clients.add(kind, name)).token)
    }
    if (command === 'revoke' && id !== undefined && !rest.length) return await clients.revoke(id)
    if (command === 'accounts' && id !== undefined) return await clients.setAccounts(id, rest)
    throw new Error(USAGE)
  } finally {
    await unlock()
  }
}
