import { fileURLToPath } from 'node:url'
import { _electron as electron, expect, test } from '@playwright/test'

const appDir = fileURLToPath(new URL('..', import.meta.url))

test('opens one window titled PiCreation whose star field sizes its canvas to the window', async () => {
  const app = await electron.launch({ args: [appDir] })
  try {
    const window = await app.firstWindow()
    await expect(window).toHaveTitle('PiCreation')
    expect(app.windows()).toHaveLength(1)
    // Only StarField sets the backing store to the CSS size times the device pixel ratio; a bare canvas stays 300 wide.
    const sky = window.locator('canvas.sky')
    await expect
      .poll(() => sky.evaluate((c: HTMLCanvasElement) => c.width === Math.round(c.clientWidth * Math.min(2, devicePixelRatio))))
      .toBe(true)
    expect(await sky.evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(300)
  } finally {
    await app.close()
  }
})
