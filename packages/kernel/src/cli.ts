/**
 * `picreation-kernel`: runs the kernel and serves it, and the web UI, over HTTP until stopped. It prints the address to
 * open, token included. `picreation-kernel tokens …` instead makes, lists and revokes tokens of the kernel running on
 * `--data`, `picreation-kernel pair …` makes a code a device pairs with, and `picreation-kernel plugins consent …`
 * allows an installed plugin to run, all through its admin channel. `picreation-kernel mcp` is an external agent's MCP
 * over stdio, proxied to the running kernel's `/mcp` (see `mcp/stdio.ts`).
 *
 * `--host` and `--port` are where the kernel always listens; turning on remote access through the admin channel adds a
 * second listener for the network (see `remote.ts`). `--tls-cert` and `--tls-key` make the first one HTTPS.
 *
 * A shell that starts it with an IPC channel (`child_process.fork`) hears `{ type: 'ready', port }` once it listens, or
 * `{ type: 'failed', message }`, and `{ type: 'proxy', proxy }` with the user's proxy at start and whenever it changes; it
 * shuts down after the last save when told `{ type: 'shutdown' }` or when the shell goes away.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { version } from '../package.json'
import { adminSecret, pairCommand, pluginsCommand, publishAdmin, tokensCommand } from './admin'
import { fakeAgentModels } from './fakeAgent'
import { serve, type Server } from './http'
import { createKernel, type Kernel } from './kernel'
import { mcpCommand, publishMcp } from './mcp/stdio'
import { CATALOG_URL } from './pluginCatalog'
import { PLUGIN_PERMISSIONS } from './pluginPermissions'

/** What the kernel tells the shell that started it. */
export type KernelReport =
  | { type: 'ready'; port: number }
  | { type: 'failed'; message: string }
  /** The proxy the user set, empty for none. */
  | { type: 'proxy'; proxy: string }
/** What a shell tells the kernel it started. */
export type ShellMessage = { type: 'shutdown' }

const USAGE = `picreation-kernel --data <dir> --projects <dir> [--host 127.0.0.1] [--port 0] [--token <token>, or PICREATION_TOKEN]
  [--tls-cert <cert.pem> --tls-key <key.pem>] [--web <dir>] [--builtin-plugins <dir>] [--plugins <dir>]...
  [--sample-board <file.picreation>]
  [--allow-unlisted-plugins] [--plugin-permissions enforce|audit|off] [--plugin-catalog <url|path>]
  [--plugin-catalog-key <public-key.pem>] [--fake-backend] [--fake-agent] [--app-version <version>]
picreation-kernel tokens create|list|revoke --data <dir> ...
picreation-kernel pair --data <dir> --role editor|viewer|--scopes <scopes> --expires <n>d|<n>h|never
picreation-kernel plugins consent --data <dir> <id>
picreation-kernel mcp --data <dir> | --url <url>, with an agent's token in PICREATION_MCP_TOKEN

HTTPS with Tailscale, either way:
  tailscale cert <name>.<tailnet>.ts.net, then --tls-cert <name>.<tailnet>.ts.net.crt --tls-key <name>.<tailnet>.ts.net.key
    (renewed files are picked up without a restart);
  or keep the kernel on 127.0.0.1 and put tailscale serve <port> in front of it, which brings its own certificate.`

/** Asks in the terminal; an input that ends before an answer rejects, which allows nothing. */
async function ask(question: string): Promise<string> {
  const terminal = createInterface({ input: stdin, output: stdout })
  try {
    return await terminal.question(question)
  } finally {
    terminal.close()
  }
}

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
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

const subcommands = { tokens: tokensCommand, pair: pairCommand, plugins: pluginsCommand }
const subcommand = named !== undefined && Object.hasOwn(subcommands, named) ? subcommands[named as keyof typeof subcommands] : null
if (subcommand) {
  try {
    await subcommand(process.argv.slice(3), (line) => console.log(line), ask)
    process.exit(0)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

const { values } = parseArgs({
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '0' },
    token: { type: 'string' },
    'tls-cert': { type: 'string' },
    'tls-key': { type: 'string' },
    data: { type: 'string' },
    projects: { type: 'string' },
    web: { type: 'string' },
    'builtin-plugins': { type: 'string' },
    plugins: { type: 'string', multiple: true, default: [] },
    'sample-board': { type: 'string' },
    'allow-unlisted-plugins': { type: 'boolean', default: false },
    // A plugin's process reaches only what its capabilities declare; `audit` and `off` are for developing a plugin.
    'plugin-permissions': { type: 'string', default: 'enforce' },
    'plugin-catalog': { type: 'string', default: CATALOG_URL },
    'plugin-catalog-key': { type: 'string' },
    'fake-backend': { type: 'boolean', default: false },
    'fake-agent': { type: 'boolean', default: false },
    'app-version': { type: 'string' },
  },
})
/** Settles once the message is on its way, so the kernel can exit right after without losing it. */
const report = (message: KernelReport) =>
  new Promise<void>((resolve) => (process.send ? process.send(message, undefined, {}, () => resolve()) : resolve()))

const permissions = PLUGIN_PERMISSIONS.find((mode) => mode === values['plugin-permissions'])
if (!values.data || !values.projects || !values['tls-cert'] !== !values['tls-key'] || !permissions) {
  console.error(USAGE)
  process.exit(2)
}
const tls = values['tls-cert'] && values['tls-key'] ? { cert: resolve(values['tls-cert']), key: resolve(values['tls-key']) } : null

// A shell passes the token in the environment, out of the process list; plugins have no use for it.
const token = values.token ?? process.env['PICREATION_TOKEN'] ?? randomBytes(32).toString('base64url')
delete process.env['PICREATION_TOKEN']
const dataDir = resolve(values.data)
const secret = adminSecret()
const mcpUrl = (served: Server) => new URL('mcp', served.url).href

let kernel: Kernel
let server: Server
let unpublish: () => Promise<void>
let unpublishMcp: () => Promise<void>
try {
  kernel = await createKernel({
    dataDir,
    projectsDir: resolve(values.projects),
    ...(values['builtin-plugins'] ? { builtInPlugins: resolve(values['builtin-plugins']) } : {}),
    pluginDirs: values.plugins.map((dir) => resolve(dir)),
    ...(values['sample-board'] ? { sampleBoard: resolve(values['sample-board']) } : {}),
    allowUnlistedPlugins: values['allow-unlisted-plugins'],
    pluginPermissions: permissions,
    pluginCatalog: values['plugin-catalog'],
    ...(values['plugin-catalog-key'] ? { pluginCatalogKey: await readFile(resolve(values['plugin-catalog-key']), 'utf8') } : {}),
    version: values['app-version'] ?? version,
    fakeBackend: values['fake-backend'],
    ...(values['fake-agent'] ? { agentModels: fakeAgentModels } : {}),
    token,
    // Without an IPC channel there is no shell to tell, and `report` sends nothing.
    proxyChanged: (proxy) => void report({ type: 'proxy', proxy }),
    // The network gets the same web UI and no admin channel, which only this machine may use.
    listen: (served, host, port, remoteTls) =>
      serve(served, { host, port, ...(remoteTls ? { tls: remoteTls } : {}), ...(values.web ? { webRoot: resolve(values.web) } : {}) }),
    // Asked for by the admin channel, which `server` below serves, so it listens by then. This process's own Node and
    // file, both absolute, run the stdio proxy whatever started the kernel, a shell or a person at a terminal.
    mcpLaunch: () => ({ url: mcpUrl(server), node: process.execPath, cli: fileURLToPath(import.meta.url), dataDir }),
  })
  server = await serve(kernel, {
    host: values.host,
    port: Number(values.port),
    adminSecret: secret,
    ...(tls ? { tls } : {}),
    ...(values.web ? { webRoot: resolve(values.web) } : {}),
  })
  unpublish = await publishAdmin(dataDir, server.port, tls !== null, secret)
  unpublishMcp = await publishMcp(dataDir, mcpUrl(server))
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error('[kernel] could not start:', error)
  await report({ type: 'failed', message })
  process.exit(1)
}

// A shell keeps the token to itself; its log need not have it.
console.log(`[kernel] PiCreation ${kernel.version} on ${process.send ? server.url : `${server.url}?token=${encodeURIComponent(token)}`}`)
await report({ type: 'ready', port: server.port })

let stopping = false
async function stop(): Promise<void> {
  if (stopping) return
  stopping = true
  await unpublishMcp()
  await unpublish()
  await server.close()
  await kernel.close()
  process.exit(0)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
process.on('message', (message: ShellMessage) => {
  if (message.type === 'shutdown') void stop()
})
// A shell that died cannot tell the kernel to stop; it stops all the same, after its last save.
process.on('disconnect', () => void stop())
