import { describe, expect, it } from 'vitest'
import { changedLock, editCut } from './editCut'
import { maskAt, retimeSchema } from './effects'
import { motionAt } from './motion'
import { rateAt, sliceRetime, sourceAt, travel } from './retime'
import { cutSchema, emptyCut, framesLeft, playedCut, shortBy, sourceEnd, type Cut, type FilmClip } from './timeline'
import { arrangeRanges } from './transcriptEdit'

const source = { kind: 'video', asset: 'a'.repeat(64) + '.mp4', duration: 4, name: '河岸' } as const
const curve = [
  { frame: 0, speed: 0.5 },
  { frame: 16, speed: 1.5 },
]
const clip: FilmClip = {
  id: 'a',
  name: '河岸',
  source,
  inFrame: 8,
  frames: 16,
  speed: 2,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
  retime: { reverse: true, curve, preservePitch: false },
  keyframes: [
    { frame: 0, x: 0 },
    { frame: 15, x: 1 },
  ],
  effects: [{ type: 'mask', mask: { shape: 'ellipse', x: 0, y: 0.5, width: 0.5, height: 0.5, keys: [{ frame: 15, x: 1, y: 0.5 }] } }],
}
const cut = (): Cut => ({ ...emptyCut('edit'), fps: 10, clips: [clip] })
const detached = () => editCut(cut(), { type: 'detachAudio', clip: 'a', nextId: 'own' })

describe('timeline retiming', () => {
  it('integrates the absolute speed and inverts it for the source limit, including a cut through a ramp', () => {
    expect(rateAt(clip, 8)).toBe(-1)
    expect(sourceEnd(clip)).toBe(24)
    expect(sourceAt(clip, 7)).toBe(18)
    expect(sourceAt(clip, 15)).toBe(8)
    expect(travel(clip, 20)).toBe(22)
    const shortened = { ...clip, source: { ...source, duration: 1.4 } }
    expect(framesLeft(shortened, 10)).toBe(8)
    expect(shortBy(shortened, 10)).toBe(12)
    const fitted = editCut({ ...cut(), clips: [shortened] }, { type: 'cutToSource', clip: 'a' }).clips[0]!
    expect(fitted.frames).toBe(4)
    expect(sourceAt(fitted, 0)).toBeCloseTo(sourceAt(shortened, 12))
    expect(framesLeft(clip, 10)).toBe(26)
    expect(sourceAt({ ...clip, retime: { curve } }, 8)).toBe(14)
  })

  it.each([false, true])('retains fractional source phase through nested trims (reverse: %s)', (reverse) => {
    const original = { ...clip, retime: { reverse, curve } }
    const part = { ...original, ...sliceRetime(original, 3, 9), frames: 9 }
    const next = { ...part, ...sliceRetime(part, 2, 6), frames: 6 }
    for (let n = 0; n < next.frames; n++) {
      expect(sourceAt(next, n)).toBeCloseTo(sourceAt(original, n + 5), 8)
      expect(rateAt(next, n)).toBeCloseTo(rateAt(original, n + 5), 8)
    }
  })

  it('splits reversed ramped pictures, motion, mask and detached sound on a common clock', () => {
    const split = playedCut(cutSchema.parse(editCut(detached(), { type: 'split', clip: 'a', at: 5, nextId: 'b' })))
    expect(split.sounds.map((sound) => sound.frames)).toEqual([5, 11])
    for (const [i, picture] of split.clips.entries()) {
      const sound = split.sounds[i]!
      expect(sound.retime?.preservePitch).toBe(false)
      for (let n = 0; n < picture.frames; n++) {
        const at = picture.start + n
        expect(sourceAt(picture, n)).toBeCloseTo(sourceAt(clip, at), 8)
        expect(sourceAt(sound, n)).toBeCloseTo(sourceAt(clip, at), 8)
        expect(maskAt(picture.effects![0]!.mask!, n).x).toBeCloseTo(at / 15)
        expect(motionAt(picture, n).x).toBeCloseTo(at / 15)
      }
    }
  })

  it('keeps a trimmed, unlinked recording in sync when the reversed picture is then slipped', () => {
    const head = editCut(detached(), { type: 'trimStart', clip: 'a', frames: 13 })
    const tail = editCut(head, { type: 'rippleTrim', clip: 'a', frames: 8 })
    const unlinked = editCut(tail, { type: 'unlinkSound', sound: 'own' })
    const next = playedCut(cutSchema.parse(editCut(unlinked, { type: 'slip', clip: 'a', frames: 2 })))
    expect(next.sounds[0]!.frames).toBe(8)
    for (let n = 0; n < 8; n++) {
      expect(sourceAt(next.sounds[0]!, n)).toBeCloseTo(sourceAt(clip, 3 + n), 8)
      expect(sourceAt(next.clips[0]!, n)).toBeCloseTo(sourceAt(clip, 3 + n) + 2, 8)
    }
  })

  it('slices adjustment masks and independent audio at the source range rather than the destination', () => {
    const before = editCut(detached(), { type: 'unlinkSound', sound: 'own' })
    before.adjustments = [
      { id: 'grade', name: '漏光', start: 0, frames: 16, effects: [{ type: 'blur', amount: 0.5, mask: clip.effects![0]!.mask }] },
    ]
    const next = cutSchema.parse(arrangeRanges(before, [{ start: 4, end: 10 }], () => 'part'))
    const after = playedCut(next)
    expect(after.adjustments![0]!.frames).toBe(6)
    expect(maskAt(after.adjustments![0]!.effects[0]!.mask!, 3).x).toBeCloseTo(7 / 15)
    expect(sourceAt(after.sounds[0]!, 3)).toBeCloseTo(sourceAt(clip, 7))
    expect(sourceAt(after.clips[0]!, 3)).toBeCloseTo(sourceAt(clip, 7))
    expect(changedLock({ ...next, locked: ['picture'] }, { ...next, adjustments: [] })).toBe('picture')
  })

  it('holds the final source frame silently without consuming handles, and rejects incompatible edits', () => {
    const fixed = { ...clip, inFrame: 39, retime: { freeze: true }, keyframes: [{ frame: 0, volume: 2 }] }
    const frozen = { ...cut(), clips: [fixed] }
    expect(sourceAt(fixed, 200)).toBe(39)
    expect(sourceEnd(fixed)).toBe(40)
    expect(rateAt(fixed, 3)).toBe(0)
    expect(shortBy(fixed, 10)).toBe(0)
    expect(shortBy({ ...fixed, inFrame: 40 }, 10)).toBe(16)
    expect(playedCut({ ...detached(), clips: [fixed] }).sounds).toEqual([])
    expect(motionAt(playedCut(frozen).clips[0]!, 5).volume).toBe(0)
    expect(() => editCut(frozen, { type: 'detachAudio', clip: 'a', nextId: 's' })).toThrow('定格')
    expect(() => editCut(cut(), { type: 'setSpeed', clip: 'a', speed: 3 })).toThrow('曲线')
    expect(() => editCut(cut(), { type: 'rippleTrim', clip: 'a', frames: 24 })).toThrow('入点')
    expect(retimeSchema.safeParse({ freeze: true, reverse: true }).success).toBe(false)
  })
})
