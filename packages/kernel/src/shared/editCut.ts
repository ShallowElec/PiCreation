import { equal } from '@picreation/core'
import { audioTracks, fitsSource, framesLeft, inPointAfter, laidOut, pictureLength, placeAfter, playedCut, settled } from './timeline'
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
  | { type: 'rippleTrim'; clip: string; frames: number }
  | { type: 'roll'; left: string; frames: number }
  | { type: 'slip'; clip: string; frames: number }
  | { type: 'slide'; clip: string; frames: number }
  | { type: 'moveClip'; clip: string; to: number }
  | { type: 'exclude'; clip: string; excluded?: boolean }
  | { type: 'replaceTake'; clip: string; source: FilmSource; ripple?: boolean }
  | { type: 'detachAudio'; clip: string; nextId: string }
  | { type: 'addSound'; sound: Omit<PlayedSound, 'speed' | 'linked'> & { speed?: number } }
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

/** `cut` with everything that stands on the clip `id` at `to(n)` instead of `n` frames after it. */
function moved(cut: Cut, id: string, to: (n: number) => CutPlace): Cut {
  const move = <T extends { start: CutPlace }>(value: T): T => {
    const n = after(value, id)
    return n === undefined ? value : { ...value, start: to(n) }
  }
  return { ...cut, sounds: cut.sounds.map(move), captions: cut.captions.map(move) }
}

/** `cut` with `next` for the clip at `index`. What begins after its end keeps its distance from that. */
function resized(cut: Cut, index: number, next: FilmClip): Cut {
  const { frames } = cut.clips[index]!
  const { sounds, captions } = moved(cut, next.id, (n) => [next.id, n >= frames ? n + next.frames - frames : n])
  return { ...cut, clips: replaceAt(cut.clips, index, next), sounds, captions }
}

/** A sound, the frame its place asks for, and it as the timeline shows it, which is what a person moves or trims. */
function soundAt(cut: Cut, id: string) {
  const [sound] = item(cut.sounds, id, '声音片段')
  const { start, played, drawn } = laidOut(cut).sounds.get(id)!
  return { sound, start, shown: played ?? drawn }
}

/** `sound` as it is shown, with a file, an in-point and a speed of its own, which a clip's own sound has not. */
const written = (sound: SoundClip, { source, inFrame, speed, frames }: DrawnSound): SoundClip =>
  source ? { ...sound, source, inFrame, frames, ...(sound.source ? {} : { speed }) } : fail('声音缺少素材')

/** `sound` from `frames` later in what it plays. The in-point of a clip's own sound follows from its place. */
const later = (sound: SoundClip, frames: number): SoundClip =>
  sound.source ? { ...sound, inFrame: inPointAfter({ inFrame: 0, ...sound }, frames) } : sound

/**
 * `cut` with `next` for a sound, which now begins `skip` frames later in what it played. Its captions stay with their
 * words: one whose words are cut off goes, one cut in two is shortened.
 */
function withSound(cut: Cut, next: SoundClip, skip: number, changed: boolean): Cut {
  const [{ frames }, index] = item(cut.sounds, next.id, '声音片段')
  const review = changed ? { review: true } : {}
  const captions = cut.captions.flatMap((caption): Caption | Caption[] => {
    const n = after(caption, next.id)
    if (n === undefined) return caption.soundId === next.id ? { ...caption, ...review } : caption
    const end = n + caption.frames
    const from = end > 0 ? Math.max(n, skip) : n
    const to = n < frames && skip + next.frames < frames ? Math.min(end, skip + next.frames) : end
    return to > from ? { ...caption, ...review, start: [next.id, from - skip], frames: to - from } : []
  })
  return { ...cut, sounds: replaceAt(cut.sounds, index, next), captions }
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
      ...clip,
      id: unused(cut, action.nextId),
      inFrame: inPointAfter(clip, at),
      frames: clip.frames - at,
      transition: 'cut' as const,
      transitionFrames: 0,
    }
    // Sounds linked to the clip are cut with it. Everything else goes to the half under its start.
    const halves = new Map<string, SoundClip>()
    const sounds = cut.sounds.flatMap((sound): SoundClip | SoundClip[] => {
      const n = after(sound, clip.id)
      if (!sound.linked || n === undefined || n >= at || n + sound.frames <= at) return sound
      const id = nextTimelineId({ ...cut, sounds: [...cut.sounds, ...halves.values()] }, right.id)
      const half: SoundClip = { ...later(sound, at - n), id, start: [clip.id, at], frames: n + sound.frames - at, fadeIn: 0 }
      halves.set(sound.id, half)
      return [{ ...sound, frames: at - n, fadeOut: 0 }, half]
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
  if (action.type === 'rippleTrim') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    const next = { ...clip, frames: positive(action.frames) }
    if (clip.excluded || next.frames >= clip.frames) fail('镜头不能缩成空白')
    sourceWindow(cut, next)
    return resized(cut, index, next)
  }
  if (action.type === 'roll') {
    const [left, index] = item(cut.clips, action.left, '左侧画面')
    const right = cut.clips[index + 1]
    if (!right || left.excluded || right.excluded) fail('只能调整相邻的可用镜头')
    const adjacent = right!
    const delta = integer(action.frames)
    if (left.frames + delta < 1 || adjacent.frames - delta < 1) fail('相邻镜头至少保留一帧')
    const longer = { ...left, frames: left.frames + delta }
    const shorter = { ...adjacent, inFrame: inPointAfter(adjacent, delta), frames: adjacent.frames - delta }
    sourceWindow(cut, longer)
    sourceWindow(cut, shorter)
    const clips = [...cut.clips.slice(0, index), longer, shorter, ...cut.clips.slice(index + 2)]
    return moved({ ...cut, clips }, shorter.id, (n) => [shorter.id, n - delta])
  }
  if (action.type === 'slip') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    if (clip.excluded) fail('不能调整已排除的镜头')
    const next = { ...clip, inFrame: clip.inFrame + Math.ceil(integer(action.frames) * clip.speed) }
    sourceWindow(cut, next)
    return { ...cut, clips: replaceAt(cut.clips, index, next) }
  }
  if (action.type === 'slide') {
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    const left = cut.clips[index - 1],
      right = cut.clips[index + 1]
    const delta = integer(action.frames)
    if (!left || !right || clip.excluded || left.excluded || right.excluded) fail('只能滑动中间的可用镜头')
    const previous = left!
    const following = right!
    if (previous.frames + delta < 1 || following.frames - delta < 1) fail('相邻镜头至少保留一帧')
    const longer = { ...previous, frames: previous.frames + delta }
    const shorter = { ...following, inFrame: inPointAfter(following, delta), frames: following.frames - delta }
    sourceWindow(cut, longer)
    sourceWindow(cut, shorter)
    const clips = [...cut.clips.slice(0, index - 1), longer, clip, shorter, ...cut.clips.slice(index + 2)]
    return moved({ ...cut, clips }, shorter.id, (n) => [shorter.id, n - delta])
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
    sourceWindow(cut, next)
    return resized(cut, index, next)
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
    return {
      ...cut,
      sounds: replaceAt(cut.sounds, index, { ...sound, source: action.source, inFrame: 0, frames, speed: 1 }),
      captions: cut.captions.map((caption) => (caption.soundId === sound.id ? { ...caption, review: true } : caption)),
    }
  }
  if (action.type === 'moveSound') {
    const { sound, start, shown } = soundAt(cut, action.sound)
    const inFrame = action.inFrame ?? shown.inFrame
    if (nonnegative(action.start) === shown.start && inFrame === shown.inFrame) return cut
    sourceWindow(cut, { ...shown, inFrame })
    // A clip's own sound heard at another time is no longer in step with it, and gets what says so.
    const own = shown.source ? written(sound, { ...shown, inFrame }) : sound
    const next = { ...own, start: sound.linked ? placeAfter(sound.start, action.start - start) : action.start }
    const slipped = Math.round((inFrame - shown.inFrame) / shown.speed)
    return withSound(cut, next, shown.start - start + slipped, inFrame !== shown.inFrame)
  }
  if (action.type === 'trimSound') {
    const { sound, start, shown } = soundAt(cut, action.sound)
    const from = nonnegative(action.start ?? shown.start)
    const frames = positive(action.frames ?? endOf(shown) - from)
    sourceWindow(cut, { ...shown, inFrame: inPointAfter(shown, from - shown.start), frames })
    // A beginning that is not trimmed stays, with what of it lies before the cut.
    const skip = from === shown.start ? 0 : from - start
    const next = { ...later(sound, skip), start: placeAfter(sound.start, skip), frames: from + frames - start - skip }
    return withSound(cut, next, skip, from !== shown.start || frames !== shown.frames)
  }
  if (action.type === 'linkSound') {
    const { sound, start, shown } = soundAt(cut, action.sound)
    const [clip] = item(cut.clips, action.clip, '画面片段')
    if (sound.linked && after(sound, clip.id) !== undefined) return cut
    const place: CutPlace = [clip.id, shown.start - laidOut(cut).clips.get(clip.id)!.start]
    return withSound(cut, { ...written(sound, shown), start: place, linked: true }, shown.start - start, false)
  }
  if (action.type === 'unlinkSound') {
    const { sound, start, shown } = soundAt(cut, action.sound)
    const { linked, ...free } = written(sound, shown)
    if (!linked) return cut
    return withSound(cut, { ...free, start: shown.start }, shown.start - start, false)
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
  const ending = { ...cut.clips[last]!, frames: cut.clips[last]!.frames + missing }
  sourceWindow(cut, ending)
  return { ...cut, clips: replaceAt(cut.clips, last, ending) }
}
