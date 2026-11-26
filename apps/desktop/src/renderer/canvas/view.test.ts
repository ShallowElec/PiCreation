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
