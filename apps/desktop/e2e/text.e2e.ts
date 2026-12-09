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
    await expect(cabin.locator('.prompt-from')).toContainText('提示词来自「文本 1」')
    await expect(cabin.locator('.card2d-tag.warn')).toHaveText('已改动')
    await cabin.locator('.card2d-media').click()
    await cabin.locator('.card2d-run').click()
    await expect(cabin.locator('.card2d-tag.warn')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a text’s line let go on empty canvas drops a new picture described by the text, which Esc takes away with its line', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], '雾中灯塔')
    await node(window, '雾中灯塔').locator('[data-port-in="prompt"]').click()
    await window.getByRole('button', { name: '新建文本' }).click()
    const text = window.locator('.card2d.text')
    await expect(text).toContainText('雾中灯塔')
    await window.keyboard.press('Shift+Digit1')
    await text.locator('.card2d-out').hover()
    const box = await text.boundingBox()
    if (!box) throw new Error('the text is not on the canvas')
    await window.mouse.down()
    // Below the text, where nothing is.
    await window.mouse.move(box.x + box.width / 2, box.y + box.height + 120, { steps: 8 })
    await window.mouse.up()
    const draft = window.locator('.draft-card')
    await expect(draft.locator('.prompt-from')).toContainText('提示词来自「文本 1」')
    await expect(draft.locator('.port2d.connected')).toHaveCount(1)
    await window.keyboard.press('Escape')
    await expect(draft).toHaveCount(0)
    await expect(window.locator('.node.card2d:not(.text)')).toHaveCount(1)
    await expect(text.locator('.card2d-out.fed')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('a text added from the add panel takes what is typed next, not the canvas’s keys', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('a')
    await window.getByRole('dialog', { name: '添加' }).getByRole('option', { name: '新建文本', exact: true }).click()
    await expect(window.locator('.card2d.text .card2d-field')).toBeFocused()
    await window.keyboard.type('misty mountains')
    await expect(window.locator('.card2d.text .card2d-field')).toHaveValue('misty mountains')
  } finally {
    await app.close()
  }
})

test('the name of a port fed by a text just left of it slides out clear of the text, hovered or with a wire on it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], '雾中灯塔')
    const lighthouse = node(window, '雾中灯塔')
    await lighthouse.locator('[data-port-in="prompt"]').click()
    await window.getByRole('button', { name: '新建文本' }).click()
    const text = window.locator('.card2d.text')
    const port = lighthouse.locator('.port2d.connected')
    await expect(port).toHaveCount(1)
    await window.keyboard.press('Escape')
    /** Which of the text's box and output the port's name tag lies over, once it shows. */
    const tagOver = async () => {
      const tag = await port.locator('.port2d-tag').boundingBox()
      if (!tag) throw new Error('the port shows no name')
      const boxes = [await text.locator('.card2d-box').boundingBox(), await text.locator('.card2d-out').boundingBox()]
      return boxes.filter(
        (b) => b && tag.x < b.x + b.width && b.x < tag.x + tag.width && tag.y < b.y + b.height && b.y < tag.y + tag.height,
      )
    }
    await port.hover()
    expect(await tagOver()).toEqual([])
    // Pressed, the port picks up its wire's end, which snaps back onto it: the canvas holds the pointer from then on.
    await window.mouse.down()
    await expect(lighthouse.locator('.port2d.target')).toHaveCount(1)
    expect(await tagOver()).toEqual([])
    await window.mouse.up()
  } finally {
    await app.close()
  }
})
