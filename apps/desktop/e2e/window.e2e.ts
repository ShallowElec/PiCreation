import { expect } from '@playwright/test'
import { launch, test } from './app'

test('opens one window titled PiCreation whose star field resizes its canvas', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await expect(window).toHaveTitle('PiCreation')
    expect(app.windows()).toHaveLength(1)
    // A bare canvas keeps its default 300 px backing store; StarField resizes it to the window.
    const sky = window.locator('canvas.sky')
    await expect.poll(() => sky.evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(300)
  } finally {
    await app.close()
  }
})
