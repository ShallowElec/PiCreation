import { changedLock, finishEdit, lockText, nextTimelineId, splitPicture, withoutClips, withoutSounds } from './editCut'
import { rippleChapters } from './filmClocks'
import { mergeKey, motionAt, type Keyframe } from './motion'
import {
  audible,
  endOf,
  fitsSource,
  laidOut,
  pictureLength,
  settled,
  tied,
  type Caption,
  type Cut,
  type FilmClip,
  type SoundClip,
} from './timeline'

const items = (cut: Cut) => [...cut.clips, ...(cut.overlays ?? []), ...cut.sounds, ...cut.captions]
const checkFrame = (frame: number) => {
  if (!Number.isSafeInteger(frame) || frame < 0) throw new Error('请指定非负的整数帧')
}
const checked = (before: Cut, next: Cut) => {
  const lock = changedLock(before, next)
  if (lock) throw new Error(lockText(lock))
  return next
}

/** Only explicit groups expand the visible selection. Sound and caption links still follow their parent automatically. */
export function selectionOf(cut: Cut, ids: string[]): string[] {
  const selected = new Set(ids)
  const groups = new Set<string>()
  const all = items(cut)
  for (const item of all) if (selected.has(item.id) && item.group) groups.add(item.group)
  return all.filter((item) => selected.has(item.id) || (item.group && groups.has(item.group))).map((item) => item.id)
}

function selection(cut: Cut, ids: string[]) {
  const chosen = new Set(selectionOf(cut, ids))
  if (!chosen.size || ids.some((id) => !chosen.has(id))) throw new Error('找不到选中的片段')
  return chosen
}

export function groupItems(cut: Cut, ids: string[], group: string | null): Cut {
  if (group !== null && (!group.trim() || group.length > 256)) throw new Error('编组 ID 无效')
  const chosen = selection(cut, ids)
  const assign = <T extends { id: string; group?: string }>(item: T): T => {
    if (!chosen.has(item.id)) return item
    const next = { ...item }
    if (group === null) delete next.group
    else next.group = group
    return next
  }
  return checked(cut, {
    ...cut,
    clips: cut.clips.map(assign),
    ...(cut.overlays && { overlays: cut.overlays.map(assign) }),
    sounds: cut.sounds.map(assign),
    captions: cut.captions.map(assign),
  })
}

/** Cut the far edge first: rounding a source in-point twice can lose a frame at fractional speeds. */
function boundary(cut: Cut, at: number, reserved: ReadonlySet<string>): Cut {
  let start = 0
  for (const [index, clip] of cut.clips.entries()) {
    if (start === at) break
    if (clip.excluded) continue
    if (start + clip.frames > at) return splitPicture(cut, index, at - start, nextTimelineId(cut, 'split', reserved), reserved)
    start += clip.frames
  }
  return cut
}

function splice(before: Cut, pictures: FilmClip[], at: number, overwrite: boolean, reserved: ReadonlySet<string>): Cut {
  if (at > pictureLength(before)) throw new Error('插入位置不能超过主画面末尾')
  const end = overwrite ? at + pictureLength({ clips: pictures }) : at
  const cut = boundary(overwrite ? boundary(before, end, reserved) : before, at, reserved)
  const clips: FilmClip[] = []
  const gone = new Set<string>()
  let start = 0
  let inserted = false
  for (const clip of cut.clips) {
    if (!clip.excluded && start === at) {
      clips.push(...pictures)
      inserted = true
    }
    if (!clip.excluded && start >= at && start < end) gone.add(clip.id)
    else clips.push(clip)
    if (!clip.excluded) start += clip.frames
  }
  if (!inserted) clips.push(...pictures)
  if (!gone.size) {
    const placed = { ...cut, clips }
    return overwrite || !cut.chapters?.length ? placed : rippleChapters(placed, at, 0, pictureLength({ clips: pictures }))
  }

  // Only sound belonging to the replaced pictures goes with them. A sync anchor alone is not ownership.
  const { clips: previous } = laidOut(cut)
  const reanchor = (place: Exclude<SoundClip['start'], number>): [string, number] => [
    pictures[0]!.id,
    previous.get(place[0])!.start + place[1] - at,
  ]
  const removed = new Set<string>()
  const sounds = cut.sounds.flatMap((sound): SoundClip | SoundClip[] => {
    if (typeof sound.start === 'number' || !gone.has(sound.start[0])) return sound
    if (!tied(sound.start)) return { ...sound, start: reanchor(sound.start) }
    removed.add(sound.id)
    return []
  })
  const captions = cut.captions.flatMap((caption): Caption | Caption[] => {
    if (caption.soundId && removed.has(caption.soundId)) return []
    if (typeof caption.start === 'number') return caption
    if (removed.has(caption.start[0])) return []
    return gone.has(caption.start[0]) ? { ...caption, start: reanchor(caption.start) } : caption
  })
  return { ...cut, clips, sounds, captions }
}

export function placeClip(cut: Cut, clip: FilmClip, at: number, mode: 'insert' | 'overwrite'): Cut {
  checkFrame(at)
  if (!clip.id || clip.id.length > 256 || items(cut).some((item) => item.id === clip.id)) throw new Error('片段 ID 无效或已存在')
  if (clip.excluded || clip.source?.kind === 'audio') throw new Error('请选择可用的画面片段')
  checkFrame(clip.inFrame)
  if (!Number.isInteger(clip.frames) || clip.frames < 1 || !fitsSource(clip, cut.fps)) throw new Error('源素材余量不足')
  const before = settled(cut)
  return finishEdit(before, splice(before, [clip], at, mode === 'overwrite', new Set([clip.id])))
}

export function moveItems(cut: Cut, ids: string[], delta: number): Cut {
  if (!Number.isSafeInteger(delta)) throw new Error('移动距离必须按帧设置')
  const chosen = selection(cut, ids)
  if (!delta) return cut
  const before = settled(cut)
  const moving = before.clips.filter((clip) => chosen.has(clip.id))
  if (!moving.length) return finishEdit(before, before, chosen, delta)

  // Snap the first selected picture's start to the nearest available slot in the remaining sequence.
  const from = laidOut(before).clips.get(moving[0]!.id)!.start
  const target = Math.max(0, from + delta)
  const clips = before.clips.filter((clip) => !chosen.has(clip.id))
  let start = 0
  let index = 0
  for (const clip of clips) {
    const frames = clip.excluded ? 0 : clip.frames
    if (start + frames / 2 > target) break
    start += frames
    index++
  }
  clips.splice(index, 0, ...moving)
  return finishEdit(before, { ...before, clips }, chosen, start - from)
}

export function removeItems(cut: Cut, ids: string[]): Cut {
  const chosen = selection(cut, ids)
  const before = settled(cut)
  const { overlays, ...rest } = before
  const kept = overlays?.filter((item) => !chosen.has(item.id))
  let next: Cut = {
    ...rest,
    ...(kept?.length && { overlays: kept }),
    captions: before.captions.filter((caption) => !chosen.has(caption.id)),
  }
  const gone = new Set(before.clips.filter((clip) => chosen.has(clip.id)).map((clip) => clip.id))
  if (gone.size) next = withoutClips(next, gone)
  const recordings = new Set(next.sounds.filter((sound) => chosen.has(sound.id)).map((sound) => sound.id))
  if (recordings.size) next = withoutSounds(next, recordings)
  return finishEdit(before, next)
}

/** Paste pictures as one insert. Remap links inside the copy; a copied sound on its own gets the file it was playing. */
export function copyItems(cut: Cut, ids: string[], at: number, newId: () => string): Cut {
  checkFrame(at)
  const chosen = selection(cut, ids)
  const before = settled(cut)
  const laid = laidOut(before)
  const all = items(before)
  let first = Infinity
  for (const item of all) {
    if (!chosen.has(item.id)) continue
    const drawn = laid.clips.get(item.id) ?? laid.sounds.get(item.id)?.drawn ?? laid.captions.get(item.id)?.drawn
    const start = drawn?.start ?? ('start' in item && typeof item.start === 'number' ? item.start : undefined)
    if (start !== undefined) first = Math.min(first, start)
  }
  if (!Number.isFinite(first)) throw new Error('找不到可复制的片段')
  const offset = at - first
  const carried = (item: SoundClip | Caption) => typeof item.start !== 'number' && chosen.has(item.start[0])
  for (const sound of before.sounds) if (carried(sound)) chosen.add(sound.id)
  for (const caption of before.captions) if (carried(caption) || (caption.soundId && chosen.has(caption.soundId))) chosen.add(caption.id)

  const used = new Set(all.map((item) => item.id))
  const groups = new Map<string, string>()
  const existing = new Set(all.map((item) => item.group))
  const copies = new Map<string, string>()
  let serial = 0
  for (const { id, group } of all) {
    if (!chosen.has(id)) continue
    const copy = newId()
    if (!copy || copy.length > 256 || used.has(copy)) throw new Error('片段 ID 无效或已存在')
    copies.set(id, copy)
    used.add(copy)
    if (group && !groups.has(group)) {
      let name = `group-${++serial}`
      while (existing.has(name)) name = `group-${++serial}`
      groups.set(group, name)
    }
  }
  const duplicate = <T extends Pick<FilmClip, 'id' | 'group' | 'template'>>(item: T) => {
    const copy = { ...item, id: copies.get(item.id)!, ...(item.group && { group: groups.get(item.group)! }) }
    // A pasted clip is independent of updates to the template that supplied the original.
    delete copy.template
    return copy
  }
  const pictures = before.clips.filter((clip) => chosen.has(clip.id))
  const placed = pictures.length
    ? splice(before, pictures.map(duplicate), laid.clips.get(pictures[0]!.id)!.start + offset, false, used)
    : before
  const layers = before.overlays
    ?.filter((layer) => chosen.has(layer.id))
    .map((layer) => ({ ...duplicate(layer), start: layer.start + offset }))
  const skipped = new Map<string, number>()
  const sounds = before.sounds
    .filter((sound) => chosen.has(sound.id))
    .map((sound): SoundClip => {
      if (typeof sound.start !== 'number' && copies.has(sound.start[0])) {
        const start: Exclude<SoundClip['start'], number> = [...sound.start]
        start[0] = copies.get(sound.start[0])!
        return { ...duplicate(sound), start }
      }
      const original = laid.sounds.get(sound.id)
      if (!original?.drawn.source) throw new Error('复制的声音缺少可用素材')
      const { drawn } = original
      skipped.set(sound.id, drawn.start - original.start)
      return { ...duplicate(drawn), start: drawn.start + offset }
    })
  const captions = before.captions
    .filter((caption) => chosen.has(caption.id))
    .map((caption): Caption => {
      const soundId = caption.soundId && copies.get(caption.soundId)
      if (typeof caption.start !== 'number' && copies.has(caption.start[0])) {
        const { soundId: _, ...copy } = duplicate(caption)
        const [anchor, frame] = caption.start
        return { ...copy, start: [copies.get(anchor)!, frame - (skipped.get(anchor) ?? 0)], ...(soundId && { soundId }) }
      }
      const drawn = laid.captions.get(caption.id)?.drawn
      if (!drawn) throw new Error('找不到要复制的字幕')
      const { soundId: _, ...copy } = duplicate(drawn)
      const start = drawn.start + offset
      checkFrame(start)
      return { ...copy, start, ...(soundId && { soundId }) }
    })
  return finishEdit(before, {
    ...placed,
    ...(layers?.length && { overlays: [...(placed.overlays ?? []), ...layers].sort((a, b) => a.lane - b.lane) }),
    sounds: [...placed.sounds, ...sounds],
    captions: [...placed.captions, ...captions],
  })
}

function hasGain(sound: SoundClip) {
  const keys = sound.keyframes?.filter((key) => key.volume !== undefined)
  return keys?.length ? keys.some((key) => key.volume! > 0) : sound.volume > 0
}

/** Write ordinary editable gain keys. A ceiling, rather than repeated multiplication, keeps a second pass from ducking twice. */
export function balanceAudio(cut: Cut): Cut {
  if (!audible(cut, 'dialogue')) return cut
  const laid = laidOut(cut)
  const speech = [...laid.sounds.values()]
    .flatMap(({ played }) => (played?.track === 'dialogue' && hasGain(played) ? played : []))
    .sort((a, b) => a.start - b.start)
  if (!speech.length) return cut
  const ramp = Math.max(1, Math.round(cut.fps * 0.2))
  const spans: { start: number; end: number }[] = []
  for (const voice of speech) {
    const last = spans.at(-1)
    if (last && voice.start <= last.end + ramp * 2) last.end = Math.max(last.end, endOf(voice))
    else spans.push({ start: voice.start, end: endOf(voice) })
  }
  const sounds = cut.sounds.map((sound) => {
    if (sound.track === 'dialogue' || !audible(cut, sound.track) || !hasGain(sound)) return sound
    const current = laid.sounds.get(sound.id)
    if (!current?.played) return sound
    const { start, played } = current
    const keys = new Map<number, Keyframe>()
    const ceiling = (sound.volume || 1) * 0.25
    const mark = (frame: number, low: boolean) => {
      const gain = motionAt(sound, frame).volume
      keys.set(frame, { frame, volume: low ? Math.min(gain, ceiling) : gain })
    }
    for (const line of spans) {
      if (line.start >= endOf(played)) break
      if (line.end <= played.start) continue
      const from = Math.max(played.start, line.start) - start
      const to = Math.min(endOf(played), line.end) - 1 - start
      if (from > 0) mark(Math.max(0, from - ramp), false)
      mark(from, true)
      mark(to, true)
      if (to < sound.frames - 1) mark(Math.min(sound.frames - 1, to + ramp), false)
    }
    if (!keys.size) return sound
    for (const key of sound.keyframes ?? []) {
      const frame = key.frame + start
      const duck = spans.some((span) => frame >= span.start && frame < span.end)
      const volume = duck && key.volume !== undefined ? Math.min(key.volume, ceiling) : keys.get(key.frame)?.volume
      keys.set(key.frame, volume === undefined || volume === key.volume ? key : mergeKey(key, { frame: key.frame, volume }))
    }
    return { ...sound, keyframes: [...keys.values()].sort((a, b) => a.frame - b.frame) }
  })
  return checked(cut, { ...cut, sounds })
}
