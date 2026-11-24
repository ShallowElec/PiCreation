import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { launch, newHome } from './app'

/** A safetensors file of one-byte tensors with these names: enough for the library to tell what it is. */
function safetensors(path: string, names: string[]): void {
  const tensors = Object.fromEntries(names.map((n, i) => [n, { dtype: 'U8', shape: [1], data_offsets: [i, i + 1] }]))
  const header = Buffer.from(JSON.stringify(tensors))
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(header.length))
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, Buffer.concat([length, header, Buffer.alloc(names.length)]))
}

test('importing a folder of model files lists each under its kind, with its family', async () => {
  const folder = join(newHome(), 'my-models')
  safetensors(join(folder, 'sdxl-base.safetensors'), [
    'model.diffusion_model.input_blocks.0.0.weight',
    'model.diffusion_model.label_emb.0.0.weight',
  ])
  safetensors(join(folder, 'loras/film-grain.safetensors'), ['lora_unet_double_blocks_0_img_attn_qkv.lora_down.weight'])
  safetensors(join(folder, 'vae/ae.safetensors'), ['decoder.conv_in.weight', 'encoder.conv_in.weight'])
  const app = await launch()
  try {
    // The native folder dialog cannot be driven, so it answers with the folder at once.
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as unknown as typeof dialog.showOpenDialog
    }, folder)
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '菜单' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    await window.getByRole('button', { name: '模型', exact: true }).click()
    await window.getByRole('button', { name: '导入文件夹…' }).click()
    const group = (title: string) => window.locator('.settings-group', { has: window.locator('h3', { hasText: title }) })
    await expect(group('基础模型').locator('.model')).toContainText(['sdxl-base'])
    await expect(group('基础模型').locator('.model .badge')).toHaveText('SDXL')
    await expect(group('LoRA').locator('.model')).toContainText(['film-grain'])
    await expect(group('LoRA').locator('.model .badge')).toHaveText('Flux')
    await expect(group('VAE').locator('.model')).toContainText(['ae'])
    await expect(group('模型文件夹')).toContainText(folder)
    await expect(group('模型文件夹')).toContainText('3 个模型')
  } finally {
    await app.close()
  }
})
