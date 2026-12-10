/**
 * Serving the kernel to a network: `<data>/remote.json` says whether, and on which address. The listener the kernel
 * was started with, on loopback for a shell, never changes; turning remote access on adds a second listener with the
 * same handler, so turning it on, moving it or turning it off never restarts the kernel or drops the shell's page.
 * Only the admin channel changes the file, and the listener when it opens on another port than the file says. Share
 * links on the local network are served the same way, from `<data>/lan-share.json`, by a listener that serves them
 * alone (`LAN_SHARE`).
 */
import { readFile } from 'node:fs/promises'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { z } from 'zod'
import { writeAtomic } from './project'
import { remoteSettingsSchema, type RemoteSettings, type RemoteState, type TlsFiles } from './shared/admin'
import { KernelError } from './shared/rpc'

export interface Listener {
  /** The port it listens on, which may be above the one asked for when that one was taken. */
  port: number
  /** Stops listening and ends the connections it has open, event streams too. */
  close(): Promise<void>
}

/** Opens a listener on `host` and `port` that serves the kernel, over HTTPS with `tls` and plain HTTP without. */
export type Listen = (host: string, port: number, tls: TlsFiles | null) => Promise<Listener>

/** Off until the owner turns it on, then every address of this machine; not ComfyUI's 8188, which may run beside it. */
const DEFAULT: RemoteSettings = { enabled: false, host: '0.0.0.0', port: 47600, tls: null }

/**
 * Share links on the local network: off until the owner turns them on, then every IPv4 address of this machine, on a
 * port of their own. Where it is taken, as by another copy of the app, the listener takes the next free one, as the
 * kernel's own port does, and that port is kept from then on, so a link given out keeps working across restarts. No
 * HTTPS: a certificate names a host, and a person shares from whatever network they are on.
 */
export const LAN_SHARE: RemoteSettings = { enabled: false, host: '0.0.0.0', port: 47630, tls: null }

/**
 * Interfaces no other device reaches this machine on: the bridges of containers, virtual machines and network
 * namespaces, and their virtual cables. A bridge the owner made for their own network, such as br0, is not one: Docker
 * names its own br-<id>. Windows names every Hyper-V switch vEthernet (<switch>), so only WSL's and the Default Switch,
 * which are internal, are dropped: on an external switch the host's LAN address sits on vEthernet and the card under
 * it has none.
 */
const VIRTUAL = /^(docker|br-|veth(?!ernet)|virbr|vmnet|vboxnet|lxcbr|lxdbr|podman|cni|vethernet \((wsl|default switch)|virtualbox|vmware)/i

/** The tunnels of VPNs, by the names their interfaces get. */
const VPN = /^(wg|tun|tap|utun|ppp|zt)/i

/**
 * Interfaces a device beside this machine does not reach it through: a VPN's, and the TUN device of a proxy such as
 * Clash or its Meta core (mihomo), which takes the traffic of the whole machine. They are listed after the others.
 */
const TUNNEL = new RegExp(`${VPN.source}|^(meta|clash|mihomo)`, 'i')

/** Networks by the names Linux, Windows and macOS give their interfaces; Linux's predictable en* names are below. */
const NETWORKS: [RegExp, string][] = [
  [/^tailscale/i, 'Tailscale'],
  [/^(wl|wi-?fi|wireless)/i, 'Wi-Fi'],
  [/^(eth|以太网)/i, '以太网'],
  [VPN, 'VPN'],
]

/** Tailscale's addresses, 100.64.0.0/10 and fd7a:115c:a1e0::/48, whatever its interface is called (utun on a Mac). */
function tailscale(address: string): boolean {
  const [a, b] = address.split('.').map(Number)
  return (a === 100 && b !== undefined && b >= 64 && b < 128) || address.toLowerCase().startsWith('fd7a:115c:a1e0:')
}

/**
 * 198.18.0.0/15, set aside for benchmarks, where TUN proxies put their own address: no device on the network has a
 * route to it.
 */
function benchmark(address: string): boolean {
  const [a, b] = address.split('.').map(Number)
  return a === 198 && (b === 18 || b === 19)
}

/** An address of this machine another device can open it at, and the network it is on, in words. */
export interface NetworkAddress {
  address: string
  network: string
}

/**
 * The addresses in `table`, as `networkInterfaces()` gives it, that another device on a network can reach: not
 * loopback, not on a virtual bridge, not in the benchmark range, IPv4 alone unless `ipv6`, and no link-local IPv6,
 * which needs its interface named, which a browser's address bar does not take. Tunnels come last. Each is named by its network, else by its interface: a Mac calls Wi-Fi
 * and Ethernet alike en0, en1, so there those keep that name.
 */
export function networkAddresses(
  table: NodeJS.Dict<NetworkInterfaceInfo[]>,
  ipv6: boolean,
  platform: NodeJS.Platform = process.platform,
): NetworkAddress[] {
  const interfaces = Object.entries(table)
  const tunnel = ([name]: [string, unknown]) => TUNNEL.test(name)
  return [...interfaces.filter((i) => !tunnel(i)), ...interfaces.filter(tunnel)].flatMap(([name, addresses = []]) => {
    if (VIRTUAL.test(name)) return []
    const known = NETWORKS.find(([pattern]) => pattern.test(name))?.[1]
    const named = known ?? (platform !== 'darwin' && name.startsWith('en') ? '以太网' : name)
    return addresses
      .filter((a) => !a.internal && (ipv6 || a.family === 'IPv4') && !a.address.toLowerCase().startsWith('fe80:') && !benchmark(a.address))
      .map((a) => ({ address: a.address, network: tailscale(a.address) ? 'Tailscale' : named }))
  })
}

/**
 * Where another device opens the kernel served as `settings` say, under `base` as every listener serves it: for
 * 0.0.0.0 or ::, each address of this machine on a network, with the network it is on.
 */
function reach({ enabled, host, port, tls }: RemoteSettings, base: string): Pick<RemoteState, 'urls' | 'networks'> {
  if (!enabled) return { urls: [], networks: {} }
  const url = (h: string) => `${tls ? 'https' : 'http'}://${h.includes(':') ? `[${h}]` : h}:${port}${base}`
  if (host !== '0.0.0.0' && host !== '::') return { urls: [url(host)], networks: {} }
  const found = networkAddresses(networkInterfaces(), host === '::')
  return { urls: found.map((a) => url(a.address)), networks: Object.fromEntries(found.map((a) => [url(a.address), a.network])) }
}

export class Remote {
  readonly #file: string
  readonly #listen: Listen | undefined
  readonly #base: string
  #settings: RemoteSettings
  #listener: Listener | null = null
  /** Changes run one after another, so two at once never leave two listeners open. */
  #changing: Promise<unknown> = Promise.resolve()

  /**
   * `base` is the path every listener serves the kernel under, `KernelOptions.base`. `listen` opens the network
   * listener; a kernel without one, as in tests, cannot turn remote access on. `defaults` are the settings before the
   * file has any.
   */
  constructor(file: string, base: string, listen?: Listen, defaults = DEFAULT) {
    this.#file = file
    this.#listen = listen
    this.#base = base
    this.#settings = defaults
  }

  /**
   * Reads the settings and serves the network when they say so. A file that is not settings is refused, and the
   * network stays unserved: it was written by hand, and guessing what it meant could open the kernel to a network.
   */
  async start(): Promise<void> {
    const text = await readFile(this.#file, 'utf8').catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    })
    if (text === null) return
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      throw new Error(`${this.#file} is not JSON`)
    }
    const parsed = remoteSettingsSchema.safeParse(raw)
    if (!parsed.success) throw new Error(`${this.#file} is not remote access settings: ${z.prettifyError(parsed.error)}`)
    this.#settings = parsed.data
    if (!parsed.data.enabled) return
    const port = await this.#open(parsed.data)
    if (port === parsed.data.port) return
    this.#settings = { ...parsed.data, port }
    await this.#save()
  }

  /** The settings as served: `enabled` only while the listener is open, so one that failed to open shows as off. */
  get(): RemoteState {
    const served = { ...this.#settings, enabled: this.#listener !== null }
    return { ...served, ...reach(served, this.#base) }
  }

  /**
   * Changes what `change` gives, and opens, moves or closes the listener to match; the file is saved once it does.
   * A listener that failed to open is tried again, even when nothing changed.
   */
  set(change: Partial<RemoteSettings>): Promise<RemoteState> {
    const run = async () => {
      const previous = this.#settings
      let next = { ...previous, ...change }
      const open = this.#listener !== null
      const moved = next.host !== previous.host || next.port !== previous.port
      const secured = next.tls?.cert !== previous.tls?.cert || next.tls?.key !== previous.tls?.key
      if (moved || secured || next.enabled !== open) {
        await this.close()
        try {
          if (next.enabled) next = { ...next, port: await this.#open(next) }
        } catch (error) {
          // The old address is served again, so what is served stays what the file says.
          if (open) await this.#open(previous)
          if (error instanceof KernelError) throw error
          // Node's own words name the system call, which tells the owner nothing they can act on.
          if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE')
            throw new KernelError('refused', `端口 ${next.port} 已被占用：先关闭占用它的程序，再试一次`)
          const why = error instanceof Error ? error.message : String(error)
          throw new KernelError('refused', `无法在 ${next.host}:${next.port} 上提供访问：${why}`)
        }
      }
      this.#settings = next
      await this.#save()
      return this.get()
    }
    const changed = this.#changing.then(run, run)
    this.#changing = changed.catch(() => undefined)
    return changed
  }

  /** Stops serving the network, as when the kernel closes; the settings stay as they are. */
  async close(): Promise<void> {
    const listener = this.#listener
    this.#listener = null
    await listener?.close()
  }

  /** Opens the listener, and gives the port it listens on. */
  async #open({ host, port, tls }: RemoteSettings): Promise<number> {
    if (!this.#listen) throw new KernelError('unavailable', '当前版本不能对网络提供访问')
    this.#listener = await this.#listen(host, port, tls)
    return this.#listener.port
  }

  #save(): Promise<void> {
    return writeAtomic(this.#file, JSON.stringify(this.#settings, null, 2), 0o600)
  }
}
