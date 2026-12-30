import { mkdtempSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { launch, makePicture, newHome, node, test, TWO_RUNS } from './app'

test('exports the selected pictures into the folder the user picks', async () => {
  const home = newHome()
  const folder = mkdtempSync(join(home, 'export-'))
  const app = await launch(home)
  try {
    // The folder dialog is the system's own, which a test cannot click; main is told the answer instead.
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] })
    }, folder)
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '雾中灯塔')
    await makePicture(window, [0.7, 0.3], '海边的小屋')
    await expect(node(window, '海边的小屋')).toBeVisible(TWO_RUNS)
    await window.keyboard.press('Escape')
    await window.keyboard.press('Control+a')
    await window.keyboard.press('Control+e')
    const card = window.getByRole('dialog', { name: '导出图片' })
    await expect(card.locator('.deliver-head p')).toContainText('所选图片')
    await expect(card.locator('.deliver-head .ui-chip')).toHaveText('2 张')
    await card.getByRole('button', { name: '保存…' }).click()
    await expect(card.getByRole('status')).toContainText('已保存 2 个文件')
    expect(readdirSync(folder).sort()).toEqual(['海边的小屋.png', '雾中灯塔.png'])
  } finally {
    await app.close()
  }
})

test('the export card fits its width, with nothing to scroll sideways', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '雾中灯塔')
    const picture = node(window, '雾中灯塔')
    await expect(picture.locator('.card2d-state')).toHaveCount(0)
    await picture.locator('.card2d-media').click()
    await window.keyboard.press('Control+e')
    const card = window.getByRole('dialog', { name: '导出图片' })
    await expect(card).toBeVisible()
    expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
  } finally {
    await app.close()
  }
})

for (const [width, height] of [
  [1600, 1000],
  [1024, 640],
] as const)
  test(`at ${width}×${height} the share card stays inside the window once a link is made`, async () => {
    const app = await launch()
    try {
      await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, h), [width, height] as const)
      const window = await app.firstWindow()
      await makePicture(window, [0.5, 0.4], '雾中灯塔')
      const picture = node(window, '雾中灯塔')
      await expect(picture.locator('.card2d-state')).toHaveCount(0)
      await picture.locator('.card2d-media').click()
      await window.locator('.toolbar2d').getByRole('button', { name: '更多', exact: true }).click()
      await window.getByRole('menuitem', { name: '分享链接' }).click()
      const card = window.getByRole('dialog', { name: '分享链接' })
      await card.getByRole('button', { name: '创建链接' }).click()
      await expect(card.getByRole('textbox', { name: '分享链接' })).toBeVisible()
      // Measured once the card has unfolded, which it does by a transform.
      await expect.poll(() => card.evaluate((el) => el.getAnimations().every((a) => a.playState === 'finished'))).toBe(true)
      expect(await card.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight)).toBe(true)
    } finally {
      await app.close()
    }
  })
