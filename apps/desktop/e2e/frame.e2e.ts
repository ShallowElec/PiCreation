import { expect } from '@playwright/test'
import { launch, launchAtStart, makePicture, node, openCurrentProject, stillCamera, test } from './app'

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

for (const width of [1024, 1280, 1920])
  test(`the header is the same on every page of a film in a window ${width} px wide, its pages in the middle`, async () => {
    const app = await launch()
    try {
      const window = await app.firstWindow()
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setContentSize(width, 800), width)
      await expect.poll(() => window.evaluate(() => innerWidth)).toBe(width)
      const views = window.getByRole('navigation', { name: '视图' }).getByRole('button')
      const boxes = () => Promise.all([0, 1, 2, 3].map((i) => views.nth(i).boundingBox()))
      const at = await boxes()
      expect(new Set(at.map((box) => box?.width)).size).toBe(1)
      expect((at[0]!.x + at[3]!.x + at[3]!.width) / 2).toBeCloseTo(width / 2, 0)
      for (const page of ['剧本', '分镜', '剪辑']) {
        await views.filter({ hasText: page }).click()
        await expect(window.getByRole('main', { name: page, exact: true })).toBeVisible()
        expect(await boxes()).toEqual(at)
      }
    } finally {
      await app.close()
    }
  })

test('going to another page while a picture is open finds the canvas as it was before that', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '海边')
    await node(window, '海边').click()
    const at = await stillCamera(window)
    await window.keyboard.press('e')
    // Not its row of states, which the inspector on the canvas has too.
    const page = window.locator('.edit-page')
    await expect(page).toBeVisible()
    const views = window.getByRole('navigation', { name: '视图' })
    await views.getByRole('button', { name: '剧本', exact: true }).click()
    await expect(window.getByRole('main', { name: '剧本', exact: true })).toBeVisible()
    await views.getByRole('button', { name: '画布', exact: true }).click()
    await expect(node(window, '海边')).toBeVisible()
    await expect(page).toHaveCount(0)
    expect(await stillCamera(window)).toEqual(at)
  } finally {
    await app.close()
  }
})
