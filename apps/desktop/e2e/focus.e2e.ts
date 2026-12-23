import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Locator, type Page } from '@playwright/test'
import { aimInput, draftAt, launch, makePicture, newHome, node, stillCamera, test, TWO_RUNS } from './app'

/** The panel of the selection's settings along the right edge. */
const inspectorOf = (window: Page) => window.getByRole('complementary', { name: '参数面板' })
/** The picture looked into, in the open focus view. */
const mainOf = (window: Page) => window.locator('.focus-scene.open .focus-card.main')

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
      // Turned or leaning, it would not fill the box around it: just inside that box's corners there would be no picture.
      const corners = await mainOf(window).evaluate((main) => {
        const { left, top, right, bottom } = main.getBoundingClientRect()
        const [x1, y1, x2, y2] = [left + 8, top + 8, right - 8, bottom - 8]
        return [
          document.elementFromPoint(x1, y1),
          document.elementFromPoint(x2, y1),
          document.elementFromPoint(x1, y2),
          document.elementFromPoint(x2, y2),
        ].map((at) => main.contains(at))
      })
      expect(corners).toEqual([true, true, true, true])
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
    // In words, in the project's place, not an icon beside its name.
    const back = window.getByRole('button', { name: /回到画布/ })
    await expect(back).toHaveText(/回到画布/)
    await expect(window.locator('.project-name')).toHaveCount(0)
    await back.click()
    await expect(window.locator('.focus-scene.open')).toHaveCount(0)
    // Back on the canvas, the project's name is where the way back stood.
    await expect(window.locator('.project-name')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('the rail in focus offers nothing that would act on the canvas hidden behind it: no ⋯ with 整理画布, 导入参数… or 导出喜欢的图片', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await focused(window, 1)
    await expect(window.getByRole('navigation', { name: '工具' }).getByRole('button', { name: '更多' })).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a picture edited from its focus view names the way back, which the top left keeps too, and both go to the focus view', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await focused(window, 1)
    await window.keyboard.press('e')
    await expect(window.getByRole('list', { name: '编辑步骤' })).toBeVisible()
    await expect(window.locator('.timeline').getByRole('button', { name: '回到聚焦 Esc' })).toBeVisible()
    // In the top left, in words where the project's name stood on the canvas.
    await expect(window.locator('.project-name')).toHaveCount(0)
    await window
      .getByRole('button', { name: /^回到聚焦/ })
      .first()
      .click()
    await expect(window.getByRole('list', { name: '编辑步骤' })).toHaveCount(0)
    await expect(window.locator('.focus-scene.open')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('review opened from the focus view’s 还有 N 张 hides the view’s bar and goes back to the focus view', async () => {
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
    for (const older of ['7', '11']) {
      await window.keyboard.press('Control+Enter')
      await expect(window.locator('.focus-groups button', { hasText: '历史' })).toHaveText(new RegExp(`历史${older}$`), TWO_RUNS)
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
    await expect(window.getByRole('navigation', { name: '聚焦分组' })).toHaveCount(0)
    await expect(inspectorOf(window)).toHaveCount(0)
    await window.getByRole('button', { name: /^回到聚焦/ }).click()
    await expect(review).toHaveCount(0)
    await expect(window.locator('.focus-scene.open')).toHaveCount(1)
    await expect(window.getByRole('navigation', { name: '聚焦分组' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a picture open in its focus view runs from its own button and shows the run on itself', async () => {
  const app = await launch(undefined, SLOW)
  try {
    const window = await app.firstWindow()
    await focused(window, 1)
    await mainOf(window)
      .getByRole('button', { name: /^再生成/ })
      .click()
    await expect(mainOf(window).locator('.card2d-state')).toBeVisible()
    await expect(mainOf(window).locator('.card2d-progress')).toBeVisible()
    // The view has room for the stop's word, which a bare stop sign leaves to its tip.
    await expect(mainOf(window).locator('.focus-run button')).toHaveText('停止生成')
    // One run button for the picture: the inspector's foot has none.
    await expect(inspectorOf(window).locator('.inspector-foot button.card2d-run')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('while a new run previews over a picture in its focus view, the picture’s tab shows that run’s seed', async () => {
  const app = await launch(undefined, SLOW)
  try {
    const window = await app.firstWindow()
    await focused(window, 1)
    const tab = mainOf(window).locator('.focus-tab')
    await expect(tab).toContainText(/种子 \d+/)
    await mainOf(window)
      .getByRole('button', { name: /^再生成/ })
      .click()
    await expect(mainOf(window).locator('.card2d-preview')).toBeVisible(WHOLE_RUN)
    // A new picture draws a new seed for each run, known only once it is made.
    await expect(tab).toContainText('种子 随机')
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
    await window.keyboard.press('2')
    for (let i = 1; i < 8; i++) await window.keyboard.press('ArrowRight')
    const chosen = window.locator('.focus-card.result.chosen')
    await expect(chosen).toHaveAttribute('aria-label', '第 1 张')
    await stillCamera(window)
    const box = (await chosen.boundingBox())!
    const inspector = (await inspectorOf(window).boundingBox())!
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
    await expect(inspectorOf(window).getByRole('button', { name: '提示词', exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a click on 原图 in the focus view of a picture cropped square shows it large in the shape it was made in, and the 原图 card stays where it was', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // With motion reduced the view is flat, so the card chosen does not come forward and its box compares exactly.
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await editedWith(window, ['裁剪与调整'])
    await window.getByRole('radio', { name: '1:1' }).click()
    await window.getByRole('button', { name: '运行 1 个步骤' }).click()
    await expect(window.locator('.step-panel .bar-status')).toHaveText('已是最新')
    await window.keyboard.press('Escape')
    await expect(window.getByRole('list', { name: '编辑步骤' })).toHaveCount(0)
    await node(window, '海边').click()
    await window.keyboard.press('Enter')
    await atRest(window)
    /** Width over height of the big picture's card and of the file it shows, once that has loaded. */
    const shapes = () =>
      mainOf(window).evaluate((main) => {
        const { width, height } = main.getBoundingClientRect()
        const file = main.querySelector<HTMLImageElement>('.card2d-media > img')
        return file?.complete ? [width / height, file.naturalWidth / file.naturalHeight].map((n) => n.toFixed(2)) : []
      })
    await expect.poll(shapes).toEqual(['1.00', '1.00'])
    const original = window.locator('.focus-scene.open').getByRole('button', { name: '原图' })
    const before = await original.boundingBox()
    await original.click()
    await expect(original).toHaveClass(/\bchosen\b/)
    await expect
      .poll(async () => {
        const [card, file] = await shapes()
        return { itsOwn: card === file, landscape: Number(file) > 1 }
      })
      .toEqual({ itsOwn: true, landscape: true })
    expect(await original.boundingBox()).toEqual(before)
    // 原图 is the picture itself: the inspector keeps its settings.
    await expect(inspectorOf(window).getByRole('button', { name: '提示词', exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a focus view left with a card chosen opens again on the picture', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await focused(window, 2)
    await window.keyboard.press('2')
    await expect(window.locator('.focus-card.result.chosen')).toHaveCount(1)
    await window.keyboard.press('Escape')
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
  await window.keyboard.press('Enter')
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
  for (const name of kinds) {
    await window.locator('.timeline .chip').click()
    await window.getByRole('menuitemradio', { name }).click()
  }
}

test('运行到这一步 on an unset 指令编辑 after a crop is greyed, saying what to set, though the crop alone could run', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await editedWith(window, ['裁剪与调整', '指令编辑'])
    const runTo = inspectorOf(window).getByRole('button', { name: '运行到这一步' })
    await expect(runTo).toHaveAttribute('aria-disabled', 'true')
    await expect(runTo).toHaveAttribute('data-tip', /^待设置：/)
  } finally {
    await app.close()
  }
})

test('an instruction typed into 指令编辑 runs from the one click on 运行到这一步 that leaves its field, without Tab', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await editedWith(window, ['指令编辑'])
    const panel = inspectorOf(window)
    await panel.getByPlaceholder('例如：把天空换成黄昏').fill('把天空换成黄昏')
    // Still greyed, as the instruction is only in its field: a person's click lands on it as it is, without waiting.
    const runTo = panel.getByRole('button', { name: '运行到这一步' })
    await expect(runTo).toHaveAttribute('aria-disabled', 'true')
    const box = (await runTo.boundingBox())!
    await window.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect(panel.locator('.bar-status')).toHaveText('已是最新')
  } finally {
    await app.close()
  }
})

test('in a 1024×640 window the chosen step’s status and 运行到这一步 stay inside the inspector, whose settings scroll', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(640)
    await editedWith(window, ['扩图'])
    const panel = inspectorOf(window)
    const foot = panel.locator('.step-foot')
    await expect(foot.getByRole('button', { name: '运行到这一步' })).toBeVisible()
    const [outer, inner] = [(await panel.boundingBox())!, (await foot.boundingBox())!]
    expect(inner.y >= outer.y && inner.y + inner.height <= outer.y + outer.height).toBe(true)
  } finally {
    await app.close()
  }
})

test('in a 1024×640 window the panel, folded by its one fold control, leaves the step chosen, and the timeline centred with every step in view', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(640)
    await editedWith(window, ['放大', '裁剪与调整', '抠图', '扩图'])
    // The fold is the panel's only way out in the editor: no × beside it doing the same.
    await expect(inspectorOf(window).locator('.inspector-head').getByRole('button')).toHaveCount(1)
    await inspectorOf(window)
      .getByRole('button', { name: /^收起参数面板/ })
      .click()
    await expect(inspectorOf(window)).toHaveCount(0)
    const timeline = window.locator('.timeline')
    await expect(timeline.locator('.step-card.on .step-name')).toHaveText('扩图')
    // Off the middle of the window, which is 1024 wide; it glides there as the room the inspector kept goes.
    const off = async () => {
      const box = await timeline.boundingBox()
      return box ? Math.abs(box.x + box.width / 2 - 512) : Infinity
    }
    await expect.poll(off).toBeLessThanOrEqual(2)
    expect(await window.locator('.timeline-steps').evaluate((row) => row.scrollWidth > row.clientWidth)).toBe(false)
  } finally {
    await app.close()
  }
})

test('a chosen crop’s settings in the inspector reach down beside the timeline to the window’s foot, its 输出 in view', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await editedWith(window, ['裁剪与调整'])
    const panel = inspectorOf(window)
    await expect(panel.locator('.step-facts')).toContainText('输出')
    const [inspector, timeline, height] = [
      (await panel.boundingBox())!,
      (await window.locator('.timeline').boundingBox())!,
      await window.evaluate(() => innerHeight),
    ]
    // 16 px off the window's foot (canvas2d.css `.inspector`), and beside the timeline, which keeps clear of it.
    expect({ foot: Math.round(height - inspector.y - inspector.height), beside: timeline.x + timeline.width <= inspector.x }).toEqual({
      foot: 16,
      beside: true,
    })
  } finally {
    await app.close()
  }
})

type Steps = { nodes: Record<string, { params: { steps?: { settings: { factor?: number } }[] } }> }

test('a step card chosen in a focus view has the step’s settings in the inspector, and a setting changed there is the picture’s', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await editedWith(window, ['放大'])
    await window.keyboard.press('Escape')
    await expect(window.getByRole('list', { name: '编辑步骤' })).toHaveCount(0)
    await node(window, '海边').click()
    await window.keyboard.press('Enter')
    await atRest(window)
    await window.keyboard.press('3')
    await expect(window.locator('.focus-card.step.chosen')).toHaveCount(1)
    const panel = inspectorOf(window)
    await expect(panel.locator('.inspector-name')).toHaveText('放大')
    const triple = panel.getByRole('radio', { name: '3×' })
    await triple.click()
    await expect(triple).toHaveAttribute('aria-checked', 'true')
    await window.keyboard.press('Escape')
    await expect(window.locator('.focus-scene.open')).toHaveCount(0)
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

type Box = { x: number; y: number; width: number; height: number }
const apart = (a: Box, b: Box) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y

test('in a 1024×640 window a failed 抠图’s reason in focus lies over the picture’s foot as wide as it, keeps its 重试 whole, and goes once its 背景 changes', async () => {
  const app = await launch(newHome(), { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/engines', import.meta.url)) })
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(640)
    // With motion reduced the camera cuts to the view, laid out flat, so each box is measured where the layout puts it.
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await window.getByRole('region', { name: '从这里开始' }).getByRole('button', { name: '打开示例项目' }).click()
    await window.locator('.import-notice').getByRole('button', { name: '关闭' }).click()
    await stillCamera(window)
    await node(window, '白瓷花瓶').locator('.card2d-media').click()
    await window.keyboard.press('e')
    await window.locator('.timeline .chip').click()
    await window.getByRole('menuitemradio', { name: '抠图' }).click()
    // The demo engine cuts out any picture; the fixture's model runs out of memory over it.
    await window.locator('[data-tip^="模型：自动"]').click()
    await window.getByRole('menuitemradio', { name: '精细抠图' }).click()
    await window.getByRole('button', { name: '运行 1 个步骤' }).click()
    await expect(window.locator('.step-panel')).toContainText('显存不足：需要 6 GB，可用 4 GB')
    await window.keyboard.press('Escape')
    await expect(window.getByRole('list', { name: '编辑步骤' })).toHaveCount(0)
    await window.keyboard.press('Enter')
    await atRest(window)
    const scene = window.locator('.focus-scene.open')
    const reason = scene.locator('.focus-reason')
    // The step's name leads here, so the reason keeps one colon.
    await expect(reason).toContainText('「抠图」：显存不足，需要 6 GB，可用 4 GB')
    const box = async (locator: Locator) => (await locator.boundingBox())!
    const [strip, run, picture] = await Promise.all([
      box(reason),
      box(scene.locator('.focus-run .card2d-run')),
      box(scene.locator('.focus-card.main .card2d-media')),
    ])
    const cards = await Promise.all((await scene.locator('.focus-card:is(.base, .step)').all()).map(box))
    // The picture as made, the sample's 局部重绘 and the 抠图.
    expect(cards).toHaveLength(3)
    // Over the picture's foot and nearly as wide, so the failure takes no room under the picture that the button does
    // not, and its words have the picture's width: on two lines at most.
    const within = strip.x >= picture.x - 1 && strip.x + strip.width <= picture.x + picture.width + 1
    expect({ within, low: strip.y + strip.height <= picture.y + picture.height + 1, wide: strip.width >= 0.8 * picture.width }).toEqual({
      within: true,
      low: true,
      wide: true,
    })
    const lines = await reason
      .locator('.focus-reason-text')
      .evaluate((e) => Math.round(e.clientHeight / parseFloat(getComputedStyle(e).lineHeight)))
    expect(lines).toBeLessThanOrEqual(2)
    expect(apart(strip, run)).toBe(true)
    expect(cards.filter((card) => !apart(card, strip) || !apart(card, run))).toEqual([])
    // The whole row reaches neither the inputs at its left nor the steps below.
    const row = await box(scene.locator('.focus-run'))
    const inputs = await Promise.all((await scene.locator('.focus-card.input, .focus-card.text').all()).map(box))
    expect([...inputs, ...cards].filter((card) => !apart(card, row))).toEqual([])
    // Under that narrow picture the words give way, the steps' own 重试 never.
    const retry = await box(reason.getByRole('button', { name: '重试' }))
    expect(retry.x >= strip.x - 1 && retry.x + retry.width <= strip.x + strip.width + 1).toBe(true)
    // The step card chosen puts the step's settings in the inspector.
    await scene.getByRole('button', { name: '抠图' }).click()
    await inspectorOf(window).getByRole('radio', { name: '白色' }).click()
    await expect(reason).toHaveCount(0)
    await window.keyboard.press('Escape')
    await expect(scene).toHaveCount(0)
    const inspector = inspectorOf(window)
    await expect(inspector.locator('.inspector-name')).toHaveText('白瓷花瓶')
    await expect(inspector.getByText('失败')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a failed 补帧’s reason in focus lies above the clip’s play button, length and scrubber', async () => {
  const home = newHome()
  const app = await launch(home)
  try {
    const window = await app.firstWindow()
    // With motion reduced the camera cuts to the view, laid out flat, so each box is measured where the layout puts it.
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await draftAt(window, [0.4, 0.3])
    const draft = window.locator('.draft-card')
    await draft.locator('[data-tip="更多设置"]').click()
    await window.getByRole('menuitemradio', { name: '视频' }).click()
    await draft.locator('.card2d-field').click()
    await window.keyboard.type('海浪')
    await window.keyboard.press('Enter')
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
    await window.locator('.timeline .chip').click()
    await window.getByRole('menuitemradio', { name: '补帧' }).click()
    await window.getByRole('button', { name: '运行 1 个步骤' }).click()
    const why = '演示引擎只能读取它自己生成的视频'
    await expect(window.locator('.step-panel')).toContainText(why)
    await window.keyboard.press('Escape')
    await expect(window.getByRole('list', { name: '编辑步骤' })).toHaveCount(0)
    await window.keyboard.press('Enter')
    await atRest(window)
    const main = mainOf(window)
    await expect(main.locator('.focus-reason')).toContainText(why)
    const box = async (locator: Locator) => (await locator.boundingBox())!
    const reason = await box(main.locator('.focus-reason'))
    const clip = await Promise.all(
      [main.locator('.focus-play'), main.locator('.clip-length'), main.getByRole('slider', { name: '播放位置' })].map(box),
    )
    expect(clip.filter((control) => !apart(control, reason))).toEqual([])
  } finally {
    await app.close()
  }
})
