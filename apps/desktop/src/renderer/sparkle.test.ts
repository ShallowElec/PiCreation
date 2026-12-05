import { expect, it, vi } from 'vitest'
import { quietSparkles, sparkle } from './sparkle'

it('lets no speck go while the sparkles are quiet, and lets them go again after', () => {
  const requestAnimationFrame = vi.fn(() => 1)
  vi.stubGlobal('requestAnimationFrame', requestAnimationFrame)
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  quietSparkles(true)
  sparkle(10, 10)
  expect(requestAnimationFrame).not.toHaveBeenCalled()
  quietSparkles(false)
  sparkle(10, 10)
  expect(requestAnimationFrame).toHaveBeenCalledOnce()
  vi.unstubAllGlobals()
})

it('draws its specks on a canvas round them, not over the whole window', async () => {
  vi.resetModules()
  const { sparkle } = await import('./sparkle')
  const frames: ((now: number) => void)[] = []
  vi.stubGlobal('requestAnimationFrame', (draw: (now: number) => void) => frames.push(draw))
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  vi.stubGlobal('innerWidth', 2000)
  vi.stubGlobal('innerHeight', 1000)
  vi.stubGlobal('devicePixelRatio', 2)
  const context = new Proxy({}, { get: () => () => ({ addColorStop: () => undefined }) })
  const canvas = { style: {} as Record<string, string>, width: 0, height: 0, setAttribute: () => undefined, getContext: () => context }
  vi.stubGlobal('document', { createElement: () => canvas, body: { append: () => undefined } })
  sparkle(1500, 700, { count: 5 })
  frames.shift()?.(performance.now() + 16)
  const [left = 0, top = 0, width = 0, height = 0] = ['left', 'top', 'width', 'height'].map((side) =>
    Number.parseFloat(canvas.style[side] ?? ''),
  )
  expect(left < 1500 && 1500 < left + width && top < 700 && 700 < top + height).toBe(true)
  expect(width * height).toBeLessThan((2000 * 1000) / 20)
  expect([canvas.width, canvas.height]).toEqual([width * 2, height * 2])
  vi.unstubAllGlobals()
})
