import { spawn, type ChildProcess } from 'node:child_process'
import { constants, hkdfSync } from 'node:crypto'
import { createServer as tcpServer, isIPv4, type Socket } from 'node:net'
import { connect, createServer, type SecureContextOptions, type TLSSocket } from 'node:tls'

const local = '127.0.0.1'
const ownerIp = '10.245.96.1'
const memberIp = '10.245.96.2'
const identity = 'picreation'
const live = new Set<ChildProcess>()

function killLive() {
  for (const child of live) child.kill('SIGKILL')
}

// TLS 1.3 cipher names don't require PSK authentication. Offer only a PSK-only AEAD suite.
const tls: SecureContextOptions = {
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
  ciphers: 'PSK-AES256-GCM-SHA384',
  secureOptions: constants.SSL_OP_NO_TICKET,
}

type Options = {
  executable: string
  host: string
  port: number
  publicKey: string
  owner: boolean
  secret: Buffer
  signal: AbortSignal
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = tcpServer((socket) => socket.destroy())
    probe.once('error', reject)
    probe.listen(0, local, () => {
      const address = probe.address()
      probe.close()
      if (!address || typeof address === 'string') reject(new Error('无法分配本地端口'))
      else resolve(address.port)
    })
  })
}

/** The caller authenticates the ephemeral room secret and owns the connection deadline. */
export async function easyTierSocket({ executable, host, port, publicKey, owner, secret, signal }: Options): Promise<TLSSocket> {
  signal.throwIfAborted()
  if (!isIPv4(host) || secret.length !== 32 || !/^[A-Za-z0-9+/]{43}=$/.test(publicKey)) throw new Error('EasyTier 连接信息无效')
  const derive = (purpose: string, length = 32) => Buffer.from(hkdfSync('sha256', secret, '', `picreation/easytier/v1/${purpose}`, length))
  const psk = derive('tls')
  const network = derive('network').toString('hex')
  const name = derive('name', 16).toString('hex')
  const roomPort = 49152 + (derive('port', 2).readUInt16BE() % 16384)
  const [rpc, forward] = await Promise.all([freePort(), owner ? undefined : freePort()])
  signal.throwIfAborted()
  const args = [
    '--config-file=-',
    '--no-tun',
    '--p2p-only',
    '--secure-mode',
    '--private-mode=true',
    '--relay-network-whitelist',
    '--disable-upnp',
    '--disable-kcp-input',
    '--disable-quic-input',
    '--accept-dns=false',
    '--bind-device=false',
    '--console-log-level=off',
    '--file-log-level=off',
    `--ipv4=${owner ? ownerIp : memberIp}`,
    '--listeners',
    'tcp://0.0.0.0:0',
    'udp://0.0.0.0:0',
    // Core requires a management socket. Bind only IPv4 loopback and allow no IPv4 clients.
    `--rpc-portal=${local}:${rpc}`,
    '--rpc-portal-whitelist=::1/128',
  ]
  if (forward) args.push(`--port-forward=tcp://${local}:${forward}/${ownerIp}:${roomPort}`)
  if (host === local)
    args.push('--stun-servers', '--stun-servers-v6', '--disable-ipv6', '--disable-tcp-hole-punching', '--disable-udp-hole-punching')

  // Without a TUN the core proxies virtual IPs to host loopback. Deny all inbound and forwarded traffic except
  // the owner's single TLS port. EasyTier tracks replies to the member's outbound flow separately.
  const inbound = owner
    ? `[[acl.acl_v1.chains.rules]]
name = "room"
enabled = true
priority = 1
protocol = 1
action = 1
source_ips = ["${memberIp}/32"]
ports = ["${roomPort}"]`
    : ''
  const config = `hostname = "PiCreation"
${host === local ? 'tcp_stun_servers = []' : ''}
[network_identity]
network_name = "pc-${name}"
network_secret = "${network}"
[[peer]]
uri = "tcp://${host}:${port}"
peer_public_key = "${publicKey}"
[flags]
disable_relay_data = true
[[acl.acl_v1.chains]]
name = "no-forward"
chain_type = 3
enabled = true
default_action = 2
[[acl.acl_v1.chains]]
name = "inbound"
chain_type = 1
enabled = true
default_action = 2
${inbound}
`

  return new Promise<TLSSocket>((resolve, reject) => {
    let core: ChildProcess | undefined
    let peer: TLSSocket | undefined
    let retry: NodeJS.Timeout | undefined
    let stopped = false
    const sockets = new Set<Socket>()
    const server = owner
      ? createServer(
          {
            ...tls,
            handshakeTimeout: 4000,
            pskCallback: (_, id) => (!stopped && !peer && id === identity ? psk : null),
          },
          accept,
        )
      : undefined

    const abort = () => stop(signal.reason)
    function stop(reason?: unknown) {
      if (stopped) return
      stopped = true
      signal.removeEventListener('abort', abort)
      clearTimeout(retry)
      peer?.destroy()
      for (const socket of sockets) socket.destroy()
      // Don't let another service take the whitelisted port while the proxy can still reach it.
      if (core?.kill('SIGKILL')) core.once('close', () => server?.close())
      else server?.close()
      psk.fill(0)
      if (!peer) reject(reason)
    }
    function track(socket: Socket) {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    }
    function accept(socket: TLSSocket) {
      if (stopped || peer) return socket.destroy()
      peer = socket
      if (server) server.maxConnections = 0
      socket.disableRenegotiation()
      socket.on('error', stop).once('end', stop).once('close', stop)
      resolve(socket)
    }
    function dial() {
      const socket = connect({
        ...tls,
        host: local,
        port: forward,
        pskCallback: () => ({ identity, psk }),
        // This suite has no X.509 identity; authentication is mutual possession of the room PSK.
        checkServerIdentity: (_, cert) => (cert.raw ? new Error('EasyTier 认证方式不符') : undefined),
      })
      track(socket)
      // The forwarder can refuse/reset while starting, or accept before P2P is up and back off its virtual TCP SYN.
      const deadline = setTimeout(() => socket.destroy(), 3000)
      socket.once('secureConnect', () => {
        clearTimeout(deadline)
        accept(socket)
      })
      socket.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ECONNREFUSED' && error.code !== 'ECONNRESET' && error.code !== 'EPIPE') stop(error)
      })
      socket.once('close', () => {
        clearTimeout(deadline)
        if (!stopped && !peer) retry = setTimeout(dial, 150)
      })
    }
    function start() {
      if (stopped) return
      try {
        // No inherited ET_* overrides, credentials, or logging settings. Core reads the config once from stdin.
        const child = spawn(executable, args, { env: {}, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
        core = child
        if (!live.size) process.once('exit', killLive)
        live.add(child)
        child.once('close', () => {
          live.delete(child)
          if (!live.size) process.off('exit', killLive)
        })
        child.once('error', stop)
        child.once('exit', () => stop(new Error('EasyTier 已退出')))
        child.stdin.on('error', stop)
        child.stdin.end(config)
        if (!owner) dial()
      } catch (error) {
        stop(error)
      }
    }
    signal.addEventListener('abort', abort, { once: true })
    if (server) {
      server.maxConnections = 8
      server.on('connection', track).once('error', stop).listen(roomPort, local, start)
    } else start()
  })
}
