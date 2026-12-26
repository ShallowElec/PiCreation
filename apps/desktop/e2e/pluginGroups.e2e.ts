import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { launch, newHome, test, unfoldPlaces } from './app'

test('a search finds disabled plugins outside the chosen category and going back keeps the filtered list', async () => {
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  // No local engine probes. The disabled platform has no live backend to identify it either.
  const disabledPlugins = [
    'picreation.a1111',
    'picreation.backend-diffusers',
    'picreation.backend-moss',
    'picreation.backend-onnx',
    'picreation.backend-sdcpp',
    'picreation.comfyui',
    'picreation.diffusion-servers',
    'picreation.openai',
  ]
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins }))
  const app = await launch(home)
  try {
    const page = await app.firstWindow()
    await unfoldPlaces(page)
    await page.locator('.unfold').getByRole('button', { name: '插件', exact: true }).click()
    const installed = page.getByRole('tabpanel', { name: '已安装' })
    const nav = installed.getByRole('navigation', { name: '插件分类' })
    const cloud = nav.getByRole('button', { name: '云端平台' })
    const search = installed.getByRole('searchbox', { name: '搜索插件' })
    const openai = installed.getByRole('button', { name: 'OpenAI', exact: true })
    const comfy = installed.getByRole('button', { name: 'ComfyUI', exact: true })
    await cloud.click()
    await expect(openai).toBeVisible()
    await expect(comfy).toHaveCount(0)
    await search.fill('picreation.comfyui')
    await expect(installed.getByRole('heading', { name: '推理服务' })).toBeVisible()
    await expect(installed.getByRole('switch', { name: '启用「ComfyUI」' })).toHaveAttribute('aria-checked', 'false')
    await comfy.click()
    await expect(page.locator('.plugin-page')).toBeVisible()
    await expect(page.locator('.plugins-place')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(search).toHaveValue('picreation.comfyui')
    await expect(comfy).toBeVisible()
    await search.clear()
    await expect(cloud).toHaveAttribute('aria-pressed', 'true')
    await expect(openai).toBeVisible()
    await expect(comfy).toHaveCount(0)
  } finally {
    await app.close()
  }
})
