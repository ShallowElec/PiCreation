import { expect, it } from 'vitest'
import { angleWords } from './angle.ts'

/** The LoRA's words, as its page lists them, and what each stands for. */
const AZIMUTHS = {
  'front view': 0,
  'front-right quarter view': 45,
  'right side view': 90,
  'back-right quarter view': 135,
  'back view': 180,
  'back-left quarter view': 225,
  'left side view': 270,
  'front-left quarter view': 315,
}
const ELEVATIONS = { 'low-angle shot': -30, 'eye-level shot': 0, 'elevated shot': 30, 'high-angle shot': 60 }
const DISTANCES = { 'close-up': 0.6, 'medium shot': 1, 'wide shot': 1.8 }

it('says each of the 96 angles the LoRA knows so that its words read back as that angle', () => {
  const said = Object.entries(AZIMUTHS).flatMap(([a, azimuth]) =>
    Object.entries(ELEVATIONS).flatMap(([e, elevation]) =>
      Object.entries(DISTANCES).map(([d, distance]) => [angleWords({ azimuth, elevation, distance }), `<sks> ${a} ${e} ${d}`]),
    ),
  )
  expect(said).toHaveLength(96)
  for (const [words, known] of said) expect(words).toBe(known)
})

it.each([
  ['a little left of the front', { azimuth: -20, elevation: 0, distance: 1 }, '<sks> front view eye-level shot medium shot'],
  ['nearly once round', { azimuth: 340, elevation: 0, distance: 1 }, '<sks> front view eye-level shot medium shot'],
  ['higher and further than any', { azimuth: 100, elevation: 90, distance: 3 }, '<sks> right side view high-angle shot wide shot'],
])('asks for the nearest angle the LoRA knows from %s', (_, params, words) => {
  expect(angleWords(params)).toBe(words)
})

it('refuses an angle that lacks one of its numbers', () => {
  expect(() => angleWords({ azimuth: 45, elevation: 0 })).toThrow('未指定机位')
  expect(() => angleWords()).toThrow('未指定机位')
})
