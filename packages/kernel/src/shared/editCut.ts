import { equal } from '@picreation/core'
import { hasLayerClocks } from './assemble'
import { protectedChange } from './finish'
import {
  audioTracks,
  detached,
  endOf,
  fitsSource,
  framesLeft,
  inPointAfter,
  inPointIn,
  intoClip,
  laidOut,
  pictureLength,
  settled,
  shortBy,
  tied,
  trimsOf,
} from './timeline'
import type {
  Caption,
  Cut,
  CutPlace,
  FilmClip,
  FilmSource,
  PlayedCaption,
  PlayedClip,
  PlayedCut,
  PlayedSound,
  SoundClip,
  SourceWindow,
  Track,
} from './timeline'
import { captionDuration, scaleCaption, sliceCaption } from './filmClocks'
import { sliceRetime, sourceStart } from './retime'

/** Every `start` is a frame of the cut. What an item follows from there is worked out. */
export type EditAction =
  | { type: 'split'; clip: string; at: number; nextId: string }
  | { type: 'rippleDelete'; clip: string }
  /** Makes the clip `frames` long at its beginning, and `rippleTrim` at its end. What comes after it closes up. */
  | { type: 'trimStart'; clip: string; frames: number }
  | { type: 'rippleTrim'; clip: string; frames: number }
  | { type: 'roll'; left: string; frames: number }
  /** Shows the part of its file that begins so many frames of the file later. */
  | { type: 'slip'; clip: string; frames: number }
  | { type: 'slide'; clip: string; frames: number }
  /** The clip keeps its part of the file, and takes less or more time over it. */
  | { type: 'setSpeed'; clip: string; speed: number }
  | { type: 'moveClip'; clip: string; to: number }
  | { type: 'exclude'; clip: string; excluded?: boolean }
  /** The clip plays `source` from now on, whatever its shot shows. */
  | { type: 'replaceTake'; clip: string; source: FilmSource; ripple?: boolean }
  /** The clip goes on playing the version it plays now, whatever its shot shows. */
  | { type: 'lockVersion'; clip: string }
  /** The clip plays what its shot shows again, which by now is `source`. */
  | { type: 'followShot'; clip: string; source?: FilmSource }
  /** Ends a clip that is longer than its file where the file does. */
  | { type: 'cutToSource'; clip: string }
  | { type: 'detachAudio'; clip: string; nextId: string }
  | { type: 'addSound'; sound: Omit<PlayedSound, 'speed'> & { speed?: number } }
  | { type: 'replaceSound'; sound: string; source: FilmSource }
  | { type: 'moveSound'; sound: string; start: number; inFrame?: number }
  | { type: 'linkSound'; sound: string; clip: string }
  | { type: 'unlinkSound'; sound: string }
  | { type: 'deleteSound'; sound: string }
  | { type: 'addCaption'; caption: PlayedCaption }
  | { type: 'moveCaption'; caption: string; start: number }
  /** What a person has written is right as it is shown, and not to be checked any more. */
  | { type: 'writeCaption'; caption: string; text: string }
  /** An end that is not given stays where it is. */
  | { type: 'trimSound'; sound: string; start?: number; frames?: number }
  | { type: 'trimCaption'; caption: string; start?: number; frames?: number }
  | { type: 'fixOverflow'; sound: string; fix: 'moveEarlier' | 'extendPicture' }

export interface CutProblem {
  kind: 'audio-overflow' | 'caption-overflow'
  id: string
  end: number
  pictureEnd: number
}

const fail = (message: string): never => {
  throw new Error(message)
}
const integer = (value: number, message = '时间必须按帧设置') => (Number.isInteger(value) ? value : fail(message))
const positive = (value: number, message = '长度至少为一帧') => (integer(value, message) > 0 ? value : fail(message))
const nonnegative = (value: number, message = '位置不能小于零') => (integer(value, message) >= 0 ? value : fail(message))
const withinSpeed = (value: number) => (value >= 0.1 && value <= 8 ? value : fail('速度范围为 0.1 到 8'))
/** Rounded alike forwards and back, so that an edit and its opposite leave nothing behind. */
const nearest = (frames: number) => Math.sign(frames) * Math.round(Math.abs(frames)) || 0
const item = <T extends { id: string }>(items: readonly T[], id: string, label: string): [T, number] => {
  const index = items.findIndex((value) => value.id === id)
  return index === -1 ? fail(`找不到${label}`) : [items[index]!, index]
}
const replaceAt = <T>(values: readonly T[], index: number, value: T): T[] => values.map((current, i) => (i === index ? value : current))
type Items = Pick<Cut, 'clips' | 'sounds' | 'captions'>
const uses = ({ clips, sounds, captions }: Items, id: string) =>
  clips.some((item) => item.id === id) || sounds.some((item) => item.id === id) || captions.some((item) => item.id === id)
const unused = (cut: Items, id: string) => (uses(cut, id) ? fail('片段 ID 已存在') : id)
/** A subtitle file can hold thousands of cues. Look up the ids already in use once per import. */
export function timelineIds(cut: Items, prefix: string): () => string {
  const used = new Set<string>()
  for (const items of [cut.clips, cut.sounds, cut.captions]) for (const item of items) used.add(item.id)
  let index = 0
  return () => {
    while (used.has(`${prefix}-${++index}`)) continue
    return `${prefix}-${index}`
  }
}

/** The first of `prefix-1`, `prefix-2` and so on that nothing in `cut` has. */
export function nextTimelineId(cut: Items, prefix: string): string {
  const first = `${prefix}-1`
  return uses(cut, first) ? timelineIds(cut, prefix)() : first
}

/**
 * Refuses an `item` of which nothing is in its file, and one that goes on for longer after the file has ended than it did as
 * `was`: the version a clip plays may be too short for it.
 */
function sourceWindow(cut: Cut, item: SourceWindow, was?: SourceWindow) {
  nonnegative(item.inFrame, '素材入点不能小于零')
  positive(item.frames)
  if (framesLeft(item, cut.fps) < 1 || shortBy(item, cut.fps) > (was ? shortBy(was, cut.fps) : 0)) fail('源素材余量不足')
}

/** How many frames after the clip or the sound `id` something begins, when it stands on that. */
const after = ({ start }: { start: SoundClip['start'] }, id: string) =>
  typeof start !== 'number' && start[0] === id ? start[1] : undefined

/** `cut` with everything that stands on the clip `id` without belonging to it at `to(n)` instead of `n` frames after it. */
function moved(cut: Cut, id: string, to: (n: number) => CutPlace): Cut {
  const move = <T extends { start: SoundClip['start'] }>(value: T): T => {
    const n = tied(value.start) ? undefined : after(value, id)
    return n === undefined ? value : { ...value, start: to(n) }
  }
  return { ...cut, sounds: cut.sounds.map(move), captions: cut.captions.map(move) }
}

/**
 * `item` from `by` frames later in its file, or sooner, and `frames` long. A still looks the same at any time, and a clip's
 * own sound goes by its place. Going back undoes going forward, and takes one frame of the file more where that ends too soon.
 */
function later<T extends Partial<SourceWindow> & { frames: number }>(cut: Cut, item: T, by: number, frames: number): T {
  const next = { ...item, frames }
  if (!item.source || item.source.kind === 'image') return next
  const { inFrame: start = 0, speed = 1, retime } = item
  // lengthFrom counts the longest handle in whole source frames.
  const edge = by < 0 && inPointAfter({ inFrame: 0, speed }, 1 - by) > start
  if (retime || (!edge && !Number.isInteger(by * speed))) {
    Object.assign(next, sliceRetime({ inFrame: start, speed, retime, frames: item.frames }, by, frames))
    if (next.retime && !Object.keys(next.retime).length) delete next.retime
    return next
  }
  const inFrame = start + Math.sign(by) * inPointAfter({ inFrame: 0, speed }, Math.abs(by))
  return { ...next, inFrame: by < 0 && !fitsSource({ ...next, inFrame }, cut.fps) ? inFrame - 1 : inFrame }
}

/** `cut` with `next` for the sound of its id, and what is said in that at the frame `to(n)` of it, which was at `n`. */
function withSound(cut: Cut, next: SoundClip, to: (n: number) => number): Cut {
  const captions = cut.captions.map((caption) => {
    const n = after(caption, next.id)
    if (n === undefined) return caption
    const from = to(n)
    const start: CutPlace = [next.id, from]
    // Of words at another speed something is left, however short they are.
    const frames = caption.frames && Math.max(1, to(n + caption.frames) - from)
    if (frames === caption.frames || (!caption.positions?.length && !caption.timings?.length)) return { ...caption, start, frames }
    const { lead = 0 } = caption
    // Lead and trail are display padding, not part of the recording being played faster.
    const retime = (frame: number) => {
      const local = frame - lead
      if (local <= 0) return frame
      return local >= caption.frames ? frame + frames - caption.frames : lead + to(n + local) - from
    }
    return { ...caption, start, frames, ...scaleCaption(caption, captionDuration(caption) + frames - caption.frames, retime) }
  })
  return { ...cut, sounds: cut.sounds.map((sound) => (sound.id === next.id ? next : sound)), captions }
}

/** Whether a sound plays what its clip does, and not another file, or at another speed. */
const ofClip = ({ source, speed = 1 }: SoundClip, clip: FilmClip) =>
  !source || (source.asset === clip.source?.asset && speed === clip.speed)

/** The place of a sound that belongs to the clip `id`. One without a file is that clip's own. */
const tie = ({ source }: Pick<SoundClip, 'source'>, id: string, n: number, keeps: 'cut' | 'picture' | 'apart'): SoundClip['start'] =>
  source ? [id, n, keeps] : [id, n, keeps, 'own']

type Laid = Pick<ReturnType<typeof laidOut>, 'clips' | 'sounds'>
/** Which ends of a sound. */
interface Ends {
  start: boolean
  end: boolean
}

/** A sound with the frame its place asks for, it as the timeline shows it, which a person moves or trims, and its clip. */
function soundAt(cut: Cut, id: string) {
  const laid = laidOut({ ...cut, captions: [] })
  const { item: sound, start, drawn: shown } = laid.sounds.get(id) ?? fail('找不到声音片段')
  return { sound, start, shown, clip: laid.clips.get(tied(sound.start)?.[0] ?? ''), laid }
}

/**
 * The sounds that begin, and those that end, where one of the clip beside theirs ends or begins, elsewhere than at the cut, as in
 * a J- or L-cut. Both lie on one track, or both are their clips' own.
 */
function joints({ clips, sounds }: Laid) {
  const joined = { start: new Set<string>(), end: new Set<string>() }
  const linked = [...sounds.values()].flatMap(({ item, played }) => {
    const [id, , keeps] = tied(item.start) ?? []
    return played && id !== undefined && keeps !== 'apart' ? { item, played, id } : []
  })
  const on = Map.groupBy(linked, ({ id }) => id)
  const playing = [...clips.values()].filter((clip) => !clip.excluded)
  for (const [i, clip] of playing.entries())
    for (const left of on.get(clip.id) ?? [])
      for (const right of on.get(playing[i + 1]?.id ?? '') ?? []) {
        if (endOf(left.played) !== right.played.start || right.played.start === endOf(clip)) continue
        if (left.item.track !== right.item.track && !(ofClip(left.item, clip) && ofClip(right.item, playing[i + 1]!))) continue
        joined.end.add(left.item.id)
        joined.start.add(right.item.id)
      }
  return joined
}

/**
 * `cut`, which was laid out as `before` until a person put the `ends` of the sound `id` where they are, or took something out,
 * with what those ends keep to. One at its clip's own or outside the clip goes with the cut, and so does one that meets a sound
 * of the clip beside it. Any other stays with the picture, and so does the end of another file outside the clip: what is said
 * in it is not cut off because it goes on longer. An end that meets another now, or no longer does, is decided with that, but on
 * a locked track.
 */
function decided(cut: Cut, before: Laid, id?: string, ends?: Ends): Cut {
  const laid = laidOut({ ...cut, captions: [] })
  const [was, is] = [joints(before), joints(laid)]
  const sounds = cut.sounds.map((sound): SoundClip => {
    const [on = '', n = 0, keeps] = tied(sound.start) ?? []
    const clip = laid.clips.get(on)
    const changed = (end: 'start' | 'end') => was[end].has(sound.id) !== is[end].has(sound.id) && !cut.locked.includes(sound.track)
    const by = sound.id === id ? ends! : { start: changed('start'), end: changed('end') }
    if (!clip || !keeps || keeps === 'apart' || (!by.start && !by.end)) return sound
    const { cutEnd, ...rest } = sound
    const past = n + sound.frames - clip.frames
    const first = by.start ? n <= 0 || is.start.has(sound.id) : keeps === 'cut'
    const last = by.end ? past === 0 || (past > 0 && ofClip(sound, clip)) || is.end.has(sound.id) : cutEnd
    return { ...rest, start: tie(sound, on, n, first ? 'cut' : 'picture'), ...(last && { cutEnd: true }) }
  })
  return { ...cut, sounds }
}

/**
 * `cut` with `next` for the sound `was`, of which a person has just put those `ends` where they are: it begins at the frame `at`,
 * and belongs to `clip` or to none. What was said at the frame `skip` is said at the beginning now.
 */
function put(
  cut: Cut,
  was: Pick<ReturnType<typeof soundAt>, 'sound' | 'laid'>,
  { cutEnd, ...next }: SoundClip,
  at: number,
  clip: PlayedClip | undefined,
  skip: number,
  ends: Ends = { start: true, end: true },
): Cut {
  const placed = (start: SoundClip['start'], end = false) =>
    withSound(cut, { ...next, start, ...(end && { cutEnd: true }) }, (n) => n - skip)
  // One that begins before the cut keeps its place until its start is put somewhere.
  if (!clip) return decided(placed(at < 0 ? next.start : at), was.laid)
  const stop = endOf(clip)
  const apart = at + next.frames <= clip.start ? clip.start : at >= stop ? stop : undefined
  if (apart !== undefined) return decided(placed(tie(next, clip.id, at - apart, 'apart')), was.laid)
  const kept = tied(was.sound.start)?.[2] ?? 'apart'
  if (kept === 'apart') ends = { start: true, end: true }
  const start = tie(next, clip.id, at - clip.start, ends.start || kept === 'apart' ? 'cut' : kept)
  return decided(placed(start, cutEnd), was.laid, next.id, ends)
}

/**
 * `cut` with `next` for the clip at `index`, which begins `by` frames later than it did, and with what belongs to it. A start or
 * an end of the cut keeps its distance from the clip's own, one of the picture stays with that. Where this leaves nothing of a
 * sound or a caption, it is still there, and heard again once its picture is back.
 *
 * What plays the clip's own file changes speed with it, another file never does. What else stood `n` frames after the clip's start
 * is at `others(n)`, or with its picture.
 */
function withClip(cut: Cut, index: number, next: FilmClip, by: number, others?: (n: number) => number): Cut {
  sourceWindow(cut, next, cut.clips[index]!)
  return carrying(cut, index, next, by, others)
}

function carrying(cut: Cut, index: number, next: FilmClip, by: number, others?: (n: number) => number): Cut {
  const clip = cut.clips[index]!
  const slower = clip.speed / next.speed
  const grown = next.frames - clip.frames
  const place = others ?? ((n: number) => (n < clip.frames ? nearest(n * slower) : n + grown))
  // By how much sooner the picture comes, for what plays at `speed`. Counted from the beginning of the file, so that many small
  // slips are as good as one.
  const sooner = (speed: number) =>
    clip.source?.kind === 'video'
      ? nearest((sourceStart(next) * speed) / clip.speed) - nearest((sourceStart(clip) * speed) / clip.speed)
      : nearest(by * speed)
  const withPicture = (n: number) => nearest((n - sooner(1)) * slower)
  const changed = moved({ ...cut, clips: replaceAt(cut.clips, index, next) }, clip.id, (n) => [clip.id, place(n)])
  return cut.sounds.reduce((result, sound) => {
    const [id, n, keeps] = tied(sound.start) ?? []
    if (id !== clip.id || n === undefined || keeps === 'apart') return result
    const { source, inFrame = 0, speed = 1, cutEnd } = sound
    const own = ofClip(sound, clip)
    const from = keeps === 'cut' ? n : withPicture(n)
    /** Where in it now is what was at its frame `k`. */
    const to = (k: number) => (own || slower === 1 ? withPicture(n + k) - from : k)
    const frames = cutEnd ? n + sound.frames + grown - from : to(sound.frames)
    const passed = own && slower !== 1 ? inPointAfter(next, from) - inPointAfter(clip, n) : keeps === 'cut' ? sooner(speed) : 0
    const slice = source && by && keeps === 'cut' && slower === 1 && frames > 0 && (sound.retime || !Number.isInteger(by * speed))
    const carried: SoundClip = {
      ...(slice ? later(cut, sound, by, frames) : sound),
      ...(source && !slice && { inFrame: inFrame + passed, speed: own ? next.speed : speed }),
      start: tie(sound, id, from, keeps!),
      // Of what is heard over the picture something is left at any speed. Between a cut and the picture there may be nothing.
      frames: slower !== 1 && sound.frames > 0 && keeps === 'picture' && !cutEnd ? Math.max(1, frames) : frames,
    }
    return withSound(result, carried, to)
  }, changed)
}

/** Where `clip` is in each version of its shot at its frame `n`, for what begins there and goes on in a version still to come. */
function versionsFrom(clip: FilmClip, n: number): Pick<FilmClip, 'from' | 'trims'> {
  const { shotId, from = 0, trims } = clip
  if (shotId === undefined) return {}
  const shift = sliceRetime(clip, n, clip.frames - n).inFrame - clip.inFrame
  const later = (inFrame: number) => inFrame + shift
  return {
    from: later(from),
    ...(trims && { trims: Object.fromEntries(Object.entries(trims).map(([file, inFrame]) => [file, later(inFrame)])) }),
  }
}

/** `clip`, a shot's, with `source`, from where it was trimmed to in that. It begins where it does now once it has its own again. */
function playing(cut: Cut, clip: FilmClip, source: FilmSource | undefined): FilmClip {
  const { source: _, ...rest } = clip
  const trims = trimsOf(clip, cut.fps)
  const next = { ...rest, ...(trims && { trims }) }
  return { ...next, ...(source && { source }), inFrame: inPointIn(next, source, cut.fps) }
}

/** `cut` with the clip at `left` ending `by` frames later, and the one at `right` beginning as much later. Nothing else moves. */
function rolled(cut: Cut, left: number, right: number, by: number): Cut {
  const [ending, beginning] = [cut.clips[left]!, cut.clips[right]!]
  if (ending.frames + by < 1 || beginning.frames - by < 1) fail('相邻镜头至少保留一帧')
  const longer = withClip(cut, left, { ...ending, frames: ending.frames + by }, 0, (n) => n)
  return withClip(longer, right, later(cut, beginning, by, beginning.frames - by), by, (n) => n - by)
}

/** Problems stay visible. Export decides which of these block a given preset. */
export function cutProblems(cut: PlayedCut): CutProblem[] {
  const picture = pictureLength(cut)
  return [
    ...cut.sounds
      .filter((sound) => endOf(sound) > picture)
      .map((sound) => ({ kind: 'audio-overflow' as const, id: sound.id, end: endOf(sound), pictureEnd: picture })),
    ...cut.captions
      .filter((caption) => endOf(caption) > picture)
      .map((caption) => ({ kind: 'caption-overflow' as const, id: caption.id, end: endOf(caption), pictureEnd: picture })),
  ]
}

/** A protected picture blocks the same edits as a locked picture track, including ripples from earlier shots. */
export function changedLock(before: Cut, after: Cut): Track | undefined {
  return protectedChange(before, after) ? 'picture' : changedTrack(before, after)
}

/** The first track locked in `before` on which `after` holds something else, or the same at another time. */
function changedTrack(before: Cut, after: Cut): Track | undefined {
  if (!before.locked.length) return
  const [was, now] = [before, after].map((cut) => {
    const { clips, sounds, captions } = laidOut(cut)
    // A split makes the sound of a caption the half that its words are in. That it is of one stays, as it is shown and has the
    // caption follow it.
    const shown = [...sounds.values(), ...captions.values()].map(({ drawn, played }) => ({
      ...drawn,
      soundId: 'soundId' in drawn && drawn.soundId !== undefined,
      out: !played,
    }))
    return (track: Track) => {
      if (track === 'picture') return [[...clips.values()], cut.overlays ?? [], cut.adjustments ?? []]
      const visible = shown.filter((item) => ('track' in item ? item.track : 'captions') === track)
      if (track === 'captions') {
        const hidden = cut.captions.filter((caption) => !captions.has(caption.id))
        return [visible, hidden, cut.captionStyle, cut.captionHeight, cut.captionSize]
      }
      return [visible, cut.sounds.filter((sound) => sound.track === track && !sounds.has(sound.id))]
    }
  })
  return before.locked.find((track) => !equal(was!(track), now!(track)))
}

export const lockText = (track: Track): string =>
  track === 'picture' ? '画面轨已锁定' : track === 'captions' ? '字幕轨已锁定' : '声音轨已锁定'

/** `cut` without the clips `gone` and what ends with them, as in a cut that leaves them out. What comes after closes up. */
function withoutClips(cut: Cut, gone: ReadonlySet<string>): Cut {
  // What the cut plays without them says what goes with them, and where the rest begins from now on.
  const without = laidOut({ ...cut, clips: cut.clips.map((clip) => (gone.has(clip.id) ? { ...clip, excluded: true } : clip)) })
  const on = ({ start }: { start: SoundClip['start'] }, ids: ReadonlySet<string>) => typeof start !== 'number' && ids.has(start[0])
  const sounds = cut.sounds.flatMap((sound) => {
    const laid = without.sounds.get(sound.id)
    return !on(sound, gone) ? sound : laid?.played ? { ...sound, start: laid.start } : []
  })
  const lost = new Set([...gone, ...cut.sounds.map(({ id }) => id)])
  for (const { id } of sounds) lost.delete(id)
  const captions = cut.captions.flatMap((caption) => {
    const laid = without.captions.get(caption.id)
    if (!lost.has(caption.soundId ?? '') && !on(caption, lost)) return caption
    return laid?.played ? { ...caption, start: laid.start } : []
  })
  return decided({ ...cut, clips: cut.clips.filter(({ id }) => !gone.has(id)), sounds, captions }, laidOut(cut))
}

/** What is said in a shot: the files its cards made of it, and its words. */
export interface Said {
  voices: ReadonlySet<string>
  words: ReadonlySet<string>
}

/**
 * `cut` without the clips of `shots`, and without what is said in them, wherever that lies. It is the same object when it has
 * none of either.
 */
export function withoutShots(cut: Cut, shots: ReadonlySet<string>, { voices, words }: Said): Cut {
  const clips = new Set(cut.clips.flatMap(({ id, shotId }) => (shotId !== undefined && shots.has(shotId) ? id : [])))
  const sounds = new Set(cut.sounds.flatMap(({ id, source }) => (source && voices.has(source.asset) ? id : [])))
  if (!clips.size && !sounds.size) return cut
  const before = settled(cut)
  const laid = laidOut(before)
  const over = [...clips].map((id) => laid.clips.get(id)!)
  const isSaid = ({ id, text, soundId = '', start }: Caption) => {
    if (sounds.has(soundId) || (typeof start !== 'number' && sounds.has(start[0]))) return true
    const at = laid.captions.get(id)?.drawn.start ?? -1
    return words.has(text.trim()) && over.some((clip) => at >= clip.start && at < endOf(clip))
  }
  const silent = {
    ...before,
    sounds: before.sounds.filter(({ id }) => !sounds.has(id)),
    captions: before.captions.filter((caption) => !isSaid(caption)),
  }
  return settled(withoutClips(silent, clips))
}

/**
 * `cut` with the clip `id`, a shot's, `frames` long, as the storyboard says. Of a version too short for that it begins as much
 * sooner as it can, and then holds the last picture, as in a cut that nobody has edited.
 */
export function withFrames(cut: Cut, id: string, frames: number): Cut {
  const before = settled(cut)
  const [clip, index] = item(before.clips, id, '画面片段')
  const trims = trimsOf(clip, cut.fps)
  const longer = { ...clip, ...(trims && { trims }), frames }
  return settled(carrying(before, index, { ...longer, inFrame: inPointIn(longer, clip.source, cut.fps) }, 0))
}

/**
 * `withFrames` for `clip` as it is: what was cut off its beginning stays off. Where its version is too short to go on from
 * there, it keeps that and holds the last picture.
 */
function withLonger(cut: Cut, clip: FilmClip, frames: number): Cut {
  const longer = withFrames(cut, clip.id, frames)
  if (item(longer.clips, clip.id, '画面片段')[0].inFrame === clip.inFrame) return longer
  const before = settled(cut)
  const { follows: _, ...kept } = clip
  const index = before.clips.findIndex(({ id }) => id === clip.id)
  return settled(carrying(before, index, { ...kept, frames }, 0))
}

/**
 * `cut` once the shot `next` is one with `first`, which was before it. What is heard and written over the clips of `next` goes to
 * the last clip of `first`, behind what that has. The clip gets as long as this needs, and at most as long as they were together.
 * Where no clip of `first` plays, those of `next` are the joined shot's, and go on playing what they do.
 */
export function withJoined(cut: Cut, first: string, next: string): Cut {
  const gone = new Set(cut.clips.flatMap(({ id, shotId }) => (shotId === next ? id : [])))
  if (!gone.size) return cut
  const others = cut.clips.filter(({ id }) => !gone.has(id))
  const on = others.findLast(({ shotId, excluded }) => shotId === first && !excluded)
  if (!on) {
    const keeping = ({ follows, ...clip }: FilmClip) => ({ ...clip, ...(follows && !clip.source && { follows }), shotId: first })
    return { ...cut, clips: cut.clips.map((clip) => (gone.has(clip.id) ? keeping(clip) : clip)) }
  }
  const behind = cut.clips.filter(({ id }) => gone.has(id))
  const before = settled({ ...settled(cut), clips: others.toSpliced(others.indexOf(on) + 1, 0, ...behind) })
  const { clips, sounds, captions } = laidOut(before)
  const { start } = clips.get(on.id)!
  const over = [...clips.values()].filter(({ id, excluded }) => gone.has(id) && !excluded)
  const moving = [...sounds.values(), ...captions.values()].filter(
    ({ item, played }) => played && over.some(({ id }) => typeof item.start !== 'number' && item.start[0] === id),
  )
  const linked = moving.flatMap(({ item: { id, start } }) => (tied(start) ? id : []))
  const most = over.reduce((frames, clip) => frames + clip.frames, on.frames)
  const frames = Math.min(most, Math.max(on.frames, ...moving.map(({ drawn }) => endOf(drawn) - start)))
  const free = linked.reduce((cut, sound) => applied(cut, { type: 'unlinkSound', sound }), before)
  const longer = over.reduce((cut, clip) => moved(cut, clip.id, (n) => [on.id, clip.start - start + n]), withLonger(free, on, frames))
  const joined = settled(withoutClips(longer, gone))
  return settled(linked.reduce((cut, sound) => applied(cut, { type: 'linkSound', sound, clip: on.id }), joined))
}

/** Applies one non-destructive, frame-accurate editorial operation. */
export function editCut(cut: Cut, action: EditAction): Cut {
  if (hasLayerClocks(cut, true)) fail('请用支持多轨与变速剪辑的版本编辑此时间线')
  const before = settled(cut)
  const edited = applied(before, action)
  // A clip whose own sound was put elsewhere, or deleted, stays silent.
  const [was, is] = [detached(before), detached(edited)]
  const clips = edited.clips.map((clip) => (was.has(clip.id) && !is.has(clip.id) ? { ...clip, volume: 0 } : clip))
  const next = settled({ ...edited, clips })
  return changedLock(before, next) ? fail('轨道已锁定') : next
}

/** `cut` after `action`, with a frame of the cut for the place of what a person has put somewhere. */
function applied(cut: Cut, action: EditAction): Cut {
  if (action.type === 'split') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    const at = positive(action.at, '切点必须在镜头内')
    if (clip.excluded || at >= clip.frames) fail('切点必须在镜头内')
    const left = { ...clip, frames: at }
    // A transition belongs to the incoming edge. The right piece begins within the same source, not a new shot.
    const right = {
      ...later(cut, clip, at, clip.frames - at),
      ...versionsFrom(clip, at),
      id: unused(cut, action.nextId),
      transition: 'cut' as const,
      transitionFrames: 0,
      ...(detached(cut).has(clip.id) && { volume: 0 }),
    }
    sourceWindow(cut, right, clip)
    let made = 0
    const fresh = () => {
      for (;;) {
        const id = `${right.id}-${++made}`
        if (!uses(cut, id)) return id
      }
    }
    // Sounds of the clip are cut with it. Everything else goes to the half under its start.
    const halves = new Map<string, SoundClip>()
    const sounds = cut.sounds.flatMap((sound): SoundClip | SoundClip[] => {
      const [on, n = 0, keeps = 'cut'] = tied(sound.start) ?? []
      if (on !== clip.id) return sound
      const from = keeps === 'apart' ? 0 : at
      if (n >= from) return { ...sound, start: tie(sound, right.id, n - from, keeps) }
      if (keeps === 'apart' || n + sound.frames <= at) return sound
      const start = tie(sound, right.id, 0, 'cut')
      const half: SoundClip = { ...later(cut, sound, at - n, n + sound.frames - at), id: fresh(), start, fadeIn: 0 }
      halves.set(sound.id, half)
      return [{ ...sound, frames: at - n, cutEnd: true, fadeOut: 0 }, half]
    })
    // A caption goes with its words. One across the cut stands on both halves, each with all of its words and as far as they are
    // heard there, so that it is whole again with its sound. On a track that is locked or not in sync it stays as it is, on the half
    // that has more of its words.
    const parted = cut.sync.includes('captions') && !cut.locked.includes('captions')
    const free = cut.sync.includes('captions') ? undefined : laidOut(cut)
    const captions = cut.captions.flatMap((caption): Caption | Caption[] => {
      const half = halves.get(caption.soundId ?? '')
      if (!half) return caption
      const first = cut.sounds.find((sound) => sound.id === caption.soundId)!.frames - half.frames
      if (free && typeof caption.start === 'number') {
        // A prior split or a J-cut can leave some of the phrase outside the audible window.
        const voice = free.sounds.get(caption.soundId!)
        const shown = free.captions.get(caption.id)?.drawn
        if (!voice || !shown) return caption
        const boundary = voice.start + first
        const from = Math.max(voice.drawn.start, shown.start)
        const to = Math.min(endOf(voice.drawn), endOf(shown))
        return to - boundary > boundary - from ? { ...caption, soundId: half.id } : caption
      }
      const n = after(caption, caption.soundId!)
      if (n === undefined) return caption
      const { lead, trail, ...words } = caption
      const rest = { ...words, soundId: half.id, start: [half.id, n - first] as [string, number], ...(trail && { trail }) }
      if (n >= first) return { ...rest, ...(lead && { lead }) }
      const [before, over] = [first - n, n + caption.frames - first]
      if (over <= 0) return caption
      if (!parted && over > before) return { ...rest, start: [half.id, 0], frames: over, lead: before + (lead ?? 0) }
      if (!parted) return { ...caption, frames: before, trail: over + (trail ?? 0) }
      return [
        { ...words, ...(lead && { lead }) },
        { ...rest, id: fresh() },
      ]
    })
    const clips = [...cut.clips.slice(0, index), left, right, ...cut.clips.slice(index + 1)]
    return moved({ ...cut, clips, sounds, captions }, clip.id, (n) => (n < at ? [clip.id, n] : [right.id, n - at]))
  }
  if (action.type === 'rippleDelete') {
    const [clip] = item(cut.clips, action.clip, '画面片段')
    return withoutClips(cut, new Set([clip.id]))
  }
  if (action.type === 'trimStart') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    const by = clip.frames - positive(action.frames)
    return withClip(cut, index, later(cut, clip, by, action.frames), by, (n) => Math.max(Math.min(n, 0), n - by))
  }
  if (action.type === 'rippleTrim') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    return withClip(cut, index, { ...clip, frames: positive(action.frames) }, 0)
  }
  if (action.type === 'roll') {
    const [left, index] = item(cut.clips, action.left, '左侧画面')
    const right = cut.clips[index + 1]
    if (!right || left.excluded || right.excluded) fail('只能调整相邻的可用镜头')
    return rolled(cut, index, index + 1, integer(action.frames))
  }
  if (action.type === 'slip') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    const by = integer(action.frames)
    if (clip.source?.kind !== 'video') return cut
    return withClip(cut, index, { ...clip, inFrame: clip.inFrame + by }, 0, (n) => n)
  }
  if (action.type === 'slide') {
    const [, index] = item(cut.clips, action.clip, '画面片段')
    const three = cut.clips.slice(Math.max(0, index - 1), index + 2)
    if (three.length < 3 || three.some((clip) => clip.excluded)) fail('只能滑动中间的可用镜头')
    return rolled(cut, index - 1, index + 1, integer(action.frames))
  }
  if (action.type === 'setSpeed') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    const next = { ...clip, speed: withinSpeed(action.speed) }
    const frames = Math.min(nearest((clip.frames * clip.speed) / next.speed), framesLeft(next, cut.fps))
    return withClip(cut, index, { ...next, frames: Math.max(1, frames) }, 0)
  }
  if (action.type === 'moveClip') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    const to = nonnegative(action.to, '排序位置无效')
    if (to >= cut.clips.length) fail('排序位置无效')
    const clips = cut.clips.filter((_, i) => i !== index)
    clips.splice(to, 0, clip)
    return { ...cut, clips }
  }
  if (action.type === 'exclude') {
    const [{ excluded, ...clip }, index] = item(cut.clips, action.clip, '画面片段')
    return { ...cut, clips: replaceAt(cut.clips, index, (action.excluded ?? !excluded) ? { ...clip, excluded: true } : clip) }
  }
  if (action.type === 'replaceTake') {
    const [{ follows: _, ...clip }, index] = item(cut.clips, action.clip, '画面片段')
    if (action.source.kind === 'audio') fail('音频不能替换画面')
    // Another version of a shot begins where the clip was trimmed to in that, and holds its last picture when it is too short.
    const next = clip.shotId === undefined ? { ...clip, source: action.source } : playing(cut, clip, action.source)
    const left = action.ripple ? framesLeft(next, cut.fps) : Infinity
    if (left < 1) fail('源素材余量不足')
    if (clip.shotId === undefined) sourceWindow(cut, { ...next, frames: Math.min(next.frames, left) })
    const replaced = { ...cut, clips: replaceAt(cut.clips, index, next) }
    return left < Infinity ? withClip(replaced, index, { ...next, frames: left }, 0) : replaced
  }
  if (action.type === 'lockVersion') {
    const [{ follows, ...clip }, index] = item(cut.clips, action.clip, '画面片段')
    if (!clip.source) fail('镜头没有可锁定的版本')
    return follows ? { ...cut, clips: replaceAt(cut.clips, index, clip) } : cut
  }
  if (action.type === 'followShot') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    if (clip.shotId === undefined) fail('片段不属于任何镜头')
    if (clip.follows) return cut
    return { ...cut, clips: replaceAt(cut.clips, index, playing(cut, { ...clip, follows: true }, action.source)) }
  }
  if (action.type === 'cutToSource') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    return withClip(cut, index, { ...clip, frames: Math.min(clip.frames, framesLeft(clip, cut.fps)) }, 0)
  }
  if (action.type === 'detachAudio') {
    const [clip] = item(cut.clips, action.clip, '画面片段')
    if (clip.excluded) fail('不能分离已排除镜头')
    if (clip.source?.kind !== 'video') fail('镜头没有可分离原声')
    const laid = laidOut(cut)
    const linked = cut.sounds.filter((sound) => tied(sound.start)?.[0] === clip.id)
    if (linked.some(({ id, source }) => (source ? source.asset === clip.source!.asset : laid.sounds.has(id)))) fail('镜头原声已分离')
    // One of which edits have left nothing can't be reached in the timeline. It is there again, with its words.
    const lost = linked.find(({ source }) => !source)
    if (!lost && clip.volume === 0) fail('镜头已静音')
    const over = laid.clips.get(clip.id)!
    const heard = [...laid.sounds.values()].flatMap(({ played }) => played ?? [])
    const vacant = [...(lost ? [lost.track] : []), ...audioTracks].filter(
      (track) => !heard.some((sound) => sound.track === track && sound.start < endOf(over) && endOf(sound) > over.start),
    )
    const track: SoundClip['track'] | undefined = vacant.find((candidate) => !cut.locked.includes(candidate))
    if (track === undefined) fail(vacant.length ? '轨道已锁定' : '当前时间没有可用音轨')
    const whole = { track: track!, start: tie({}, clip.id, 0, 'cut'), frames: clip.frames, cutEnd: true } as const
    if (lost) return withSound(cut, { ...lost, ...whole }, (n) => n + intoClip(tied(lost.start)!, clip))
    const sound: SoundClip = { ...whole, id: unused(cut, action.nextId), volume: clip.volume, fadeIn: 0, fadeOut: 0 }
    return { ...cut, sounds: [...cut.sounds, sound] }
  }
  if (action.type === 'addSound') {
    unused(cut, action.sound.id)
    nonnegative(action.sound.start)
    sourceWindow(cut, action.sound)
    return { ...cut, sounds: [...cut.sounds, action.sound] }
  }
  if (action.type === 'replaceSound') {
    const was = soundAt(cut, action.sound)
    const { sound, start, shown, clip } = was
    const { source } = action
    if (source.kind !== 'audio') fail('只能更换音频素材')
    if (source.asset === sound.source?.asset) return cut
    const frames = framesLeft({ source, inFrame: 0 }, cut.fps)
    if (frames < 1 || frames === Infinity) fail('素材没有可用时长')
    const { retime: _, ...original } = sound
    const replaced = put(cut, was, { ...original, source, inFrame: 0, frames, speed: 1 }, shown.start, clip, shown.start - start)
    const captions = replaced.captions.map((caption) => (caption.soundId === sound.id ? { ...caption, review: true } : caption))
    return { ...replaced, captions }
  }
  if (action.type === 'moveSound' || action.type === 'linkSound' || action.type === 'unlinkSound') {
    const was = soundAt(cut, action.sound)
    const { sound, start, shown, clip } = was
    const { source, inFrame, speed, frames } = {
      ...shown,
      ...(action.type === 'moveSound' && action.inFrame !== undefined && { inFrame: action.inFrame }),
    }
    const at = action.type === 'moveSound' ? nonnegative(action.start) : shown.start
    const target =
      action.type === 'moveSound' ? clip?.id : action.type === 'linkSound' ? item(cut.clips, action.clip, '画面片段')[0].id : undefined
    if (at === shown.start && inFrame === shown.inFrame && target === clip?.id) return cut
    sourceWindow(cut, { ...shown, inFrame })
    if (!source && target !== clip?.id) fail('声音缺少素材')
    // A clip's own sound heard at another time is no longer in step with it, and gets what says so.
    const next = { ...sound, ...(source && { source, inFrame, speed }), ...(shown.retime && { retime: shown.retime }), frames }
    const skip = shown.start - start + nearest((inFrame - shown.inFrame) / speed)
    return put(cut, was, next, at, was.laid.clips.get(target ?? ''), skip)
  }
  if (action.type === 'trimSound') {
    const was = soundAt(cut, action.sound)
    const { sound, start, shown, clip } = was
    const from = nonnegative(action.start ?? shown.start)
    const to = from + positive(action.frames ?? endOf(shown) - from)
    sourceWindow(cut, later(cut, shown, from - shown.start, to - from))
    // An end that is not trimmed stays, with what of it is not heard.
    const ends = { start: from !== shown.start, end: to !== endOf(shown) }
    const skip = ends.start ? from - start : 0
    const next = later(cut, sound, skip, (ends.end ? to : start + sound.frames) - start - skip)
    return put(cut, was, next, start + skip, clip, skip, ends)
  }
  if (action.type === 'deleteSound') {
    const [sound] = item(cut.sounds, action.sound, '声音片段')
    const laid = laidOut(cut)
    const clip = laid.clips.get(typeof sound.start === 'number' ? '' : sound.start[0])
    const left: Cut = {
      ...cut,
      sounds: cut.sounds.filter((other) => other !== sound),
      captions: cut.captions.flatMap((caption) => {
        if (caption.soundId !== sound.id && after(caption, sound.id) === undefined) return caption
        const shown = laid.captions.get(caption.id)?.drawn
        if (!shown) return []
        const { soundId: _gone, ...free } = shown
        return { ...free, start: clip ? [clip.id, free.start - clip.start] : free.start, review: true }
      }),
    }
    return decided(left, laid)
  }
  if (action.type === 'addCaption') {
    unused(cut, action.caption.id)
    nonnegative(action.caption.start)
    if (!action.caption.text.trim()) fail('字幕不能为空')
    return { ...cut, captions: [...cut.captions, action.caption] }
  }
  if (action.type === 'moveCaption' || action.type === 'trimCaption' || action.type === 'writeCaption') {
    const [caption, index] = item(cut.captions, action.caption, '字幕片段')
    const { played, drawn } = laidOut(cut).captions.get(caption.id) ?? fail('找不到字幕片段')
    const write = action.type === 'writeCaption'
    // What a person puts right is what is shown of it. One that is left out keeps its place.
    const { review: _, ...shown } = write && !played ? caption : drawn
    if (write) {
      if (shown.text !== action.text) delete shown.timings
      return { ...cut, captions: replaceAt(cut.captions, index, { ...shown, text: action.text }) }
    }
    const start = nonnegative(action.start ?? drawn.start)
    const frames = action.type === 'moveCaption' ? drawn.frames : positive(action.frames ?? endOf(drawn) - start)
    const keys = action.type === 'trimCaption' ? sliceCaption(drawn, start - drawn.start, frames) : {}
    return { ...cut, captions: replaceAt(cut.captions, index, { ...shown, ...keys, start, frames }) }
  }
  const { shown, laid } = soundAt(cut, action.sound)
  const picture = pictureLength(cut)
  if (action.fix === 'moveEarlier') {
    const latest = nonnegative(picture - shown.frames, '画面长度不足以容纳这段声音')
    return applied(cut, { type: 'moveSound', sound: action.sound, start: Math.min(shown.start, latest) })
  }
  const missing = endOf(shown) - picture
  if (missing <= 0) return cut
  const last = cut.clips.findLastIndex((clip) => !clip.excluded)
  if (last === -1) fail('没有可延长的画面')
  const { id, frames } = cut.clips[last]!
  const ending = { ...cut.clips[last]!, frames: frames + missing }
  sourceWindow(cut, ending)
  // A sound of the clip that ends with it goes on with it. One that goes on past it is what the picture is made longer for.
  const sounds = cut.sounds.map((sound) => {
    const [on, n = 0] = tied(sound.start) ?? []
    return on === id && sound.cutEnd && n + sound.frames === frames ? { ...sound, frames: sound.frames + missing } : sound
  })
  const longer = { ...cut, clips: replaceAt(cut.clips, last, ending), sounds }
  // What lies behind the picture, at a distance from its end, stays where it is, and may be over that now.
  const over = { ...laid.clips.get(id)!, frames: ending.frames }
  return [...laid.sounds.values()].reduce((next, { item, start }) => {
    const [on, n = 0, keeps] = tied(item.start) ?? []
    return on === id && keeps === 'apart' && n >= 0 ? put(next, { sound: item, laid }, item, start, over, 0) : next
  }, longer)
}
