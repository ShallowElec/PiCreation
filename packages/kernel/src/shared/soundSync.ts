import type { Spatial } from './productionFields'

/** The base is an implicit key at frame zero, unless the author set one there. */
export function spatialAt(spatial: Spatial, local: number): Pick<Spatial, 'pan' | 'distance'> {
  const { keys } = spatial
  if (!keys?.length) return { pan: spatial.pan, distance: spatial.distance }
  let lo = 0
  let hi = keys.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (keys[mid]!.frame <= local) lo = mid + 1
    else hi = mid
  }
  const previous = keys[lo - 1]
  const { pan, distance } = previous ?? spatial
  const next = keys[lo]
  if (!next || local < 0) return { pan, distance }
  const start = previous?.frame ?? 0
  const t = (local - start) / (next.frame - start)
  return { pan: pan + (next.pan - pan) * t, distance: distance + (next.distance - distance) * t }
}

/** A stereo panner folds the far channel into the near one. Reserve headroom even for a duplicated mono source. */
export function spatialGain({ pan, distance }: Pick<Spatial, 'pan' | 'distance'>): number {
  return 10 ** (-0.9 * distance) / (1 + Math.sin((Math.abs(pan) * Math.PI) / 2))
}
