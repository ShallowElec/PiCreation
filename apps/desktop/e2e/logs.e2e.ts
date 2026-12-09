import { expect } from '@playwright/test'
import { launch, makePicture, node, test } from './app'

test('what the backend logs while it makes a picture shows in the log, under the plugin name', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '雾中灯塔')
    await expect(node(window, '雾中灯塔')).toBeVisible()
    await window.getByRole('button', { name: '页面' }).click()
    await window.getByRole('button', { name: /^引擎与平台/ }).click()
    await expect(window.getByRole('log').locator('.log-line', { hasText: '雾中灯塔' })).toContainText('演示引擎')
  } finally {
    await app.close()
  }
})
