import { expect } from '@playwright/test'
import { launch, makePicture, stillCamera, test } from './app'

/** The built-in agent on a scripted model, as pictures run on the fake backend: each prompt adds one picture it describes. */
const FAKE_AGENT = { PICREATION_FAKE_AGENT: '1' }

test('a prompt to the agent shows a receipt, and undoing its turn takes back the picture it added', async () => {
  const app = await launch(undefined, FAKE_AGENT)
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('/')
    const line = window.getByRole('textbox', { name: '让 Agent 做' })
    await expect(line).toBeFocused()
    // The slash opened the line; it is not part of what is asked.
    await expect(line).toHaveValue('')
    await line.fill('雾中灯塔')
    await line.press('Enter')

    const receipt = window.getByRole('status', { name: 'Agent 这一轮的结果' })
    await expect(receipt).toContainText('已完成')
    await expect(receipt).toContainText('模型花费')
    await expect(window.locator('.node')).toHaveCount(1)

    await receipt.getByRole('button', { name: '撤销这一轮' }).click()
    await expect(window.locator('.node')).toHaveCount(0)
    await expect(receipt.getByRole('button', { name: '已撤销这一轮' })).toBeDisabled()

    await line.press('Escape')
    await expect(line).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('what the agent made is in sight and clear of its receipt, and Escape on the canvas folds the line', async () => {
  const app = await launch(undefined, FAKE_AGENT)
  try {
    const window = await app.firstWindow()
    // A picture in the middle, so the agent's goes somewhere around it.
    await makePicture(window, [0.5, 0.45], '海边的小屋')
    await window.keyboard.press('Escape')
    // Off the canvas's middle, where the new picture may come: hovered, a card shows its control row too.
    await window.mouse.move(700, 24)
    await window.keyboard.press('/')
    const line = window.getByRole('textbox', { name: '让 Agent 做' })
    await line.fill('雾中灯塔')
    await line.press('Enter')
    const receipt = window.getByRole('status', { name: 'Agent 这一轮的结果' })
    await expect(receipt).toContainText('已完成')
    await expect(window.locator('.node')).toHaveCount(2)
    await stillCamera(window)
    const made = await window.locator('.node', { hasText: '雾中灯塔' }).locator('.card2d-stack').boundingBox()
    const [shown, size] = [await receipt.boundingBox(), await window.evaluate(() => ({ w: innerWidth, h: innerHeight }))]
    if (!made || !shown) throw new Error('no picture or no receipt')
    const inside = made.x >= 0 && made.y >= 0 && made.x + made.width <= size.w && made.y + made.height <= size.h
    const covered =
      made.x < shown.x + shown.width && shown.x < made.x + made.width && made.y < shown.y + shown.height && shown.y < made.y + made.height
    expect({ inside, covered }).toEqual({ inside: true, covered: false })

    // The canvas has the keys once the line lets go of them; Escape there folds the line, as nothing else is open.
    await line.evaluate((field: HTMLElement) => field.blur())
    await window.keyboard.press('Escape')
    await expect(line).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a turn running with the line closed marks the rail’s Agent item with what it does', async () => {
  const app = await launch(undefined, FAKE_AGENT)
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('/')
    const line = window.getByRole('textbox', { name: '让 Agent 做' })
    // The fake agent holds a turn asked this until it is stopped.
    await line.fill('等到停止')
    await line.press('Enter')
    await expect(window.getByRole('button', { name: '停止' })).toBeVisible()
    await line.press('Escape')
    await expect(line).toHaveCount(0)

    const item = window.getByRole('navigation', { name: '工具' }).getByRole('button', { name: /^Agent 正在做：/ })
    await expect(item.locator('.mark.busy')).toBeVisible()
    await item.click()
    await window.getByRole('button', { name: '停止' }).click()
    await expect(window.getByRole('status', { name: 'Agent 这一轮的结果' })).toContainText('已停止')
    await expect(window.locator('.rail .mark.busy')).toHaveCount(0)
  } finally {
    await app.close()
  }
})
