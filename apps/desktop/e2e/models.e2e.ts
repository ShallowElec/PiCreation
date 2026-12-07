import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { launch, newHome, test } from './app'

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
    await window.getByRole('button', { name: '地方' }).click()
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const place = window.getByRole('region', { name: '模型库' })
    await place.getByRole('button', { name: '导入文件夹', exact: true }).click()
    const cards = place.locator('.model-cell:not(.model-import) .model-name')
    await expect(cards).toHaveText(['ae', 'film-grain', 'sdxl-base'])
    await expect(place.getByRole('tab', { name: '模型' })).toContainText('4')

    const facets = place.getByRole('complementary', { name: '筛选' })
    await facets.getByRole('button', { name: /^LoRA/ }).click()
    await expect(cards).toHaveText(['film-grain'])
    await expect(place.locator('.model-cell', { hasText: 'film-grain' }).locator('.ui-chip')).toContainText(['LoRA', 'Flux'])
    await facets.getByRole('button', { name: /^LoRA/ }).click()
    await place.getByRole('searchbox', { name: '搜索模型' }).fill('sdxl')
    await expect(cards).toHaveText(['sdxl-base'])
    await place.getByRole('searchbox', { name: '搜索模型' }).fill('')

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
    const at = { clientX: w / 2, clientY: h / 2 }
    await window.locator('.canvas').dispatchEvent('dragover', { dataTransfer, ...at })
    await expect(window.locator('.drop-glow')).toHaveCount(1)
    await window.locator('.canvas').dispatchEvent('drop', { dataTransfer, ...at })
    // No backend here runs the file: the draft keeps it rather than taking a model that can run.
    await expect(window.locator('.draft-card')).toContainText('sdxl-base')
  } finally {
    await app.close()
  }
})

test('挑选推荐的模型 in an empty 下载 tab slides to the 模型 tab and brings the recommended models into view', async () => {
  // Enough models that the recommended ones, under them, start below the window.
  const folder = join(newHome(), 'many-loras')
  // Each with tensors of its own, as files with the same bytes are one model.
  for (let i = 0; i < 14; i++)
    safetensors(join(folder, `lora-${i}.safetensors`), [`lora_unet_double_blocks_${i}_img_attn_qkv.lora_down.weight`])
  const app = await launch()
  try {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as unknown as typeof dialog.showOpenDialog
    }, folder)
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '地方' }).click()
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const place = window.getByRole('region', { name: '模型库' })
    await place.getByRole('button', { name: '导入文件夹', exact: true }).first().dispatchEvent('click')
    await expect(place.getByRole('tab', { name: '模型' })).toContainText('14')
    const offered = place.locator('[data-setting="offered"]')
    await expect(offered).not.toBeInViewport()
    await place.getByRole('tab', { name: '下载' }).click()
    await place.getByRole('button', { name: '挑选推荐的模型' }).click()
    await expect(place.getByRole('tab', { name: '模型' })).toHaveAttribute('aria-selected', 'true')
    await expect(offered).toBeInViewport()
  } finally {
    await app.close()
  }
})

test('a model site opens in its own window from the 模型库’s 发现 tab, four clicks from the folded ✦', async () => {
  const app = await launch()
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
    // These four clicks and nothing between them: a fifth step needed anywhere leaves the window unopened.
    await window.getByRole('button', { name: '地方' }).click()
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const place = window.getByRole('region', { name: '模型库' })
    await place.getByRole('tab', { name: '发现' }).click()
    await place.locator('.site-finder').getByRole('button', { name: 'Hugging Face' }).click()
    await opened
    await expect.poll(() => app.windows().some((w) => URL.parse(w.url())?.host === 'huggingface.co')).toBe(true)
  } finally {
    await app.close()
  }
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
    await window.getByRole('button', { name: '地方' }).click()
    await window.getByRole('button', { name: '模型库', exact: true }).click()
    const place = window.getByRole('region', { name: '模型库' })
    await place.getByRole('tab', { name: '发现' }).click()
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

    await bar.getByRole('button', { name: '关闭窗口' }).click()
    await expect.poll(() => app.windows().some((p) => URL.parse(p.url())?.host === 'huggingface.co')).toBe(false)
  } finally {
    await app.close()
  }
})
