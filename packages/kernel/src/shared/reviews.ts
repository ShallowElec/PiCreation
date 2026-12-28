/**
 * Where the comments on a cut are. Each is about a picture, and goes where that goes: it names the shot and the second of
 * the video, or of a still the clip and how far into it, and is looked for among the clips the shot has by now.
 */
import type { ProjectDocument } from '@picreation/core'
import { filmEdit, type Episode, type Film, type FilmEdit, type Review } from './film'
import { syncDialogue } from './filmDependencies'
import { followCut } from './followCut'
import { NOTHING_OFFERED, type Offering } from './image'
import { withNamesFound } from './shotNames'
import { shotNow } from './shotPlaces'
import { shotShows } from './shots'
import { clipAt, laidOut, type Cut, type FilmClip, type PlayedClip } from './timeline'

type Place = Pick<Review, 'time' | 'clip'>
type Picture = NonNullable<Review['clip']>
type Clips = Pick<Cut, 'fps' | 'clips'>
type Shots = Pick<Episode, 'story' | 'shots'>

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
 * shot plays. While the clip it names plays its file, that tells which shot this is by now. A version that has come since
 * shows the same second. Where its shot was joined to another, whose clips do not have the picture, it is as far into the
 * clip it names, else at the end of the last. What is of no shot is known by its file.
 */
function find(cut: Clips, episode: Shots, { id, shot: of, file, time, second }: Picture): { clip: PlayedClip; at: number } | undefined {
  const clips = playing(cut)
  const itself = clips.find((clip) => clip.id === id && file !== undefined && clip.source?.asset === file)
  const shot = itself ? itself.shotId : of === undefined ? undefined : shotNow(episode, of).id
  const isOwn = (clip: FilmClip) =>
    shot === undefined ? clip.id === id || (file !== undefined && !clip.shotId && clip.source?.asset === file) : clip.shotId === shot
  const own = clips.filter(isOwn)
  const same = own.filter(({ source }) => source?.asset === file)
  const among = same.length ? same : own
  const isOther = shot !== of && !same.length
  const named = among.findIndex((clip) => clip.id === id)
  const before = among.slice(0, named < 0 ? (isOther ? among.length : 0) : named)
  // The rest of a still that was split is in the clips after it.
  let into = before.reduce((frames, clip) => frames + clip.frames, Math.round(time * cut.fps))
  let nearest: { clip: PlayedClip; at: number; off: number } | undefined
  for (const clip of among) {
    const frame = second !== undefined && !isOther && clip.source?.kind === 'video' ? second * cut.fps : undefined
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

export function withReview(episode: Episode, input: Omit<Review, 'status'>): Episode {
  const review: Review = { ...input, text: input.text.trim(), assignee: input.assignee.trim(), status: 'open' }
  return { ...episode, reviews: [...episode.reviews, review] }
}

export function withReviewStatus(episode: Episode, id: string, status: Review['status']): Episode {
  return { ...episode, reviews: episode.reviews.map((item) => (item.id === id ? { ...item, status } : item)) }
}

/** The frame of `cut`, one of `episode`, a comment is on. */
export function reviewFrame({ time, clip }: Place, cut: Clips, episode: Shots): number {
  const on = clip && find(cut, episode, clip)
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
      const on = review.cutId === stored.id && review.clip && !find(after, episode, review.clip) && find(before, was, review.clip)
      return on ? { ...review, time: (on.clip.start + on.at) / before.fps } : review
    })
  }, episode.reviews)
}

/**
 * The records to write to `doc` for an edit that made `to` of `from` (`filmEdit`), with the comments where
 * that leaves them and the settings that the words of its shots name (`withNamesFound`).
 */
export function filmChange(doc: ProjectDocument, from: Film, to: Film, offering: Offering, now: number): FilmEdit {
  const next = withNamesFound(from, syncDialogue(doc, from, to, offering))
  const episodes = next.episodes.map((episode) => {
    const was = from.episodes.find(({ id }) => id === episode.id)
    return was ? { ...episode, reviews: reviewsKept(doc, was, episode, offering) } : episode
  })
  return filmEdit(from, { ...next, episodes }, doc.nodes, now)
}

/**
 * The comments of `episode` as its shot `next` becomes one with `first` (`editCut.ts` `withJoined`): those on `next` name the
 * clip of `first`, and how far into it the picture is that is held or goes on where theirs was.
 */
export function reviewsJoined(doc: ProjectDocument, episode: Episode, first: string, next: string): Review[] {
  const cuts = new Map(episode.cuts.map((stored) => [stored.id, followCut(doc, episode, stored, NOTHING_OFFERED)]))
  return episode.reviews.map((review) => {
    const { cutId, clip: picture } = review
    const cut = cuts.get(cutId)
    if (!cut || picture?.shot === undefined || shotNow(episode, picture.shot).id !== next) return review
    const [clips, was] = [playing(cut), find(cut, episode, picture)]
    const on = clips.findLast(({ shotId }) => shotId === first)
    // One whose own picture is what the shot shows from then on is where that is.
    if (!on || !was || (!on.source && picture.file !== undefined && picture.file === shotShows(doc, next)?.source.asset)) return review
    const ahead = clips.filter(({ shotId, start }) => shotId === next && start < was.clip.start)
    const at = ahead.reduce((frames, clip) => frames + clip.frames, on.frames) + was.at
    return { ...review, clip: { ...picture, id: on.id, time: at / cut.fps } }
  })
}
