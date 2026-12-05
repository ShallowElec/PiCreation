/**
 * Opening a machine added over SSH to several people (开放给多人使用), and updating the server on it (更新服务器).
 * Opening fetches the server's release of this app's version onto the machine and installs it beside the worker; then,
 * with the machine disconnected, it stops the worker and starts the server's gateway in its place on the same folder,
 * which `<root>/worker` links to: the gateway runs the worker from then on, its library, store, environments and
 * clients as they were, and this computer connects to it as its admin. Only a billed machine's gateway may shut the
 * machine down (`gateway.json`), at its cost cap and when idle, as its billing here said when it was opened, which
 * then holds while this computer is off too and is not changed after (`Machine.settings`). A start that fails leaves
 * the worker running as before, unless the machine could not be reached to stop the server it started: that server is
 * then taken to run, and started again on the next connect if it does not.
 */
import { posix } from 'node:path'
import type { GatewayFile } from '../gateway/halt'
import type { MachineServeStep, MachineServer, ServerOpened, ServerTls, SshTransportConfig } from '../shared/calls/machines'
import { KernelError } from '../shared/rpc'
import {
  archOf,
  installServer,
  ownerInvite,
  putServer,
  serveStart,
  serveStop,
  serveUpdate,
  sshRemote,
  start,
  stop,
  type Remote,
} from '../ssh/bootstrap'
import type { Connection } from '../ssh/command'
import { sshFailure } from './adding'
import type { Machine, MachineRecord } from './machine'
import type { SshHome } from './ssh'
import { serveArgv, serverAddress, workerArgv, workerData } from './sshTransport'
import type { SshDeps } from './transport'

/** A certificate's SPKI fingerprint as the gateway writes it in an invite, 8 groups of 4 hex digits. */
const PIN = /\b[0-9A-F]{4}(?:-[0-9A-F]{4}){7}\b/i

export interface ServingDeps {
  machines: { machine(id: string): Pick<Machine, 'record' | 'rework'> }
  ssh: { home: Pick<SshHome, 'connection'>; workerArgs: SshDeps['workerArgs'] }
  /** The server bundle of this app's version for a machine on `arch` (`serverRelease`). */
  release(arch: string): Promise<{ urls: string[]; sha256: string }>
  /** Hears each step as it begins, ends or fails. */
  progress(step: MachineServeStep): void
  /** Runs the scripts on the machine over `connection`: through ssh, unless a test stands in for the machine. */
  remote?(connection: Connection): Remote
}

/**
 * What the gateway of machine `record` may do: shut a billed machine down at its cap, and when idle if its idle shutdown
 * is on; no other.
 */
function gatewayFile({ billed, rate, cap, idleShutdown, idleMinutes }: MachineRecord): GatewayFile {
  if (!billed) return { haltAllowed: false }
  const idle = idleShutdown ? (idleMinutes ? { idleMinutes } : {}) : { idleShutdown: false }
  return { haltAllowed: true, ...(rate ? { rate } : {}), ...(cap ? { cap } : {}), ...idle }
}

/**
 * What the owner's desktop signs in with: the invite, its link where this computer reaches the gateway. A gateway that
 * listens on every address names its loopback in it, which is where people reach it (`serverAddress`) instead.
 */
function opened(machine: string, config: SshTransportConfig, invite: string): ServerOpened {
  const address = serverAddress(config)
  if (!address) return { invite, ssh: { alias: machine, host: config.host, port: config.port, user: config.user } }
  const fingerprint = PIN.exec(invite)?.[0]
  return { invite: invite.replace(/https?:\/\/[^\s/]+/, address), address, ...(fingerprint ? { fingerprint } : {}) }
}

/** The server on machine `config`, refused when it was not opened to several people. */
function served({ server }: SshTransportConfig): MachineServer {
  if (!server) throw new KernelError('refused', '这台机器没有开放给多人使用')
  return server
}

/** The owner's invite of the server on `root`, refused once it was used. */
async function invite(remote: Remote, root: string): Promise<string> {
  const text = await ownerInvite(remote, root)
  if (text === null) throw new KernelError('not-found', '所有者的邀请已经用过了，这台服务器已有所有者')
  return text
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export class MachineServing {
  readonly #d: ServingDeps
  /** The machines being opened or updated now, which a second ask is refused for. */
  readonly #working = new Set<string>()

  constructor(deps: ServingDeps) {
    this.#d = deps
  }

  /** Opens machine `id` to several people, its gateway on `port` reached as `tls` says; answers the owner's invite. */
  open(id: string, options: { port: number; tls: ServerTls }): Promise<ServerOpened> {
    return this.#work(id, false, async (machine, config, step) => {
      const base = posix.normalize(config.dataDir).replace(/\/+$/, '')
      const server: MachineServer = { install: `${base}/server`, root: `${base}/server-root`, ...options, name: machine.record.name }
      const remote = await this.#remote(id, config)
      await step('bundle', async () => installServer(remote, server.install, await this.#bundle(remote, config.dataDir)))
      await step('start', async () => {
        const unknown: { error?: unknown } = {}
        await machine.rework(async () => {
          const data = workerData(config)
          await stop(remote, data)
          try {
            await serveStart(remote, server.root, serveArgv(server), { workerData: data, settings: gatewayFile(machine.record) })
          } catch (error) {
            // The session may have dropped while the server started, which runs on without the script that waited for
            // it: it is stopped first, as it and the worker would both run a worker on the folder.
            const stopped = await serveStop(remote, server.root).then(
              () => true,
              () => false,
            )
            if (!stopped) {
              // The machine cannot be reached to tell whether it runs: it is taken to, and the next connect starts it
              // again if it does not, on the folder it was given.
              unknown.error = error
              return { ...config, server }
            }
            await start(remote, data, workerArgv(config, this.#d.ssh.workerArgs))
            throw error
          }
          return { ...config, server }
        })
        if ('error' in unknown) throw unknown.error
      })
      return opened(id, { ...config, server }, await invite(remote, server.root))
    })
  }

  /**
   * The owner's invite of the server on machine `id` as opening it answers it, again: for signing this computer in
   * after that first time failed, until somebody used it.
   */
  ownerInvite(id: string): Promise<ServerOpened> {
    return this.#work(id, true, async (_machine, config) =>
      opened(id, config, await invite(await this.#remote(id, config), served(config).root)),
    )
  }

  /** Updates the server on machine `id` to this app's version with the server's own `update`, which waits for its jobs. */
  update(id: string): Promise<void> {
    return this.#work(id, true, async (_machine, config, step) => {
      const server = served(config)
      const remote = await this.#remote(id, config)
      const tarball = await step('bundle', () => this.#bundle(remote, config.dataDir))
      await step('update', () => serveUpdate(remote, server, tarball))
    })
  }

  /**
   * Runs `work` on machine `id`, one at a time per machine, on one added over SSH that is (`served`) or is not yet a
   * server: each step it takes is told as it begins and ends, and the one that fails as failing, in words for the user.
   */
  async #work<T>(
    id: string,
    served: boolean,
    work: (
      machine: Pick<Machine, 'record' | 'rework'>,
      config: SshTransportConfig,
      step: <S>(step: MachineServeStep['step'], run: () => Promise<S>) => Promise<S>,
    ) => Promise<T>,
  ): Promise<T> {
    const machine = this.#d.machines.machine(id)
    const config = machine.record.transport
    if (config.kind !== 'ssh') throw new KernelError('refused', '只有通过 SSH 添加的机器能开放给多人使用')
    if (!served && config.server) throw new KernelError('conflict', `「${machine.record.name}」已经开放给多人使用`)
    if (this.#working.has(id)) throw new KernelError('conflict', `「${machine.record.name}」正在设置，请等它完成`)
    this.#working.add(id)
    const step = async <S>(name: MachineServeStep['step'], run: () => Promise<S>): Promise<S> => {
      this.#d.progress({ machine: id, step: name, state: 'running' })
      try {
        const done = await run()
        this.#d.progress({ machine: id, step: name, state: 'done' })
        return done
      } catch (error) {
        const failed = sshFailure(error)
        this.#d.progress({ machine: id, step: name, state: 'failed', error: message(failed) })
        throw failed
      }
    }
    try {
      return await work(machine, config, step)
    } catch (error) {
      throw sshFailure(error)
    } finally {
      this.#working.delete(id)
    }
  }

  async #remote(id: string, config: SshTransportConfig): Promise<Remote> {
    return (this.#d.remote ?? sshRemote)(await this.#d.ssh.home.connection(id, config))
  }

  /** The server bundle of this app's version on the machine, fetched there unless it is; answers its path there. */
  async #bundle(remote: Remote, dataDir: string): Promise<string> {
    return putServer(remote, dataDir, await this.#d.release(await archOf(remote)))
  }
}
