import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page } from '@playwright/test'
import {
  aimInput,
  draftAt,
  hoverWire,
  launch,
  makeAt,
  makePicture,
  newHome,
  node,
  startWire,
  test,
  TWO_RUNS,
  openSidebar,
  openParams,
  openCard,
} from './app'

/** The ⚙ of a new picture's card, which holds whether it makes a picture or a video, and the models it is made with too, among its settings. */
const MORE = '更多设置'

test('makes a short video from a picture connected as its first frame, plays and scrubs it, and exports the file', async () => {
  const home = newHome()
  const folder = mkdtempSync(join(home, 'export-'))
  const app = await launch(home)
  try {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] })
    }, folder)
    const window = await app.firstWindow()
    // Wide enough that the video's card, once the pan has brought its ports clear of the inspector, still leaves a line between it and the picture.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1440)
    // Left of 更多参数, which opens along the right edge.
    await makePicture(window, [0.18, 0.25], '海边的灯塔')
    const picture = node(window, '海边的灯塔')
    await expect(picture).toBeVisible()
    await makePicture(window, [0.18, 0.75], '日落')
    const alternate = node(window, '日落')
    await expect(alternate).toBeVisible()

    // A new picture that makes a video, from its description alone.
    await draftAt(window, [0.6, 0.45])
    const draft = window.locator('.draft-card')
    await draft.locator(`[data-tip="${MORE}"]`).click()
    await window.getByRole('menuitemradio', { name: '视频' }).click()
    await draft.locator('.card2d-field').click()
    await window.keyboard.type('海浪')
    await makeAt(window, '¥1.00')
    const clip = window.locator('.node', { has: window.locator('video[aria-label="海浪"]') })
    await expect(clip).toBeVisible()
    // Made, the video is selected: its settings and what a run costs are in 更多参数.
    const inspector = await openParams(window)
    await expect(inspector.locator('.run-estimate')).toHaveText(/¥1\.00/)

    // The picture as its first frame: a dragged line exposes the named frame target instead of an idle socket.
    await expect(clip.locator('.port2d:not(.connected)')).toHaveCount(0)
    await startWire(window, picture)
    await aimInput(window, clip, 'first')
    await expect(clip.locator('.drop-zone.target .drop-zone-name')).toHaveText('作为首帧')
    await window.mouse.up()
    // The line is made, as the first frame, before the status is read, so a failure tells a lost drop from a status that
    // did not follow.
    await hoverWire(window, picture, clip)
    await expect(window.locator('.edge-chip')).toHaveText('首帧')
    // A second first frame never overwrites the existing one on drop: it names the replacement and waits for an answer.
    await startWire(window, alternate)
    await aimInput(window, clip, 'first')
    await expect(clip.locator('.drop-zone.target .drop-zone-name')).toHaveText('替换首帧')
    await window.mouse.up()
    const replace = window.locator('.menu[role="menu"]')
    await expect(replace.getByRole('menuitem', { name: '替换首帧' })).toBeVisible()
    await expect(replace.getByRole('menuitem', { name: '取消' })).toBeVisible()
    await replace.getByRole('menuitem', { name: '取消' }).click()
    await clip.locator('.card2d-media').click()
    await openCard(clip)
    await expect(clip.locator('.card2d-input-thumb')).toHaveAttribute('alt', '海边的灯塔')
    // Closed again, so that nothing stands over it as it plays.
    await window.keyboard.press('Escape')
    await expect(clip.locator('button.card2d-prompt')).toBeVisible()
    // Out of date: the card says it was changed, and the run key makes it again.
    await expect(clip.locator('.card2d-tag.warn')).toHaveText('已改动')
    // Checked anew with its first frame; a run asked for before its price shows stops to name it.
    await expect(inspector.locator('.run-estimate')).toHaveText(/¥1\.00/)
    await window.keyboard.press('Control+Enter')
    await expect(inspector.getByRole('button', { name: /^第 \d 段/ })).toHaveCount(2)
    await expect(clip.locator('.card2d-tag', { hasText: '¥' })).toHaveText('¥1.00')

    // Selected, it plays; held on the scrubber, it stops where the pointer is.
    const video = clip.locator('video')
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0)).toBe(true)
    const scrub = await clip.locator('.scrub').boundingBox()
    if (!scrub) throw new Error('the video has no scrubber')
    await window.mouse.move(scrub.x + scrub.width / 2, scrub.y + scrub.height / 2)
    await window.mouse.down()
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused && Math.abs(v.currentTime - v.duration / 2) < 0.2)).toBe(true)
    await window.mouse.up()

    await window.keyboard.press('Control+e')
    const card = window.getByRole('dialog', { name: '导出视频' })
    await card.getByRole('button', { name: '保存…' }).click()
    await expect(card.getByRole('status')).toContainText('已保存 1 个文件')
    expect(readdirSync(folder)).toEqual(['海浪.mp4'])
    // Copied as it is: the asset's name is the hash of its bytes.
    const src = (await video.getAttribute('src')) ?? ''
    expect(
      `assets/${createHash('sha256')
        .update(readFileSync(join(folder, '海浪.mp4')))
        .digest('hex')}.mp4`,
    ).toBe(src)
  } finally {
    await app.close()
  }
})

test('a closed card keeps its words and its run button whole beside a long price, which takes the button down a row', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app
      .context()
      .route('**/rpc/check', (route) => route.fulfill({ json: { ok: true, seconds: 7, cost: { amount: 12345.67, currency: 'CNY' } } }))
    await draftAt(window, [0.5, 0.35])
    const draft = window.locator('.draft-card')
    await draft.locator(`[data-tip="${MORE}"]`).click()
    await window.getByRole('menuitemradio', { name: '视频' }).click()
    await draft.locator('.card2d-field').fill('海浪一层一层涌上沙滩，远处有灯塔')
    await makeAt(window, '¥1.00')
    const card = window.locator('.node.selected')
    await expect(card.locator('video')).toBeVisible()
    await expect(card.locator('.card2d-line')).toContainText('12,345.67')
    const { words, inside, whole } = await card.evaluate((el) => {
      const [box, line, run] = ['.card2d-box', '.card2d-prompt', '.card2d-run'].map((s) => el.querySelector(s)!.getBoundingClientRect())
      const zoom = box!.width / el.querySelector<HTMLElement>('.card2d-box')!.offsetWidth
      const word = el.querySelector('.card2d-run .card2d-value')!
      return {
        words: line!.width / zoom,
        inside: run!.left >= box!.left && run!.right <= box!.right && run!.top >= box!.top && run!.bottom <= box!.bottom,
        whole: word.scrollWidth <= word.clientWidth,
      }
    })
    expect({ inside, whole }).toEqual({ inside: true, whole: true })
    // Six characters or so: enough to know the picture by.
    expect(words).toBeGreaterThan(80)
  } finally {
    await app.close()
  }
})

/** The frame rate of the project asset at `src` (assets/<hash>.mp4), as the machine's ffprobe reads it. */
function frameRate(home: string, src: string): number {
  const name = src.split('/').pop() ?? ''
  const file = readdirSync(home, { recursive: true, encoding: 'utf8' }).find((f) => f.endsWith(name))
  if (!file) throw new Error(`no asset ${name} in the app's home`)
  // prettier-ignore
  const rate = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=avg_frame_rate',
    '-of', 'default=nw=1:nk=1', join(home, file)], { encoding: 'utf8' })
  const [n, d] = rate.trim().split('/').map(Number)
  return (n ?? 0) / (d ?? 1)
}

// The step runs on the fake backend's interpolation and reads its answer with FFmpeg, which the app takes from PATH.
test('interpolating a video doubles its frame rate', async () => {
  const home = newHome()
  const app = await launch(home)
  try {
    const window = await app.firstWindow()
    // Tall enough to show the interpolation tool and its pressed state outside the overflow menu.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(900)
    await draftAt(window, [0.5, 0.4])
    const draft = window.locator('.draft-card')
    await draft.locator(`[data-tip="${MORE}"]`).click()
    await window.getByRole('menuitemradio', { name: '视频' }).click()
    await draft.locator('.card2d-field').click()
    await window.keyboard.type('海浪')
    await makeAt(window, '¥1.00')
    const video = window.locator('.node video[aria-label="海浪"]')
    await expect(video).toHaveAttribute('src', /^assets\//)
    const made = (await video.getAttribute('src')) ?? ''
    await window.keyboard.press('Escape')

    // Not selected, the video shows its poster; it is the only node.
    const clip = window.locator('.node')
    await clip.click()
    await window.keyboard.press('e')
    const edit = window.locator('.edit-page')
    await expect(edit).toBeVisible()
    await expect(edit.getByRole('list', { name: '编辑步骤' })).toContainText('原图')
    await edit.getByRole('navigation', { name: '编辑工具' }).getByRole('button', { name: '补帧' }).click()
    await edit.getByRole('complementary', { name: '编辑面板' }).getByRole('button', { name: '补帧' }).click()
    await expect(edit.getByRole('list', { name: '编辑步骤' }).getByRole('button', { name: '补帧 2 倍', exact: true })).toHaveAttribute(
      'aria-current',
      'true',
      TWO_RUNS,
    )
    await expect(edit.getByRole('navigation', { name: '编辑工具' }).getByRole('button', { name: '补帧', exact: true })).toHaveAttribute(
      'aria-pressed',
      'false',
      TWO_RUNS,
    )
    await window.keyboard.press('Escape')
    await expect(edit).toHaveCount(0)
    await clip.click()
    await expect(video).toHaveAttribute('src', /^assets\//)
    await expect(video).not.toHaveAttribute('src', made)
    const interpolated = (await video.getAttribute('src')) ?? ''
    expect(frameRate(home, interpolated)).toBe(frameRate(home, made) * 2)
  } finally {
    await app.close()
  }
})

/** Sets each project's budget to `amount` yuan in 引擎与平台, and goes back to the canvas. */
async function setBudget(window: Page, amount: string) {
  await window.locator('.canvas').waitFor()
  await openSidebar(window)
  await window.getByRole('button', { name: /^引擎与平台/ }).click()
  // The 花费 group under 云端平台 offers the project's budget as 项目预算, with nothing set yet.
  const budget = window.getByRole('region', { name: '引擎与平台' }).locator('.pref', { hasText: '项目预算' })
  await budget.getByRole('radio', { name: 'CNY' }).click()
  await budget.getByLabel('预算金额').fill(amount)
  await budget.getByLabel('预算金额').press('Enter')
  await window.keyboard.press('Escape')
  await expect(window.locator('.place')).toHaveCount(0)
}

test('asks before a new video that would take the project past its budget with another under way, and queues it once told to', async () => {
  // Slow enough that the first video is still being made when the second is asked for.
  const app = await launch(undefined, { PICREATION_MOCK_STEP_MS: '300' })
  try {
    const window = await app.firstWindow()
    await setBudget(window, '1.5')

    const draft = window.locator('.draft-card')
    const video = async (x: number, prompt: string) => {
      await draftAt(window, [x, 0.3])
      await draft.locator(`[data-tip="${MORE}"]`).click()
      await window.getByRole('menuitemradio', { name: '视频' }).click()
      await draft.locator('.card2d-field').click()
      await window.keyboard.type(prompt)
      await makeAt(window, '¥1.00')
    }

    // ¥1.00 of the ¥1.50 starts without asking; a question would hold the video back.
    await video(0.3, '海浪')
    const status = window.locator('.node.selected .card2d-state')
    await expect(status).toContainText(/排队中|%/)
    await window.keyboard.press('Escape')

    await video(0.7, '晚霞')
    const card = window.getByRole('alertdialog', { name: '生成后会超出预算' })
    await expect(card).toContainText('生成后，本项目的花费预计达到 ¥2.00，超出预算 ¥1.50。')
    await card.getByRole('button', { name: '仍要生成' }).click()
    // Queued behind the first, which takes 30 steps' time, with what the backend's check says it will cost.
    await expect(status).toContainText('排队中')
    await expect(status).toContainText('约 ¥1.00')
  } finally {
    await app.close()
  }
})

test('weighs a video made with a second priced model against the budget as a whole, and adds no picture when declined', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await setBudget(window, '1.5')
    await draftAt(window, [0.3, 0.15])
    const draft = window.locator('.draft-card')
    await draft.locator(`[data-tip="${MORE}"]`).click()
    await window.getByRole('menuitemradio', { name: '视频' }).click()
    await draft.locator(`[data-tip="${MORE}"]`).click()
    await window.getByRole('menuitemcheckbox', { name: '同时用 演示视频 极速 生成' }).click()
    await window.keyboard.press('Escape')
    await draft.locator('.card2d-field').click()
    await window.keyboard.type('海浪')

    // Each video alone, ¥1.00, is within the ¥1.50; the two together are not.
    await makeAt(window, '¥2.00')
    const card = window.getByRole('alertdialog', { name: '生成后会超出预算' })
    await expect(card).toContainText('生成后，本项目的花费预计达到 ¥2.00，超出预算 ¥1.50。')
    await card.getByRole('button', { name: '取消' }).click()
    await expect(card).toHaveCount(0)
    // The new picture is kept, not made, and stays selected with its second model, to try again.
    await expect(window.locator('.node')).toHaveCount(1)
    await expect(window.locator('.node .card2d-run')).toHaveText(/^生成/)
    const inspector = await openParams(window)
    await expect(inspector.locator('[data-tip^="质量："]')).toHaveText('高')
    await inspector.getByRole('button', { name: '对比与网格', exact: true }).click()
    await expect(inspector.locator('[data-tip="同时用其他模型生成"]')).toHaveText('另用 1 个模型')
  } finally {
    await app.close()
  }
})
