/**
 * The tunnels to servers the desktop app reaches over SSH (`sshTunnel`): one ssh process per server forwards a port of
 * this computer's 127.0.0.1 to the gateway on the server's own, for as long as the window shows the server. The host
 * keys pinned for it stand where a certificate's pin would, and the app's key logs in, as for a machine (`SshHome`).
 * A tunnel that drops is opened again on the same port, so the page's origin stays, after the machines' back-off; one
 * refused for its host key or its login is not, as no retry mends those.
 */
import type { SshServer } from '../shared/calls/machines'
import { KernelError } from '../shared/rpc'
import { classify, forward, SshError, type Connection, type Forward } from '../ssh/command'
import { accepts, freePort } from './sshTransport'

/** How long a tunnel has to log in, as ssh's own `ConnectTimeout` twice. */
const READY_MS = 30_000

export interface TunnelsDeps {
  /** How ssh reaches `server`, under its pinned keys. */
  connection(server: SshServer): Promise<Connection>
  /** How long to wait before the `attempt`th try in a row to open a dropped tunnel again. */
  retryMs(attempt: number): number
  log(message: string): void
  /** Starts the ssh process; a test stands in for the server. */
  forward?: typeof forward
}

interface Tunnel {
  server: SshServer
  local: number
  /** Logging in for the first time, `up` since, or `down` from a drop until it is up again. */
  state: 'opening' | 'up' | 'down'
  /** The first opening, which every caller that asks meanwhile waits for. */
  opened: Promise<number>
  /** The ssh process forwarding now, or logging in. */
  forward: Forward | null
  /** Tries in a row since the last drop. */
  attempt: number
  retry?: ReturnType<typeof setTimeout>
  closed: boolean
}

const same = (a: SshServer, b: SshServer) =>
  a.host === b.host && a.port === b.port && a.user === b.user && a.remote === b.remote && a.alias === b.alias

/** A failure that trying again would not mend: the server's host key, or its refusal of the app's key. */
const final = (error: unknown) => error instanceof SshError && (error.kind === 'hostKey' || error.kind === 'auth')

/** `wanted` while nothing holds it, else any free port. */
async function portFor(wanted: number | undefined): Promise<number> {
  if (wanted === undefined) return freePort()
  return freePort(wanted).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE' || error.code === 'EACCES') return freePort()
    throw error
  })
}

/** An ssh failure in words for the person whose window was to show the server. */
function refusal(error: unknown): unknown {
  if (!(error instanceof SshError)) return error
  if (error.kind === 'hostKey')
    return new KernelError(
      'conflict',
      `服务器的主机密钥和添加时核对的不同，没有连接。可能是服务器重装了，也可能有人冒充它；请向所有者核对，再移除这台服务器并重新添加（${error.message}）`,
    )
  if (error.kind === 'auth') return new KernelError('refused', `服务器不再接受这台电脑的密钥：${error.message}`)
  return new KernelError('unavailable', `连不上服务器：${error.message}`)
}

export class ServerTunnels {
  readonly #d: TunnelsDeps
  /** By the alias the server's keys are pinned under. */
  readonly #tunnels = new Map<string, Tunnel>()

  constructor(deps: TunnelsDeps) {
    this.#d = deps
  }

  /**
   * The port of the tunnel to `server`, opened unless one is up, on `local` when that is free. One that dropped and
   * waits for its next try is opened again now, so the window that asks gets a tunnel that works or hears why not.
   */
  async open(server: SshServer, local?: number): Promise<number> {
    const had = this.#tunnels.get(server.alias)
    if (had && same(had.server, server) && had.state === 'opening') return had.opened
    if (had && same(had.server, server) && had.state === 'up') return had.local
    if (had) await this.close(server.alias)
    const tunnel: Tunnel = { server, local: 0, state: 'opening', opened: Promise.resolve(0), forward: null, attempt: 0, closed: false }
    tunnel.opened = (async () => {
      try {
        tunnel.local = await portFor(local)
        await this.#connect(tunnel)
      } catch (error) {
        if (this.#tunnels.get(server.alias) === tunnel) this.#tunnels.delete(server.alias)
        tunnel.closed = true
        throw refusal(error)
      }
      tunnel.state = 'up'
      return tunnel.local
    })()
    this.#tunnels.set(server.alias, tunnel)
    return tunnel.opened
  }

  /** Closes the tunnel to the server whose keys are pinned under `alias`, and waits for its ssh to exit. */
  async close(alias: string): Promise<void> {
    const tunnel = this.#tunnels.get(alias)
    if (!tunnel) return
    this.#tunnels.delete(alias)
    tunnel.closed = true
    clearTimeout(tunnel.retry)
    const running = tunnel.forward
    tunnel.forward = null
    running?.kill()
    await running?.exited
  }

  /** Closes every tunnel, as the kernel stops. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.#tunnels.keys()].map((alias) => this.close(alias)))
  }

  /**
   * Starts ssh forwarding the tunnel's port and waits until it has logged in: ssh says nothing then, but opens its
   * listener only once logged in, so the listener is watched for. Rejects with ssh's failure when it exits first.
   */
  async #connect(tunnel: Tunnel): Promise<void> {
    const connection = await this.#d.connection(tunnel.server)
    if (tunnel.closed) throw new KernelError('unavailable', '通道已关闭')
    const running = (this.#d.forward ?? forward)(connection, tunnel.local, tunnel.server.remote)
    tunnel.forward = running
    let ended: { code: number; stderr: string } | null = null
    let ready = false
    void running.exited.then((exit) => {
      ended = exit
      if (tunnel.forward !== running) return
      tunnel.forward = null
      // One that never logged in fails the try it was started for, below.
      if (ready) this.#dropped(tunnel, new SshError(classify(exit.code, exit.stderr), exit.code, exit.stderr))
    })
    const until = Date.now() + READY_MS
    while (!(await accepts(tunnel.local))) {
      if (tunnel.closed) throw new KernelError('unavailable', '通道已关闭')
      const exit = ended as { code: number; stderr: string } | null
      if (exit) throw new SshError(classify(exit.code, exit.stderr), exit.code, exit.stderr)
      if (Date.now() > until) {
        running.kill()
        throw new SshError('temporary', 255, '通道在 30 秒内没有建立')
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    ready = true
  }

  /** The tunnel's ssh exited, or a try to open it again failed, with `error`: it is tried again, unless no try would mend it. */
  #dropped(tunnel: Tunnel, error: unknown): void {
    if (tunnel.closed) return
    tunnel.state = 'down'
    const { host, alias } = tunnel.server
    if (final(error)) {
      this.#d.log(`the tunnel to ${host} is not opened again: ${error instanceof Error ? error.message : String(error)}`)
      tunnel.closed = true
      if (this.#tunnels.get(alias) === tunnel) this.#tunnels.delete(alias)
      return
    }
    tunnel.attempt += 1
    tunnel.retry = setTimeout(() => {
      this.#connect(tunnel).then(
        () => {
          tunnel.attempt = 0
          tunnel.state = 'up'
        },
        (failed: unknown) => this.#dropped(tunnel, failed),
      )
    }, this.#d.retryMs(tunnel.attempt))
  }
}
