/**
 * Which commands an actor may run on its own, and the single-use grants that let it run the others. A grant stands for
 * a person's approval, so it is issued only after asking. The bus checks grants itself, so a call that skips the
 * kernel's asking (a direct RPC, a plugin writing through its API) is still refused at the one place every write passes.
 */
import { randomUUID } from 'node:crypto'
import type { Actor, CommandDef, Effect, Invocation } from '@picreation/core'

/** `allowed`: the actor runs commands of this effect without asking; `grant`: only with a grant for that command. */
type Tier = 'allowed' | 'grant'

/**
 * Only the people at pages and the app's own bookkeeping are trusted outright: what a person may do is their token's
 * scopes, which the kernel checks before a call gets here. Every other actor, including kinds of actor added later, may
 * read and edit, which undo takes back, but needs a grant to spend on a run or to delete.
 */
export function effectTier(actor: Actor, effect: Effect): Tier {
  if (actor === 'user' || actor.startsWith('user:') || actor === 'system') return 'allowed'
  return effect === 'read' || effect === 'edit' ? 'allowed' : 'grant'
}

interface Grant {
  actor: Actor
  command: string
  expires: number
}

/** Approvals for one command by one actor, each good for one use within its time to live. */
export class Grants {
  readonly #grants = new Map<string, Grant>()
  readonly #now: () => number

  constructor(now: () => number = Date.now) {
    this.#now = now
  }

  issue(actor: Actor, command: string, ttlMs = 60_000): string {
    // Grants are used at once, so the expired ones are dropped here rather than on a timer.
    for (const [id, grant] of this.#grants) if (grant.expires <= this.#now()) this.#grants.delete(id)
    const id = randomUUID()
    this.#grants.set(id, { actor, command, expires: this.#now() + ttlMs })
    return id
  }

  /** Uses up grant `id` if it was issued to `actor` for `command` and has not expired. */
  consume(id: string, actor: Actor, command: string): boolean {
    const grant = this.#grants.get(id)
    // A grant shown by another actor or for another command stays with the one it was issued to.
    if (!grant || grant.actor !== actor || grant.command !== command) return false
    this.#grants.delete(id)
    return grant.expires > this.#now()
  }
}

/**
 * The bus's `authorize`: refuses a command, an undo or a redo the actor may not do on its own unless it carries a grant
 * for it.
 */
export function authorizer(
  grants: Grants,
): (invocation: Pick<Invocation, 'actor' | 'grant'>, command: Pick<CommandDef, 'id' | 'title' | 'effect'>) => string | null {
  return ({ actor, grant }, { id, title, effect }) => {
    if (effectTier(actor, effect) === 'allowed') return null
    if (grant !== undefined && grants.consume(grant, actor, id)) return null
    return `「${title}」要先经过同意`
  }
}
