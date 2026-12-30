import { expect } from '@playwright/test'
import { launch, launchAtStart, makePicture, node, openCurrentProject, openSidebar, stillCamera, test } from './app'

test('the sidebar stands on the project page and in a place under the same header, and slides over a page of a project', async () => {
  const app = await launchAtStart()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 720))
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1280)
    const sidebar = window.getByRole('navigation', { name: '导航' })
    await expect(sidebar.getByRole('button', { name: '首页', exact: true })).toHaveAttribute('aria-current', 'page')
    await openCurrentProject(window)
    await expect(sidebar).toBeHidden()
    const header = window.locator('.frame-header')
    const at = await header.boundingBox()
    const views = window.getByRole('navigation', { name: '视图' })
    for (const page of ['剧本', '分镜', '剪辑']) {
      await views.getByRole('button', { name: page, exact: true }).click()
      const main = window.getByRole('main', { name: page, exact: true })
      await expect(main).toBeVisible()
      const before = await main.boundingBox()
      await openSidebar(window)
      expect(await sidebar.boundingBox()).toEqual({ x: 0, y: 48, width: 88, height: 672 })
      expect(await main.boundingBox()).toEqual(before)
      await window.keyboard.press('Escape')
      await expect(sidebar).toBeHidden()
      await expect(window.getByRole('button', { name: '菜单', exact: true })).toBeFocused()
    }
    await openSidebar(window)
    await sidebar.getByRole('button', { name: '活动', exact: true }).click()
    const place = window.getByRole('region', { name: '活动' })
    await expect.poll(() => place.boundingBox()).toEqual({ x: 88, y: 48, width: 1192, height: 672 })
    await expect(sidebar).toBeVisible()
    expect(await header.boundingBox()).toEqual(at)
    await place.getByRole('button', { name: /^回到「/ }).click()
    await expect(window.getByRole('main', { name: '剪辑', exact: true })).toBeVisible()
    await expect(sidebar).toBeHidden()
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
