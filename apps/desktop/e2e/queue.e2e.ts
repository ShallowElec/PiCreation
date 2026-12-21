import { expect, type Page } from '@playwright/test'
import { draftAt, launch, makePicture, newHome, resizeCopiedRecipes, test } from './app'

/** A minute a sampling step: no run in these tests ends by itself, so whatever leaves the queue was cancelled. */
const SLOW = { PICREATION_MOCK_STEP_MS: '60000' }

/**
 * Opens the queue from the tool rail and waits until it has unfolded: it drops in as starry's `motion.flyout` says, so a
 * box read meanwhile sits above where the panel stays.
 */
async function openQueue(window: Page) {
  await window.getByRole('button', { name: /^队列/ }).click()
  await window
    .locator('.flyout', { has: window.locator('.queue-head') })
    .evaluate((panel) => Promise.all(panel.getAnimations().map((a) => a.finished)).then(() => undefined))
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
    const waiting = window.locator('[data-node]', { hasText: '海边的小屋' }).locator('.card2d-state')
    await expect(waiting).toContainText('排队中')
    await expect(waiting).toContainText('第 2 位')

    await openQueue(window)
    await expect(line(window, '海边的小屋')).toContainText('排队中')
    await line(window, '海边的小屋').getByRole('button', { name: '取消' }).click()
    // Its row keeps its place while the pointer is over the queue, so the next one does not move under it.
    await expect(line(window, '海边的小屋')).toContainText('已结束')
    await window.mouse.move(8, 8)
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
    // A running picture's run ends once the backend has stopped and answered; its row stays in its place while the
    // pointer is over the queue, and the emptied queue closes once the pointer leaves.
    await expect(line(window, '雾中灯塔')).toContainText('已结束')
    await window.mouse.move(8, 8)
    await expect(line(window, '雾中灯塔')).toHaveCount(0)
    await expect(window.locator('.queue-head')).toHaveCount(0)
    await expect(runButton(window, '雾中灯塔')).toHaveText(/^生成/)
  } finally {
    await app.close()
  }
})

test('the queue counts runs as its rows do, and a row selects its picture as the camera goes there', async () => {
  const app = await launch(undefined, SLOW)
  try {
    const window = await app.firstWindow()
    // One run of four pictures going and one waiting: the queue counts the runs, as its rows do.
    await draftAt(window, [0.3, 0.3])
    const draft = window.locator('.draft-card')
    for (let i = 0; i < 3; i++) await draft.getByRole('button', { name: '多一张' }).click()
    await draft.locator('.card2d-field').fill('雾中灯塔')
    await draft.locator('.card2d-field').press('Enter')
    await expect(draft).toHaveCount(0)
    // The draft closes before its create and run requests finish. Let draftAt dismiss the first inspector.
    await expect(window.locator('.inspector')).toBeVisible()
    const queue = window.getByRole('button', { name: /^队列/ })
    await expect(queue).toHaveAttribute('aria-label', '队列：1 项生成中')
    await makePicture(window, [0.7, 0.3], '海边的小屋')
    await expect(queue).toHaveAttribute('aria-label', '队列：1 项生成中，1 项排队中')
    await openQueue(window)
    await window.getByRole('button', { name: '雾中灯塔', exact: true }).click()
    await expect(window.locator('.node.selected')).toContainText('雾中灯塔')
  } finally {
    await app.close()
  }
})

test('移除 on a failed run takes it off the queue and the failure mark off the rail', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Above the empty canvas's starters, which a double-click lower down can land on and start a video instead.
    await makePicture(window, [0.3, 0.3], '雾中灯塔')
    await expect(runButton(window, '雾中灯塔')).toBeVisible()
    // A copy asks for more pixels than the stand-in engine has memory for, and fails as a real engine would.
    await window.locator('.toolbar2d').getByRole('button', { name: '更多' }).click()
    await window.getByText('复制参数', { exact: true }).click()
    await expect(window.locator('.toasts p', { hasText: '已复制 1 张图片的参数' })).toBeVisible()
    await resizeCopiedRecipes(app, 2560)
    await window.mouse.move(900, 300)
    await window.keyboard.press('Control+v')
    // The paste reads the clipboard first: Ctrl+Enter waits until the copy has taken over the selection.
    const cards = window.locator('[data-node]', { hasText: '雾中灯塔' })
    await expect(cards).toHaveCount(2)
    await expect(cards.first()).not.toHaveClass(/\bselected\b/)
    await window.keyboard.press('Control+Enter')
    const queue = window.getByRole('button', { name: /^队列/ })
    await expect(queue.locator('.mark')).toHaveText('!')

    await openQueue(window)
    const failed = window.locator('.run', { hasText: '失败' })
    await failed.getByRole('button', { name: '移除' }).click()
    await expect(failed).toHaveCount(0)
    await expect(queue.locator('.mark')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('after a restart the queue’s head keeps 继续全部 and 全部取消 together at its end, and it and the held run’s row stay put as that run goes on', async () => {
  const home = newHome()
  const first = await launch(home, SLOW)
  try {
    const window = await first.firstWindow()
    await makePicture(window, [0.3, 0.3], '雾中灯塔')
    await makePicture(window, [0.7, 0.3], '海边的小屋')
    await expect(window.locator('[data-node]', { hasText: '海边的小屋' }).locator('.card2d-state')).toContainText('排队中')
  } finally {
    await first.close()
  }
  const app = await launch(home, SLOW)
  try {
    const window = await app.firstWindow()
    await openQueue(window)
    const head = window.locator('.queue-head')
    const resume = head.getByRole('button', { name: '继续全部' })
    const cancel = head.getByRole('button', { name: '全部取消' })
    await expect(line(window, '海边的小屋')).toContainText('已暂停')
    const [title, r, c, h] = await Promise.all([head.locator('h3'), resume, cancel, head].map((l) => l.boundingBox()))
    if (!title || !r || !c || !h) throw new Error('the queue’s head is not laid out')
    expect({
      titleAtStart: Math.abs(title.x - h.x) < 1,
      cancelAtEnd: Math.abs(h.x + h.width - (c.x + c.width)) < 1,
      together: c.x - (r.x + r.width) < 24,
    }).toEqual({ titleAtStart: true, cancelAtEnd: true, together: true })

    const held = line(window, '海边的小屋')
    const waited = await held.boundingBox()
    await held.getByRole('button', { name: '继续' }).click()
    await expect(held.getByRole('progressbar')).toBeVisible()
    // Its row gains its meter under the pointer and grows by nothing, so no row under it moves.
    const [after, going] = await Promise.all([head.boundingBox(), held.boundingBox()])
    if (!waited || !after || !going) throw new Error('the queue is not laid out')
    expect({ head: Math.abs(after.y - h.y) < 1, row: Math.abs(going.height - waited.height) < 1 }).toEqual({ head: true, row: true })
  } finally {
    await app.close()
  }
})

test('a queue that fills while it is open grows upwards from above ✦, never over it', async () => {
  const app = await launch(undefined, SLOW)
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '雾中灯塔')
    await window.keyboard.press('Control+c')
    const cards = window.locator('[data-node]', { hasText: '雾中灯塔' })
    for (const count of [2, 3, 4]) {
      await window.mouse.move(900, 300)
      await window.keyboard.press('Control+v')
      await expect(cards).toHaveCount(count)
    }
    await window.keyboard.press('Escape')
    await window.keyboard.press('Control+a')
    // Short, so the rows added below fill the room between the rail's foot, where the queue opens, and ✦.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(640)
    await openQueue(window)
    const rows = window.locator('.flyout .run')
    await expect(rows).toHaveCount(1)
    // Off the rail's button, which would take Ctrl+Enter as a press, so the keys reach the canvas.
    await window.locator('.queue-head h3').click()
    await window.keyboard.press('Control+Enter')
    await expect(rows).toHaveCount(4)
    const panel = window.locator('.flyout', { has: window.locator('.queue-head') })
    const star = await window.locator('.corner .star').boundingBox()
    if (!star) throw new Error('✦ is not laid out')
    await expect
      .poll(async () => {
        const box = await panel.boundingBox()
        return box && { inWindow: box.y >= 0, clearOfStar: box.y + box.height <= star.y }
      })
      .toEqual({ inWindow: true, clearOfStar: true })
  } finally {
    await app.close()
  }
})
