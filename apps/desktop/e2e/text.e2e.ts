import { expect } from '@playwright/test'
import { launch, makePicture, node, test, TWO_RUNS } from './app'

test('a picture’s description made into a text gives a second picture its description, which a run then draws from', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Two pictures side by side, with the inspector beside the second, need more room than the smallest window gives.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await makePicture(window, [0.45, 0.25], '雾中灯塔')
    await makePicture(window, [0.75, 0.25], '海边的小屋')
    const lighthouse = node(window, '雾中灯塔')
    const cabin = node(window, '海边的小屋')
    await expect(cabin).toBeVisible(TWO_RUNS)
    await lighthouse.locator('[data-port-in="prompt"]').click()
    await window.getByRole('button', { name: '新建文本' }).click()
    const text = window.locator('.card2d.text')
    await expect(text).toContainText('雾中灯塔')
    await window.keyboard.press('Shift+Digit1')
    await text.locator('.card2d-out').hover()
    await window.mouse.down()
    await cabin.locator('[data-port-in="prompt"]').hover()
    await expect(cabin.locator('.port2d.target .port2d-tag')).toContainText('文本')
    await window.mouse.up()
    // Its own description is no longer what it would be drawn from, so it is out of date until it runs from the text.
    await expect(cabin.locator('.prompt-from')).toContainText('描述来自「文本 1」')
    await expect(cabin.locator('.card2d-tag.warn')).toHaveText('已改动')
    await cabin.locator('.card2d-media').click()
    await cabin.locator('.card2d-run').click()
    await expect(cabin.locator('.card2d-tag.warn')).toHaveCount(0)
  } finally {
    await app.close()
  }
})
