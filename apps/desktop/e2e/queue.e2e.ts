import { expect, type Page } from '@playwright/test'
import { launch, makePicture, test } from './app'

/** A minute a sampling step: no run in these tests ends by itself, so whatever leaves the queue was cancelled. */
const SLOW = { PICREATION_MOCK_STEP_MS: '60000' }

/** Opens the queue from the row of icons in the corner. */
async function openQueue(window: Page) {
  await window.getByRole('button', { name: '菜单' }).click()
  await window.getByRole('button', { name: /^队列/ }).click()
}

/** The queue's line for the picture made from `prompt`. */
const line = (window: Page, prompt: string) => window.locator('.run', { has: window.getByRole('button', { name: prompt, exact: true }) })

test('cancelling a queued picture leaves the running one going', async () => {
  const app = await launch(undefined, SLOW)
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.4], '雾中灯塔')
    await makePicture(window, [0.7, 0.4], '海边的小屋')
    await expect(window.locator('.bar-status')).toHaveText('排队中')

    await openQueue(window)
    await expect(line(window, '海边的小屋')).toContainText('排队中')
    await line(window, '海边的小屋').getByRole('button', { name: '取消' }).click()
    await expect(line(window, '海边的小屋')).toHaveCount(0)
    await expect(line(window, '雾中灯塔').getByRole('progressbar')).toBeVisible()
    // The cancelled picture is still the one selected, so its bar says it.
    await expect(window.locator('.bar-status')).toHaveText(/^尚未生成/)
  } finally {
    await app.close()
  }
})

test('cancelling the running picture stops it', async () => {
  const app = await launch(undefined, SLOW)
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '雾中灯塔')
    await expect(window.locator('.bar-status')).toHaveText(/^生成中/)

    await openQueue(window)
    await line(window, '雾中灯塔').getByRole('button', { name: '取消' }).click()
    // A running picture leaves the queue only once the backend has stopped and answered.
    await expect(window.getByText('没有在跑的，也没有失败的。')).toBeVisible()
    await expect(window.locator('.bar-status')).toHaveText(/^尚未生成/)
  } finally {
    await app.close()
  }
})
