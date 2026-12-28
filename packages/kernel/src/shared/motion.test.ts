import { expect, it } from 'vitest'
import { identity, keyframesSchema, motionAt, setKey, sliceKeys, textStyle, withoutChannels } from './motion'

it('combines simultaneous keys, interpolates each property separately and holds it outside its keys', () => {
  const pan = [
    { frame: 2, x: -0.5 },
    { frame: 6, x: 0.5 },
  ]
  const keyframes = setKey(setKey(pan, 4, { volume: 1 }), 6, { volume: 0 })
  const clip = { volume: 2, transform: { ...identity, scale: 2 }, keyframes }
  expect(motionAt(clip, 0)).toMatchObject({ x: -0.5, volume: 1 })
  expect(motionAt(clip, 5)).toMatchObject({ x: 0.25, scale: 2, volume: 0.5 })
  expect(motionAt(clip, 10)).toMatchObject({ x: 0.5, volume: 0 })
})

it('keeps the picture and gain at both ends of a selection within a move', () => {
  const keys = [
    { frame: 0, rotation: 0 },
    { frame: 2, volume: 0 },
    { frame: 6, volume: 1 },
    { frame: 8, rotation: 90 },
  ]
  expect(sliceKeys(keys, 3, 3)).toEqual([
    { frame: 0, rotation: 33.75, volume: 0.25 },
    { frame: 2, rotation: 56.25, volume: 0.75 },
  ])
  expect(sliceKeys(keys, 4, 1)).toEqual([{ frame: 0, rotation: 45, volume: 0.5 }])
})

it('retains different picture and gain curves through two trims and a channel edit', () => {
  const pan = setKey([], 0, { x: 0 }, 'smooth')
  const start = setKey(pan, 0, { volume: 1 }, 'in')
  const keys = setKey(start, 16, { x: 1, volume: 0 })
  const trimmed = keyframesSchema.parse(sliceKeys(sliceKeys(keys, 2, 13), 1, 9))
  for (const frame of [0, 2, 4.5, 8]) {
    const t = (frame + 3) / 16
    const value = motionAt({ keyframes: trimmed, volume: 2 }, frame)
    expect(value.x).toBeCloseTo(t * t * (3 - 2 * t))
    expect(value.volume).toBeCloseTo(1 - t * t)
  }
  const picture = withoutChannels(trimmed[0]!, ['volume'])!
  expect(withoutChannels(picture, ['x'])).toBeUndefined()
  const keyframes = keyframesSchema.parse([picture, trimmed[1]])
  expect(motionAt({ keyframes, volume: 2 }, 1).x).toBeCloseTo(0.15625)
})

it('leaves titles in place when moving and restyling the dialogue subtitles', () => {
  const cut = { captionHeight: 20, captionStyle: { color: '#010203', size: 6 } }
  const title = { lane: 1, style: { size: 12, x: 18 } }
  expect(textStyle(cut, title)).toEqual(textStyle({}, title))
  expect(textStyle(cut, { style: { size: 5 } })).toMatchObject({ y: 80, color: '#010203', size: 5 })
})
