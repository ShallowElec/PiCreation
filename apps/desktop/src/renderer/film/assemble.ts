import type { ProjectDocument } from '@picreation/core'
import { activeCut, type Episode } from '@picreation/kernel/shared/film'
import { kindOf, readImage, shownResult } from '@picreation/kernel/shared/image'
import type { StoryDraft, StoryShot } from '@picreation/kernel/shared/story'
import {
  clipAt,
  cutSchema,
  fitsSource,
  framesLeft,
  laidOut,
  pictureLength,
  tied,
  type Caption,
  type Cut,
  type FilmClip,
  type FilmSource,
  type PlayedClip,
  type SoundClip,
} from '@picreation/kernel/shared/timeline'
import { randomId } from '../bridge'

/** References are guidance for a shot, never its approved image. Only a take or an actual canvas result can supply picture. */
function sourceFor(shot: StoryShot, episode: Episode, doc: ProjectDocument): FilmSource | undefined {
  const picked = episode.shots.find((s) => s.id === shot.id)?.selected
  if (picked) return episode.takes.find((t) => t.id === picked && t.shotId === shot.id)?.source
  for (const node of Object.values(doc.nodes)) {
    if (node.params['shotId'] !== shot.id) continue
    const params = readImage(node)
    const result = params && shownResult(params)
    if (!params || !result || kindOf(result) === 'audio') continue
    return {
      asset: result.asset,
      name: params.name,
      nodeId: node.id,
      kind: kindOf(result),
      ...('duration' in result && result.duration ? { duration: result.duration } : {}),
      ...('poster' in result && result.poster ? { poster: result.poster } : {}),
      width: result.width,
      height: result.height,
    }
  }
}

export function makePicture(fps: number, source?: FilmSource, shot?: StoryShot): FilmClip {
  const match = shot?.duration.trim().match(/^(\d+(?:\.\d+)?)\s*(?:秒|s)?$/i)
  const seconds = (match ? Number(match[1]) : 0) || source?.duration || 3
  const frames = Math.max(1, Math.min(Math.round(seconds * fps), framesLeft({ source, inFrame: 0 }, fps)))
  return {
    id: randomId(),
    ...(shot ? { shotId: shot.id } : {}),
    name: shot?.action || shot?.source || source?.name || '空镜头',
    ...(source ? { source } : {}),
    inFrame: 0,
    frames,
    speed: 1,
    fit: 'contain',
    transition: 'cut',
    transitionFrames: 0,
    volume: 1,
  }
}

/** Append only new shots. Timeline choices, trims and intentional exclusions are retained on every import. */
export function fromBoard(episode: Episode, story: StoryDraft, doc: ProjectDocument): Cut {
  const cut = activeCut(episode)
  if (cut.locked.includes('picture')) throw new Error('画面轨已锁定')
  const used = new Set(cut.clips.map((c) => c.shotId))
  const more = story.shots.filter((s) => !used.has(s.id)).map((s) => makePicture(cut.fps, sourceFor(s, episode, doc), s))
  if (!more.length) throw new Error(story.shots.length ? '镜头已在时间线中' : '请先添加分镜')
  return { ...cut, clips: [...cut.clips, ...more] }
}

/**
 * `cut` at another frame rate. Everything begins and ends at the frame nearest to where it did, so that a long cut doesn't
 * drift, and plays there what it played at that time, so that the two halves of a split clip still meet. A clip that goes on
 * to the end of its file can lose its last frame, and then what is at its end stays there.
 */
export function changeRate(cut: Cut, fps: number): Cut {
  if (cut.fps === fps) return cut
  if (cut.locked.length) throw new Error('请先解锁轨道')
  const exact = (n: number) => (n * fps) / cut.fps
  const frames = (n: number) => Math.round(exact(n))
  /** The in-point of what began at the frame `was` and begins at `now`. A half goes down, since it goes up in `frames`. */
  const inPoint = ({ inFrame, speed = 1 }: { inFrame: number; speed?: number }, was: number, now: number) =>
    Math.ceil(exact(inFrame - was * speed) + now * speed - 0.5)

  const { clips } = laidOut(cut)
  const playing = [...clips.values()].filter((clip) => !clip.excluded)
  const sounds = new Map(cut.sounds.map((sound) => [sound.id, sound]))
  const length = pictureLength(cut)
  const changed = new Map<string, PlayedClip>()
  let end = 0
  for (const clip of clips.values()) {
    const next = {
      ...clip,
      start: end,
      inFrame: Math.max(0, inPoint(clip, clip.start, frames(clip.start))),
      frames: Math.max(1, frames(clip.start + clip.frames) - frames(clip.start)),
      transitionFrames: frames(clip.transitionFrames),
    }
    while (next.inFrame > 0 && !fitsSource(next, fps)) next.inFrame--
    next.frames = Math.max(1, Math.min(next.frames, framesLeft(next, fps)))
    changed.set(clip.id, next)
    if (!clip.excluded) end += next.frames
  }

  /** Where the frame `n` of a clip is in it now. */
  const within = (clip: PlayedClip, n: number) => Math.min(frames(clip.start + n) - frames(clip.start), changed.get(clip.id)!.frames)
  /** Where the frame `n` of the cut is now. */
  const to = (n: number): number => {
    if (n < 0) return frames(n)
    const clip = clipAt(playing, n)
    return clip ? changed.get(clip.id)!.start + within(clip, n - clip.start) : end + frames(n) - frames(length)
  }
  /** Where `n` frames after `place` is now, counted from what that counts from. */
  const at = (place: SoundClip['start'], n = 0): number => {
    if (typeof place === 'number') return to(place + n)
    const sound = sounds.get(place[0])
    if (sound) return at(sound.start, place[1] + n) - at(sound.start)
    const [clip, next] = [clips.get(place[0])!, changed.get(place[0])!]
    // One that lies behind its clip counts from the end of that.
    const [was, now] = place[2] === 'apart' && place[1] >= 0 ? [clip.frames, next.frames] : [0, 0]
    const after = was + place[1] + n
    // The frames of a clip that is left out are none of the cut's.
    if (!clip.excluded || after < 0) return to(clip.start + after) - next.start - now
    return (after < clip.frames ? within(clip, after) : next.frames + to(clip.start + after - clip.frames) - next.start) - now
  }
  const moved = ({ start, frames }: SoundClip | Caption) => {
    const now = at(start)
    const length = at(start, frames) - now
    const [id, , ...keeps] = typeof start === 'number' ? [] : start
    return { start: id === undefined ? now : [id, now, ...keeps], frames: frames > 0 ? Math.max(1, length) : length }
  }
  /** What a sound plays, in step with the picture of the clip it belongs to, whose in-point is a whole frame too. */
  const heard = ({ start, inFrame, speed }: SoundClip) => {
    if (inFrame === undefined) return {}
    const clip = clips.get(tied(start)?.[0] ?? '')
    const later = clip?.source?.kind === 'video' ? (changed.get(clip.id)!.inFrame - exact(clip.inFrame)) / clip.speed : 0
    const next = inPoint({ inFrame, speed }, typeof start === 'number' ? start : start[1], at(start) + later)
    return { inFrame: clip || inFrame < 0 ? next : Math.max(0, next) }
  }
  return cutSchema.parse({
    ...cut,
    fps,
    clips: cut.clips.map((clip) => {
      const { inFrame, frames, transitionFrames } = changed.get(clip.id)!
      return { ...clip, inFrame, frames, transitionFrames }
    }),
    sounds: cut.sounds.map((sound) => ({
      ...sound,
      ...moved(sound),
      ...heard(sound),
      fadeIn: frames(sound.fadeIn),
      fadeOut: frames(sound.fadeOut),
    })),
    captions: cut.captions.map(({ lead = 0, trail = 0, ...caption }) => {
      const next = { ...caption, ...moved(caption) }
      const [from, until] = [at(caption.start, -lead), at(caption.start, caption.frames + trail)]
      const sooner = at(caption.start) - from
      const longer = Math.max(1, until - from) - sooner - next.frames
      return { ...next, ...(sooner && { lead: sooner }), ...(longer && { trail: longer }) }
    }),
  })
}

export function timecode(frame: number, fps: number) {
  const s = Math.floor(frame / fps)
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60, frame % fps].map((value) => String(value).padStart(2, '0')).join(':')
}
