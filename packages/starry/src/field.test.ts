import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { StarField } from './field'

/** Animation frames asked for and not yet run or cancelled. */
let frames: Map<number, FrameRequestCallback>
let next = 0
let clock = 0
/** Dots drawn on any canvas, the field's and its bitmaps'. */
let dots = 0
let resized: () => void
const view = { devicePixelRatio: 1, matchMedia: () => ({ matches: false }) }

/** A 2D canvas that only counts the dots drawn on it. */
const canvas = (w = 1300, h = 1000) =>
  ({
    width: 0,
    height: 0,
    clientWidth: w,
    clientHeight: h,
    getContext: () => ({
      setTransform: () => undefined,
      clearRect: () => undefined,
      fillRect: () => dots++,
      drawImage: () => undefined,
    }),
  }) as unknown as HTMLCanvasElement & { clientWidth: number }

/** Runs the frames asked for, 40 ms after the last, past the 30 fps cap. */
const tick = () => {
  clock += 40
  const due = [...frames.values()]
  frames.clear()
  for (const run of due) run(clock)
}

/** The dots drawn by `act` and the frame after it. */
const drawn = (act: () => void) => {
  const before = dots
  act()
  tick()
  return dots - before
}

beforeEach(() => {
  frames = new Map()
  clock = 1000
  dots = 0
  view.devicePixelRatio = 1
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => {
    frames.set(++next, run)
    return next
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  vi.stubGlobal('window', view)
  vi.stubGlobal('document', { createElement: () => canvas() })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resized = callback
      }
      observe() {}
      disconnect() {}
    },
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
})

it('moves its stars with the view and with time without drawing most of them again', () => {
  const field = new StarField(canvas(), { grain: 0, parallax: 0.04 })
  tick()
  const { stars } = field.stats()
  for (let i = 1; i <= 10; i++) expect(drawn(() => field.view(i * 40, i * 10))).toBeLessThan(stars / 2)
})

const changes: [string, (sky: { clientWidth: number }, field: StarField) => void][] = [
  [
    'the canvas is resized',
    (sky) => {
      sky.clientWidth = 1200
      resized()
    },
  ],
  ['the pixel ratio changes', () => (view.devicePixelRatio = 2)],
  ['the look changes', (_, field) => field.set({ density: 0.9 })],
]

it.each(changes)('draws all its stars again when %s', (_, change) => {
  const sky = canvas()
  const field = new StarField(sky, { grain: 0 })
  tick()
  expect(drawn(() => change(sky, field))).toBeGreaterThan(field.stats().stars * 0.6)
})

it('asks for no frames while motion is off and the view stands still, and draws again when the view moves', () => {
  const field = new StarField(canvas(), { grain: 0 })
  tick()
  field.set({ still: true })
  tick()
  tick()
  expect(frames.size).toBe(0)
  expect(drawn(() => field.view(30, 0))).toBeGreaterThan(0)
  tick()
  expect(frames.size).toBe(0)
})
