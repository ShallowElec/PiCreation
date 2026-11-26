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
