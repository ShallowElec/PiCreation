/**
 * The tunnels to servers the desktop app reaches over SSH (`sshTunnel`), for as long as the window shows the server.
 * The kernel itself listens on the tunnel's port of this computer's 127.0.0.1, from the first opening to the close, so
 * the page's origin stays through a drop and no other program can take the port meanwhile. It passes each connection
 * there on to the tunnel's ssh, which listens where only the kernel reaches (`TunnelsDeps.via`) and forwards it to the
 * gateway on the server's own loopback. The host keys pinned for the server stand where a certificate's pin would, and
 * the app's key logs in, as for a machine (`SshHome`). A tunnel whose ssh exits is opened again after the machines'
 * back-off; one refused for its host key or its login is not, as no retry mends those, and `check` answers why.
 */
import { rm } from 'node:fs/promises'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import type { SshServer } from '../shared/calls/machines'
import { KernelError } from '../shared/rpc'
import { classify, forward, SshError, type Connection, type Forward } from '../ssh/command'
import { accepts } from './sshTransport'

/** How long a tunnel has to log in, as ssh's own `ConnectTimeout` twice. */
const READY_MS = 30_000
/** How long a tunnel must have stayed up for the back-off after its drop to start again from the first wait. */
const STEADY_MS = 60_000

export interface TunnelsDeps {
  /** How ssh reaches `server`, under its pinned keys. */
  connection(server: SshServer): Promise<Connection>
  /**
   * A new place for a tunnel's ssh to listen, which only the kernel reaches: a socket in its private folder, or on
   * Windows, whose ssh listens on no pipe, a free port of the loopback.
   */
  via(): Promise<number | string>
  /** How long to wait before the `attempt`th try in a row to open a dropped tunnel again. */
  retryMs(attempt: number): number
  log(message: string): void
  /** Starts the ssh process; a test stands in for the server. */
  forward?: typeof forward
}

interface Tunnel {
  server: SshServer
  /** The kernel's listener on the tunnel's port, once it listens. */
  listener: Server | null
  /** The connections passed on now, which end with the tunnel. */
  sockets: Set<Socket>
  /** Logging in for the first time, `up` since, or `down` from a drop until it is up again. */
  state: 'opening' | 'up' | 'down'
  /** The first opening, which every caller that asks meanwhile waits for. */
  opened: Promise<number>
  /** The ssh process forwarding now, or logging in. */
  forward: Forward | null
  /** Where the ssh forwarding now listens, while the tunnel is up. */
  via: number | string | null
  /** Tries in a row since the last drop. */
  attempt: number
  /** When it last came up. */
  upAt: number
  retry?: ReturnType<typeof setTimeout>
  closed: boolean
}

const same = (a: SshServer, b: SshServer) =>
  a.host === b.host && a.port === b.port && a.user === b.user && a.remote === b.remote && a.alias === b.alias

/** A failure that trying again would not mend: the server's host key, or its refusal of the app's key. */
const final = (error: unknown) => error instanceof SshError && (error.kind === 'hostKey' || error.kind === 'auth')

const CLOSED = '到服务器的通道已关闭'

/** A listener on `wanted` of the loopback while nothing holds it, else on any free port, passing each connection to `pass`. */
async function listen(pass: (socket: Socket) => void, wanted: number | undefined): Promise<Server> {
  const on = (port: number) =>
    new Promise<Server>((resolve, reject) => {
      const server = createServer(pass)
      server.once('error', reject).listen(port, '127.0.0.1', () => {
        server.off('error', reject)
        resolve(server)
      })
    })
  if (wanted === undefined) return on(0)
  return on(wanted).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE' || error.code === 'EACCES') return on(0)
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
  /** Why each tunnel that closed for good did, by alias, until it is opened or closed again. */
  readonly #failed = new Map<string, unknown>()

  constructor(deps: TunnelsDeps) {
    this.#d = deps
  }

  /**
   * The port of the tunnel to `server`, opened unless one is up, on `local` when that is free. One that dropped and
   * waits for its next try is opened again now, so the window that asks gets a tunnel that works or hears why not.
   */
  async open(server: SshServer, local?: number): Promise<number> {
    this.#failed.delete(server.alias)
    const had = this.#tunnels.get(server.alias)
    if (had && same(had.server, server) && had.state === 'opening') return had.opened
    if (had && same(had.server, server) && had.state === 'up') return (had.listener?.address() as AddressInfo).port
    if (had) await this.close(server.alias)
    const tunnel: Tunnel = {
      server,
      listener: null,
      sockets: new Set(),
      state: 'opening',
      opened: Promise.resolve(0),
      forward: null,
      via: null,
      attempt: 0,
      upAt: 0,
      closed: false,
    }
    tunnel.opened = (async () => {
      try {
        tunnel.listener = await listen((socket) => this.#pass(tunnel, socket), local)
        await this.#connect(tunnel)
        // Closed while ssh logged in: there is no port to answer.
        if (tunnel.closed) throw new KernelError('unavailable', CLOSED)
        tunnel.state = 'up'
        return (tunnel.listener.address() as AddressInfo).port
      } catch (error) {
        await this.#end(tunnel)
        throw refusal(error)
      }
    })()
    this.#tunnels.set(server.alias, tunnel)
    return tunnel.opened
  }

  /** Closes the tunnel to the server whose keys are pinned under `alias`, and waits for its ssh to exit. */
  async close(alias: string): Promise<void> {
    this.#failed.delete(alias)
    const tunnel = this.#tunnels.get(alias)
    if (tunnel) await this.#end(tunnel)
  }

  /** Closes every tunnel, as the kernel stops. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.#tunnels.keys()].map((alias) => this.close(alias)))
  }

  /**
   * Answers nothing while the tunnel to the server under `alias` stands, up or being opened again; else throws why it
   * closed for good, or that none is open.
   */
  check(alias: string): void {
    if (this.#failed.has(alias)) throw this.#failed.get(alias)
    if (!this.#tunnels.has(alias)) throw new KernelError('unavailable', CLOSED)
  }

  /** Stops listening on the tunnel's port, ends its connections and its ssh, and waits for that to exit. */
  async #end(tunnel: Tunnel): Promise<void> {
    if (this.#tunnels.get(tunnel.server.alias) === tunnel) this.#tunnels.delete(tunnel.server.alias)
    tunnel.closed = true
    clearTimeout(tunnel.retry)
    tunnel.listener?.close()
    tunnel.listener = null
    for (const socket of tunnel.sockets) socket.destroy()
    const running = tunnel.forward
    tunnel.forward = null
    running?.kill()
    await running?.exited
  }

  /** Passes a connection to the tunnel's port on to its ssh; one made while the tunnel is down is turned away. */
  #pass(tunnel: Tunnel, socket: Socket): void {
    const { via } = tunnel
    if (tunnel.state !== 'up' || via === null) return void socket.destroy()
    const ssh = typeof via === 'number' ? connect(via, '127.0.0.1') : connect(via)
    tunnel.sockets.add(socket)
    socket.once('close', () => tunnel.sockets.delete(socket))
    // A side that fails mid-request leaves nothing to answer on the other.
    const both = () => {
      socket.destroy()
      ssh.destroy()
    }
    socket.on('error', both)
    ssh.on('error', both)
    socket.pipe(ssh).pipe(socket)
  }

  /**
   * Starts ssh forwarding to the server from a new place and waits until it has logged in: ssh says nothing then, but
   * listens only once logged in, so the listener is watched for. Rejects with ssh's failure when it exits first.
   */
  async #connect(tunnel: Tunnel): Promise<void> {
    const connection = await this.#d.connection(tunnel.server)
    const via = await this.#d.via()
    if (tunnel.closed) throw new KernelError('unavailable', CLOSED)
    const running = (this.#d.forward ?? forward)(connection, via, tunnel.server.remote)
    tunnel.forward = running
    let ended: { code: number; stderr: string } | null = null
    let ready = false
    void running.exited.then((exit) => {
      ended = exit
      // ssh leaves its socket behind when it is killed.
      if (typeof via === 'string')
        rm(via, { force: true }).catch((error: unknown) => this.#d.log(`could not remove the tunnel's socket ${via}: ${String(error)}`))
      if (tunnel.forward !== running) return
      tunnel.forward = null
      tunnel.via = null
      // One that never logged in fails the try it was started for, below.
      if (!ready) return
      if (Date.now() - tunnel.upAt >= STEADY_MS) tunnel.attempt = 0
      this.#dropped(tunnel, new SshError(classify(exit.code, exit.stderr), exit.code, exit.stderr))
    })
    const until = Date.now() + READY_MS
    while (!(await accepts(via))) {
      if (tunnel.closed) throw new KernelError('unavailable', CLOSED)
      const exit = ended as { code: number; stderr: string } | null
      if (exit) throw new SshError(classify(exit.code, exit.stderr), exit.code, exit.stderr)
      if (Date.now() > until) {
        running.kill()
        throw new SshError('temporary', 255, '通道在 30 秒内没有建立')
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    // ssh may have exited between its listener answering and now, which the exit above took for a failed try.
    const exit = ended as { code: number; stderr: string } | null
    if (exit) throw new SshError(classify(exit.code, exit.stderr), exit.code, exit.stderr)
    ready = true
    tunnel.via = via
    tunnel.upAt = Date.now()
  }

  /**
   * The tunnel's ssh exited, or a try to open it again failed, with `error`: it is tried again after a wait that grows
   * with each try in a row, unless no try would mend it.
   */
  #dropped(tunnel: Tunnel, error: unknown): void {
    if (tunnel.closed) return
    tunnel.state = 'down'
    if (final(error)) {
      this.#d.log(`the tunnel to ${tunnel.server.host} is not opened again: ${error instanceof Error ? error.message : String(error)}`)
      this.#failed.set(tunnel.server.alias, refusal(error))
      void this.#end(tunnel)
      return
    }
    tunnel.attempt += 1
    tunnel.retry = setTimeout(() => {
      this.#connect(tunnel).then(
        () => void (tunnel.state = 'up'),
        (failed: unknown) => this.#dropped(tunnel, failed),
      )
    }, this.#d.retryMs(tunnel.attempt))
  }
}
