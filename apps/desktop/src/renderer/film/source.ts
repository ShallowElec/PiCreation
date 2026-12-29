import { makeSound } from '@picreation/kernel/shared/assemble'
import { editCut } from '@picreation/kernel/shared/editCut'
import { placeClip } from '@picreation/kernel/shared/montage'
import { untravel } from '@picreation/kernel/shared/retime'
import { audioTracks, endOf, framesLeft, playedCut, type Cut, type FilmSource, type SoundClip } from '@picreation/kernel/shared/timeline'
import { randomId } from '../bridge'
import { makePicture } from './assemble'

/** Both monitors include the frame under the playhead at O. The stored end is exclusive. */
export interface Marks {
  start?: number
  end?: number
}

export function markAt(marks: Marks, edge: 'start' | 'end', frame: number, length: number): Marks {
  if (!length) return {}
  const at = Math.min(frame, length - 1)
  if (edge === 'start') return marks.end !== undefined && marks.end <= at ? { start: at } : { ...marks, start: at }
  return marks.start !== undefined && marks.start > at ? { end: at + 1 } : { ...marks, end: at + 1 }
}

export function markedRange({ start = 0, end = Infinity }: Marks, length: number) {
  return { start: Math.min(start, Math.max(0, length - 1)), end: Math.min(length, end) }
}

export type Destination =
  | { kind: 'insert' | 'overwrite' | 'append' }
  | { kind: 'replace'; id: string; ripple?: boolean }
  | { kind: 'overlay'; lane?: number }
  | { kind: 'audio'; track?: SoundClip['track']; lane?: number | 'new' }

/** Lanes are materialized by their first item. A new layer goes above existing ones. */
export function nextLane(items: readonly { lane?: number | undefined }[]) {
  const highest = items.reduce((max, item) => Math.max(max, item.lane ?? 0), 0)
  if (highest < 999) return highest + 1
  const used = new Set(items.map((item) => item.lane))
  for (let lane = 1; lane <= 999; lane++) if (!used.has(lane)) return lane
  throw new Error('轨道已达上限，请使用已有轨道')
}

/** Quick use and dropping take the whole file; the source monitor supplies the same reusable window for each edit. */
export function placeSource(
  cut: Cut,
  source: FilmSource,
  at: number,
  target: Destination,
  take?: { inFrame: number; frames: number },
): { cut: Cut; id: string } {
  if (target.kind === 'replace') {
    const { id, ripple } = target
    if (source.kind === 'audio') return { cut: editCut(cut, { type: 'replaceSound', sound: id, source, ...take }), id }
    // The new in-point resets the source phase, but the shot keeps its speed ramp.
    const clip = source.kind === 'video' && take && (cut.clips.find((c) => c.id === id) ?? cut.overlays?.find((c) => c.id === id))
    const window = clip && take ? { inFrame: take.inFrame, frames: Math.floor(untravel(clip, take.frames) + 1e-7) } : take
    return { cut: editCut(cut, { type: 'replaceTake', clip: id, source, ...window, ...(ripple && { ripple }) }), id }
  }
  if (target.kind === 'audio') {
    if (source.kind !== 'audio') throw new Error('请将音频素材放到声音轨')
    if (!source.duration) throw new Error('无法读取声音时长')
    const { frames = framesLeft({ source, inFrame: 0 }, cut.fps) } = take ?? {}
    const open = audioTracks.filter((track) => !cut.locked.includes(track))
    const available = () => {
      const { sounds } = playedCut(cut)
      return open.find((track) => !sounds.some((s) => s.track === track && !s.lane && s.start < at + frames && endOf(s) > at))
    }
    const existing = target.track ?? available()
    const track = existing ?? open[0]
    if (!track) throw new Error('声音轨已锁定')
    const lane = target.lane === 'new' || !existing ? nextLane(cut.sounds.filter((s) => s.track === track)) : target.lane
    const sound = makeSound(cut, randomId(), source, at, { track, frames, ...take })
    if (lane) sound.lane = lane
    return { cut: editCut(cut, { type: 'addSound', sound }), id: sound.id }
  }
  if (source.kind === 'audio') throw new Error('请将音频素材放到声音轨')
  const clip = { ...makePicture(cut.fps, source), ...take }
  const { id } = clip
  if (target.kind === 'overlay') {
    const layers = cut.overlays ?? []
    const overlay = { ...clip, source, start: at, volume: 0, lane: target.lane || nextLane(layers) }
    const overlays = [...layers, overlay].sort((a, b) => a.lane - b.lane)
    return { cut: { ...cut, overlays }, id }
  }
  if (target.kind === 'append') return { cut: { ...cut, clips: [...cut.clips, clip] }, id }
  return { cut: placeClip(cut, clip, at, target.kind), id }
}
