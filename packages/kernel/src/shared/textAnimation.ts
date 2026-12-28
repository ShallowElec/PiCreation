/** All times are local to the original cue, including when only a range is rendered. */
import type { PositionKey } from './productionFields'

/** Absolute normalized bottom centre. Hold the nearest sample outside a nonempty track. */
export function positionAt(keys: readonly PositionKey[], frame: number): PositionKey {
  const i = keys.findIndex((key) => key.frame >= frame)
  if (i < 0) return { ...keys.at(-1)!, frame }
  const b = keys[i]!
  if (b.frame === frame) return b
  if (!i) return { ...b, frame }
  const a = keys[i - 1]!
  const t = (frame - a.frame) / (b.frame - a.frame)
  return { frame, x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}
