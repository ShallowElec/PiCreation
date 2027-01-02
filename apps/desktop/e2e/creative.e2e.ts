import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Locator, type Page } from '@playwright/test'
import { defaultRecipe, NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import sharp from 'sharp'
import { aimInput, draftAt, launch, launchAtStart, newHome, node, startWire, test, TWO_RUNS, openCard } from './app'

const env = { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/creative', import.meta.url)) }
const button = (on: Page | Locator, name: string) => on.getByRole('button', { name, exact: true })
const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true })
const studio = (page: Page) => page.getByRole('dialog', { name: '制作控制图' })
const sketch = (page: Page) => studio(page).locator('canvas')

async function pick(page: Page, card: Locator, model: string) {
  await card.locator('[data-tip^="模型："]').click()
  await page.getByRole('menuitemradio', { name: model }).click()
}

async function stroke(page: Page, board: Locator) {
  const r = await board.boundingBox()
  if (!r) throw new Error('No drawing surface')
  await page.mouse.move(r.x + r.width * 0.2, r.y + r.height * 0.2)
  await page.mouse.down()
  await page.mouse.move(r.x + r.width * 0.8, r.y + r.height * 0.8, { steps: 5 })
  await page.mouse.up()
}

async function pixel(canvas: Locator, at: number) {
  return canvas.evaluate((el: HTMLCanvasElement, fraction) => {
    const x = Math.floor(el.width * fraction)
    const y = Math.floor(el.height * fraction)
    return [...el.getContext('2d')!.getImageData(x, y, 1, 1).data]
  }, at)
}

test('a poster keeps its sampled swatch, lettering and lighting across model changes and a restart', async () => {
  const home = newHome()
  const app = await launch(home, env)
  try {
    const page = await app.firstWindow()
    await draftAt(page, [0.32, 0.3])
    const draft = page.locator('.draft-card')
    await pick(page, draft, '透明素材')
    await button(draft, '透明').click()
    await draft.locator('.card2d-field').fill('蓝色海报')
    await draft.locator('.card2d-field').press('Enter')
    const made = node(page, '蓝色海报')
    await expect(made).toBeVisible(TWO_RUNS)
    await openCard(made)
    await button(made, '检查透明度').click()
    const inspection = page.getByRole('dialog', { name: '原图透明度' })
    await expect(inspection.getByRole('status')).toContainText('透明 64 像素 · 半透明 64 像素')
    await button(inspection, '深色').click()
    await expect(button(inspection, '深色')).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    await pick(page, made, '海报排版')
    await expect(button(made, '透明')).toHaveCount(0)
    await button(made, '布局 0').click()
    await button(page, '描图底板').click()
    await page.locator('.layout-assets button').first().click()
    await button(page, '为全图取色').click()
    await expect(page.getByAltText('取色原图')).toBeVisible()
    const board = page.locator('.layout-board')
    const box = (await board.boundingBox())!
    await page.mouse.click(box.x + box.width * 0.65, box.y + box.height * 0.5)
    await expect(button(page, '删除全图颜色 #437BB9')).toBeVisible()
    await field(page, '全图 HEX').fill('ffdd99')
    await field(page, '全图 HEX').press('Enter')
    await page.locator('.layout-style summary').click()
    await field(page, '光线').fill('清晨逆光')
    await button(page, '文字').click()
    await stroke(page, board)
    await field(page, '框内文字').fill('海风')
    await field(page, '区域描述').fill('粗体')
    await button(page, '套用全图色 #FFDD99').click()
    await button(page, '应用布局').click()
    await expect(button(made, '布局 1')).toBeVisible()
    await pick(page, made, '透明素材')
    await expect(button(made, '透明')).toHaveAttribute('aria-pressed', 'true')
    await pick(page, made, '海报排版')
    await expect(button(made, '布局 1')).toBeVisible()
  } finally {
    await app.close()
  }
  const again = await launch(home, env)
  try {
    const page = await again.firstWindow()
    const made = node(page, '蓝色海报')
    await made.locator('.card2d-media').click()
    await openCard(made)
    await button(made, '布局 1').click()
    await expect(field(page, '框内文字')).toHaveValue('海风')
    await expect(button(page, '删除区域颜色 #FFDD99')).toBeVisible()
    await expect(button(page, '删除全图颜色 #437BB9')).toBeVisible()
    await page.locator('.layout-style summary').click()
    await expect(field(page, '光线')).toHaveValue('清晨逆光')
  } finally {
    await again.close()
  }
})

test('a drawn control map follows its draft into generation, replaces as one edit and feeds a same-size reference', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    await draftAt(page, [0.3, 0.32])
    const card = page.locator('.draft-card')
    await pick(page, card, '透明素材')
    await card.locator('.card2d-field').fill('跳舞的人')
    await button(card, '构图').click()
    const panel = studio(page)
    await button(panel, '添加人物').click()
    await expect(button(panel, '人物 2')).toBeVisible()
    await panel.getByLabel('调整部位').selectOption({ label: '左手腕' })
    await sketch(page).press('Shift+ArrowUp')
    await button(panel, '涂鸦').click()
    await stroke(page, sketch(page))
    await expect.poll(() => pixel(sketch(page), 0.5)).toEqual([255, 255, 255, 255])
    await button(panel, '撤销').click()
    await expect(button(panel, '应用控制图')).toBeDisabled()
    await stroke(page, sketch(page))
    await button(panel, '线稿').click()
    await expect.poll(() => pixel(sketch(page), 0.5)).toEqual([0, 0, 0, 255])
    await expect.poll(() => pixel(sketch(page), 0.1)).toEqual([255, 255, 255, 255])
    await button(panel, '姿势').click()
    await button(panel, '应用控制图').click()
    await expect(panel).toHaveCount(0)
    await expect(card.locator('.card2d-input-role')).toContainText('构图')
    await pick(page, card, '草图绘画')
    await expect(button(card, '透明')).toHaveCount(0)
    await card.locator('.card2d-field').press('Enter')
    const made = node(page, '跳舞的人')
    await expect(made).toBeVisible(TWO_RUNS)
    await openCard(made)
    await button(made, '构图').click()
    await expect(button(panel, '线稿')).toHaveCount(0)
    await button(panel, '涂鸦').click()
    await expect(panel.getByAltText('描图底板')).toHaveCount(0)
    await stroke(page, sketch(page))
    await button(panel, '应用控制图').click()
    await expect(page.locator('.node')).toHaveCount(3)
    await button(made, '构图').click()
    await expect(panel.locator('.control-count')).toHaveText('1 笔')
    await button(panel, '撤销').click()
    await expect(panel.locator('.control-count')).toHaveText('0 笔')
    await button(panel, '复用控制图').click()
    await panel.getByRole('group', { name: '可编辑控制图' }).getByRole('button', { name: /2 人/ }).click()
    await expect(button(panel, '人物 2')).toBeVisible()
    await button(panel, '取消').click()
    await page.keyboard.press('Control+z')
    await expect(page.locator('.node')).toHaveCount(2)
    await button(made, '构图').click()
    await expect(button(panel, '姿势')).toHaveAttribute('aria-pressed', 'true')
    await expect(button(panel, '人物 2')).toBeVisible()
    await button(panel, '取消').click()
    await draftAt(page, [0.67, 0.32])
    await pick(page, card, '海报排版')
    await card.locator('.card2d-field').fill('新海报')
    await card.locator('.card2d-field').press('Enter')
    const poster = node(page, '新海报')
    await expect(poster).toBeVisible(TWO_RUNS)
    await startWire(page, made)
    await aimInput(page, poster, 'reference')
    await page.mouse.up()
    await poster.locator('.card2d-media').click()
    await openCard(poster)
    await expect(button(poster, '布局 0')).toHaveCount(0)
    await button(poster, '背景处理').click()
    await page.getByRole('menuitemradio', { name: '保留背景' }).click()
    await expect(button(poster, '背景处理')).toContainText('保留背景')
  } finally {
    await app.close()
  }
})

for (const [tool, ink, kind, opposite] of [
  ['涂鸦', 255, 'scribble', '线稿'],
  ['线稿', 0, 'lineart', '涂鸦'],
] as const) {
  test(`reopening ${tool} lets the artist erase and extend the original strokes`, async () => {
    const app = await launch(newHome(), env)
    try {
      const page = await app.firstWindow()
      await draftAt(page, [0.4, 0.3])
      const card = page.locator('.draft-card')
      await pick(page, card, '透明素材')
      const panel = studio(page)
      const board = sketch(page)
      const open = button(card, '构图')
      const apply = button(panel, '应用控制图')
      await open.click()
      await button(panel, tool).click()
      await stroke(page, board)
      await apply.click()
      await expect(panel).toHaveCount(0)

      await open.click()
      await expect(apply).toBeEnabled()
      await button(panel, '橡皮').click()
      await board.click()
      await button(panel, '画笔').click()
      const box = (await board.boundingBox())!
      await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.1)
      await apply.click()
      await expect(panel).toHaveCount(0)

      await open.click()
      await expect(apply).toBeEnabled()
      expect((await pixel(board, 0.3))[0]).toBe(ink)
      expect((await pixel(board, 0.5))[0]).toBe(255 - ink)
      expect((await pixel(board, 0.1))[0]).toBe(ink)
    } finally {
      await app.close()
    }
  })

  test(`a format 6 ${tool} PNG survives a change of paper and undoing new strokes after saving`, async () => {
    const home = newHome()
    const dir = join(home, 'projects', '旧稿')
    const size = { width: 512, height: 512 }
    const data = Buffer.alloc(size.width * size.height, 255 - ink)
    data.fill(ink, 240 * size.width, 272 * size.width)
    // A partially covered pixel distinguishes restoration from thresholding the PNG a second time.
    data[128 * size.width + 128] = 96
    const buffer = await sharp(data, { raw: { ...size, channels: 1 } })
      .png()
      .toBuffer()
    const asset = `${createHash('sha256').update(buffer).digest('hex')}.png`
    const recipe = defaultRecipe({ model: 'cutout', tier: '', ...size, count: 1 }, NOTHING_OFFERED, '旧画')
    recipe.control = { ...recipe.control, adapter: 'control-q', kind }
    const params = { size: 300, current: 0, results: [{ asset, ...size }] }
    const nodes = {
      map: { id: 'map', type: 'image', position: { x: -420, y: 0 }, params: { ...params, name: tool, recipe: null } },
      art: { id: 'art', type: 'image', position: { x: 0, y: 0 }, params: { ...params, name: '旧画', recipe } },
    }
    const edges = { link: { id: 'link', from: { node: 'map', port: 'image' }, to: { node: 'art', port: 'control' } } }
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'assets', asset), buffer)
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ version: 6, name: '旧稿', document: { nodes, edges } }))

    const app = await launchAtStart(home, env)
    try {
      const page = await app.firstWindow()
      await button(page, '打开「旧稿」').click()
      const card = node(page, '旧画')
      await card.locator('.card2d-media').click()
      await openCard(card)
      const open = button(card, '构图')
      const panel = studio(page)
      const board = sketch(page)
      const apply = button(panel, '应用控制图')
      await open.click()
      await expect(apply).toBeEnabled()
      await expect(panel.getByAltText('描图底板')).toHaveCount(0)
      expect((await pixel(board, 0.5))[0]).toBe(ink)
      expect((await pixel(board, 0.25))[0]).toBe(96)

      await button(panel, opposite).click()
      await expect(apply).toBeEnabled()
      expect((await pixel(board, 0.5))[0]).toBe(255 - ink)
      await panel.locator('input[type=file]').setInputFiles({ name: '临摹.png', mimeType: 'image/png', buffer })
      await expect(panel.getByAltText('描图底板')).toBeVisible()
      await button(panel, '橡皮').click()
      await board.click()
      await button(panel, '画笔').click()
      const box = (await board.boundingBox())!
      await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.1)
      await apply.click()
      await expect(panel).toHaveCount(0)

      await open.click()
      await expect(apply).toBeEnabled()
      await expect(panel.getByAltText('描图底板')).toHaveCount(0)
      expect((await pixel(board, 0.25))[0]).toBe(255 - 96)
      expect((await pixel(board, 0.5))[0]).toBe(ink)
      expect((await pixel(board, 0.1))[0]).toBe(255 - ink)
      await button(panel, '撤销').click()
      expect((await pixel(board, 0.1))[0]).toBe(ink)
      await button(panel, '撤销').click()
      expect((await pixel(board, 0.5))[0]).toBe(255 - ink)
    } finally {
      await app.close()
    }
  })
}

test('a plugin can opt into timed motion guidance and edit the same trajectory after applying it', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    await draftAt(page, [0.4, 0.3])
    const draft = page.locator('.draft-card')
    await draft.locator('[data-tip="更多设置"]').click()
    await page.getByRole('menuitemradio', { name: '视频' }).click()
    await pick(page, draft, '镜头练习')
    await button(draft, '运动提示 0').click()
    const panel = page.getByRole('dialog', { name: '运动提示' })
    await field(page, '运动主体').fill('纸船')
    await stroke(page, panel.locator('.motion-board'))
    await button(panel, '添加轨迹点').click()
    const time = panel.getByRole('spinbutton', { name: '第 2 点到达时间（秒）' })
    await time.fill('1')
    await time.press('Tab')
    await expect(panel).toContainText('0–1 秒')
    await button(panel, '播放预览').click()
    await expect(button(panel, '暂停预览')).toBeVisible()
    await button(panel, '应用运动提示').click()
    await draft.locator('.card2d-field').fill('纸船漂流')
    await draft.locator('[data-tip="更多设置"]').click()
    await button(page, '提交内容').click()
    await expect(page.getByRole('region', { name: '提交内容' })).toContainText('运动提示：纸船从')
    await page.keyboard.press('Escape')
    await button(draft, '运动提示 3').click()
    await expect(field(page, '运动主体')).toHaveValue('纸船')
    await expect(time).toHaveValue('1')
    await button(panel, '清空轨迹').click()
    await button(panel, '撤销').click()
    await expect(panel).toContainText('纸船从')
    await button(panel, '取消').click()
    await draft.locator('[data-tip="更多设置"]').click()
    await page.getByRole('menuitemradio', { name: '图片', exact: true }).click()
    await pick(page, draft, '海报排版')
    await draft.locator('.card2d-field').press('Enter')
    const made = node(page, '纸船漂流')
    await expect(made).toBeVisible(TWO_RUNS)
    await openCard(made)
    await expect(button(made, '创作设置提示')).toBeVisible()
    await draftAt(page, [0.65, 0.6])
    await draft.locator('[data-tip="更多设置"]').click()
    await page.getByRole('menuitemradio', { name: '视频' }).click()
    await pick(page, draft, '镜头练习')
    await button(draft, '运动提示 0').click()
    await panel.getByRole('combobox', { name: '复用轨迹' }).selectOption({ index: 1 })
    await expect(field(page, '运动主体')).toHaveValue('纸船')
    await expect(time).toHaveValue('1')
  } finally {
    await app.close()
  }
})

test('local contours and depth use the selected picture, not the tracing overlay', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    await draftAt(page, [0.4, 0.3])
    const card = page.locator('.draft-card')
    await pick(page, card, '透明素材')
    await button(card, '构图').click()
    const panel = studio(page)
    const data = Buffer.alloc(512 * 512, 255)
    for (let i = 128; i < 384; i++) data.fill(0, i * 512 + 128, i * 512 + 384)
    const buffer = await sharp(data, { raw: { width: 512, height: 512, channels: 1 } })
      .png()
      .toBuffer()
    await panel.locator('input[type=file]').setInputFiles({ name: '轮廓.png', mimeType: 'image/png', buffer })
    await button(panel, '轮廓').click()
    await expect(button(panel, '应用控制图')).toBeEnabled()
    const row = await sketch(page).evaluate((el: HTMLCanvasElement) =>
      [...el.getContext('2d')!.getImageData(0, el.height / 2, el.width, 1).data].filter((v, i) => i % 4 === 0 && v === 255),
    )
    expect(row.length).toBeGreaterThanOrEqual(2)
    expect(row.length).toBeLessThan(16)
    await button(panel, '线稿').click()
    await button(panel, '导入线稿').click()
    await expect.poll(() => pixel(sketch(page), 0.5)).toEqual([0, 0, 0, 255])
    await button(panel, '深度图').click()
    await button(panel, '使用已有深度图').click()
    await expect(button(panel, '应用控制图')).toBeEnabled()
    // The square source is fitted inside a landscape output: sample inside the picture, not its margins.
    await expect.poll(() => pixel(sketch(page), 0.2)).toEqual([255, 255, 255, 255])
    await button(panel, '提取深度').click()
    await expect(button(panel, '应用控制图')).toBeEnabled(TWO_RUNS)
    expect((await pixel(sketch(page), 0.2))[0]).toBeLessThan(80)
    expect((await pixel(sketch(page), 0.8))[0]).toBeGreaterThan(180)
    await button(panel, '应用控制图').click()
    await expect(card.locator('.card2d-input-role')).toContainText('构图')
  } finally {
    await app.close()
  }
})
