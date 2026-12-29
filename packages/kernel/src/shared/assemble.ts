import type { Effect } from './effects'
import { scaleCaption, scaleChapters, scaleSpatial } from './filmClocks'
import { mergeKey, type Keyframe } from './motion'
import { wordsIn } from './shotLength'
import {
  audioTracks,
  clipAt,
  cutSchema,
  filmLength,
  fitsSource,
  framesLeft,
  laidOut,
  pictureLength,
  playedCut,
  shortBy,
  tied,
  type Caption,
  type Cut,
  type FilmClip,
  type FilmSource,
  type PlayedCaption,
  type PlayedClip,
  type PlayedSound,
  type SoundClip,
} from './timeline'

/** A clip that is no shot's, of all of `source`; a still stands for three seconds. */
export function pictureClip(id: string, fps: number, source?: FilmSource): FilmClip {
  const frames = Math.max(1, Math.min(Math.round((source?.duration ?? 3) * fps), framesLeft({ source, inFrame: 0 }, fps)))
  return {
    id,
    name: source?.name || '空镜头',
    ...(source ? { source } : {}),
    inFrame: 0,
    frames,
    speed: 1,
    fit: 'cover',
    transition: 'cut',
    transitionFrames: 0,
    volume: 1,
  }
}

/**
 * `cut` at another frame rate. Everything begins and ends at the frame nearest to where it did, so that a long cut doesn't
 * drift, and plays there what it played at that time, so that the two halves of a split clip still meet. A clip that goes on
 * to the end of its file can lose its last frame, and then what is at its end stays there. One that goes on after its file
 * does so for as long.
 */
export function changeRate(cut: Cut, fps: number): Cut {
  if (cut.fps === fps) return cut
  if (cut.locked.length) throw new Error('请先解锁轨道')
  const exact = (n: number) => (n * fps) / cut.fps
  const frames = (n: number) => Math.round(exact(n))
  // At a lower rate several keys can fall on one frame. Retain the last value of each individual channel.
  const retime = (keyframes: Keyframe[], clock: typeof frames) => {
    const scaled: Keyframe[] = []
    for (const key of keyframes) {
      const frame = clock(key.frame)
      const previous = scaled.at(-1)
      if (previous?.frame === frame) scaled[scaled.length - 1] = mergeKey(previous, key)
      else scaled.push({ ...key, frame })
    }
    return scaled
  }
  const rescale = <T extends { frame: number }>(items: T[], clock = frames) => {
    const byFrame = new Map<number, T>()
    for (const item of items) {
      const frame = clock(item.frame)
      byFrame.set(frame, { ...item, frame })
    }
    return [...byFrame.values()]
  }
  const effects = (stack: Effect[], clock = frames) =>
    stack.map((effect) => (effect.mask?.keys ? { ...effect, mask: { ...effect.mask, keys: rescale(effect.mask.keys, clock) } } : effect))
  const playback = ({ retime, inFrame }: FilmClip | SoundClip) => {
    if (!retime || inFrame === undefined) return {}
    const { phase = 0, curve, ...options } = retime
    const source = exact(inFrame + phase)
    const start = Math.floor(source + 1e-7)
    return {
      inFrame: start,
      retime: { ...options, ...(source - start > 1e-7 && { phase: source - start }), ...(curve && { curve: rescale(curve) }) },
    }
  }
  type Animated = Pick<FilmClip, 'keyframes' | 'master' | 'effects' | 'spatial'>
  const motion = ({ keyframes, master, effects: stack, spatial }: Animated, length: number, local: typeof frames) => {
    // The cut can lose whole frames to source limits. Keep automation on the same clock, including the last visible frame.
    const clock = (n: number) => Math.min(length > 0 ? length - 1 : Infinity, local(n))
    return {
      ...(keyframes && { keyframes: retime(keyframes, clock) }),
      ...(master?.duck && { master: { ...master, duck: retime(master.duck, clock) } }),
      ...(stack && { effects: effects(stack, clock) }),
      ...(spatial?.keys?.length && { spatial: scaleSpatial(spatial, length, local) }),
    }
  }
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
    const { inFrame, retime } = playback(clip)
    const from = (n: number) => {
      // Versions share the active take's phase. Scale the distance back from it so half frames still round down.
      if (inFrame !== undefined) return Math.max(0, inFrame - frames(clip.inFrame - n))
      return Math.max(0, inPoint({ inFrame: n, speed: clip.speed }, clip.start, frames(clip.start)))
    }
    const { trims, from: other = clip.shotId && clip.retime?.phase ? 0 : undefined } = clip
    const next = {
      ...clip,
      start: end,
      inFrame: inFrame ?? from(clip.inFrame),
      ...(retime && { retime }),
      ...(other !== undefined && { from: from(other) }),
      ...(trims && { trims: Object.fromEntries(Object.entries(trims).map(([file, inFrame]) => [file, from(inFrame)])) }),
      frames: Math.max(1, frames(clip.start + clip.frames) - frames(clip.start)),
      transitionFrames: frames(clip.transitionFrames),
    }
    if (!shortBy(clip, cut.fps)) {
      while (next.inFrame > 0 && !fitsSource(next, fps)) next.inFrame--
      next.frames = Math.max(1, Math.min(next.frames, framesLeft(next, fps)))
    }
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
  const layerTime = (layer: Animated & { start: number; frames: number }) => {
    const start = to(layer.start)
    const length = Math.max(1, to(layer.start + layer.frames) - start)
    return { start, frames: length, ...motion(layer, length, (n) => to(layer.start + n) - start) }
  }
  const moved = ({ start, frames }: SoundClip | Caption, now = at(start)) => {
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
  const { chapters, ...tracks } = cut
  const result = cutSchema.parse({
    ...tracks,
    fps,
    clips: cut.clips.map((clip) => {
      const { inFrame, from, trims, frames, transitionFrames, retime } = changed.get(clip.id)!
      return {
        ...clip,
        ...motion(clip, frames, (n) => within(clips.get(clip.id)!, n)),
        inFrame,
        ...(from !== undefined && { from }),
        ...(trims && { trims }),
        frames,
        transitionFrames,
        ...(retime && { retime }),
      }
    }),
    ...(cut.overlays && {
      overlays: cut.overlays.map((overlay) => ({
        ...overlay,
        ...layerTime(overlay),
        // A shorter preceding take moves the layer, not its source in-point.
        inFrame: Math.max(0, inPoint(overlay, overlay.start, frames(overlay.start))),
        ...playback(overlay),
        transitionFrames: frames(overlay.transitionFrames),
      })),
    }),
    ...(cut.adjustments && {
      adjustments: cut.adjustments.map((layer) => ({ ...layer, ...layerTime(layer) })),
    }),
    ...(cut.effectPresets && { effectPresets: cut.effectPresets.map((preset) => ({ ...preset, effects: effects(preset.effects) })) }),
    ...(cut.templateLinks && {
      templateLinks: cut.templateLinks.map((link) => (link.offset === undefined ? link : { ...link, offset: to(link.offset) })),
    }),
    // A shot nobody has touched in the cut stays as it was taken.
    ...(cut.board && {
      board: cut.board.map((shot) => {
        const clip = cut.clips.find(({ id }) => id === shot.id)
        return { ...shot, frames: clip?.frames === shot.frames ? changed.get(shot.id)!.frames : Math.max(1, frames(shot.frames)) }
      }),
    }),
    sounds: cut.sounds.map((sound) => {
      const start = at(sound.start)
      const next = moved(sound, start)
      return {
        ...sound,
        ...motion(sound, next.frames, (n) => at(sound.start, n) - start),
        ...next,
        ...heard(sound),
        ...playback(sound),
        fadeIn: frames(sound.fadeIn),
        fadeOut: frames(sound.fadeOut),
      }
    }),
    captions: cut.captions.map(({ lead = 0, trail = 0, ...caption }) => {
      const next = {
        ...caption,
        ...moved(caption),
        ...(caption.animation?.frames && { animation: { ...caption.animation, frames: Math.max(1, frames(caption.animation.frames)) } }),
      }
      const [from, until] = [at(caption.start, -lead), at(caption.start, caption.frames + trail)]
      const sooner = at(caption.start) - from
      const length = Math.max(1, until - from)
      const longer = length - sooner - next.frames
      const keys = scaleCaption(caption, length, (n) => at(caption.start, n - lead) - from)
      return { ...next, ...keys, ...(sooner && { lead: sooner }), ...(longer && { trail: longer }) }
    }),
  })
  if (chapters)
    result.chapters = chapters.length ? cutSchema.shape.chapters.parse(scaleChapters(chapters, to, filmLength(playedCut(result)))) : []
  return result
}

/** A new sound, on the first free track unless a track was chosen. */
export function makeSound(
  cut: Cut,
  id: string,
  source: FilmSource,
  start: number,
  { track, inFrame = 0, frames }: Partial<Pick<PlayedSound, 'track' | 'inFrame' | 'frames'>> = {},
): Omit<PlayedSound, 'speed'> {
  if (source.kind !== 'audio') throw new Error('请先分离视频原声，或选择音频素材')
  if (!source.duration) throw new Error('无法读取声音时长')
  const length = frames ?? Math.max(1, framesLeft({ source, inFrame }, cut.fps))
  if (!track) {
    const played = playedCut(cut)
    const end = start + (frames ?? source.duration * cut.fps - inFrame)
    track = audioTracks.find(
      (t) => !cut.locked.includes(t) && !played.sounds.some((s) => s.track === t && !s.lane && s.start < end && s.start + s.frames > start),
    )
  }
  if (!track) throw new Error('当前时间没有可用音轨')
  return { id, source, track, start, inFrame, frames: length, volume: 1, fadeIn: 0, fadeOut: 0 }
}

/** The shot's lines not already captioned over these pictures, without the speaker or stage directions. */
export function uncaptioned(sound: string, captions: readonly PlayedCaption[], start: number, end: number): string[] {
  const over = captions.filter((one) => !one.lane && one.start < end && one.start + one.frames > start)
  const said = over.map(({ text }) => text.replace(/\s/gu, '')).join('')
  return wordsIn(sound).filter((line) => !said.includes(line.replace(/\s/gu, '')))
}

/** A separate version follows its own list of clips, not later changes of order on the board. */
export function copyCut({ follows: _follows, ...cut }: Cut, id: string, name: string, language?: string): Cut {
  return { ...cut, id, name: name.trim(), ...(language?.trim() && { language: language.trim() }) }
}

export function renameCut<T extends Pick<Cut, 'name' | 'language'>>(cut: T, name: string, language?: string): T {
  return { ...cut, name: name.trim(), ...(language !== undefined && { language: language.trim() || undefined }) }
}
