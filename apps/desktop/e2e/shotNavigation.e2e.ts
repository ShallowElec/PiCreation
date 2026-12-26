import { expect } from '@playwright/test'
import { launch, startOf, test } from './app'

test('the clock selects the right duration again on Enter and Space, without closing the details', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await startOf(window).getByRole('button', { name: '写剧本', exact: true }).click()
    const script = window.getByRole('main', { name: '剧本' })
    await script.getByRole('textbox', { name: '剧本', exact: true }).fill('海浪拍打礁石。\n灯塔亮起。')
    await script.getByRole('button', { name: '按行拆分' }).click()
    const board = window.getByRole('main', { name: '分镜' })
    const panel = board.getByRole('complementary', { name: '镜头详情' })
    const length = panel.getByRole('textbox', { name: '时长' })
    const clock = (number: number) => board.getByRole('button', { name: `编辑镜头 ${number} 时长` })
    await panel.getByRole('button', { name: '关闭镜头详情' }).click()
    await clock(2).click()
    await expect(length).toBeFocused()
    await window.keyboard.type('4s')
    await clock(2).press('Enter')
    await expect(length).toBeFocused()
    await window.keyboard.type('5s')
    await expect(length).toHaveValue('5s')
    await clock(1).click()
    await expect(length).toBeFocused()
    await window.keyboard.type('2s')
    await clock(2).press('Space')
    await expect(length).toBeFocused()
    await expect(length).toHaveValue('5s')
    await window.keyboard.type('6s')
    await expect(clock(2)).toHaveText('6s')
    await expect(clock(1)).toHaveText('2s')
  } finally {
    await app.close()
  }
})
