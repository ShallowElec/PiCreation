import { expect, test, type Page } from '@playwright/test'
import { launch, newHome } from './app'

/** Double-clicks empty canvas at a share of the window and writes a description in the new picture's bar. */
async function makePicture(window: Page, at: [number, number], prompt: string) {
  await window.locator('.canvas').waitFor()
  const size = await window.evaluate(() => [innerWidth, innerHeight])
  await window.mouse.dblclick((size[0] ?? 0) * at[0], (size[1] ?? 0) * at[1])
  await window.keyboard.type(prompt)
  await window.keyboard.press('Enter')
}

const node = (window: Page, name: string) => window.locator('.node', { has: window.locator(`img[alt="${name}"]`) })

test('makes a picture where the user double-clicks, and still has it after a restart', async () => {
  const home = newHome()
  const first = await launch(home)
  try {
    const window = await first.firstWindow()
    await makePicture(window, [0.5, 0.5], '雾中灯塔')
    await expect(node(window, '雾中灯塔')).toBeVisible()
  } finally {
    await first.close()
  }
  const second = await launch(home)
  try {
    await expect(node(await second.firstWindow(), '雾中灯塔')).toBeVisible()
  } finally {
    await second.close()
  }
})

test('a line dropped on the middle third of a picture feeds it in to redraw, and leaves it out of date until rerun', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.4], '参考')
    await makePicture(window, [0.7, 0.4], '成图')
    const source = node(window, '参考')
    const target = node(window, '成图')
    await expect(target).toBeVisible()
    await source.hover()
    await source.locator('.port').hover()
    await window.mouse.down()
    await target.hover()
    await expect(target.locator('.zone.on')).toHaveText('重绘')
    await window.mouse.up()
    // The new picture is still the one selected, so its bar says it.
    await expect(window.locator('.bar-status')).toHaveText('过时：输入的图变了')
    await window.locator('.bar button', { hasText: '重跑' }).click()
    await expect(window.locator('.bar-status')).toBeEmpty()
  } finally {
    await app.close()
  }
})

test('a line dropped on empty canvas starts a new picture fed by it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.4], '海')
    const source = node(window, '海')
    await source.hover()
    await source.locator('.port').hover()
    await window.mouse.down()
    const size = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move((size[0] ?? 0) * 0.6, (size[1] ?? 0) * 0.25, { steps: 5 })
    await window.mouse.up()
    await expect(window.locator('.bar .input-chip')).toContainText('参考 · 海')
    await window.keyboard.type('海上的船')
    await window.keyboard.press('Enter')
    await expect(node(window, '海上的船')).toBeVisible()
    await expect(window.locator('.bar .input-chip')).toContainText('参考 · 海')
  } finally {
    await app.close()
  }
})

test('Enter in the recipe bar sends the new description and makes the picture again', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    await node(window, '灯塔').click()
    await window.locator('.bar .prompt').fill('夜里的灯塔')
    await window.keyboard.press('Enter')
    await expect(node(window, '夜里的灯塔')).toBeVisible()
    await expect(window.locator('.bar .bar-results button')).toHaveCount(2)
    await expect(window.locator('.bar-status')).toBeEmpty()
  } finally {
    await app.close()
  }
})

test('undo brings back a deleted picture', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '要删的图')
    await node(window, '要删的图').click()
    await window.keyboard.press('Delete')
    await expect(window.locator('.node')).toHaveCount(0)
    await window.keyboard.press('Control+z')
    await expect(node(window, '要删的图')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('opening a picture stacks its detail layers beside a panel, and a change made in the panel counts', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '海边')
    await node(window, '海边').dblclick()
    await expect(window.locator('.layer')).toHaveCount(4)
    await window.locator('.panel button', { hasText: 'karras' }).click()
    await window.keyboard.press('Escape')
    await expect(window.locator('.layer')).toHaveCount(0)
    await expect(window.locator('.bar-status')).toHaveText('过时：描述或参数改了')
  } finally {
    await app.close()
  }
})

test("double-clicking a picture's name renames it", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '旧名字')
    await node(window, '旧名字').click()
    await window.locator('.bar .name').dblclick()
    await window.locator('.bar input.rename').fill('新名字')
    await window.keyboard.press('Enter')
    await expect(window.locator('.bar .name')).toHaveText('新名字')
    await expect(window.locator('.layer')).toHaveCount(0)
  } finally {
    await app.close()
  }
})
