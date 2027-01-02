import { expect } from '@playwright/test'
import { launch, splitLines, test } from './app'

test('previews the frame under the ruler at two zooms without moving the playhead', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800))
    const views = page.getByRole('navigation', { name: '视图' })
    await views.getByRole('button', { name: '剧本', exact: true }).click()
    const script = page.getByRole('main', { name: '剧本' })
    await script.getByRole('button', { name: '自己写', exact: true }).click()
    await script.getByLabel('剧本', { exact: true }).fill('林夏穿过小巷。\n她走到海边，灯塔亮了。')
    await splitLines(page)
    await expect(page.getByLabel('分镜列表').getByRole('article')).toHaveCount(2)
    await views.getByRole('button', { name: '剪辑', exact: true }).click()
    const editor = page.getByRole('main', { name: '剪辑' })
    const ruler = editor.getByRole('slider', { name: '播放头' })
    const guide = editor.locator('.pia-guide')
    await editor.locator('.film-video').nth(1).click()
    await expect(ruler).toHaveAttribute('aria-valuenow', '72')
    await editor.getByRole('button', { name: '显示其他音轨' }).click()

    const preview = async () => {
      const bar = await ruler.boundingBox()
      const clip = await editor.locator('.film-video.selected').boundingBox()
      if (!bar || !clip) throw new Error('Expected a visible ruler and selected clip')
      const x = clip.x + clip.width / 2
      await page.mouse.move(x, bar.y + bar.height / 2)
      await expect(editor.locator('.pia-readout .pia-timecode')).toHaveText('00:04:12')
      await expect(editor.locator('.pia-delta')).toHaveText('+36 帧')
      await expect(guide).toBeVisible()
      expect(Math.abs((await guide.boundingBox())!.x - x)).toBeLessThanOrEqual(2)
      await expect(ruler).toHaveAttribute('aria-valuenow', '72')
    }
    await preview()
    await editor.getByRole('button', { name: '放大时间线' }).click()
    await preview()
    await page.mouse.move(2, 2)
    await expect(guide).toBeHidden()
    await ruler.press('ArrowRight')
    await expect(ruler).toHaveAttribute('aria-valuenow', '73')
  } finally {
    await app.close()
  }
})
