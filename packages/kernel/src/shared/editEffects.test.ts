import { expect, it } from 'vitest'
import { editCut } from './editCut'
import { styleCut } from './editEffects'
import { maskAt, type Effect } from './effects'
import { emptyCut, type Cut, type FilmClip } from './timeline'

const take = (id: string): FilmClip => ({
  id,
  name: id,
  source: { kind: 'video', asset: `${'b'.repeat(64)}.mp4`, name: id },
  frames: 24,
  inFrame: 0,
  speed: 1,
  volume: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
})
const cut: Cut = { ...emptyCut('cut'), clips: [take('a'), take('b')] }
const effects: Effect[] = [
  { type: 'flipX', disabled: true },
  { type: 'blur', amount: 0.5, mask: { shape: 'ellipse', x: 0.2, y: 0.5, width: 0.3, height: 0.3, keys: [{ frame: 20, x: 0.8, y: 0.5 }] } },
]

it('does not move a tracking mask when a clip is split between its control points', () => {
  const next = styleCut(cut, { action: 'set', ids: ['a'], effects })
  const split = editCut(next, { type: 'split', clip: 'a', at: 10, nextId: 'tail' })
  const [first, last] = split.clips
  expect(maskAt(first!.effects![1]!.mask!, 9).x).toBeCloseTo(0.47)
  expect(maskAt(last!.effects![1]!.mask!, 0).x).toBeCloseTo(0.5)
  expect(maskAt(last!.effects![1]!.mask!, 5).x).toBeCloseTo(0.65)
})

it('applies only selected properties to the other take and keeps the saved stack reusable', () => {
  const styled = styleCut(cut, { action: 'set', ids: ['a'], effects, retime: { reverse: true }, transition: 'fade' })
  const saved = styleCut(styled, { action: 'preset', name: '灯光', effects })
  const next = styleCut(saved, { action: 'copy', ids: ['b'], from: 'a', properties: ['effects', 'retime'] })
  expect(next.clips[1]).toMatchObject({ effects, retime: { reverse: true }, transition: 'cut' })
  const cleared = styleCut(next, { action: 'set', ids: ['a', 'b'], effects: [], retime: null })
  expect(cleared.clips[1]).toEqual(cut.clips[1])
  expect(cleared.effectPresets?.[0]?.effects).toEqual(effects)
})

it('refuses a ramp that would silently truncate an independent audio take', () => {
  const voice = {
    id: 'voice',
    track: 'dialogue' as const,
    source: { kind: 'audio' as const, name: 'voice', duration: 1, asset: 'a'.repeat(64) + '.wav' },
    start: 0,
    inFrame: 0,
    frames: 24,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
  }
  const before = { ...cut, sounds: [voice] }
  expect(() =>
    styleCut(before, {
      action: 'set',
      ids: ['voice'],
      retime: {
        curve: [
          { frame: 0, speed: 1 },
          { frame: 24, speed: 2 },
        ],
      },
    }),
  ).toThrow(/声音长度不足/)
  expect(styleCut(before, { action: 'set', ids: ['voice'], retime: { reverse: true } }).sounds[0]).toMatchObject({
    retime: { reverse: true },
    frames: 24,
  })
})

it('blocks adjustments only where they would change a protected picture', () => {
  const locked: Cut = { ...cut, clips: [{ ...take('a'), protected: true }, take('b')] }
  const at = (start: number) => styleCut(locked, { action: 'adjust', layer: { name: '色温', id: 'l', start, frames: 24, effects } })
  expect(() => at(23)).toThrow(/保护|锁定/)
  expect(at(24).adjustments?.[0]?.start).toBe(24)
  expect(() => styleCut(locked, { action: 'set', ids: ['b', 'a'], effects })).toThrow(/保护|锁定/)
  expect(locked.clips[1]?.effects).toBeUndefined()
})
