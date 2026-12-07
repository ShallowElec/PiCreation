import { expect } from '@playwright/test'
import { launch, test } from './app'

/** The built-in agent on a scripted model, as pictures run on the fake backend: each prompt adds one picture it describes. */
const FAKE_AGENT = { PICREATION_FAKE_AGENT: '1' }

test('a prompt to the agent shows a receipt, and undoing its turn takes back the picture it added', async () => {
  const app = await launch(undefined, FAKE_AGENT)
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('/')
    const line = window.getByRole('textbox', { name: '让 Agent 做' })
    await expect(line).toBeFocused()
    // The slash opened the line; it is not part of what is asked.
    await expect(line).toHaveValue('')
    await line.fill('雾中灯塔')
    await line.press('Enter')

    const receipt = window.getByRole('status', { name: 'Agent 这一轮的结果' })
    await expect(receipt).toContainText('已完成')
    await expect(receipt).toContainText('模型花费')
    await expect(window.locator('.node')).toHaveCount(1)

    await receipt.getByRole('button', { name: '撤销这一轮' }).click()
    await expect(window.locator('.node')).toHaveCount(0)
    await expect(receipt.getByRole('button', { name: '已撤销这一轮' })).toBeDisabled()

    await line.press('Escape')
    await expect(line).toHaveCount(0)
  } finally {
    await app.close()
  }
})
