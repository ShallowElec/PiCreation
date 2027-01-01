import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { draftAt, launch, newHome, node, test } from './app'

test('a model that reads no Chinese says so, and draws from the English 小派 made of it while the card keeps the Chinese', async () => {
  const PICREATION_PLUGIN_DIRS = fileURLToPath(new URL('fixtures/english', import.meta.url))
  const app = await launch(newHome(), { PICREATION_PLUGIN_DIRS, PICREATION_FAKE_AGENT: '1' })
  const lines: string[] = []
  app.process().stdout?.on('data', (chunk: Buffer) => lines.push(...chunk.toString().split('\n')))
  try {
    const window = await app.firstWindow()
    await draftAt(window, [0.3, 0.2])
    const card = window.locator('.draft-card')
    await card.locator('.card2d-field').fill('灯塔')
    await expect(card.getByText('看不懂中文提示词')).toHaveCount(0)
    await card.locator('[data-tip^="模型："]').click()
    await window.getByRole('menuitemradio', { name: 'Reads English' }).click()
    await expect(card.getByText('Reads English 看不懂中文提示词')).toBeVisible()
    await card.getByRole('button', { name: '翻译成英文', exact: true }).click()
    await expect(card.getByRole('region', { name: '发送的英文' })).toHaveText('a lighthouse by the sea, number 1')
    await expect(card.getByText('看不懂中文提示词')).toHaveCount(0)
    await card.locator('.card2d-field').press('Enter')
    const made = node(window, '灯塔')
    await expect(made).toBeVisible()
    await expect.poll(() => lines).toContain('[test.reader] drew "a lighthouse by the sea, number 1"')
    await made.click()
    await expect(made.locator('.prompt-field .card2d-field')).toHaveValue('灯塔')
    // Other words, kept as their field is left, have no English yet.
    const field = window.locator('.node.selected .prompt-field .card2d-field')
    await field.fill('雪夜')
    await field.blur()
    await expect(window.locator('.node.selected').getByText('看不懂中文提示词')).toBeVisible()
  } finally {
    await app.close()
  }
})
