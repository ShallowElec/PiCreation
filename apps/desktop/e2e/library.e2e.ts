import { mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { expect, type Locator, type Page } from '@playwright/test'
import { canvasKeys, draftAt, launch, launchAtStart, makePicture, media, newHome, node, openCurrentProject, test } from './app'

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

test('deleting the project one has just left keeps the project page, and 撤销 brings it back', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await makePicture(page, [0.4, 0.3], '雾中灯塔')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await home.getByRole('button', { name: '更多操作：未命名项目', exact: true }).click()
    await page.getByRole('button', { name: '删除', exact: true }).click()
    const undo = page.locator('.toasts').getByRole('button', { name: '撤销', exact: true })
    await expect(undo).toBeVisible()
    // Once the projects are read, the new one opened in its place is not among them.
    await expect(home.getByRole('button', { name: '新建项目', exact: true })).toBeEnabled()
    await expect(home.getByRole('article')).toHaveCount(0)
    await undo.click()
    await expect(home.getByRole('article')).toHaveCount(1)
    await home.getByRole('button', { name: '打开「未命名项目」', exact: true }).click()
    await expect(node(page, '雾中灯塔')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('deleting the project one has just left by the keyboard moves the focus to the next one', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await makePicture(page, [0.4, 0.3], '雾中灯塔')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await home.getByRole('button', { name: '新建项目', exact: true }).click()
    await expect(page.locator('.project-name')).toHaveText('未命名项目 2')
    await makePicture(page, [0.4, 0.3], '海边的小屋')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await home.getByRole('button', { name: '更多操作：未命名项目 2', exact: true }).press('Enter')
    const remove = page.getByRole('button', { name: '删除', exact: true })
    // Its picture is made by then.
    await expect(remove).toBeEnabled()
    await remove.press('Enter')
    await expect(home.getByRole('button', { name: '打开「未命名项目」', exact: true })).toBeFocused()
    await expect(home.getByRole('article')).toHaveCount(1)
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

test('renaming a project by the keyboard alone ends on its card, which Enter does not go on to open', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await makePicture(page, [0.4, 0.3], '雾中灯塔')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await home.getByRole('button', { name: '更多操作：未命名项目', exact: true }).press('Enter')
    await page.getByRole('button', { name: '重命名', exact: true }).press('Enter')
    await expect(home.getByRole('textbox', { name: '项目名称', exact: true })).toBeFocused()
    await page.keyboard.type('海边灯塔')
    await page.keyboard.press('Enter')
    await expect(home.getByRole('button', { name: '打开「海边灯塔」', exact: true })).toBeFocused()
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

/** Makes a home whose projects folder has more projects than a window has room for, each with one picture more than the last. */
function fullHome(): string {
  const home = newHome()
  for (let i = 0; i < 14; i++) {
    const dir = join(home, 'projects', `第 ${i} 个`)
    mkdirSync(dir, { recursive: true })
    const nodes = Object.fromEntries(
      Array.from({ length: i }, (_, n) => [`p${n}`, { id: `p${n}`, type: 'image', position: { x: 0, y: 0 }, params: {} }]),
    )
    const file = join(dir, 'project.json')
    writeFileSync(file, JSON.stringify({ version: 6, name: `第 ${i} 个`, document: { nodes, edges: {} } }))
    // Each a day older than the last, so that their cards say so in words of different widths.
    const saved = new Date(Date.now() - i * 86_400_000)
    utimesSync(file, saved, saved)
  }
  return home
}

/** Where `parts` have one of their edges, or how high they are: each different number once. */
const measured = (parts: Locator, what: 'left' | 'right' | 'height') =>
  parts.evaluateAll((all, what) => [...new Set(all.map((e) => Math.round(e.getBoundingClientRect()[what])))], what)

test('the list of projects has rows of one height as wide as the head, with what they hold in columns', async () => {
  const app = await launchAtStart(fullHome())
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await home.getByRole('button', { name: '排序', exact: true }).click()
    await page.getByRole('menuitemradio', { name: '列表', exact: true }).click()
    await expect(home.getByRole('article')).toHaveCount(14)
    expect(await measured(home.getByRole('article'), 'height')).toEqual([68])
    expect(await measured(home.locator('.home-card-open'), 'left')).toEqual(await measured(home.locator('h1'), 'left'))
    expect(await measured(home.locator('.home-card-tools'), 'right')).toEqual(await measured(home.locator('.btn.primary'), 'right'))
    for (const column of ['.pictures', 'time']) expect(await measured(home.locator(column), 'left')).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('a click anywhere in a row of the list opens its project, but not one that closes a menu, ends a rename or slides off a button', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await makePicture(page, [0.4, 0.3], '雾中灯塔')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await home.getByRole('button', { name: '新建项目', exact: true }).click()
    await expect(page.locator('.project-name')).toHaveText('未命名项目 2')
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await home.getByRole('button', { name: '排序', exact: true }).click()
    await page.getByRole('menuitemradio', { name: '列表', exact: true }).click()
    // The one project listed; where its row says when it was changed, a click is on nothing but the row.
    const changed = (await home.locator('.home-card time').boundingBox())!
    const beside = [changed.x + changed.width / 2, changed.y + changed.height / 2] as const
    // Not to be pressed from the moment a project is being opened.
    const opener = home.getByRole('button', { name: /^打开「/ })
    const menu = home.getByRole('button', { name: /^更多操作：/ })
    const rename = page.getByRole('button', { name: '重命名', exact: true })

    await menu.click()
    await expect(rename).toBeVisible()
    await page.mouse.click(...beside)
    await expect(rename).toHaveCount(0)
    await expect(opener).toBeEnabled()

    await menu.click()
    await rename.click()
    await home.getByRole('textbox', { name: '项目名称', exact: true }).fill('海边')
    await page.mouse.click(...beside)
    await expect(home.getByRole('heading', { name: '海边', exact: true })).toBeVisible()
    await expect(opener).toBeEnabled()

    const star = home.getByRole('button', { name: '收藏「海边」', exact: true })
    await star.hover()
    await page.mouse.down()
    await page.mouse.move(...beside)
    await page.mouse.up()
    await expect(star).toHaveAttribute('aria-pressed', 'false')
    await expect(opener).toBeEnabled()

    await page.mouse.click(...beside)
    await expect(page.locator('.project-name')).toHaveText('海边')

    // The open one's canvas is there by the second click of a double-click, which starts no picture on it.
    await page.getByRole('button', { name: '项目', exact: true }).click()
    await expect(home.getByRole('article').first()).toContainText('海边')
    await page.mouse.dblclick(...beside)
    await expect(page.locator('.canvas')).toBeVisible()
    await expect(page.locator('.draft-card')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('the head of the project page stays where it is as a search leaves nothing to scroll', async () => {
  const app = await launchAtStart(fullHome())
  try {
    const page = await app.firstWindow()
    const home = page.getByRole('main', { name: '项目', exact: true })
    await expect(home.getByRole('article')).toHaveCount(14)
    expect(await home.locator('.home-scroll').evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true)
    const create = home.getByRole('button', { name: '新建项目', exact: true })
    const before = await create.boundingBox()
    await home.getByLabel('搜索项目').fill('zzz')
    await expect(home.getByText('没有匹配的项目')).toBeVisible()
    expect(await create.boundingBox()).toEqual(before)
  } finally {
    await app.close()
  }
})

/** The island of the project named `name`, exactly. */
const island = (window: Page, name: string) =>
  window.locator('.island', { has: window.locator('.island-name').getByText(name, { exact: true }) })

/** The button named `name`, exactly, on the bar under the selected island. */
const onBar = (window: Page, name: string | RegExp) =>
  window.locator('.project-bar').getByRole('button', { name, exact: typeof name === 'string' })

/** Clicks the island of `name` once it stands still, which selects it and slides its bar out. */
async function selectIsland(window: Page, name: string) {
  const box = await still(island(window, name))
  await window.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(window.locator('.project-bar')).toBeVisible()
}

/** A point of the sky between islands: half a step right and down of the open project's, in the gap the grid keeps. */
async function skyPoint(window: Page) {
  const box = await still(window.locator('.island.open'))
  const step = box.width * 1.5
  return { x: box.x + box.width / 2 + step * 1.5, y: box.y + box.height / 2 + step * 0.5 }
}

/** Drops the file at `path` on the canvas at screen point `at`, as the file manager would. */
async function dropFile(window: Page, path: string, at: { x: number; y: number }) {
  const file = { name: basename(path), bytes: readFileSync(path).toString('base64') }
  await window.locator('.canvas').evaluate(
    (canvas, { file, at }) => {
      const data = new DataTransfer()
      data.items.add(new File([Uint8Array.from(atob(file.bytes), (c) => c.charCodeAt(0))], file.name))
      for (const type of ['dragenter', 'dragover', 'drop'])
        canvas.dispatchEvent(new DragEvent(type, { dataTransfer: data, clientX: at.x, clientY: at.y, bubbles: true, cancelable: true }))
    },
    { file, at },
  )
}

/** The box of `target` once the camera has stopped moving it: the same for three frames in a row. */
async function still(target: Locator) {
  await target.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        let at = ''
        let same = 0
        const frame = () => {
          const { x, y, width } = el.getBoundingClientRect()
          same = `${x},${y},${width}` === at ? same + 1 : 0
          at = `${x},${y},${width}`
          if (same >= 3) resolve()
          else requestAnimationFrame(frame)
        }
        frame()
      }),
  )
  const box = await target.boundingBox()
  if (!box) throw new Error('nothing to measure')
  return box
}

/**
 * Double-clicks the sky, which makes a project and opens it, and waits for the page of that project, whose canvas has
 * the keys then. Opening a project loads the page anew, and what is pressed before the new page is up is lost with the
 * old one.
 */
async function doubleClickSky(window: Page) {
  const at = await skyPoint(window)
  const loaded = window.waitForEvent('load')
  await window.mouse.dblclick(at.x, at.y)
  await loaded
  await canvasKeys(window)
}

/** Pinches out over the middle of the canvas: in one burst, or `sustained`, one step a frame until the library shows. */
function pinchOut(window: Page, sustained: boolean) {
  return window.locator('.canvas').evaluate(
    (canvas, sustained) =>
      new Promise<void>((resolve) => {
        const step = () =>
          canvas.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY: 40,
              ctrlKey: true,
              clientX: innerWidth / 2,
              clientY: innerHeight / 2,
              bubbles: true,
              cancelable: true,
            }),
          )
        if (!sustained) {
          for (let i = 0; i < 20; i++) step()
          resolve()
          return
        }
        const started = performance.now()
        const frame = () => {
          step()
          if (document.querySelector('.island') || performance.now() - started > 3000) resolve()
          else requestAnimationFrame(frame)
        }
        frame()
      }),
    sustained,
  )
}

test('zooming out to the library and opening another project shows that project’s pictures', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '雾中灯塔')
    await expect(node(window, '雾中灯塔')).toBeVisible()

    // Past the smallest zoom in one burst, as a scroll that overshoots: still the project.
    await pinchOut(window, false)
    await expect(window.locator('.island')).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(1)
    // Going on zooming out there takes the canvas up to the library.
    await pinchOut(window, true)
    await expect(island(window, '未命名项目')).toHaveClass(/\bopen\b/)

    await doubleClickSky(window)
    await expect(window.locator('.island')).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(0)
    await makePicture(window, [0.5, 0.5], '海边的小屋')
    await expect(node(window, '海边的小屋')).toBeVisible()

    await window.keyboard.press('Escape')
    await window.keyboard.press('Shift+P')
    await still(island(window, '未命名项目'))
    await island(window, '未命名项目').dblclick()
    await expect(node(window, '雾中灯塔')).toBeVisible()
    await expect(node(window, '海边的小屋')).toHaveCount(0)
    // The page starts framed on all the project's pictures: its one picture in the middle.
    const box = await still(media(window, '雾中灯塔'))
    const [w, h] = await window.evaluate(() => [innerWidth, innerHeight])
    expect(Math.abs(box.x + box.width / 2 - (w ?? 0) / 2)).toBeLessThan(2)
    expect(Math.abs(box.y + box.height / 2 - (h ?? 0) / 2)).toBeLessThan(2)
  } finally {
    await app.close()
  }
})

test('double-clicking the sky makes a new project', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '所有项目 Shift+P' }).click()
    await doubleClickSky(window)
    await expect(window.locator('.island')).toHaveCount(0)

    await window.keyboard.press('Shift+P')
    await expect(island(window, '未命名项目 2')).toHaveClass(/\bopen\b/)
    await expect(island(window, '未命名项目')).not.toHaveClass(/\bopen\b/)
  } finally {
    await app.close()
  }
})

for (const [where, make] of [
  [
    'the library’s tile',
    async (window: Page) => {
      await window.getByRole('button', { name: '所有项目 Shift+P' }).click()
      await window.getByRole('button', { name: '新建项目', exact: true }).click()
    },
  ],
  [
    'the project menu',
    async (window: Page) => {
      await window.getByRole('button', { name: '项目菜单' }).click()
      await window.getByRole('button', { name: '新建项目', exact: true }).click()
    },
  ],
] as const) {
  test(`新建项目 from ${where} opens a new empty project`, async () => {
    const app = await launch()
    try {
      const window = await app.firstWindow()
      await makePicture(window, [0.4, 0.3], '雾中灯塔')
      await make(window)
      await expect(window.locator('.project-name')).toHaveText('未命名项目 2')
      await expect(window.locator('[data-node]')).toHaveCount(0)
    } finally {
      await app.close()
    }
  })
}

test('a new picture still being written outlasts another project opened from the canvas, and the page loaded anew', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await draftAt(window, [0.4, 0.3])
    await window.keyboard.type('雾中灯塔')
    await window.getByRole('button', { name: '项目菜单' }).click()
    await window.getByRole('button', { name: '新建项目', exact: true }).click()
    await expect(window.locator('.project-name')).toHaveText('未命名项目 2')

    await window.getByRole('button', { name: '项目', exact: true }).click()
    const home = window.getByRole('main', { name: '项目', exact: true })
    await home.getByRole('button', { name: '打开「未命名项目」', exact: true }).click()
    // Kept as a press away keeps it: a picture not run.
    const cards = window.locator('.node')
    await expect(cards.locator('.card2d-prompt')).toHaveText('雾中灯塔')
    await expect(cards.locator('.card2d-media img')).toHaveCount(0)

    await draftAt(window, [0.7, 0.3])
    await window.keyboard.type('海边的红色灯塔')
    await window.reload()
    await openCurrentProject(window)
    await expect(window.locator('.draft-card .card2d-field')).toHaveValue('海边的红色灯塔')
    await expect(cards).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('the library moves with the camera, and Escape flies back to where the project was', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '雾中灯塔')
    await window.keyboard.press('Escape')
    const before = await still(node(window, '雾中灯塔'))

    await window.keyboard.press('Shift+P')
    const at = await still(island(window, '未命名项目'))
    await window.mouse.move(at.x - 40, at.y - 40)
    await window.mouse.down({ button: 'right' })
    await window.mouse.move(at.x + 60, at.y - 10, { steps: 4 })
    await window.mouse.up({ button: 'right' })
    const moved = await still(island(window, '未命名项目'))
    expect(moved.x).toBeGreaterThan(at.x + 50)

    await window.keyboard.press('Escape')
    await expect(window.locator('.island')).toHaveCount(0)
    const after = await still(node(window, '雾中灯塔'))
    expect(Math.abs(after.x - before.x)).toBeLessThan(1)
    expect(Math.abs(after.y - before.y)).toBeLessThan(1)
  } finally {
    await app.close()
  }
})

test('an island whose label has no room for its long name cuts the name and keeps its count whole', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '雾中灯塔')
    await window.keyboard.press('Escape')
    const name = '海边灯塔与雾中小屋的一组晨间习作，留给下周的展览挑选'
    await window.getByRole('button', { name: '重命名「未命名项目」' }).click()
    await window.getByRole('textbox', { name: '项目名称' }).fill(name)
    await window.keyboard.press('Enter')
    await expect(window.locator('.project-cluster .project-name')).toHaveText(name)
    await window.keyboard.press('Shift+P')
    const at = await still(island(window, name))
    const label = island(window, name).locator('.island-label')
    const cut = (el: Element) => el.scrollWidth > el.clientWidth
    // Zoomed out further where the window is wide enough for the whole name at the library's own zoom.
    await window.mouse.move(at.x + at.width / 2, at.y + at.height / 2)
    for (let i = 0; i < 10 && !(await label.locator('.island-name').evaluate(cut)); i++) {
      await window.mouse.wheel(0, 100)
      await still(island(window, name))
    }
    expect(await label.locator('.island-name').evaluate(cut)).toBe(true)
    const chip = label.locator('.ui-chip')
    await expect(chip).toHaveText('1 张')
    expect(await chip.evaluate(cut)).toBe(false)
    const [box, room] = [await chip.boundingBox(), await label.boundingBox()]
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual((room?.x ?? 0) + (room?.width ?? 0) + 0.5)
  } finally {
    await app.close()
  }
})

test('exporting a project and dropping the file back makes a second project with the same pictures', async () => {
  const home = newHome()
  const folder = mkdtempSync(join(home, 'export-'))
  const app = await launch(home)
  try {
    // The folder dialog is the system's own, which a test cannot click; main is told the answer instead.
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] })
    }, folder)
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '雾中灯塔')
    await expect(node(window, '雾中灯塔')).toBeVisible()
    await window.keyboard.press('Escape')

    await window.keyboard.press('Shift+P')
    await selectIsland(window, '未命名项目')
    await onBar(window, '导出项目').click()
    await expect(window.locator('.toasts')).toContainText('已导出「未命名项目」')
    const [bundle] = readdirSync(folder)
    expect(bundle).toMatch(/\.picreation$/)

    await dropFile(window, join(folder, bundle ?? ''), await skyPoint(window))
    await expect(window.locator('.import-notice')).toContainText('1 张图')
    await expect(node(window, '雾中灯塔')).toBeVisible()
    // A copy in a folder of its own, named as that folder, as the project's name was taken.
    await window.keyboard.press('Shift+P')
    await expect(island(window, '未命名项目')).toHaveCount(1)
    await expect(island(window, '未命名项目 2')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('deleting a project and undoing from the toast keeps it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('Shift+P')
    await doubleClickSky(window)
    await expect(window.locator('.island')).toHaveCount(0)

    await window.keyboard.press('Shift+P')
    await selectIsland(window, '未命名项目')
    await onBar(window, '删除').click()
    await expect(island(window, '未命名项目')).toHaveCount(0)
    await window.locator('.toasts').getByRole('button', { name: '撤销' }).click()
    await expect(island(window, '未命名项目')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('cleaning unused files and undoing restores them', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '雾中灯塔')
    await expect(node(window, '雾中灯塔')).toBeVisible()
    await window.keyboard.press('Escape')
    await node(window, '雾中灯塔').click()
    await window.keyboard.press('Delete')
    await expect(node(window, '雾中灯塔')).toHaveCount(0)

    await window.keyboard.press('Shift+P')
    await selectIsland(window, '未命名项目')
    // The open project is the one whose files can be cleaned, and the one that cannot be deleted.
    await expect(onBar(window, '删除：先打开其他项目')).toBeDisabled()
    const clean = onBar(window, /^清理未使用的文件/)
    await expect(clean).toHaveAttribute('aria-label', /：\d+ 个（/)
    const before = await clean.getAttribute('aria-label')
    await clean.click()
    await expect(window.locator('.toasts')).toContainText(/已移走 \d+ 个未使用的文件/)
    await expect(clean).toHaveAttribute('aria-label', '清理未使用的文件')
    // The cleaning's own 撤销: the picture's deletion says so with one too, while it shows.
    await window.locator('.toasts p', { hasText: '已移走' }).getByRole('button', { name: '撤销' }).click()
    await expect(clean).toHaveAttribute('aria-label', before ?? '')
  } finally {
    await app.close()
  }
})

test('asking for the library again on the way back keeps it, and Escape still returns to where the project was', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '雾中灯塔')
    await window.keyboard.press('Escape')
    const before = await still(node(window, '雾中灯塔'))

    await window.keyboard.press('Shift+P')
    await still(island(window, '未命名项目'))
    // Pressed one after the other, the second ⇧P comes well inside the flight back.
    await window.keyboard.press('Escape')
    await window.keyboard.press('Shift+P')
    await still(island(window, '未命名项目'))

    await window.keyboard.press('Escape')
    await expect(window.locator('.island')).toHaveCount(0)
    const after = await still(node(window, '雾中灯塔'))
    expect(Math.abs(after.x - before.x)).toBeLessThan(1)
    expect(Math.abs(after.y - before.y)).toBeLessThan(1)
  } finally {
    await app.close()
  }
})

test('opening the library folds the agent’s line, and the rail offers to bring a project in instead of the tools', async () => {
  const app = await launch(undefined, { PICREATION_FAKE_AGENT: '1' })
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('/')
    const line = window.getByRole('textbox', { name: '让 Agent 做' })
    await expect(line).toBeFocused()
    await line.blur()
    await window.keyboard.press('Shift+P')
    await expect(window.locator('.island.open')).toBeVisible()
    await expect(line).toHaveCount(0)
    const rail = window.getByRole('navigation', { name: '工具' })
    await expect(rail.getByRole('button', { name: '导入项目…' })).toBeVisible()
    await expect(rail.getByRole('button', { name: /^(选择|平移)/ })).toHaveCount(0)
  } finally {
    await app.close()
  }
})
