/**
 * Where the comments on a cut are. Each is about a picture, and goes where that goes: it names the shot and the second of
 * the video, or of a still the clip and how far into it, and is looked for among the clips the shot has by now.
 */
import type { ProjectDocument } from '@picreation/core'
import { filmEdit, type Episode, type Film, type FilmEdit, type Review } from './film'
import { followCut } from './followCut'
import { NOTHING_OFFERED, type Offering } from './image'
import { shotShows } from './shots'
import { clipAt, laidOut, type Cut, type FilmClip, type PlayedClip } from './timeline'

type Place = Pick<Review, 'time' | 'clip'>
type Picture = NonNullable<Review['clip']>
type Clips = Pick<Cut, 'fps' | 'clips'>

/** The clips of `cut` that play, each with the frame it begins at. */
const playing = ({ fps, clips }: Clips): PlayedClip[] =>
  [...laidOut({ fps, clips, sounds: [], captions: [] }).clips.values()].filter(({ excluded }) => !excluded)

const pictureOf = ({ id, shotId, source, inFrame, speed }: FilmClip, at: number, fps: number): Picture => ({
  id,
  ...(shotId !== undefined && { shot: shotId }),
  ...(source && { file: source.asset }),
  time: at / fps,
  ...(source?.kind === 'video' && { second: (inFrame + at * speed) / fps }),
})

/** Where a comment made at the frame `frame` of `cut` is. */
export function reviewPlace(cut: Clips, frame: number): Place {
  const clip = clipAt(playing(cut), frame)
  return { time: frame / cut.fps, ...(clip && { clip: pictureOf(clip, frame - clip.start, cut.fps) }) }
}

/**
 * The clip that has the picture, or comes nearest to it, and how many frames into it that is; none while no clip of its
 * shot plays. A version that has come since shows the same second. What is of no shot is known by its file.
 */
function find(cut: Clips, { id, shot, file, time, second }: Picture): { clip: PlayedClip; at: number } | undefined {
  const isOwn = (clip: FilmClip) =>
    shot === undefined ? clip.id === id || (file !== undefined && !clip.shotId && clip.source?.asset === file) : clip.shotId === shot
  const own = playing(cut).filter(isOwn)
  const same = own.filter(({ source }) => source?.asset === file)
  const clips = same.length ? same : own
  const named = clips.findIndex((clip) => clip.id === id)
  // The rest of a still that was split is in the clips after it.
  let into = clips.slice(0, Math.max(0, named)).reduce((frames, clip) => frames + clip.frames, Math.round(time * cut.fps))
  let nearest: { clip: PlayedClip; at: number; off: number } | undefined
  for (const clip of clips) {
    const frame = second !== undefined && clip.source?.kind === 'video' ? second * cut.fps : undefined
    const asked = frame === undefined ? into : Math.round((frame - clip.inFrame) / clip.speed)
    const at = Math.min(Math.max(asked, 0), clip.frames - 1)
    const off = Math.abs(frame === undefined ? asked - at : clip.inFrame + at * clip.speed - frame)
    // Where a shot shows a picture twice, it stays on the clip it was made on.
    const nearer = (nearest?.off ?? Infinity) - off
    if (nearer > 1e-6 || (nearer > -1e-6 && clip.id === id)) nearest = { clip, at, off }
    into -= clip.frames
  }
  return nearest
}

/** The frame of `cut` a comment is on. */
export function reviewFrame({ time, clip }: Place, cut: Clips): number {
  const on = clip && find(cut, clip)
  return on ? on.clip.start + on.at : Math.round(time * cut.fps)
}

/** The comments of `episode`, which was `was`: one whose last clip went, or is left out, stays at the frame it was shown at. */
function reviewsKept(doc: ProjectDocument, was: Episode, episode: Episode, offering: Offering): Review[] {
  const [had, has] = [was.story.shots, episode.story.shots]
  if (was.cuts === episode.cuts && had.length === has.length && had.every(({ id }, i) => id === has[i]!.id)) return episode.reviews
  return episode.cuts.reduce((reviews, stored) => {
    const old = was.cuts.find(({ id }) => id === stored.id)
    if (!old || !reviews.some(({ cutId, clip }) => clip && cutId === stored.id)) return reviews
    const [before, after] = [followCut(doc, was, old, offering), followCut(doc, episode, stored, offering)]
    return reviews.map((review) => {
      const on = review.cutId === stored.id && review.clip && !find(after, review.clip) && find(before, review.clip)
      return on ? { ...review, time: (on.clip.start + on.at) / before.fps } : review
    })
  }, episode.reviews)
}

/** The records to write to `doc` for an edit that made `to` of `from` (`filmEdit`), with the comments where that leaves them. */
export function filmChange(doc: ProjectDocument, from: Film, to: Film, offering: Offering, now: number): FilmEdit {
  const episodes = to.episodes.map((episode) => {
    const was = from.episodes.find(({ id }) => id === episode.id)
    return was ? { ...episode, reviews: reviewsKept(doc, was, episode, offering) } : episode
  })
  return filmEdit(from, { ...to, episodes }, doc.nodes, now)
}

/**
 * The comments of `episode` as its shot `next` becomes one with `first`, which makes it `joined` (`editCut.ts` `withJoined`):
 * those on `next` are on `first`, over the picture that is held or goes on where theirs was, or over its last where the clip
 * ends before, unless theirs is what the shot shows from then on.
 */
export function reviewsJoined(doc: ProjectDocument, episode: Episode, joined: Episode, first: string, next: string): Review[] {
  const seen = (of: Episode) => new Map(of.cuts.map((stored) => [stored.id, followCut(doc, of, stored, NOTHING_OFFERED)]))
  const [cuts, after] = [seen(episode), seen(joined)]
  return episode.reviews.map((review) => {
    const { cutId, clip: picture } = review
    const cut = cuts.get(cutId)
    // One whose clip was taken out before stays where that was.
    if (picture?.shot !== next || !cut?.clips.some(({ shotId }) => shotId === next)) return review
    const clips = playing(cut)
    const on = clips.findLast(({ shotId }) => shotId === first)
    if (!on || (!on.source && picture.file !== undefined && picture.file === shotShows(doc, next)?.source.asset))
      return { ...review, clip: { ...picture, shot: first } }
    const was = find(cut, picture)
    if (!was) return review
    const ahead = clips.filter(({ shotId, start }) => shotId === next && start < was.clip.start)
    const at = ahead.reduce((frames, clip) => frames + clip.frames, on.frames) + was.at
    const { frames } = after.get(cutId)!.clips.find(({ id }) => id === on.id)!
    return { ...review, clip: pictureOf(on, Math.min(at, frames - 1), cut.fps) }
  })
}
