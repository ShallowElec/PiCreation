import { cp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { triangle } from '@picreation/kernel/testing'
import { fileURLToPath } from 'node:url'
import { expect, type Locator, type Page } from '@playwright/test'
import sharp from 'sharp'
import { encodeMp4 } from '../../../plugins/fake-backend/host/mp4.ts'
import { launch, newHome, node, test, TWO_RUNS, openSidebar, openCard } from './app'
import { recording } from './fixtures/studio/local/recording'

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
      Array.from({ length: 12 }, (_, i) => new Uint8Array(144 * 96 * 4).fill(i * 18)),
      144,
      96,
      12,
    ),
  )

async function drop(page: Page, video: boolean | 'audio' = false) {
  const file = video === 'audio' ? recording() : video ? movie() : await png('#6644aa80')
  const dataTransfer = await page.evaluateHandle(
    ({ bytes, video }) => {
      const data = new DataTransfer()
      data.items.add(
        new File([new Uint8Array(bytes)], video === 'audio' ? '脚步.wav' : video ? '晨雾.mp4' : '海面.png', {
          type: video === 'audio' ? 'audio/wav' : video ? 'video/mp4' : 'image/png',
        }),
      )
      return data
    },
    { bytes: Array.from(file), video },
  )
  const at = { clientX: 245, clientY: 310, dataTransfer }
  await page.locator('.canvas').dispatchEvent('dragover', at)
  await page.locator('.canvas').dispatchEvent('drop', at)
  if (video === 'audio') return page.locator('.node:has(audio[aria-label="脚步"])')
  return video ? page.locator('.node:has(video[aria-label="晨雾"])') : node(page, '海面')
}

async function open(page: Page, card: Locator, tool?: string) {
  await expect(card).toBeVisible(TWO_RUNS)
  await card.locator('.card2d-media').click()
  // A picture brought in has the button on its card; one made has it once opened.
  if (await card.locator('button.card2d-prompt').count()) await openCard(card)
  await button(card, '创作工具箱').click()
  if (tool) await dialog(page).locator(`[data-studio-tool="${tool}"]`).click()
  return dialog(page)
}

async function add(page: Page, label: string, color: string | Buffer) {
  await button(dialog(page), label).click()
  const picker = page.locator('.studio-picker')
  const file =
    color === 'clip'
      ? { name: '动作.mp4', mimeType: 'video/mp4', buffer: movie() }
      : color === 'wav'
        ? { name: '录音.wav', mimeType: 'audio/wav', buffer: recording() }
        : { name: '素材.png', mimeType: 'image/png', buffer: typeof color === 'string' ? await png(color) : color }
  await picker.locator('input[type=file]').setInputFiles(file)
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

test('carries an image reconstruction into a lit scene and reopens the editable scene without the original plugin files', async () => {
  const home = newHome()
  const folder = join(home, 'examples')
  const local = join(folder, 'local')
  await cp(env.PICREATION_PLUGIN_DIRS, folder, { recursive: true })
  await writeFile(join(local, 'sample.glb'), triangle())
  await sharp({ create: { width: 768, height: 768, channels: 4, background: '#557766' } })
    .png()
    .toFile(join(local, 'render.png'))
  const app = await launch(home, { PICREATION_PLUGIN_DIRS: folder })
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'model3d')
    await studio.getByRole('radio', { name: '顶点色', exact: true }).click()
    await save(page, true)
    await open(page, node(page, '图片建模'))
    await studio.locator('[data-studio-results]').click()
    await expect(studio.locator('[data-studio-export="glb"]')).toBeEnabled()
    await studio.locator('[data-studio-handoff="scene3d"]').click()
    await field(page, '对象名称').fill('青石')
    await studio.getByRole('radio', { name: '材质与绑定', exact: true }).click()
    await button(studio, '自定义粗糙度').click()
    const roughness = field(page, '粗糙度数值')
    await roughness.fill('37')
    await roughness.press('Enter')
    await studio.getByRole('radio', { name: '灯光', exact: true }).click()
    await button(studio, '添加灯光').click()
    await save(page, true)
    await expect(node(page, '三维场景')).toBeVisible(TWO_RUNS)
  } finally {
    await app.close()
  }
  const next = await launch(home, env)
  try {
    const page = await next.firstWindow()
    const studio = await open(page, node(page, '三维场景'))
    await studio.locator('[data-studio-results]').click()
    await studio.locator('[data-studio-edit="scene3d"]').click()
    await expect(field(page, '对象名称')).toHaveValue('青石')
    await studio.getByRole('radio', { name: '材质与绑定', exact: true }).click()
    await expect(field(page, '粗糙度数值')).toHaveValue('37%')
    await studio.getByRole('radio', { name: '灯光', exact: true }).click()
    await expect(field(page, '灯光 2 强度数值')).toBeVisible()
  } finally {
    await next.close()
  }
})

test('the plugin host waits for a human before installing from the toolbox, and the accepted model can run', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page))
    const install = studio.locator('[data-studio-backend="studio"][data-studio-install="test-studio-ink"]')
    const terms = page.getByRole('alertdialog').filter({ hasText: '仅供创作工具箱交互测试' })
    await install.click()
    await expect(terms).toContainText('Studio-Review')
    await button(terms, '不安装').click()
    await expect(terms).toHaveCount(0)
    await install.click()
    await button(terms, '确认授权并安装').click()
    await expect(install).toHaveCount(0)
    await studio.locator('[data-studio-tool="ink"]').click()
    await studio.getByRole('radio', { name: '细节', exact: true }).click()
    await add(page, '添加原图', '#889955')
    await save(page, true)
    await open(page, node(page, '智能提线'))
    await studio.locator('[data-studio-results]').click()
    await studio.locator('[data-studio-handoff="tween"]').click()
    await expect(field(page, '中间帧数数值')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('aligns a line to the audio, then hands selected words back to voice design', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page, 'audio'), 'align')
    await field(page, '对齐台词').fill('海面')
    await save(page, true)
    await open(page, page.locator('.node:has(audio[aria-label="台词对齐"])'))
    await studio.locator('[data-studio-results]').click()
    await button(studio, '校对台词').click()
    await studio.getByRole('button', { name: /第 1 词：海/ }).click()
    await expect(field(page, '开始时间（秒）')).toHaveValue('0.1')
    await button(studio, '全选台词').click()
    await button(studio, '重配选句').click()
    await expect(field(page, '配音台词')).toHaveValue('海面')
  } finally {
    await app.close()
  }
})

test('auditions an original voice from text alone without conditioning on a selected image', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    await open(page, await drop(page), 'voice')
    await field(page, '配音台词').fill('山间来信')
    await field(page, '声音描述').fill('节奏舒缓的成年旁白')
    await save(page, true)
    const audio = page.locator('.node audio[aria-label="山间来信"]')
    await expect(audio).toBeVisible(TWO_RUNS)
    await audio.evaluate((el: HTMLAudioElement) => el.play())
    await expect(audio).toHaveJSProperty('duration', 1)
  } finally {
    await app.close()
  }
})

test('edits a generated vector point and preserves the edited geometry on a second card', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'vector')
    await save(page, true)
    await open(page, node(page, '矢量化'))
    await studio.locator('[data-studio-results]').click()
    await button(studio, '编辑矢量路径').click()
    const path = studio.locator('[data-vector-path="0"]').first()
    await expect(path).toHaveAttribute('d', /M 24 24/)
    await field(page, '矢量画板').press('ArrowRight')
    await expect(path).toHaveAttribute('d', /M 25 24/)
    const changed = await path.getAttribute('d')
    await save(page, true)
    await expect(node(page, '矢量化')).toHaveCount(2, TWO_RUNS)
    await open(page, node(page, '矢量化').last())
    await studio.locator('[data-studio-results]').click()
    await button(studio, '编辑矢量路径').click()
    await expect(path).toHaveAttribute('d', changed!)
  } finally {
    await app.close()
  }
})

test('loads a colour table from a saved reference match instead of requesting another reference', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'grade')
    await expect(button(studio, '另存为新卡')).toBeDisabled()
    await add(page, '选择参考图', '#1188ff')
    await save(page, true)
    await open(page, node(page, '参考调色'))
    await studio.locator('[data-studio-results]').click()
    await button(studio, '复用调色表').click()
    const strength = field(page, '调色强度数值')
    await strength.fill('37.5')
    await strength.press('Enter')
    await expect(button(studio, '另存为新卡')).toBeEnabled()
    await save(page)
  } finally {
    await app.close()
  }
})

test('tries a flat-lay garment on the selected person using the specified garment category', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'tryon')
    await add(
      page,
      '选择服装照',
      await sharp({ create: { width: 576, height: 864, channels: 3, background: '#234567' } })
        .png()
        .toBuffer(),
    )
    await studio.getByRole('radio', { name: '下装', exact: true }).click()
    await save(page, true)
    await open(page, node(page, '虚拟试衣'))
    await button(studio, '编辑当前参数').click()
    await expect(studio.getByRole('radio', { name: '下装', exact: true })).toBeChecked()
  } finally {
    await app.close()
  }
})

test('turns an annotated manga panel into a shot with reviewed dialogue', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'manga')
    await add(page, '添加角色样照', '#27a199')
    await field(page, '角色名 1').fill('小舟')
    await save(page, true)
    await open(page, node(page, '漫画拆解'))
    await studio.locator('[data-studio-results]').click()
    await button(studio, '编辑漫画拆解').click()
    await expect(field(page, '说话人')).toHaveValue('小舟')
    await field(page, '对白文字').fill('今天出发')
    await button(studio, '追加到分镜').click()
    const board = page.getByRole('main', { name: '分镜' })
    await button(board, '单镜').click()
    await button(board, '声音').click()
    await expect(board.getByRole('textbox', { name: '声音', exact: true })).toHaveValue(/小舟：今天出发/)
  } finally {
    await app.close()
  }
})

test('chooses two drawings, changes the number of intermediate frames and can reverse the shot', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'tween')
    await add(page, '选择尾帧', '#336699')
    await button(studio, '交换首尾帧').click()
    await field(page, '中间帧数数值').fill('2')
    await field(page, '中间帧数数值').press('Enter')
    await expect(field(page, '中间帧数数值')).toHaveValue('2')
    await save(page)
  } finally {
    await app.close()
  }
})

test('binds a sticker to a point and can inspect a later occlusion', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page, true), 'pins')
    await studio.getByRole('radio', { name: '跟随贴纸', exact: true }).click()
    const board = field(page, '多点追踪画板')
    await expect(board).toHaveAttribute('aria-busy', 'false')
    await board.click()
    await add(page, '选择贴图', '#55bb22')
    await save(page, true)
    await open(page, page.locator('.node:has(video[aria-label="多点追踪"])'))
    await studio.locator('[data-studio-results]').click()
    await expect(studio).toContainText('共隐藏 1 帧')
  } finally {
    await app.close()
  }
})

for (const [kind, title] of [
  ['matte', '人像精抠'],
  ['keyer', '绿幕抠像'],
  ['clean', '视频消除'],
] as const) {
  test(`retains the correct outputs for ${kind} and obtains any required consent for imported models`, async () => {
    const app = await launch(newHome(), env)
    try {
      const page = await app.firstWindow()
      const studio = await open(page, await drop(page, true), kind)
      if (kind !== 'keyer') await add(page, '选择蒙版', '#ffffff')
      if (kind === 'matte') await studio.getByRole('radio', { name: '纯色', exact: true }).click()
      if (kind === 'keyer') await field(page, '低显存模式').uncheck()
      await save(page, true)
      if (kind === 'clean') await page.getByRole('button', { name: '确认授权并运行', exact: true }).click()
      await open(page, page.locator(`.node:has(video[aria-label="${title}"])`))
      await studio.locator('[data-studio-results]').click()
      await expect(studio.locator('[data-studio-output]')).toHaveText(
        kind === 'clean' ? ['消除结果'] : ['抠像结果', '透明度蒙版', '前景原色'],
      )
    } finally {
      await app.close()
    }
  })
}

test('offers CPU recognition separately from the CUDA rewrite environment in engine settings', async () => {
  const app = await launch(newHome())
  try {
    const page = await app.firstWindow()
    await page.locator('.canvas').waitFor()
    await openSidebar(page)
    await page
      .locator('.sidebar')
      .getByRole('button', { name: /^引擎与平台/ })
      .click()
    const card = page.locator('[data-backend="pp-ocrv6"]')
    await button(card, '运行环境').click()
    await expect(card.getByText('PP-OCRv6 校对环境', { exact: true })).toBeVisible()
    await expect(card).not.toContainText('PixText 改字环境')
  } finally {
    await app.close()
  }
})

test('hands a mismatched OCR box to the text editor with its expected replacement and saves the verification policy', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'ocr')
    await field(page, '预期文字').fill('海面')
    await save(page, true)
    await open(page, node(page, '文字校对'))
    await studio.locator('[data-studio-results]').click()
    await expect(studio).toContainText('海而')
    await button(studio, '改写第 1 行').click()
    await expect(field(page, '新文字 1')).toHaveValue('海面')
    await field(page, '新文字 1').fill('云海')
    await field(page, '改后复核').selectOption('3')
    await save(page, true)
    await open(page, node(page, '精准改字'))
    await studio.locator('[data-studio-results]').click()
    await expect(studio).toContainText('云海')
  } finally {
    await app.close()
  }
})

test('retains a standalone black and white mask alongside the editable semantic cutout', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'concept')
    await field(page, '英文选区词').fill('船')
    await expect(button(studio, '另存为新卡')).toBeDisabled()
    await field(page, '英文选区词').fill('white boat')
    await save(page, true)
    await open(page, node(page, '语义选区'))
    await studio.locator('[data-studio-results]').click()
    await studio.locator('[data-studio-output="1"]').click()
    await expect(studio).toContainText('93%')
    await studio.locator('[data-studio-save="1"]').click()
    await expect(node(page, '主体蒙版 1')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('places edited reference frames on the conformed timeline and refuses an empty pin set', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page, true), 'remake')
    await field(page, '全局提示词').fill('晴天')
    await field(page, '适配非标准片段').check()
    await add(page, '添加修改图', '#bb9966')
    await expect(button(studio, '另存为新卡')).toBeEnabled()
    await button(studio, '删除关键帧 1').click()
    await expect(button(studio, '另存为新卡')).toBeDisabled()
    await add(page, '添加修改图', '#bb66aa')
    await save(page, true)
    await expect(page.locator('.node:has(video[aria-label="晴天"])')).toBeVisible(TWO_RUNS)
  } finally {
    await app.close()
  }
})

test('keeps both stems playable and can turn the residual into another sound card', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page, 'audio'), 'separate')
    await field(page, '全局提示词').fill('footsteps')
    await button(studio, '在此添加标记').click()
    await expect(field(page, '标记 1终点（秒）')).toBeVisible()
    await save(page, true)
    await open(page, page.locator('.node:has(audio[aria-label="footsteps"])'))
    await studio.locator('[data-studio-results]').click()
    const stems = studio.locator('[data-studio-output] audio')
    await expect(stems).toHaveCount(2)
    for (const player of [stems.first(), stems.last()]) {
      const duration = await player.evaluate(async (el: HTMLAudioElement) => {
        await el.play()
        return el.duration
      })
      expect(duration).toBeCloseTo(1)
    }
    await expect(stems.first()).toHaveJSProperty('paused', true)
    await studio.locator('[data-studio-save="1"]').click()
    await expect(page.locator('.node audio[aria-label="剩余声音"]')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('keeps a colour correction on its own drawing and lets a later drawing out of the batch', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'colorize')
    await add(page, '添加对应线稿', '#444444')
    await add(page, '添加目标线稿', '#333333')
    await field(page, '第 1 张线稿修正区').click()
    await expect(studio.getByRole('button', { name: /移除修正点 1/ })).toBeVisible()
    await add(page, '添加目标线稿', '#222222')
    await save(page, true)
    await open(page, node(page, '线稿上色'))
    await studio.locator('[data-studio-results]').click()
    await button(studio, '预览上色帧 2').click()
    await studio.locator('[data-studio-save="1"]').click()
    await expect(node(page, '上色帧 2')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('moves reference roles with their images and retains the ordered set on the new storyboard card', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'fusion')
    await add(page, '添加参考图', '#bb9966')
    await field(page, '参考图 2 的用途').fill('水手服')
    await button(studio, '前移参考图 2').click()
    await expect(field(page, '参考图 1 的用途')).toHaveValue('水手服')
    await field(page, '全局提示词').fill('甲板上的人')
    await save(page, true)
    await open(page, node(page, '甲板上的人'))
    await button(studio, '编辑当前参数').click()
    await expect(field(page, '参考图 1 的用途')).toHaveValue('水手服')
  } finally {
    await app.close()
  }
})

test('requires a motion donor before running a full-body transfer', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const card = await drop(page)
    const studio = await open(page, card, 'retarget')
    await expect(button(studio, '另存为新卡')).toBeDisabled()
    await add(page, '选择动作视频', 'clip')
    await save(page, true)
    await expect(page.locator('.node:has(video[aria-label="全身动作迁移"])')).toBeVisible(TWO_RUNS)
  } finally {
    await app.close()
  }
})

test('requires a different view before offering a camera move from the chosen starting photo', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page), 'spatial')
    await expect(button(studio, '另存为新卡')).toBeDisabled()
    await add(page, '添加视角', '#337766')
    await button(studio, '设为起始视角').click()
    await studio.getByRole('radio', { name: '环绕', exact: true }).click()
    await expect(field(page, '运镜进度')).toBeVisible()
    await save(page)
  } finally {
    await app.close()
  }
})

test('aligns an imported voice to an earlier video frame and retains the face box', async () => {
  const app = await launch(newHome(), env)
  try {
    const page = await app.firstWindow()
    const studio = await open(page, await drop(page, true), 'lip')
    await expect(button(studio, '另存为新卡')).toBeDisabled()
    await add(page, '选择配音', 'wav')
    await button(studio, '提前 1 帧').click()
    await expect(button(studio, '归零')).toBeEnabled()
    await save(page, true)
    await expect(page.locator('.node:has(video[aria-label="配音对口型"])')).toBeVisible(TWO_RUNS)
  } finally {
    await app.close()
  }
})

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
    await button(studio, '编辑当前参数').click()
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
    await studio.locator('[data-studio-handoff=videoEdit]').click()
    await field(page, '全局提示词').fill('把白帆改成橙色')
    await expect(button(studio, '另存为新卡')).toBeDisabled()
    await field(page, '适配非标准片段').check()
    await field(page, '反选蒙版').check()
    await expect(button(studio, '更换蒙版')).toBeVisible()
    await save(page, true)
    await expect(page.locator('.node:has(video[aria-label="把白帆改成橙色"])')).toBeVisible(TWO_RUNS)
  } finally {
    await app.close()
  }
})
