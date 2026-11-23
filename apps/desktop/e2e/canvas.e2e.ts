import { expect, test, type Page } from '@playwright/test'
import { launch, newHome } from './app'

/** Double-clicks empty canvas at a share of the window and writes a description there. */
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

test('a picture fed into another makes the second out of date until it is rerun', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.5], '参考')
    await makePicture(window, [0.7, 0.5], '成图')
    const source = node(window, '参考')
    const target = node(window, '成图')
    await expect(target).toBeVisible()
    await source.hover()
    await source.locator('.port').hover()
    await window.mouse.down()
    await target.hover()
    await window.mouse.up()
    await window.locator('.chooser button', { hasText: '参考' }).click()
    await expect(target.locator('.status')).toHaveText('过时：输入的图变了')
    await target.locator('.acts button', { hasText: '重跑' }).click()
    await expect(target.locator('.status')).toHaveCount(0)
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

test('opening a picture pulls out a sheet to edit, and an edit left by Escape still counts', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '海边')
    await node(window, '海边').dblclick()
    await expect(window.locator('.sheet')).toHaveCount(2)
    await window.keyboard.press('1')
    await window.locator('.editor textarea').first().fill('海边的黄昏')
    await window.keyboard.press('Escape')
    await window.keyboard.press('Escape')
    await expect(window.locator('.sheet')).toHaveCount(0)
    await expect(node(window, '海边的黄昏').locator('.status')).toHaveText('过时：描述或参数改了')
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
    await window.locator('.below .name').dblclick()
    await window.locator('.below input.rename').fill('新名字')
    await window.keyboard.press('Enter')
    await expect(window.locator('.below .name')).toHaveText('新名字')
    await expect(window.locator('.sheet')).toHaveCount(0)
  } finally {
    await app.close()
  }
})
