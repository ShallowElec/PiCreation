import { pictureLength } from './timeline'
import { audioTracks } from './timeline'
import type { Caption, Cut, FilmSource, SoundClip, Track } from './timeline'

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
  | { type: 'detachAudio'; clip: string; source: FilmSource; nextId: string }
  | { type: 'addSound'; sound: SoundClip }
  | { type: 'replaceSound'; sound: string; source: FilmSource }
  | { type: 'moveSound'; sound: string; start: number; inFrame?: number }
  | { type: 'trimSound'; sound: string; start?: number; frames?: number; inFrame?: number }
  | { type: 'addCaption'; caption: Caption }
  | { type: 'moveCaption'; caption: string; start: number }
  | { type: 'trimCaption'; caption: string; start?: number; frames?: number }
  | { type: 'fixOverflow'; sound: string; fix: 'moveEarlier' | 'extendPicture' }

export interface CutProblem {
  kind: 'audio-overflow' | 'caption-overflow'
  id: string
  end: number
  pictureEnd: number
}

export interface PlannedClipRange {
  id: string
  start: number
  end: number
  excluded: boolean
}

const endOf = (item: { start: number; frames: number }) => item.start + item.frames
const sourceFrames = (source: FilmSource | undefined, fps: number) =>
  source?.duration === undefined ? undefined : Math.floor(source.duration * fps)
const clipStart = (cut: Cut, id: string) => planClipRanges(cut).find((range) => range.id === id)?.start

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
const hasTrack = (cut: Cut, track: Track) => cut.locked.includes(track)
const unlocked = (cut: Cut, ...tracks: Track[]) => {
  const blocked = tracks.find((track) => hasTrack(cut, track))
  if (blocked) fail('轨道已锁定')
}

function sourceWindow(cut: Cut, source: FilmSource | undefined, inFrame: number, frames: number, speed = 1) {
  nonnegative(inFrame, '素材入点不能小于零')
  positive(frames)
  const available = sourceFrames(source, cut.fps)
  const last = inFrame + Math.ceil(frames * speed)
  if (available !== undefined && last > available) fail('源素材余量不足')
}

function withPictureDelta(cut: Cut, at: number, delta: number): Pick<Cut, 'sounds' | 'captions'> {
  if (delta === 0) return { sounds: cut.sounds, captions: cut.captions }
  const sounds = cut.sounds.filter((sound) => cut.sync.includes(sound.track) && sound.start >= at)
  const captions = cut.sync.includes('captions') ? cut.captions.filter((caption) => caption.start >= at) : []
  unlocked(cut, ...sounds.map((sound) => sound.track), ...(captions.length ? (['captions'] as const) : []))
  if (delta < 0 && [...sounds, ...captions].some((item) => item.start + delta < 0)) fail('同步片段不能移到时间线外')
  return {
    sounds: cut.sounds.map((sound) => (sounds.includes(sound) ? { ...sound, start: sound.start + delta } : sound)),
    captions: cut.captions.map((caption) => (captions.includes(caption) ? { ...caption, start: caption.start + delta } : caption)),
  }
}

function withRippleDelete(cut: Cut, clip: string, start: number, frames: number): Pick<Cut, 'sounds' | 'captions'> {
  const end = start + frames
  const sounds = cut.sounds.filter((sound) => cut.sync.includes(sound.track) && (sound.start >= end || sound.linkedClip === clip))
  const nextStart = (sound: SoundClip) => (sound.linkedClip === clip && sound.start < end ? start : sound.start - frames)
  const starts = new Map(sounds.map((sound) => [sound.id, nextStart(sound)]))
  const captions = cut.sync.includes('captions')
    ? cut.captions.filter((caption) => caption.start >= end || (caption.soundId !== undefined && starts.has(caption.soundId)))
    : []
  unlocked(cut, ...sounds.map((sound) => sound.track), ...(captions.length ? (['captions'] as const) : []))
  if ([...starts.values()].some((value) => value < 0)) fail('同步声音不能移到时间线外')
  if (
    captions.some(
      (caption) =>
        caption.start +
          (caption.soundId && starts.has(caption.soundId)
            ? starts.get(caption.soundId)! - cut.sounds.find((sound) => sound.id === caption.soundId)!.start
            : -frames) <
        0,
    )
  )
    fail('同步字幕不能移到时间线外')
  return {
    sounds: cut.sounds.map((sound) => (starts.has(sound.id) ? { ...sound, start: starts.get(sound.id)! } : sound)),
    captions: cut.captions.map((caption) => {
      if (!captions.includes(caption)) return caption
      const sound = caption.soundId && cut.sounds.find((value) => value.id === caption.soundId)
      const delta = sound && starts.has(sound.id) ? starts.get(sound.id)! - sound.start : -frames
      return { ...caption, start: caption.start + delta }
    }),
  }
}

function withLinkedCaptions(cut: Cut, sound: SoundClip, next: SoundClip, review = false): Pick<Cut, 'captions'> {
  const linked = cut.captions.filter((caption) => caption.soundId === sound.id)
  if (!linked.length) return { captions: cut.captions }
  const follow = cut.sync.includes('captions')
  if (!follow && !review) return { captions: cut.captions }
  unlocked(cut, 'captions')
  const delta = follow ? next.start - sound.start : 0
  const captions = cut.captions.map((caption) => {
    if (caption.soundId !== sound.id) return caption
    const moved = { ...caption, start: caption.start + delta }
    if (moved.start < 0) fail('同步字幕不能移到时间线外')
    return review ? { ...moved, review: true } : moved
  })
  return { captions }
}

/** The timeline's picture end excludes intentionally excluded clips. */
export function pictureEnd(cut: Cut): number {
  return pictureLength(cut)
}

/** Plans display ranges without giving excluded clips a hidden duration. */
export function planClipRanges(cut: Pick<Cut, 'clips'>): PlannedClipRange[] {
  let start = 0
  return cut.clips.map((clip) => {
    const end = start + (clip.excluded ? 0 : clip.frames)
    const range = { id: clip.id, start, end, excluded: Boolean(clip.excluded) }
    start = end
    return range
  })
}

/** Problems stay visible. Export decides which of these block a given preset. */
export function cutProblems(cut: Cut): CutProblem[] {
  const picture = pictureEnd(cut)
  return [
    ...cut.sounds
      .filter((sound) => endOf(sound) > picture)
      .map((sound) => ({ kind: 'audio-overflow' as const, id: sound.id, end: endOf(sound), pictureEnd: picture })),
    ...cut.captions
      .filter((caption) => endOf(caption) > picture)
      .map((caption) => ({ kind: 'caption-overflow' as const, id: caption.id, end: endOf(caption), pictureEnd: picture })),
  ]
}

/** Applies one non-destructive, frame-accurate editorial operation. */
export function editCut(cut: Cut, action: EditAction): Cut {
  if (action.type === 'split') {
    unlocked(cut, 'picture')
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    const start = clipStart(cut, clip.id)!
    const at = positive(action.at, '切点必须在镜头内')
    if (clip.excluded || at >= clip.frames) fail('切点必须在镜头内')
    if (
      cut.clips.some((value) => value.id === action.nextId) ||
      cut.sounds.some((value) => value.id === action.nextId) ||
      cut.captions.some((value) => value.id === action.nextId)
    )
      fail('片段 ID 已存在')
    const rightIn = clip.inFrame + Math.ceil(at * clip.speed)
    sourceWindow(cut, clip.source, rightIn, clip.frames - at, clip.speed)
    const left = { ...clip, frames: at }
    // A transition belongs to the incoming edge. The right piece begins within the same source, not a new shot.
    const right = {
      ...clip,
      id: action.nextId,
      inFrame: rightIn,
      frames: clip.frames - at,
      transition: 'cut' as const,
      transitionFrames: 0,
    }
    const sync = withPictureDelta(cut, start + at, 0)
    return { ...cut, clips: [...cut.clips.slice(0, index), left, right, ...cut.clips.slice(index + 1)], ...sync }
  }
  if (action.type === 'rippleDelete') {
    unlocked(cut, 'picture')
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    if (clip.excluded) fail('片段已被排除')
    const start = clipStart(cut, clip.id)!
    const shifted = withRippleDelete(cut, clip.id, start, clip.frames)
    return { ...cut, clips: cut.clips.filter((_, i) => i !== index), ...shifted }
  }
  if (action.type === 'rippleTrim') {
    unlocked(cut, 'picture')
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    const frames = positive(action.frames)
    if (clip.excluded || frames >= clip.frames) fail('镜头不能缩成空白')
    const start = clipStart(cut, clip.id)!
    sourceWindow(cut, clip.source, clip.inFrame, frames, clip.speed)
    const delta = frames - clip.frames
    const sync = withPictureDelta(cut, start + clip.frames, delta)
    return { ...cut, clips: replaceAt(cut.clips, index, { ...clip, frames }), ...sync }
  }
  if (action.type === 'roll') {
    unlocked(cut, 'picture')
    const [left, index] = item(cut.clips, action.left, '左侧画面')
    const right = cut.clips[index + 1]
    if (!right || left.excluded || right.excluded) fail('只能调整相邻的可用镜头')
    const adjacent = right!
    const delta = integer(action.frames)
    if (!delta) return cut
    if (left.frames + delta < 1 || adjacent.frames - delta < 1) fail('相邻镜头至少保留一帧')
    sourceWindow(cut, left.source, left.inFrame, left.frames + delta, left.speed)
    sourceWindow(cut, adjacent.source, adjacent.inFrame + Math.ceil(delta * adjacent.speed), adjacent.frames - delta, adjacent.speed)
    return {
      ...cut,
      clips: [
        ...cut.clips.slice(0, index),
        { ...left, frames: left.frames + delta },
        { ...adjacent, inFrame: adjacent.inFrame + Math.ceil(delta * adjacent.speed), frames: adjacent.frames - delta },
        ...cut.clips.slice(index + 2),
      ],
    }
  }
  if (action.type === 'slip') {
    unlocked(cut, 'picture')
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    if (clip.excluded) fail('不能调整已排除的镜头')
    const inFrame = clip.inFrame + Math.ceil(integer(action.frames) * clip.speed)
    sourceWindow(cut, clip.source, inFrame, clip.frames, clip.speed)
    return { ...cut, clips: replaceAt(cut.clips, index, { ...clip, inFrame }) }
  }
  if (action.type === 'slide') {
    unlocked(cut, 'picture')
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    const left = cut.clips[index - 1],
      right = cut.clips[index + 1]
    const delta = integer(action.frames)
    if (!left || !right || clip.excluded || left.excluded || right.excluded) fail('只能滑动中间的可用镜头')
    const previous = left!
    const following = right!
    if (previous.frames + delta < 1 || following.frames - delta < 1) fail('相邻镜头至少保留一帧')
    sourceWindow(cut, previous.source, previous.inFrame, previous.frames + delta, previous.speed)
    sourceWindow(cut, following.source, following.inFrame + Math.ceil(delta * following.speed), following.frames - delta, following.speed)
    return {
      ...cut,
      clips: [
        ...cut.clips.slice(0, index - 1),
        { ...previous, frames: previous.frames + delta },
        clip,
        { ...following, inFrame: following.inFrame + Math.ceil(delta * following.speed), frames: following.frames - delta },
        ...cut.clips.slice(index + 2),
      ],
    }
  }
  if (action.type === 'moveClip') {
    unlocked(cut, 'picture')
    const [, index] = item(cut.clips, action.clip, '画面片段')
    const to = nonnegative(action.to, '排序位置无效')
    if (to >= cut.clips.length) fail('排序位置无效')
    if (to === index) return cut
    const clips = [...cut.clips]
    const [clip] = clips.splice(index, 1)
    clips.splice(to, 0, clip!)
    return { ...cut, clips }
  }
  if (action.type === 'exclude') {
    unlocked(cut, 'picture')
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    const excluded = action.excluded ?? !clip.excluded
    if (excluded === Boolean(clip.excluded)) return cut
    const start = clipStart(cut, clip.id)!
    const delta = excluded ? -clip.frames : clip.frames
    const sync = withPictureDelta(cut, start + (excluded ? clip.frames : 0), delta)
    return { ...cut, clips: replaceAt(cut.clips, index, { ...clip, excluded }), ...sync }
  }
  if (action.type === 'replaceTake') {
    unlocked(cut, 'picture')
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    if (action.source.kind === 'audio') fail('音频不能替换画面')
    const available = sourceFrames(action.source, cut.fps)
    const frames =
      action.ripple && action.source.kind === 'video' && available !== undefined
        ? Math.floor((available - clip.inFrame) / clip.speed)
        : clip.frames
    if (frames < 1) fail('源素材余量不足')
    sourceWindow(cut, action.source, clip.inFrame, frames, clip.speed)
    const delta = clip.excluded ? 0 : frames - clip.frames
    const sync = withPictureDelta(cut, clipStart(cut, clip.id)! + clip.frames, delta)
    return { ...cut, clips: replaceAt(cut.clips, index, { ...clip, source: action.source, frames }), ...sync }
  }
  if (action.type === 'detachAudio') {
    unlocked(cut, 'picture')
    const [clip, index] = item(cut.clips, action.clip, '画面片段')
    if (clip.excluded) fail('不能分离已排除镜头')
    if (clip.source?.kind !== 'video') fail('镜头没有可分离原声')
    if (clip.volume === 0) fail('镜头已静音')
    if (cut.sounds.some((sound) => sound.linkedClip === clip.id)) fail('镜头原声已分离')
    if (action.source.kind !== 'audio' || !action.source.asset.endsWith('.wav')) fail('请提供已提取的 WAV 原声')
    if (action.source.duration === undefined || Math.abs(action.source.duration - clip.frames / cut.fps) > 1 / 48_000 + Number.EPSILON)
      fail('原声时长与镜头不符')
    if (
      cut.clips.some((item) => item.id === action.nextId) ||
      cut.sounds.some((item) => item.id === action.nextId) ||
      cut.captions.some((item) => item.id === action.nextId)
    )
      fail('片段 ID 已存在')
    const start = clipStart(cut, clip.id)!
    const vacant = audioTracks.filter(
      (candidate) => !cut.sounds.some((sound) => sound.track === candidate && sound.start < start + clip.frames && endOf(sound) > start),
    )
    const track: SoundClip['track'] | undefined = vacant.find((candidate) => !cut.locked.includes(candidate))
    if (track === undefined) fail(vacant.length ? '轨道已锁定' : '当前时间没有可用音轨')
    return {
      ...cut,
      clips: replaceAt(cut.clips, index, { ...clip, volume: 0 }),
      sounds: [
        ...cut.sounds,
        {
          id: action.nextId,
          source: action.source,
          track: track!,
          start,
          inFrame: 0,
          frames: clip.frames,
          volume: clip.volume,
          fadeIn: 0,
          fadeOut: 0,
          linkedClip: clip.id,
        },
      ],
    }
  }
  if (action.type === 'addSound') {
    unlocked(cut, action.sound.track)
    if (
      cut.sounds.some((sound) => sound.id === action.sound.id) ||
      cut.clips.some((clip) => clip.id === action.sound.id) ||
      cut.captions.some((caption) => caption.id === action.sound.id)
    )
      fail('片段 ID 已存在')
    sourceWindow(cut, action.sound.source, action.sound.inFrame, action.sound.frames)
    return { ...cut, sounds: [...cut.sounds, { ...action.sound }] }
  }
  if (action.type === 'replaceSound') {
    const [sound, index] = item(cut.sounds, action.sound, '声音片段')
    unlocked(cut, sound.track)
    if (action.source.kind !== 'audio') fail('只能更换音频素材')
    if (action.source.asset === sound.source.asset) return cut
    const frames = sourceFrames(action.source, cut.fps)
    if (!frames) return fail('素材没有可用时长')
    const next = { ...sound, source: action.source, inFrame: 0, frames }
    const captions = withLinkedCaptions(cut, sound, next, true)
    return { ...cut, sounds: replaceAt(cut.sounds, index, next), ...captions }
  }
  if (action.type === 'moveSound' || action.type === 'trimSound') {
    const [sound, index] = item(cut.sounds, action.sound, '声音片段')
    unlocked(cut, sound.track)
    const start = action.type === 'moveSound' ? action.start : (action.start ?? sound.start)
    const inFrame = action.type === 'moveSound' ? (action.inFrame ?? sound.inFrame) : (action.inFrame ?? sound.inFrame)
    const frames = action.type === 'trimSound' ? (action.frames ?? sound.frames) : sound.frames
    nonnegative(start)
    sourceWindow(cut, sound.source, inFrame, frames)
    const next = { ...sound, start, inFrame, frames }
    const contentChanged = inFrame !== sound.inFrame || frames !== sound.frames
    const captions = withLinkedCaptions(cut, sound, next, contentChanged)
    return { ...cut, sounds: replaceAt(cut.sounds, index, next), ...captions }
  }
  if (action.type === 'addCaption') {
    unlocked(cut, 'captions')
    if (!action.caption.text.trim()) fail('字幕不能为空')
    if (
      cut.captions.some((caption) => caption.id === action.caption.id) ||
      cut.clips.some((clip) => clip.id === action.caption.id) ||
      cut.sounds.some((sound) => sound.id === action.caption.id)
    )
      fail('片段 ID 已存在')
    return { ...cut, captions: [...cut.captions, { ...action.caption }] }
  }
  if (action.type === 'moveCaption' || action.type === 'trimCaption') {
    const [caption, index] = item(cut.captions, action.caption, '字幕片段')
    unlocked(cut, 'captions')
    const start = action.type === 'moveCaption' ? action.start : (action.start ?? caption.start)
    const frames = action.type === 'trimCaption' ? (action.frames ?? caption.frames) : caption.frames
    nonnegative(start)
    positive(frames)
    return { ...cut, captions: replaceAt(cut.captions, index, { ...caption, start, frames }) }
  }
  const [sound, index] = item(cut.sounds, action.sound, '声音片段')
  if (action.fix === 'moveEarlier') {
    unlocked(cut, sound.track)
    const max = pictureEnd(cut) - sound.frames
    if (max < 0) fail('画面长度不足以容纳这段声音')
    const next = { ...sound, start: Math.min(sound.start, max) }
    const captions = withLinkedCaptions(cut, sound, next)
    return { ...cut, sounds: replaceAt(cut.sounds, index, next), ...captions }
  }
  unlocked(cut, 'picture')
  const missing = endOf(sound) - pictureEnd(cut)
  if (missing <= 0) return cut
  const last = cut.clips.findLast((clip) => !clip.excluded)
  if (!last) fail('没有可延长的画面')
  const ending = last!
  const lastIndex = cut.clips.lastIndexOf(ending)
  sourceWindow(cut, ending.source, ending.inFrame, ending.frames + missing, ending.speed)
  return { ...cut, clips: replaceAt(cut.clips, lastIndex, { ...ending, frames: ending.frames + missing }) }
}
