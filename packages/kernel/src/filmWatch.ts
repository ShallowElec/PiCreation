/**
 * Up to which revision a cut is what somebody saw. Every picture that finishes raises the project's revision, so that alone
 * cannot say whether the cut a tool was asked to work on is still the one it was asked about.
 */
import { equal, type Broadcast, type CommandBus, type ProjectDocument } from '@picreation/core'
import { filmPlace } from './shared/film'
import { NOTHING_OFFERED } from './shared/image'
import { shotShows, videoSeconds } from './shared/shots'
import type { Cut } from './shared/timeline'

interface Watch {
  /** What came before this is not known. */
  since: number
  /** When a record of the film was written last. */
  film: number
  /** When a shot came to show something else, or for another time. */
  shots: Map<string, number>
}

const watches = new WeakMap<CommandBus, Watch>()

function shotsIn({ changes }: Broadcast, before: ProjectDocument, now: ProjectDocument): Set<string> {
  const cards = changes.flatMap(({ table, id, before: was, after: is }) => {
    if (table === 'nodes') return [was, is]
    // A shot plays the picture its card starts from until the video is there.
    const ends = [before.edges[id]?.to.node, now.edges[id]?.to.node]
    return ends.flatMap((node) => (node === undefined ? [] : [before.nodes[node], now.nodes[node]]))
  })
  return new Set(
    cards.flatMap((card) => (card && 'params' in card && typeof card.params['shotId'] === 'string' ? card.params['shotId'] : [])),
  )
}

/** Follows the film on `bus` from now on. The host does so before anybody can have seen the project. */
export function watchFilm(bus: CommandBus): Watch {
  const known = watches.get(bus)
  if (known) return known
  const watch: Watch = { since: bus.rev, film: bus.rev, shots: new Map() }
  watches.set(bus, watch)
  let before = bus.document
  bus.subscribe((broadcast) => {
    // A listener may have written again by now: counted as later than it was, a change is never missed.
    const { document: now, rev } = bus
    if (broadcast.changes.some(({ table, id }) => table === 'nodes' && filmPlace(id))) watch.film = rev
    for (const shot of shotsIn(broadcast, before, now)) {
      const plays = (doc: ProjectDocument) => [shotShows(doc, shot), videoSeconds(doc, shot, NOTHING_OFFERED)]
      if (!equal(plays(before), plays(now))) watch.shots.set(shot, rev)
    }
    before = now
  })
  return watch
}

/** Whether `cut`, as it is seen now, and the film around it are what they were at revision `rev`. */
export function seenSince(bus: CommandBus, rev: number, cut: Cut): boolean {
  if (rev === bus.rev) return true
  const { since, film, shots } = watchFilm(bus)
  return (
    rev <= bus.rev &&
    rev >= since &&
    rev >= film &&
    cut.clips.every(({ shotId }) => shotId === undefined || rev >= (shots.get(shotId) ?? 0))
  )
}
