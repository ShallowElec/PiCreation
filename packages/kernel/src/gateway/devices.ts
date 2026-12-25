/**
 * The devices signed in to a server, in `<root>/devices.json`: each a browser, a desktop app or a browser extension of
 * one account, holding a token `pd_<id>_<secret>`. As with the kernel's tokens (`auth.ts`), the id finds the entry and
 * only the sha256 of the 32-byte secret is kept, so the file signs no one in.
 *
 * A device not seen for 400 days has lapsed, as long as a browser keeps the cookie, and is refused; seeing it again
 * within that time keeps it. An account has at most 20 devices that have not lapsed.
 *
 * The devices signed out are kept as long in `<root>/signed-out.json`, so a token of one is still known whose it was,
 * and its person can be told why it signs in no more. A file of its own, so a gateway of a version before it never
 * reads them as devices. An account's latest 100 are kept, which bounds what a person signing devices in and out again
 * and again adds to the file, read whole at each start and written whole at each sign-out.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { DeviceKind } from '../shared/gateway'
import { KernelError } from '../shared/rpc'
import { listWriter, readList } from './store'

export interface Device {
  id: string
  account: string
  name: string
  kind: DeviceKind
  /**
   * A desktop app that may do what only its main process does, after the system's dialog (`Caller.shell`): it joined with an
   * invite made at the command line or by a desktop app that has the mark, or such an app let it in after that dialog.
   * Code of a plugin in a page can invite and let in as well, and any program may be what joins, so one that came in from
   * a page has none and counts as a browser, as does one from before there was the mark.
   */
  shell?: true
  /** The sha256 of the token's secret, in hex. */
  hash: string
  createdAt: number
  lastSeen: number
  /** The address it was last seen from, as of `lastSeen`. */
  lastAddress: string
}

export const LAPSE_MS = 400 * 24 * 60 * 60 * 1000
export const DEVICE_LIMIT = 20
/** How many devices signed out are kept for an account, the latest: an older one's token is told its device was removed. */
export const SIGNED_OUT_LIMIT = 5 * DEVICE_LIMIT
/** How often a device's last sight is written down at most: a page makes many requests a second. */
const TOUCH_MS = 60_000

/** A device signed out, at `at`, kept only to know whose its token was. */
interface SignedOut {
  id: string
  account: string
  hash: string
  at: number
}

const TOKEN = /^pd_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/
const sha256 = (text: string) => createHash('sha256').update(text).digest()

/** The entry for `token` among `entries`, when its secret is the one that entry was given. */
function holding<T extends { hash: string }>(entries: ReadonlyMap<string, T>, token: string): T | undefined {
  const [, id, secret] = TOKEN.exec(token) ?? []
  const entry = id === undefined ? undefined : entries.get(id)
  return entry && secret !== undefined && timingSafeEqual(sha256(secret), Buffer.from(entry.hash, 'hex')) ? entry : undefined
}

export class Devices {
  readonly #file: string
  readonly #warn: (message: string) => void
  readonly #devices = new Map<string, Device>()
  readonly #signedOut = new Map<string, SignedOut>()
  readonly #revoked = new Set<(id: string, account: string) => void>()
  readonly #added = new Set<(device: Device) => void>()
  readonly #save: () => Promise<void>
  /** Settles when it is written that a device was seen, for which nobody waits but `close`. */
  #noted = Promise.resolve()
  readonly #signedOutFile: string
  readonly #saveSignedOut: () => Promise<void>

  /** `warn` hears a failed write of when a device was last seen, which costs nothing else. */
  constructor(file: string, warn: (message: string) => void) {
    this.#file = file
    this.#warn = warn
    this.#save = listWriter(file, 'devices', () => [...this.#devices.values()])
    this.#signedOutFile = join(dirname(file), 'signed-out.json')
    this.#saveSignedOut = listWriter(this.#signedOutFile, 'signedOut', () => [...this.#signedOut.values()])
  }

  async load(): Promise<void> {
    for (const device of await readList<Device>(this.#file, 'devices')) this.#devices.set(device.id, device)
    const now = Date.now()
    for (const gone of await readList<SignedOut>(this.#signedOutFile, 'signedOut'))
      if (now - gone.at < LAPSE_MS) this.#signedOut.set(gone.id, gone)
  }

  /**
   * Signs in a device of `account`, seen from `address`; the token is in this answer only. Refused when the account
   * has `DEVICE_LIMIT` devices already, checked before anything is written. `shell` marks it, if it is a desktop app.
   */
  async add(
    account: string,
    name: string,
    kind: DeviceKind,
    address: string,
    { shell = false }: { shell?: boolean } = {},
  ): Promise<{ device: Device; token: string }> {
    if (this.of(account).length >= DEVICE_LIMIT) throw new KernelError('refused', `设备已达 ${DEVICE_LIMIT} 台：先移除一台`)
    const now = Date.now()
    const id = randomBytes(8).toString('hex')
    const secret = randomBytes(32).toString('base64url')
    const device: Device = {
      id,
      account,
      name,
      kind,
      ...(shell && kind === 'desktop' ? { shell } : {}),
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
    const device = holding(this.#devices, token)
    if (!device) return null
    const now = Date.now()
    if (now - device.lastSeen >= LAPSE_MS) return null
    if (now - device.lastSeen >= TOUCH_MS) {
      device.lastSeen = now
      device.lastAddress = address
      this.#noted = this.#save().catch((error: unknown) =>
        this.#warn(`could not note when device ${device.id} was last seen: ${String(error)}`),
      )
    }
    return device
  }

  /** Settles once nothing more is written to the file of devices. */
  close(): Promise<void> {
    return this.#noted
  }

  /**
   * The account whose device held `token`: one signed in, lapsed or not, or one signed out within `LAPSE_MS`. None for
   * a token the server never gave, or has forgotten.
   */
  whose(token: string): string | undefined {
    return (holding(this.#devices, token) ?? holding(this.#signedOut, token))?.account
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

  /**
   * Signs a device out; whoever listens with `onRevoke` hears it at once, before it is saved. Its token is kept to tell
   * why, unless `unclaimed`: one that never left the server, as a pairing's device no one claimed, which no one holds.
   */
  async revoke(id: string, { unclaimed = false }: { unclaimed?: boolean } = {}): Promise<void> {
    const device = this.#devices.get(id)
    if (!device) throw new KernelError('not-found', '没有这台设备')
    this.#devices.delete(id)
    if (!unclaimed) {
      const now = Date.now()
      for (const [gone, { at }] of this.#signedOut) if (now - at >= LAPSE_MS) this.#signedOut.delete(gone)
      this.#signedOut.set(id, { id, account: device.account, hash: device.hash, at: now })
      // Kept in the order signed out, so the account's first are its oldest.
      const kept = [...this.#signedOut.values()].filter((gone) => gone.account === device.account)
      for (const gone of kept.slice(0, -SIGNED_OUT_LIMIT)) this.#signedOut.delete(gone.id)
    }
    for (const listener of this.#revoked) listener(id, device.account)
    await this.#save()
    // Signed out all the same if this fails: the person is then told only that the device was removed.
    if (!unclaimed)
      await this.#saveSignedOut().catch((error: unknown) => this.#warn(`could not keep that device ${id} was signed out: ${String(error)}`))
  }

  /** Hears each device signed out, with its account: by the person, or as a pairing given up drops it. */
  onRevoke(listener: (id: string, account: string) => void): () => void {
    this.#revoked.add(listener)
    return () => this.#revoked.delete(listener)
  }
}
