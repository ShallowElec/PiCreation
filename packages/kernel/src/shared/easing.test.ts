import { expect, it } from 'vitest'
import { cameraKeys } from './cutPresets'
import { editCut } from './editCut'
import { keyframesSchema, mergeKey, motionAt, setKey, sliceKeys, withoutChannels, type Keyframe } from './motion'
import { cutSchema, emptyCut, type FilmClip } from './timeline'

it.each([
  ['linear', 0.25],
  ['in', 0.0625],
  ['out', 0.4375],
  ['smooth', 0.15625],
] as const)('applies %s from the outgoing key to the next key of that channel only', (ease, quarter) => {
  const keyframes: Keyframe[] = [
    { frame: 2, x: 0, volume: 0, ease },
    { frame: 3, y: 1, ease: 'out' },
    { frame: 10, x: 1, volume: 2, ease: 'in' },
  ]
  const item = { keyframes, volume: 1 }
  expect(motionAt(item, 4)).toMatchObject({ x: quarter, volume: 2 * quarter, y: 1 })
  expect(motionAt(item, 1).volume).toBe(0)
  expect(motionAt(item, 11).volume).toBe(2)
})

it('keeps staggered picture and gain trajectories through a split and a second trim inside the same ease', () => {
  const original: FilmClip = {
    id: 'a',
    name: 'A',
    source: { asset: 'a'.repeat(64) + '.mp4', name: 'A', kind: 'video', duration: 2 },
    frames: 25,
    inFrame: 0,
    speed: 1,
    fit: 'cover',
    transition: 'cut',
    transitionFrames: 0,
    volume: 1,
    keyframes: [
      { frame: 0, x: -0.5, ease: 'smooth' },
      { frame: 2, volume: 0, ease: 'in' },
      { frame: 10, opacity: 1, ease: 'out' },
      { frame: 18, opacity: 0, volume: 2 },
      { frame: 24, x: 0.5 },
    ],
  }
  const split = editCut({ ...emptyCut('cut'), clips: [original] }, { type: 'split', clip: 'a', at: 10, nextId: 'b' })
  const trimmed = cutSchema.parse(editCut(split, { type: 'rippleTrim', clip: 'b', frames: 7 }))
  for (let frame = 0; frame < 17; frame++) {
    const expected = motionAt(original, frame)
    const seen = frame < 10 ? motionAt(trimmed.clips[0]!, frame) : motionAt(trimmed.clips[1]!, frame - 10)
    for (const name of ['x', 'opacity', 'volume'] as const) expect(seen[name]).toBeCloseTo(expected[name], 10)
  }
})

it('keeps a trimmed fade and gain independent of a coincident camera preset, edits and key removal', () => {
  const keys = sliceKeys(
    [
      { frame: 0, opacity: 0, ease: 'in' },
      { frame: 16, opacity: 1 },
    ],
    4,
    9,
  )
  const initial = mergeKey(keys[0]!, { frame: 1, volume: 0, ease: 'out' })
  const move = cameraKeys({ frames: 9, keyframes: [initial, { ...keys[1]!, volume: 2 }] }, 'push')
  const keyframes = setKey(move, 0, { volume: 1 })
  const sampled = motionAt({ keyframes, volume: 0 }, 2)
  expect(sampled.scale).toBeCloseTo(1 + 0.15 * 0.15625, 10)
  expect(sampled.opacity).toBeCloseTo((6 / 16) ** 2, 10)
  expect(sampled.volume).toBeCloseTo(1.4375, 10)
  const still = cameraKeys({ frames: 9, keyframes }, 'still')
  const gain = still.flatMap((key) => withoutChannels(key, ['opacity']) ?? [])
  expect(motionAt({ keyframes: keyframesSchema.parse(gain), volume: 0 }, 2).volume).toBeCloseTo(1.4375, 10)
  expect(withoutChannels(gain[0]!, ['volume'])).toBeUndefined()
})
