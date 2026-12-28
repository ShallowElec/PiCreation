import type { Spatial, WordTiming } from './productionFields'
import { spatialAt } from './soundSync'
import { positionAt } from './textAnimation'
import type { Caption } from './timeline'

type Clock = (frame: number) => number
type CaptionKeys = Pick<Caption, 'positions' | 'timings'>

/** A slower output clock can collapse several source keys onto one frame. The last authored value wins. */
function rescale<T extends { frame: number }>(keys: T[], frames: number, to: Clock): T[] {
  const result: T[] = []
  for (const key of keys) {
    const frame = Math.max(0, Math.min(frames > 0 ? frames - 1 : Infinity, to(key.frame)))
    if (result.at(-1)?.frame === frame) result.pop()
    result.push({ ...key, frame })
  }
  return result
}

export function scaleSpatial(spatial: Spatial, frames: number, to: Clock): Spatial {
  return spatial.keys?.length ? { ...spatial, keys: rescale(spatial.keys, frames, to) } : spatial
}

/** Pan and distance have an implicit key at zero. A cut through a move must retain its slope at both ends. */
export function sliceSpatial(spatial: Spatial, from: number, frames: number): Spatial {
  const keys = spatial.keys
  if (!keys?.length || frames <= 0) return spatial
  const last = from + frames - 1
  const base = spatialAt(spatial, Math.max(0, from))
  const kept = keys.filter((key) => key.frame > from && key.frame <= last).map((key) => ({ ...key, frame: key.frame - from }))
  if (from < 0 && keys[0]!.frame > 0 && last >= 0) kept.unshift({ ...base, frame: -from })
  if (frames > 1 && last > 0 && keys.at(-1)!.frame > last && kept.at(-1)?.frame !== frames - 1)
    kept.push({ ...spatialAt(spatial, last), frame: frames - 1 })
  if (kept.length > 128) throw new Error('延长后声像关键帧超过 128 个，请先减少关键帧')
  return kept.length ? { ...base, keys: kept } : base
}

/** Local caption clocks include the padding around the words, even when the sound clips their visible window. */
export const captionDuration = ({ frames, lead = 0, trail = 0 }: Pick<Caption, 'frames' | 'lead' | 'trail'>) => frames + lead + trail

export function scaleCaption({ positions, timings }: CaptionKeys, frames: number, to: Clock): CaptionKeys {
  return {
    ...(positions?.length && { positions: rescale(positions, frames, to) }),
    ...(timings?.length && {
      timings: timings.map((word) => {
        const start = Math.max(0, Math.min(frames - 1, to(word.start)))
        return { ...word, start, end: Math.max(start + 1, Math.min(frames, to(word.end))) }
      }),
    }),
  }
}

/** Keep text offsets intact. An empty timing list means silence, not a request to estimate the words again. */
export function sliceCaption({ positions, timings }: CaptionKeys, from: number, frames: number): CaptionKeys {
  const result: CaptionKeys = {}
  const end = from + frames
  if (timings?.length) {
    const kept: WordTiming[] = []
    for (const word of timings) {
      if (word.start >= end) break
      if (word.end > from) kept.push({ ...word, start: Math.max(0, word.start - from), end: Math.min(frames, word.end - from) })
    }
    result.timings = kept
  }
  if (positions?.length) {
    const kept = positions.filter((key) => key.frame >= from && key.frame < end).map((key) => ({ ...key, frame: key.frame - from }))
    if (positions[0]!.frame < from && kept[0]?.frame !== 0) kept.unshift({ ...positionAt(positions, from), frame: 0 })
    if (positions.at(-1)!.frame >= end && kept.at(-1)?.frame !== frames - 1)
      kept.push({ ...positionAt(positions, end - 1), frame: frames - 1 })
    result.positions = kept
  }
  return result
}
