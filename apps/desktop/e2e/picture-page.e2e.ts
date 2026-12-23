import { expect, type Page } from '@playwright/test'
import { launch, makePicture, node, test, TWO_RUNS } from './app'

const pageOf = (window: Page) => window.locator('.edit-page')
const panelOf = (window: Page) => window.getByRole('complementary', { name: '编辑面板' })
const statesOf = (window: Page) => window.getByRole('list', { name: '编辑步骤' })

/** What a step's card says from when its run is asked for until it is done. */
const UNDER_WAY = /未运行|待更新|排队中|%/

/** Opens a picture with the page's flat view, which E promises. */
async function openFlat(window: Page, name: string) {
  await node(window, name).click()
  await window.keyboard.press('e')
  await expect(pageOf(window).getByRole('button', { name: '3D 视图' })).toHaveAttribute('aria-pressed', 'false')
}

test.describe.configure({ mode: 'parallel' })

test('E opens one picture’s flat page with its tools, state row and one named action', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    await openFlat(window, '灯塔')
    const page = pageOf(window)
    await expect(page.getByRole('navigation', { name: '编辑工具' })).toBeVisible()
    await expect(statesOf(window)).toContainText('原图')
    await expect(panelOf(window).getByRole('button', { name: '修改' })).toBeDisabled()
  } finally {
    await app.close()
  }
})

test('typing an instruction and Ctrl Enter makes a state, whose action leaves the new result selected', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    await openFlat(window, '灯塔')
    const panel = panelOf(window)
    await panel.getByLabel('修改内容').fill('把天空换成黄昏')
    await window.keyboard.press('Control+Enter')
    await expect(statesOf(window).getByRole('button', { name: '指令编辑：把天空换成黄昏' })).toBeVisible(TWO_RUNS)
    await expect(panel.getByRole('button', { name: '修改', exact: true })).toBeVisible(TWO_RUNS)
    const tool = pageOf(window).getByRole('navigation', { name: '编辑工具' }).getByRole('button', { name: '指令编辑', exact: true })
    await expect(tool).toHaveAttribute('aria-pressed', 'false', TWO_RUNS)
    await tool.click()
    await expect(panel.getByLabel('修改内容')).toHaveValue('')
    // The page's letters go to the words at once, as after the first press.
    await window.keyboard.type('加一只海鸥')
    await expect(panel.getByLabel('修改内容')).toHaveValue('加一只海鸥')
  } finally {
    await app.close()
  }
})

test('a part painted and words typed right before the run make one step, which keeps both its results and is made again of another 原图', async () => {
  // Five runs, one after another.
  test.slow()
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    await openFlat(window, '灯塔')
    const page = pageOf(window)
    const panel = panelOf(window)
    const original = statesOf(window).getByRole('button', { name: '原图' })
    const results = panel.getByRole('region', { name: '结果' }).getByRole('radio')
    await original.click()
    await panel.getByRole('button', { name: '重新生成' }).click()
    await expect(results).toHaveCount(2, TWO_RUNS)
    const rail = page.getByRole('navigation', { name: '编辑工具' })
    await rail.getByRole('button', { name: '局部重绘' }).click()
    await page.getByRole('button', { name: '画笔' }).click()
    const mask = window.locator('.mask-tool')
    const box = await mask.boundingBox()
    if (!box) throw new Error('the mask tool is not on screen')
    await window.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.4)
    await window.mouse.down()
    await window.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.6, { steps: 6 })
    await window.mouse.up()
    await panel.getByLabel('提示词').fill('把灯塔涂成金色')
    await window.keyboard.press('Control+Enter')
    await expect(statesOf(window)).toContainText('把灯塔涂成金色', TWO_RUNS)
    await expect(statesOf(window)).not.toContainText(UNDER_WAY, TWO_RUNS)
    await panel.getByRole('button', { name: '重绘', exact: true }).click()
    await expect(results).toHaveCount(2, TWO_RUNS)
    await results.nth(1).click()
    await expect(results.nth(1)).toHaveAttribute('aria-checked', 'true')
    await original.click()
    await results.nth(1).click()
    await expect(statesOf(window)).toContainText('待更新')
    const update = page.getByRole('button', { name: /^全部更新/ })
    await update.click()
    await expect(statesOf(window)).not.toContainText(UNDER_WAY, TWO_RUNS)
    await expect(update).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a tool is put away before Escape leaves the page, and the header leaves the page directly', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    await openFlat(window, '灯塔')
    const rail = pageOf(window).getByRole('navigation', { name: '编辑工具' })
    await rail.getByRole('button', { name: '裁剪' }).click()
    await expect(rail.getByRole('button', { name: '裁剪', pressed: true })).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(pageOf(window)).toBeVisible()
    await expect(rail.getByRole('button', { pressed: true })).toHaveCount(0)
    await expect(node(window, '灯塔')).toBeFocused()
    await pageOf(window)
      .getByRole('button', { name: /回到画布/ })
      .click()
    await expect(pageOf(window)).toHaveCount(0)
  } finally {
    await app.close()
  }
})

for (const [width, height] of [
  [1280, 800],
  [1024, 640],
] as const)
  test(`设定与素材 in a ${width}×${height} window moves a picture’s page over, whose tools, ways to mark and panel cover none of each other`, async () => {
    const app = await launch()
    try {
      const window = await app.firstWindow()
      await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, h), [width, height] as const)
      await expect.poll(() => window.evaluate(() => innerWidth)).toBe(width)
      await makePicture(window, [0.5, 0.4], '灯塔')
      await openFlat(window, '灯塔')
      const page = pageOf(window)
      await page.getByRole('navigation', { name: '编辑工具' }).getByRole('button', { name: '局部重绘' }).click()
      await expect(page.getByRole('toolbar', { name: '选区' })).toBeVisible()
      await window.getByRole('button', { name: '设定与素材', exact: true }).click()
      await expect(window.locator('.library-side')).toBeVisible()
      const parts = ['.edit-back', '.edit-marks', '.edit-view', '.edit-rail', '.side-panel, .side-bar']
      const boxes = await Promise.all(parts.map(async (part) => ({ part, ...(await page.locator(part).boundingBox())! })))
      expect(boxes.filter((b) => b.x < 300 || b.x + b.width > width).map((b) => b.part)).toEqual([])
      const meet = boxes.flatMap((a, i) =>
        boxes
          .slice(i + 1)
          .filter((b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height)
          .map((b) => `${a.part} ${b.part}`),
      )
      expect(meet).toEqual([])
    } finally {
      await app.close()
    }
  })

test('double-clicking media opens the picture page in 3D and its switch returns it flat', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    await node(window, '灯塔').locator('.card2d-media').dblclick()
    const depth = window.locator('.focus-scene.open')
    await expect(depth).toHaveCount(1)
    await pageOf(window).getByRole('button', { name: '3D 视图', pressed: true }).click()
    await expect(depth).toHaveCount(0)
    await expect(pageOf(window)).toBeVisible()
  } finally {
    await app.close()
  }
})

test('in a 1024×640 window a row of eight states scrolls between the page’s edge and its zoom, the state looked at in sight', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1024)
    await makePicture(window, [0.5, 0.4], '灯塔')
    const id = await node(window, '灯塔').getAttribute('data-node')
    await window.evaluate(async (id) => {
      const settings = { brightness: 0, contrast: 0, saturation: 0 }
      const steps = Array.from({ length: 7 }, (_, i) => ({
        id: `s${i}`,
        // One to update, whose button takes its room from the row.
        on: i === 0,
        kind: 'picreation.steps-basic:tone',
        version: 1,
        settings,
      }))
      await fetch('/rpc/execute', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([{ command: 'image.setSteps', args: { id, steps } }]),
      })
    }, id)
    await openFlat(window, '灯塔')
    const cards = statesOf(window)
    await expect(cards.getByRole('listitem')).toHaveCount(8)
    await expect(pageOf(window).getByRole('button', { name: /^全部更新/ })).toBeVisible()
    /** The left and right edges on screen of the first element `selector` finds in the page. */
    const edges = async (selector: string) => {
      const box = (await pageOf(window).locator(selector).first().boundingBox())!
      return [box.x, box.x + box.width] as const
    }
    const [row, stage, zoom] = [await edges('.states'), await edges('.edit-stage'), await edges('.edit-zoom')]
    expect(row[0]).toBeGreaterThanOrEqual(stage[0])
    expect(row[1]).toBeLessThanOrEqual(zoom[0])
    /** Whether the card `selector` finds stands in the row with both its edges, give or take a pixel's rounding. */
    const inSight = async (selector: string) => {
      const [card, view] = [await edges(selector), await edges('.states-cards')]
      return card[0] >= view[0] - 1 && card[1] <= view[1] + 1
    }
    await expect.poll(() => inSight('.state-card.on')).toBe(true)
    await cards.hover()
    await window.mouse.wheel(4000, 0)
    await expect.poll(() => inSight('.state-card:last-child')).toBe(true)
    await cards.getByRole('listitem').last().getByRole('button').first().click()
    await expect(cards.getByRole('listitem').last()).toHaveClass(/\bon\b/)
    await expect.poll(() => inSight('.state-card.on')).toBe(true)
  } finally {
    await app.close()
  }
})
