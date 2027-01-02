import { expect, type Locator, type Page } from '@playwright/test'
import { answered, answerWith, launch, makeAt, newHome, openCard, openCurrentProject, splitLines, startOf, test } from './app'

async function allOnCanvas(board: Locator) {
  await board.getByRole('button', { name: '更多', exact: true }).click()
  await board.getByRole('button', { name: '在画布中查看', exact: true }).click()
}

test('a scene script becomes editable text shots, whose pictures made in 分镜 stand in one frame that one undo removes', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    const start = startOf(window)
    await start.getByRole('button', { name: '写剧本', exact: true }).click()

    const editor = window.getByRole('main', { name: '剧本' })
    await editor.getByLabel('场景名称').fill('潮声')
    await editor
      .getByLabel('剧本', { exact: true })
      .fill('人物：阿遥\n场景：海岛码头，黄昏\n阿遥提着录音机跑向灯塔。\n阿遥停下，听见远处的船笛。')
    await splitLines(window)

    const board = window.getByRole('main', { name: '分镜' })
    const shots = board.getByLabel('分镜列表').getByRole('article')
    await expect(shots).toHaveCount(2)
    await expect(shots.getByText('缺参考图', { exact: true })).toHaveCount(2)
    await expect(shots.first()).toHaveClass(/\bselected\b/)
    await shots.first().getByRole('button', { name: '镜头 1', exact: true }).dblclick()
    const detail = board.getByRole('article', { name: '单镜' })
    for (const [name, value] of Object.entries({ 角色: '阿遥', 场景: '海岛码头，黄昏' })) {
      await detail.getByRole('button', { name, exact: true }).click()
      await expect(window.getByRole('textbox', { name, exact: true })).toHaveValue(value)
      await window.keyboard.press('Escape')
    }
    await detail.getByLabel('画面', { exact: true }).fill('阿遥沿海堤跑向灯塔。')
    await board.getByRole('button', { name: '总览', exact: true }).click()

    await expect(board.getByText('还有 2 镜没有画面')).toBeVisible()
    await board.getByRole('button', { name: '生成缺少的画面', exact: true }).click()
    await expect(shots.locator('img')).toHaveCount(2)
    await expect(board.getByText('镜没有画面')).toHaveCount(0)
    await allOnCanvas(board)
    await expect(board).toHaveCount(0)
    await expect(editor).toHaveCount(0)
    await expect(window.locator('.frame')).toHaveCount(1)
    const pictures = window.locator('.node.card2d:not(.text)')
    await expect(pictures).toHaveCount(2)
    // The script and the notes stay in the project.
    await expect(window.locator('.node.card2d.text')).toHaveCount(0)
    await pictures.first().click()
    await openCard(pictures.first())
    await expect(pictures.first().locator('.prompt-field .card2d-field')).toHaveValue('阿遥沿海堤跑向灯塔，海岛码头，黄昏')
    await expect(pictures.first().getByRole('button', { name: '在分镜中查看镜头 1' })).toBeVisible()
    await expect(pictures.first().locator('.card2d-name')).toHaveText('阿遥沿海堤跑向灯塔')

    // Out of the prompt, where Ctrl+Z takes back what was typed.
    await window.keyboard.press('Escape')
    await window.keyboard.press('Control+z')
    await expect(window.locator('.frame')).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(0)
    await expect(start).toBeVisible()
    await window.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '分镜', exact: true }).click()
    await expect(shots).toHaveCount(2)
    await expect(shots.first().locator('.shot-description')).toHaveText('阿遥沿海堤跑向灯塔。')
    await expect(board.getByRole('button', { name: '生成缺少的画面', exact: true })).toBeEnabled()
  } finally {
    await app.close()
  }
})

test('生成画面 makes the picture of a shot in its cell, which one 撤销 on the same page takes back with its card', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await startOf(window).getByRole('button', { name: '写剧本', exact: true }).click()
    const script = window.getByRole('main', { name: '剧本' })
    await script.getByLabel('剧本', { exact: true }).fill('阿遥提着录音机跑向灯塔。\n阿遥停下，听见远处的船笛。')
    await splitLines(window)

    const board = window.getByRole('main', { name: '分镜' })
    const second = board.getByLabel('分镜列表').getByRole('article').nth(1)
    await second.getByRole('button', { name: /^生成画面/ }).click()
    await expect(second.locator('img')).toHaveCount(1)
    await expect(board.getByText('还有 1 镜没有画面')).toBeVisible()

    // The menu of the page lies over the pictures below it.
    const more = board.getByRole('button', { name: '更多', exact: true })
    await more.click()
    const menu = board.locator('.board-view-wrap > .flyout')
    const covered = (box: Locator) =>
      box.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect()
        const at = [0.1, 0.3, 0.5, 0.7, 0.9]
        return at.flatMap((i) => at.filter((j) => !el.contains(document.elementFromPoint(x + width * i, y + height * j)))).length
      })
    await expect.poll(() => covered(menu)).toBe(0)
    await window.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)

    // Neither the wall's scroller nor the large picture may clip the actions of a shot.
    const ofShot = window.getByRole('menu')
    await second.getByRole('button', { name: '镜头 2 更多操作' }).click()
    await expect.poll(() => covered(ofShot)).toBe(0)
    await window.keyboard.press('Escape')
    await expect(ofShot).toHaveCount(0)
    await second.getByRole('button', { name: '镜头 2', exact: true }).press('Enter')
    await expect(board.getByRole('heading', { name: '镜头 2', exact: true })).toBeVisible()
    await more.click()
    await expect.poll(() => covered(menu)).toBe(0)
    await window.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await window.keyboard.press('Escape')
    await expect(second).toHaveClass(/\bselected\b/)

    await window.getByRole('button', { name: /^撤销/ }).first().click()
    await expect(second.locator('img')).toHaveCount(0)
    await expect(second.getByRole('button', { name: /^生成画面/ })).toBeEnabled()
    await window.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '画布', exact: true }).click()
    await expect(window.locator('.node, .frame')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

/** Waits until the project holds `words` as the `field` of its script or of a shot: the page saves by itself, in silence. */
const saved = (window: Page, field: 'script' | 'action', words: string) =>
  expect
    .poll(() =>
      window.evaluate(async () =>
        (await fetch('/rpc/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[]' })).text(),
      ),
    )
    .toContain(`"${field}":${JSON.stringify(words)}`)

/** Loads the project anew and opens its page `name`. */
async function reopen(window: Page, name: string) {
  const views = window.getByRole('navigation', { name: '视图' })
  await window.reload()
  await openCurrentProject(window)
  await views.getByRole('button', { name, exact: true }).click()
}

test('做分镜 on an empty canvas opens 分镜 with one empty shot, whose 画面 takes and keeps what is typed next', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await startOf(window).getByRole('button', { name: '做分镜', exact: true }).click()
    const board = window.getByRole('main', { name: '分镜' })
    const action = board.getByRole('textbox', { name: '画面', exact: true })
    await expect(action).toBeFocused()
    await window.keyboard.type('阿遥提着录音机跑向灯塔')
    await expect(action).toHaveValue('阿遥提着录音机跑向灯塔')
    await saved(window, 'action', '阿遥提着录音机跑向灯塔')
    await reopen(window, '分镜')
    const shots = board.getByLabel('分镜列表').getByRole('article')
    await expect(shots).toHaveCount(1)
    await expect(shots.locator('.shot-description')).toHaveText('阿遥提着录音机跑向灯塔')
  } finally {
    await app.close()
  }
})

test('undoing the first shot leaves the board empty until redo', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await startOf(page).getByRole('button', { name: '做分镜', exact: true }).click()
    const board = page.getByRole('main', { name: '分镜' })
    const shots = board.getByLabel('分镜列表').getByRole('article')
    await expect(board.getByRole('textbox', { name: '画面', exact: true })).toBeFocused()
    await board.getByRole('button', { name: '总览', exact: true }).click()
    await expect(shots).toHaveCount(1)
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await expect(board.getByText('还没有镜头', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '重做', exact: true }).click()
    await expect(shots).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('a new episode starts empty and cannot confirm the previous episode’s pending replacement', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await startOf(page).getByRole('button', { name: '做分镜', exact: true }).click()
    const board = page.getByRole('main', { name: '分镜' })
    await board.getByRole('textbox', { name: '画面', exact: true }).fill('海面')
    await saved(page, 'action', '海面')
    await board.getByRole('button', { name: '总览', exact: true }).click()
    await board.getByRole('button', { name: '更多', exact: true }).click()
    await board.getByRole('button', { name: '导入分镜', exact: true }).click()
    await board.getByRole('textbox', { name: '粘贴分镜表' }).fill('镜号\t画面\n1\t灯塔')
    await board.getByRole('button', { name: '确认导入' }).click()
    const confirm = page.getByRole('button', { name: '确认替换' })
    await expect(confirm).toBeVisible()
    await page.locator('button.header-project').click()
    await page.getByRole('button', { name: '新建剧集', exact: true }).click()
    await page.getByRole('button', { name: '创建', exact: true }).click()
    await expect(page.locator('.header-episode')).toHaveText('第 2 集')
    await expect(board.getByText('还没有镜头', { exact: true })).toBeVisible()
    await expect(confirm).toHaveCount(0)
    await page.locator('.header-episode').click()
    await page.getByRole('menuitemradio', { name: '第 1 集', exact: true }).click()
    await expect(board.locator('.shot-description')).toHaveText('海面')
    await expect(confirm).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('the 画面 of a single shot grows to show its words and scrolls long passages without losing them', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await startOf(window).getByRole('button', { name: '做分镜', exact: true }).click()
    const words = window.getByRole('main', { name: '分镜' }).getByLabel('画面', { exact: true })
    const hidden = () => words.evaluate((field) => field.scrollHeight - field.clientHeight)
    await words.fill('阿遥提着录音机跑向灯塔。'.repeat(9))
    await expect.poll(hidden).toBe(0)
    const long = '阿遥提着录音机跑向灯塔。'.repeat(60)
    await words.fill(long)
    await expect.poll(hidden).toBeGreaterThan(0)
    await saved(window, 'action', long)
  } finally {
    await app.close()
  }
})

test('写剧本 on an empty canvas opens 剧本, which takes what is typed next after the words already there', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const write = startOf(window).getByRole('button', { name: '写剧本', exact: true })
    const script = window.getByRole('main', { name: '剧本' }).getByRole('textbox', { name: '剧本', exact: true })
    await write.click()
    await expect(script).toBeFocused()
    await window.keyboard.type('海边灯塔')
    // A script puts nothing on the canvas by itself, which still begins with 写剧本.
    await window.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '画布', exact: true }).click()
    await write.click()
    await expect(script).toBeFocused()
    await window.keyboard.type('，夜')
    await expect(script).toHaveValue('海边灯塔，夜')
    await saved(window, 'script', '海边灯塔，夜')
    await reopen(window, '剧本')
    await expect(script).toHaveValue('海边灯塔，夜')
  } finally {
    await app.close()
  }
})

test('生成视频 quotes the selected duration in 单镜, keeps the film strip and uses the confirmed first frame for the new version', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 720))
    await startOf(window).getByRole('button', { name: '写剧本', exact: true }).click()
    const script = window.getByRole('main', { name: '剧本' })
    await script.getByLabel('剧本', { exact: true }).fill('阿遥停在码头。\n船笛响起。')
    await splitLines(window)
    const board = window.getByRole('main', { name: '分镜' })
    const shot = board.getByRole('article', { name: '单镜', exact: true })
    await board.getByRole('button', { name: '单镜', exact: true }).click()
    await shot.getByRole('button', { name: /^生成画面/ }).click()
    const picture = shot.getByRole('img', { name: '镜头 1', exact: true })
    await expect(picture).toBeVisible()
    const first = await picture.getAttribute('src')
    await board.getByLabel('时长', { exact: true }).fill('3s')
    const video = shot.getByRole('button', { name: /^生成视频.*¥1\.00/ })
    await video.press('Enter')
    const settings = shot.getByRole('region', { name: '视频参数' })
    const strip = board.getByRole('region', { name: '镜头胶片条' })
    const model = settings.getByRole('button', { name: '演示视频' })
    const option = window.getByRole('menuitemradio', { name: '演示视频', exact: true })
    const closeSettings = async () => {
      await window.keyboard.press('Escape')
      await expect(settings).toHaveCount(0)
      await expect(shot).toBeVisible()
      await expect(video).toBeFocused()
    }
    await expect(model).toBeVisible()
    await expect(settings.getByRole('button', { name: /确认生成.*¥1\.00/ })).toBeEnabled()
    await model.click()
    await expect(option).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(option).toHaveCount(0)
    await expect(model).toBeFocused()
    await closeSettings()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(800, 620))
    await video.click()
    await model.click()
    await option.click()
    await closeSettings()

    // Pointer picks can leave the keyboard on the body. The same Escape must not also return to the wall.
    const shorter = async () => {
      await settings.getByRole('button', { name: '4 秒', exact: true }).click()
      await window.getByRole('menuitemradio', { name: '2 秒', exact: true }).click()
    }
    await video.click()
    await shorter()
    await expect(settings.getByRole('button', { name: '2 秒', exact: true })).toBeVisible()
    await closeSettings()
    await video.click()
    await expect(model).toBeVisible()
    await strip.getByRole('button', { name: '切换到镜头 2' }).click()
    await expect(board.getByRole('heading', { name: '镜头 2', exact: true })).toBeVisible()
    await expect(settings).toHaveCount(0)
    await window.keyboard.press('Escape')
    await expect(board.getByLabel('分镜列表')).toBeVisible()
    await board.getByRole('button', { name: '镜头 1', exact: true }).dblclick()
    await video.click()
    await shorter()
    const confirm = settings.getByRole('button', { name: /确认生成.*¥0\.50/ })
    await expect(confirm).toBeEnabled()
    await expect(strip).toBeInViewport({ ratio: 1 })
    await expect(confirm).toBeInViewport({ ratio: 1 })
    await expect.poll(() => picture.evaluate((el) => el.getBoundingClientRect().height / innerHeight)).toBeGreaterThanOrEqual(0.5)
    await expect(shot.getByRole('button', { name: /^版本 / })).toHaveCount(1)
    await confirm.click()
    const versions = shot.getByRole('region', { name: '版本', exact: true })
    await expect(versions.getByRole('button', { name: '版本 2', exact: true, pressed: true })).toBeVisible()
    await expect(shot.locator('video')).toBeVisible()
    const made = await window.evaluate(async () => {
      const response = await fetch('/rpc/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[]' })
      type Result = { asset: string; made?: { recipe: { output: string; duration: number }; inputs: { role: string; asset: string }[] } }
      const { document } = (await response.json()) as { document: { nodes: Record<string, { params: { results?: Result[] } }> } }
      const results = Object.values(document.nodes).flatMap(({ params }) => params.results ?? [])
      const still = results.find((r) => r.made?.recipe.output === 'image')
      return results
        .filter((r) => r.made?.recipe.output === 'video')
        .map(({ made }) => ({
          duration: made?.recipe.duration,
          first: !!still && made?.inputs.some((i) => i.role === 'first' && i.asset === still.asset),
        }))
    })
    expect(made).toEqual([{ duration: 2, first: true }])
    await versions.getByRole('button', { name: '版本 1', exact: true }).click()
    await expect(picture).toHaveAttribute('src', first!)
    await strip.getByRole('button', { name: '切换到镜头 2' }).click()
    await strip.getByRole('button', { name: '切换到镜头 1' }).click()
    await versions.getByRole('button', { name: '版本 2', exact: true }).click()
    await expect(shot.locator('video')).toBeVisible()
  } finally {
    await app.close()
  }
})

test("a video fine-tuned on the canvas from a shot's picture is among that shot's versions", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await startOf(window).getByRole('button', { name: '写剧本', exact: true }).click()
    const script = window.getByRole('main', { name: '剧本' })
    await script.getByLabel('剧本', { exact: true }).fill('阿遥提着录音机跑向灯塔。\n阿遥停下，听见远处的船笛。')
    await splitLines(window)
    const board = window.getByRole('main', { name: '分镜' })
    await board
      .getByRole('button', { name: /^生成画面/ })
      .first()
      .click()
    await expect(board.getByLabel('分镜列表').locator('img')).toHaveCount(1)
    await board.getByRole('button', { name: '镜头 1', exact: true }).dblclick()
    // The explicit handoff carries the shot's choices into one editable draft, without ordering a video.
    await board.getByRole('button', { name: /^生成视频/ }).click()
    const settings = board.getByRole('region', { name: '视频参数' })
    await settings.getByRole('button', { name: '4 秒', exact: true }).click()
    await window.getByRole('menuitemradio', { name: '2 秒', exact: true }).click()
    await settings.getByRole('button', { name: '去画布细调', exact: true }).click()
    const draft = window.locator('.draft-card')
    await expect(draft.getByRole('button', { name: '演示视频', exact: true })).toBeVisible()
    await expect(draft.getByRole('button', { name: '2 秒', exact: true })).toBeVisible()
    await expect(draft.getByText('首帧', { exact: true })).toBeVisible()
    await expect(window.locator('.node.card2d:not(.text)')).toHaveCount(1)
    const field = draft.locator('.card2d-field')
    await expect(field).toHaveValue('阿遥提着录音机跑向灯塔')
    await field.fill('阿遥提着录音机跑向灯塔，他回头')
    await makeAt(window, '¥0.50')
    await expect(window.locator('.node video[aria-label="阿遥提着录音机跑向灯塔"]')).toBeVisible()

    // 分镜 opens at the shot of the video just made, the card selected.
    await window.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '分镜', exact: true }).click()
    await board.getByRole('button', { name: '单镜', exact: true }).click()
    const versions = board.getByRole('region', { name: '版本', exact: true })
    await expect(versions.getByRole('button', { name: /^版本 / })).toHaveCount(2)
    // The shot shows its video as soon as it has one, until somebody uses the picture again.
    await expect(versions.getByRole('button', { name: '版本 2', exact: true, pressed: true })).toBeVisible()
    await versions.getByRole('button', { name: '版本 1', exact: true }).click()
    await expect(versions.getByRole('button', { name: '版本 1', exact: true, pressed: true })).toBeVisible()
    const strip = board.getByRole('region', { name: '镜头胶片条' })
    await strip.getByRole('button', { name: '切换到镜头 2' }).click()
    await expect(board.getByRole('heading', { name: '镜头 2', exact: true })).toBeVisible()
    await strip.getByRole('button', { name: '切换到镜头 1' }).click()
    await expect(versions.getByRole('button', { name: '版本 1', exact: true, pressed: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a person a shot names is given a picture in 分镜, which the picture made for the shot is then made with', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await startOf(window).getByRole('button', { name: '写剧本', exact: true }).click()
    const script = window.getByRole('main', { name: '剧本' })
    await script.getByLabel('剧本', { exact: true }).fill('林夏站在码头。')
    await splitLines(window)
    const board = window.getByRole('main', { name: '分镜' })
    await expect(board.getByLabel('分镜列表').getByRole('article')).toHaveCount(1)

    await window.getByRole('button', { name: '设定与素材', exact: true }).click()
    const library = window.getByRole('complementary', { name: '素材与设定' })
    await library.getByRole('button', { name: '设定', exact: true }).click()
    await library.getByLabel('新设定名称').fill('林夏')
    await library.getByRole('button', { name: '添加', exact: true }).click()
    await expect(library.getByText('有 1 个镜头提到林夏')).toBeVisible()
    await library.getByRole('button', { name: '全部加上', exact: true }).click()
    await library.getByRole('button', { name: '关闭素材与设定', exact: true }).click()

    await board.getByRole('button', { name: '单镜', exact: true }).click()
    const detail = board.getByRole('article', { name: '单镜' })
    await detail.getByRole('button', { name: /缺参考图/ }).click()
    const face = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN4EBQEAAOaAYXYH7PuAAAAAElFTkSuQmCC', 'base64')
    await detail.getByLabel('上传「林夏」的参考图').setInputFiles({ name: 'face.png', mimeType: 'image/png', buffer: face })
    await expect(detail.getByText('参考：林夏')).toBeVisible()
    await board.getByRole('button', { name: '总览', exact: true }).click()

    await board.getByRole('button', { name: '生成缺少的画面', exact: true }).click()
    await allOnCanvas(board)
    const card = window.locator('.node.card2d:not(.text)')
    await card.locator('.card2d-media').click()
    await openCard(card)
    await expect(card.getByRole('img', { name: '林夏', exact: true })).toBeVisible()
    // The run was given her picture as a reference, though no line brings it.
    const given = () =>
      window.evaluate(async () => {
        const res = await fetch('/rpc/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[]' })
        const { document } = (await res.json()) as { document: { nodes: Record<string, { params: Params }> } }
        interface Params {
          name?: string
          revisions?: { references: { asset: string }[] }[]
          results?: { made?: { inputs: { role: string; asset: string }[] } }[]
        }
        const all = Object.values(document.nodes).map(({ params }) => params)
        const face = all.find(({ name, revisions }) => revisions && name === '林夏')?.revisions?.at(-1)?.references[0]?.asset
        const made = all.flatMap(({ results }) => results ?? [])[0]?.made
        return !!face && !!made?.inputs.some(({ role, asset }) => role === 'reference' && asset === face)
      })
    await expect.poll(given).toBe(true)
  } finally {
    await app.close()
  }
})

test('a Word script keeps tabs in the dialogue, not tab stops from the paragraph style', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剧本', exact: true }).click()
    const script = page.getByRole('main', { name: '剧本' })
    await script.getByRole('button', { name: '我有剧本', exact: true }).click()
    const { zipSync } = await import('three/addons/libs/fflate.module.js')
    const xml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:r><w:t>夜，码头。</w:t></w:r></w:p>
      <w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>
        <w:r><w:t>阿遥</w:t><w:tab/><w:t>渡轮回来了。</w:t></w:r></w:p>
    </w:body></w:document>`
    await script.getByLabel('剧本文件').setInputFiles({
      name: '潮声.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: Buffer.from(zipSync({ 'word/document.xml': new TextEncoder().encode(xml) })),
    })
    const text = '夜，码头。\n阿遥\t渡轮回来了。'
    await expect(script.getByRole('textbox', { name: '粘贴剧本' })).toHaveValue(text)
    await script.getByRole('button', { name: '导入剧本', exact: true }).click()
    await expect(script.getByRole('textbox', { name: '剧本', exact: true })).toHaveValue(text)
  } finally {
    await app.close()
  }
})

test('a selection stays in the project after reopening without placing anything on the canvas', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const views = page.getByRole('navigation', { name: '视图' })
    const script = page.getByRole('main', { name: '剧本' })
    const body = script.getByRole('textbox', { name: '剧本', exact: true })
    const passage = '  只听见水声。\n\n有一封信从门下滑进来。'
    await views.getByRole('button', { name: '剧本', exact: true }).click()
    await script.getByRole('button', { name: '自己写', exact: true }).click()
    await body.fill(passage)
    await body.press('Control+a')
    await script.getByRole('button', { name: '添加到分镜', exact: true }).click()
    await expect(body).toHaveValue(passage)
    await views.getByRole('button', { name: '画布', exact: true }).click()
    await expect(startOf(page)).toBeVisible()
    await expect(page.locator('.node')).toHaveCount(0)
    await saved(page, 'action', passage)
    await page.reload()
    await openCurrentProject(page)
    await expect(page.locator('.node')).toHaveCount(0)
    await views.getByRole('button', { name: '剧本', exact: true }).click()
    await expect(body).toHaveValue(passage)
    await views.getByRole('button', { name: '分镜', exact: true }).click()
    await page.getByRole('main', { name: '分镜' }).getByRole('button', { name: '单镜', exact: true }).click()
    await expect(page.getByRole('main', { name: '分镜' }).getByRole('textbox', { name: '画面' })).toHaveValue(passage)
  } finally {
    await app.close()
  }
})

test('what was typed right before the window closes is there after the next start', async () => {
  const home = newHome()
  const first = await launch(home)
  const page = await first.firstWindow()
  await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剧本', exact: true }).click()
  await page.getByRole('button', { name: '自己写', exact: true }).click()
  await page.getByRole('main', { name: '剧本' }).getByLabel('剧本', { exact: true }).fill('阿遥跑向灯塔。')
  await splitLines(page)
  await page.getByRole('main', { name: '分镜' }).getByRole('button', { name: '单镜', exact: true }).click()
  await page.getByRole('main', { name: '分镜' }).getByRole('textbox', { name: '画面', exact: true }).fill('阿遥沿海堤跑向灯塔。')
  // Playwright forgets the process once the app is closed.
  const child = first.process()
  await first.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
  await expect.poll(() => child.exitCode).toBe(0)
  await first.close()

  const again = await launch(home)
  try {
    const window = await again.firstWindow()
    await window.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '分镜', exact: true }).click()
    await window.getByRole('main', { name: '分镜' }).getByRole('button', { name: '单镜', exact: true }).click()
    const picture = window.getByRole('main', { name: '分镜' }).getByRole('textbox', { name: '画面', exact: true })
    await expect(picture).toHaveValue('阿遥沿海堤跑向灯塔。')
  } finally {
    await again.close()
  }
})

test('the app asks about what it could not save, and quits without it on 仍然退出 alone', async () => {
  // The page tries for 4 s before it says what it could not save, once for each time.
  test.slow()
  const app = await launch()
  const page = await app.firstWindow()
  await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剧本', exact: true }).click()
  await page.getByRole('button', { name: '自己写', exact: true }).click()
  // The save is never answered.
  await app.context().route('**/rpc/execute', () => undefined)
  const scene = page.getByRole('main', { name: '剧本' }).getByLabel('场景名称')
  await scene.fill('潮声')

  await answerWith(app, '取消')
  await app.evaluate(({ app }) => app.quit())
  await expect
    .poll(() => answered(app), { timeout: 10_000 })
    .toEqual([expect.stringMatching(/^还有未保存的改动 .*剧本.*：正在保存 取消 仍然退出$/)])
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible())).toBe(true)
  await expect(scene).toHaveValue('潮声')

  await answerWith(app, '仍然退出')
  const child = app.process()
  await app.close()
  await expect.poll(() => child.exitCode).toBe(0)
})
