/**
 * The devices signed in to a server, in `<root>/devices.json`: each a browser, a desktop app or a browser extension of
 * one account, holding a token `pd_<id>_<secret>`. As with the kernel's tokens (`auth.ts`), the id finds the entry and
 * only the sha256 of the 32-byte secret is kept, so the file signs no one in.
 *
 * A device not seen for 400 days has lapsed, as long as a browser keeps the cookie, and is refused; seeing it again
 * within that time keeps it. An account has at most 20 devices that have not lapsed.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { DeviceKind } from '../shared/gateway'
import { KernelError } from '../shared/rpc'
import { listWriter, readList } from './store'

export interface Device {
  id: string
  account: string
  name: string
  kind: DeviceKind
  /** The sha256 of the token's secret, in hex. */
  hash: string
  createdAt: number
  lastSeen: number
  /** The address it was last seen from, as of `lastSeen`. */
  lastAddress: string
}

export const LAPSE_MS = 400 * 24 * 60 * 60 * 1000
export const DEVICE_LIMIT = 20
/** How often a device's last sight is written down at most: a page makes many requests a second. */
const TOUCH_MS = 60_000

const TOKEN = /^pd_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/
const sha256 = (text: string) => createHash('sha256').update(text).digest()

export class Devices {
  readonly #file: string
  readonly #warn: (message: string) => void
  readonly #devices = new Map<string, Device>()
  readonly #revoked = new Set<(id: string, account: string) => void>()
  readonly #added = new Set<(device: Device) => void>()
  readonly #save: () => Promise<void>

  /** `warn` hears a failed write of when a device was last seen, which costs nothing else. */
  constructor(file: string, warn: (message: string) => void) {
    this.#file = file
    this.#warn = warn
    this.#save = listWriter(file, 'devices', () => [...this.#devices.values()])
  }

  async load(): Promise<void> {
    for (const device of await readList<Device>(this.#file, 'devices')) this.#devices.set(device.id, device)
  }

  /**
   * Signs in a device of `account`, seen from `address`; the token is in this answer only. Refused when the account
   * has `DEVICE_LIMIT` devices already, checked before anything is written.
   */
  async add(account: string, name: string, kind: DeviceKind, address: string): Promise<{ device: Device; token: string }> {
    if (this.of(account).length >= DEVICE_LIMIT) throw new KernelError('refused', `设备已达 ${DEVICE_LIMIT} 台：先移除一台`)
    const now = Date.now()
    const id = randomBytes(8).toString('hex')
    const secret = randomBytes(32).toString('base64url')
    const device: Device = {
      id,
      account,
      name,
      kind,
      hash: sha256(secret).toString('hex'),
      createdAt: now,
      lastSeen: now,
      lastAddress: address,
    }
    this.#devices.set(id, device)
    await this.#save()
    for (const listener of this.#added) listener(device)
    return { device, token: `pd_${id}_${secret}` }
  }

  /** Hears each device signed in, once it is saved: by an invite or a pairing alike. */
  onAdd(listener: (device: Device) => void): () => void {
    this.#added.add(listener)
    return () => this.#added.delete(listener)
  }

  /** The device holding `token`, seen now from `address`; null for a token unknown, revoked or lapsed. */
  verify(token: string, address: string): Device | null {
    const [, id, secret] = TOKEN.exec(token) ?? []
    const device = id === undefined ? undefined : this.#devices.get(id)
    if (!device || secret === undefined || !timingSafeEqual(sha256(secret), Buffer.from(device.hash, 'hex'))) return null
    const now = Date.now()
    if (now - device.lastSeen >= LAPSE_MS) return null
    if (now - device.lastSeen >= TOUCH_MS) {
      device.lastSeen = now
      device.lastAddress = address
      this.#save().catch((error: unknown) => this.#warn(`could not note when device ${id} was last seen: ${String(error)}`))
    }
    return device
  }

  /** The device `id`, lapsed or not. */
  get(id: string): Device | undefined {
    return this.#devices.get(id)
  }

  /** The devices of `account` that have not lapsed, oldest first. */
  of(account: string): Device[] {
    const now = Date.now()
    return [...this.#devices.values()].filter((d) => d.account === account && now - d.lastSeen < LAPSE_MS)
  }

  /** Signs a device out; whoever listens with `onRevoke` hears it at once, before it is saved. */
  async revoke(id: string): Promise<void> {
    const device = this.#devices.get(id)
    if (!device) throw new KernelError('not-found', '没有这台设备')
    this.#devices.delete(id)
    for (const listener of this.#revoked) listener(id, device.account)
    await this.#save()
  }

  /** Hears each device signed out, with its account: by the person, or as a pairing given up drops it. */
  onRevoke(listener: (id: string, account: string) => void): () => void {
    this.#revoked.add(listener)
    return () => this.#revoked.delete(listener)
  }
}
