import { X509Certificate } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:https'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir, type NetworkInterfaceInfo } from 'node:os'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { serve, type Server } from './http'
import { createKernel } from './kernel'
import { networkAddresses, Remote } from './remote'
import type { LanShareState, RemoteState } from './shared/admin'
import type { LogState } from './shared/api'

let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-remote-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A port nothing listens on. */
const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })

const token = 'launch'
const startKernel = (base = '/') =>
  createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.0.0',
    token,
    base,
    listen: (served, host, port, tls) => serve(served, { host, port, ...(tls ? { tls } : {}) }),
  })

it('opens and closes the network listener on remote.set, closing its event streams', async () => {
  const kernel = await startKernel()
  try {
    const port = await freePort()
    const at = `http://127.0.0.1:${port}`
    const on = (await kernel.admin('remote.set', [{ enabled: true, host: '127.0.0.1', port }])) as RemoteState
    expect(on.urls).toEqual([`${at}/`])
    const stream = await fetch(`${at}/events`, { headers: { authorization: `Bearer ${token}` } })
    const reader = stream.body!.getReader()
    await reader.read()

    await kernel.admin('remote.set', [{ enabled: false }])
    // The stream ends whether the connection is closed cleanly or dropped.
    for (;;) if ((await reader.read().catch(() => ({ done: true }))).done) break
    await expect(fetch(`${at}/hello`)).rejects.toThrow()
    expect(JSON.parse(await readFile(join(dir, 'data', 'remote.json'), 'utf8'))).toMatchObject({ enabled: false, port })
  } finally {
    await kernel.close()
  }
})

it('opens a listener of share links alone on every address at its own port on lanShare.set, and closes it at once', async () => {
  const opened: unknown[][] = []
  let lan: Server | undefined
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.0.0',
    token,
    // Where it was asked to listen is recorded; it listens on a free port of the loopback, so tests run side by side, and
    // says it listens where it was asked to, as it would on every address.
    listen: async (served, host, port, tls, sharesOnly, nextFree) => {
      opened.push([host, port, tls, sharesOnly, nextFree])
      lan = await serve(served, { host: '127.0.0.1', port: 0, sharesOnly })
      return { port, close: () => lan!.close() }
    },
  })
  try {
    const on = (await kernel.admin('lanShare.set', [{ enabled: true }])) as LanShareState
    expect([opened, on.enabled, on.port]).toEqual([[['0.0.0.0', 47630, null, true, true]], true, 47630])
    const at = `http://127.0.0.1:${lan!.port}`
    expect((await fetch(`${at}/hello`)).status).toBe(404)

    await kernel.admin('lanShare.set', [{ enabled: false }])
    await expect(fetch(`${at}/s/any?k=key`)).rejects.toThrow()
    expect(await kernel.admin('lanShare.get', [])).toEqual({ enabled: false, port: 47630, urls: [], networks: {} })
    expect(JSON.parse(await readFile(join(dir, 'data', 'lan-share.json'), 'utf8'))).toMatchObject({ enabled: false })
  } finally {
    await kernel.close()
  }
})

it('gives the addresses of a kernel under a base with the base, where it answers', async () => {
  const kernel = await startKernel('/p/x/')
  try {
    const port = await freePort()
    const { urls } = (await kernel.admin('remote.set', [{ enabled: true, host: '127.0.0.1', port }])) as RemoteState
    expect(urls).toEqual([`http://127.0.0.1:${port}/p/x/`])
    const res = await fetch(new URL('hello', urls[0]), { headers: { authorization: `Bearer ${token}` } })
    await res.body?.cancel()
    expect(res.status).toBe(200)
  } finally {
    await kernel.close()
  }
})

/** One address of an interface as `networkInterfaces()` gives it. */
const info = (address: string, internal = false): NetworkInterfaceInfo =>
  address.includes(':')
    ? { address, internal, family: 'IPv6', netmask: 'ffff:ffff:ffff:ffff::', mac: '00:00:00:00:00:00', cidr: null, scopeid: 0 }
    : { address, internal, family: 'IPv4', netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: null }

it.each<[string, string, string, NodeJS.Platform, boolean, string | null]>([
  ['Linux Wi-Fi', 'wlp3s0', '192.168.1.5', 'linux', false, 'Wi-Fi'],
  ['Linux Ethernet by its predictable name', 'enp0s31f6', '192.168.1.6', 'linux', false, '以太网'],
  ['Linux Ethernet by its old name', 'eth0', '10.0.0.2', 'linux', false, '以太网'],
  ['Windows Wi-Fi', 'Wi-Fi', '192.168.1.7', 'win32', false, 'Wi-Fi'],
  ['Windows Wi-Fi in Chinese', 'WLAN', '192.168.1.8', 'win32', false, 'Wi-Fi'],
  ['Windows Ethernet in Chinese', '以太网 2', '192.168.1.9', 'win32', false, '以太网'],
  ['Tailscale by its interface', 'tailscale0', '100.101.102.103', 'linux', false, 'Tailscale'],
  ['Tailscale on a Mac by its address', 'utun4', '100.80.1.2', 'darwin', false, 'Tailscale'],
  ['another VPN', 'wg0', '10.8.0.2', 'linux', false, 'VPN'],
  ['a Mac’s en0, which may be Wi-Fi or Ethernet, by its name', 'en0', '192.168.1.10', 'darwin', false, 'en0'],
  ['a bridge the owner made for their network, by its name', 'br0', '192.168.1.11', 'linux', false, 'br0'],
  ['IPv6 where it is served', 'wlan0', '2001:db8::5', 'linux', true, 'Wi-Fi'],
  ['not Docker’s bridge', 'docker0', '172.17.0.1', 'linux', false, null],
  ['not a Docker network’s bridge', 'br-1a2b3c4d5e6f', '172.18.0.1', 'linux', false, null],
  ['not a container’s virtual cable', 'veth12ab34c', '169.254.10.1', 'linux', false, null],
  ['not libvirt’s bridge', 'virbr0', '192.168.122.1', 'linux', false, null],
  ['a Hyper-V external switch, by its name', 'vEthernet (External)', '192.168.1.12', 'win32', false, 'vEthernet (External)'],
  ['not the WSL switch', 'vEthernet (WSL)', '172.20.0.1', 'win32', false, null],
  ['not the WSL switch behind its firewall', 'vEthernet (WSL (Hyper-V firewall))', '172.21.0.1', 'win32', false, null],
  ['not Hyper-V’s Default Switch', 'vEthernet (Default Switch)', '172.22.0.1', 'win32', false, null],
  ['not loopback', 'lo', '127.0.0.1', 'linux', false, null],
  ['not IPv6 where only IPv4 is served', 'wlan0', '2001:db8::5', 'linux', false, null],
  ['not a link-local IPv6 address', 'wlan0', 'fe80::1', 'linux', true, null],
  ['not the benchmark range a proxy’s TUN takes', 'Meta', '198.18.0.1', 'linux', false, null],
  ['not the top of the benchmark range', 'utun5', '198.19.255.1', 'darwin', false, null],
])('lists the addresses others reach, named by network: %s', (_, name, address, platform, ipv6, network) => {
  const table = { [name]: [info(address, name === 'lo')] }
  expect(networkAddresses(table, ipv6, platform)).toEqual(network ? [{ address, network }] : [])
})

it.each(['Meta', 'Clash', 'utun3', 'wg0'])('lists a tunnel’s address after the network’s: %s', (tunnel) => {
  const table = { [tunnel]: [info('172.19.0.1')], en0: [info('192.168.1.10')] }
  expect(networkAddresses(table, false, 'darwin').map((a) => a.address)).toEqual(['192.168.1.10', '172.19.0.1'])
})

it('refuses a port it cannot listen on and keeps serving the old one', async () => {
  const kernel = await startKernel()
  const taken = createServer()
  try {
    const port = await freePort()
    await kernel.admin('remote.set', [{ enabled: true, host: '127.0.0.1', port }])
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve))
    const busy = (taken.address() as AddressInfo).port
    await expect(kernel.admin('remote.set', [{ port: busy }])).rejects.toMatchObject({ code: 'refused' })
    expect((await fetch(`http://127.0.0.1:${port}/hello`)).status).toBe(200)
    expect(await kernel.admin('remote.get', [])).toMatchObject({ enabled: true, port })
  } finally {
    taken.close()
    await kernel.close()
  }
})

/** A listener that says it opened on the port above the one asked for, as one that found it taken does. */
const movingUp = () => vi.fn((_host: string, port: number) => Promise.resolve({ port: port + 1, close: () => Promise.resolve() }))

it('serves share links on the port the listener moved to, and asks for that port again after a restart', async () => {
  const file = join(dir, 'lan-share.json')
  const first = new Remote(file, '/', movingUp(), { enabled: false, host: '127.0.0.1', port: 47630, tls: null })
  const on = await first.set({ enabled: true })
  expect([on.port, on.urls]).toEqual([47631, ['http://127.0.0.1:47631/']])

  const listen = movingUp()
  await new Remote(file, '/', listen).start()
  expect(listen.mock.calls[0]?.[1]).toBe(47631)
})

it('says which port is taken in words, not in the system call’s', async () => {
  const taken = Object.assign(new Error('listen EADDRINUSE: address already in use 0.0.0.0:47630'), { code: 'EADDRINUSE' })
  const remote = new Remote(join(dir, 'lan-share.json'), '/', () => Promise.reject(taken), {
    enabled: false,
    host: '0.0.0.0',
    port: 47630,
    tls: null,
  })
  const refused: unknown = await remote.set({ enabled: true }).catch((error: unknown) => error)
  const said = refused instanceof Error ? refused.message : ''
  expect([said.includes('47630'), said.includes('listen'), remote.get().enabled]).toEqual([true, false, false])
})

it.each([
  ['not JSON', '{'],
  ['an unknown field', JSON.stringify({ enabled: true, host: '0.0.0.0', port: 47600, tls: null, open: true })],
  ['a port out of range', JSON.stringify({ enabled: true, host: '0.0.0.0', port: 70000, tls: null })],
  [
    'a relative certificate path',
    JSON.stringify({ enabled: true, host: '0.0.0.0', port: 47600, tls: { cert: 'cert.pem', key: '/k.pem' } }),
  ],
])('refuses a remote.json that fails its schema, %s, and serves no network', async (_, text) => {
  const file = join(dir, 'remote.json')
  await writeFile(file, text)
  const listen = vi.fn()
  const remote = new Remote(file, '/', listen)
  await expect(remote.start()).rejects.toThrow(file)
  expect([listen.mock.calls, remote.get()]).toEqual([[], expect.objectContaining({ enabled: false, urls: [] })])
})

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/tls/${name}`, import.meta.url))
const fingerprint = async (name: string) => new X509Certificate(await readFile(fixture(name))).fingerprint256

/** The status of `GET /hello` at `url` and the fingerprint of the certificate it was served with, on a new connection. */
const hello = (url: string) =>
  new Promise<{ status: number; served: string }>((resolve, reject) => {
    // A connection kept from before would show the certificate it was opened with.
    get(`${url}hello`, { agent: false, rejectUnauthorized: false }, (res) => {
      const served = (res.socket as TLSSocket).getPeerCertificate().fingerprint256
      res.resume().on('end', () => resolve({ status: res.statusCode ?? 0, served }))
    }).on('error', reject)
  })

/** Copies of the fixture pair in `folder`, which a test may then replace. */
async function copyPair(folder: string) {
  const tls = { cert: join(folder, 'cert.pem'), key: join(folder, 'key.pem') }
  await copyFile(fixture('cert.pem'), tls.cert)
  await copyFile(fixture('key.pem'), tls.key)
  return tls
}

/** A kernel serving the network over HTTPS with copies of the fixture pair, which a test may then replace. */
async function serveTls(kernel: Awaited<ReturnType<typeof startKernel>>) {
  const tls = await copyPair(dir)
  const on = (await kernel.admin('remote.set', [{ enabled: true, host: '127.0.0.1', port: await freePort(), tls }])) as RemoteState
  return { url: on.urls[0]!, tls }
}

it('serves https with the configured certificate', async () => {
  const kernel = await startKernel()
  try {
    const { url } = await serveTls(kernel)
    expect(url).toMatch(/^https:\/\/127\.0\.0\.1:\d+\/$/)
    expect(await hello(url)).toEqual({ status: 200, served: await fingerprint('cert.pem') })
  } finally {
    await kernel.close()
  }
})

it('reloads a renewed certificate without restarting', async () => {
  const kernel = await startKernel()
  try {
    const { url, tls } = await serveTls(kernel)
    // As certbot and `tailscale cert` renew: each new file is written beside the old one and renamed over it.
    for (const [from, to] of [
      ['renewed-cert.pem', tls.cert],
      ['renewed-key.pem', tls.key],
    ] as const) {
      await copyFile(fixture(from), `${to}.new`)
      await rename(`${to}.new`, to)
    }
    const renewed = await fingerprint('renewed-cert.pem')
    await vi.waitFor(async () => expect((await hello(url)).served).toBe(renewed), { timeout: 5000, interval: 200 })
  } finally {
    await kernel.close()
  }
})

it('keeps the old certificate when the new one is invalid, and logs why', async () => {
  const kernel = await startKernel()
  try {
    const { url, tls } = await serveTls(kernel)
    await writeFile(tls.cert, 'not a certificate')
    await vi.waitFor(
      async () =>
        expect((await kernel.logs()) as LogState).toMatchObject({
          entries: expect.arrayContaining([
            expect.objectContaining({ source: 'kernel', level: 'error', message: expect.stringContaining(tls.cert) }),
          ]),
        }),
      { timeout: 5000, interval: 200 },
    )
    expect(await hello(url)).toEqual({ status: 200, served: await fingerprint('cert.pem') })
  } finally {
    await kernel.close()
  }
})

it('serves a certificate in a folder it cannot watch, logging that it will not be renewed', async () => {
  const kernel = await startKernel()
  const locked = join(dir, 'locked')
  await mkdir(locked)
  const tls = await copyPair(locked)
  // Its files can be read but it cannot be listed, so it cannot be watched; this needs a user other than root, as on CI.
  await chmod(locked, 0o311)
  try {
    const on = (await kernel.admin('remote.set', [{ enabled: true, host: '127.0.0.1', port: await freePort(), tls }])) as RemoteState
    expect(on.enabled).toBe(true)
    expect(await hello(on.urls[0]!)).toEqual({ status: 200, served: await fingerprint('cert.pem') })
    expect((await kernel.logs()) as LogState).toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({ source: 'kernel', level: 'error', message: expect.stringContaining(`cannot watch ${locked}`) }),
      ]),
    })
    await kernel.admin('remote.set', [{ enabled: false }])
    await expect(hello(on.urls[0]!)).rejects.toThrow()
  } finally {
    await chmod(locked, 0o755)
    await kernel.close()
  }
})
