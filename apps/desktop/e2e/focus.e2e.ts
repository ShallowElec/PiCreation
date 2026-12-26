import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Locator, type Page } from '@playwright/test'
import { aimInput, draftAt, launch, makeAt, makePicture, newHome, node, openSample, stillCamera, test, TWO_RUNS } from './app'

/** The page's persistent tool or state panel at the right edge. */
const panelOf = (window: Page) => window.getByRole('complementary', { name: '编辑面板' })
/** The picture looked into, in the page's depth scene. */
const mainOf = (window: Page) => window.locator('.focus-scene.open .focus-card.main')
const pageOf = (window: Page) => window.locator('.edit-page')
const railOf = (window: Page) => pageOf(window).getByRole('navigation', { name: '编辑工具' })

/** A fake run's step, slow enough that a test reads what the view shows while the run is still going. */
const STEP_MS = 300
const SLOW = { PICREATION_MOCK_STEP_MS: String(STEP_MS) }

/**
 * The options for a wait on what a slow run shows partway, such as its preview. The fake engine waits 3 steps, then
 * samples a recipe's 30 and shows its first preview a quarter of the way, about 3.3 s in, which a runner 1.5× slow
 * takes past the 5 s an expect waits by default. The whole run, and those 5 s again for its start on a loaded machine
 * (see `TWO_RUNS`), still fail a run that ends without ever showing a preview.
 */
const WHOLE_RUN = { timeout: (3 + 30) * STEP_MS + 5_000 }

// Over 3 minutes of a worker's time on CI, so both workers share it. Each test launches its app in a home of its own,
// and the file keeps no state between tests.
test.describe.configure({ mode: 'parallel' })

/**
 * The focus view fully open and still: its depth, which the world carries, at 1, then the world's transform unchanged
 * over two frames. The camera stands still for a frame or two before its flight starts, which a still camera alone takes
 * for rest.
 */
async function atRest(window: Page) {
  await expect.poll(() => window.locator('.world').evaluate((world: HTMLElement) => world.style.getPropertyValue('--depth'))).toBe('1')
  await stillCamera(window)
}

/** Picture 海边 with `results` results, open in its focus view, the camera at rest. */
async function focused(window: Page, results: number) {
  await makePicture(window, [0.4, 0.3], '海边')
  await node(window, '海边').click()
  await window.keyboard.press('Enter')
  await expect(window.locator('.focus-scene.open')).toHaveCount(1)
  for (let n = 2; n <= results; n++) {
    await window.keyboard.press('Control+Enter')
    await expect(window.locator('.focus-card.result')).toHaveCount(n - 1, TWO_RUNS)
  }
  await atRest(window)
}

for (const [how, open] of [
  ['Enter', (window: Page) => window.keyboard.press('Enter')],
  ['a double-click on it', (window: Page) => node(window, '海边').locator('.card2d-media').dblclick()],
] as const) {
  test(`a picture opened by ${how} stands upright in its focus view, facing the camera`, async () => {
    const app = await launch()
    try {
      const window = await app.firstWindow()
      await makePicture(window, [0.4, 0.3], '海边')
      await node(window, '海边').click()
      await open(window)
      await atRest(window)
      // The depth page leaves the scene's media flush with its own four edges. The page chrome can cover its corners,
      // so compare the media box rather than asking which layer owns a point there.
      const boxes = await mainOf(window).evaluate((main: HTMLElement) => {
        const card = main.getBoundingClientRect()
        const media = main.querySelector('.card2d-media')?.getBoundingClientRect()
        const border = (main.clientLeft * card.width) / main.offsetWidth
        return (
          media &&
          [media.left - card.left, media.top - card.top, card.right - media.right, card.bottom - media.bottom].map((edge) => edge - border)
        )
      })
      expect(boxes?.every((edge) => Math.abs(edge) < 1)).toBe(true)
    } finally {
      await app.close()
    }
  })
}

test('the focus view says how to leave it: 回到画布 in the top left takes the canvas back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await focused(window, 1)
    // In words, under the header, which stays as it was.
    const back = pageOf(window).getByRole('button', { name: '回到画布', exact: true })
    await expect(back).toHaveText('画布')
    await expect(window.locator('.frame-header')).toBeVisible()
    await back.click()
    await expect(window.locator('.focus-scene.open')).toHaveCount(0)
    await expect(back).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('the rail in focus offers nothing that would act on the canvas hidden behind it: no ⋯ with 整理画布, 导入参数… or 导出喜欢的图片', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await focused(window, 1)
    await expect(window.getByRole('navigation', { name: '工具', exact: true }).getByRole('button', { name: '更多' })).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a picture edited from its depth page names the way back, and the top left returns to the canvas', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await focused(window, 1)
    await window.keyboard.press('e')
    const page = pageOf(window)
    await expect(page).toBeVisible()
    await expect(page.getByRole('list', { name: '编辑步骤' })).toBeVisible()
    await expect(page.getByRole('button', { name: /回到画布/ })).toBeVisible()
    // In the top left, in words under the header.
    await window
      .getByRole('button', { name: /^回到画布/ })
      .first()
      .click()
    await expect(page).toHaveCount(0)
    await expect(window.locator('.focus-scene.open')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('review opened from the depth scene hides the page chrome and returns to the depth scene', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Four results a run, three runs: more older results than the view draws.
    await draftAt(window, [0.4, 0.3])
    await window.keyboard.type('海边')
    const draft = window.locator('.draft-card')
    for (let more = 0; more < 3; more++) await draft.getByRole('button', { name: '多一张' }).click()
    await draft.getByRole('button', { name: '生成', exact: true }).click()
    // The four show two by two on the card once they are made: picking the first, which the picture shows, ends that.
    await node(window, '海边').getByRole('button', { name: '第 1 张', exact: true }).click()
    await window.keyboard.press('Enter')
    await expect(window.locator('.focus-scene.open')).toHaveCount(1)
    for (const older of [7, 8]) {
      await window.keyboard.press('Control+Enter')
      await expect(window.locator('.focus-card.result')).toHaveCount(older, TWO_RUNS)
    }
    await atRest(window)
    // It stands last in the stack of older results, which covers most of it: pressed where it shows.
    const shows = await window.locator('.focus-card.more').evaluate((more) => {
      const box = more.getBoundingClientRect()
      for (let x = box.right - 1; x > box.left; x -= 2) {
        const y = box.top + box.height / 2
        if (document.elementFromPoint(x, y)?.closest('.focus-card.more')) return { x, y }
      }
      return null
    })
    await window.mouse.click(shows!.x, shows!.y)
    const review = window.getByRole('dialog', { name: '浏览结果' })
    await expect(review).toBeVisible()
    await expect(pageOf(window)).toHaveCount(0)
    await expect(panelOf(window)).toHaveCount(0)
    await window.getByRole('button', { name: /^回到编辑/ }).click()
    await expect(review).toHaveCount(0)
    await expect(window.locator('.focus-scene.open')).toHaveCount(1)
    await expect(pageOf(window)).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a picture open in its depth page runs from the page action and shows the run on itself', async () => {
  const app = await launch(undefined, SLOW)
  try {
    const window = await app.firstWindow()
    await focused(window, 1)
    await panelOf(window).locator('[data-edit-action]').click()
    await expect(mainOf(window).locator('.card2d-progress')).toBeVisible()
    // One named stop belongs in the persistent page panel.
    await expect(panelOf(window).getByRole('button', { name: '停止' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('while a new run previews over a picture in its depth page, its panel action becomes stop', async () => {
  const app = await launch(undefined, SLOW)
  try {
    const window = await app.firstWindow()
    await focused(window, 1)
    await panelOf(window).locator('[data-edit-action]').click()
    await expect(mainOf(window).locator('.card2d-preview')).toBeVisible(WHOLE_RUN)
    await expect(panelOf(window).getByRole('button', { name: '停止' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('an older result chosen in a focus view, the deepest drawn, stands in front of the picture in the room', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Nine results: eight older ones drawn behind the picture, the eighth of them chosen.
    await focused(window, 9)
    await window.keyboard.press('8')
    const chosen = window.locator('.focus-card.result.chosen')
    await expect(chosen).toHaveAttribute('aria-label', '第 1 张')
    await stillCamera(window)
    const box = (await chosen.boundingBox())!
    const inspector = (await panelOf(window).boundingBox())!
    expect({ top: box.y >= 0, left: box.x >= 0, clearOfInspector: box.x + box.width <= inspector.x }).toEqual({
      top: true,
      left: true,
      clearOfInspector: true,
    })
    // What is under the chosen card's middle is the chosen card, not the picture in front of it.
    const under = await window.evaluate(
      ([x, y]) =>
        document
          .elementFromPoint(x ?? 0, y ?? 0)
          ?.closest('.focus-card')
          ?.classList.contains('chosen') ?? false,
      [box.x + box.width / 2, box.y + box.height / 2],
    )
    expect(under).toBe(true)
  } finally {
    await app.close()
  }
})

test('with an input chosen in a focus view, a click on the picture makes the picture current', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.15, 0.4], '参考')
    await makePicture(window, [0.55, 0.4], '成图')
    const target = node(window, '成图')
    await node(window, '参考').hover()
    await node(window, '参考').locator('.card2d-out').hover()
    await window.mouse.down()
    await aimInput(window, target, 'reference')
    await window.mouse.up()
    await target.click()
    await window.keyboard.press('Enter')
    await atRest(window)
    await window.keyboard.press('1')
    await expect(window.locator('.focus-card.input.chosen')).toHaveCount(1)
    await mainOf(window).click()
    await expect(mainOf(window)).toHaveClass(/\bchosen\b/)
    await expect(window.locator('.focus-card.input.chosen')).toHaveCount(0)
    await expect(panelOf(window)).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('the 原图 state in a square-cropped picture page still shows the original landscape image', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // With motion reduced the view is flat, so the card chosen does not come forward and its box compares exactly.
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await editedWith(window, ['裁剪'])
    const states = pageOf(window).getByRole('list', { name: '编辑步骤' })
    await expect(states).toContainText('1:1')
    /** Width over height of the big picture's card and of the file it shows, once that has loaded. */
    const shapes = () =>
      window.locator('.canvas.editing .pile .card').evaluate((main) => {
        const { width, height } = main.getBoundingClientRect()
        const file = main.querySelector<HTMLImageElement>('img')
        return file?.complete ? [width / height, file.naturalWidth / file.naturalHeight].map((n) => n.toFixed(2)) : []
      })
    await expect.poll(shapes).toEqual(['1.00', '1.00'])
    await states.getByRole('button', { name: '原图', exact: true }).click()
    await expect.poll(shapes).toEqual(['1.33', '1.33'])
    // 原图 is still a state of this picture: the panel keeps its page context.
    await expect(panelOf(window)).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('a focus view left with a card chosen opens again on the picture', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await focused(window, 2)
    await window.keyboard.press('1')
    await expect(window.locator('.focus-card.result.chosen')).toHaveCount(1)
    // The way back at the top left leaves at once; Escape would put the card down first.
    await pageOf(window).getByRole('button', { name: '回到画布', exact: true }).click()
    await expect(window.locator('.focus-scene.open')).toHaveCount(0)
    await window.keyboard.press('Enter')
    await expect(mainOf(window)).toHaveClass(/\bchosen\b/)
  } finally {
    await app.close()
  }
})

/** A new video 海浪, open in its focus view; whether its clip plays there now. */
async function focusedVideo(window: Page) {
  await draftAt(window, [0.4, 0.3])
  const draft = window.locator('.draft-card')
  await draft.locator('[data-tip="更多设置"]').click()
  await window.getByRole('menuitemradio', { name: '视频' }).click()
  await draft.locator('.card2d-field').click()
  await window.keyboard.type('海浪')
  await makeAt(window, '¥1.00')
  await expect(window.locator('.node', { has: window.locator('video[aria-label="海浪"]') })).toBeVisible()
  await window.keyboard.press('Enter')
  await expect(mainOf(window).locator('video')).toHaveCount(1)
  return () =>
    mainOf(window)
      .locator('video')
      .evaluate((v: HTMLVideoElement) => !v.paused)
}

test('a video open in its focus view plays, with its scrubber', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const playing = await focusedVideo(window)
    await expect(mainOf(window).getByRole('slider', { name: '播放位置' })).toBeVisible()
    await expect.poll(playing).toBe(true)
  } finally {
    await app.close()
  }
})

test('a video open in its focus view pauses and plays again from its own button', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const playing = await focusedVideo(window)
    await expect.poll(playing).toBe(true)
    await mainOf(window).getByRole('button', { name: '暂停' }).click()
    await expect.poll(playing).toBe(false)
    await mainOf(window).getByRole('button', { name: '播放' }).click()
    await expect.poll(playing).toBe(true)
  } finally {
    await app.close()
  }
})

/** Picture 海边, edited on its own with steps of kinds `kinds` added in that order, the last chosen. */
async function editedWith(window: Page, kinds: string[]) {
  await makePicture(window, [0.4, 0.3], '海边')
  const picture = node(window, '海边')
  await expect(picture.locator('.card2d-state')).toHaveCount(0)
  await picture.locator('.card2d-title > svg').dblclick()
  await expect(pageOf(window)).toBeVisible()
  for (const tool of kinds) {
    await railOf(window).getByRole('button', { name: tool, exact: true }).click()
    // 裁剪 is immediate, so it becomes the prior state before the next tool is chosen. Other tools remain drafts until
    // their named action is pressed.
    if (tool === '裁剪') {
      await panelOf(window).getByRole('radio', { name: '1:1' }).click()
      await expect(pageOf(window).locator('.state-card.on .state-name')).toHaveText('裁剪 1:1')
      await panelOf(window).getByRole('button', { name: '完成', exact: true }).click()
    }
  }
}

test('an empty instruction after a crop disables the action and names the missing words', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await editedWith(window, ['裁剪', '指令编辑'])
    const runTo = panelOf(window).locator('[data-edit-action]')
    await expect(runTo).toBeDisabled()
    // What it costs follows, once that is known.
    await expect(runTo).toHaveAccessibleDescription(/^写下要改什么/)
  } finally {
    await app.close()
  }
})

test('an instruction typed into 指令编辑 runs from its one page action without Tab', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await editedWith(window, ['指令编辑'])
    const panel = panelOf(window)
    await panel.getByPlaceholder('例如：把天空换成黄昏').fill('把天空换成黄昏')
    const runTo = panel.locator('[data-edit-action]')
    await runTo.click()
    await expect(pageOf(window).getByRole('list', { name: '编辑步骤' })).toContainText('把天空换成黄昏', TWO_RUNS)
  } finally {
    await app.close()
  }
})

test('in a 1024×640 window the chosen tool’s primary action stays inside the edit panel while its settings scroll', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(640)
    await editedWith(window, ['扩图'])
    const panel = panelOf(window)
    const action = panel.locator('footer [data-edit-action]')
    await expect(action).toBeVisible()
    const [outer, inner] = [(await panel.boundingBox())!, (await action.boundingBox())!]
    expect(inner.y >= outer.y && inner.y + inner.height <= outer.y + outer.height).toBe(true)
  } finally {
    await app.close()
  }
})

test('in a 1024×640 window the panel folds without losing the selected state, whose row remains centred and uncut', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(640)
    await editedWith(window, ['放大', '裁剪', '抠图', '扩图'])
    // With the panel open, the draft still leaves room for both the original and the crop it is based on.
    await expect(panelOf(window).getByText('基于 01 · 裁剪 1:1')).toBeVisible()
    const cards = pageOf(window).getByRole('list', { name: '编辑步骤' })
    expect(await cards.evaluate((row) => row.scrollWidth > row.clientWidth)).toBe(false)
    // The fold is the panel's only way out in the editor: no × beside it doing the same.
    await expect(panelOf(window).getByRole('button', { name: '关闭' })).toHaveCount(0)
    await panelOf(window)
      .getByRole('button', { name: /^收起编辑面板/ })
      .click()
    await expect(pageOf(window).locator('.side-panel')).toHaveCount(0)
    await expect(panelOf(window).locator('[data-edit-action]')).toHaveText('扩图')
    const row = pageOf(window).locator('.states')
    await expect(row.locator('.state-card.on .state-name')).toHaveText('裁剪 1:1')
    // Off the middle of the window, which is 1024 wide; it glides there as the room the inspector kept goes.
    const off = async () => {
      const box = await row.boundingBox()
      return box ? Math.abs(box.x + box.width / 2 - 512) : Infinity
    }
    await expect.poll(off).toBeLessThanOrEqual(2)
    expect(await cards.evaluate((row) => row.scrollWidth > row.clientWidth)).toBe(false)
  } finally {
    await app.close()
  }
})

test('a chosen crop’s settings stay in the panel beside the state row and leave the image unobscured', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await editedWith(window, ['裁剪'])
    const panel = panelOf(window)
    await panel.getByRole('button', { name: '修改', exact: true }).click()
    await expect(panel.getByText('比例', { exact: true })).toBeVisible()
    const [inspector, row, height] = [
      (await panel.boundingBox())!,
      (await pageOf(window).locator('.states').boundingBox())!,
      await window.evaluate(() => innerHeight),
    ]
    expect({ foot: Math.round(height - inspector.y - inspector.height), beside: inspector.x >= row.x + row.width }).toEqual({
      foot: 0,
      beside: true,
    })
  } finally {
    await app.close()
  }
})

type Steps = { nodes: Record<string, { params: { steps?: { settings: { factor?: number } }[] } }> }

test('a state’s settings in the edit panel are saved on the picture', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await editedWith(window, ['放大'])
    const panel = panelOf(window)
    await expect(panel.locator('h2')).toHaveText('放大')
    const triple = panel.getByRole('radio', { name: '3×' })
    await triple.click()
    await expect(triple).toHaveAttribute('aria-checked', 'true')
    await panel.locator('[data-edit-action]').click()
    const factors = await window.evaluate(async () => {
      const res = await fetch('/rpc/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[]' })
      const { document } = (await res.json()) as { document: Steps }
      return Object.values(document.nodes).flatMap((n) => (n.params.steps ?? []).map((s) => s.settings.factor))
    })
    expect(factors).toEqual([3])
  } finally {
    await app.close()
  }
})

test('in a 1024×640 window a failed 抠图 stays in the edit panel, whose action remains whole and clears when its 背景 changes', async () => {
  const app = await launch(newHome(), { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/engines', import.meta.url)) })
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(640)
    await openSample(window)
    await window.locator('.import-notice').getByRole('button', { name: '关闭' }).click()
    await stillCamera(window)
    await node(window, '白瓷花瓶').locator('.card2d-media').click()
    await window.keyboard.press('e')
    await railOf(window).getByRole('button', { name: '抠图', exact: true }).click()
    const panel = panelOf(window)
    // The demo engine cuts out any picture; the fixture's model runs out of memory over it.
    await panel.locator('[data-tip^="模型：自动"]').click()
    await window.getByRole('menuitemradio', { name: '精细抠图' }).click()
    await panel.locator('[data-edit-action]').click()
    const why = '显存不足：需要 6 GB，可用 4 GB'
    await expect(panel).toContainText(why)
    const box = async (locator: Locator) => (await locator.boundingBox())!
    const [panelBox, action] = await Promise.all([box(panel), box(panel.locator('[data-edit-action]'))])
    expect(action.x >= panelBox.x && action.x + action.width <= panelBox.x + panelBox.width).toBe(true)
    await panel.getByRole('radio', { name: '白色' }).click()
    await expect(panel.getByText(why)).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a failed 补帧 keeps its reason in the page panel while the clip controls remain reachable', async () => {
  const home = newHome()
  const app = await launch(home)
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(640)
    await draftAt(window, [0.4, 0.3])
    const draft = window.locator('.draft-card')
    await draft.locator('[data-tip="更多设置"]').click()
    await window.getByRole('menuitemradio', { name: '视频' }).click()
    await draft.locator('.card2d-field').click()
    await window.keyboard.type('海浪')
    await makeAt(window, '¥1.00')
    const video = window.locator('.node video[aria-label="海浪"]')
    await expect(video).toHaveAttribute('src', /^assets\//)
    // The demo engine reads only the clips it made, so the clip's file, overwritten, fails its 补帧.
    const asset = (await video.getAttribute('src'))?.split('/').pop() ?? ''
    const file = readdirSync(home, { recursive: true, encoding: 'utf8' }).find((f) => f.endsWith(asset))
    if (!asset || !file) throw new Error(`no asset ${asset} in the app's home`)
    writeFileSync(join(home, file), 'not a video')
    await window.keyboard.press('Escape')
    // The only card.
    await window.locator('.node').click()
    await window.keyboard.press('e')
    await railOf(window).getByRole('button', { name: '更多', exact: true }).click()
    await window.getByRole('menuitem', { name: '补帧', exact: true }).click()
    await panelOf(window).locator('[data-edit-action]').click()
    const why = '演示引擎只能读取它自己生成的视频'
    await expect(panelOf(window)).toContainText(why)
    await pageOf(window).getByRole('button', { name: '3D 视图' }).click()
    await atRest(window)
    const main = mainOf(window)
    const box = async (locator: Locator) => (await locator.boundingBox())!
    const clip = await Promise.all(
      [main.locator('.focus-play'), main.locator('.clip-length'), main.getByRole('slider', { name: '播放位置' })].map(box),
    )
    expect(clip.every((control) => control.width > 0 && control.height > 0)).toBe(true)
    await main.getByRole('button', { name: '暂停' }).click()
    await expect.poll(() => main.locator('video').evaluate((v: HTMLVideoElement) => v.paused)).toBe(true)
  } finally {
    await app.close()
  }
})
