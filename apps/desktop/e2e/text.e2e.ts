import { expect, type Page } from '@playwright/test'
import { aimInput, cameraOf, launch, makePicture, node, stillCamera, test, TWO_RUNS, openCard } from './app'

/**
 * Shows all cards, and waits for the camera to have gone there and stopped. The fit first waits for the words just
 * written to be saved, so the camera may stand still for a moment before it starts; a press then takes hold of whatever
 * has come under the pointer.
 */
async function showAll(window: Page) {
  const before = await stillCamera(window)
  await window.keyboard.press('Shift+Digit1')
  await expect.poll(() => cameraOf(window)).not.toEqual(before)
  await stillCamera(window)
}

test('a prompt snippet made at one picture’s port adds its words after a second picture’s prompt, which a run then draws from', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Two pictures side by side, with the second's toolbar, need more room than the smallest window gives.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await makePicture(window, [0.45, 0.25], '雾中灯塔')
    await makePicture(window, [0.75, 0.25], '海边的小屋')
    const lighthouse = node(window, '雾中灯塔')
    const cabin = node(window, '海边的小屋')
    await expect(cabin).toBeVisible(TWO_RUNS)
    await lighthouse.click()
    await openCard(lighthouse)
    await lighthouse.getByRole('button', { name: '引入提示词片段' }).click()
    await window.getByRole('button', { name: '新建提示词片段' }).click()
    const text = window.locator('.card2d.text')
    await expect(text.locator('.card2d-field')).toBeFocused()
    await window.keyboard.type('水彩')
    await expect(text.locator('.card2d-field')).toHaveValue('水彩')
    await window.keyboard.press('Escape')
    await showAll(window)
    await text.locator('.card2d-out').hover()
    await window.mouse.down()
    await aimInput(window, cabin, 'prompt')
    await expect(cabin.locator('.drop-zone.target')).toContainText('加入提示词')
    await window.mouse.up()
    // It keeps its own words, the snippet's going after them, so it is out of date until it runs with both.
    await cabin.locator('.card2d-media').click()
    await openCard(cabin)
    const full = cabin.getByRole('region', { name: '完整提示词' })
    const prompt = cabin.locator('textarea.card2d-field')
    await expect(prompt).toHaveValue('海边的小屋')
    await expect(cabin.getByText('提示词片段 1', { exact: true })).toBeVisible()
    await expect(cabin.getByText('已改动', { exact: true })).toBeVisible()
    await expect(full).toHaveText('海边的小屋，水彩')
    await prompt.fill('江上的渡轮')
    await expect(full).toHaveText('江上的渡轮，水彩')
    await prompt.fill('海边的小屋')
    await cabin.getByRole('button', { name: '加在后面' }).click()
    await window.getByRole('menuitemradio', { name: '替换', exact: true }).click()
    await expect(full).toHaveText('水彩')
    // Fit before shrinking the window so the picture's foot is below it. The snippet leaves no field to take the keys.
    await window.keyboard.press('Escape')
    await expect(cabin.locator('button.card2d-prompt')).toHaveText('水彩')
    await window.keyboard.press('Shift+Digit2')
    await stillCamera(window)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => [innerWidth, innerHeight])).toEqual([1024, 640])
    await stillCamera(window)
    await window.keyboard.press('p')
    const run = cabin.locator('.card2d-foot .card2d-run')
    // At fractional canvas zoom Chromium can report a ratio just below 1 even for an unclipped button.
    const buttonInReach = () =>
      run.evaluate((button) => {
        const { left, top, right, bottom, width, height } = button.getBoundingClientRect()
        if (left < 0 || top < 0 || right > innerWidth || bottom > innerHeight || !width || !height) return false
        const x = left + width / 2
        return [top + 1, top + height / 2, bottom - 1].every((y) => button.contains(document.elementFromPoint(x, y)))
      })
    await expect.poll(buttonInReach).toBe(true)
    await window.keyboard.press('e')
    await window.locator('.edit-page').getByRole('button', { name: '回到画布' }).click()
    await stillCamera(window)
    await expect.poll(buttonInReach).toBe(true)
    await window.keyboard.press('Escape')
    await expect(cabin.locator('button.card2d-prompt')).toHaveText('水彩')
    await window.keyboard.press('p')
    await cabin.getByRole('button', { name: '替换', exact: true }).click()
    await window.getByRole('menuitemradio', { name: '加在后面', exact: true }).click()
    await expect(full).toHaveText('海边的小屋，水彩')
    await expect(prompt).toHaveValue('海边的小屋')
    await cabin.locator('.card2d-run').click()
    await expect(cabin.locator('.card2d-tag.warn')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a text’s line let go on empty canvas drops a new picture the text adds to, which Esc takes away with its line', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], '雾中灯塔')
    await openCard(node(window, '雾中灯塔'))
    await node(window, '雾中灯塔').getByRole('button', { name: '引入提示词片段' }).click()
    await window.getByRole('button', { name: '新建提示词片段' }).click()
    const text = window.locator('.card2d.text')
    await expect(text.locator('.card2d-field')).toBeFocused()
    await window.keyboard.press('Escape')
    await showAll(window)
    await text.locator('.card2d-out').hover()
    const box = await text.boundingBox()
    if (!box) throw new Error('the text is not on the canvas')
    await window.mouse.down()
    // Below the text, where nothing is.
    await window.mouse.move(box.x + box.width / 2, box.y + box.height + 120, { steps: 8 })
    await window.mouse.up()
    const draft = window.locator('.draft-card')
    await expect(draft.locator('.prompt-snippet')).toContainText('提示词片段 1')
    await expect(draft.getByRole('region', { name: '完整提示词' })).toBeVisible()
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
    await window.getByRole('dialog', { name: '添加' }).getByRole('option', { name: '新建提示词片段', exact: true }).click()
    await expect(window.locator('.card2d.text .card2d-field')).toBeFocused()
    await window.keyboard.type('misty mountains')
    await expect(window.locator('.card2d.text .card2d-field')).toHaveValue('misty mountains')
  } finally {
    await app.close()
  }
})

test('a note added from the add panel takes what is typed next, and has no port to draw a line from', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('a')
    await window.getByRole('dialog', { name: '添加' }).getByRole('option', { name: '新建便签', exact: true }).click()
    const note = window.locator('.card2d.note')
    await expect(note.locator('.card2d-field')).toBeFocused()
    await window.keyboard.type('周五前交给客户')
    await expect(note.locator('.card2d-field')).toHaveValue('周五前交给客户')
    await expect(note.locator('.card2d-out')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a prompt snippet only reveals its named input while its wire is being moved', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], '雾中灯塔')
    const lighthouse = node(window, '雾中灯塔')
    await openCard(lighthouse)
    await lighthouse.getByRole('button', { name: '引入提示词片段' }).click()
    await window.getByRole('button', { name: '新建提示词片段' }).click()
    const text = window.locator('.card2d.text')
    const port = lighthouse.locator('.port2d.connected')
    await expect(port).toHaveCount(1)
    // The first Escape leaves the new snippet's field, the second its selection.
    await expect(text.locator('.card2d-field')).toBeFocused()
    await window.keyboard.press('Escape')
    await window.keyboard.press('Escape')
    await expect(lighthouse.locator('[data-port-in="prompt"]')).toHaveCount(0)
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
    await expect(lighthouse.locator('.drop-zone[data-port-in="prompt"]')).toBeVisible()
    await window.mouse.up()
  } finally {
    await app.close()
  }
})

/** Adds a text from the add panel in the middle of the window and lets go of its field, leaving it selected. */
async function addText(window: Page) {
  await window.keyboard.press('a')
  await window.getByRole('dialog', { name: '添加' }).getByRole('option', { name: '新建提示词片段', exact: true }).click()
  await expect(window.locator('.card2d.text .card2d-field')).toBeFocused()
  await window.keyboard.press('Escape')
}

test('a text’s card grows with its words, which past its 12 lines the wheel scrolls only while it is selected', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('a')
    await window.getByRole('dialog', { name: '添加' }).getByRole('option', { name: '新建提示词片段', exact: true }).click()
    const text = window.locator('.card2d.text')
    const field = text.locator('.card2d-field')
    await expect(field).toBeFocused()
    const height = async () => (await text.locator('.card2d-box').boundingBox())?.height ?? 0
    const width = async () => (await text.boundingBox())?.width ?? 0
    const empty = await height()
    await field.fill(Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行`).join('\n'))
    await window.keyboard.press('Escape')
    // From 2 lines to the cap of 12.
    await expect.poll(height).toBeGreaterThan(empty * 3)
    const shown = await width()
    // Writing left its words scrolled to the last line.
    await field.evaluate((el) => (el.scrollTop = 0))
    await field.hover()
    await window.mouse.wheel(0, 120)
    await expect.poll(() => field.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    expect(await width()).toBe(shown)
    await window.keyboard.press('Escape')
    await expect(window.locator('.card2d.text.selected')).toHaveCount(0)
    await text.locator('.card2d-words p').hover()
    await window.mouse.wheel(0, 120)
    await expect.poll(width).toBeLessThan(shown)
  } finally {
    await app.close()
  }
})

test('a text added zoomed out to about 30% comes near enough for its field to be written in', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    // Three steps of 1.5 out: 30%.
    for (let i = 0; i < 3; i++) {
      await window.keyboard.press('Control+Minus')
      await stillCamera(window)
    }
    expect((await cameraOf(window)).z).toBeLessThanOrEqual(0.35)
    await window.keyboard.press('a')
    await window.getByRole('dialog', { name: '添加' }).getByRole('option', { name: '新建提示词片段', exact: true }).click()
    const field = window.locator('.card2d.text .card2d-field')
    await expect(field).toBeFocused()
    // Its two empty lines, 40 px at 100%, are as tall on screen: at 30% they were 12 px, one word wide.
    await expect.poll(async () => (await field.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(36)
  } finally {
    await app.close()
  }
})

test('a text’s card grows with the lines being typed, before its field is left', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('a')
    await window.getByRole('dialog', { name: '添加' }).getByRole('option', { name: '新建提示词片段', exact: true }).click()
    const text = window.locator('.card2d.text')
    await expect(text.locator('.card2d-field')).toBeFocused()
    const height = async () => (await text.locator('.card2d-box').boundingBox())?.height ?? 0
    const empty = await height()
    for (const line of ['一', '二', '三', '四']) {
      await window.keyboard.type(line)
      await window.keyboard.press('Shift+Enter')
    }
    await window.keyboard.type('五')
    await expect(text.locator('.card2d-field')).toBeFocused()
    // Five lines are 100 px of words where the empty card holds two, 40 px.
    await expect.poll(height).toBeGreaterThan(empty + 40)
  } finally {
    await app.close()
  }
})

test('the toolbar’s 删除 takes the texts selected with the pictures, as Delete does, and one undo brings them all back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await makePicture(window, [0.3, 0.25], '甲')
    await makePicture(window, [0.6, 0.25], '乙')
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    await window.keyboard.press('Escape')
    await addText(window)
    const [first, text] = [await node(window, '甲').boundingBox(), await window.locator('.card2d.text').boundingBox()]
    if (!first || !text) throw new Error('the cards are not on screen')
    const right = await node(window, '乙').boundingBox()
    // Start beside the picture: the project controls can cover the canvas above it.
    await window.mouse.move(first.x - 30, first.y + first.height / 2)
    await window.mouse.down()
    await window.mouse.move(Math.max(text.x + text.width, (right?.x ?? 0) + (right?.width ?? 0)) + 30, text.y + text.height + 30, {
      steps: 8,
    })
    await window.mouse.up()
    const bar = window.locator('.toolbar2d-pill')
    await expect(bar).toContainText('已选 3 项')
    await bar.getByRole('button', { name: /^删除/ }).click()
    await expect(window.locator('.node')).toHaveCount(0)
    await window.keyboard.press('Control+z')
    await expect(window.locator('.node')).toHaveCount(3)
  } finally {
    await app.close()
  }
})

test('one text selected has the toolbar, whose ⋯ copies or deletes it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await addText(window)
    await expect(window.locator('.card2d.text.selected')).toHaveCount(1)
    await window.locator('.toolbar2d').getByRole('button', { name: '更多', exact: true }).click()
    await expect(window.getByText('复制', { exact: true })).toBeVisible()
    await window.getByText('删除', { exact: true }).click()
    await expect(window.locator('.card2d.text')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a double-click on a card’s name renames it in place, a picture’s without opening it to edit', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], '甲')
    await expect(node(window, '甲')).toBeVisible(TWO_RUNS)
    const name = node(window, '甲').locator('.card2d-name')
    await name.dblclick()
    const field = name.locator('input.rename')
    await expect(field).toBeFocused()
    await field.fill('黄昏灯塔')
    await field.press('Enter')
    await expect(window.locator('.node .card2d-name')).toHaveText('黄昏灯塔')
    await expect(window.locator('.canvas.editing')).toHaveCount(0)
  } finally {
    await app.close()
  }
})
