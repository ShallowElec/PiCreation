import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { launch, makePicture, newHome, test } from './app'

test('in a window narrower than 900 px the 2D canvas’s inspector is a sheet along the bottom, and ✦ stands above it', async () => {
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ preferences: { canvas2d: true } }))
  const app = await launch(home)
  try {
    const window = await app.firstWindow()
    // The desktop window keeps to 1024 px or more; a page in a browser, or zoomed in, is this narrow.
    await app.evaluate(({ BrowserWindow }) => {
      const [main] = BrowserWindow.getAllWindows()
      main?.setMinimumSize(1, 1)
      main?.setContentSize(860, 760)
    })
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(860)
    await makePicture(window, [0.5, 0.4], '雾中灯塔')
    const sheet = window.getByRole('complementary', { name: '参数面板' })
    await expect(sheet).toBeVisible()
    // The sheet slides up from the bottom edge; its box is measured once it is in place.
    await expect.poll(async () => (await sheet.boundingBox())?.y).toBeCloseTo(760 * 0.55, 0)
    const [star, panel] = [await window.locator('.corner .star').boundingBox(), await sheet.boundingBox()]
    expect(star && panel && star.y + star.height <= panel.y).toBe(true)
  } finally {
    await app.close()
  }
})
