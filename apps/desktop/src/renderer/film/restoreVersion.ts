import { equal } from '@picreation/core'
import { changedLock, editCut, finishEdit, localKeys, lockText, restoreTiming } from '@picreation/kernel/shared/editCut'
import { captionDuration, rippleChapters, sliceCaption, sliceSpatial } from '@picreation/kernel/shared/filmClocks'
import { protectedChange } from '@picreation/kernel/shared/finish'
import {
  cutSchema,
  endOf,
  filmLength,
  laidOut,
  pictureLength,
  playedCut,
  settled,
  type Caption,
  type Cut,
  type FilmClip,
  type Overlay,
  type SoundClip,
  type Track,
} from '@picreation/kernel/shared/timeline'
import { markCaptionsForReview, soundName } from '@picreation/kernel/shared/clipProperties'

export interface Difference {
  kind: '剪辑' | '画面' | '声音' | '字幕'
  frame: number
  text: string
  locked?: Track
  protected?: boolean
  remove?: boolean
  restore(): Cut
  /** Offered once per changed clip, alongside the individual fields. */
  whole?: { name: string; restore(): Cut }
}

// Protection and template links belong to the target, not the take being borrowed.
function borrowed<T extends FilmClip | SoundClip | Caption>(item: T, target?: T): T {
  if (!('protected' in item && item.protected) && !item.template && !target?.template) return item
  const next = { ...item }
  if ('protected' in next) delete next.protected
  if (target?.template) next.template = target.template
  else delete next.template
  return next
}

function trimmed<T extends FilmClip | SoundClip>(before: T, next: T): T {
  const scale = (before.speed ?? 1) / (next.speed ?? 1)
  if (next.frames >= before.frames && scale === 1) return next
  const shift = before.source?.asset === next.source?.asset ? (next.inFrame ?? 0) - (before.inFrame ?? 0) : 0
  const from = Math.round(shift / (before.speed ?? 1))
  return { ...next, ...localKeys(before, from, next.frames, scale) }
}

/** Copy only the fields named by a difference. A missing override in B must also disappear in A. */
function take<T extends object>(a: T, b: T, fields: readonly (keyof T)[]): T {
  const next = { ...a }
  for (const key of fields) {
    if (b[key] === undefined) delete next[key]
    else next[key] = b[key]
  }
  return next
}

type Fields<T> = [Difference['kind'], string, ...(keyof T)[]]
const picture: Fields<FilmClip>[] = [
  ['画面', '素材不同', 'source', 'shotId', 'follows', 'name'],
  ['剪辑', '剪辑点不同', 'inFrame', 'frames', 'speed', 'trims', 'from', 'retime'],
  ['画面', '效果或遮罩不同', 'effects'],
  ['画面', '混合模式不同', 'blend'],
  ['画面', '适配或构图不同', 'fit', 'zoom', 'panX', 'panY', 'transform'],
  ['画面', '调色不同', 'grade'],
  ['画面', '关键帧不同', 'keyframes'],
  ['声音', '源音量不同', 'volume'],
  ['声音', '原声处理不同', 'master'],
  ['声音', '原声空间位置不同', 'spatial'],
  ['剪辑', '转场不同', 'transition', 'transitionFrames'],
  ['剪辑', '编组不同', 'group'],
]
const sound: Fields<SoundClip>[] = [
  ['声音', '素材不同', 'source'],
  ['声音', '时间不同', 'start', 'frames', 'inFrame', 'speed', 'cutEnd', 'retime'],
  ['声音', '混音不同', 'track', 'volume', 'fadeIn', 'fadeOut'],
  ['声音', '声音处理不同', 'master'],
  ['声音', '空间位置不同', 'spatial'],
  ['声音', '音轨编号不同', 'lane'],
  ['声音', '音量关键帧不同', 'keyframes'],
  ['声音', '转写不同', 'transcript'],
  ['声音', '编组不同', 'group'],
]
const caption: Fields<Caption>[] = [
  ['字幕', '文字或时间不同', 'text', 'start', 'frames', 'soundId', 'lead', 'trail', 'review', 'timings'],
  ['字幕', '文字跟踪不同', 'positions'],
  ['字幕', '文字样式不同', 'style'],
  ['字幕', '文字动画不同', 'animation'],
  ['字幕', '文字轨不同', 'lane'],
  ['字幕', '编组不同', 'group'],
]

/** Restoring a missing picture also brings back missing sounds on it, and their missing words. Never replace existing edits. */
function withLinks(cut: Cut, donor: Cut, id: string): Cut {
  const ids = new Set([id])
  const present = new Set([...cut.sounds, ...cut.captions].map((item) => item.id))
  const linked = (item: SoundClip | Caption) => typeof item.start !== 'number' && ids.has(item.start[0])
  const sounds = donor.sounds.filter((item) => !present.has(item.id) && linked(item))
  for (const item of sounds) ids.add(item.id)
  const captions = donor.captions.filter((item) => !present.has(item.id) && (linked(item) || ids.has(item.soundId ?? '')))
  return {
    ...cut,
    sounds: [...cut.sounds, ...sounds.map((item) => borrowed(item))],
    captions: [...cut.captions, ...captions.map((item) => borrowed(item))],
  }
}

/** Keep the original target's id, locks and frame rate. Resolve all dependencies before the one undoable editor change. */
export function restored(cut: Cut, difference: Difference): Cut {
  if (difference.locked) throw new Error(lockText(difference.locked))
  if (difference.protected) throw new Error('请先在检视器中解除镜头保护')
  const next = difference.restore()
  if (!cutSchema.safeParse(next).success) throw new Error('无法恢复，请先恢复关联的画面或声音')
  const sounds = new Set(next.sounds.map(({ id }) => id))
  if (
    next.captions.some(
      ({ id, soundId }) => soundId && !sounds.has(soundId) && !cut.captions.some((item) => item.id === id && item.soundId === soundId),
    )
  )
    throw new Error('请先恢复字幕关联的声音')
  const result = settled(next)
  if (result.chapters?.length) {
    const length = filmLength(playedCut(result))
    if (result.chapters.some((chapter) => endOf(chapter) > length)) throw new Error('章节或标记超出剪辑时长，请先恢复关联片段')
  }
  const blocked = changedLock(cut, result)
  if (blocked) {
    const pinned = blocked === 'picture' && protectedChange(cut, result)
    if (pinned) throw new Error(`「${pinned}」已保护，请先在检视器中解除保护`)
    throw new Error(lockText(blocked))
  }
  return result
}

/** Compare and restore the original records, not their drawn projections: those lose links and hidden spans. */
export function versionDifferences(left: Cut, donor: Cut): Difference[] {
  const differences: Difference[] = []
  if (left === donor) return differences
  const add = (
    kind: Difference['kind'],
    frame: number,
    text: string,
    tracks: Track[],
    restore: Difference['restore'],
    flags?: Pick<Difference, 'remove' | 'protected'>,
  ) => {
    const locked = left.locked.find((track) => tracks.includes(track))
    differences.push({ kind, frame, text, restore, ...(locked && { locked }), ...flags })
  }
  const whole = (from: number, name: string, restore: Difference['restore'], pinned = false) => {
    const first = differences[from]
    if (!first) return
    if (pinned) {
      for (let i = from; i < differences.length; i++) differences[i]!.protected = true
    } else first.whole = { name, restore }
  }
  const compare = <T extends object>(
    a: T,
    b: T,
    groups: Fields<T>[],
    at: number,
    name: string,
    tracks: Track[],
    apply: (next: T, key: keyof T) => Cut,
  ) => {
    for (const [kind, text, ...fields] of groups) {
      const value = (item: T, field: keyof T) => item[field] ?? (field === 'speed' || field === 'zoom' ? 1 : undefined)
      if (fields.some((field) => !equal(value(a, field), value(b, field))))
        add(kind, at, `${name}：${text}`, tracks, () => apply(take(a, b, fields), fields[0]!))
    }
  }
  if (!equal(left.chapters, donor.chapters)) add('剪辑', 0, '章节或标记不同', [], () => take(left, donor, ['chapters']))
  if (!equal(left.cast, donor.cast)) add('声音', 0, '角色配音不同', [], () => take(left, donor, ['cast']))
  if (!equal(left.direction, donor.direction)) add('剪辑', 0, '导演意图不同', [], () => take(left, donor, ['direction']))
  if (!equal(left.memory, donor.memory)) add('剪辑', 0, '创作记忆不同', [], () => take(left, donor, ['memory']))
  if (!equal(left.adjustments, donor.adjustments)) add('画面', 0, '调整图层不同', ['picture'], () => take(left, donor, ['adjustments']))
  if (!equal(left.effectPresets, donor.effectPresets)) add('剪辑', 0, '效果预设不同', [], () => take(left, donor, ['effectPresets']))
  if (left.width !== donor.width || left.height !== donor.height)
    add('画面', 0, '画幅不同', ['picture'], () => take(left, donor, ['width', 'height']))
  if (left.captionSize !== donor.captionSize || left.captionHeight !== donor.captionHeight || !equal(left.captionStyle, donor.captionStyle))
    add('字幕', 0, '字幕样式不同', ['captions'], () => take(left, donor, ['captionSize', 'captionHeight', 'captionStyle']))
  for (const key of ['muted', 'solo'] as const) {
    const changed = [...left[key], ...donor[key]].filter((track) => left[key].includes(track) !== donor[key].includes(track))
    if (changed.length) add('声音', 0, key === 'muted' ? '静音不同' : '独听不同', changed, () => take(left, donor, [key]))
  }
  const mine = laidOut(left)
  const theirs = laidOut(donor)
  // Independently assembled cuts may have no ids in common. Only then pair pictures by order, never across an insertion.
  const independent = !donor.clips.some((item) => mine.clips.has(item.id))
  const aliases = new Map<string, string>()
  const indexes = new Map(left.clips.map((item, index) => [item.id, index]))
  const common = donor.clips.filter((item) => indexes.has(item.id))
  const positions = new Set(common.map((item) => item.id))
  const order = left.clips.flatMap((item, index) => (positions.has(item.id) ? [index] : []))
  let rank = 0
  for (const [i, b] of donor.clips.entries()) {
    const j = independent ? i : indexes.get(b.id)
    const a = j === undefined ? undefined : left.clips[j]
    if (!a) {
      const frame = theirs.clips.get(b.id)!.start
      add('剪辑', frame, `${b.name}：B 多出镜头`, ['picture'], () => {
        const after = donor.clips.slice(i + 1).find((item) => indexes.has(item.id))
        const at = after ? indexes.get(after.id)! : left.clips.length
        const inserted = withLinks({ ...left, clips: left.clips.toSpliced(at, 0, borrowed(b)) }, donor, b.id)
        const frame = after ? mine.clips.get(after.id)!.start : pictureLength(left)
        return finishEdit(left, b.excluded ? inserted : rippleChapters(inserted, frame, 0, b.frames))
      })
      continue
    }
    aliases.set(b.id, a.id)
    const start = mine.clips.get(a.id)!.start
    const to = order[rank++]
    if (to !== undefined && j !== to)
      add('剪辑', start, `${a.name}：顺序不同`, ['picture'], () => editCut(left, { type: 'moveClip', clip: a.id, to }), {
        protected: !!a.protected,
      })
    const first = differences.length
    if (a.excluded !== b.excluded)
      add('剪辑', start, `${a.name}：${a.excluded ? 'A' : 'B'} 已排除`, ['picture'], () =>
        editCut(left, { type: 'exclude', clip: a.id, excluded: !!b.excluded }),
      )
    compare(a, b, picture, start, a.name, ['picture'], (next, key) => {
      if (key === 'source') next = take(next, b, ['inFrame', 'trims', 'from'])
      if (key === 'inFrame') next = trimmed(a, next)
      if (key === 'spatial' && next.spatial && b.frames > a.frames) next.spatial = sliceSpatial(next.spatial, 0, a.frames)
      return key === 'source' || key === 'inFrame' ? restoreTiming(left, j!, next) : { ...left, clips: left.clips.toSpliced(j!, 1, next) }
    })
    // Keep A's slot and identity, including anything anchored to it, even for two independently assembled cuts.
    whole(first, a.name, () => restoreTiming(left, j!, { ...borrowed(b, a), id: a.id }), a.protected)
  }
  for (const [index, a] of left.clips.entries()) {
    if (independent ? index < donor.clips.length : positions.has(a.id)) continue
    add(
      '剪辑',
      mine.clips.get(a.id)!.start,
      `${a.name}：A 多出镜头`,
      ['picture'],
      () => editCut(left, { type: 'rippleDelete', clip: a.id }),
      { remove: true, protected: !!a.protected },
    )
  }
  const overlays = left.overlays ?? []
  const bLayers = new Map(donor.overlays?.map((item) => [item.id, item]))
  const lanes = new Map(overlays.map((item) => [item.id, item.lane]))
  const shared = [...bLayers.values()].filter((b) => lanes.get(b.id) === b.lane).sort((a, b) => a.lane - b.lane)
  const stack = overlays.filter((a) => bLayers.get(a.id)?.lane === a.lane).sort((a, b) => a.lane - b.lane)
  const targets = new Map(shared.map((b, i) => [b.id, stack[i]!.id]))
  const layer = (item: Overlay) => {
    const rest = overlays.filter((other) => other.id !== item.id)
    const target = targets.get(item.id)
    if (target) {
      rest.splice(
        overlays.findIndex((other) => other.id === target),
        0,
        item,
      )
      return { ...left, overlays: rest }
    }
    const at = donor.overlays!.indexOf(bLayers.get(item.id)!)
    const after = donor.overlays!.slice(at + 1).find((other) => other.lane === item.lane && lanes.get(other.id) === item.lane)
    rest.splice(after ? rest.findIndex(({ id }) => id === after.id) : rest.length, 0, item)
    return { ...left, overlays: rest.sort((a, b) => a.lane - b.lane) }
  }
  const overlayFields: Fields<Overlay>[] = [
    ['画面', '叠加时间或轨道不同', 'start', 'lane'],
    ['画面', '叠加状态不同', 'excluded'],
  ]
  for (const [index, a] of overlays.entries()) {
    const b = bLayers.get(a.id)
    if (!b) {
      add('画面', a.start, `${a.name}：B 缺少叠加画面`, ['picture'], () => editCut(left, { type: 'rippleDelete', clip: a.id }), {
        remove: true,
        protected: !!a.protected,
      })
      continue
    }
    const first = differences.length
    const apply = (next: Overlay, key: keyof Overlay) =>
      key === 'start' ? layer(next) : { ...left, overlays: overlays.toSpliced(index, 1, next) }
    compare(a, b, overlayFields, a.start, a.name, ['picture'], apply)
    if (a.lane === b.lane && targets.get(a.id) !== a.id) add('画面', a.start, `${a.name}：叠放顺序不同`, ['picture'], () => layer(a))
    compare<FilmClip>(a, b, picture, a.start, a.name, ['picture'], (fields, key) => {
      if (key === 'source') fields = take(fields, b, ['inFrame', 'trims', 'from'])
      const next = { ...fields, start: a.start, lane: a.lane, source: fields.source! }
      if (key === 'spatial' && next.spatial && b.frames > a.frames) next.spatial = sliceSpatial(next.spatial, 0, a.frames)
      return { ...left, overlays: overlays.toSpliced(index, 1, key === 'inFrame' ? trimmed(a, next) : next) }
    })
    whole(first, a.name, () => layer(borrowed(b, a)), a.protected)
  }
  for (const b of bLayers.values())
    if (!lanes.has(b.id)) add('画面', b.start, `${b.name}：B 新增叠加画面`, ['picture'], () => layer(borrowed(b)))

  const anchor = <T extends SoundClip | Caption>(item: T): T => {
    if (typeof item.start === 'number') return item
    const id = aliases.get(item.start[0])
    return !id || id === item.start[0] ? item : { ...item, start: [id, ...item.start.slice(1)] }
  }
  const bSounds = new Map(donor.sounds.map((item) => [item.id, anchor(item)]))
  for (const [i, a] of left.sounds.entries()) {
    const b = bSounds.get(a.id)
    const drawn = mine.sounds.get(a.id)?.drawn
    const start = drawn?.start ?? 0
    const name = drawn ? soundName(drawn) : (a.source?.name ?? '原声')
    if (!b)
      add('声音', start, `${name}：B 缺少声音`, [a.track], () => editCut(left, { type: 'deleteSound', sound: a.id }), { remove: true })
    else {
      const first = differences.length
      const apply = (next: SoundClip) => {
        const cut = { ...left, sounds: left.sounds.toSpliced(i, 1, next) }
        return !equal(a.source, next.source) || a.transcript !== next.transcript ? markCaptionsForReview(cut, a.id) : cut
      }
      compare(a, b, sound, start, name, [a.track, b.track], (next, key) => {
        // A detached sound has no source or in-point. Its anchor and its source must change together.
        if (key === 'source' || (key === 'start' && !!a.source !== !!b.source))
          next = take(next, b, ['source', 'start', 'inFrame', 'frames', 'speed', 'cutEnd', 'retime'])
        if (key === 'spatial' && next.spatial && b.frames > a.frames) next.spatial = sliceSpatial(next.spatial, 0, a.frames)
        return apply(trimmed(a, next))
      })
      whole(first, name, () => apply(borrowed(b, a)))
    }
    bSounds.delete(a.id)
  }
  for (const b of bSounds.values()) {
    const drawn = theirs.sounds.get(b.id)?.drawn
    add('声音', drawn?.start ?? 0, `${drawn ? soundName(drawn) : (b.source?.name ?? '原声')}：B 新增声音`, [b.track], () =>
      withLinks({ ...left, sounds: [...left.sounds, borrowed(b)] }, donor, b.id),
    )
  }
  const bCaptions = new Map(donor.captions.map((item) => [item.id, anchor(item)]))
  for (const [i, a] of left.captions.entries()) {
    const b = bCaptions.get(a.id)
    const start = mine.captions.get(a.id)?.drawn.start ?? 0
    const name = a.text || '字幕'
    if (!b)
      add('字幕', start, `${name}：B 缺少字幕`, ['captions'], () => ({ ...left, captions: left.captions.toSpliced(i, 1) }), {
        remove: true,
      })
    else {
      const first = differences.length
      const apply = (next: Caption) => ({ ...left, captions: left.captions.toSpliced(i, 1, next) })
      compare(a, b, caption, start, name, ['captions'], (next, key) => {
        const frames = captionDuration(next)
        if (next.positions?.length && frames < captionDuration(key === 'positions' ? b : a))
          next.positions = sliceCaption({ positions: next.positions }, 0, frames).positions
        return apply(next)
      })
      whole(first, name, () => apply(borrowed(b, a)))
    }
    bCaptions.delete(a.id)
  }
  for (const b of bCaptions.values())
    add('字幕', theirs.captions.get(b.id)?.drawn.start ?? 0, `${b.text || '字幕'}：B 新增字幕`, ['captions'], () => ({
      ...left,
      captions: [...left.captions, borrowed(b)],
    }))
  return differences.sort((a, b) => a.frame - b.frame)
}
