import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { setMotion } from '../../motion'
import { View } from '../view'
import { isMouseWheel, useWheel } from './useWheel'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('Element', class {})
})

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

it('a pinch out of a focus view that goes on after it has closed leaves the canvas where it was', () => {
  vi.useFakeTimers()
  vi.stubGlobal('requestAnimationFrame', (frame: (now: number) => void) => setTimeout(() => frame(performance.now()), 16))
  setMotion({ motion: 'normal', still: [] })
  const view = new View()
  view.setCamera({ x: 40, y: 30, z: 0.7 })
  let wheel: (e: object) => void = () => undefined
  const root = { addEventListener: (_: string, heard: typeof wheel) => (wheel = heard), removeEventListener: () => undefined }
  const canvas = { view, rootRef: { current: root }, projectsRef: { current: { shown: false } }, local: () => ({ x: 0, y: 0 }) }
  mount(
    createElement(() => {
      useWheel(canvas as unknown as Parameters<typeof useWheel>[0])
      return null
    }),
  )
  view.openFocus('p')
  vi.advanceTimersByTime(700)
  for (let timeStamp = 0; timeStamp < 900; timeStamp += 16) {
    wheel({ timeStamp, ctrlKey: true, deltaMode: 0, deltaX: 0, deltaY: 6, preventDefault: () => undefined })
    vi.advanceTimersByTime(16)
  }
  vi.useRealTimers()
  expect([view.open, view.camera]).toEqual([null, { x: 40, y: 30, z: 0.7 }])
})
