import { expect, it } from 'vitest'
import { adjustPose, standing } from './controlPose'

it('moves an individual wrist without pulling the rest of the pose or changing its drag origin', () => {
  const original = standing(1000, 500)
  const wrist = original[4]!
  const moved = adjustPose(original, 1000, 500, 4, -30, 50)
  expect(moved).toEqual(original.with(4, { x: wrist.x - 30, y: wrist.y + 50 }))
  expect(moved[4]).not.toEqual(original[4])
})

it('keeps a pair of standing figures inside a portrait frame and scales a person rigidly even against a corner', () => {
  const first = standing(480, 960, 0.25)
  const second = standing(480, 960, 0.75)
  expect(first.every((p) => p.x > 0 && p.x < 240) && second.every((p) => p.x > 240 && p.x < 480)).toBe(true)
  const moved = adjustPose(first, 480, 960, -1, 5000, -5000, 1.5)
  expect(moved.every((p) => p.x > 0 && p.x < 480 && p.y > 0 && p.y < 960)).toBe(true)
  expect(moved[7]!.x - moved[4]!.x).toBeCloseTo((first[7]!.x - first[4]!.x) * 1.5)
  expect(moved[10]!.y - moved[0]!.y).toBeCloseTo((first[10]!.y - first[0]!.y) * 1.5)
})
