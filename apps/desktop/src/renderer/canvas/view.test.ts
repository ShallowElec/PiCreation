import type { Preferences } from '@picreation/kernel/shared/api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setMotion } from '../motion'
import { View } from './view'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  setMotion({ motion: 'system', still: [] })
})

describe('pulse', () => {
  it.each<[string, Preferences['motion'], Preferences['still'], number, boolean]>([
    ['flashes for as long as a glide at normal speed', 'normal', [], 1200, false],
    ['keeps time with the camera when motion is slow', 'slow', [], 1920, false],
    ['is a highlight held as long when motion is off', 'off', [], 1200, true],
    ['is a highlight held as long when glides are turned off', 'normal', ['glide'], 1200, true],
  ])('%s', (_, motion, still, ms, isStill) => {
    setMotion({ motion, still })
    const view = new View()
    view.pulse('a')
    expect(view.pulsed).toEqual({ id: 'a', n: 1, ms, still: isStill })
    vi.advanceTimersByTime(ms - 1)
    expect(view.pulsed).not.toBeNull()
    vi.advanceTimersByTime(1)
    expect(view.pulsed).toBeNull()
  })

  it('starts again, and lasts its whole length again, when the same thing pulses before the last flash ends', () => {
    setMotion({ motion: 'normal', still: [] })
    const view = new View()
    view.pulse('a')
    vi.advanceTimersByTime(1000)
    view.pulse('a')
    expect(view.pulsed).toMatchObject({ id: 'a', n: 2 })
    vi.advanceTimersByTime(1199)
    expect(view.pulsed).not.toBeNull()
    vi.advanceTimersByTime(1)
    expect(view.pulsed).toBeNull()
  })
})

describe('flight', () => {
  // Node has no animation frames: one every 16 ms of the fake clock.
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (frame: (now: number) => void) => setTimeout(() => frame(performance.now()), 16))
    vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each<[string, (view: View) => void]>([
    ['lands', () => vi.advanceTimersByTime(500)],
    ['is taken over by the user moving the camera', (view) => view.setCamera({ x: 5, y: 0, z: 1 })],
    ['is taken over by a wheel zoom', (view) => view.zoomSmoothly(2, { x: 0, y: 0 })],
  ])('says how long the camera flies until it %s', (_, end) => {
    setMotion({ motion: 'normal', still: [] })
    const view = new View()
    void view.fly({ x: 100, y: 0, z: 1 }, 400)
    expect(view.flight).toBe(400)
    end(view)
    expect(view.flight).toBe(0)
  })

  it.each<[string, (view: View) => void, number]>([
    ['a plain glide, however long, is a nudge', (view) => view.glide({ x: 100, y: 0, z: 1 }, 420), 0],
    ['swinging into a picture is a flight', (view) => view.openDepth('a', 1, 460), 460],
  ])('%s', (_, move, flight) => {
    setMotion({ motion: 'normal', still: [] })
    const view = new View()
    move(view)
    expect(view.flight).toBe(flight)
  })
})
