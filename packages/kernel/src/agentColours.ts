/** Which colour each agent is told apart by in an open project, on every page and in 活动: the same one for as long as it is open, unless one at work has it by the time the agent comes back. */
import type { Actor } from '@picreation/core'
import { COLOURS } from './shared/live'

/** Who an agent is, whatever it does: the built-in one is the same in all its turns. */
const whoOf = ({ actor, account = '' }: { actor: Actor; account?: string | undefined }): string =>
  actor.startsWith('agent:') ? `agent:${account}` : actor

export class AgentColours {
  readonly #had = new Map<string, number>()

  /** The colour of `agent`, which none of `others`, those at work now, has while there are any left. */
  of(agent: { actor: Actor; account?: string | undefined }, others: readonly number[] = []): number {
    const who = whoOf(agent)
    const had = this.#had.get(who)
    if (had !== undefined && !others.includes(had)) return had
    const all = Array.from({ length: COLOURS }, (_, colour) => colour)
    const by = (counted: readonly number[]) => (a: number, b: number) =>
      counted.filter((c) => c === a).length - counted.filter((c) => c === b).length
    const given = [...this.#had.values()]
    const [colour = 0] = all.sort((a, b) => by(others)(a, b) || by(given)(a, b) || a - b)
    // Two turns of the built-in one at once are told apart, and it keeps its own.
    if (had === undefined || !who.startsWith('agent:')) this.#had.set(who, colour)
    return colour
  }
}
