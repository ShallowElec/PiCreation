/**
 * Serving the kernel to a network: `<data>/remote.json` says whether, and on which address. The listener the kernel
 * was started with, on loopback for a shell, never changes; turning remote access on adds a second listener with the
 * same handler, so turning it on, moving it or turning it off never restarts the kernel or drops the shell's page.
 * Only the admin channel changes the file. Share links on the local network are served the same way, from
 * `<data>/lan-share.json`, by a listener that serves them alone (`LAN_SHARE`).
 */
import { readFile } from 'node:fs/promises'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { z } from 'zod'
import { writeAtomic } from './project'
import { remoteSettingsSchema, type RemoteSettings, type RemoteState, type TlsFiles } from './shared/admin'
import { KernelError } from './shared/rpc'

export interface Listener {
  /** Stops listening and ends the connections it has open, event streams too. */
  close(): Promise<void>
}

/** Opens a listener on `host` and `port` that serves the kernel, over HTTPS with `tls` and plain HTTP without. */
export type Listen = (host: string, port: number, tls: TlsFiles | null) => Promise<Listener>

/** Off until the owner turns it on, then every address of this machine; not ComfyUI's 8188, which may run beside it. */
const DEFAULT: RemoteSettings = { enabled: false, host: '0.0.0.0', port: 47600, tls: null }

/**
 * Share links on the local network: off until the owner turns them on, then every IPv4 address of this machine, on a
 * port of their own that stays the same, so a link given out keeps working across restarts. No HTTPS: a certificate
 * names a host, and a person shares from whatever network they are on.
 */
export const LAN_SHARE: RemoteSettings = { enabled: false, host: '0.0.0.0', port: 47630, tls: null }

/**
 * Where another device opens the kernel served as `settings` say, under `base` as every listener serves it: for
 * 0.0.0.0 or ::, each address of this machine.
 */
function urls({ enabled, host, port, tls }: RemoteSettings, base: string): string[] {
  if (!enabled) return []
  const hosts =
    host === '0.0.0.0' || host === '::'
      ? Object.values(networkInterfaces())
          .flat()
          .filter((a): a is NetworkInterfaceInfo => !!a && !a.internal && (host === '::' || a.family === 'IPv4'))
          .map((a) => a.address)
          // A link-local IPv6 address needs its interface named, which a browser's address bar does not take.
          .filter((address) => !address.toLowerCase().startsWith('fe80:'))
      : [host]
  return hosts.map((h) => `${tls ? 'https' : 'http'}://${h.includes(':') ? `[${h}]` : h}:${port}${base}`)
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
    if (parsed.data.enabled) await this.#open(parsed.data)
  }

  /** The settings as served: `enabled` only while the listener is open, so one that failed to open shows as off. */
  get(): RemoteState {
    const served = { ...this.#settings, enabled: this.#listener !== null }
    return { ...served, urls: urls(served, this.#base) }
  }

  /**
   * Changes what `change` gives, and opens, moves or closes the listener to match; the file is saved once it does.
   * A listener that failed to open is tried again, even when nothing changed.
   */
  set(change: Partial<RemoteSettings>): Promise<RemoteState> {
    const run = async () => {
      const previous = this.#settings
      const next = { ...previous, ...change }
      const open = this.#listener !== null
      const moved = next.host !== previous.host || next.port !== previous.port
      const secured = next.tls?.cert !== previous.tls?.cert || next.tls?.key !== previous.tls?.key
      if (moved || secured || next.enabled !== open) {
        await this.close()
        try {
          if (next.enabled) await this.#open(next)
        } catch (error) {
          // The old address is served again, so what is served stays what the file says.
          if (open) await this.#open(previous)
          if (error instanceof KernelError) throw error
          const why = error instanceof Error ? error.message : String(error)
          throw new KernelError('refused', `无法在 ${next.host}:${next.port} 上提供访问：${why}`)
        }
      }
      this.#settings = next
      await writeAtomic(this.#file, JSON.stringify(next, null, 2), 0o600)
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

  async #open({ host, port, tls }: RemoteSettings): Promise<void> {
    if (!this.#listen) throw new KernelError('unavailable', '当前版本不能对网络提供访问')
    this.#listener = await this.#listen(host, port, tls)
  }
}
