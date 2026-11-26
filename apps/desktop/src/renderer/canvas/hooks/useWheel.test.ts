import { describe, expect, it } from 'vitest'
import { isMouseWheel } from './useWheel'

describe('isMouseWheel', () => {
  it.each([
    ['a notch counted in lines', true, { deltaMode: 1, deltaX: 0, deltaY: 3 }],
    ['a notch of 100 px down', true, { deltaMode: 0, deltaX: 0, deltaY: 100 }],
    ['a notch of 50 px up', true, { deltaMode: 0, deltaX: 0, deltaY: -50 }],
    ['a small vertical step', false, { deltaMode: 0, deltaX: 0, deltaY: 49 }],
    ['a big step with some sideways travel', false, { deltaMode: 0, deltaX: 1, deltaY: 120 }],
    ['a sideways swipe', false, { deltaMode: 0, deltaX: 30, deltaY: 0 }],
  ])('tells a trackpad from a mouse wheel: %s is a mouse wheel: %s', (_, mouse, event) => {
    expect(isMouseWheel(event)).toBe(mouse)
  })
})
