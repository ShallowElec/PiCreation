import { fileURLToPath } from 'node:url'
import { expect, type Page } from '@playwright/test'
import { aimInput, draftAt, launch, makePicture, newHome, node, startWire, test, TWO_RUNS, openParams, openCard } from './app'

test('in a window narrower than 900 px the inspector is a sheet along the bottom', async () => {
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
    const sheet = await openParams(window)
    // The sheet slides up from the bottom edge; its box is measured once it is in place.
    await expect.poll(async () => (await sheet.boundingBox())?.y).toBeCloseTo(760 * 0.55, 0)
    // Editing takes the whole page. Its own panel and state row replace the canvas sheet.
    const picture = node(window, '雾中灯塔')
    await expect(picture.locator('.card2d-state')).toHaveCount(0)
    await picture.click()
    await window.keyboard.press('e')
    const edit = window.locator('.edit-page')
    await expect(edit).toBeVisible()
    await expect(edit.getByRole('complementary', { name: '编辑面板' })).toBeVisible()
    await expect(edit.getByRole('list', { name: '编辑步骤' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('in an 800 × 640 page with the sheet open, the rail fits between the header and the sheet', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => {
      const [main] = BrowserWindow.getAllWindows()
      main?.setMinimumSize(1, 1)
      main?.setContentSize(800, 640)
    })
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(800)
    await makePicture(window, [0.5, 0.2], '雾中灯塔')
    const sheet = await openParams(window)
    await expect.poll(async () => (await sheet.boundingBox())?.y).toBeCloseTo(640 * 0.55, 0)
    const box = (selector: string) => window.locator(selector).boundingBox()
    const [rail, bar, panel] = await Promise.all([box('.rail'), box('.frame-header'), sheet.boundingBox()])
    if (!rail || !bar || !panel) throw new Error('the rail, the header or the sheet is missing')
    expect(rail.y).toBeGreaterThanOrEqual(bar.y + bar.height)
    expect(rail.y + rail.height).toBeLessThanOrEqual(panel.y)
  } finally {
    await app.close()
  }
})

/**
 * Whether the menu open in the window lies wholly inside it and is what the pointer would hit at each of its corners
 * (just inside its rounded ones), so that nothing, a panel or a card, draws over any part of it.
 */
const drawnWhole = (window: Page) =>
  window.locator('.menu').evaluate((menu) => {
    const box = menu.getBoundingClientRect()
    const inside = box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight
    const corners = [
      [box.left + 14, box.top + 14],
      [box.right - 14, box.top + 14],
      [box.left + 14, box.bottom - 14],
      [box.right - 14, box.bottom - 14],
    ]
    return inside && corners.every(([x = 0, y = 0]) => menu.contains(document.elementFromPoint(x, y)))
  })

test('a chip’s menu near the foot of a short inspector shows whole, over the panel, which would hide what runs past it', async () => {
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
    await expect(window.locator('.selection-bar')).toContainText('已选 2 张')
    const panel = await openParams(window)
    await panel.locator('[data-tip="数量"]').click()
    await expect(window.locator('.menu')).toBeVisible()
    expect(await drawnWhole(window)).toBe(true)
  } finally {
    await app.close()
  }
})

test('a chip’s menu opened with Enter takes the keyboard: Tab reaches the next choice, Enter picks it, and the chip has the focus again', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // One picture selected, whose Enter flies into it: on the chip, Enter is the chip's.
    await makePicture(window, [0.5, 0.3], '雾中灯塔')
    await openCard(node(window, '雾中灯塔'))
    const chip = node(window, '雾中灯塔').locator('[data-tip^="尺寸 "]')
    await chip.focus()
    await window.keyboard.press('Enter')
    await expect(window.locator('.menu [aria-checked="true"]')).toBeFocused()
    await window.keyboard.press('Tab')
    const next = (await window.locator('.menu .menu-item:focus').textContent()) ?? ''
    await window.keyboard.press('Enter')
    await expect(window.locator('.menu')).toHaveCount(0)
    expect(next).toContain(await chip.textContent())
    await expect(chip).toBeFocused()
    await expect(window.locator('.focus-scene.open')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('after a pick with the pointer from a card chip’s menu, Enter flies into the one picture selected', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], '雾中灯塔')
    await openCard(node(window, '雾中灯塔'))
    await node(window, '雾中灯塔').locator('[data-tip^="模型："]').click()
    await window.locator('.menu .picker-row[aria-label]:not([aria-disabled])').first().click()
    await expect(window.locator('.menu')).toHaveCount(0)
    await window.keyboard.press('Enter')
    await expect(window.locator('.focus-scene.open')).toHaveCount(1)
    await expect(window.locator('.menu')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a card’s model menu beside the inspector shows whole, over the inspector, and keeps its size at any zoom', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1024)
    // Its right edge near the panel, which takes the right of the window: the menu, opening at its chip, is over it.
    await makePicture(window, [0.55, 0.3], '雾中灯塔')
    await openParams(window)
    await openCard(node(window, '雾中灯塔'))
    const model = node(window, '雾中灯塔').locator('[data-tip^="模型："]')
    await model.click()
    await expect(window.locator('.menu')).toBeVisible()
    expect(await drawnWhole(window)).toBe(true)
    const width = async () => (await window.locator('.menu').boundingBox())?.width
    const before = await width()
    await window.keyboard.press('Escape')
    await window.keyboard.press('Control+Minus')
    await model.click()
    await expect.poll(width).toBe(before)
  } finally {
    await app.close()
  }
})

test('an edit step’s model menu opens whole beside the step’s settings, and a model picked there is the step’s', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '雾中灯塔')
    const picture = node(window, '雾中灯塔')
    await expect(picture.locator('.card2d-state')).toHaveCount(0)
    await picture.click()
    await window.keyboard.press('e')
    const panel = window.getByRole('complementary', { name: '编辑面板' })
    await panel.locator('[data-tip^="模型：自动"]').click()
    await expect(window.locator('.menu')).toBeVisible()
    expect(await drawnWhole(window)).toBe(true)
    const row = window.locator('.menu .picker-row[aria-label]:not([aria-disabled])').first()
    const name = await row.getAttribute('aria-label')
    await row.click()
    await expect(window.locator(`[data-tip="模型：${name}"]`)).toBeVisible()
  } finally {
    await app.close()
  }
})

test('the inspector of a picture with an input and a text for its prompt does not scroll sideways', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await makePicture(window, [0.3, 0.3], '雾中灯塔')
    await makePicture(window, [0.6, 0.3], '海边的小屋')
    const lighthouse = node(window, '雾中灯塔')
    const cabin = node(window, '海边的小屋')
    await expect(cabin).toBeVisible(TWO_RUNS)
    await openCard(cabin)
    await cabin.getByRole('button', { name: '引入提示词片段' }).click()
    await window.getByRole('button', { name: '新建提示词片段' }).click()
    // The new snippet's field takes the keys; left, the drag below types nothing into it.
    await expect(window.locator('.card2d.text .card2d-field')).toBeFocused()
    await window.keyboard.press('Escape')
    await startWire(window, lighthouse)
    await aimInput(window, cabin, 'reference')
    await window.mouse.up()
    await cabin.locator('.card2d-media').click()
    const body = (await openParams(window)).locator('.inspector-body')
    // The text's row and the lighthouse's, with its role's chip.
    await expect(body.locator('.input-row')).toHaveCount(2)
    expect(await body.evaluate((b) => b.scrollWidth - b.clientWidth)).toBe(0)
  } finally {
    await app.close()
  }
})

test('a model and where it runs, picked in 更多参数 while the card is too small for them, are the card’s too', async () => {
  // A second backend offers MOSS-Image SFT as well, so where it runs is a choice.
  const env = { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/backends', import.meta.url)) }
  const app = await launch(newHome(), env)
  try {
    const window = await app.firstWindow()
    await draftAt(window, [0.35, 0.3])
    const draft = window.locator('.draft-card')
    await draft.locator('[data-tip^="模型："]').click()
    await window.getByRole('menuitemradio', { name: 'MOSS-Image Base' }).click()
    await draft.locator('.card2d-field').click()
    await window.keyboard.type('雾中灯塔')
    await window.keyboard.press('Enter')
    const card = node(window, '雾中灯塔')
    await expect(card).toBeVisible(TWO_RUNS)
    const panel = await openParams(window)
    await openCard(card)
    const [model, where] = [card.locator('[data-tip^="模型："]'), card.locator('.card2d-chips .chip').nth(1)]

    await expect(panel.locator('[data-tip^="模型："]')).toHaveCount(0)
    for (let out = 0; out < 2; out++) await window.locator('.zoom-cluster').getByRole('button', { name: /^缩小/ }).click()
    await panel.locator('[data-tip="模型：MOSS-Image Base"]').click()
    await window.getByRole('menuitemradio', { name: 'MOSS-Image SFT' }).click()
    await window.getByRole('menuitemradio', { name: '第二个演示后端', exact: true }).click()
    await expect(panel.locator('[data-tip="运行于：第二个演示后端"]')).toBeVisible()
    for (let back = 0; back < 2; back++) await window.keyboard.press('Control+Equal')
    // A card drawn too small for its controls closes.
    await openCard(card)
    await expect(model).toHaveText('MOSS-Image SFT')
    await expect(where).toHaveText('第二个演示后端')
  } finally {
    await app.close()
  }
})

test('a LoRA with a long name keeps to its own column in the inspector, cut short, clear of its slider', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '雾中灯塔')
    const id = await window.locator('.node.selected').getAttribute('data-node')
    // A LoRA no backend offers here reads as its id, which can be as long as any file name.
    const name = 'CinematicFilmGrainPortraitLightingXL0001'
    const set = await window.evaluate(
      async (args) => {
        const res = await fetch('/rpc/execute', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify([{ command: 'image.setRecipe', args }]),
        })
        return ((await res.json()) as { ok: boolean }).ok
      },
      { id, recipe: { loras: [{ id: name, strength: 0.8 }] } },
    )
    expect(set).toBe(true)
    const row = (await openParams(window)).locator('.lora-row')
    await expect(row.locator('.lora-name')).toHaveAttribute('data-tip', name)
    // Where the name's text shows to: its end, or its box's where the box cuts it short.
    const clear = await row.evaluate((r) => {
      const [label, slider] = [r.querySelector('span'), r.querySelector('.slider')]
      if (!label || !slider) return false
      const text = document.createRange()
      text.selectNodeContents(label)
      const end = text.getBoundingClientRect().right
      const shown = getComputedStyle(label).overflowX === 'hidden' ? Math.min(end, label.getBoundingClientRect().right) : end
      return shown <= slider.getBoundingClientRect().left
    })
    expect(clear).toBe(true)
  } finally {
    await app.close()
  }
})

test('a model’s own fields show in a section under its name, and a change to one is one step to undo', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], '雾中灯塔')
    await openCard(node(window, '雾中灯塔'))
    await node(window, '雾中灯塔').locator('[data-tip^="模型："]').click()
    await window.getByRole('menuitemradio', { name: '演示工作流' }).click()
    const panel = await openParams(window)
    const section = panel.locator('.inspector-section', { has: window.locator('.inspector-section-name', { hasText: '演示工作流' }) })
    await expect(section.locator('.inspector-subhead')).toHaveText(['画面'])
    await expect(section.locator('.field .label')).toHaveText(['风格', '题字', '时长', '颗粒'])
    const oil = section.getByRole('radio', { name: '油画' })
    await oil.click()
    await expect(oil).toHaveAttribute('aria-checked', 'true')
    await window.keyboard.press('Control+z')
    await expect(oil).toHaveAttribute('aria-checked', 'false')
  } finally {
    await app.close()
  }
})
