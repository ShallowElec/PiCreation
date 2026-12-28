import { z } from 'zod'
import { boxSchema } from './finish'
import { frame, itemId, spatialSchema, type Spatial } from './productionFields'

const type = z.literal('soundSync')
const id = itemId.describe('Timeline sound or video with its own audio; use the detached sound ID if detached.')
export const soundSyncSchema = z.discriminatedUnion('action', [
  z.strictObject({
    type,
    action: z.literal('align'),
    reference: itemId.describe('Timeline sound or video whose playing trim provides the guide waveform.'),
    recording: z.union([
      z.strictObject({ id: itemId.describe('Existing external audio on the timeline; retain its edits and links.') }),
      z.strictObject({ ref: itemId.describe('Audio media reference to add to dialogue.') }),
    ]),
    maxOffsetSeconds: z
      .number()
      .min(1)
      .max(300)
      .optional()
      .describe('Search either side of the guide trim start, default 30 seconds. Ambiguous matches do not move anything.'),
  }),
  z.strictObject({
    type,
    action: z.literal('spatial'),
    id,
    spatial: spatialSchema.describe(
      'Replace stereo placement. Pan −1 left to 1 right; distance 0 near to 1 far (−18 dB). Up to 128 linear keys at local frames. Set both to 0 without keys to reset.',
    ),
  }),
  z.strictObject({
    type,
    action: z.literal('follow'),
    id,
    picture: itemId.describe('Overlapping picture or overlay ID. Bake its screen motion into stereo keys.'),
    box: boxSchema.optional().describe('Optional subject rectangle on the video. Track its centre instead of the picture centre.'),
    frame: frame
      .optional()
      .describe('Absolute cut frame of the monitor box. Without a frame, the box is on the first fitted frame before transforms.'),
    distance: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('Distance at normal picture scale, 0 near to 1 far. Defaults to the current placement.'),
  }),
])
export type SoundSyncOp = z.infer<typeof soundSyncSchema>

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
