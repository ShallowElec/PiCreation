import type { Preferences } from '@picreation/kernel/shared/api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setMotion } from '../motion'
import { FOCUS_SWING } from './flight'
import { View, ZOOM_REST } from './view'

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

  it.each([10, 100])('coasts the same distance over 100 ms in frames of %i ms', (ms) => {
    setMotion({ motion: 'normal', still: [] })
    vi.stubGlobal('requestAnimationFrame', (frame: (now: number) => void) => setTimeout(() => frame(performance.now()), ms))
    const view = new View()
    view.coast({ x: 1, y: 0 })
    vi.advanceTimersByTime(100)
    expect(view.camera.x).toBeCloseTo(80.36, 1)
  })

  it.each([
    ['fast', 96],
    ['normal', 160],
    ['slow', 256],
  ] as const)('honours %s motion for zoom and inertia while keeping their destinations', (motion, elapsed) => {
    setMotion({ motion, still: [] })
    const pan = new View()
    const zoom = new View()
    pan.coast({ x: 1, y: -0.5 })
    zoom.zoomSmoothly(2, { x: 0, y: 0 })
    vi.advanceTimersByTime(elapsed)
    expect(zoom.camera.z).toBeCloseTo(1.9305, 3)
    expect(pan.camera.x).toBeCloseTo(113.69, 1)
    vi.advanceTimersByTime(4000)
    expect(pan.camera).toEqual({ x: 220, y: -110, z: 1 })
    expect(zoom.camera.z).toBe(2)
  })

  it('stops a pending zoom and applies no inertia with motion off', () => {
    setMotion({ motion: 'off', still: [] })
    const view = new View()
    view.zoomSmoothly(2, { x: 0, y: 0 })
    view.coast({ x: 1, y: 1 })
    expect(view.camera).toEqual({ x: 0, y: 0, z: 2 })
    expect(vi.getTimerCount()).toBe(0)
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
    [
      'swinging into a picture is a flight while it flies',
      (view) => {
        view.openFocus('a', FOCUS_SWING)
        vi.advanceTimersByTime(32)
      },
      FOCUS_SWING.fly,
    ],
  ])('%s', (_, move, flight) => {
    setMotion({ motion: 'normal', still: [] })
    const view = new View()
    move(view)
    expect(view.flight).toBe(flight)
  })
})

describe('settled zoom', () => {
  /** The frames asked for and not yet drawn; `frames(n)` draws n of them, 16 ms apart. */
  let asked: ((now: number) => void)[] = []
  let clock = 0
  const frames = (n: number) => {
    for (let i = 0; i < n; i++) asked.splice(0).forEach((draw) => draw((clock += 16)))
  }
  beforeEach(() => {
    setMotion({ motion: 'normal', still: [] })
    asked = []
    clock = performance.now()
    vi.stubGlobal('requestAnimationFrame', (draw: (now: number) => void) => asked.push(draw))
    vi.stubGlobal('cancelAnimationFrame', (n: number) => {
      if (n) asked[n - 1] = () => undefined
    })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stays where it was while wheel notches glide the zoom, and takes the zoom once the glide ends', () => {
    const view = new View()
    view.zoomSmoothly(2, { x: 0, y: 0 })
    view.zoomSmoothly(2, { x: 0, y: 0 })
    frames(10)
    expect(view.camera.z).toBeGreaterThan(1.5)
    expect(view.settledZoom).toBe(1)
    frames(60)
    expect(view.settledZoom).toBe(view.camera.z)
  })

  it('takes the zoom of a pinch only once its steps have stopped for a moment', () => {
    const view = new View()
    for (let i = 1; i <= 5; i++) {
      view.setCamera({ x: 0, y: 0, z: 1 + i / 10 }, { zooming: true })
      vi.advanceTimersByTime(ZOOM_REST - 1)
    }
    expect(view.settledZoom).toBe(1)
    vi.advanceTimersByTime(1)
    expect(view.settledZoom).toBe(1.5)
  })
})
