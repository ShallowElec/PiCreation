import { expect, type Page } from '@playwright/test'
import { launch, makePicture, test } from './app'

/** A minute a sampling step: no run in these tests ends by itself, so whatever leaves the queue was cancelled. */
const SLOW = { PICREATION_MOCK_STEP_MS: '60000' }

/** Opens the queue from the tool rail. */
async function openQueue(window: Page) {
  await window.getByRole('button', { name: /^队列/ }).click()
}

/** The run button on the card of the picture made from `prompt`, which shows only while it is neither queued nor running. */
const runButton = (window: Page, prompt: string) => window.locator('[data-node]', { hasText: prompt }).locator('.card2d-run')

/** The queue's line for the picture made from `prompt`. */
const line = (window: Page, prompt: string) => window.locator('.run', { has: window.getByRole('button', { name: prompt, exact: true }) })

test('cancelling a queued picture leaves the running one going', async () => {
  const app = await launch(undefined, SLOW)
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '雾中灯塔')
    await makePicture(window, [0.7, 0.3], '海边的小屋')
    await expect(window.locator('.bar-status')).toHaveText('排队中')
    await expect(window.locator('[data-node]', { hasText: '海边的小屋' }).locator('.card2d-state')).toContainText('排队中第 2 位')

    await openQueue(window)
    await expect(line(window, '海边的小屋')).toContainText('排队中')
    await line(window, '海边的小屋').getByRole('button', { name: '取消' }).click()
    await expect(line(window, '海边的小屋')).toHaveCount(0)
    await expect(line(window, '雾中灯塔').getByRole('progressbar')).toBeVisible()
    // The cancelled picture is not made yet: its card offers to make it again.
    await expect(runButton(window, '海边的小屋')).toHaveText(/^生成/)
  } finally {
    await app.close()
  }
})

test('a running picture shows its progress where its picture will be, not the empty picture', async () => {
  const app = await launch(undefined, SLOW)
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '雾中灯塔')
    const card = window.locator('[data-node]', { hasText: '雾中灯塔' })
    await expect(card.locator('.card2d-state')).toBeVisible()
    await expect(card.locator('.card2d-empty')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('Ctrl+Enter on a picture already queued says so and queues it no second time', async () => {
  const app = await launch(undefined, SLOW)
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '雾中灯塔')
    await makePicture(window, [0.7, 0.3], '海边的小屋')
    await expect(window.locator('.bar-status')).toHaveText('排队中')
    await window.keyboard.press('Control+Enter')
    await expect(window.getByText('已在排队')).toBeVisible()
    await openQueue(window)
    await expect(line(window, '海边的小屋')).toHaveCount(1)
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
    await expect(window.getByText('队列为空')).toBeVisible()
    await expect(runButton(window, '雾中灯塔')).toHaveText(/^生成/)
  } finally {
    await app.close()
  }
})
