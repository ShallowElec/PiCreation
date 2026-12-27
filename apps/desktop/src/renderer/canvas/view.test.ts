import type { Preferences } from '@picreation/kernel/shared/api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setMotion } from '../motion'
import type { Camera } from './camera'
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

  it.each([33, 16, 8])('keeps up with a wheel that turns on through a zoom, in frames of %i ms', (ms) => {
    setMotion({ motion: 'normal', still: [] })
    let draw: ((now: number) => void) | undefined
    vi.stubGlobal('requestAnimationFrame', (frame: (now: number) => void) => ((draw = frame), 1))
    vi.stubGlobal('cancelAnimationFrame', () => (draw = undefined))
    const view = new View()
    for (let turned = 0; turned < 500; turned += ms) {
      // The browser hands over a frame's notches just before it draws, and says when the frame began.
      const began = performance.now()
      vi.advanceTimersByTime(1)
      view.zoomSmoothly(2 ** (ms / 500), { x: 0, y: 0 })
      draw?.(began)
      vi.advanceTimersByTime(ms - 1)
    }
    expect(view.camera.z).toBeGreaterThan(1.75)
    expect(view.camera.z).toBeLessThan(2)
  })

  it('stops a pending zoom and applies no inertia with motion off', () => {
    setMotion({ motion: 'off', still: [] })
    const view = new View()
    view.zoomSmoothly(2, { x: 0, y: 0 })
    view.coast({ x: 1, y: 1 })
    expect(view.camera).toEqual({ x: 0, y: 0, z: 2 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never reverses or jumps across the middle of a flight on uneven paints', () => {
    setMotion({ motion: 'normal', still: [] })
    let draw!: FrameRequestCallback
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => ((draw = frame), 1))
    const view = new View()
    const target = { x: 100, y: 0, z: 2 }
    vi.advanceTimersByTime(50)
    const start = performance.now()
    void view.fly(target, 360)
    // Paints relative to takeoff in the off-screen edit: the first predates it, and a 67 ms gap spans peak speed.
    for (const ms of [-46, 54, 104, 137, 204, 237, 287, 320, 354, 370, 387]) {
      const before = view.camera.x
      draw(start + ms)
      expect(view.camera.x - before).toBeGreaterThanOrEqual(0)
      expect(view.camera.x - before).toBeLessThanOrEqual(40)
    }
    expect(view.camera).toEqual(target)
  })

  it('resumes at the pace of the visible frames after a stall near peak speed, without a catch-up jump', async () => {
    setMotion({ motion: 'normal', still: [] })
    let gap = 16
    vi.stubGlobal('requestAnimationFrame', (draw: FrameRequestCallback) => setTimeout(() => draw(performance.now()), gap))
    const view = new View()
    const target = { x: 100, y: 0.1, z: 1.25 }
    view.setCamera({ x: 0, y: 450, z: 1 })
    const landed = view.fly(target, 360)
    vi.advanceTimersByTime(160)
    gap = 240
    vi.advanceTimersByTime(16)
    const before = view.camera.x
    gap = 16
    vi.advanceTimersByTime(240)
    const resumed = view.camera.x
    expect(resumed).toBeGreaterThan(before)
    expect(resumed - before).toBeLessThan(26)
    vi.advanceTimersByTime(16)
    expect(view.camera.x - resumed).toBeLessThan(14)
    vi.advanceTimersByTime(200)
    expect(view.camera).toEqual(target)
    expect(view.settledZoom).toBe(target.z)
    expect(vi.getTimerCount()).toBe(0)
    expect(await landed).toBe(true)
  })

  it('lands on the first paint with glides disabled', async () => {
    setMotion({ motion: 'normal', still: ['glide'] })
    const view = new View()
    const target = { x: 100, y: 50, z: 2 }
    const landed = view.fly(target, 360)
    vi.advanceTimersByTime(16)
    expect(view.camera).toEqual(target)
    expect(vi.getTimerCount()).toBe(0)
    expect(await landed).toBe(true)
  })

  it('eases at both ends and lands on time when frames arrive regularly', () => {
    setMotion({ motion: 'normal', still: [] })
    const view = new View()
    view.glide({ x: 100, y: 0, z: 1 }, 320)
    const quarter = () => {
      vi.advanceTimersByTime(80)
      return view.camera.x
    }
    expect(quarter()).toBeLessThan(25)
    expect(quarter()).toBe(50)
    expect(quarter()).toBeGreaterThan(75)
    expect(quarter()).toBe(100)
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
    ['into a picture is one flight of 600 ms', (view) => view.openFocus('a'), 600],
    ['back into a picture from the editor is a flight as long as asked', (view) => view.openFocus('a', 420), 420],
    [
      'out of a picture is one flight of 600 ms',
      (view) => {
        view.openFocus('a')
        vi.advanceTimersByTime(700)
        view.closeDepth()
      },
      600,
    ],
  ])('%s', (_, move, flight) => {
    setMotion({ motion: 'normal', still: [] })
    const view = new View()
    move(view)
    vi.advanceTimersByTime(32)
    expect(view.flight).toBe(flight)
  })

  it('eases into a picture and out of it as it does any other flight', () => {
    setMotion({ motion: 'normal', still: [] })
    const [view, other] = [new View(), new View()]
    const reached = () => {
      vi.advanceTimersByTime(160)
      return other.camera.x
    }
    view.openFocus('a')
    void other.fly({ x: 1, y: 0, z: 1 }, 600)
    const into = [reached(), view.open?.depth]
    vi.advanceTimersByTime(600)
    view.closeDepth()
    void other.fly({ x: 0, y: 0, z: 1 }, 600)
    const out = [reached(), view.open?.depth]
    expect([into[1], out[1]]).toEqual([into[0], out[0]])
  })

  it.each([
    ['on every frame, as the steps of a pinch ask', 16],
    ['once more half way, as a second Esc does', 304],
  ])('flies out of a picture as if asked once, when asked %s', (_, every) => {
    setMotion({ motion: 'normal', still: [] })
    const [once, often] = [new View(), new View()]
    for (const view of [once, often]) view.openFocus('a')
    vi.advanceTimersByTime(700)
    once.closeDepth()
    const depths = Array.from({ length: 40 }, (_, frame) => {
      if ((frame * 16) % every === 0) often.closeDepth()
      vi.advanceTimersByTime(16)
      return { once: once.open?.depth, often: often.open?.depth }
    })
    expect(depths.map((d) => d.often)).toEqual(depths.map((d) => d.once))
    expect(often.open).toBeNull()
  })

  it.each<[string, (view: View) => void, Camera]>([
    [
      'asked again once another move of the camera cut its flight short',
      (view) => {
        view.setCamera({ x: 5, y: 0, z: 1 })
        view.closeDepth()
      },
      { x: 5, y: 0, z: 1 },
    ],
    ['sent into the editor instead', (view) => view.closeDepth(420, { x: 9, y: 9, z: 2 }), { x: 9, y: 9, z: 2 }],
  ])('a picture on its way out still closes, %s', (_, then, camera) => {
    setMotion({ motion: 'normal', still: [] })
    const view = new View()
    view.openFocus('a')
    vi.advanceTimersByTime(700)
    view.closeDepth()
    vi.advanceTimersByTime(160)
    then(view)
    vi.advanceTimersByTime(700)
    expect([view.open, view.camera]).toEqual([null, camera])
  })

  it.each<[string, (view: View) => void, Camera | undefined]>([
    ['opened', (view) => view.openFocus('a'), undefined],
    ['opened from the editor', (view) => view.openFocus('a', 420, { x: 5, y: 0, z: 1 }), undefined],
    ['edited', () => undefined, { x: 5, y: 0, z: 1 }],
  ])('left while a picture is %s, the canvas is at once as it was before that, and stays so', (_, enter, back) => {
    setMotion({ motion: 'normal', still: [] })
    const view = new View()
    view.setCamera({ x: 5, y: 0, z: 1 })
    enter(view)
    vi.advanceTimersByTime(200)
    view.leave(back)
    const left = [view.open, view.camera]
    vi.advanceTimersByTime(700)
    expect([left, [view.open, view.camera]]).toEqual(Array(2).fill([null, { x: 5, y: 0, z: 1 }]))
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
