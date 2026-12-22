import { equal } from '@picreation/core'
import {
  audioTracks,
  fitsSource,
  framesLeft,
  inPointAfter,
  laidOut,
  pictureLength,
  placeAfter,
  playedCut,
  settled,
  sourceEnd,
  waits,
} from './timeline'
import type {
  Caption,
  Cut,
  CutPlace,
  DrawnSound,
  FilmClip,
  FilmSource,
  PlayedCaption,
  PlayedCut,
  PlayedSound,
  SoundClip,
  SourceWindow,
  Track,
} from './timeline'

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
  | { type: 'replaceTake'; clip: string; source: FilmSource; ripple?: boolean }
  | { type: 'detachAudio'; clip: string; nextId: string }
  | { type: 'addSound'; sound: Omit<PlayedSound, 'speed' | 'linked' | 'looseStart' | 'looseEnd'> & { speed?: number } }
  | { type: 'replaceSound'; sound: string; source: FilmSource }
  | { type: 'moveSound'; sound: string; start: number; inFrame?: number }
  | { type: 'linkSound'; sound: string; clip: string }
  | { type: 'unlinkSound'; sound: string }
  | { type: 'deleteSound'; sound: string }
  | { type: 'addCaption'; caption: PlayedCaption }
  | { type: 'moveCaption'; caption: string; start: number }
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

const endOf = (item: { start: number; frames: number }) => item.start + item.frames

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
const uses = ({ clips, sounds, captions }: Items, id: string) => [...clips, ...sounds, ...captions].some((value) => value.id === id)
const unused = (cut: Items, id: string) => (uses(cut, id) ? fail('片段 ID 已存在') : id)
/** The first of `prefix-1`, `prefix-2` and so on that nothing in `cut` has. */
export function nextTimelineId(cut: Items, prefix: string): string {
  for (let index = 1; ; index++) if (!uses(cut, `${prefix}-${index}`)) return `${prefix}-${index}`
}

function sourceWindow(cut: Cut, item: SourceWindow) {
  nonnegative(item.inFrame, '素材入点不能小于零')
  positive(item.frames)
  if (!fitsSource(item, cut.fps)) fail('源素材余量不足')
}

/** How many frames after the clip or the sound `id` something begins, when it stands on that. */
const after = ({ start }: { start: CutPlace }, id: string) => (typeof start !== 'number' && start[0] === id ? start[1] : undefined)

/** `cut` with everything that stands on the clip or the sound `id` at `to(n)` instead of `n` frames after it. */
function moved(cut: Cut, id: string, to: (n: number) => CutPlace): Cut {
  const move = <T extends { start: CutPlace }>(value: T): T => {
    const n = after(value, id)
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
  const inFrame = (item.inFrame ?? 0) + Math.sign(by) * inPointAfter({ inFrame: 0, speed: item.speed }, Math.abs(by))
  return { ...next, inFrame: by < 0 && !fitsSource({ ...next, inFrame }, cut.fps) ? inFrame - 1 : inFrame }
}

/** A sound, the frame its place asks for, and it as the timeline shows it, which is what a person moves or trims. */
function soundAt(cut: Cut, id: string) {
  const [sound] = item(cut.sounds, id, '声音片段')
  const { start, played, drawn } = laidOut(cut).sounds.get(id)!
  return { sound, start, shown: played ?? drawn }
}

/** `sound` with both ends where a person has put it, and no longer where an edit of its clip has left them. */
const placed = ({ looseStart: _start, looseEnd: _end, ...sound }: SoundClip): SoundClip => sound

/** `sound` as it is shown, with a file, an in-point and a speed of its own, which a clip's own sound has not. */
const written = (sound: SoundClip, { source, inFrame, speed, frames }: DrawnSound): SoundClip =>
  source ? { ...placed(sound), source, inFrame, speed, frames } : fail('声音缺少素材')

/**
 * `cut` with `next` for `sound`, which now begins `skip` frames later in what it played and takes `slower` times as long over
 * it. Its captions stay with their words: one whose words are cut off goes, one cut in two is shortened. Where nothing is cut
 * off, one that a person has begin before the sound or end after it still does.
 */
function withSound(cut: Cut, sound: SoundClip, next: SoundClip, skip: number, changed: boolean, slower = 1): Cut {
  // The frames of the sound at which it was first heard, at which it is now, and at which it ends.
  const begun = waits(sound)
  const first = skip + waits(next) / slower
  const last = skip + next.frames / slower
  // Less than a frame is only rounded at another speed.
  const cuts = (frames: number) => frames * slower >= 1
  const captions = cut.captions.flatMap((caption): Caption | Caption[] => {
    const n = after(caption, next.id)
    if (n === undefined) return changed && caption.soundId === next.id ? { ...caption, review: true } : caption
    const end = n + caption.frames
    const from = nearest(((cuts(first - begun) && end > begun ? Math.max(n, first) : n) - skip) * slower)
    const to = nearest(((cuts(sound.frames - last) && n < sound.frames ? Math.min(end, last) : end) - skip) * slower)
    if (to <= from) return []
    const review = (changed || to - from < caption.frames) && { review: true }
    return { ...caption, ...review, start: [next.id, from], frames: to - from }
  })
  return { ...cut, sounds: cut.sounds.map((other) => (other.id === next.id ? next : other)), captions }
}

/** `cut` without a sound and what is said in it. */
const withoutSound = (cut: Cut, id: string): Cut => ({
  ...cut,
  sounds: cut.sounds.filter((sound) => sound.id !== id),
  captions: cut.captions.filter((caption) => caption.soundId !== id && after(caption, id) === undefined),
})

/**
 * `cut` with `next` for the clip at `index`, which begins `by` frames later than it did, and with what is linked to it.
 *
 * The start and the end of a linked sound belong either to the cut or to the picture. One that lies at the clip's own or outside
 * the clip, or where a sound of the clip beside it goes on, as in a J- or L-cut, keeps its distance from the cut. Any other stays
 * with its picture. Where this puts it in such a place it is marked as loose, or it would be taken for a person's cut and never
 * come back. A loose start waits for the clip, a loose end rings out. A sound whose picture is gone goes.
 *
 * What plays the clip's own file changes speed with it. Another file keeps its speed, and is heard to its end unless it ends with
 * the clip. What else stood `n` frames after the clip's start is at `others(n)`, or with its picture.
 */
function withClip(cut: Cut, index: number, next: FilmClip, by: number, others?: (n: number) => number): Cut {
  sourceWindow(cut, next)
  const clip = cut.clips[index]!
  const slower = clip.speed / next.speed
  const apart = (n: number, slower: number) => (n < clip.frames ? nearest(n * slower) : next.frames + nearest((n - clip.frames) * slower))
  const place = others ?? ((n: number) => apart(n, slower))
  const changed = moved({ ...cut, clips: replaceAt(cut.clips, index, next) }, clip.id, (n) => [clip.id, place(n)])
  // By how much sooner the picture comes. Counted from the beginning of the file, so that many small slips are as good as one.
  const sooner = clip.source?.kind === 'video' ? nearest(next.inFrame / clip.speed) - nearest(clip.inFrame / clip.speed) : by
  const withPicture = (n: number) => nearest((n - sooner) * slower)
  const before = cut.clips.slice(0, index).findLast((other) => !other.excluded)
  const behind = cut.clips.slice(index + 1).find((other) => !other.excluded)
  const linked = cut.sounds.filter((sound) => sound.linked)
  /** Whether a sound of the clip before ends `n` frames after the cut, and one of the clip behind begins there. */
  const joinsStart = (n: number) =>
    linked.some((other) => before && !other.looseEnd && after(other, before.id) === n + before.frames - other.frames)
  const joinsEnd = (n: number) => linked.some((other) => behind && !other.looseStart && after(other, behind.id) === n)
  return linked.reduce((result, sound) => {
    const n = after(sound, clip.id)
    if (n === undefined) return result
    const { looseStart, looseEnd, ...rest } = sound
    const { source, inFrame = 0, speed = 1 } = sound
    const own = !source || (source.asset === clip.source?.asset && speed === clip.speed)
    const stretch = own ? slower : 1
    const end = n + sound.frames
    // Whether its start `n` frames after the clip's, and its end `n` frames after the clip's end, belong to the cut there.
    const cutStart = (n: number) => n <= 0 || joinsStart(n)
    const cutEnd = (n: number) => (own ? n >= 0 : n === 0) || joinsEnd(n)
    // Only heard before or after the picture, it keeps its distance from that.
    const outside = n >= clip.frames || end <= 0
    const freeStart = !outside && (looseStart ?? !cutStart(n))
    const freeEnd = !outside && (looseEnd ?? !cutEnd(end - clip.frames))

    let from = freeStart ? withPicture(n) : !outside && joinsStart(n) ? n : apart(n, stretch)
    // What begins over the picture still does, however it is rounded.
    if (freeStart && (by || slower !== 1)) from = Math.min(from, next.frames - 1)
    let to = !outside && joinsEnd(end - clip.frames) ? next.frames + end - clip.frames : apart(end, stretch)
    if (freeEnd) to = stretch === slower ? withPicture(end) : from + sound.frames
    const heard = outside ? from : Math.max(0, from)
    // At another speed all of its own sound is still there, however short.
    if (stretch !== 1) to = Math.max(to, heard + 1)
    const gone = to <= heard || (!outside && from >= next.frames)

    // What has a file of its own goes on playing the same outside the picture, and when only that changes its speed.
    const skip = source && (outside || stretch !== slower) ? 0 : sooner + from / slower - n
    // It keeps to the picture by frames of the file, unless it plays the same as before and only moves with it.
    const follows = own && !outside && (slower !== 1 || !freeStart)
    const window = source && {
      source,
      inFrame: inFrame + (follows ? inPointAfter(next, from) - inPointAfter(clip, n) : nearest(skip * speed)),
      speed: own ? next.speed : speed,
    }
    const frames = to - from
    if (gone || (window && (framesLeft(window, cut.fps) < 1 || sourceEnd({ ...window, frames }) <= 0)))
      return withoutSound(result, sound.id)
    const loose = {
      ...(freeStart && cutStart(from) && { looseStart: true as const }),
      ...(freeEnd && cutEnd(to - next.frames) && { looseEnd: true as const }),
    }
    const same = skip === 0 && frames === sound.frames && stretch === 1
    return withSound(result, sound, { ...rest, ...window, ...loose, start: [clip.id, from], frames }, skip, !same, stretch)
  }, changed)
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

/** The first track locked in `before` on which `after` holds something else, or the same at another time. */
export function changedLock(before: Cut, after: Cut): Track | undefined {
  const [was, now] = [before, after].map((cut) => {
    const { clips, sounds, captions } = laidOut(cut)
    const shown = [...sounds.values(), ...captions.values()].map(({ drawn, played }) => ({ ...drawn, out: !played }))
    return (track: Track) =>
      track === 'picture' ? [...clips.values()] : shown.filter((item) => ('track' in item ? item.track : 'captions') === track)
  })
  return before.locked.find((track) => !equal(was!(track), now!(track)))
}

/** Applies one non-destructive, frame-accurate editorial operation. */
export function editCut(cut: Cut, action: EditAction): Cut {
  const before = settled(cut)
  const next = settled(applied(before, action))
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
      id: unused(cut, action.nextId),
      transition: 'cut' as const,
      transitionFrames: 0,
    }
    // Sounds linked to the clip are cut with it. Everything else goes to the half under its start.
    const halves = new Map<string, SoundClip>()
    const sounds = cut.sounds.flatMap((sound): SoundClip | SoundClip[] => {
      const n = after(sound, clip.id)
      if (!sound.linked || n === undefined || n >= at || n + sound.frames <= at) return sound
      const id = nextTimelineId({ ...cut, sounds: [...cut.sounds, ...halves.values()] }, right.id)
      const { looseStart: _start, ...ending } = later(cut, sound, at - n, n + sound.frames - at)
      const half: SoundClip = { ...ending, id, start: [clip.id, at], fadeIn: 0 }
      halves.set(sound.id, half)
      const { looseEnd: _end, ...beginning } = sound
      return [{ ...beginning, frames: at - n, fadeOut: 0 }, half]
    })
    const laid = laidOut(cut)
    const captions = cut.captions.map((caption) => {
      const half = caption.soundId === undefined ? undefined : halves.get(caption.soundId)
      const { start } = laid.captions.get(caption.id)!
      return half && start >= laid.clips.get(clip.id)!.start + at ? { ...caption, soundId: half.id, start } : caption
    })
    const clips = [...cut.clips.slice(0, index), left, right, ...cut.clips.slice(index + 1)]
    return moved({ ...cut, clips, sounds, captions }, clip.id, (n) => (n < at ? [clip.id, n] : [right.id, n - at]))
  }
  if (action.type === 'rippleDelete') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    // What the cut plays without the clip says what goes with it, and where the rest begins from now on.
    const without = laidOut({ ...cut, clips: replaceAt(cut.clips, index, { ...clip, excluded: true }) })
    const sounds = cut.sounds.flatMap((sound) => {
      const { start, played } = without.sounds.get(sound.id)!
      return after(sound, clip.id) === undefined ? sound : played ? { ...sound, start } : []
    })
    const left = new Set(sounds.map((sound) => sound.id))
    const captions = cut.captions.flatMap((caption) => {
      const { start, played } = without.captions.get(caption.id)!
      const follows = [caption.soundId, ...(typeof caption.start === 'number' ? [] : [caption.start[0]])]
      if (!follows.some((id) => id === clip.id || (without.sounds.has(id!) && !left.has(id!)))) return caption
      return played ? { ...caption, start } : []
    })
    return { ...cut, clips: cut.clips.filter((_, i) => i !== index), sounds, captions }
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
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    if (action.source.kind === 'audio') fail('音频不能替换画面')
    const next = { ...clip, source: action.source }
    const left = action.ripple ? framesLeft(next, cut.fps) : Infinity
    if (left < 1) fail('源素材余量不足')
    if (left < Infinity) next.frames = left
    return withClip(cut, index, next, 0)
  }
  if (action.type === 'detachAudio') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    if (clip.excluded) fail('不能分离已排除镜头')
    if (clip.source?.kind !== 'video') fail('镜头没有可分离原声')
    if (clip.volume === 0) fail('镜头已静音')
    const { asset } = clip.source!
    if (cut.sounds.some((sound) => sound.linked && after(sound, clip.id) !== undefined && (sound.source?.asset ?? asset) === asset))
      fail('镜头原声已分离')
    const { clips, sounds } = playedCut(cut)
    const over = clips.find((played) => played.id === clip.id)!
    const vacant = audioTracks.filter(
      (track) => !sounds.some((sound) => sound.track === track && sound.start < endOf(over) && endOf(sound) > over.start),
    )
    const track: SoundClip['track'] | undefined = vacant.find((candidate) => !cut.locked.includes(candidate))
    if (track === undefined) fail(vacant.length ? '轨道已锁定' : '当前时间没有可用音轨')
    const sound: SoundClip = {
      id: unused(cut, action.nextId),
      track: track!,
      start: [clip.id, 0],
      frames: clip.frames,
      volume: clip.volume,
      fadeIn: 0,
      fadeOut: 0,
      linked: true,
    }
    return { ...cut, clips: replaceAt(cut.clips, index, { ...clip, volume: 0 }), sounds: [...cut.sounds, sound] }
  }
  if (action.type === 'addSound') {
    unused(cut, action.sound.id)
    nonnegative(action.sound.start)
    sourceWindow(cut, action.sound)
    return { ...cut, sounds: [...cut.sounds, action.sound] }
  }
  if (action.type === 'replaceSound') {
    const [sound, index] = item(cut.sounds, action.sound, '声音片段')
    if (action.source.kind !== 'audio') fail('只能更换音频素材')
    if (action.source.asset === sound.source?.asset) return cut
    const frames = framesLeft({ source: action.source, inFrame: 0 }, cut.fps)
    if (frames < 1 || frames === Infinity) fail('素材没有可用时长')
    // The new file is heard from its beginning, also where the one before waited for its clip.
    const wait = waits(sound)
    const start = placeAfter(sound.start, wait)
    const { captions } = moved(cut, sound.id, (n) => [sound.id, n - wait])
    return {
      ...cut,
      sounds: replaceAt(cut.sounds, index, { ...placed(sound), start, source: action.source, inFrame: 0, frames, speed: 1 }),
      captions: captions.map((caption) => (caption.soundId === sound.id ? { ...caption, review: true } : caption)),
    }
  }
  if (action.type === 'moveSound') {
    const { sound, start, shown } = soundAt(cut, action.sound)
    const inFrame = action.inFrame ?? shown.inFrame
    if (nonnegative(action.start) === shown.start && inFrame === shown.inFrame) return cut
    sourceWindow(cut, { ...shown, inFrame })
    // A clip's own sound heard at another time is no longer in step with it, and gets what says so.
    const own = shown.source ? written(sound, { ...shown, inFrame }) : placed(sound)
    const next = { ...own, start: sound.linked ? placeAfter(sound.start, action.start - start) : action.start }
    const slipped = nearest((inFrame - shown.inFrame) / shown.speed)
    return withSound(cut, sound, next, shown.start - start + slipped, inFrame !== shown.inFrame)
  }
  if (action.type === 'trimSound') {
    const { sound, start, shown } = soundAt(cut, action.sound)
    const from = nonnegative(action.start ?? shown.start)
    const frames = positive(action.frames ?? endOf(shown) - from)
    sourceWindow(cut, later(cut, shown, from - shown.start, frames))
    // A beginning that is not trimmed stays, with what of it lies before the cut.
    const skip = from === shown.start ? 0 : from - start
    const { looseStart, looseEnd, ...trimmed } = later(cut, sound, skip, from + frames - start - skip)
    // An end that a person has put somewhere belongs there.
    const next = {
      ...trimmed,
      ...(looseStart && from === shown.start && { looseStart }),
      ...(looseEnd && from + frames === endOf(shown) && { looseEnd }),
      start: placeAfter(sound.start, skip),
    }
    return withSound(cut, sound, next, skip, from !== shown.start || frames !== shown.frames)
  }
  if (action.type === 'linkSound') {
    const { sound, start, shown } = soundAt(cut, action.sound)
    const [clip] = item(cut.clips, action.clip, '画面片段')
    if (sound.linked && after(sound, clip.id) !== undefined) return cut
    const place: CutPlace = [clip.id, shown.start - laidOut(cut).clips.get(clip.id)!.start]
    return withSound(cut, sound, { ...written(sound, shown), start: place, linked: true }, shown.start - start, false)
  }
  if (action.type === 'unlinkSound') {
    const { sound, start, shown } = soundAt(cut, action.sound)
    const { linked, ...free } = written(sound, shown)
    if (!linked) return cut
    return withSound(cut, sound, { ...free, start: shown.start }, shown.start - start, false)
  }
  if (action.type === 'deleteSound') {
    const [sound, index] = item(cut.sounds, action.sound, '声音片段')
    const captions = cut.captions.map((caption) => {
      const n = after(caption, sound.id)
      if (n === undefined && caption.soundId !== sound.id) return caption
      const { soundId: _gone, ...free } = caption
      return { ...free, start: n === undefined ? caption.start : placeAfter(sound.start, n), review: true }
    })
    return { ...cut, sounds: cut.sounds.filter((_, i) => i !== index), captions }
  }
  if (action.type === 'addCaption') {
    unused(cut, action.caption.id)
    nonnegative(action.caption.start)
    if (!action.caption.text.trim()) fail('字幕不能为空')
    return { ...cut, captions: [...cut.captions, action.caption] }
  }
  if (action.type === 'moveCaption' || action.type === 'trimCaption') {
    const [caption, index] = item(cut.captions, action.caption, '字幕片段')
    const { played, drawn } = laidOut(cut).captions.get(caption.id)!
    const shown = played ?? drawn
    const start = nonnegative(action.start ?? shown.start)
    const frames = action.type === 'moveCaption' ? shown.frames : positive(action.frames ?? endOf(shown) - start)
    return { ...cut, captions: replaceAt(cut.captions, index, { ...caption, start, frames }) }
  }
  const { shown } = soundAt(cut, action.sound)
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
  // A linked sound that ends with the picture goes on with it. One that goes on past it is what the picture is made longer for.
  const sounds = cut.sounds.map((sound) =>
    sound.linked && !sound.looseEnd && after(sound, id) === frames - sound.frames ? { ...sound, frames: sound.frames + missing } : sound,
  )
  return { ...cut, clips: replaceAt(cut.clips, last, ending), sounds }
}
