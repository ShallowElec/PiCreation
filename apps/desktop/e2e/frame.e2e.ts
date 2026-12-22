import { expect } from '@playwright/test'
import { launchAtStart, openCurrentProject, test } from './app'

test('✦ stands at the same place on the project page and on every page of a film, clear of the tracks on 剪辑', async () => {
  const app = await launchAtStart()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800))
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1280)
    const star = window.locator('.corner .star')
    const at = await star.boundingBox()
    if (!at) throw new Error('no ✦ on the project page')
    await openCurrentProject(window)
    expect(await star.boundingBox()).toEqual(at)
    for (const page of ['剧本', '分镜', '剪辑']) {
      await window.getByRole('navigation', { name: '视图' }).getByRole('button', { name: page, exact: true }).click()
      await expect(window.getByRole('main', { name: page, exact: true })).toBeVisible()
      expect(await star.boundingBox()).toEqual(at)
    }
    const tracks = await window.locator('.film-timeline-scroll').boundingBox()
    if (!tracks) throw new Error('no timeline on 剪辑')
    expect(tracks.y + tracks.height).toBeLessThanOrEqual(at.y)
  } finally {
    await app.close()
  }
})
