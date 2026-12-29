import { makeSound } from '@picreation/kernel/shared/assemble'
import { editCut } from '@picreation/kernel/shared/editCut'
import { placeClip } from '@picreation/kernel/shared/montage'
import type { Cut, FilmSource, SoundClip } from '@picreation/kernel/shared/timeline'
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
  | { kind: 'insert' | 'append' }
  | { kind: 'replace'; id: string; ripple: boolean }
  | { kind: 'overlay'; lane: number }
  | { kind: 'audio'; track?: SoundClip['track']; lane?: number }

export function placeSource(cut: Cut, source: FilmSource, at: number, target: Destination): { cut: Cut; id: string } {
  if (target.kind === 'replace') {
    const { id, ripple } = target
    return { cut: editCut(cut, { type: 'replaceTake', clip: id, source, ...(ripple && { ripple }) }), id }
  }
  if (target.kind === 'audio') {
    if (source.kind !== 'audio') throw new Error('请将音频素材放到声音轨')
    const sound = makeSound(cut, randomId(), source, at, target)
    if (target.lane) sound.lane = target.lane
    return { cut: editCut(cut, { type: 'addSound', sound }), id: sound.id }
  }
  if (source.kind === 'audio') throw new Error('请将音频素材放到声音轨')
  const clip = makePicture(cut.fps, source)
  const { id } = clip
  if (target.kind === 'overlay') {
    const overlay = { ...clip, source, start: at, volume: 0, lane: target.lane }
    const overlays = [...(cut.overlays ?? []), overlay].sort((a, b) => a.lane - b.lane)
    return { cut: { ...cut, overlays }, id }
  }
  if (target.kind === 'append') return { cut: { ...cut, clips: [...cut.clips, clip] }, id }
  return { cut: placeClip(cut, clip, at, target.kind), id }
}
