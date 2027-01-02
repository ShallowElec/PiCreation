import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { draftAt, launch, newHome, node, openCard, startOf, test } from './app'

const PICREATION_PLUGIN_DIRS = fileURLToPath(new URL('fixtures/english', import.meta.url))

test('Enter on the first picture waits for 小派 instead of sending Chinese to an English-only model', async () => {
  const app = await launch(newHome(), { PICREATION_PLUGIN_DIRS, PICREATION_FAKE_AGENT: '1' })
  const answer = Promise.withResolvers<void>()
  try {
    const window = await app.firstWindow()
    const start = startOf(window)
    const field = start.getByRole('textbox', { name: '提示词', exact: true })
    await app.context().route('**/rpc/agentTranslate', async (route) => {
      await answer.promise
      await route.continue()
    })
    await field.fill('灯塔')
    await start.locator('[data-tip^="模型："]').click()
    await window.getByRole('menuitemradio', { name: 'Reads English' }).click()
    await expect(start.getByText('Reads English 看不懂中文提示词')).toBeVisible()
    await start.getByRole('button', { name: '翻译成英文', exact: true }).click()
    await expect(start.getByText('小派正在翻译')).toBeVisible()
    await field.press('Enter')
    await expect(window.getByText('小派正在翻译，请在翻译完成后再生成')).toBeVisible()
    await expect(window.locator('.node')).toHaveCount(0)
    answer.resolve()
    await expect(start.getByRole('region', { name: '发送的英文' })).toHaveText('a lighthouse by the sea, number 1')
    await field.press('Enter')
    const made = node(window, '灯塔')
    await expect(made).toBeVisible()
    await openCard(made)
    await expect(window.locator('.node.selected .prompt-field .card2d-field')).toHaveValue('灯塔')
  } finally {
    answer.resolve()
    await app.close()
  }
})

test('a model that reads no Chinese says so, and draws from the English 小派 made of it while the card keeps the Chinese', async () => {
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
    await openCard(made)
    await expect(made.locator('.prompt-field .card2d-field')).toHaveValue('灯塔')
    // The notice must be there before Enter can commit and run in one keypress.
    const field = window.locator('.node.selected .prompt-field .card2d-field')
    await field.fill('雪夜')
    await expect(field).toBeFocused()
    await expect(window.locator('.node.selected').getByText('看不懂中文提示词')).toBeVisible()
    await expect(window.locator('.node.selected').getByRole('region', { name: '发送的英文' })).toHaveCount(0)
    await field.blur()
    await expect(window.locator('.node.selected').getByText('看不懂中文提示词')).toBeVisible()
  } finally {
    await app.close()
  }
})
