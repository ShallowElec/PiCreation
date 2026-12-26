import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { easyTierSocket } from './easyTierSocket'

const host = '127.0.0.1'

it('releases the room listener when the installed core disappears before startup', async () => {
  const options = {
    executable: join(tmpdir(), randomUUID()),
    host,
    port: 11010,
    publicKey: randomBytes(32).toString('base64'),
    secret: randomBytes(32),
    owner: true,
    signal: AbortSignal.timeout(2000),
  }
  await expect(easyTierSocket(options)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(easyTierSocket(options)).rejects.toMatchObject({ code: 'ENOENT' })
})

async function localPort(port = 0) {
  const server = createServer()
  server.listen(port, host)
  await once(server, 'listening')
  const address = server.address()
  server.close()
  if (!address || typeof address === 'string') throw new Error('No discovery port')
  return address.port
}

// Opt in inside a network namespace with only loopback and a dummy et-test interface (192.0.2.1/32), no DNS or uplink.
// EasyTier ignores loopback when discovering LAN peers. Some older builds also have a non-configurable TCP STUN list.
const executable = process.env.PICREATION_EASYTIER_CORE ?? ''

async function startDiscovery(timeout: number) {
  if (Object.keys(networkInterfaces()).some((name) => name !== 'lo' && name !== 'et-test')) throw new Error('Run in an isolated network')
  const port = await localPort()
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  const discovery = spawn(
    executable,
    [
      '--config-file=-',
      '--secure-mode',
      '--no-tun',
      '--disable-upnp',
      '--disable-ipv6',
      '--stun-servers',
      '--stun-servers-v6',
      '--disable-tcp-hole-punching',
      '--disable-udp-hole-punching',
      `--listeners=tcp://${host}:${port}`,
      `--rpc-portal=${host}:0`,
      '--rpc-portal-whitelist=::1/128',
      '--relay-network-whitelist',
      '--relay-all-peer-rpc',
      '--console-log-level=off',
      '--file-log-level=off',
    ],
    {
      env: { ET_LOCAL_PRIVATE_KEY: privateKey.export({ format: 'raw-private' }).toString('base64') },
      stdio: ['pipe', 'ignore', 'ignore'],
    },
  )
  const room = new AbortController()
  const options = {
    executable,
    host,
    port,
    publicKey: publicKey.export({ format: 'raw-public' }).toString('base64'),
    secret: randomBytes(32),
    signal: AbortSignal.any([room.signal, AbortSignal.timeout(timeout)]),
  }
  await once(discovery, 'spawn')
  const exited = once(discovery, 'exit')
  discovery.stdin.on('error', (error) => room.abort(error))
  discovery.stdin.end('tcp_stun_servers = []\n[network_identity]\nnetwork_name = "discovery"\n[flags]\ndisable_relay_data = true\n')
  return {
    options,
    room,
    stop() {
      if (!discovery.killed) discovery.kill('SIGKILL')
      return exited
    },
  }
}

it.skipIf(!executable)(
  'exchanges authenticated bytes after discovery exits and releases both ports on close',
  async () => {
    const { options, room, stop } = await startDiscovery(15_000)
    try {
      const [owner, member] = await Promise.all([easyTierSocket({ ...options, owner: true }), easyTierSocket({ ...options, owner: false })])
      await stop()
      expect(owner.localAddress).toBe(host)
      expect(member.remoteAddress).toBe(host)
      expect(owner.getCipher().name).toBe('PSK-AES256-GCM-SHA384')
      await expect(easyTierSocket({ ...options, owner: true })).rejects.toMatchObject({ code: 'EADDRINUSE' })

      const fromOwner = once(member, 'data')
      const fromMember = once(owner, 'data')
      owner.write('owner')
      member.write('member')
      expect((await fromOwner)[0].toString()).toBe('owner')
      expect((await fromMember)[0].toString()).toBe('member')
      const ports = [owner.localPort, member.remotePort]
      const closed = Promise.all([once(owner, 'close'), once(member, 'close')])
      room.abort()
      await closed
      await vi.waitFor(async () => expect(await Promise.all(ports.map(localPort))).toEqual(ports))
    } finally {
      room.abort()
      await stop()
    }
  },
  20_000,
)

it.skipIf(!executable)(
  'never establishes a room through a discovery node with the wrong pinned public key',
  async () => {
    const { options, room, stop } = await startDiscovery(9500)
    try {
      const pair = Promise.all([
        easyTierSocket({ ...options, owner: true }),
        easyTierSocket({ ...options, owner: false, publicKey: randomBytes(32).toString('base64') }),
      ])
      await expect(pair).rejects.toMatchObject({ name: 'TimeoutError' })
    } finally {
      room.abort()
      await stop()
    }
  },
  12_000,
)
