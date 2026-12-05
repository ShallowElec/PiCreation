/**
 * A machine's worker reached through SSH: the worker listens on 127.0.0.1 on the machine only, and one ssh process per
 * machine forwards a free port of this computer's loopback to it for as long as the machine is connected. Each connect
 * reads the worker's port and token from its `worker.json` over ssh, and starts the worker first when none runs, so a
 * machine that restarted, or a worker that crashed, needs nothing of the person. It updates the worker too: this app's
 * bundle uploaded beside the old one, then started in its place (`updates`). A worker that a server's gateway runs
 * (`gateway.json` beside its `worker.json`) is the gateway's to start, update and replace: it is reached as it is, as
 * its admin, or not at all while its protocol is another. On a machine opened to several people the server is this
 * app's to start again when none runs, as after the machine restarted, never its worker, with the gateway's settings
 * when its worker's folder has none, as a start that lost its session before it ran leaves it.
 */
import { connect as connectTcp, createServer } from 'node:net'
import type { GatewayFile } from '../gateway/halt'
import type { MachineServer, SshTransportConfig } from '../shared/calls/machines'
import { KeychainNeeded } from '../secrets'
import { bundleFolder, putBundle, removeBundles, serveStart, sshRemote, start, status, stop, type Remote } from '../ssh/bootstrap'
import { classify, forward, SshError, type Connection, type Forward } from '../ssh/command'
import { WORKER_PROTOCOL } from '../worker'
import type { Bundle } from './bundle'
import { Unreachable } from './client'
import type { MachineRecord } from './machine'
import type { Connected, Transport, WorkerUpdates } from './transport'

/** Refuses changing a worker a server's gateway runs; the person updates the server instead. */
class Managed extends Error {
  constructor() {
    super('服务器由 PiCreation 服务器管理，请先更新服务器')
    this.name = 'Managed'
  }
}

/** How long temporary failures in a row are tried again before the machine counts as gone: a rented box rebooting, a network down for a while. */
const GRACE_MS = 3 * 60 * 60 * 1000
/** How long the tunnel has to log in before it is given up as a temporary failure, as ssh's own `ConnectTimeout` twice. */
const READY_MS = 30_000

/**
 * The folder the worker keeps its data in, `--data` of its command line: on a machine opened to several people, the
 * gateway's `<root>/worker`, a link to the folder it had before.
 */
export const workerData = (config: Pick<SshTransportConfig, 'dataDir' | 'server'>) =>
  config.server ? `${config.server.root}/worker` : `${config.dataDir}/worker-data`

/**
 * The addresses a platform's HTTPS proxy reaches a server from: its own network's, private, which nobody outside the
 * platform connects from. Only whom a request counts as from for its tries at a code depends on it.
 */
const PLATFORM_PROXIES = '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,fc00::/7'

/**
 * Where people reach the server on machine `config`, which the owner's invite links to: with a self-signed certificate
 * the machine's own host, on the gateway's port; behind a platform's proxy its public URL; none when only over SSH.
 */
export function serverAddress(config: Pick<SshTransportConfig, 'host' | 'server'>): string | undefined {
  const { server } = config
  if (!server || server.tls.mode === 'ssh') return undefined
  if (server.tls.mode === 'platform') return new URL(server.tls.publicUrl).origin
  return `https://${config.host.includes(':') ? `[${config.host}]` : config.host}:${server.port}`
}

/**
 * A server's command line on the machine: `run.sh serve`, which starts the gateway again after an update or a crash, on
 * all addresses but with `--tls none`, which only an SSH tunnel reaches. `--root` and its folder are two words, as
 * `bootstrap.serveStart` finds the server by them.
 */
export function serveArgv(server: MachineServer): string[] {
  const { tls } = server
  const reached =
    tls.mode === 'ssh'
      ? ['--host', '127.0.0.1', '--tls', 'none']
      : tls.mode === 'platform'
        ? ['--host', '0.0.0.0', '--tls', 'platform', '--public-url', tls.publicUrl, '--trust-proxy', PLATFORM_PROXIES]
        : ['--host', '0.0.0.0', '--tls', 'self-signed']
  return [`${server.install}/run.sh`, 'serve', '--root', server.root, '--port', String(server.port), '--name', server.name, ...reached]
}

/**
 * What the gateway of machine `record` may do, its `gateway.json`: shut a billed machine down at its cap, and when idle
 * if its idle shutdown is on; no other. A machine's billing is fixed once it was opened (`Machine.settings`), so this
 * is what it was opened with.
 */
export function gatewayFile({
  billed,
  rate,
  cap,
  idleShutdown,
  idleMinutes,
}: Pick<MachineRecord, 'billed' | 'rate' | 'cap' | 'idleShutdown' | 'idleMinutes'>): GatewayFile {
  if (!billed) return { haltAllowed: false }
  const idle = idleShutdown ? (idleMinutes ? { idleMinutes } : {}) : { idleShutdown: false }
  return { haltAllowed: true, ...(rate ? { rate } : {}), ...(cap ? { cap } : {}), ...idle }
}

/** The worker's command line on the machine; `--data` and its folder as two words, as `bootstrap.start` finds it by them. */
export function workerArgv(config: Pick<SshTransportConfig, 'dataDir' | 'node' | 'worker'>, extra: readonly string[]): string[] {
  return [
    config.node,
    `${config.worker}/dist/cli.js`,
    '--worker',
    ...['--data', workerData(config)],
    ...['--builtin-plugins', `${config.worker}/plugins`],
    ...extra,
  ]
}

/** A port of this computer's loopback that is free now; ssh refuses to start when another takes it first. */
export async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

/** Whether something accepts a connection on `at` now: a port of the loopback, or a socket's path. */
export const accepts = (at: number | string) =>
  new Promise<boolean>((resolve) => {
    const socket = typeof at === 'number' ? connectTcp(at, '127.0.0.1') : connectTcp(at)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })

export interface SshTransportDeps {
  /** How ssh reaches the machine. */
  connection(): Promise<Connection>
  /** What the worker is started with besides its folders, such as `--fake-backend` in tests. */
  workerArgs: readonly string[]
  /** The gateway's settings (`gatewayFile`), which starting the server again writes where its worker's folder has none. */
  gateway: GatewayFile
  /** This app's worker bundle; without it the worker is never updated. */
  bundle?(): Promise<Bundle>
  now?(): number
  /** Runs the scripts on the machine over `connection`: through ssh, unless a test stands in for the machine. */
  remote?(connection: Connection): Remote
}

interface Tunnel {
  forward: Forward
  local: number
  remote: number
}

type Listener = Parameters<Transport['onState']>[0]

export class SshTransport implements Transport {
  #config: SshTransportConfig
  readonly #d: SshTransportDeps
  /** The bundle folder of the worker the last connect found running, or started. */
  #running: string | null = null
  /** The last connect found the worker run by a server's gateway. */
  #managed = false
  #tunnel: Tunnel | null = null
  readonly #listeners = new Set<Listener>()
  /** When the temporary failures in a row began; null while connected. */
  #failingSince: number | null = null
  /** How many times the transport was closed: a connect that a close overtook sees it changed and opens no tunnel. */
  #closes = 0

  /** Brings the worker to this app's bundle; none without a bundle to update to. */
  readonly updates: WorkerUpdates | undefined

  constructor(config: SshTransportConfig, deps: SshTransportDeps) {
    this.#config = config
    this.#d = deps
    this.updates = deps.bundle ? this.#updates(deps.bundle) : undefined
  }

  #now(): number {
    return this.#d.now?.() ?? Date.now()
  }

  #tell(state: Parameters<Listener>[0]): void {
    for (const listener of this.#listeners) listener(state)
  }

  onState(listener: Listener): () => void {
    this.#listeners.add(listener)
    return () => void this.#listeners.delete(listener)
  }

  /**
   * A failure as the machine takes it: `auth` and `hostKey` need the person, and so does a machine down for longer than
   * the grace period, or the app's key locked in a keychain this start has not got, which no retry brings; anything
   * else is tried again (`Unreachable`).
   */
  #failure(error: unknown): Error {
    if (error instanceof KeychainNeeded || error instanceof Managed) return error
    if (error instanceof SshError && (error.kind === 'auth' || error.kind === 'hostKey')) {
      return new Error(
        error.kind === 'auth' ? `远程机器不再接受这台电脑的密钥：${error.message}` : `远程机器的主机密钥变了：${error.message}`,
      )
    }
    const reason = error instanceof Error ? error.message : String(error)
    const now = this.#now()
    this.#failingSince ??= now
    if (now - this.#failingSince >= GRACE_MS) return new Error(`三小时内一直连不上远程机器：${reason}`)
    return new Unreachable(`连不上远程机器：${reason}`, { cause: error })
  }

  async connect(): Promise<Connected> {
    const closes = this.#closes
    // A close while ssh ran reaches no tunnel yet, so each step after one checks for it before going on.
    const closed = () => {
      if (this.#closes !== closes) throw new Unreachable('已断开')
    }
    try {
      const connection = await this.#d.connection()
      closed()
      const remote = this.#remote(connection)
      let { worker: found, gateway } = await status(remote, workerData(this.#config))
      closed()
      const { server } = this.#config
      if (server && !found) {
        // Nothing else starts a server again on a machine that restarted, as a rented one does after its idle shutdown.
        await serveStart(remote, server.root, serveArgv(server), {
          workerData: workerData({ dataDir: this.#config.dataDir }),
          settings: this.#d.gateway,
        })
        closed()
        ;({ worker: found, gateway } = await status(remote, workerData(this.#config)))
        closed()
      }
      this.#managed = gateway
      if (gateway && found?.protocol !== WORKER_PROTOCOL) {
        // The gateway starts its worker again after a crash, with a back-off.
        if (!found) throw new Unreachable('服务器的 worker 没有在运行')
        throw new Managed()
      }
      const worker = found ?? (await this.#start(remote))
      closed()
      // A worker that runs from a folder its argv does not tell is not one of this app's bundles, and is replaced too.
      this.#running = found ? found.bundle : this.#config.worker
      if (this.#tunnel?.remote !== worker.port) await this.#open(connection, worker.port, closed)
      this.#failingSince = null
      return { baseUrl: `http://127.0.0.1:${this.#tunnel?.local}`, token: worker.token, managed: gateway }
    } catch (error) {
      throw this.#failure(error)
    }
  }

  #start(remote: Remote, config = this.#config) {
    return start(remote, workerData(config), workerArgv(config, this.#d.workerArgs))
  }

  #remote(connection: Connection): Remote {
    return (this.#d.remote ?? sshRemote)(connection)
  }

  #updates(bundle: () => Promise<Bundle>): WorkerUpdates {
    const remote = async () => this.#remote(await this.#d.connection())
    return {
      stale: async () => !this.#managed && this.#running !== bundleFolder(this.#config.dataDir, (await bundle()).sha256),
      upload: async () => {
        if (this.#managed) throw new Managed()
        const made = await bundle()
        try {
          await putBundle(await remote(), this.#config.dataDir, made)
        } catch (error) {
          throw this.#failure(error)
        }
      },
      replace: async () => {
        if (this.#managed) throw new Managed()
        const made = await bundle()
        const next = { ...this.#config, worker: bundleFolder(this.#config.dataDir, made.sha256) }
        let machine: Remote
        try {
          machine = await remote()
          await stop(machine, workerData(this.#config))
          // The config stays the old one until the new worker runs: a connect after a failure here starts the old one.
          await this.#start(machine, next)
        } catch (error) {
          if (!(error instanceof SshError && error.kind === 'other')) throw this.#failure(error)
          throw new Error(`远程机器上的新版本没有启动：${error.message}`, { cause: error })
        }
        this.#config = next
        this.#running = next.worker
        // Old bundles only take space: one that cannot be removed now is removed after the next update.
        await removeBundles(machine, next.dataDir, made.sha256).catch((error: unknown) => {
          if (!(error instanceof SshError)) throw error
        })
        return next
      },
    }
  }

  /** Replaces the tunnel with one to the worker's `remote` port, and waits until it has logged in. */
  async #open(connection: Connection, remote: number, closed: () => void): Promise<void> {
    this.#end()
    const local = await freePort()
    closed()
    const tunnel: Tunnel = { forward: forward(connection, local, remote), local, remote }
    this.#tunnel = tunnel
    let exited: { code: number; stderr: string } | null = null
    let ready = false
    void tunnel.forward.exited.then((ended) => {
      exited = ended
      if (this.#tunnel !== tunnel) return
      this.#tunnel = null
      // One that never opened fails the connect it was opened for, below.
      if (!ready) return
      // Gone for a reason trying again would not mend, or else lost: the machine connects again.
      const kind = classify(ended.code, ended.stderr)
      if (kind === 'auth' || kind === 'hostKey')
        this.#tell({ state: 'failed', reason: this.#failure(new SshError(kind, ended.code, ended.stderr)).message })
      else this.#tell({ state: 'lost' })
    })
    // ssh says nothing once its listener is open, which it opens only after logging in, so the listener is watched for:
    // a connection is accepted as soon as it is there, and the time waited is bounded by how long a login may take.
    const until = this.#now() + READY_MS
    while (!(await accepts(local))) {
      const ended = exited as { code: number; stderr: string } | null
      if (ended) throw new SshError(classify(ended.code, ended.stderr), ended.code, ended.stderr)
      // The close ended this tunnel already, as it was open by then.
      closed()
      if (this.#now() > until) {
        this.#end()
        throw new Unreachable('通道在 30 秒内没有建立')
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    ready = true
  }

  /** Ends the tunnel without telling anyone: whoever ends it knows. */
  #end(): void {
    const tunnel = this.#tunnel
    this.#tunnel = null
    tunnel?.forward.kill()
  }

  /** Ends the tunnel and waits for its ssh to exit, so none is left behind. */
  async close(): Promise<void> {
    this.#closes += 1
    const tunnel = this.#tunnel
    this.#end()
    await tunnel?.forward.exited
  }
}
