/**
 * What an edit of a shot makes of its whole episode: the storyboard, what its shots are bound to and the cuts, which belong
 * together. The page saves it as one edit of the film (`film.save`), and a command makes the same of the document.
 */
import { CommandError, type ProjectDocument } from '@picreation/core'
import { changedLock, lockText, withFrames, withJoined } from './editCut'
import type { Episode, JoinedShot } from './film'
import { clipsInCut, followCut, framesOf, moveShot, storedCut, unedited } from './followCut'
import { NOTHING_OFFERED } from './image'
import { canMergeShots, mergeShots } from './joinShots'
import { lengthText, withLength } from './shotLength'
import { reviewsJoined } from './reviews'
import { allCardsOf, cardsOf, shotShows } from './shots'
import type { StoryShot } from './story'
import type { Cut, StoredCut } from './timeline'

function placeOf({ story }: Episode, id: string): { index: number; shot: StoryShot } {
  const index = story.shots.findIndex((shot) => shot.id === id)
  if (index < 0) throw new CommandError('找不到这个镜头')
  return { index, shot: story.shots[index]! }
}

/** `stored`, a cut of `episode`, after `change`: refused, with the cut's name, when that touches a track somebody has locked. */
function changedCut(doc: ProjectDocument, episode: Episode, stored: StoredCut, change: (cut: Cut) => Cut): StoredCut {
  const cut = followCut(doc, episode, stored, NOTHING_OFFERED)
  const next = change(cut)
  if (next === cut) return stored
  const locked = changedLock(cut, next)
  if (locked) throw new CommandError(`剪辑「${cut.name}」的${lockText(locked)}`)
  return storedCut(next)
}

/** The cuts of `episode` after `change`, which takes its shots `gone` out. One nobody has edited is without them by itself. */
export const cutsWithout = (doc: ProjectDocument, episode: Episode, gone: ReadonlySet<string>, change: (cut: Cut) => Cut): StoredCut[] =>
  episode.cuts.map((stored) => {
    if (unedited(stored)) return stored
    return changedCut(doc, episode, stored, (cut) => {
      const { board, ...next } = change(cut)
      return { ...next, ...(board && { board: board.filter(({ id }) => !gone.has(id)) }) }
    })
  })

/** `episode` with shot `id` after the shot `after`, or first. */
export function withShotMoved(doc: ProjectDocument, episode: Episode, id: string, after: string | null): Episode {
  const { story } = episode
  const { shot } = placeOf(episode, id)
  const others = story.shots.filter((other) => other.id !== id)
  const before = others.findIndex((other) => other.id === after)
  if (after !== null && before < 0) throw new CommandError('找不到这个镜头')
  const shots = others.toSpliced(before + 1, 0, shot)
  const [was, order] = [story.shots, shots].map((list) => list.map((other) => other.id)) as [string[], string[]]
  const [first, ...more] = episode.cuts as [StoredCut, ...StoredCut[]]
  const cut = followCut(doc, episode, first, NOTHING_OFFERED)
  const moved = unedited(first) ? cut : moveShot(cut, id, was, order)
  // Of a cut with a locked track the order is settled, whatever becomes of the storyboard's.
  const moves = moved !== cut && !changedLock(cut, moved)
  return { ...episode, story: { ...story, shots }, cuts: [moves ? storedCut(moved) : first, ...more] }
}

/** `episode` with shot `id` as long as somebody says, in the storyboard and in the first cut, or, with null, as it is by itself. */
export function withShotLength(doc: ProjectDocument, episode: Episode, id: string, seconds: number | null): Episode {
  const { story } = episode
  const [clip, ...more] = clipsInCut(doc, id) ?? []
  if (more.length) throw new CommandError(`这个镜头在剪辑中有 ${more.length + 1} 个片段，请在剪辑中调整时长`)
  const shot = withLength(placeOf(episode, id).shot, seconds === null ? '' : lengthText(seconds))
  const next = { ...episode, story: { ...story, shots: story.shots.map((one) => (one.id === id ? shot : one)) } }
  if (!clip) return next
  const [first, ...others] = episode.cuts as [StoredCut, ...StoredCut[]]
  const frames = framesOf(doc, shot, NOTHING_OFFERED, first.fps)
  return { ...next, cuts: [changedCut(doc, next, first, (cut) => withFrames(cut, clip.id, frames)), ...others] }
}

/**
 * `episode` with the shot after `id` in one with it: with its words, what it is bound to and what is heard over it. The film goes
 * on showing what `id` showed, and has no clip of the other any more, unless that is the only one of the two it has. `joined`
 * has the other's cards go along.
 */
export function withNextJoined(doc: ProjectDocument, episode: Episode, id: string): { episode: Episode; joined: JoinedShot[] } {
  const { story } = episode
  const { index, shot: first } = placeOf(episode, id)
  const next = story.shots[index + 1]
  if (!next) throw new CommandError('没有下一镜可合并')
  const check = canMergeShots(first, next)
  if (!check.ok) throw new CommandError(check.reason)
  const recordOf = (shot: StoryShot) => episode.shots.find((record) => record.id === shot.id)
  const shows = (shot: StoryShot) => {
    const card = recordOf(shot)?.card
    return cardsOf(doc.nodes, shot.id).some((one) => one.id === card) ? card : shotShows(doc, shot.id)?.card
  }
  // The card that shows the first shot, or is to, is named: by themselves both would be shown by a video of the other's.
  const card = allCardsOf(doc.nodes, new Set([next.id])).length ? (shows(first) ?? shows(next)) : recordOf(first)?.card
  const bound = [first, next].flatMap((shot) => recordOf(shot)?.references ?? [])
  const references = bound.filter(({ entityId }, i) => bound.findIndex((other) => other.entityId === entityId) === i)
  const records = episode.shots.filter((record) => record.id !== first.id && record.id !== next.id)
  const shown = shotShows(doc, next.id)?.card
  const joined = [
    { shot: next.id, ...(shown !== undefined && { card: shown }) },
    ...[next, first].flatMap((shot) => recordOf(shot)?.joined ?? []),
  ]
  // What a person said of either holds for both; what only their words name goes on following those.
  const had = [first, next].map(recordOf)
  const said = had.some((record) => record?.chosen)
  const named = references.length > 0 && had.every((record) => record?.chosen === false || !record?.references.length)
  records.push({ id: first.id, references, ...((said || named) && { chosen: said }), ...(card !== undefined && { card }), joined })
  const shots = story.shots.flatMap((one) => (one === next ? [] : one === first ? mergeShots(first, next) : one))
  const cuts = cutsWithout(doc, episode, new Set([next.id]), (cut) => withJoined(cut, first.id, next.id))
  const reviews = reviewsJoined(doc, episode, first.id, next.id)
  return { episode: { ...episode, story: { ...story, shots }, shots: records, cuts, reviews }, joined: [{ shot: next.id, to: first.id }] }
}
