import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { StarField } from './field'
import { NoiseVeil } from './veil'

/** Animation frames asked for and not yet cancelled. */
let frames: Set<number>
let next = 0

/** A canvas whose 2D context draws nothing, which is all the field and the veil need of one here. */
const canvas = () =>
  ({
    width: 0,
    height: 0,
    clientWidth: 40,
    clientHeight: 30,
    style: { opacity: '' },
    getContext: () => ({
      setTransform: () => undefined,
      clearRect: () => undefined,
      fillRect: () => undefined,
      drawImage: () => undefined,
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: () => undefined,
    }),
  }) as unknown as HTMLCanvasElement

beforeEach(() => {
  frames = new Set()
  vi.stubGlobal('requestAnimationFrame', () => {
    frames.add(++next)
    return next
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  vi.stubGlobal('window', { devicePixelRatio: 1, matchMedia: () => ({ matches: false }) })
  vi.stubGlobal('document', { createElement: canvas })
  vi.stubGlobal('getComputedStyle', () => ({ opacity: '1' }))
})
afterEach(() => {
  vi.unstubAllGlobals()
})

it('asks for no animation frame while the star field is paused, and for one again when it resumes', () => {
  const field = new StarField(canvas(), { grain: 0 })
  expect(frames.size).toBe(1)
  field.pause()
  field.view(100, 50, 2)
  field.dissolve({ x: 0, y: 0, w: 10, h: 10 })
  expect(frames.size).toBe(0)
  field.resume()
  field.resume()
  expect(frames.size).toBe(1)
})

it('keeps a frozen veil still while it covers and thins, and boils it again when thawed', () => {
  const veil = new NoiseVeil(canvas())
  veil.freeze()
  veil.cover()
  veil.thin(0.5, 0)
  expect(frames.size).toBe(0)
  veil.thaw()
  expect(frames.size).toBe(1)
})
