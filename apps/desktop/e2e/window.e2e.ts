import { fileURLToPath } from 'node:url'
import { _electron as electron, expect, test } from '@playwright/test'

const appDir = fileURLToPath(new URL('..', import.meta.url))

test('opens one window titled PiCreation that draws the star field', async () => {
  const app = await electron.launch({ args: [appDir] })
  try {
    const window = await app.firstWindow()
    await expect(window).toHaveTitle('PiCreation')
    await expect(window.locator('canvas.sky')).toBeVisible()
    expect(app.windows()).toHaveLength(1)
  } finally {
    await app.close()
  }
})
