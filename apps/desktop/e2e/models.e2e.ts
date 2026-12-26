import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { launch, makePicture, newHome, node, test, unfoldPlaces } from './app'

/** A safetensors file of one-byte tensors with these names: enough for the library to tell what it is. */
function safetensors(path: string, names: string[]): void {
  const tensors = Object.fromEntries(names.map((n, i) => [n, { dtype: 'U8', shape: [1], data_offsets: [i, i + 1] }]))
  const header = Buffer.from(JSON.stringify(tensors))
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(header.length))
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, Buffer.concat([length, header, Buffer.alloc(names.length)]))
}

test('a folder of model files imported into the 模型库 is filtered, searched, and dragged onto the canvas as a draft', async () => {
  const folder = join(newHome(), 'my-models')
  safetensors(join(folder, 'sdxl-base.safetensors'), [
    'model.diffusion_model.input_blocks.0.0.weight',
    'model.diffusion_model.label_emb.0.0.weight',
  ])
  safetensors(join(folder, 'loras/film-grain.safetensors'), ['lora_unet_double_blocks_0_img_attn_qkv.lora_down.weight'])
  safetensors(join(folder, 'vae/ae.safetensors'), ['decoder.conv_in.weight', 'encoder.conv_in.weight'])
  safetensors(join(folder, 'mystery.safetensors'), ['something.weight'])
  const app = await launch()
  try {
    // The native folder dialog cannot be driven, so it answers with the folder at once.
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as unknown as typeof dialog.showOpenDialog
    }, folder)
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800))
    await makePicture(window, [0.5, 0.5], '占位图片')
    await unfoldPlaces(window)
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const place = window.getByRole('region', { name: '模型库' })
    const tools = place.locator('.place-head .place-tools')
    await expect(tools.getByRole('button', { name: '更多', exact: true })).toBeVisible()
    await tools.getByRole('button', { name: '更多', exact: true }).click()
    await window.getByRole('menu').getByRole('menuitem', { name: '导入文件夹', exact: true }).click()
    const cards = place.locator('.model-cell:not(.model-import) .model-name')
    await expect(cards).toHaveText(['ae', 'film-grain', 'sdxl-base'])
    await expect(place.getByRole('tab', { name: /^模型/ })).toContainText('4')

    const facets = place.getByRole('complementary', { name: '筛选' })
    await facets.getByRole('button', { name: /^LoRA/ }).click()
    await expect(cards).toHaveText(['film-grain'])
    await expect(place.locator('.model-cell', { hasText: 'film-grain' }).locator('.ui-chip')).toContainText(['LoRA', 'Flux'])
    await facets.getByRole('button', { name: /^LoRA/ }).click()
    await window.keyboard.press('s')
    const search = place.getByRole('searchbox', { name: '搜索模型' })
    await expect(search).toBeFocused()
    await expect(search).toHaveValue('s')
    await search.pressSequentially('dxl')
    await expect(search).toHaveValue('sdxl')
    await expect(cards).toHaveText(['sdxl-base'])
    await search.fill('')

    await place.getByRole('button', { name: /未识别的文件/ }).click()
    const unknown = place.locator('.model-type', { hasText: 'mystery' })
    await expect(unknown.getByRole('combobox', { name: '种类' })).toBeVisible()
    // The list's popup, which the browser draws, is dark like the page, so the light text of its options shows on it.
    await expect(unknown.getByRole('combobox', { name: '种类' })).toHaveCSS('color-scheme', 'dark')

    // The window's own drag events: Playwright's pointer does not start a page's drag in Electron.
    const dataTransfer = await window.evaluateHandle(() => new DataTransfer())
    await place.locator('.model-cell', { hasText: 'sdxl-base' }).dispatchEvent('dragstart', { dataTransfer })
    // The place slides away under the drag, and the canvas takes the drop where the pointer lets go.
    await expect(place).toHaveCount(0)
    const [w = 0, h = 0] = await window.evaluate(() => [innerWidth, innerHeight])
    const canvas = window.locator('.canvas')
    const occupied = await node(window, '占位图片').boundingBox()
    if (!occupied) throw new Error('no picture to test an occupied drop')
    const overPicture = { clientX: occupied.x + occupied.width / 2, clientY: occupied.y + occupied.height / 2 }
    await window.mouse.move(overPicture.clientX, overPicture.clientY)
    await canvas.dispatchEvent('dragover', { dataTransfer, ...overPicture })
    const invalid = window.locator('.model-drop.invalid')
    await expect(invalid).toHaveCount(1)
    await expect(invalid.locator('.drop-reason')).toHaveText('已有卡片')
    // The hovered card rises above its neighbours. Probe the painted order without permanently intercepting the drag.
    const visible = await invalid.locator('.drop-reason').evaluate((label) => {
      const { x, y, width, height } = label.getBoundingClientRect()
      label.style.pointerEvents = 'auto'
      try {
        return document.elementFromPoint(x + width / 2, y + height / 2) === label
      } finally {
        label.style.removeProperty('pointer-events')
      }
    })
    expect(visible).toBe(true)
    const invalidBox = await invalid.boundingBox()
    if (!invalidBox) throw new Error('no occupied model preview')
    expect(Math.abs(invalidBox.x + invalidBox.width / 2 - overPicture.clientX)).toBeLessThan(2)
    expect(Math.abs(invalidBox.y + invalidBox.height / 2 - overPicture.clientY)).toBeLessThan(2)
    await canvas.dispatchEvent('drop', { dataTransfer, ...overPicture })
    await expect(window.locator('.drop-glow')).toHaveCount(0)
    await expect(window.locator('.draft-card')).toHaveCount(0)
    await expect(node(window, '占位图片')).toBeVisible()

    const occupiedMiddle = occupied.x + occupied.width / 2
    const left = w * 0.15
    const right = w * 0.85
    const at = { clientX: Math.abs(occupiedMiddle - left) > Math.abs(occupiedMiddle - right) ? left : right, clientY: h * 0.45 }
    await canvas.dispatchEvent('dragover', { dataTransfer, ...at })
    const preview = window.locator('.model-drop:not(.invalid)')
    await expect(preview).toHaveCount(1)
    const previewBox = await preview.boundingBox()
    if (!previewBox) throw new Error('no model preview')
    expect(Math.abs(previewBox.x + previewBox.width / 2 - at.clientX)).toBeLessThan(2)
    expect(Math.abs(previewBox.y + previewBox.height / 2 - at.clientY)).toBeLessThan(2)
    await canvas.dispatchEvent('drop', { dataTransfer, ...at })
    await expect(window.locator('.drop-glow')).toHaveCount(0)
    // No backend here runs the file: the draft keeps it rather than taking a model that can run.
    await expect(window.locator('.draft-card')).toContainText('sdxl-base')
  } finally {
    await app.close()
  }
})

test('未识别 in the 模型库’s filters opens the unrecognised files and brings them into view', async () => {
  const folder = join(newHome(), 'my-models')
  // Enough models that the fold of unrecognised files starts below the window; a tensor of its own gives each a hash of its own.
  for (let i = 0; i < 16; i++)
    safetensors(join(folder, `sdxl-${i}.safetensors`), [
      'model.diffusion_model.input_blocks.0.0.weight',
      'model.diffusion_model.label_emb.0.0.weight',
      `model.diffusion_model.extra_${i}.weight`,
    ])
  safetensors(join(folder, 'mystery.safetensors'), ['something.weight'])
  const app = await launch()
  try {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as unknown as typeof dialog.showOpenDialog
    }, folder)
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await unfoldPlaces(window)
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const place = window.getByRole('region', { name: '模型库' })
    await place.locator('.models-bar').getByRole('button', { name: '导入文件夹', exact: true }).click()
    // The grid draws only the rows near the window, so the tab's count says when all are in.
    await expect(place.getByRole('tab', { name: /^模型/ })).toContainText('17')
    const fold = place.getByRole('button', { name: /未识别的文件/ })
    await expect(fold).not.toBeInViewport()

    await place
      .getByRole('complementary', { name: '筛选' })
      .getByRole('button', { name: /^未识别/ })
      .click()
    await expect(fold).toBeInViewport()
    await expect(fold).toHaveAttribute('aria-expanded', 'true')
    await expect(place.locator('.model-type', { hasText: 'mystery' })).toBeVisible()
    // Clear of the place's heading, which stays over the page: a click reaches it and folds it.
    await fold.click()
    await expect(fold).toHaveAttribute('aria-expanded', 'false')
  } finally {
    await app.close()
  }
})

test('a model file selected in the 模型库 shows where it is and its size at once, and what was written of it behind 编辑', async () => {
  const folder = join(newHome(), 'my-models')
  safetensors(join(folder, 'sdxl-base.safetensors'), [
    'model.diffusion_model.input_blocks.0.0.weight',
    'model.diffusion_model.label_emb.0.0.weight',
  ])
  const app = await launch()
  try {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as unknown as typeof dialog.showOpenDialog
    }, folder)
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await unfoldPlaces(window)
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const place = window.getByRole('region', { name: '模型库' })
    await place.locator('.models-bar').getByRole('button', { name: '导入文件夹', exact: true }).click()
    await place.getByRole('checkbox', { name: '选择 sdxl-base' }).click()
    const details = place.locator('.models-details')
    await expect(details.getByRole('list', { name: '文件' })).toContainText(join(folder, 'sdxl-base.safetensors'))
    await expect(details.locator('.ui-stat', { hasText: '大小' })).toContainText('1 KB')
    await expect(details.getByRole('textbox', { name: '名称' })).toHaveCount(0)
    await details.getByRole('button', { name: '编辑' }).click()
    await expect(details.getByRole('textbox', { name: '名称' })).toHaveValue('sdxl-base')
  } finally {
    await app.close()
  }
})

test('a LoRA imported while no engine is installed says 未安装 in its details, where 新建图片 is greyed', async () => {
  const home = newHome()
  const folder = join(home, 'my-models')
  safetensors(join(folder, 'film-grain.safetensors'), ['lora_unet_input_blocks_1_1_proj_in.lora_down.weight'])
  // As on a machine that has set up no engine yet: without the demo engine, which counts as installed, and without the
  // engines' plugins, which would find a ComfyUI or A1111 running on the machine the test runs on.
  mkdirSync(join(home, 'user-data'))
  const engines = [
    'picreation.a1111',
    'picreation.backend-diffusers',
    'picreation.diffusion-servers',
    'picreation.backend-moss',
    'picreation.backend-onnx',
    'picreation.backend-sdcpp',
    'picreation.comfyui',
  ]
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: engines }))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '' })
  try {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as unknown as typeof dialog.showOpenDialog
    }, folder)
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await unfoldPlaces(window)
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const place = window.getByRole('region', { name: '模型库' })
    await place.locator('.models-bar').getByRole('button', { name: '导入文件夹', exact: true }).click()
    await place.getByRole('checkbox', { name: '选择 film-grain' }).click()
    const details = place.locator('.models-details')
    await expect(details.locator('.models-about-head')).toContainText('未安装')
    const draft = details.getByRole('button', { name: '新建图片' })
    await expect(draft).toHaveAttribute('aria-disabled', 'true')
    await expect(draft).toHaveAttribute('data-tip', /^未安装：/)
  } finally {
    await app.close()
  }
})

test('新建图片 in a platform’s model’s details drafts a picture with that model on the canvas', async () => {
  const app = await launch(undefined, { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/platforms', import.meta.url)) })
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await unfoldPlaces(window)
    await window
      .locator('.unfold')
      .getByRole('button', { name: /^引擎与平台/ })
      .click()
    const platform = window.getByRole('region', { name: '引擎与平台' }).locator('.engine-card', { hasText: '测试平台' })
    const key = platform.getByLabel('API 密钥')
    await key.fill('good-0123456789')
    await key.press('Enter')
    await expect(platform.getByText('密钥有效')).toBeVisible()
    // Back on the canvas the places' row is folded again.
    await window.keyboard.press('Escape')
    await expect(window.getByRole('button', { name: '页面' })).toHaveAttribute('aria-expanded', 'false')
    await unfoldPlaces(window, 'click')
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const place = window.getByRole('region', { name: '模型库' })
    await place.getByRole('checkbox', { name: '选择 云端图片' }).click()
    await place.locator('.models-details').getByRole('button', { name: '新建图片' }).click()
    await expect(place).toHaveCount(0)
    await expect(window.locator('.draft-card')).toContainText('云端图片')
  } finally {
    await app.close()
  }
})

test('a platform that refused its key keeps its models in the 模型库, which say 密钥无效 and lead back to the key', async () => {
  const app = await launch(undefined, { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/platforms', import.meta.url)) })
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await unfoldPlaces(window)
    await window
      .locator('.unfold')
      .getByRole('button', { name: /^引擎与平台/ })
      .click()
    const engines = window.getByRole('region', { name: '引擎与平台' })
    const platform = engines.locator('.engine-card', { hasText: '测试平台' })
    const key = platform.getByLabel('API 密钥')
    await key.fill('bad-0123456789')
    await key.press('Enter')
    await expect(platform.getByText('密钥无效', { exact: true })).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.getByRole('button', { name: '页面' })).toHaveAttribute('aria-expanded', 'false')
    await unfoldPlaces(window, 'click')
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const card = window.getByRole('region', { name: '模型库' }).locator('.model-cell', { hasText: '云端图片' })
    await expect(card.locator('.ui-status')).toHaveText('密钥无效')
    await card.getByRole('button', { name: '更换密钥' }).click()
    await expect(engines).toBeVisible()
  } finally {
    await app.close()
  }
})

test('浏览推荐模型 in an empty 下载队列 slides to 获取模型, with the recommended models in view', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await unfoldPlaces(window)
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const place = window.getByRole('region', { name: '模型库' })
    await place.getByRole('tab', { name: '下载队列' }).click()
    await place.getByRole('button', { name: '浏览推荐模型' }).click()
    await expect(place.getByRole('tab', { name: '获取模型' })).toHaveAttribute('aria-selected', 'true')
    await expect(place.locator('[data-setting="offered"]')).toBeInViewport()
  } finally {
    await app.close()
  }
})

test('a model site is four clicks from the folded ✦ at first, and three once the 模型库 was left at 获取模型, after a restart too', async () => {
  const home = newHome()
  /** Opens the app on `home` and its 模型库 in `clicks` clicks, the last on the site, which opens the site's window. */
  const openSite = async (clicks: 3 | 4) => {
    const app = await launch(home)
    try {
      // The site's window would load the real site: its session answers every https request itself instead.
      await app.evaluate(({ session }) => {
        session
          .fromPartition('persist:site-huggingface')
          .protocol.handle('https', () => new Response('<title>Hugging Face</title>', { headers: { 'content-type': 'text/html' } }))
      })
      const window = await app.firstWindow()
      await window.locator('.canvas').waitFor()
      const opened = app.waitForEvent('window')
      // These clicks and nothing between them: a step more needed anywhere leaves the window unopened.
      await unfoldPlaces(window)
      await window.getByRole('button', { name: '模型库', exact: true }).click()
      const place = window.getByRole('region', { name: '模型库' })
      if (clicks === 4) await place.getByRole('tab', { name: '获取模型' }).click()
      await place.locator('.site-finder').getByRole('button', { name: 'Hugging Face' }).click()
      await opened
      await expect.poll(() => app.windows().some((w) => URL.parse(w.url())?.host === 'huggingface.co')).toBe(true)
      // Saved before the app quits, so the next start reads it.
      const saved = () => (JSON.parse(readFileSync(join(home, 'user-data', 'prefs.json'), 'utf8')) as { preferences?: object }).preferences
      await expect.poll(saved).toMatchObject({ modelsTab: 'sites' })
    } finally {
      await app.close()
    }
  }
  await openSite(4)
  await openSite(3)
})

test('a model site’s window goes back, forward, to a typed address and closes from its bar, and back and forward by Alt+←/→', async () => {
  const app = await launch()
  try {
    // Two pages of the site, the first linking to the second, answered by the site's session in place of the real site.
    await app.evaluate(({ session }) => {
      session.fromPartition('persist:site-huggingface').protocol.handle('https', (request) => {
        const page =
          new URL(request.url).pathname === '/models' ? '<title>Models</title><a href="/spaces">spaces</a>' : '<title>Other</title>'
        return new Response(page, { headers: { 'content-type': 'text/html' } })
      })
    })
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await unfoldPlaces(window)
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const place = window.getByRole('region', { name: '模型库' })
    await place.getByRole('tab', { name: '获取模型' }).click()
    await place.locator('.site-finder').getByRole('button', { name: 'Hugging Face' }).click()
    const pageOn = (test: (url: string) => boolean) => app.windows().find((p) => test(p.url()))
    const onSite = (url: string) => URL.parse(url)?.host === 'huggingface.co'
    await expect.poll(() => pageOn(onSite) && pageOn((url) => url.startsWith('data:'))).toBeTruthy()
    const site = pageOn(onSite)!
    const bar = pageOn((url) => url.startsWith('data:'))!
    const address = bar.getByRole('textbox', { name: '地址' })
    await expect(address).toHaveValue('https://huggingface.co/models?pipeline_tag=text-to-image')
    await expect(bar.getByRole('button', { name: '后退' })).toBeDisabled()

    await site.getByRole('link', { name: 'spaces' }).click()
    await expect(address).toHaveValue('https://huggingface.co/spaces')
    await bar.getByRole('button', { name: '后退' }).click()
    await expect(address).toHaveValue('https://huggingface.co/models?pipeline_tag=text-to-image')
    // Through the page's own input, as a key pressed: the keys Playwright sends through the DevTools protocol never
    // reach the shell's before-input-event, where a browser's keys are taken before the site sees them.
    const altPress = (keyCode: 'Left' | 'Right') =>
      app.evaluate(({ webContents }, keyCode) => {
        const page = webContents.getAllWebContents().find((w) => URL.parse(w.getURL())?.host === 'huggingface.co')
        page?.sendInputEvent({ type: 'keyDown', keyCode, modifiers: ['alt'] })
      }, keyCode)
    await altPress('Right')
    await expect(address).toHaveValue('https://huggingface.co/spaces')
    await altPress('Left')
    await expect(address).toHaveValue('https://huggingface.co/models?pipeline_tag=text-to-image')
    await bar.getByRole('button', { name: '前进' }).click()
    await expect(address).toHaveValue('https://huggingface.co/spaces')

    await address.fill('huggingface.co/datasets')
    await address.press('Enter')
    await expect(address).toHaveValue('https://huggingface.co/datasets')

    // The click closes its own page, which may be gone before the click is acknowledged.
    await bar
      .getByRole('button', { name: '关闭窗口' })
      .click()
      .catch((e: unknown) => {
        if (!bar.isClosed()) throw e
      })
    await expect.poll(() => app.windows().some((p) => URL.parse(p.url())?.host === 'huggingface.co')).toBe(false)
  } finally {
    await app.close()
  }
})
