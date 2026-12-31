/**
 * What becomes of an answer about a cut when a shot comes to show another picture meanwhile. The clips of a shot follow it, so
 * a batch of pictures goes on changing a cut that nobody edits. The change that was asked for is then laid on the pictures of
 * now, and never puts an older one back.
 */
import { equal, type ProjectDocument } from '@picreation/core'
import type { Episode, Film } from './film'
import { refOf } from './creationMedia'
import type { DirectionEvidence } from './directionEvidence'
import { followCut } from './followCut'
import type { Offering } from './image'
import type { ProductionResult } from './production'
import { sourceAt } from './retime'
import { endOf, fitsSource, laidOut, tied, type Cut, type FilmClip, type FilmSource } from './timeline'

/** `cut` without what a clip has of the picture its shot shows: its clips, their order, their lengths and all that lies on them. */
export const shapeOf = (cut: Cut) => ({
  ...cut,
  clips: cut.clips.map((clip) => {
    if (!clip.follows) return clip
    const { source: _source, name: _name, inFrame: _inFrame, ...shape } = clip
    return shape
  }),
})

type Shot = Episode['shots'][number]

/** A shot's record without the card chosen to show it, which 选用版本 writes: null where it holds nothing else. */
export function unshown<T extends Partial<Omit<Shot, 'id'>>>({ card: _, ...shot }: T) {
  const { references, chosen, joined } = shot
  return references?.length || chosen !== undefined || joined ? shot : null
}

/** `film` without which card shows each of its shots: a cut takes what comes of that as it does a new picture. */
export const plotOf = <T extends Film>(film: T) => ({
  ...film,
  episodes: film.episodes.map((episode) => ({ ...episode, shots: episode.shots.flatMap((shot) => unshown(shot) ?? []) })),
})

export const samePlot = (then: Film, now: Film): boolean => then === now || equal(plotOf(then), plotOf(now))

/** `next`, which was made of `then`, with the cards that show its shots by `now`, but for those it chose itself. */
export function withCardsOf<T extends Film>(next: T, then: Film, now: Film): T {
  const shotsOf = ({ episodes }: Film, id: string) => new Map(episodes.find((e) => e.id === id)?.shots.map((shot) => [shot.id, shot]))
  const episodes = next.episodes.map((episode) => {
    const [had, has] = [shotsOf(then, episode.id), shotsOf(now, episode.id)]
    if (equal([...had.values()], [...has.values()])) return episode
    const kept = episode.shots.map((shot): Shot => {
      const { card: _, ...rest } = shot
      const card = has.get(shot.id)?.card
      return shot.card === had.get(shot.id)?.card ? { ...rest, ...(card !== undefined && { card }) } : shot
    })
    const known = new Set([...had.keys(), ...kept.map(({ id }) => id)])
    return { ...episode, shots: [...kept, ...[...has.values()].filter(({ id }) => !known.has(id))] }
  })
  return { ...next, episodes }
}

/** The clips of `then` that play another picture in `now`, each as it is there, by their ids; null once anything else differs. */
export function newTakes(then: Cut, now: Cut): Map<string, FilmClip> | null {
  if (then === now) return new Map()
  if (!equal(shapeOf(then), shapeOf(now))) return null
  return new Map(now.clips.flatMap((clip, i) => (equal(clip.source, then.clips[i]!.source) ? [] : [[clip.id, clip]])))
}

/** Whether what was cut to the length of one no longer holds for the other. What had no length was cut to none. */
export const otherLength = (then: FilmSource | undefined, now: FilmSource | undefined): boolean =>
  then?.duration !== undefined && Math.abs(then.duration - (now?.duration ?? Infinity)) > 0.001

/** `镜头 2、镜头 5`, the shots of `episode` that `clips` are of. */
export function shotNames({ story }: Pick<Episode, 'story'>, clips: Iterable<FilmClip>): string {
  const shots = new Set([...clips].map(({ shotId }) => story.shots.findIndex(({ id }) => id === shotId)))
  const names = [...shots]
    .filter((at) => at >= 0)
    .sort((a, b) => a - b)
    .map((at) => `镜头 ${at + 1}`)
  return names.length > 4 ? `${names.slice(0, 3).join('、')} 等 ${names.length} 个镜头` : names.join('、')
}

type Scope = { type?: string; range?: { start: number; end: number } | undefined }

/** What goes by the words, the order and the lengths in the cut, and never opens what its clips play. */
const unseeing = new Set([
  'breakdown',
  'broll',
  'chapters',
  'directionPlan',
  'director',
  'exchange',
  'foley',
  'localize',
  'performanceVoice',
  'rework',
  'templates',
  'trailer',
  'transcript',
])
/** What places files somebody chose, among them perhaps an older picture of a shot. */
const choosing = new Set(['broll', 'exchange'])

/** The clips of `cut` whose picture or sound `op` looked at; every one for what names none, such as 小派看画面. */
function lookedAt(op: object | undefined, cut: Cut, episode: Pick<Episode, 'reviews'>): (clip: FilmClip) => boolean {
  if (!op) return () => true
  const { type = '', range } = op as Scope
  const { id, ids, next, motion, evidence } = op as Record<string, unknown>
  if (!evidence && (unseeing.has(type) || (type === 'beats' && !motion))) return () => false
  const asked = [id, ids, next].flat().filter((item) => typeof item === 'string')
  const of = type.startsWith('repair')
    ? episode.reviews.flatMap(({ id, finding, clip }) => (asked.includes(id) ? [finding?.item, finding?.reference, clip?.id] : []))
    : asked
  if (of.length) {
    const own = cut.sounds.flatMap(({ id, start }) => (of.includes(id) && tied(start) ? [tied(start)![0]] : []))
    const items = new Set([...of, ...own])
    return (clip) => items.has(clip.id)
  }
  if (!range) return () => true
  const { clips } = laidOut(cut)
  return ({ id }) => {
    const at = clips.get(id)
    return !!at && at.start < range.end && endOf(at) > range.start
  }
}

const timing = ({ inFrame, frames, speed, retime, trims, from }: FilmClip) => [inFrame, frames, speed, retime, trims, from]

/**
 * `next`, which was made of `then`, as made of `now`: the same change, on the pictures the cut plays by now. What `op` put in
 * place of a picture stays, as somebody may have paid for it. Throws where the change was measured by a picture that lasted
 * another time than the one there is now.
 */
export function onNewTakes(then: Cut, now: Cut, next: Cut, episode: Episode, op?: object): Cut {
  const takes = newTakes(then, now)
  if (!takes) throw new Error('剪辑已变更，请重新确认')
  if (!takes.size) return next
  const refuse = (clip: FilmClip): never => {
    const shot = shotNames(episode, [clip])
    throw new Error(`${shot ? `${shot} ` : `「${clip.name}」`}的新画面时长不同，按原画面安排的时间已不适用，请重新处理`)
  }
  const before = new Map(then.clips.map((clip) => [clip.id, clip]))
  const taken = then.clips.filter(({ id }) => takes.has(id))
  const longer = taken.filter((clip) => otherLength(clip.source, takes.get(clip.id)!.source))
  const clips = next.clips.map((clip): FilmClip => {
    // A clip that was split or copied has another id, and is of the same shot.
    const was = before.get(clip.id) ?? taken.find(({ shotId, source }) => shotId === clip.shotId && source?.asset === clip.source?.asset)
    const take = was && takes.get(was.id)
    if (!take || (!clip.follows && clip.source?.asset !== was.source?.asset)) return clip
    if (equal(clip, was)) return take
    const timed = clip.id !== was.id || !equal(timing(clip), timing(was))
    if (timed && longer.includes(was)) refuse(was)
    const { source: _, ...rest } = clip
    const laid: FilmClip = {
      ...rest,
      ...(take.source && { source: take.source }),
      name: clip.name === was.name ? take.name : clip.name,
      inFrame: clip.inFrame === was.inFrame ? take.inFrame : clip.inFrame,
    }
    if (timed && !fitsSource(laid, next.fps)) refuse(was)
    return laid
  })
  const looked = longer.filter(lookedAt(op, then, episode))
  const laid = laidOut(then).clips
  const { type = '' } = (op ?? {}) as Scope
  /** Items of `next` that `then` had not: those placed by a picture of another length do not hold, and a copy of one is of now. */
  const placed = <T extends { id: string; start: number | readonly unknown[]; source?: FilmSource }>(
    items: T[],
    had: readonly T[] = [],
  ) => {
    const known = new Map(had.map((item) => [item.id, item]))
    return items.map((item) => {
      const old = known.get(item.id)
      if (equal(item, old)) return item
      const { start } = item
      const by = looked.find(({ id }) => {
        const at = laid.get(id)
        return typeof start === 'number' ? at && at.start <= start && start < endOf(at) : start[0] === id
      })
      if (by) refuse(by)
      const { source } = item
      if (!source || !op || choosing.has(type) || old?.source?.asset === source.asset) return item
      const was = taken.find((clip) => clip.source?.asset === source.asset)
      const take = was && takes.get(was.id)!.source
      if (!take) return item
      return longer.includes(was) || take.kind !== source.kind ? refuse(was) : { ...item, source: take }
    })
  }
  return {
    ...next,
    clips,
    ...(next.overlays && { overlays: placed(next.overlays, then.overlays) }),
    sounds: placed(next.sounds, then.sounds),
    captions: placed(next.captions, then.captions),
  }
}

/** What an answer is of, or is laid on: a film, and one of its cuts as it plays in `doc`. */
export interface Basis {
  doc: ProjectDocument
  film: Film
  episode: Episode
  cut: Cut
  offering: Offering
}

/** `镜头 1 的画面已更新`, where `op` looked at a picture of `then` that is another in `now`; empty where it did not. */
export function updatedNote(then: Cut, now: Cut, episode: Episode, op?: object): string {
  const takes = newTakes(then, now)
  if (!takes?.size) return ''
  const looked = lookedAt(op, then, episode)
  const names = shotNames(
    episode,
    then.clips.filter((clip) => takes.has(clip.id) && looked(clip)),
  )
  return names && `${names} 的画面已更新`
}

/** `result`, which `op` made of `then`, as made of `now` (`onNewTakes`). What it found stays on the pictures it was found in. */
export function resultOnNewTakes(then: Basis, now: Basis, result: ProductionResult, op?: object): ProductionResult {
  const { cut, versions, otherCuts, findings, ...rest } = result
  const { episode } = then
  const lay = (next: Cut) => onNewTakes(then.cut, now.cut, next, episode, op)
  return {
    ...rest,
    ...(cut && { cut: lay(cut) }),
    ...(versions && { versions: versions.map(lay) }),
    ...(otherCuts && {
      otherCuts: otherCuts.map((other) => {
        const of = then.film.episodes.find(({ id }) => id === other.episodeId)
        const stored = of?.cuts.find(({ id }) => id === other.cut.id)
        if (!of || !stored) return other
        const [was, is] = [then, now].map(({ doc, offering }) => followCut(doc, of, stored, offering))
        return { ...other, cut: onNewTakes(was!, is!, other.cut, of, op) }
      }),
    }),
    ...(findings && { findings, ...(!equal(then.cut, now.cut) && { seen: cut ?? then.cut }) }),
  }
}

/** What was seen in the pictures of `then`, as said of those that `now` plays: paid for, it is the person's to go by or not. */
export function factsOnNewTakes(then: Cut, now: Cut, facts: DirectionEvidence): DirectionEvidence {
  const takes = newTakes(then, now)
  if (!takes?.size) return facts
  const { clips } = laidOut(now)
  return facts.map(({ second, ...fact }) => {
    const clip = fact.item === undefined || !takes.has(fact.item) ? undefined : clips.get(fact.item)
    if (!clip?.source || fact.frame === undefined) return second === undefined ? fact : { ...fact, second }
    const at = clip.source.kind === 'video' && { second: sourceAt(clip, fact.frame - clip.start) / now.fps }
    return { ...fact, ref: refOf(clip.source.asset), ...at }
  })
}
