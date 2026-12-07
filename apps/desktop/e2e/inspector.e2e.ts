import { expect } from '@playwright/test'
import { launch, makePicture, test } from './app'

test('in a window narrower than 900 px the inspector is a sheet along the bottom, and ✦ stands above it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // The desktop window keeps to 1024 px or more; a page in a browser, or zoomed in, is this narrow.
    await app.evaluate(({ BrowserWindow }) => {
      const [main] = BrowserWindow.getAllWindows()
      main?.setMinimumSize(1, 1)
      main?.setContentSize(860, 760)
    })
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(860)
    await makePicture(window, [0.5, 0.2], '雾中灯塔')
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

test('a chip’s menu near the foot of the inspector opens upward, inside the panel, which hides what runs past it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(640)
    // Two pictures selected show their shared settings only: a short panel, its last chip well above the window's foot.
    await makePicture(window, [0.35, 0.3], '雾中灯塔')
    await makePicture(window, [0.65, 0.3], '海边的小屋')
    await window.keyboard.press('Escape')
    await window.keyboard.press('Control+a')
    const panel = window.getByRole('complementary', { name: '参数面板' })
    await expect(panel.locator('.inspector-name')).toHaveText('已选 2 张')
    await panel.locator('[data-tip="每次生成几张"]').click()
    const menu = panel.locator('.menu')
    await expect(menu).toBeVisible()
    const [inside, shown] = [await panel.locator('.inspector-body').boundingBox(), await menu.boundingBox()]
    expect(inside && shown && shown.y >= inside.y && shown.y + shown.height <= inside.y + inside.height).toBe(true)
  } finally {
    await app.close()
  }
})
