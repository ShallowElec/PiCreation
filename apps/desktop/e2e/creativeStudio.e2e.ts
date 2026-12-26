import { fileURLToPath } from 'node:url'
import { expect, type Locator, type Page } from '@playwright/test'
import sharp from 'sharp'
import { encodeMp4 } from '../../../plugins/fake-backend/host/mp4.ts'
import { launch, newHome, node, test, TWO_RUNS } from './app'

const env = { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/studio', import.meta.url)) }
const button = (root: Locator, name: string) => root.getByRole('button', { name, exact: true })
const dialog = (page: Page) => page.getByRole('dialog', { name: '创作工具箱', exact: true })
const field = (page: Page, name: string) => dialog(page).getByLabel(name, { exact: true })
const png = (color: string) =>
  sharp({ create: { width: 144, height: 96, channels: 4, background: color } })
    .png()
    .toBuffer()
const movie = () =>
  Buffer.from(
    encodeMp4(
      Array.from({ length: 12 }, (_, i) => new Uint8Array(96 * 64 * 4).fill(i * 18)),
      96,
      64,
      12,
    ),
  )

async function drop(page: Page, video = false) {
  const file = video ? movie() : await png('#6644aa80')
  const dataTransfer = await page.evaluateHandle(
    ({ bytes, video }) => {
      const data = new DataTransfer()
      data.items.add(new File([new Uint8Array(bytes)], video ? '晨雾.mp4' : '海面.png', { type: video ? 'video/mp4' : 'image/png' }))
      return data
    },
    { bytes: Array.from(file), video },
  )
  const at = { clientX: 245, clientY: 310, dataTransfer }
  await page.locator('.canvas').dispatchEvent('dragover', at)
  await page.locator('.canvas').dispatchEvent('drop', at)
  return video ? page.locator('.node:has(video[aria-label="晨雾"])') : node(page, '海面')
}

async function open(page: Page, card: Locator, tool?: string) {
  await expect(card).toBeVisible(TWO_RUNS)
  await card.hover()
  await button(card, '创作工具箱').click()
  if (tool) await dialog(page).locator(`[data-studio-tool="${tool}"]`).click()
  return dialog(page)
}

async function add(page: Page, label: string, color: string) {
  await button(dialog(page), label).click()
  const picker = page.locator('.studio-picker')
  await picker.locator('input[type=file]').setInputFiles({ name: '素材.png', mimeType: 'image/png', buffer: await png(color) })
  await expect(picker).toHaveCount(0)
}

async function stroke(page: Page, name: string) {
  const surface = field(page, name)
  await expect(surface).toHaveAttribute('aria-busy', 'false')
  await surface.scrollIntoViewIfNeeded()
  const rect = (await surface.boundingBox())!
  await page.mouse.move(rect.x + rect.width * 0.16, rect.y + rect.height * 0.16)
  await page.mouse.down()
  await page.mouse.move(rect.x + rect.width * 0.68, rect.y + rect.height * 0.68, { steps: 6 })
  await page.mouse.up()
}

async function save(page: Page, run = false) {
  await button(dialog(page), run ? '保存并运行' : '另存为新卡').click()
  await expect(dialog(page)).toHaveCount(0)
}

test('edits a stack, reorders its layers and keeps the result editable after reopening the project', async () => {
  const home = newHome()
  const app = await launch(home, env)
  try {
    const page = await app.firstWindow()
    await open(page, await drop(page), 'layerd')
    await field(page, '目标图层数').selectOption('2')
    await save(page, true)
    const studio = await open(page, node(page, '设计稿拆层'))
    await button(studio, '编辑图层').click()
    await button(studio, '选择图层 1').click()
    await button(studio, '上移一层').click()
    await expect(button(studio, '选择图层 2')).toContainText('图层 1')
    await button(studio, '隐藏图层 1').click()
    await expect(studio).toContainText('1 / 2 可见')
    await expect(button(studio, '导出视差动图')).toBeDisabled()
    await add(page, '替换素材', '#ffff00')
    await stroke(page, '图层画布')
    await expect(button(studio, '重置位置和缩放')).toBeEnabled()
    await button(studio, '应用为新卡片').click()
    await expect(studio).toHaveCount(0)
    await expect(page.locator('.node .card2d-media img')).toHaveCount(3)
  } finally {
    await app.close()
  }
  const reopened = await launch(home, env)
  try {
    const page = await reopened.firstWindow()
    const studio = await open(page, node(page, '设计稿拆层'))
    await button(studio, '编辑图层').click()
    await expect(studio).toContainText('2 / 2 可见')
    await expect(button(studio, '导出 PSD')).toBeEnabled()
    await expect(button(studio, '导出 SVG')).toBeEnabled()
    await expect(button(studio, '导出视差动图')).toBeEnabled()
    await button(studio, '拆分选中层').click()
    await studio.locator('[data-studio-tool="layered"]').click()
    await field(page, '拆层分辨率').selectOption('1024')
    await save(page, true)
    await expect(node(page, '生成式拆层')).toBeVisible(TWO_RUNS)
  } finally {
    await reopened.close()
  }
})

test('binds a coloured circle to a second image and prevents an arrow from becoming a strict mask', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'annotate')
    await stroke(page, '批注画布')
    await field(page, '批注 1 指令').fill('按样图的颜色换窗帘')
    await add(page, '添加参考图', '#3399cc')
    await expect(studio).toContainText('已绑定图 2')
    await button(studio, '箭头').click()
    await stroke(page, '批注画布')
    const strict = studio.getByRole('button', { name: /^严格模式/ })
    await expect(strict).toBeDisabled()
    await button(studio, '删除批注 2').click()
    await strict.click()
    await save(page, true)
    await open(page, node(page, '批注改图'))
    await button(studio, '编辑当前配方').click()
    await expect(field(page, '批注 1 指令')).toHaveValue('按样图的颜色换窗帘')
    await expect(strict).toHaveAttribute('aria-pressed', 'true')
  } finally {
    await app.close()
  }
})

test('keeps the timing of two keyframe transitions independent of the order of the pictures', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'direct')
    await add(page, '添加关键帧', '#ff0000')
    await add(page, '添加关键帧', '#0000ff')
    await field(page, '第 1 段时长').selectOption('22')
    await field(page, '第 2 段时长').selectOption('39')
    await field(page, '第 1 段提示词').fill('走近')
    await field(page, '第 2 段提示词').fill('转身')
    await button(studio, '前移关键帧 3').click()
    await expect(field(page, '第 2 段时长')).toHaveValue('39')
    await expect(studio).toContainText('成片 2.5 秒')
    await expect(field(page, '第 1 段提示词')).toHaveValue('走近')
    await save(page)
    await expect(page.locator('.node')).toHaveCount(2)
  } finally {
    await app.close()
  }
})

test('keeps the dialogue on the correct speaker and refuses overlapping shot ranges', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'reference')
    await field(page, '全局提示词').fill('两人对话')
    await add(page, '添加图片参考', '#e48331')
    await field(page, '图片 2 的角色或用途').fill('窗边的客人')
    await field(page, '镜头 1 动作').fill('看向门口')
    await field(page, '镜头 1 发言人').selectOption('1')
    await field(page, '镜头 1 台词').fill('请进')
    await button(studio, '添加镜头').click()
    await field(page, '镜头 2 动作').fill('转向镜头')
    await field(page, '镜头 2 开始秒数').fill('0')
    await expect(button(studio, '另存为新卡')).toBeDisabled()
    await field(page, '镜头 2 开始秒数').fill(await field(page, '镜头 1 结束秒数').inputValue())
    await expect(field(page, '镜头 1 发言人')).toHaveValue('1')
    await save(page)
  } finally {
    await app.close()
  }
})

test('switches the relighting guide without discarding the light colour', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'relight')
    await button(studio, '冷月').click()
    await stroke(page, '光源位置')
    await add(page, '添加背景图', '#99bbff')
    await button(studio, '移除背景图').click()
    await expect(field(page, '光源颜色')).toHaveValue('#92beff')
    await save(page, true)
    await expect(node(page, '重新打光')).toBeVisible(TWO_RUNS)
  } finally {
    await app.close()
  }
})

test('saves a facial pose and a native movement path only once the path has a direction', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const card = await drop(page)
    const studio = await open(page, card, 'portrait')
    await stroke(page, '原图人脸')
    await button(studio, '微笑').click()
    await save(page, true)
    const pose = node(page, '人像表演')
    await open(page, pose, 'move')
    await field(page, '全局提示词').fill('沿窗边行走')
    await expect(button(studio, '另存为新卡')).toBeDisabled()
    await stroke(page, '轨迹画板')
    await expect(field(page, '选择轨迹点')).toBeVisible()
    await save(page)
  } finally {
    await app.close()
  }
})

test('tracks an imported video through a correction frame and exposes its separate mask', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page, true), 'track')
    const board = field(page, '追踪画板')
    await expect(board).toHaveAttribute('aria-busy', 'false')
    await board.click()
    await button(studio, '下一帧').click()
    await expect(board).toHaveAttribute('aria-busy', 'false')
    await button(studio, '排除').click()
    await board.click({ position: { x: 15, y: 20 } })
    await expect(button(studio, '定位标记 2')).toBeVisible()
    await save(page, true)
    await open(page, page.locator('.node:has(video[aria-label="视频追踪"])'))
    await button(studio, '查看追踪蒙版').click()
    await expect(studio.locator('video')).toBeVisible()
  } finally {
    await app.close()
  }
})
