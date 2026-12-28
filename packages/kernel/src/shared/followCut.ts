/**
 * How a cut follows the storyboard. What it stores is what somebody changed in it: a clip of a shot plays what the shot
 * shows, unless a version is kept in it on purpose, and the first cut of an episode is the storyboard's shots one after
 * another until somebody edits it. `followCut` leads from what is stored to what is seen, `storedCut` back.
 */
import { equal, type ProjectDocument } from '@picreation/core'
import { changedLock, lockText, withoutShots } from './editCut'
import { FIRST_CUT, type Episode } from './film'
import { NOTHING_OFFERED, readImage, type Offering } from './image'
import { kindOf } from './media'
import { linesOf, shotLength, wordsIn } from './shotLength'
import { shotAt, shotNow } from './shotPlaces'
import { allCardsOf, cardShows, shotShows } from './shots'
import type { StoryShot } from './story'
import {
  boardClips,
  framesLeft,
  inPointIn,
  settled,
  trimsOf,
  type Cut,
  type FilmClip,
  type FilmSource,
  type StoredClip,
  type StoredCut,
} from './timeline'

/**
 * Whether nobody has edited `cut` yet: it holds nothing but the shots it took. Its name, its size and which tracks are heard
 * may be set all the same. Only the cut an episode starts with follows the storyboard; one saved beside it is a list of its own.
 */
export function unedited({
  id,
  edited,
  board = [],
  clips,
  overlays,
  adjustments,
  chapters,
  templateLinks,
  sounds,
  captions,
  locked,
}: StoredCut): boolean {
  if (id !== FIRST_CUT || edited || overlays?.length || adjustments?.length || sounds.length || captions.length || locked.length)
    return false
  // Frame markers and linked sequences belong to this edit. Casting and direction can precede the first shot.
  if (chapters?.length || templateLinks?.some((link) => link.part !== 'cast' && link.part !== 'subtitles')) return false
  return equal(clips, boardClips(board))
}

/** For how many frames `shot` is in a cut that takes it. As long as its video, it is not a frame longer that the file lacks. */
export function framesOf(doc: ProjectDocument, shot: StoryShot, offering: Offering, fps: number): number {
  const { seconds } = shotLength(doc, shot, offering)
  const frames = Math.round(seconds * fps)
  const source = shotShows(doc, shot.id)?.source
  const whole = source?.duration !== undefined && seconds <= source.duration
  return Math.max(1, whole ? Math.min(frames, framesLeft({ source, inFrame: 0 }, fps)) : frames)
}

type Shots = Pick<Episode, 'story' | 'shots'>

/** `clip` as one of the shot its own was joined to since, which goes on playing the card that showed that. */
function clipNow(doc: ProjectDocument, episode: Shots, clip: StoredClip, fps: number): StoredClip {
  if (clip.shotId === undefined || clip.protected) return clip
  const { id: shotId, card } = shotNow(episode, clip.shotId)
  if (shotId === clip.shotId) return clip
  const source = clip.source || card === undefined ? undefined : cardShows(doc.nodes, card)
  return { ...clip, shotId, ...(source && { source, inFrame: inPointIn(clip, source, fps) }) }
}

function clipOf(doc: ProjectDocument, stored: StoredClip, fps: number): FilmClip {
  const { name, source: kept, inFrame = 0, follows: _, ...clip } = stored
  if (clip.shotId === undefined || clip.protected)
    return { ...clip, name: name ?? kept?.name ?? '空镜头', ...(kept && { source: kept }), inFrame }
  const shot = shotAt(doc.nodes, clip.shotId)?.shot
  const source: FilmSource | undefined = kept ?? shotShows(doc, clip.shotId)?.source
  const plays = { ...clip, name: shot?.action || shot?.source || source?.name || '空镜头', ...(source && { source }) }
  return kept ? { ...plays, inFrame } : { ...plays, follows: true, inFrame: inPointIn(clip, source, fps) }
}

/** The clips of joined shots that were looked up, with what is stored of them: one that nobody touches is stored so again. */
const lookedUp = new WeakMap<FilmClip, StoredClip>()

/** What a stored cut came to last. A change of the document that is none of the cut then gives the same object. */
const last = new WeakMap<StoredCut, Cut>()

/** `stored`, a cut of `episode`, as it is seen, played, edited and exported: every clip with its name, its file and its in-point. */
export function followCut(doc: ProjectDocument, episode: Shots, stored: StoredCut, offering: Offering): Cut {
  const { fps } = stored
  const board = unedited(stored)
    ? episode.story.shots.map((shot) => ({ id: shot.id, frames: framesOf(doc, shot, offering, fps) }))
    : undefined
  const clips = (board ? boardClips(board) : stored.clips).map((clip) => {
    const now = clipNow(doc, episode, clip, fps)
    const seen = clipOf(doc, now, fps)
    if (now !== clip) lookedUp.set(seen, clip)
    return seen
  })
  const cut: Cut = { ...stored, ...(board && { follows: true, ...(board.length && { board }) }), clips }
  const known = last.get(stored)
  if (known && equal(known, cut)) return known
  last.set(stored, cut)
  return cut
}

/** `cut` as the project holds it, after an edit: without what only followed the shots, and with every start where it belongs. */
export function storedCut({ follows, ...cut }: Cut): StoredCut {
  const stored = { ...settled(cut), clips: cut.clips.map((clip) => storedClip(clip, cut.fps)) }
  // Whoever takes out by hand all they had put in it does not ask for the storyboard's order again.
  const returned = !follows && unedited(stored)
  return returned ? { ...stored, edited: true } : stored
}

/** Why an edit cannot reset this cut. A storyboard preview does not replace the cut. */
export function whyNotFollow(cut: Cut): string | undefined {
  if (cut.locked.length) return '先解锁所有轨道'
  if (cut.clips.some((clip) => clip.protected) || cut.overlays?.some((clip) => clip.protected))
    return '无法重新跟随分镜，以免覆盖受保护的镜头'
  if (cut.overlays?.length) return '无法重新跟随分镜，以免丢失叠加画面'
  if (cut.adjustments?.length) return '无法重新跟随分镜，以免丢失调整图层'
  if (cut.chapters?.length) return '无法重新跟随分镜，以免丢失章节或标记'
  if (cut.templateLinks?.length) return '无法重新跟随分镜，以免丢失模板关联'
}

/** `cut`, the one an episode starts with, as before anybody edited it: it has the storyboard's shots and nothing else. */
export function followAgain({
  board: _board,
  edited: _edited,
  overlays,
  adjustments: _adjustments,
  chapters: _chapters,
  templateLinks,
  ...cut
}: StoredCut): StoredCut {
  if (cut.clips.some((clip) => clip.protected) || overlays?.some((clip) => clip.protected))
    throw new Error('请先解除镜头保护，再重新跟随分镜')
  const presets = templateLinks?.filter((link) => link.part === 'cast' || link.part === 'subtitles')
  return { ...cut, ...(presets?.length && { templateLinks: presets }), clips: [], sounds: [], captions: [], locked: [] }
}

function storedClip(seen: FilmClip, fps: number): StoredClip {
  const { follows, ...clip } = seen
  const had = lookedUp.get(seen)
  // Its shot may be parted again, and it was never said to play anything else than that.
  if (had) return had
  if (clip.shotId === undefined || clip.protected) return clip
  const { name: _name, source, inFrame, ...rest } = clip
  if (!follows) return { ...rest, ...(source && { source }), inFrame }
  const trims = trimsOf(clip, fps)
  return { ...rest, ...(trims && { trims }) }
}

/**
 * The shots of `episode` that `cut` has not taken yet, and the clips in it whose shot the storyboard no longer has, which go
 * on playing what they did. A shot whose clip somebody has taken out is not missing.
 */
export function boardOf({ story }: Pick<Episode, 'story'>, cut: Pick<Cut, 'board' | 'clips'>): { lacking: StoryShot[]; gone: FilmClip[] } {
  const there = new Set(story.shots.map(({ id }) => id))
  const taken = new Set([...(cut.board ?? []).map(({ id }) => id), ...cut.clips.map(({ shotId }) => shotId)])
  return {
    lacking: story.shots.filter(({ id }) => !taken.has(id)),
    gone: cut.clips.filter(({ shotId }) => shotId !== undefined && !there.has(shotId)),
  }
}

/**
 * `cut` with the clips of `shot` where that stands in `order`, the storyboard's by now, and with what lies on them. One whose
 * clips were in another order than `was`, the storyboard's until then, has its own, and keeps that.
 */
export function moveShot(cut: Cut, shot: string, was: readonly string[], order: readonly string[]): Cut {
  const places = cut.clips.flatMap(({ shotId }) => (shotId === undefined || !was.includes(shotId) ? [] : was.indexOf(shotId)))
  if (places.some((place, i) => place < (places[i - 1] ?? 0))) return cut
  const move = <T>(items: readonly T[], of: (item: T) => string | undefined) => {
    const [own, others] = [items.filter((item) => of(item) === shot), items.filter((item) => of(item) !== shot)]
    return besideShots(others, own, of, shot, order)
  }
  const board = cut.board && move(cut.board, ({ id }) => id)
  return settled({ ...cut, clips: move(cut.clips, ({ shotId }) => shotId), ...(board && { board }) })
}

/** `items` with `item` for the shot `shot` of `order`: behind those of the shot before it that has any, else ahead of the next's. */
export function besideShots<T>(
  items: readonly T[],
  item: readonly T[],
  of: (item: T) => string | undefined,
  shot: string,
  order: readonly string[],
): T[] {
  const at = order.indexOf(shot)
  const places = (shots: readonly string[], place: (id: string) => number) => {
    for (const id of shots) {
      const found = place(id)
      if (found >= 0) return found
    }
  }
  const before = places(order.slice(0, at).reverse(), (id) => items.findLastIndex((other) => of(other) === id))
  const index = before === undefined ? places(order.slice(at + 1), (id) => items.findIndex((other) => of(other) === id)) : before + 1
  return items.toSpliced(index ?? items.length, 0, ...item)
}

/** `cut` with the shots it lacks, or those of `ids`, each after the shot before it. What stands on the clips goes on doing so. */
export function takeShots(
  doc: ProjectDocument,
  episode: Pick<Episode, 'story'>,
  cut: Cut,
  offering: Offering,
  ids: readonly string[] = boardOf(episode, cut).lacking.map(({ id }) => id),
): Cut {
  if (cut.locked.includes('picture')) throw new Error('画面轨已锁定')
  const { shots } = episode.story
  const order = shots.map(({ id }) => id)
  let { clips, board = [] } = cut
  const used = new Set(
    [...cut.clips, ...(cut.overlays ?? []), ...(cut.adjustments ?? []), ...cut.sounds, ...cut.captions].map(({ id }) => id),
  )
  const unused = (id: string) => {
    let free = id
    for (let n = 2; used.has(free); n++) free = `${id}-${n}`
    used.add(free)
    return free
  }
  for (const shot of shots) {
    if (!ids.includes(shot.id)) continue
    const taken = { id: shot.id, frames: framesOf(doc, shot, offering, cut.fps) }
    const [clip] = boardClips([taken])
    clips = besideShots(clips, [{ ...clipOf(doc, clip!, cut.fps), id: unused(shot.id) }], ({ shotId }) => shotId, shot.id, order)
    board = besideShots(
      board.filter(({ id }) => id !== shot.id),
      [taken],
      ({ id }) => id,
      shot.id,
      order,
    )
  }
  const next = { ...cut, clips, board }
  const lock = changedLock(cut, next)
  if (lock) throw new Error(lock === 'picture' ? '添加分镜会移动受保护的镜头' : lockText(lock))
  return next
}

type Clips = ReadonlyMap<string, readonly StoredClip[]>
/** The clips that play in a cut somebody has edited, by their shot in `nodes`; the storyboard asks for each of its shots. */
const playing = new WeakMap<StoredCut, { nodes: ProjectDocument['nodes']; clips: Clips | null }>()

/** The clips shot `id` has in the first cut of its episode; undefined while that follows the storyboard. */
export function clipsInCut(doc: ProjectDocument, id: string): readonly StoredClip[] | undefined {
  const { nodes } = doc
  const episode = shotAt(nodes, id)?.episode
  const cut = episode?.cuts[0]
  if (!cut) return undefined
  let known = playing.get(cut)
  if (known?.nodes !== nodes) {
    const played = cut.clips.filter((clip) => clip.shotId !== undefined && !clip.excluded)
    const now = () => played.map((clip) => clipNow(doc, episode, clip, cut.fps))
    playing.set(cut, (known = { nodes, clips: unedited(cut) ? null : Map.groupBy(now(), ({ shotId }) => shotId!) }))
  }
  return known.clips ? (known.clips.get(id) ?? []) : undefined
}

/** `cut` without `shots`: without their clips, and without what is said in them, wherever that lies. */
export function cutWithout(doc: ProjectDocument, cut: Cut, shots: readonly StoryShot[]): Cut {
  const ids = new Set(shots.map(({ id }) => id))
  const made = allCardsOf(doc.nodes, ids).flatMap((card) => readImage(card)?.results ?? [])
  return withoutShots(cut, ids, {
    voices: new Set(made.flatMap((result) => (kindOf(result) === 'audio' ? result.asset : []))),
    words: new Set(shots.flatMap(({ sound }) => [...linesOf(sound).map(({ words }) => words), ...wordsIn(sound)])),
  })
}

/** How much `change` takes out of the cuts of `episode` that somebody has edited, for the question before it. */
export function takenOut(
  doc: ProjectDocument,
  episode: Episode,
  change: (cut: Cut) => Cut,
): Record<'clips' | 'sounds' | 'captions', number> {
  const cuts = episode.cuts.flatMap((stored) => (unedited(stored) ? [] : followCut(doc, episode, stored, NOTHING_OFFERED)))
  const out = (list: 'clips' | 'sounds' | 'captions') =>
    cuts.reduce((sum, cut) => {
      const left = new Set(change(cut)[list].map(({ id }) => id))
      return sum + cut[list].filter(({ id }) => !left.has(id)).length
    }, 0)
  return { clips: out('clips'), sounds: out('sounds'), captions: out('captions') }
}

/** How long a shot runs in the film, which is what the storyboard shows. */
export interface ShotRuns {
  seconds: number
  /** How many clips it has in the first cut. Their sum is no length to set from the storyboard. */
  clips: number
  /** The seconds are those of that cut, which somebody edited, and not what the shot asks for (`shotLength`). */
  inCut: boolean
}

/** How long `shot` runs, as it stands on its page or in `doc`: in the first cut of its episode once somebody has edited that. */
export function shotRuns(doc: ProjectDocument, shot: Parameters<typeof shotLength>[1], offering: Offering): ShotRuns {
  const clips = clipsInCut(doc, shot.id)
  const { fps } = shotAt(doc.nodes, shot.id)?.episode.cuts[0] ?? {}
  if (!clips?.length || !fps) return { seconds: shotLength(doc, shot, offering).seconds, clips: clips ? 0 : 1, inCut: false }
  return { seconds: clips.reduce((sum, { frames }) => sum + frames, 0) / fps, clips: clips.length, inCut: true }
}
