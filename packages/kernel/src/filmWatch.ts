/**
 * Up to which revision a cut is the one somebody saw. Every picture that finishes raises the project's revision, so that alone
 * cannot say whether the cut a tool was asked to work on is still the one it was asked about. A shot that shows another
 * picture leaves it that one (`shared/takes.ts`), unless its clips may come to last another time.
 */
import { equal, type Broadcast, type CommandBus, type ProjectDocument } from '@picreation/core'
import { filmPlace } from './shared/film'
import { framesOf, unedited } from './shared/followCut'
import { NOTHING_OFFERED } from './shared/image'
import { shotAt } from './shared/shotPlaces'
import { shotShows } from './shared/shots'
import { otherLength, unshown } from './shared/takes'
import type { Cut } from './shared/timeline'

interface Watch {
  /** What came before this is not known. */
  since: number
  /** When a record of the film was written last, but for which card shows a shot. */
  film: number
  /** When a shot came to show something else. */
  shows: Map<string, number>
  /** When a shot came to be in a cut that follows the storyboard for another time. */
  boards: Map<string, number>
  /** When a shot came to show something that lasts another time than what it showed. */
  lengths: Map<string, number>
}

const watches = new WeakMap<CommandBus, Watch>()

/** The shot whose record `id` is, where all that differs in it between `then` and `now` is the card that shows it. */
export function shownAnew(id: string, then: ProjectDocument, now: ProjectDocument): string | undefined {
  const place = filmPlace(id)
  const [was, is] = [then, now].map(({ nodes }) => unshown({ ...nodes[id]?.params }))
  return place?.type === 'shot' && equal(was, is) ? place.item : undefined
}

function shotsIn({ changes }: Broadcast, before: ProjectDocument, now: ProjectDocument): Set<string> {
  const chosen = changes.flatMap(({ id }) => shownAnew(id, before, now) ?? [])
  const cards = changes.flatMap(({ table, id, before: was, after: is }) => {
    if (table === 'nodes') return [was, is]
    // A shot plays the picture its card starts from until the video is there.
    const ends = [before.edges[id]?.to.node, now.edges[id]?.to.node]
    return ends.flatMap((node) => (node === undefined ? [] : [before.nodes[node], now.nodes[node]]))
  })
  const ofCards = cards.flatMap((card) =>
    card && 'params' in card && typeof card.params['shotId'] === 'string' ? card.params['shotId'] : [],
  )
  return new Set([...chosen, ...ofCards])
}

/** For how many frames each cut takes `shot` that nobody has edited. */
function framesOn(doc: ProjectDocument, shot: string): (number | undefined)[] | undefined {
  const at = shotAt(doc.nodes, shot)
  return at?.episode.cuts.map((cut) => (unedited(cut) ? framesOf(doc, at.shot, NOTHING_OFFERED, cut.fps) : undefined))
}

/** Follows the film on `bus` from now on. The host does so before anybody can have seen the project. */
export function watchFilm(bus: CommandBus): Watch {
  const known = watches.get(bus)
  if (known) return known
  const watch: Watch = { since: bus.rev, film: bus.rev, shows: new Map(), boards: new Map(), lengths: new Map() }
  watches.set(bus, watch)
  let before = bus.document
  bus.subscribe((broadcast) => {
    // A listener may have written again by now: counted as later than it was, a change is never missed.
    const { document: now, rev } = bus
    const films = broadcast.changes.filter(({ table, id }) => table === 'nodes' && filmPlace(id))
    if (films.some(({ id }) => shownAnew(id, before, now) === undefined)) watch.film = rev
    for (const shot of shotsIn(broadcast, before, now)) {
      const [was, is] = [shotShows(before, shot)?.source, shotShows(now, shot)?.source]
      if (!equal(was, is)) watch.shows.set(shot, rev)
      if (otherLength(was, is)) watch.lengths.set(shot, rev)
      if (!equal(framesOn(before, shot), framesOn(now, shot))) watch.boards.set(shot, rev)
    }
    before = now
  })
  return watch
}

/** Whether no record of the film was written since revision `rev`. */
export function filmSince(bus: CommandBus, rev: number): boolean {
  const { since, film } = watchFilm(bus)
  return rev <= bus.rev && rev >= since && rev >= film
}

/** Whether `cut`, as it is seen now, and the film around it are what they were at revision `rev`, but for the pictures of its shots. */
export function seenSince(bus: CommandBus, rev: number, cut: Cut): boolean {
  if (rev === bus.rev) return true
  const { boards, lengths } = watchFilm(bus)
  const last = (shot: string) => Math.max(lengths.get(shot) ?? 0, (cut.follows && boards.get(shot)) || 0)
  return filmSince(bus, rev) && cut.clips.every(({ shotId }) => shotId === undefined || rev >= last(shotId))
}

/** Whether `shot` shows what it did at revision `rev`, for what was pointed at in its picture. */
export const showsSince = (bus: CommandBus, rev: number, shot: string): boolean => rev >= (watchFilm(bus).shows.get(shot) ?? 0)
