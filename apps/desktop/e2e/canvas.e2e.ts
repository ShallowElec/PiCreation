import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Page, type Route } from '@playwright/test'
import { cameraOf, draftAt, launch, makePicture, newHome, node, test, TWO_RUNS } from './app'

/** The backends that look for an engine on this machine or ask the network, which a first run in a test turns off. */
const PROBING = [
  'picreation.a1111',
  'picreation.backend-diffusers',
  'picreation.backend-moss',
  'picreation.backend-sdcpp',
  'picreation.comfyui',
]
/** The pictures of the sample board the app comes with (resources/sample-board.picreation). */
const SAMPLE_PICTURES = ['海边灯塔', '水彩灯塔', '夜晚灯塔', '雪地红狐', '雨夜小巷', '白瓷花瓶']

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

test('a first run with nothing installed makes no picture, and a new picture says where to get a model', async () => {
  // No backend named, as a user starts the app: the demo backend is not there to stand in. The backends that look for
  // an engine on this machine or ask the network are off, so a ComfyUI or A1111 running here neither makes a model
  // available nor gets a picture to make; the platforms stay, without their keys.
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '' })
  try {
    const window = await app.firstWindow()
    await draftAt(window, [0.3, 0.8])
    const bar = window.locator('.bar')
    // Waits out the plugins starting, while which a picture asked for waits for its backend.
    const blocked = bar.getByRole('button', { name: '还没有可用的模型' })
    await expect(blocked).toBeDisabled()
    // The bar says at length where to get one, wrapped inside it rather than past its edge.
    const [said, box] = [(await bar.locator('.bar-status').boundingBox())!, (await bar.boundingBox())!]
    expect(said.x + said.width).toBeLessThanOrEqual(box.x + box.width)
    await window.keyboard.type('雾中灯塔')
    await window.keyboard.press('Enter')
    await bar.getByRole('button', { name: '引擎与平台' }).click()
    await expect(window.getByRole('region', { name: '引擎与平台' }).getByRole('heading', { level: 1, name: '引擎与平台' })).toBeVisible()
    // Counted once the engines are open, by when a picture Enter had asked for would be on the canvas.
    await expect(window.locator('.node')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a first run makes no picture until a platform key is pasted on the star map, then makes a real one', async () => {
  // As the test above, with a platform of the test's own beside the built-in ones, all without their keys.
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
  const platform = fileURLToPath(new URL('./fixtures/platform', import.meta.url))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '', PICREATION_PLUGIN_DIRS: platform })
  try {
    const window = await app.firstWindow()
    const map = window.getByRole('region', { name: '开始使用' })
    await expect(map.getByRole('heading', { name: '怎样开始画第一张图？' })).toBeVisible()
    // Beside the map, which lets a double-click through to the canvas there.
    await draftAt(window, [0.05, 0.5])
    await expect(window.locator('.bar').getByRole('button', { name: '还没有可用的模型' })).toBeDisabled()
    await window.keyboard.press('Escape')
    await expect(window.locator('.node')).toHaveCount(0)

    const cloud = map.getByRole('region', { name: '用云端' })
    await cloud.getByRole('button', { name: /更多平台/ }).click()
    await cloud.getByLabel('速写云的API 密钥').fill('sk-test')
    await window.keyboard.press('Enter')
    await expect(map.getByRole('heading', { name: '双击任意处，新建一张图' })).toBeVisible()

    await makePicture(window, [0.05, 0.5], '雾中灯塔')
    await expect(node(window, '雾中灯塔')).toBeVisible()
    // A picture a backend made ends the map: its stars rise into the sky.
    await expect(map).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('the first run opens the sample board as a project of its own, its pictures on the canvas with nothing to run them', async () => {
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  // The board's model is known by its hash, so the import notice reads its Hugging Face page, which a test does not reach.
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: [...PROBING, 'picreation.site-huggingface'] }))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '' })
  try {
    const window = await app.firstWindow()
    await window.getByRole('region', { name: '开始使用' }).getByRole('button', { name: '先看看示例画板' }).click()
    // The page loads anew with the board.
    await expect(window.getByText('已导入「示例画板」')).toBeVisible()
    for (const name of SAMPLE_PICTURES) await expect(node(window, name)).toBeVisible()
    await expect(window.locator('.node')).toHaveCount(SAMPLE_PICTURES.length)
  } finally {
    await app.close()
  }
})

test('a picture being made shows its previews under the noise, and the picture itself once it is made', async () => {
  const app = await launch(newHome(), { PICREATION_MOCK_STEP_MS: '80' })
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '夜晚的灯塔')
    await expect(window.locator('.node img.preview')).toBeVisible()
    await expect(node(window, '夜晚的灯塔')).toBeVisible({ timeout: 15_000 })
    await expect(window.locator('.node img.preview')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a line dropped level with the middle socket of a picture feeds it in to redraw, and leaves it out of date until rerun', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.4], '参考')
    await makePicture(window, [0.7, 0.4], '成图')
    const source = node(window, '参考')
    const target = node(window, '成图')
    await expect(target).toBeVisible(TWO_RUNS)
    await source.hover()
    await source.locator('.port').hover()
    await window.mouse.down()
    await target.hover()
    await expect(target.locator('.socket.on')).toHaveText('重绘')
    await window.mouse.up()
    // The new picture is still the one selected, so its bar says it.
    await expect(window.locator('.bar-status')).toHaveText('已过期：输入图片已更改')
    await window.locator('.bar').getByRole('button', { name: '重新生成' }).click()
    await expect(window.locator('.bar .run-estimate')).toHaveText(/^约 \d+ 秒$/)
  } finally {
    await app.close()
  }
})

/** The boxes of `a` and `b` overlap. */
const overlap = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
type Box = { x: number; y: number; width: number; height: number }

test("a picture's bar is about as wide as the picture, and goes above it rather than cover the picture below", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.25], '灯塔')
    await window.keyboard.press('Escape')
    // Close under the first: a bar under the first picture would reach down over it.
    await makePicture(window, [0.3, 0.55], '港口')
    await expect(node(window, '港口')).toBeVisible(TWO_RUNS)
    await window.keyboard.press('Escape')
    await node(window, '灯塔').click()
    const bar = window.locator('.bar')
    await expect(window.locator('.recipe-anchor[data-side="above"]')).toHaveCount(1)
    // The camera brings the bar into sight; once still, the bar sits on the picture's axis, above it, clear of the other.
    await expect
      .poll(async () => {
        const [b, own, other] = [
          await bar.boundingBox(),
          await node(window, '灯塔').boundingBox(),
          await node(window, '港口').boundingBox(),
        ]
        if (!b || !own || !other) return null
        return {
          width: b.width <= own.width + 48 + 0.5,
          axis: Math.abs(b.x + b.width / 2 - (own.x + own.width / 2)) < 1,
          above: b.y + b.height <= own.y,
          inSight: b.y >= 0,
          clear: !overlap(b, other),
        }
      })
      .toEqual({ width: true, axis: true, above: true, inSight: true, clear: true })
  } finally {
    await app.close()
  }
})

test('the bar of a variant made with Ctrl+D goes above it when a picture sits close below the variant', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '灯塔')
    await expect(node(window, '灯塔')).toBeVisible()
    await window.keyboard.press('Escape')
    // A variant goes to the right of its picture, 40 apart; this one goes close under where the variant will be, and
    // clear of the bar under the first picture.
    const [first, { z }] = [(await node(window, '灯塔').boundingBox())!, await cameraOf(window)]
    const right = first.x + first.width + 40 * z
    await window.mouse.dblclick(right + first.width / 2, first.y + first.height + 40 * z + first.height / 2)
    await window.keyboard.type('港口')
    await window.keyboard.press('Enter')
    await expect(node(window, '港口')).toBeVisible(TWO_RUNS)
    await window.keyboard.press('Escape')
    await node(window, '灯塔').click()
    await expect(window.locator('.recipe-anchor[data-side="below"]')).toHaveCount(1)
    // The selection moves to the variant without a press, so the bar shown is another picture's under the same anchor.
    await window.keyboard.press('Control+d')
    await expect(node(window, '灯塔')).toHaveCount(2)
    await expect(window.locator('.recipe-anchor[data-side="above"]')).toHaveCount(1)
    await expect
      .poll(async () => {
        const [b, other] = [await window.locator('.bar').boundingBox(), await node(window, '港口').boundingBox()]
        return b && other && !overlap(b, other)
      })
      .toBe(true)
  } finally {
    await app.close()
  }
})

test("a line that runs under a picture's bar passes under it: its tag never covers the bar's chips", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], '灯塔')
    await window.keyboard.press('Escape')
    // Left and right below it, out of its bar's way, with a line between them through where its bar shows.
    await makePicture(window, [0.15, 0.5], '港口')
    await window.keyboard.press('Escape')
    await makePicture(window, [0.85, 0.5], '悬崖')
    await expect(node(window, '悬崖')).toBeVisible(TWO_RUNS)
    await window.keyboard.press('Escape')
    const source = node(window, '港口')
    await source.hover()
    await source.locator('.port').hover()
    await window.mouse.down()
    await node(window, '悬崖').hover()
    await window.mouse.up()
    await window.keyboard.press('Escape')
    await node(window, '灯塔').click()
    const bar = window.locator('.bar')
    await expect(bar.locator('.chip').first()).toBeVisible()
    const tag = (await window.locator('.edge-chip').boundingBox())!
    expect(overlap(tag, (await bar.boundingBox())!)).toBe(true)
    // What a click on the middle of each chip lands on is the chip itself.
    const hits = await bar.locator('.chip').evaluateAll((chips) =>
      chips.map((chip) => {
        const box = chip.getBoundingClientRect()
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('.chip') === chip
      }),
    )
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every(Boolean)).toBe(true)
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
    await expect(window.locator('.bar .run-estimate')).toHaveText(/^约 \d+ 秒$/)
  } finally {
    await app.close()
  }
})

test("dragging a line's end to another socket changes what it does, and one undo puts it back", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.4], '参考')
    await makePicture(window, [0.7, 0.4], '成图')
    const source = node(window, '参考')
    const target = node(window, '成图')
    await expect(target).toBeVisible(TWO_RUNS)
    const box = await target.boundingBox()
    if (!box) throw new Error('the picture has no box')
    await source.hover()
    await source.locator('.port').hover()
    await window.mouse.down()
    await window.mouse.move(box.x + 10, box.y + box.height / 6, { steps: 8 })
    await window.mouse.up()
    await expect(window.locator('.edge-chip')).toHaveText('参考')
    await window.locator('[data-edge-end]').hover()
    await window.mouse.down()
    await window.mouse.move(box.x - 30, box.y + (box.height * 5) / 6, { steps: 8 })
    await expect(target.locator('.socket.on')).toHaveText('构图')
    await window.mouse.up()
    await expect(window.locator('.edge-chip')).toContainText('构图')
    await window.mouse.click(40, 200)
    await window.keyboard.press('Control+z')
    await expect(window.locator('.edge-chip')).toHaveText('参考')
  } finally {
    await app.close()
  }
})

test('double-clicking a picture edits it on its own: a step on its timeline runs, the canvas shows the result, and Escape goes back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    const picture = node(window, '灯塔')
    await expect(picture.locator('.veil')).toHaveCount(0)
    const before = await picture.boundingBox()
    await picture.dblclick()
    await expect(window.getByRole('list', { name: '编辑步骤' })).toBeVisible()
    await window.locator('.timeline .chip').click()
    await window.getByRole('menuitemradio', { name: '裁剪和调色' }).click()
    await window.getByRole('radio', { name: '顺时针 90°' }).click()
    await window.getByRole('button', { name: '运行 1 个步骤' }).click()
    await expect(window.locator('.step-panel .bar-status')).toHaveText('已是最新')
    await window.keyboard.press('Escape')
    await expect(window.getByRole('list', { name: '编辑步骤' })).toHaveCount(0)
    // Turned a quarter, the landscape picture now stands upright on the canvas.
    await expect
      .poll(async () => {
        const box = await picture.boundingBox()
        return box && before ? box.height > box.width && before.width > before.height : false
      })
      .toBe(true)
  } finally {
    await app.close()
  }
})

test("a picture's bar opens it to edit as a double-click does, and its edit view has one run button", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    await window.locator('.bar').getByRole('button', { name: /^编辑/ }).click()
    await expect(window.getByRole('list', { name: '编辑步骤' })).toBeVisible()
    await window.locator('.timeline .chip').click()
    await window.getByRole('menuitemradio', { name: '裁剪和调色' }).click()
    await expect(window.locator('.step-panel')).toBeVisible()
    // The bar's 运行于 chip says where the model runs; it runs nothing.
    await expect(window.getByRole('button', { name: /^运行(?!于)/ })).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('dragging a step card before another reorders the steps and undo puts them back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    const picture = node(window, '灯塔')
    await expect(picture.locator('.veil')).toHaveCount(0)
    await picture.dblclick()
    for (const name of ['放大', '裁剪和调色', '扩图']) {
      await window.locator('.timeline .chip').click()
      await window.getByRole('menuitemradio', { name }).click()
    }
    const names = window.locator('.timeline-steps .step-card:not(.base) .step-name')
    await expect(names).toHaveText(['放大', '裁剪和调色', '扩图'])
    const faces = window.locator('.timeline-steps .step-face')
    const third = await faces.nth(2).boundingBox()
    const first = await faces.nth(0).boundingBox()
    if (!third || !first) throw new Error('the cards are not on screen')
    await window.mouse.move(third.x + third.width / 2, third.y + third.height / 2)
    await window.mouse.down()
    await window.mouse.move(first.x + first.width / 4, first.y + first.height / 2, { steps: 8 })
    await window.mouse.up()
    await expect(names).toHaveText(['扩图', '放大', '裁剪和调色'])
    await window.keyboard.press('Control+z')
    await expect(names).toHaveText(['放大', '裁剪和调色', '扩图'])
  } finally {
    await app.close()
  }
})

/** Opens a new picture's edit timeline with a redraw step in object mode; its footer, and clicks and shades on its mask. */
async function objectMode(window: Page) {
  await makePicture(window, [0.5, 0.4], '灯塔')
  const picture = node(window, '灯塔')
  await expect(picture.locator('.veil')).toHaveCount(0)
  await picture.dblclick()
  await window.locator('.timeline .chip').click()
  await window.getByRole('menuitemradio', { name: '局部重绘' }).click()
  const status = window.locator('.step-panel .bar-status')
  await expect(status).toHaveText('尚未涂抹需要重绘的区域')
  await window.locator('.step-panel').getByRole('button', { name: '点选物体' }).click()
  const tool = window.locator('.mask-tool')
  const box = await tool.boundingBox()
  if (!box) throw new Error('the mask tool is not on screen')
  /** Clicks the picture at a share of its width and height. */
  const click = (x: number, y: number, alt = false) =>
    tool.click({ position: { x: box.width * x, y: box.height * y }, modifiers: alt ? ['Alt'] : [] })
  /** The mask's red at a share of its width and height: 255 selected, 0 not. */
  const shade = (x: number, y: number) =>
    tool
      .locator('canvas')
      .evaluate(
        (el: HTMLCanvasElement, [x, y]) =>
          el.getContext('2d')?.getImageData(Math.floor(el.width * x!), Math.floor(el.height * y!), 1, 1).data[0],
        [x, y],
      )
  return { status, click, shade }
}

// The fake backend selects a disc around each point to include, less one around each point to exclude.
test('clicking an object in a redraw step fills the mask, another click adds to the object and an Alt-click takes from it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const { status, click, shade } = await objectMode(window)
    await click(0.5, 0.5)
    await expect(status).toHaveText('参数已更改，运行后更新')
    expect([await shade(0.5, 0.5), await shade(0.2, 0.5), await shade(0, 0)]).toEqual([255, 0, 0])
    // Each click asks again with all the object's points, and its answer replaces the object's part of the mask.
    await click(0.2, 0.5)
    await expect.poll(() => shade(0.2, 0.5)).toBe(255)
    expect(await shade(0.5, 0.5)).toBe(255)
    await click(0.5, 0.5, true)
    await expect.poll(() => shade(0.5, 0.5)).toBe(0)
    expect([await shade(0.2, 0.5), await shade(0, 0)]).toEqual([255, 0])
  } finally {
    await app.close()
  }
})

test('an Alt-click on an object first takes it out of the mask', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const { status, click, shade } = await objectMode(window)
    await window.locator('.step-panel').getByRole('button', { name: '反选' }).click()
    await expect(status).toHaveText('参数已更改，运行后更新')
    await expect.poll(() => shade(0.5, 0.5)).toBe(255)
    await click(0.5, 0.5, true)
    await expect.poll(() => shade(0.5, 0.5)).toBe(0)
    expect(await shade(0, 0)).toBe(255)
  } finally {
    await app.close()
  }
})

// The modes' buttons sit side by side, each with a hit area larger than it is drawn: one must not take another's click.
test('each selection mode of a redraw step is chosen by a click on its own button', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await objectMode(window)
    const modes = window.getByRole('group', { name: '选区方式' })
    for (const name of ['画笔', '套索']) {
      await modes.getByRole('button', { name }).click()
      await expect(modes.getByRole('button', { pressed: true })).toHaveAccessibleName(name)
    }
  } finally {
    await app.close()
  }
})

test('inverting the mask while an object is being found drops the answer and stops saying the picture is being analysed', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const { status, click, shade } = await objectMode(window)
    let hold: (route: Route) => void = () => undefined
    const held = new Promise<Route>((resolve) => (hold = resolve))
    await app.context().route('**/rpc/selectObject', (route) => hold(route))
    await click(0.5, 0.5)
    await expect(status).toHaveText('正在分析图片…')
    await window.locator('.step-panel').getByRole('button', { name: '反选' }).click()
    await expect(status).toHaveText('参数已更改，运行后更新')
    const answered = window.waitForResponse('**/rpc/selectObject')
    await (await held).continue()
    await answered
    await expect(status).toHaveText('参数已更改，运行后更新')
    await expect.poll(async () => [await shade(0.5, 0.5), await shade(0, 0)]).toEqual([255, 255])
  } finally {
    await app.close()
  }
})

test('a redraw that makes three variants shows the first, a click shows another on its card, undo and → go between them, and → in another field leaves them', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const { status, click } = await objectMode(window)
    await click(0.5, 0.5)
    await expect(status).toHaveText('参数已更改，运行后更新')
    const panel = window.locator('.step-panel')
    await panel.locator('.field', { hasText: '张数' }).getByRole('radio', { name: '3' }).click()
    await window.getByRole('button', { name: '运行 1 个步骤' }).click()
    await expect(status).toHaveText('已是最新', { timeout: 15_000 })
    const variants = panel.getByRole('radiogroup', { name: '变体' }).getByRole('radio')
    await expect(variants).toHaveCount(3)
    const checked = () => variants.evaluateAll((els) => els.map((el) => el.getAttribute('aria-checked') === 'true'))
    await expect.poll(checked).toEqual([true, false, false])
    const card = window.locator('.timeline-steps .step-card:not(.base) .step-face img')
    await variants.nth(1).click()
    await expect.poll(checked).toEqual([false, true, false])
    await expect(card).toHaveAttribute('src', (await variants.nth(1).locator('img').getAttribute('src'))!)
    await window.keyboard.press('Control+z')
    await expect.poll(checked).toEqual([true, false, false])
    await window.keyboard.press('ArrowRight')
    await expect.poll(checked).toEqual([false, true, false])
    // → in another control of the panel is that control's own: the undo that follows takes back the → above, not a
    // choice made by this one.
    await panel.locator('.field', { hasText: '张数' }).getByRole('radio', { name: '3' }).focus()
    await window.keyboard.press('ArrowRight')
    await window.keyboard.press('Control+z')
    await expect.poll(checked).toEqual([true, false, false])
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

test('opening a picture pulls out the card it faces, the wheel swaps it for the next, and a change made on one counts', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '海边')
    await node(window, '海边').click()
    await window.keyboard.press('Enter')
    await expect(window.locator('.layer[data-layer]')).toHaveCount(5)
    await expect(window.locator('.pulled.shown h3')).toHaveText('采样')
    await window.locator('.pulled.shown button', { hasText: 'karras' }).click()
    await expect(window.locator('.layer[data-layer]', { hasText: '采样' })).toContainText('karras')
    await window.mouse.move(200, 400)
    await window.mouse.wheel(0, 120)
    await expect(window.locator('.pulled.shown h3')).toHaveText('LoRA')
    await window.keyboard.press('Escape')
    await expect(window.locator('.layer[data-layer]')).toHaveCount(0)
    // The bar comes back as the cards close, which can be before the cards are gone.
    await expect(window.locator('.bar-status')).toHaveText(/^已过期：描述或参数已更改/)
  } finally {
    await app.close()
  }
})

test("an open picture's stack fits in the window, and the titles on its cards face the camera", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '海边')
    await node(window, '海边').click()
    await window.keyboard.press('Enter')
    await expect(window.locator('.pulled.shown h3')).toHaveText('采样')
    const height = await window.evaluate(() => innerHeight)
    const cards = window.locator('.layer[data-layer]')
    await expect(cards).toHaveCount(5)
    for (const card of await cards.all()) {
      const box = (await card.boundingBox())!
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.y + box.height).toBeLessThanOrEqual(height)
      // Facing the camera, a title shows in the shape it is laid out in; in the tilted card's plane it would be squashed.
      const shape = await card.locator('.layer-name').evaluate((el: HTMLElement) => {
        const shown = el.getBoundingClientRect()
        return shown.width / shown.height / (el.offsetWidth / el.offsetHeight)
      })
      expect(shape).toBeCloseTo(1, 1)
    }
  } finally {
    await app.close()
  }
})

test("a picture's 流程 card lists what it would run as, and shows the request it would send with no paths in it", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '海边')
    await node(window, '海边').click()
    await window.keyboard.press('Enter')
    const card = window.locator('.pulled.shown')
    await expect(card.locator('h3')).toHaveText('采样')
    for (const name of ['LoRA', '模型', '输入', '流程']) {
      await window.keyboard.press('ArrowDown')
      await expect(card.locator('h3')).toHaveText(name)
    }
    await expect(card.locator('.flow-name')).toHaveText(['输入', '模型', 'LoRA', '采样', '尺寸', '编辑步骤', '输出'])
    await card.getByRole('switch', { name: '原始数据' }).click()
    await expect(card.locator('.flow-json')).toContainText('"prompt": "海边"')
    await expect(card.locator('.flow-json')).not.toContainText(/"(\/|[A-Za-z]:\\)/)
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
    await expect(window.locator('.layer[data-layer]')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('dragging with the right button moves the canvas, and the mouse wheel zooms', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '海')
    await window.keyboard.press('Escape')
    const picture = node(window, '海')
    const before = await picture.boundingBox()
    await window.mouse.move(150, 500)
    await window.mouse.down({ button: 'right' })
    await window.mouse.move(250, 550, { steps: 4 })
    await window.mouse.up({ button: 'right' })
    await expect.poll(async () => ((await picture.boundingBox())?.x ?? 0) - (before?.x ?? 0)).toBeGreaterThanOrEqual(100)
    const wide = (await picture.boundingBox())?.width ?? 0
    await window.mouse.wheel(0, -100)
    await expect.poll(async () => (await picture.boundingBox())?.width ?? 0).toBeGreaterThan(wide * 1.1)
  } finally {
    await app.close()
  }
})

test('a picture loads the file that fits its size on screen: its smallest thumbnail far away, its full file close up', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '远山')
    const picture = node(window, '远山')
    await expect(picture).toBeVisible()
    await window.keyboard.press('Escape')
    const box = await picture.boundingBox()
    if (!box) throw new Error('the picture has no box')
    // Zoomed about the pointer, so the picture stays in view.
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    const zoom = async (notches: number, dy: number) => {
      await window.keyboard.down('Control')
      for (let i = 0; i < notches; i++) await window.mouse.wheel(0, dy)
      await window.keyboard.up('Control')
    }
    const img = picture.locator('.card img')
    // About a tenth: further out the picture is a dot and loads nothing at all.
    await zoom(3, 100)
    await expect(img).toHaveAttribute('src', /^thumbs\/64\//)
    // The kernel serves the width the canvas asked for.
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0)
    await zoom(12, -100)
    await expect(img).toHaveAttribute('src', /^assets\//)
  } finally {
    await app.close()
  }
})

test('far out, pictures become blocks and frame names keep one size on screen, a step larger than close up', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.6, 0.3], '乙')
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    await node(window, '乙').click()
    await window.keyboard.press('l')
    await window.mouse.click(40, 600)
    await window.keyboard.press('Control+a')
    await window.getByRole('button', { name: /^编组/ }).click()
    await window.keyboard.press('Escape')
    await expect(window.locator('.node.selected')).toHaveCount(0)
    const name = window.locator('.frame-name')
    const height = async () => (await name.boundingBox())?.height ?? 0
    const close = await height()
    const size = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move((size[0] ?? 0) / 2, (size[1] ?? 0) / 2)
    // Each notch zooms out by about half: two take the camera below a quarter, the third to about a tenth.
    const zoomOut = async (notches: number) => {
      await window.keyboard.down('Control')
      for (let i = 0; i < notches; i++) await window.mouse.wheel(0, 100)
      await window.keyboard.up('Control')
    }
    // Through a zoom the name grows and shrinks with the world, and takes its size back once the camera settles.
    const settled = () => expect(window.locator('.canvas.moving')).toHaveCount(0)
    await zoomOut(2)
    await expect.poll(height).toBeGreaterThan(close + 3)
    await settled()
    const far = await height()
    await zoomOut(1)
    await expect(window.locator('.node.block')).toHaveCount(2)
    await settled()
    expect(Math.abs((await height()) - far)).toBeLessThan(1)
    // A heart is wider than a block this far out, so a liked block is outlined instead.
    await expect(window.locator('.node.block.is-liked')).toHaveCount(1)
    await expect(window.locator('.node.block .liked')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('zoomed out to half, a picture still offers its port, and a line dragged onto another shows its sockets', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.4], '参考')
    await makePicture(window, [0.7, 0.4], '成图')
    const source = node(window, '参考')
    const target = node(window, '成图')
    await expect(target).toBeVisible(TWO_RUNS)
    const size = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move((size[0] ?? 0) / 2, (size[1] ?? 0) * 0.4)
    // One notch: about half, where a 260 px picture is 130 px on screen, below the full level.
    await window.keyboard.down('Control')
    await window.mouse.wheel(0, 100)
    await window.keyboard.up('Control')
    await expect(source).toHaveClass(/\bthumb\b/)
    await source.hover()
    await source.locator('.port').hover()
    await window.mouse.down()
    await target.hover()
    await expect(target.locator('.socket.on')).toHaveText('重绘')
    await window.mouse.up()
  } finally {
    await app.close()
  }
})

test('settings open from the star, keep a change after a restart, and leave with Escape', async () => {
  const home = newHome()
  const first = await launch(home)
  try {
    const window = await first.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '菜单' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    await window.getByRole('button', { name: '外观与动画', exact: true }).click()
    await window.locator('.pref', { hasText: '星空背景' }).getByRole('switch').click()
    await expect(window.locator('canvas.sky')).toHaveCount(0)
    await window.keyboard.press('Escape')
    await expect(window.locator('.place')).toHaveCount(0)
  } finally {
    await first.close()
  }
  const second = await launch(home)
  try {
    const window = await second.firstWindow()
    await window.locator('.canvas').waitFor()
    await expect(window.locator('canvas.sky')).toHaveCount(0)
  } finally {
    await second.close()
  }
})

test('with the 3D view off, a picture keeps its details in tabs under its bar, and Enter unfolds the first', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '菜单' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    await window.getByRole('button', { name: '画布与输入', exact: true }).click()
    await window.getByRole('switch', { name: '三维视图' }).click()
    await window.keyboard.press('Escape')
    await expect(window.locator('.place')).toHaveCount(0)
    await makePicture(window, [0.5, 0.3], '海边')
    await node(window, '海边').click()
    await expect(window.getByRole('tab')).toHaveText([/^采样/, /^LoRA/, /^模型/, /^输入/, /^流程/])
    // Every tab says all it has to say: no line of it is cut short.
    const cut = window
      .locator('.detail-tab, .detail-tab > *')
      .evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth).length)
    expect(await cut).toBe(0)
    await window.keyboard.press('Enter')
    await expect(window.getByRole('tab', { selected: true })).toContainText('采样')
    await window.getByRole('tabpanel').getByRole('radio', { name: 'karras' }).click()
    await expect(window.getByRole('tab', { selected: true })).toContainText('karras')
    await expect(window.locator('.layer[data-layer]')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('copy and paste brings a picture back next to the pointer, and one undo takes the paste away', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.4], '复制我')
    await node(window, '复制我').click()
    await window.keyboard.press('Control+c')
    await window.mouse.move(700, 300)
    await window.keyboard.press('Control+v')
    await expect(node(window, '复制我')).toHaveCount(2)
    await window.keyboard.press('Control+z')
    await expect(node(window, '复制我')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('several selected pictures can be grouped, and moving the group moves the pictures in it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.6, 0.3], '乙')
    // Select-all belongs to the canvas only once the new picture is made and its description box has let go of the keys.
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    await window.mouse.click(40, 600)
    await window.keyboard.press('Control+a')
    await expect(window.locator('.selection-bar')).toContainText('已选 2 张')
    await window.getByRole('button', { name: /^编组/ }).click()
    await expect(window.locator('.frame')).toHaveCount(1)
    const before = await node(window, '甲').boundingBox()
    const frame = await window.locator('.frame').boundingBox()
    await window.mouse.move((frame?.x ?? 0) + 12, (frame?.y ?? 0) + 12)
    await window.mouse.down()
    await window.mouse.move((frame?.x ?? 0) + 92, (frame?.y ?? 0) + 72, { steps: 5 })
    await window.mouse.up()
    await expect.poll(async () => ((await node(window, '甲').boundingBox())?.x ?? 0) - (before?.x ?? 0)).toBeGreaterThan(60)
  } finally {
    await app.close()
  }
})

test('N and the view panel step from one group to the next, and Alt+← and Alt+→ walk back and forward through them', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Far enough apart that going from one to the other is a stop of its own in the camera's history.
    await makePicture(window, [0.15, 0.3], '甲')
    await makePicture(window, [0.85, 0.3], '乙')
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    for (const name of ['甲', '乙']) {
      await node(window, name).click()
      await window.keyboard.press('Control+g')
    }
    await window.keyboard.press('Escape')
    await expect(window.locator('.frame')).toHaveCount(2)
    /** The name of the frame the middle of the window is in, or null. */
    const centred = () =>
      window.evaluate(() => {
        const [x, y] = [innerWidth / 2, innerHeight / 2]
        const frame = [...document.querySelectorAll('.frame')].find((f) => {
          const r = f.getBoundingClientRect()
          return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
        })
        return frame?.querySelector('.frame-name')?.textContent ?? null
      })
    await window.keyboard.press('n')
    await expect.poll(centred).not.toBeNull()
    const first = await centred()
    const second = first === '分组 1' ? '分组 2' : '分组 1'
    await window.getByRole('button', { name: '菜单' }).click()
    await window.getByRole('button', { name: /^视图/ }).click()
    await window.getByRole('button', { name: /^下一组/ }).click()
    await expect.poll(centred).toBe(second)
    await window.keyboard.press('Escape')
    await window.keyboard.press('Alt+ArrowLeft')
    await expect.poll(centred).toBe(first)
    await window.keyboard.press('Alt+ArrowRight')
    await expect.poll(centred).toBe(second)
  } finally {
    await app.close()
  }
})

test('a view saved from the view panel comes back with Alt+1 after a pan, shows nowhere on the canvas, stays after a restart, and renaming and deleting it undo', async () => {
  const home = newHome()
  const first = await launch(home)
  /** The saved views listed in the open view panel. */
  const saved = (window: Page) => window.locator('.saved-view .item')
  const openViewPanel = async (window: Page) => {
    await window.getByRole('button', { name: '菜单' }).click()
    await window.getByRole('button', { name: /^视图/ }).click()
  }
  try {
    const window = await first.firstWindow()
    await makePicture(window, [0.5, 0.5], '灯塔')
    await expect(node(window, '灯塔')).toBeVisible()
    await window.keyboard.press('Escape')
    await openViewPanel(window)
    await window.getByRole('button', { name: '保存当前视图' }).click()
    await expect(saved(window)).toHaveCount(1)
    await expect(saved(window).locator('span')).toHaveText('视图 1')
    await window.keyboard.press('Escape')
    const camera = () => cameraOf(window)
    const before = await camera()
    await window.mouse.move(150, 500)
    await window.mouse.down({ button: 'right' })
    await window.mouse.move(450, 650, { steps: 4 })
    await window.mouse.up({ button: 'right' })
    await expect.poll(async () => (await camera()).x - before.x).toBeGreaterThanOrEqual(250)
    await window.keyboard.press('Alt+1')
    await expect
      .poll(async () => {
        const c = await camera()
        return Math.max(Math.abs(c.x - before.x), Math.abs(c.y - before.y), Math.abs(c.z - before.z) * 1000)
      })
      .toBeLessThan(1)
    await expect(window.locator('.missing-node')).toHaveCount(0)
  } finally {
    await first.close()
  }
  const second = await launch(home)
  try {
    const window = await second.firstWindow()
    await expect(node(window, '灯塔')).toBeVisible()
    await openViewPanel(window)
    await expect(saved(window).locator('span')).toHaveText(['视图 1'])
    await window.getByRole('button', { name: '重命名' }).click()
    await window.getByRole('textbox', { name: '视图名称' }).fill('海边')
    await window.keyboard.press('Enter')
    await expect(saved(window).locator('span')).toHaveText(['海边'])
    await window.getByRole('button', { name: '删除视图' }).click()
    await expect(saved(window)).toHaveCount(0)
    await window.keyboard.press('Control+z')
    await expect(saved(window).locator('span')).toHaveText(['海边'])
    await window.keyboard.press('Control+z')
    await expect(saved(window).locator('span')).toHaveText(['视图 1'])
  } finally {
    await second.close()
  }
})

test('Ctrl+F finds a picture by a word of its description, Enter glides there and flashes it, and Escape lets the others back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Far apart, so the camera has to move to have either in the middle.
    await makePicture(window, [0.15, 0.3], '海边的灯塔')
    await makePicture(window, [0.85, 0.3], '雪山下的木屋')
    await expect(node(window, '雪山下的木屋')).toBeVisible(TWO_RUNS)
    await window.mouse.click(40, 600)
    await window.keyboard.press('Control+f')
    await window.getByRole('textbox', { name: '搜索图片' }).fill('灯塔')
    await expect(window.locator('.flyout .hit')).toHaveCount(1)
    await expect(node(window, '雪山下的木屋')).toHaveClass(/\bdimmed\b/)
    await window.keyboard.press('Enter')
    const lighthouse = node(window, '海边的灯塔')
    await expect(lighthouse.locator('.pulse')).toHaveCount(1)
    await expect
      .poll(() =>
        lighthouse.evaluate((el) => {
          const r = el.getBoundingClientRect()
          const [x, y] = [innerWidth / 2, innerHeight / 2]
          return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
        }),
      )
      .toBe(true)
    await window.keyboard.press('Escape')
    await expect(window.getByRole('textbox', { name: '搜索图片' })).toHaveCount(0)
    await expect(window.locator('.node.dimmed')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('the minimap starts folded with one picture, M unfolds it, dragging its view pans by as much, and it stays as left after a restart', async () => {
  const home = newHome()
  const first = await launch(home)
  try {
    const window = await first.firstWindow()
    await makePicture(window, [0.5, 0.5], '雪山')
    await expect(node(window, '雪山')).toBeVisible()
    await expect(window.getByRole('button', { name: /^展开小地图/ })).toBeVisible()
    await expect(window.locator('.minimap-map')).toHaveCount(0)
    await window.keyboard.press('Escape')
    await window.keyboard.press('m')
    const area = window.locator('.minimap-view')
    await expect(area).toBeVisible()
    // The map unfolds out of its button; until it has, a press on its far side lands on the canvas behind it.
    await window.locator('.minimap-map').evaluate((map) => Promise.all(map.getAnimations().map((a) => a.finished)))
    const camera = () => cameraOf(window)
    const before = await camera()
    const box = await area.boundingBox()
    if (!box) throw new Error('the minimap shows no view')
    // Grabbed off its middle: the view must not jump to centre on the pointer.
    const grab = { x: box.x + box.width * 0.25, y: box.y + box.height * 0.25 }
    await window.mouse.move(grab.x, grab.y)
    await window.mouse.down()
    await window.mouse.move(grab.x + 20, grab.y + 10, { steps: 4 })
    await window.mouse.up()
    // Map px per world unit, from the view's width on the map and the window's in the world.
    const k = box.width / ((await window.evaluate(() => innerWidth)) / before.z)
    const after = await camera()
    expect(Math.abs(after.x - before.x - (-20 / k) * before.z)).toBeLessThan(2)
    expect(Math.abs(after.y - before.y - (-10 / k) * before.z)).toBeLessThan(2)
  } finally {
    await first.close()
  }
  const second = await launch(home)
  try {
    const window = await second.firstWindow()
    await expect(node(window, '雪山')).toBeVisible()
    await expect(window.locator('.minimap-map')).toBeVisible()
    await window.keyboard.press('m')
    await expect(window.locator('.minimap-map')).toHaveCount(0)
    await expect(window.getByRole('button', { name: /^展开小地图/ })).toBeVisible()
  } finally {
    await second.close()
  }
})

test('with two pictures selected side by side, the run button under each stays clickable below their bar', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    const size = await window.evaluate(() => [innerWidth, innerHeight])
    // A draft left by clicking away is made but not run, so it says it is not made yet, with its run button.
    for (const [x, prompt] of [
      [0.3, '甲'],
      [0.6, '乙'],
    ] as const) {
      await window.mouse.dblclick((size[0] ?? 0) * x, (size[1] ?? 0) * 0.3)
      await window.keyboard.type(prompt)
      await window.mouse.click((size[0] ?? 0) * 0.5, (size[1] ?? 0) * 0.9)
    }
    // 乙 is selected once it is made; Shift adds 甲.
    const pictures = window.locator('.node')
    await expect(pictures).toHaveCount(2)
    await expect(pictures.nth(1)).toHaveClass(/\bselected\b/)
    await pictures.first().click({ modifiers: ['Shift'] })
    await expect(window.locator('.selection-bar')).toContainText('已选 2 张')
    await expect(window.locator('.node .below .status')).toHaveText(['尚未生成', '尚未生成'])
    // The bar starts at the left picture, so its status line is the one the bar would cover.
    await pictures.first().locator('.below').getByRole('button', { name: '生成' }).click()
    await expect(node(window, '甲')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a double-click on the empty canvas beside the folded star starts a new picture', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const star = await window.getByRole('button', { name: '菜单', exact: true }).boundingBox()
    if (!star) throw new Error('the star is not on screen')
    // Where the row would unfold: folded, nothing is there but the canvas.
    await window.mouse.dblclick(star.x + star.width + 120, star.y + star.height / 2)
    await expect(window.getByPlaceholder('描述这张图，回车生成')).toBeFocused()
  } finally {
    await app.close()
  }
})

test('a box dragged from empty canvas selects the pictures it reaches into and no others', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.6, 0.3], '乙')
    await expect(node(window, '甲')).toBeVisible()
    await expect(node(window, '乙')).toBeVisible()
    await window.mouse.click(40, 600)
    const box = await node(window, '甲').boundingBox()
    if (!box) throw new Error('甲 is not on screen')
    await window.mouse.move(box.x - 20, box.y - 20)
    await window.mouse.down()
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 })
    await window.mouse.up()
    await expect(node(window, '甲')).toHaveClass(/\bselected\b/)
    await expect(node(window, '乙')).not.toHaveClass(/\bselected\b/)
  } finally {
    await app.close()
  }
})

test('selected pictures compare side by side, a like given there stays on the canvas, and Escape brings them back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.65, 0.5], '乙')
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    await window.mouse.click(40, 600)
    await window.keyboard.press('Control+a')
    await window.getByRole('button', { name: '并排对比 C' }).click()
    const compare = window.getByRole('dialog', { name: '对比' })
    await expect(compare.locator('.compare-slot')).toHaveCount(2)
    await compare.locator('.compare-label', { hasText: '乙' }).getByRole('button', { name: '喜欢 L' }).click()
    await window.keyboard.press('Escape')
    await expect(compare).toHaveCount(0)
    await expect(node(window, '乙').locator('.liked')).toHaveCount(1)
    await expect(node(window, '甲').locator('.liked')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

/** Makes picture `prompt` with four results at once, and selects it. */
async function makeFour(window: Page, prompt: string) {
  await window.locator('.canvas').waitFor()
  const size = await window.evaluate(() => [innerWidth, innerHeight])
  await window.mouse.dblclick((size[0] ?? 0) * 0.4, (size[1] ?? 0) * 0.3)
  await window.keyboard.type(prompt)
  const bar = window.locator('.bar')
  await bar.getByTitle('每次生成几张').click()
  await window.getByRole('menuitemradio', { name: '4 张' }).click()
  await bar.getByRole('button', { name: '生成', exact: true }).click()
  await expect(bar.locator('.bar-results button')).toHaveCount(4, TWO_RUNS)
  await node(window, prompt).click()
}

test('R reviews the results of a picture, and → → Enter makes the third one the picture shows', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    await window.keyboard.press('r')
    const review = window.getByRole('dialog', { name: '检阅' })
    await expect(review.locator('.review-label')).toContainText('1 / 4')
    await window.keyboard.press('ArrowRight')
    await window.keyboard.press('ArrowRight')
    await expect(review.locator('.review-label')).toContainText('3 / 4')
    await window.keyboard.press('Enter')
    await expect(review).toHaveCount(0)
    await expect(window.locator('.bar .bar-results button.current')).toHaveAttribute('aria-label', '第 3 张')
  } finally {
    await app.close()
  }
})

test('→ in review slides the strip in from the right, frame by frame, to the next result', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    await window.keyboard.press('r')
    const review = window.getByRole('dialog', { name: '检阅' })
    await expect(review.locator('.review-label')).toContainText('1 / 4')
    // Where the strip is on each frame from before the key until it has settled, or for two seconds of frames. The key
    // waits until the first frame is recorded: pressed sooner, the whole slide can pass before the recording starts.
    const recording = await review.locator('.review-strip').evaluateHandle(
      (strip) =>
        new Promise<{ moved: Promise<number[]> }>((started) => {
          const at: number[] = []
          const moved = new Promise<number[]>((done) => {
            const frame = () => {
              const transform = getComputedStyle(strip).transform
              at.push(transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m41)
              if (at.length === 1) started({ moved })
              const settled = at.some((x) => x !== 0) && strip.getAnimations().length === 0
              if (settled || at.length > 120) done(at)
              else requestAnimationFrame(frame)
            }
            requestAnimationFrame(frame)
          })
        }),
    )
    await window.keyboard.press('ArrowRight')
    const at = await recording.evaluate((r) => r.moved)
    await expect(review.locator('.review-label')).toContainText('2 / 4')
    const along = at.filter((x) => x !== 0)
    expect(new Set(along).size).toBeGreaterThanOrEqual(2)
    expect(along.every((x) => x > 0)).toBe(true)
    expect(along).toEqual(along.toSorted((a, b) => b - a))
  } finally {
    await app.close()
  }
})

test('the review grid shows every result, and a like given there shows on the canvas once Escape brings it back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    await window.locator('.bar').getByRole('button', { name: '检阅 R' }).click()
    const review = window.getByRole('dialog', { name: '检阅' })
    await window.keyboard.press('g')
    await expect(review.locator('.review-slot')).toHaveCount(4)
    await window.keyboard.press('l')
    await expect(review.locator('.review-liked')).toHaveCount(1)
    await window.keyboard.press('Escape')
    await expect(review).toHaveCount(0)
    await expect(node(window, '雾中灯塔').locator('.liked')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('the wheel over a review leaves the canvas behind it where it was', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    const picture = node(window, '雾中灯塔')
    const before = await picture.boundingBox()
    await window.keyboard.press('r')
    const review = window.getByRole('dialog', { name: '检阅' })
    await expect(review.locator('.review-label')).toContainText('1 / 4')
    const size = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move((size[0] ?? 0) / 2, (size[1] ?? 0) / 2)
    for (let i = 0; i < 3; i++) await window.mouse.wheel(0, 100)
    await window.keyboard.press('Escape')
    await expect(review).toHaveCount(0)
    const after = await picture.boundingBox()
    expect(after?.width).toBeCloseTo(before?.width ?? 0, 0)
    expect(after?.x).toBeCloseTo(before?.x ?? 0, 0)
  } finally {
    await app.close()
  }
})

/** The title of the recipe bar's 对比 chip. */
const COMPARE = '用别的模型同时生成，生成后并排对比'

test('a model two backends offer asks once where it runs, runs there, and keeps the choice for it', async () => {
  const home = newHome()
  const env = { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/backends', import.meta.url)) }
  const first = await launch(home, env)
  const lines: string[] = []
  first.process().stdout?.on('data', (chunk: Buffer) => lines.push(...chunk.toString().split('\n')))
  try {
    const window = await first.firstWindow()
    await draftAt(window, [0.3, 0.2])
    const bar = window.locator('.bar')
    const where = bar.locator('.chip', { hasText: '运行于' })
    await expect(where).toHaveText('运行于选一处')
    await expect(bar.getByRole('button', { name: '请先选择在哪里运行' })).toBeDisabled()
    await bar.getByTitle('模型', { exact: true }).click()
    await window.getByRole('menuitemradio', { name: 'MOSS-Image SFT' }).click()
    await expect(window.getByText('「MOSS-Image SFT」在哪里运行？')).toBeVisible()
    await window.getByRole('menuitemradio', { name: '第二个演示后端' }).click()
    await expect(where).toHaveText('运行于第二个演示后端')
    await bar.locator('.prompt').click()
    await window.keyboard.type('灯塔')
    await window.keyboard.press('Enter')
    await expect(node(window, '灯塔')).toBeVisible()
    await expect.poll(() => lines).toContain('[test.twin] drew "灯塔"')
    // Its bar closed and opened again says where its model runs.
    await node(window, '灯塔').click()
    await window.keyboard.press('Escape')
    await expect(bar).toHaveCount(0)
    await node(window, '灯塔').click()
    await expect(where).toHaveText('运行于第二个演示后端')
  } finally {
    await first.close()
  }
  // After a restart the picture's model still runs there, without asking.
  const second = await launch(home, env)
  try {
    const window = await second.firstWindow()
    await node(window, '灯塔').click()
    await expect(window.locator('.bar .chip', { hasText: '运行于' })).toHaveText('运行于第二个演示后端')
    await expect(window.locator('.bar').getByRole('button', { name: '再生成一张' })).toBeEnabled()
  } finally {
    await second.close()
  }
})

test('a recipe made with a second model too lands as two pictures, which compare side by side by model once made', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    const size = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.dblclick((size[0] ?? 0) * 0.3, (size[1] ?? 0) * 0.15)
    await window.keyboard.type('雾中灯塔')
    const bar = window.locator('.bar')
    await bar.getByTitle(COMPARE).click()
    await window.getByRole('menuitemcheckbox', { name: '同时用 MOSS-Image Base · 高 生成' }).click()
    await window.keyboard.press('Escape')
    await expect(bar.getByTitle(COMPARE)).toHaveText('对比1')
    await bar.getByRole('button', { name: '生成', exact: true }).click()

    const compare = window.getByRole('dialog', { name: '对比' })
    await expect(compare.locator('.compare-slot')).toHaveCount(2, TWO_RUNS)
    await expect(compare.locator('.compare-label')).toHaveText([/MOSS-Image SFT · 高 · 演示后端/, /MOSS-Image Base · 高 · 演示后端/])
    await window.keyboard.press('Escape')
    await expect(compare).toHaveCount(0)
    await expect(node(window, '雾中灯塔')).toHaveCount(2)
  } finally {
    await app.close()
  }
})

test('a node of a type no plugin provides shows as a card naming the plugin, which moves and deletes like a picture', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const created = await window.evaluate(async () => {
      const args = { type: 'someone.thing/box', position: { x: 0, y: 0 }, params: {} }
      const res = await fetch('/rpc/execute', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([{ command: 'node.create', args }]),
      })
      return ((await res.json()) as { ok: boolean }).ok
    })
    expect(created).toBe(true)
    const card = window.locator('.missing-node')
    await expect(card).toContainText('缺少插件「someone.thing」')

    const before = (await card.boundingBox())!
    await window.mouse.move(before.x + 30, before.y + 20)
    await window.mouse.down()
    await window.mouse.move(before.x + 130, before.y + 20, { steps: 5 })
    await window.mouse.up()
    await expect(card).toHaveClass(/selected/)
    await expect.poll(async () => (await card.boundingBox())!.x).toBeGreaterThan(before.x + 50)

    await card.getByRole('button', { name: '删除' }).click()
    await expect(card).toHaveCount(0)
    await window.keyboard.press('Control+z')
    await expect(card).toContainText('缺少插件「someone.thing」')
  } finally {
    await app.close()
  }
})

test('the run shortcut makes a picture with the models picked in its bar too', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.15], '海边的灯塔')
    await expect(node(window, '海边的灯塔')).toBeVisible()
    await window.locator('.bar').getByTitle(COMPARE).click()
    await window.getByRole('menuitemcheckbox', { name: '同时用 MOSS-Image Base · 高 生成' }).click()
    await window.keyboard.press('Escape')
    await window.keyboard.press('Control+Enter')
    await expect(window.getByRole('dialog', { name: '对比' }).locator('.compare-slot')).toHaveCount(2, TWO_RUNS)
  } finally {
    await app.close()
  }
})

test('a 2 × 2 sweep of CFG and seed lands as a frame of four pictures named by their values', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '海边的灯塔')
    await expect(node(window, '海边的灯塔')).toBeVisible()
    const bar = window.locator('.bar')
    await bar.getByRole('button', { name: '扫描' }).click()
    await bar.getByLabel('横轴的值').fill('3, 5')
    await bar.getByTitle('纵轴扫描什么').click()
    await window.getByRole('menuitemradio', { name: '种子' }).click()
    await bar.getByLabel('纵轴的值').fill('1, 2')
    await expect(bar.locator('.sweep-foot')).toContainText('2 × 2 = 4 张')
    await bar.getByRole('button', { name: '生成网格' }).click()

    await expect(window.locator('.frame .frame-name')).toHaveText('扫描：CFG × 种子')
    await expect(window.locator('.node')).toHaveCount(5)
    // Runs go one at a time, so the last of four lands after about four fake runs.
    for (const name of ['CFG 3 · 种子 1', 'CFG 5 · 种子 1', 'CFG 3 · 种子 2', 'CFG 5 · 种子 2'])
      await expect(node(window, name)).toBeVisible({ timeout: 20_000 })
  } finally {
    await app.close()
  }
})
