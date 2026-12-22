import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { expect, type Page } from '@playwright/test'
import { cameraOf, launch, launchAtStart, makePicture, newHome, node, openCurrentProject, stillCamera, test, TWO_RUNS } from './app'

test('a returning owner chooses a project before seeing the canvas and can return to the list', async () => {
  const app = await launchAtStart()
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await expect(home).toBeVisible()
    await expect(page.locator('.canvas')).toHaveCount(0)
    await openCurrentProject(page)
    await expect(home).toHaveCount(0)
    await makePicture(page, [0.4, 0.3], '雾中灯塔')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await home.getByRole('button', { name: '新建项目', exact: true }).click()
    await expect(page.locator('.project-name')).toHaveText('未命名项目 2')
    await page.reload()
    const made = home.getByRole('button', { name: '打开「未命名项目」', exact: true })
    await expect(made).toBeVisible()
    // The open one, empty and never named, is what 新建项目 would make: not listed, and gone back into.
    await expect(home.getByRole('button', { name: '打开「未命名项目 2」' })).toHaveCount(0)
    await home.getByRole('button', { name: '新建项目', exact: true }).click()
    await expect(page.locator('.project-name')).toHaveText('未命名项目 2')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 680))
    await home.getByRole('button', { name: '更多操作：未命名项目', exact: true }).click()
    await expect(page.getByRole('button', { name: '删除', exact: true })).toBeInViewport({ ratio: 1 })
    await page.getByRole('button', { name: '导出项目', exact: true }).click({ trial: true })
    await page.keyboard.press('Escape')
    await made.click()
    await expect(page.locator('.project-name')).toHaveText('未命名项目')
  } finally {
    await app.close()
  }
})

test('deleting a project by the keyboard moves the focus to the project beside it, or without one to 新建项目', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    // Two to list: the open one, empty and never named, is not.
    for (const [prompt, next] of [
      ['雾中灯塔', '未命名项目 2'],
      ['海边的小屋', '未命名项目 3'],
    ] as const) {
      await makePicture(page, [0.4, 0.3], prompt)
      await page.getByRole('button', { name: '项目', exact: true }).click()
      await home.getByRole('button', { name: '新建项目', exact: true }).click()
      await expect(page.locator('.project-name')).toHaveText(next)
    }
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await home.getByRole('button', { name: '更多操作：未命名项目 2', exact: true }).press('Enter')
    await page.getByRole('button', { name: '删除', exact: true }).press('Enter')
    await expect(home.getByRole('button', { name: '打开「未命名项目」', exact: true })).toBeFocused()
    await home.getByRole('button', { name: '更多操作：未命名项目', exact: true }).press('Enter')
    await page.getByRole('button', { name: '删除', exact: true }).press('Enter')
    await expect(home.getByRole('button', { name: '新建项目', exact: true })).toBeFocused()
  } finally {
    await app.close()
  }
})

test('a group named in a project’s menu is made by Enter, which puts the focus back on the menu’s button, or by a click elsewhere', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await makePicture(page, [0.4, 0.3], '雾中灯塔')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    const menu = home.getByRole('button', { name: '更多操作：未命名项目', exact: true })
    const type = async (name: string) => {
      await menu.press('Enter')
      await page.getByRole('button', { name: /^移到分组/ }).press('Enter')
      await page.getByRole('button', { name: '新建分组…', exact: true }).press('Enter')
      await page.getByRole('textbox', { name: '分组名称', exact: true }).fill(name)
    }
    await type('短片')
    await page.keyboard.press('Enter')
    await expect(home.getByRole('button', { name: '短片', exact: true })).toBeVisible()
    await expect(menu).toBeFocused()
    await type('长片')
    await home.getByRole('heading', { name: '项目', exact: true }).click()
    await expect(home.getByRole('button', { name: '长片', exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a long project name is cut short on its card and does not widen the project page', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await makePicture(page, [0.4, 0.3], '雾中灯塔')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await home.getByRole('button', { name: '更多操作：未命名项目', exact: true }).click()
    await page.getByRole('button', { name: '重命名', exact: true }).click()
    const long = '海边灯塔的一天'.repeat(18)
    await home.getByRole('textbox', { name: '项目名称', exact: true }).fill(long)
    await page.keyboard.press('Enter')
    await expect(home.getByRole('heading', { name: long })).toBeVisible()
    expect(await home.locator('.home-scroll').evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0)
  } finally {
    await app.close()
  }
})

test('Shift+P goes to the project page, and the open project comes back where it was left', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await makePicture(page, [0.4, 0.3], '雾中灯塔')
    await page.keyboard.press('Escape')
    const made = await stillCamera(page)
    await page.mouse.move(700, 450)
    await page.mouse.wheel(0, 200)
    await expect.poll(() => cameraOf(page)).not.toEqual(made)
    const left = await stillCamera(page)
    await page.keyboard.press('Shift+P')
    await home.getByRole('button', { name: '打开「未命名项目」', exact: true }).click()
    await expect(node(page, '雾中灯塔')).toBeVisible()
    expect(await stillCamera(page)).toEqual(left)
  } finally {
    await app.close()
  }
})

test('新建项目 in the project’s menu opens a new empty project', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await makePicture(page, [0.4, 0.3], '雾中灯塔')
    await page.getByRole('button', { name: '项目菜单' }).click()
    await page.getByRole('button', { name: '新建项目', exact: true }).click()
    await expect(page.locator('.project-name')).toHaveText('未命名项目 2')
    await expect(page.locator('[data-node]')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

/** Drops the file at `path` on the project page, as the file manager would. */
async function dropFile(page: Page, path: string) {
  const file = { name: basename(path), bytes: readFileSync(path).toString('base64') }
  await page.getByRole('main', { name: '项目', exact: true }).evaluate((home, file) => {
    const data = new DataTransfer()
    data.items.add(new File([Uint8Array.from(atob(file.bytes), (c) => c.charCodeAt(0))], file.name))
    for (const type of ['dragenter', 'dragover', 'drop'])
      home.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }))
  }, file)
}

test('exporting a project and dropping the file back makes a second project with the same pictures', async () => {
  const data = newHome()
  const folder = mkdtempSync(join(data, 'export-'))
  const app = await launch(data)
  try {
    // The folder dialog is the system's own, which a test cannot click; main is told the answer instead.
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] })
    }, folder)
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await makePicture(page, [0.5, 0.5], '雾中灯塔')
    await expect(node(page, '雾中灯塔')).toBeVisible()

    await page.getByRole('button', { name: '项目', exact: true }).click()
    await home.getByRole('button', { name: '更多操作：未命名项目', exact: true }).click()
    await page.getByRole('button', { name: '导出项目', exact: true }).click()
    await expect(page.locator('.toasts')).toContainText('已导出「未命名项目」')
    const [bundle] = readdirSync(folder)
    expect(bundle).toMatch(/\.picreation$/)

    await dropFile(page, join(folder, bundle ?? ''))
    await expect(page.locator('.import-notice')).toContainText('1 张图')
    await expect(node(page, '雾中灯塔')).toBeVisible()
    // A copy in a folder of its own, named as that folder, as the project's name was taken.
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await expect(home.getByRole('button', { name: '打开「未命名项目」', exact: true })).toHaveCount(1)
    await expect(home.getByRole('button', { name: '打开「未命名项目 2」', exact: true })).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('deleting a project and undoing from the toast keeps it', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await makePicture(page, [0.4, 0.3], '雾中灯塔')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await home.getByRole('button', { name: '新建项目', exact: true }).click()
    await expect(page.locator('.project-name')).toHaveText('未命名项目 2')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    const card = home.getByRole('button', { name: '打开「未命名项目」', exact: true })
    await home.getByRole('button', { name: '更多操作：未命名项目', exact: true }).click()
    await page.getByRole('button', { name: '删除', exact: true }).click()
    await expect(card).toHaveCount(0)
    await page.locator('.toasts').getByRole('button', { name: '撤销' }).click()
    await expect(card).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('cleaning unused files and undoing restores them', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    // Two, one of which stays: a project with no picture left would, once cleaned, be no longer listed.
    await makePicture(page, [0.3, 0.3], '雾中灯塔')
    await makePicture(page, [0.7, 0.3], '海边的小屋')
    await expect(node(page, '海边的小屋')).toBeVisible(TWO_RUNS)
    await page.keyboard.press('Escape')
    await node(page, '雾中灯塔').click()
    await page.keyboard.press('Delete')
    await expect(node(page, '雾中灯塔')).toHaveCount(0)

    await page.getByRole('button', { name: '项目', exact: true }).click()
    const menu = home.getByRole('button', { name: '更多操作：未命名项目', exact: true })
    const clean = page.getByRole('button', { name: /^清理未使用的文件/ })
    await menu.click()
    // The open project is the one whose files can be cleaned, and the one that cannot be deleted.
    await expect(page.getByRole('button', { name: /^删除/ })).toBeDisabled()
    await expect(clean).toContainText(/（\d+ 个，/)
    const before = await clean.innerText()
    await clean.click()
    const cleaned = page.locator('.toasts p', { hasText: '已移走' })
    await expect(cleaned).toContainText(/已移走 \d+ 个未使用的文件/)
    await menu.click()
    await expect(clean).toBeDisabled()
    await page.keyboard.press('Escape')
    // The cleaning's own 撤销: the picture's deletion says so with one too, while it shows.
    const restored = page.waitForResponse('**/rpc/restoreUnused')
    await cleaned.getByRole('button', { name: '撤销' }).click()
    await restored
    await menu.click()
    await expect(clean).toHaveText(before)
  } finally {
    await app.close()
  }
})

test('going to the project page folds the agent’s line', async () => {
  const app = await launch(undefined, { PICREATION_FAKE_AGENT: '1' })
  try {
    const page = await app.firstWindow()
    await page.locator('.canvas').waitFor()
    await page.keyboard.press('/')
    const line = page.getByRole('textbox', { name: '让 Agent 做' })
    await expect(line).toBeFocused()
    await line.blur()
    await page.keyboard.press('Shift+P')
    await expect(page.getByRole('main', { name: '项目', exact: true })).toBeVisible()
    await expect(line).toHaveCount(0)
  } finally {
    await app.close()
  }
})
