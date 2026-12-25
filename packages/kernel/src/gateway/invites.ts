/**
 * Invites to sign in to a server as an account, in `<root>/invites.json`. An invite is a link, `/i/<id>` with 128
 * random bits, and a six-digit code given beside it; it works once, within 24 hours. The file keeps the sha256 of the
 * id and of the code salted with the id, so it opens nothing, and the code cannot be found from it by trying the
 * million there are without the link.
 *
 * Guessing is bounded twice: five wrong codes void an invite, and 30 wrong codes against invites that exist, within ten
 * minutes, stop every redemption until those ten minutes are over. An id that is no invite counts toward neither, as
 * nobody guesses 128 bits; counting it would let anyone stop the server's invites with made-up links.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { listWriter, readList } from './store'

interface Invite {
  idHash: string
  account: string
  /** Made at the command line or by the desktop app after the system's dialog, where no plugin's code runs (`Device.shell`). */
  shell?: true
  codeHash: string
  expiresAt: number
  wrong: number
}

export const INVITE_MS = 24 * 60 * 60 * 1000
const INVITE_TRIES = 5
const SERVER_TRIES = 30
export const SERVER_WINDOW_MS = 10 * 60 * 1000

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const codeHash = (id: string, code: string) => hash(`${id}:${code}`)

/** Why a redemption was refused: no such invite, a wrong code, the wrong code that voided it, or too many wrong ones on the server. */
export type Refusal = 'unknown' | 'wrong' | 'voided' | 'busy'

export class Invites {
  readonly #file: string
  /** By the hash of their id. */
  readonly #invites = new Map<string, Invite>()
  readonly #save: () => Promise<void>
  /** Wrong codes in the current ten minutes, which start with the first of them. */
  #window = { since: 0, wrong: 0 }
  /** Redemptions run one at a time, so two with one code cannot both be let in. */
  #queue: Promise<unknown> = Promise.resolve()
  /** The invite a redemption has taken out while it issues; `voidFor`, which waits for no redemption, clears it. */
  #issuing: Invite | null = null

  constructor(file: string) {
    this.#file = file
    this.#save = listWriter(file, 'invites', () => [...this.#invites.values()])
  }

  async load(): Promise<void> {
    for (const invite of await readList<Invite>(this.#file, 'invites')) this.#invites.set(invite.idHash, invite)
  }

  /** Makes an invite to sign in as `account`, by whom `shell` says; its id and code are in this answer only. */
  async create(account: string, { shell = false }: { shell?: boolean } = {}): Promise<{ id: string; code: string; expiresAt: number }> {
    const id = randomBytes(16).toString('hex')
    const code = String(randomInt(1_000_000)).padStart(6, '0')
    const expiresAt = Date.now() + INVITE_MS
    this.#invites.set(hash(id), {
      ...{ idHash: hash(id), account, codeHash: codeHash(id, code), expiresAt, wrong: 0 },
      ...(shell ? { shell } : {}),
    })
    await this.#save()
    return { id, code, expiresAt }
  }

  /** Voids every invite of `account`. */
  async voidFor(account: string): Promise<void> {
    for (const [key, invite] of this.#invites) if (invite.account === account) this.#invites.delete(key)
    if (this.#issuing?.account === account) this.#issuing = null
    await this.#save()
  }

  /** When the invite of `account` that lapses last does, while one works. */
  expiryOf(account: string): number | undefined {
    const now = Date.now()
    const live = [...this.#invites.values()].filter((i) => i.account === account && now < i.expiresAt)
    return live.length ? Math.max(...live.map((i) => i.expiresAt)) : undefined
  }

  /** The invite with link id `id`, while it works. */
  find(id: string): { account: string; expiresAt: number } | null {
    const invite = this.#live(id)
    return invite ? { account: invite.account, expiresAt: invite.expiresAt } : null
  }

  /**
   * Redeems invite `id` with `code`: the invite stops working before `issue` signs its account in, told who
   * `made` it, and works again if `issue` throws (a device too many), unless `voidFor` voided it meanwhile.
   */
  redeem<T>(
    id: string,
    code: string,
    issue: (account: string, made: { shell: boolean }) => Promise<T>,
  ): Promise<{ issued: T } | { refused: Refusal }> {
    const turn = this.#queue.then(() => this.#redeem(id, code, issue))
    this.#queue = turn.catch(() => undefined)
    return turn
  }

  async #redeem<T>(
    id: string,
    code: string,
    issue: (account: string, made: { shell: boolean }) => Promise<T>,
  ): Promise<{ issued: T } | { refused: Refusal }> {
    const invite = this.#live(id)
    if (!invite) return { refused: 'unknown' }
    const now = Date.now()
    const current = now - this.#window.since < SERVER_WINDOW_MS
    if (current && this.#window.wrong >= SERVER_TRIES) return { refused: 'busy' }
    if (!timingSafeEqual(Buffer.from(codeHash(id, code), 'hex'), Buffer.from(invite.codeHash, 'hex'))) {
      if (!current) this.#window = { since: now, wrong: 0 }
      this.#window.wrong++
      const voided = ++invite.wrong >= INVITE_TRIES
      if (voided) this.#invites.delete(invite.idHash)
      await this.#save()
      return { refused: voided ? 'voided' : 'wrong' }
    }
    // Used up before it issues, so whoever hears of the device it makes sees its person invited no longer; put back if
    // it issues none and was not voided meanwhile.
    this.#invites.delete(invite.idHash)
    this.#issuing = invite
    let issued: T
    try {
      issued = await issue(invite.account, { shell: invite.shell === true })
    } catch (error) {
      if (this.#issuing === invite) this.#invites.set(invite.idHash, invite)
      throw error
    } finally {
      this.#issuing = null
    }
    await this.#save()
    return { issued }
  }

  #live(id: string): Invite | null {
    const invite = this.#invites.get(hash(id))
    if (!invite) return null
    if (Date.now() < invite.expiresAt) return invite
    this.#invites.delete(invite.idHash)
    return null
  }
}
