import type { Retime } from './effects'

interface Clock {
  speed?: number
  retime?: Retime
}
interface Window extends Clock {
  inFrame: number
  frames: number
}

/** A ramp is linear in timeline time. Its points are absolute speeds, not multiples of the uniform speed. */
export function rateAt({ speed = 1, retime }: Clock, local: number): number {
  if (retime?.freeze) return 0
  const sign = retime?.reverse ? -1 : 1
  const keys = retime?.curve
  if (!keys) return sign * speed
  let left = keys[0]!
  if (local <= 0) return sign * left.speed
  for (let i = 1; i < keys.length; i++) {
    const right = keys[i]!
    if (local < right.frame) return sign * (left.speed + ((right.speed - left.speed) * (local - left.frame)) / (right.frame - left.frame))
    left = right
  }
  return sign * left.speed
}

/** Integrate the speed rather than rounding a source position at each frame. Extend the first/last speed into handles. */
export function travel({ speed = 1, retime }: Clock, local: number): number {
  if (retime?.freeze) return 0
  const keys = retime?.curve
  if (!keys) return local * speed
  let left = keys[0]!
  let total = 0
  if (local <= 0) return local * left.speed
  for (let i = 1; i < keys.length; i++) {
    const right = keys[i]!
    const span = right.frame - left.frame
    if (local < right.frame) {
      const n = local - left.frame
      return total + n * (left.speed + ((right.speed - left.speed) * n) / (2 * span))
    }
    total += (span * (left.speed + right.speed)) / 2
    left = right
  }
  return total + (local - left.frame) * left.speed
}

/** Invert each trapezoid. Rationalizing the quadratic root avoids cancellation near a constant speed. */
export function untravel({ speed = 1, retime }: Clock, distance: number): number {
  const keys = retime?.curve
  if (!keys) return distance / speed
  let left = keys[0]!
  if (distance <= 0) return distance / left.speed
  for (let i = 1; i < keys.length; i++) {
    const right = keys[i]!
    const span = right.frame - left.frame
    const area = (span * (left.speed + right.speed)) / 2
    if (distance < area) {
      const slope = (right.speed - left.speed) / span
      return left.frame + (2 * distance) / (left.speed + Math.sqrt(left.speed ** 2 + 2 * slope * distance))
    }
    distance -= area
    left = right
  }
  return left.frame + distance / left.speed
}

export const sourceStart = (item: Pick<Window, 'inFrame' | 'retime'>) => item.inFrame + (item.retime?.phase ?? 0)

/** A reversed frame samples the lower edge of its *own* interval, never the exclusive end of the file. */
export function sourceAt(item: Window, local: number): number {
  const distance = item.retime?.reverse ? travel(item, item.frames) - travel(item, local + 1) : travel(item, local)
  return sourceStart(item) + distance
}

/** Keep the same source interval after a split, including a sub-frame remainder at any speed. */
export function sliceRetime(item: Window, from: number, frames: number): Pick<Window, 'inFrame' | 'retime'> {
  const { retime } = item
  if (retime?.freeze || (!from && frames === item.frames)) return { inFrame: item.inFrame, ...(retime && { retime }) }
  const end = from + frames
  const source = sourceAt(item, retime?.reverse ? end - 1 : from)
  const inFrame = Math.floor(source + 1e-7)
  const phase = source - inFrame
  if (!retime) return phase > 1e-7 ? { inFrame, retime: { phase } } : { inFrame }
  const { phase: _, ...next } = retime
  if (retime.curve) {
    const curve = [{ frame: 0, speed: Math.abs(rateAt(item, from)) }]
    for (const key of retime.curve) if (key.frame > from && key.frame <= end) curve.push({ ...key, frame: key.frame - from })
    const last = curve.at(-1)!
    const speed = Math.abs(rateAt(item, end))
    if (frames > 0 && last.speed !== speed) curve.push({ frame: frames, speed })
    if (curve.length > 16) throw new Error('延长后变速点超过 16 个，请先减少变速点')
    next.curve = curve
  }
  return { inFrame, retime: phase > 1e-7 ? { ...next, phase } : next }
}
