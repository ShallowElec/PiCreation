/**
 * A person's new device joining their account: a signed-in device makes a six-digit code (`start`), the new one types
 * it with its name (`join`) and waits, and a signed-in device of the account, told `join`, lets it in (`approve`) or
 * turns it away (`reject`). Only then is the device made; the waiting device takes its token with the 32-byte secret
 * its join gave it alone (`claim`), so the code, seen over a shoulder, signs no one in.
 *
 * Codes live 5 minutes, at most 3 for an account at once, in memory only: a restart voids them. A wrong code tells
 * nothing of which code was aimed at, so it counts against every code waiting, and five wrong void a code; 30 wrong
 * codes on the server within ten minutes of the first stop every join until those ten minutes are over. An approved
 * device not claimed within 5 minutes is signed out again, as no one holds its token.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import type { DeviceKind, GatewayEvents, JoinInfo } from '../shared/gateway'
import { KernelError } from '../shared/rpc'
import type { Devices } from './devices'
import { SERVER_WINDOW_MS } from './invites'

const CODE_MS = 5 * 60_000
const CODES_PER_ACCOUNT = 3
const CODE_TRIES = 5
const SERVER_TRIES = 30

interface Code {
  account: string
  expiresAt: number
  wrong: number
}

interface Join extends JoinInfo {
  account: string
  secretHash: Buffer
  /** Until when it waits for approval, or once approved, to be claimed. */
  expiresAt: number
  state: 'waiting' | 'approved' | 'rejected'
  /** While its device is being made: a second approval waits for none, a rejection still wins. */
  approving: boolean
  /** Once approved: the device made and its token, until claimed. */
  device?: { id: string; token: string }
  /** Those waiting for it to be approved or rejected. */
  settled: Set<() => void>
}

/** What a waiting device learns of its join. */
export type Claim =
  { state: 'waiting'; name: string } | { state: 'approved'; token: string; account: string } | { state: 'rejected' | 'gone' }

const sha256 = (text: string) => createHash('sha256').update(text).digest()
const shown = ({ id, name, kind, address, at, expiresAt }: Join): JoinInfo => ({ id, name, kind, address, at, expiresAt })

/** What the account a join is for is told of it: that it asks, and that it ended. */
export type JoinNews = <C extends 'join' | 'joinEnded'>(account: string, channel: C, payload: GatewayEvents[C]) => void

export class Pairing {
  readonly #devices: Devices
  readonly #told: JoinNews
  readonly #log: (line: string) => void
  /** By code. */
  readonly #codes = new Map<string, Code>()
  readonly #joins = new Map<string, Join>()
  #window = { since: 0, wrong: 0 }

  /** `told` hears each device asking to join an account, and each such join ending. */
  constructor(devices: Devices, told: JoinNews, log: (line: string) => void) {
    this.#devices = devices
    this.#told = told
    this.#log = log
  }

  /** A new code for a device of `account` to join with. */
  start(account: string): { code: string; expiresAt: number } {
    this.sweep()
    if ([...this.#codes.values()].filter((c) => c.account === account).length >= CODES_PER_ACCOUNT)
      throw new KernelError('refused', `已有 ${CODES_PER_ACCOUNT} 个配对码待使用：先用掉或等它们失效`)
    let code: string
    do code = String(randomInt(1_000_000)).padStart(6, '0')
    while (this.#codes.has(code))
    const expiresAt = Date.now() + CODE_MS
    this.#codes.set(code, { account, expiresAt, wrong: 0 })
    return { code, expiresAt }
  }

  /**
   * Asks to join the account `code` is for, as a device `name` of `kind` at `address`; answers the join and the secret
   * it is claimed with, or why not: a wrong code, or too many on the server.
   */
  join(code: string, name: string, kind: DeviceKind, address: string): { id: string; secret: string } | { refused: 'wrong' | 'busy' } {
    this.sweep()
    const now = Date.now()
    const current = now - this.#window.since < SERVER_WINDOW_MS
    if (current && this.#window.wrong >= SERVER_TRIES) return { refused: 'busy' }
    const found = this.#codes.get(code)
    if (!found) {
      if (!current) this.#window = { since: now, wrong: 0 }
      this.#window.wrong++
      for (const [waiting, other] of this.#codes) if (++other.wrong >= CODE_TRIES) this.#codes.delete(waiting)
      return { refused: 'wrong' }
    }
    this.#codes.delete(code)
    const id = randomBytes(8).toString('hex')
    const secret = randomBytes(32).toString('base64url')
    const join: Join = {
      id,
      name,
      kind,
      address,
      at: now,
      account: found.account,
      secretHash: sha256(secret),
      expiresAt: now + CODE_MS,
      state: 'waiting',
      approving: false,
      settled: new Set(),
    }
    this.#joins.set(id, join)
    this.#log(`a ${kind} ${JSON.stringify(name)} at ${address} asks to join account ${found.account}`)
    this.#told(found.account, 'join', shown(join))
    return { id, secret }
  }

  /** The devices asking to join `account` now. */
  waiting(account: string): JoinInfo[] {
    this.sweep()
    return [...this.#joins.values()].filter((join) => join.account === account && join.state === 'waiting').map(shown)
  }

  /**
   * Lets the device asking as `id` into `account`, making it; its token waits for it to be claimed. `shell` says that a
   * desktop app asked the person in the system's dialog, by which one it lets in may do the same (`Device.shell`).
   */
  async approve(account: string, id: string, { shell = false }: { shell?: boolean } = {}): Promise<void> {
    const join = this.#waiting(account, id)
    if (join.approving) throw new KernelError('refused', '这台设备正在加入')
    join.approving = true
    let made: Awaited<ReturnType<Devices['add']>>
    try {
      made = await this.#devices.add(account, join.name, join.kind, join.address, { shell })
    } finally {
      join.approving = false
    }
    const { device, token } = made
    // A join dropped or turned away while its device was made has no one to take the token, or must not.
    if (this.#joins.get(id) !== join || join.state !== 'waiting') return this.#devices.revoke(device.id, { unclaimed: true })
    Object.assign(join, { state: 'approved', device: { id: device.id, token }, expiresAt: Date.now() + CODE_MS })
    this.#log(`approved the ${join.kind} ${JSON.stringify(join.name)} into account ${account}`)
    this.#settle(join)
  }

  /** Turns the device asking as `id` away. */
  reject(account: string, id: string): void {
    const join = this.#waiting(account, id)
    join.state = 'rejected'
    this.#settle(join)
  }

  /** Where join `id` is, to the one holding its `secret`; an approved one's token is handed over once. */
  claim(id: string, secret: string): Claim {
    this.sweep()
    const join = this.#joins.get(id)
    if (!join || !timingSafeEqual(sha256(secret), join.secretHash)) return { state: 'gone' }
    if (join.state === 'waiting') return { state: 'waiting', name: join.name }
    this.#joins.delete(id)
    if (join.state === 'rejected' || !join.device) return { state: 'rejected' }
    return { state: 'approved', token: join.device.token, account: join.account }
  }

  /** Gives join `id` up, to the one holding its `secret`; a device approved for it and not yet claimed is signed out. */
  cancel(id: string, secret: string): void {
    const join = this.#joins.get(id)
    if (join && timingSafeEqual(sha256(secret), join.secretHash)) this.#drop(join)
  }

  /** Waits until join `id` is approved, rejected or lapses, then claims it; `signal` gives it up, the join with it. */
  async settled(id: string, secret: string, signal: AbortSignal): Promise<Claim> {
    const join = this.#joins.get(id)
    if (join?.state === 'waiting') {
      const { promise, resolve } = Promise.withResolvers<void>()
      join.settled.add(resolve)
      const lapse = setTimeout(resolve, join.expiresAt - Date.now())
      signal.addEventListener('abort', () => resolve())
      await promise
      clearTimeout(lapse)
      join.settled.delete(resolve)
      if (signal.aborted) {
        this.#drop(join)
        return { state: 'gone' }
      }
    }
    return this.claim(id, secret)
  }

  /** Forgets lapsed codes and joins, signing out a device approved and never claimed. */
  sweep(): void {
    const now = Date.now()
    for (const [code, { expiresAt }] of this.#codes) if (now >= expiresAt) this.#codes.delete(code)
    for (const join of this.#joins.values()) if (now >= join.expiresAt) this.#drop(join)
  }

  #drop(join: Join): void {
    if (this.#joins.get(join.id) !== join) return
    this.#joins.delete(join.id)
    this.#settle(join)
    // Claiming it takes the join away first, so a device here was never handed over.
    if (join.device)
      this.#devices.revoke(join.device.id, { unclaimed: true }).catch((error: unknown) => {
        // Revoked meanwhile by the person, which is what was wanted.
        if (!(error instanceof KernelError)) this.#log(`could not sign out the unclaimed device ${join.device?.id}: ${String(error)}`)
      })
  }

  #waiting(account: string, id: string): Join {
    this.sweep()
    const join = this.#joins.get(id)
    if (!join || join.account !== account || join.state !== 'waiting') throw new KernelError('not-found', '这台设备已经不在等待加入')
    return join
  }

  #settle(join: Join): void {
    for (const done of join.settled) done()
    this.#told(join.account, 'joinEnded', join.id)
  }
}
