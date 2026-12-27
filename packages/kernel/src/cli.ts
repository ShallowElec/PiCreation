/**
 * `picreation-kernel`: runs the kernel and serves it, and the web UI, over HTTP until stopped. It prints the address to
 * open, token included. `picreation-kernel tokens …` instead makes, lists and revokes tokens of the kernel running on
 * `--data`, and `picreation-kernel pair …` makes a code a device pairs with, both through its admin channel. `picreation-kernel mcp` is an external agent's MCP
 * over stdio, proxied to the running kernel's `/mcp` (see `mcp/stdio.ts`). `picreation-kernel serve` runs a server's
 * gateway instead (see `gateway/serve.ts`), and `picreation-kernel update` updates a server installed from its tarball
 * (see `gateway/update.ts`).
 *
 * `--worker` runs it as a worker instead (see `worker.ts`): on 127.0.0.1 only, without projects, page, admin channel or
 * MCP, and it writes `<data>/worker.json` once it listens; with `--no-halt` it never shuts its machine down.
 * `--disk-floor <bytes>` has a worker take no new job, nor a download a kernel client starts, and any other kernel
 * export no film, while its disk has less free. `picreation-kernel worker-client …` makes, lists and revokes the tokens
 * of a worker's other clients, and sets the accounts a kernel client may name (see `workerClients.ts`).
 *
 * `--host` and `--port` are where the kernel always listens, or with `--next-free-port` the next free port above a taken
 * one; turning on remote access through the admin channel adds a second listener for the network, and share links on
 * the local network another that serves them alone (see `remote.ts`). `--tls-cert` and `--tls-key` make the first one
 * HTTPS.
 * `--base /p/<project>/` serves every route under that path instead of the root, as a server does for each project's
 * kernel (see `http.ts`). `--principal-header` serves requests with the launch token as the person a gateway in front of
 * it names in a header, for a kernel only that gateway reaches. That person's folder must be `<people>/<account>`
 * (`--people`), where their own keys are kept. The kernel's own vault's key is then kept in a file, `--vault-key` or
 * `<data>/../vault.key`, so the credentials open in a new container of the server. With `--project <dir>`, it opens
 * that project at start and never another, as a server runs a kernel per project; `--person-store gateway` leaves
 * each person's own state, and opening, making and trashing projects, to the gateway that started it (see
 * `gatewayLink.ts`). `--server-name` is the server's name, which pages show (`Session.server`); and `--client-of <url>`
 * with `--worker-token-file <file>` runs everything on the server's worker at `url`, a kernel client of it with the token
 * in that file, which only its user may read; with `--person-store gateway` too, the owner's pages administer that
 * worker through the gateway, which alone holds its admin's token (`serverAdmin.ts`).
 *
 * A shell that starts it with an IPC channel (`child_process.fork`, with JSON serialization: a shell's V8 may not read
 * the kernel's structured clones) hears `{ type: 'ready', port }` once it listens, or
 * `{ type: 'failed', message }`, and `{ type: 'proxy', proxy }` with the user's proxy at start and whenever it changes;
 * with `--project`, also `{ type: 'busy', runs, turns, films, exports, unsaved }` whenever the runs, agent turns or film
 * jobs under way change in number, or the projects it exports (`exports`, their folders), or whether its last changes
 * could not be saved (`unsaved`), and `{ type: 'shares', ids }` with the project's share links once it is open and
 * whenever they change. It shuts down after the last save when told `{ type: 'shutdown' }` or when the shell goes away. Started with `--keychain`, the kernel keeps its secrets with the
 * shell's OS keychain, asking it `{ type: 'keychain', id, op, data }` to encrypt or decrypt and hearing
 * `{ type: 'keychain', id, data }` or `{ type: 'keychain', id, error }` back. `--desktop-app` says the desktop app started
 * it, whose pages may then not have an agent go by 全部放行 (`modeSetter.ts`).
 */
import { randomBytes } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { stdin, stdout } from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chineseIssues } from '@picreation/plugin-api/issues'
import { version } from '../package.json'
import { adminSecret, pairCommand, publishAdmin, tokensCommand } from './admin'
import { fakeAgentModels } from './fakeAgent'
import type { ModeSet } from './shared/agentMode'
import { catchFaults, type FaultSink } from './faults'
import { GatewayLink, type GatewayAnswer, type GatewayAsk, type Refused } from './gatewayLink'
import { serveCommand } from './gateway/serve'
import { updateCommand } from './gateway/update'
import { basePath, serve, type Server } from './http'
import { createKernel, type Busy, type Kernel, type WorkerKernel } from './kernel'
import type { Keychain } from './secrets'
import { Held, lockDataFolder, ProjectInUse } from './lock'
import { mcpCommand, publishMcp } from './mcp/stdio'
import { CATALOG_URL } from './pluginCatalog'
import type { TlsFiles } from './shared/admin'
import { messageOf, worded } from './shared/reason'
import { exitNow, outliveReaders, stopAndExit } from './stopping'
import { lockWorker, publishWorker, workerClientOf, workerRefusal } from './worker'
import { workerClientCommand } from './workerClients'
import type { Person } from './workspace'

/**
 * Who has the data folder a kernel was to use: process `pid`, on machine `host` when that is another than this one, for
 * certain (`sure`) or for all that can be told. A type, not an interface, so it reads as JSON (`cli.test.ts`).
 */
export type FolderHeld = { pid: number; sure: boolean; host?: string }

/** What the kernel tells the shell that started it. */
export type KernelReport =
  | { type: 'ready'; port: number }
  /** `detail` is what the system said. With `held` when another kernel has the data folder, with `remedy` as `ProjectInUse` has it. */
  | { type: 'failed'; message: string; detail?: string; held?: FolderHeld; remedy?: string }
  /** The proxy the user set, empty for none. */
  | { type: 'proxy'; proxy: string }
  /** Asks the keychain to encrypt text (`data`), answered in base64, or to decrypt base64 (`data`), answered as text. */
  | { type: 'keychain'; id: number; op: 'encrypt' | 'decrypt'; data: string }
  /** What is under way, which a server keeps the kernel up for. */
  | ({ type: 'busy' } & Busy)
  /** The ids of the project's share links, which a server's gateway routes `/s/<id>` by. */
  | { type: 'shares'; ids: string[] }
  /** Asks a server's gateway (`GatewayLink`), which answers with the same `id`. */
  | { type: 'ask'; id: number; ask: GatewayAsk }
  /** Has done what a server's gateway asked as `id`, or says why not. */
  | { type: 'answer'; id: number; error?: Refused }
/** What a shell tells the kernel it started. */
export type ShellMessage =
  /** Stop after the last save; `closed`, from a server's gateway, is why, which the project's pages hear first. */
  | { type: 'shutdown'; closed?: string }
  | { type: 'keychain'; id: number; data?: string; error?: string }
  /** A server's gateway answers what the kernel asked as `id`. */
  | { type: 'answer'; id: number; value?: GatewayAnswer; error?: Refused }
  /** A server's gateway says that the person `account`'s own state is now `person`. */
  | { type: 'person'; account: string; person: Person }
  /** An agent token of the person `account`, called `name`, was stopped at `at`, or let go on with null, on any kernel of theirs. */
  | { type: 'agentStopped'; account: string; accountName: string; agent: string; name: string; at: number | null }
  /** An agent token of a person's was set to go by `mode`, on any kernel of theirs. */
  | { type: 'agentMode'; agent: string; mode: ModeSet }
  /** A server's gateway has the open project renamed `name`, and hears an answer with the same `id`. */
  | { type: 'rename'; id: number; name: string }
  /** A server's gateway shuts its machine down at `at`, as it reached the cost cap its owner set; pages are told. */
  | { type: 'server-closing'; at: number; reason: 'cap' }
  /**
   * A server's owner disabled the person `account`: the kernel cancels their questions, their agent's turns and their
   * runs, those kept from before its start included.
   */
  | { type: 'cancelAccount'; account: string }
  /**
   * A server's gateway changed what the person `account` may do in the project: their pages' streams end, and open
   * again with what they may do now; with `closed`, they may no longer open it at all, which those pages hear first.
   */
  | { type: 'revokeAccount'; account: string; closed?: string }
  /** One of the server's worker's events, on a channel an owner's page hears of it, while the kernel follows it (`workerFollow`). */
  | { type: 'worker-event'; channel: string; data: string }
  /** The server's worker started again: what a kernel following it read of it is from before. */
  | { type: 'worker-started' }

const USAGE = `picreation-kernel --data <dir> --projects <dir> [--host 127.0.0.1] [--port 0 [--next-free-port]] [--base /]
  [--principal-header --people <dir> [--vault-key <file>] [--project <dir> [--person-store gateway]] [--server-name <name>] [--client-of <url> --worker-token-file <file>]]
  [--token <token>, or PICREATION_TOKEN]
  [--tls-cert <cert.pem> --tls-key <key.pem>] [--web <dir>] [--builtin-plugins <dir>] [--plugins <dir>]...
  [--sample-board <file.picreation>] [--ffmpeg <dir>] [--disk-floor <bytes>] [--keychain] [--desktop-app] [--take-over <pid>]
  [--allow-unlisted-plugins] [--plugin-catalog <url|path>]
  [--plugin-catalog-key <public-key.pem>] [--fake-backend] [--fake-agent] [--app-version <version>]
picreation-kernel --worker --data <dir> [--no-halt] [--disk-floor <bytes>] [--port 0 [--next-free-port]] [--builtin-plugins <dir>] [--plugins <dir>]...
  [--allow-unlisted-plugins] [--plugin-catalog <url|path>] [--plugin-catalog-key <public-key.pem>] [--fake-backend]
  [--app-version <version>], with its client's token in PICREATION_TOKEN (random without it)
picreation-kernel tokens create|list|revoke --data <dir> ...
picreation-kernel worker-client add|list|revoke|accounts --data <dir> ...
picreation-kernel pair --data <dir> --role editor|viewer|--scopes <scopes> --expires <n>d|<n>h|never
picreation-kernel mcp --data <dir> | --url <url>, with an agent's token in PICREATION_MCP_TOKEN
picreation-kernel serve --root <dir> [--host 127.0.0.1] [--port 47610] [--name <server name>] [--owner-name <name>]
  [--tls self-signed | --tls own --tls-cert <cert.pem> --tls-key <key.pem>
    | --tls platform --public-url https://… --trust-proxy <address or range>[,…] | --tls none]
  [--new-owner-invite] [--web <dir>] [--builtin-plugins <dir>] [--sample-board <file.picreation>] [--max-projects 8]
  [--idle-project-minutes 15]
picreation-kernel update --install <dir> --root <dir> <picreation-server-….tar.gz> | --latest | --rollback [--now]

HTTPS with Tailscale, either way:
  tailscale cert <name>.<tailnet>.ts.net, then --tls-cert <name>.<tailnet>.ts.net.crt --tls-key <name>.<tailnet>.ts.net.key
    (renewed files are picked up without a restart);
  or keep the kernel on 127.0.0.1 and put tailscale serve <port> in front of it, which brings its own certificate.`

/** While the kernel starts, being told to stop is noted, and done as soon as it runs. */
let toldToStop = false
let stop = () => {
  toldToStop = true
}
// From the first line on, as Node hands what came before to whoever listens first, such as the keychain, which drops it.
process.on('message', (message: ShellMessage) => {
  if (message.type === 'shutdown') stop()
})

// Schema faults reach people through the pages, so zod words them in Chinese; the agent's tools ask for English.
chineseIssues()
outliveReaders()
/** The terminal hears of the faults of this process until a kernel or a gateway with a log runs in it. */
const faults: FaultSink = { log: (message) => console.error(message) }
catchFaults(faults)

const named = process.argv[2]
if (named === 'mcp') {
  try {
    await mcpCommand(process.argv.slice(3), process.env, {
      input: stdin,
      print: (line) => stdout.write(`${line}\n`),
      log: (line) => console.error(line),
    })
    // Exiting drops what a pipe has not taken yet, which can be the last answer.
    await new Promise((resolve) => stdout.write('', resolve))
    process.exit(0)
  } catch (error) {
    console.error(messageOf(error))
    process.exit(1)
  }
}

const subcommands = {
  tokens: tokensCommand,
  pair: pairCommand,
  'worker-client': workerClientCommand,
  // A server runs each project's kernel as this very file.
  serve: (argv: string[], print: (line: string) => void) => serveCommand(argv, print, fileURLToPath(import.meta.url), faults),
  update: updateCommand,
}
const subcommand = named !== undefined && Object.hasOwn(subcommands, named) ? subcommands[named as keyof typeof subcommands] : null
if (subcommand) {
  try {
    // A gateway that stopped for an update says so, for whatever runs it to start it again.
    const code = await subcommand(process.argv.slice(3), (line) => console.log(line))
    process.exit(typeof code === 'number' ? code : 0)
  } catch (error) {
    console.error(messageOf(error))
    process.exit(1)
  }
}

// Only the live creation runner sets this, and only on its isolated desktop. No plugin needs it.
const evaluation = process.env['PICREATION_CREATION_OAUTH']
delete process.env['PICREATION_CREATION_OAUTH']
const home = process.env['PICREATION_HOME']
const { values } = parseArgs({
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '0' },
    'next-free-port': { type: 'boolean', default: false },
    base: { type: 'string' },
    'principal-header': { type: 'boolean', default: false },
    'vault-key': { type: 'string' },
    people: { type: 'string' },
    project: { type: 'string' },
    'person-store': { type: 'string' },
    'server-name': { type: 'string' },
    'client-of': { type: 'string' },
    'worker-token-file': { type: 'string' },
    token: { type: 'string' },
    'tls-cert': { type: 'string' },
    'tls-key': { type: 'string' },
    data: { type: 'string' },
    projects: { type: 'string' },
    web: { type: 'string' },
    'builtin-plugins': { type: 'string' },
    plugins: { type: 'string', multiple: true, default: [] },
    'sample-board': { type: 'string' },
    ffmpeg: { type: 'string' },
    'allow-unlisted-plugins': { type: 'boolean', default: false },
    'plugin-catalog': { type: 'string', default: CATALOG_URL },
    'plugin-catalog-key': { type: 'string' },
    'fake-backend': { type: 'boolean', default: false },
    'fake-agent': { type: 'boolean', default: false },
    'app-version': { type: 'string' },
    worker: { type: 'boolean', default: false },
    'no-halt': { type: 'boolean', default: false },
    'disk-floor': { type: 'string' },
    keychain: { type: 'boolean', default: false },
    'desktop-app': { type: 'boolean', default: false },
    'take-over': { type: 'string' },
  },
})
/** Settles once the message is on its way, so the kernel can exit right after without losing it. */
const report = (message: KernelReport) =>
  new Promise<void>((resolve) => (process.send ? process.send(message, undefined, {}, () => resolve()) : resolve()))

/**
 * The shell's OS keychain, over the IPC channel: the kernel's secrets never pass through it, only their encrypted form
 * one way and the plain one the other, between this process and the one that started it.
 */
function shellKeychain(): Keychain {
  const waiting = new Map<number, { resolve(data: string): void; reject(error: Error): void }>()
  let next = 0
  process.on('message', (message: ShellMessage) => {
    if (message.type !== 'keychain') return
    const asked = waiting.get(message.id)
    waiting.delete(message.id)
    if (message.data === undefined) asked?.reject(new Error(`the keychain refused: ${message.error ?? 'no answer'}`))
    else asked?.resolve(message.data)
  })
  const ask = (op: 'encrypt' | 'decrypt', data: string) =>
    new Promise<string>((resolve, reject) => {
      const id = next++
      waiting.set(id, { resolve, reject })
      void report({ type: 'keychain', id, op, data })
    })
  return {
    encrypt: async (text) => Buffer.from(await ask('encrypt', text), 'base64'),
    decrypt: (data) => ask('decrypt', data.toString('base64')),
  }
}

const { worker } = values
if (
  !values.data ||
  (evaluation !== undefined &&
    (!values['desktop-app'] ||
      !process.send ||
      !home ||
      resolve(values.data) !== resolve(home, 'user-data') ||
      worker ||
      values['principal-header'] ||
      values['fake-agent'] ||
      (evaluation !== '*' && !/^[a-z0-9-]+$/.test(evaluation)))) ||
  (!worker && (!values.projects || values['no-halt'])) ||
  (values['disk-floor'] !== undefined && !(Number(values['disk-floor']) >= 0)) ||
  (values['take-over'] !== undefined && (worker || !(Number(values['take-over']) > 0))) ||
  !values['tls-cert'] !== !values['tls-key'] ||
  (values['vault-key'] !== undefined && !values['principal-header']) ||
  (values.project !== undefined && !values['principal-header']) ||
  (values['server-name'] !== undefined && !values['principal-header']) ||
  (values['client-of'] !== undefined && !values['principal-header']) ||
  (values['client-of'] === undefined) !== (values['worker-token-file'] === undefined) ||
  values['principal-header'] !== (values.people !== undefined) ||
  (values['person-store'] !== undefined && (values['person-store'] !== 'gateway' || values.project === undefined || !process.send))
) {
  console.error(USAGE)
  process.exit(2)
}
const notWorker = worker && workerRefusal(values)
if (notWorker) {
  console.error(notWorker)
  process.exit(2)
}
const base = values.base === undefined ? '/' : basePath(values.base)
if (base === null) {
  console.error(`--base takes a path such as /p/<project>/, not ${values.base}`)
  process.exit(2)
}
const tls = values['tls-cert'] && values['tls-key'] ? { cert: resolve(values['tls-cert']), key: resolve(values['tls-key']) } : null
// Given exactly when `--principal-header` is.
const people = values.people === undefined ? undefined : resolve(values.people)
const gateway =
  values['person-store'] === 'gateway'
    ? new GatewayLink(
        (message) => void report(message),
        (listener) => process.on('message', listener),
      )
    : undefined
let clientOf: { url: string; token: string; admin?: GatewayLink } | undefined
if (values['client-of'] !== undefined && values['worker-token-file'] !== undefined) {
  try {
    clientOf = {
      ...(await workerClientOf(values['client-of'], resolve(values['worker-token-file']))),
      ...(gateway ? { admin: gateway } : {}),
    }
  } catch (error) {
    console.error(messageOf(error))
    process.exit(2)
  }
}

// A shell passes the token in the environment, out of the process list; plugins have no use for it.
const token = values.token ?? process.env['PICREATION_TOKEN'] ?? randomBytes(32).toString('base64url')
delete process.env['PICREATION_TOKEN']
/**
 * A worker's folder is followed through a link, as a server's gateway reaches the folder the worker had before it through
 * one (`<root>/worker`): the paths the worker keeps, of its models and environments, stay the ones it wrote. One not
 * made yet is taken as given.
 */
const given = resolve(values.data)
const dataDir = worker
  ? await realpath(given).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return given
      throw error
    })
  : given
const secret = adminSecret()
const mcpUrl = (served: Server) => new URL('mcp', served.url).href

/** Everything people and agents reach this process by. */
const servers = new Set<Server>()
const listen = async (...args: Parameters<typeof serve>): Promise<Server> => {
  const opened = await serve(...args)
  servers.add(opened)
  return opened
}

// Taken before the kernel reads anything of the data folder, which a second kernel or worker would share.
let unlock: () => Promise<void>
try {
  const over = values['take-over'] === undefined ? undefined : Number(values['take-over'])
  unlock = worker ? await lockWorker(dataDir) : await lockDataFolder(dataDir, people ? 'machine' : 'home', { over })
} catch (error) {
  const why = worded(error)
  if (error instanceof Held) {
    const { sure, holder } = error
    const { pid, elsewhere, host } = holder
    console.error(`${why.message}（pid ${pid}）${sure ? '' : `。确认没有别的 PiCreation 在运行后，加上 --take-over ${pid} 再启动`}`)
    await report({ type: 'failed', message: why.message, held: { pid, sure, ...(elsewhere ? { host } : {}) } })
  } else {
    console.error(messageOf(error))
    await report({ type: 'failed', ...why })
  }
  exitNow(1)
}

let kernel: Kernel | WorkerKernel
let server: Server
/** Removes what the kernel wrote for others to find it by. */
let unpublish: () => Promise<void>
try {
  kernel = await createKernel({
    dataDir,
    // Only a worker comes without `--projects`: the options were refused above otherwise.
    ...(values.projects === undefined
      ? {
          worker: true as const,
          noHalt: values['no-halt'],
        }
      : { projectsDir: resolve(values.projects), ...(clientOf ? { clientOf } : {}) }),
    ...(values['disk-floor'] === undefined ? {} : { diskFloor: Number(values['disk-floor']) }),
    ...(values['builtin-plugins'] ? { builtInPlugins: resolve(values['builtin-plugins']) } : {}),
    pluginDirs: values.plugins.map((dir) => resolve(dir)),
    ...(values['sample-board'] ? { sampleBoard: resolve(values['sample-board']) } : {}),
    ...(values.ffmpeg ? { ffmpeg: resolve(values.ffmpeg) } : {}),
    allowUnlistedPlugins: values['allow-unlisted-plugins'],
    pluginCatalog: values['plugin-catalog'],
    ...(values['plugin-catalog-key'] ? { pluginCatalogKey: await readFile(resolve(values['plugin-catalog-key']), 'utf8') } : {}),
    version: values['app-version'] ?? version,
    base,
    fakeBackend: values['fake-backend'],
    ...(values['fake-agent'] ? { agentModels: fakeAgentModels } : {}),
    token,
    ...(people
      ? {
          principalHeader: true,
          vaultKey: resolve(values['vault-key'] ?? join(dataDir, '..', 'vault.key')),
          people,
        }
      : {}),
    ...(values.project === undefined
      ? {}
      : {
          project: resolve(values.project),
          busyChanged: (busy: Busy) => void report({ type: 'busy', ...busy }),
          sharesChanged: (ids: string[]) => void report({ type: 'shares', ids }),
        }),
    ...(values['server-name'] === undefined ? {} : { serverName: values['server-name'] }),
    ...(gateway ? { gateway } : {}),
    desktopApp: values['desktop-app'],
    ...(evaluation === undefined ? {} : { evaluationOAuth: evaluation === '*' ? null : evaluation }),
    // Only a shell that started it can be its keychain.
    ...(values.keychain && process.send ? { keychain: shellKeychain() } : {}),
    // The built kernel is the folder of this file; run from source, it is no folder a worker could run.
    ...(import.meta.url.endsWith('/dist/cli.js') ? { kernelDist: dirname(fileURLToPath(import.meta.url)) } : {}),
    // Without an IPC channel there is no shell to tell, and `report` sends nothing.
    proxyChanged: (proxy) => void report({ type: 'proxy', proxy }),
    // The network gets the same web UI and no admin channel, which only this machine may use. A worker gets no
    // listener, so not even a `remote.json` in its data folder can put it on a network; nor does a kernel on a server,
    // whose gateway is the one listener people reach.
    ...(worker || clientOf
      ? {}
      : {
          listen: (served: Kernel, host: string, port: number, remoteTls: TlsFiles | null, sharesOnly: boolean, nextFree: boolean) =>
            listen(served, {
              host,
              port,
              nextFree,
              sharesOnly,
              ...(remoteTls ? { tls: remoteTls } : {}),
              ...(values.web ? { webRoot: resolve(values.web) } : {}),
            }),
        }),
    // Asked for by the admin channel, which `server` below serves, so it listens by then. This process's own Node and
    // file, both absolute, run the stdio proxy whatever started the kernel, a shell or a person at a terminal.
    mcpLaunch: () => ({ url: mcpUrl(server), command: process.execPath, args: [fileURLToPath(import.meta.url)], dataDir }),
  })
  faults.log = (message) => kernel.log('error', message)
  faults.last = () => {
    // Nobody is told any more that a change is made, as this save may be past it.
    for (const opened of servers) void opened.close().catch(() => undefined)
    return 'saved' in kernel ? kernel.saved().then(() => kernel.logged()) : kernel.logged()
  }
  server = await listen(kernel, {
    host: values.host,
    port: Number(values.port),
    nextFree: values['next-free-port'],
    ...(worker ? {} : { adminSecret: secret }),
    ...(tls ? { tls } : {}),
    ...(values.web ? { webRoot: resolve(values.web) } : {}),
    ...(people ? { principalHeader: { people } } : {}),
  })
  if (worker) unpublish = await publishWorker(dataDir, server.port, token, kernel.version)
  else {
    const unpublishAdmin = await publishAdmin(dataDir, server.port, tls !== null, secret, base)
    const unpublishMcp = await publishMcp(dataDir, mcpUrl(server))
    unpublish = async () => {
      await unpublishMcp()
      await unpublishAdmin()
    }
  }
} catch (error) {
  console.error('[kernel] could not start:', error)
  const remedy = error instanceof ProjectInUse ? error.remedy : undefined
  await report({ type: 'failed', ...worded(error), ...(remedy ? { remedy } : {}) })
  exitNow(1)
}

// A shell keeps the token to itself, and a worker's client reads it from worker.json; their logs need not have it.
console.log(
  `[kernel] PiCreation ${kernel.version} on ${process.send || worker ? server.url : `${server.url}?token=${encodeURIComponent(token)}`}`,
)
await report({ type: 'ready', port: server.port })

let stopping = false
stop = () => {
  if (stopping) return
  stopping = true
  void stopAndExit(
    async (next) => {
      next('the files that say where it runs')
      await unpublish()
      next('its connections')
      await server.close()
      await kernel.close(next)
      // Only now may another kernel or worker use the data folder.
      next('the data folder’s lock')
      await unlock()
    },
    (message) => kernel.log('warn', message),
    () => kernel.logged(),
  )
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
// A shell that died cannot tell the kernel to stop; it stops all the same, after its last save. One that died while the
// kernel started was heard by nobody.
process.on('disconnect', stop)
if (toldToStop || process.connected === false) stop()
