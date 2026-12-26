import type { StudioData } from '@picreation/plugin-api'
import type { TimedPoint } from './studio'

type Frames = NonNullable<StudioData['pinFrames']>

/** A motion path cannot express an occlusion. Offer only unbroken runs with at least two samples. */
export function pinRuns(frames: Frames, index: number): { first: number; last: number }[] {
  const runs: { first: number; last: number }[] = []
  let first = 0
  for (let at = 0; at <= frames.length; at++) {
    if (frames[at]?.[index]?.[2]) continue
    if (at - first > 1) runs.push({ first, last: at - 1 })
    first = at + 1
  }
  return runs
}

/** Inclusive, zero-based bounds. Keep both endpoints and the actual time of each sampled frame. */
export function pinTrajectory(frames: Frames, index: number, first: number, last: number, limit = 256): TimedPoint[] {
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last >= frames.length || first >= last)
    throw new Error('请选择至少连续两帧的轨迹')
  if (!Number.isInteger(limit) || limit < 2 || limit > 256) throw new Error('轨迹采样点数需在 2 到 256 之间')
  for (let at = first; at <= last; at++) if (!frames[at]![index]?.[2]) throw new Error('请在追踪点持续可见的区间内选取轨迹')
  const span = last - first
  const count = Math.min(limit, span + 1)
  return Array.from({ length: count }, (_, i) => {
    const frame = Math.round((span * i) / (count - 1))
    const [x, y] = frames[first + frame]![index]!
    return { x, y, t: frame / span }
  })
}
