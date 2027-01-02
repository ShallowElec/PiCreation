import { expect, test, type Locator, type Page } from '@playwright/test'
import { draftAt, launch, makePicture, media, node, stillCamera, TWO_RUNS, openParams } from './app'

// Delete, undo, copy and paste, compare and select-all are pinned in canvas.e2e.ts.

async function boxOf(picture: Locator) {
  const box = await picture.boundingBox()
  if (!box) throw new Error('the picture has no box')
  return box
}

/**
 * How far the middle of the given pictures, taken together, is from the middle of the window, in pixels, once the camera
 * is at rest: a fit glides there, and a look on the way may already be within a pixel or two while it still moves, so
 * the next click would land on a card still moving. With 更多参数 open at the right, a fit shows the pictures in
 * the part of the window left of it, so the middle is taken of the window up to the panel's left edge, `right`.
 */
async function offCentre(window: Page, pictures: Locator[], right?: number): Promise<number> {
  await stillCamera(window)
  // A box waits for its element as long as the test runs, so a picture whose card lost its media would use up the test
  // without naming the picture.
  const boxes = await Promise.all(pictures.map((p) => p.boundingBox({ timeout: 5_000 })))
  if (boxes.some((b) => !b)) return Infinity
  const left = Math.min(...boxes.map((b) => b?.x ?? 0))
  const top = Math.min(...boxes.map((b) => b?.y ?? 0))
  const far = Math.max(...boxes.map((b) => (b?.x ?? 0) + (b?.width ?? 0)))
  const bottom = Math.max(...boxes.map((b) => (b?.y ?? 0) + (b?.height ?? 0)))
  const [w, h] = await window.evaluate(() => [innerWidth, innerHeight])
  return Math.hypot((left + far) / 2 - (right ?? w ?? 0) / 2, (top + bottom) / 2 - (h ?? 0) / 2)
}

/**
 * Drags the canvas with the right button, so the camera no longer frames anything on purpose. A drag let go of at speed
 * throws the canvas on, which could carry the pictures out of the window, where they are not drawn: reduced motion,
 * which throws nothing, holds while it is let go of.
 */
async function pan(window: Page, by: { x: number; y: number }) {
  await window.emulateMedia({ reducedMotion: 'reduce' })
  await window.mouse.move(150, 500)
  await window.mouse.down({ button: 'right' })
  await window.mouse.move(150 + by.x, 500 + by.y, { steps: 4 })
  await window.mouse.up({ button: 'right' })
  await window.emulateMedia({ reducedMotion: 'no-preference' })
}

test('Backspace removes the selected picture, as Delete does', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '要删的图')
    await node(window, '要删的图').click()
    await window.keyboard.press('Backspace')
    await expect(window.locator('.node')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('Ctrl+D makes a variant of the selected picture beside it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '灯塔')
    await node(window, '灯塔').click()
    await window.keyboard.press('Control+d')
    const variant = window.getByRole('dialog', { name: '生成变体' })
    const one = variant.getByRole('radio', { name: '1 张' })
    await expect(one).toBeFocused()
    await expect(variant.getByRole('button', { name: '生成 1 张' })).toBeEnabled()
    await expect(node(window, '灯塔')).toHaveCount(1)
    await window.keyboard.press('Tab')
    await window.keyboard.press('Enter')
    await expect(node(window, '灯塔')).toHaveCount(2)
    const [a, b] = await Promise.all([boxOf(media(window, '灯塔').first()), boxOf(media(window, '灯塔').last())])
    const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y
    expect(apart).toBe(true)
  } finally {
    await app.close()
  }
})

test('L likes the selected picture, and F fades every picture not liked', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.65, 0.5], '乙')
    // Making a picture selects it once its run has started, which can be after a click on another; so the one made last.
    await node(window, '乙').click()
    await window.keyboard.press('l')
    const liked = node(window, '乙').getByRole('img', { name: '喜欢', exact: true })
    await expect(liked).toBeVisible()
    await media(window, '甲').click()
    await expect(liked).toBeHidden()
    await expect(window.locator('.toolbar2d').getByRole('button', { name: /^喜欢/ })).toBeVisible()
    await window.keyboard.press('f')
    await expect(node(window, '甲')).toHaveCSS('opacity', '0.16')
    await expect(node(window, '乙')).toHaveCSS('opacity', '1')
  } finally {
    await app.close()
  }
})

test('Ctrl+G puts the selected pictures in a frame, and Ctrl+Shift+G takes the frame away and keeps the pictures', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.6, 0.3], '乙')
    // Select-all belongs to the canvas only once the new picture is made and its description box has let go of the keys.
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    await window.mouse.click(120, 600)
    await window.keyboard.press('Control+a')
    await window.keyboard.press('Control+g')
    await expect(window.locator('.frame')).toHaveCount(1)
    // The frame shows before the canvas selects it; its resize handle says it is selected.
    await expect(window.locator('.frame-resize')).toBeVisible()
    await window.keyboard.press('Control+Shift+G')
    await expect(window.locator('.frame')).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(2)
  } finally {
    await app.close()
  }
})

test('Shift+1 brings every picture into view, and Shift+2 only the selected one', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.25, 0.3], '甲')
    await makePicture(window, [0.6, 0.4], '乙')
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    const both = [media(window, '甲'), media(window, '乙')]
    await window.mouse.click(120, 600)
    await pan(window, { x: 300, y: 200 })
    expect(await offCentre(window, both)).toBeGreaterThan(100)
    await window.keyboard.press('Shift+Digit1')
    await expect.poll(() => offCentre(window, both)).toBeLessThan(2)
    await node(window, '甲').click()
    const inspector = await openParams(window)
    await window.keyboard.press('Shift+Digit2')
    // ⇧2 fits the card as drawn, title and line too; the card's wrapper pads that box evenly on every side.
    await expect.poll(async () => offCentre(window, [node(window, '甲')], (await boxOf(inspector)).x)).toBeLessThan(2)
  } finally {
    await app.close()
  }
})

test('Ctrl+0 brings the zoom back to actual size', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '海')
    const picture = node(window, '海')
    await expect(picture).toBeVisible()
    await window.mouse.click(120, 600)
    // Pictures are made on a canvas that opens at actual size.
    const actual = (await boxOf(picture)).width
    await window.mouse.move(400, 300)
    await window.mouse.wheel(0, -200)
    await expect.poll(async () => (await boxOf(picture)).width).toBeGreaterThan(actual * 1.2)
    await window.keyboard.press('Control+0')
    await expect.poll(async () => Math.abs((await boxOf(picture)).width - actual)).toBeLessThan(1)
  } finally {
    await app.close()
  }
})

test("in a picture's 3D view a digit chooses that card, the same one again puts it down, and Enter puts an older result in use", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '海边')
    await expect(node(window, '海边')).toBeVisible()
    await node(window, '海边').click()
    await window.keyboard.press('Enter')
    // Two more results, so two older ones stand behind it, the nearest first.
    for (const results of [2, 3]) {
      await window.keyboard.press('Control+Enter')
      await expect(window.locator('.focus-card.result')).toHaveCount(results - 1, TWO_RUNS)
    }
    const chosen = window.locator('.focus-card.result.chosen')
    await window.keyboard.press('2')
    await expect(chosen).toHaveAttribute('aria-label', '第 1 张')
    await window.keyboard.press('2')
    await expect(chosen).toHaveCount(0)
    await window.keyboard.press('1')
    await expect(chosen).toHaveAttribute('aria-label', '第 2 张')
    await window.keyboard.press('Enter')
    await expect(window.locator('.focus-card.result[aria-label="第 3 张"]')).toHaveCount(1)
    await expect(window.locator('.focus-card.result[aria-label="第 2 张"]')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('Escape closes the focus view first, and only the next Escape lets go of the picture', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '海边')
    await node(window, '海边').click()
    await window.keyboard.press('Enter')
    await expect(window.locator('.focus-scene.open')).toHaveCount(1)
    await window.keyboard.press('Escape')
    await expect(window.locator('.focus-scene.open')).toHaveCount(0)
    const selected = window.locator('.node.selected')
    await expect(selected).toHaveCount(1)
    await window.keyboard.press('Escape')
    await expect(selected).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('Escape on a new picture keeps what was typed as a picture not made yet, unselected, which undo takes away', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await draftAt(window, [0.4, 0.45])
    await window.keyboard.type('还没生成')
    await expect(window.locator('.draft-card')).toHaveCount(1)
    // The kernel takes a while: the card stays until its picture is there, and Escape does nothing to it.
    const answer = Promise.withResolvers<void>()
    await app.context().route('**/rpc/execute', (route) => answer.promise.then(() => route.continue()))
    await window.keyboard.press('Escape')
    await expect(window.locator('.draft-card')).toHaveCount(0)
    const making = window.locator('.making-card')
    await expect(making).toContainText('正在新建')
    await window.keyboard.press('Escape')
    await expect(making.locator('.card2d-field')).toHaveValue('还没生成')
    answer.resolve()
    await expect(making).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(1)
    await expect(window.locator('.node .card2d-prompt')).toHaveText('还没生成')
    await expect(window.locator('.node.selected')).toHaveCount(0)
    await window.keyboard.press('Control+z')
    await expect(window.locator('.node')).toHaveCount(0)
  } finally {
    await app.close()
  }
})
