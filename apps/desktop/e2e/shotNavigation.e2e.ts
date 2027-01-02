import { expect } from '@playwright/test'
import { launch, splitLines, startOf, test } from './app'

test('click, Enter and Space on the clock select the right duration across shots', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await startOf(window).getByRole('button', { name: '写剧本', exact: true }).click()
    const script = window.getByRole('main', { name: '剧本' })
    await script.getByRole('textbox', { name: '剧本', exact: true }).fill('海浪拍打礁石。\n灯塔亮起。')
    await splitLines(window)
    const board = window.getByRole('main', { name: '分镜' })
    const length = board.getByRole('textbox', { name: '时长', exact: true })
    const wall = board.getByRole('button', { name: '总览', exact: true })
    const clock = (number: number) => board.getByRole('button', { name: `编辑镜头 ${number} 时长` })
    await clock(2).click()
    await expect(length).toBeFocused()
    await window.keyboard.type('4s')
    await wall.click()
    await clock(2).press('Enter')
    await expect(length).toBeFocused()
    await window.keyboard.type('5s')
    await expect(length).toHaveValue('5s')
    await wall.click()
    await clock(1).click()
    await expect(length).toBeFocused()
    await window.keyboard.type('2s')
    await wall.click()
    await clock(2).press('Space')
    await expect(length).toBeFocused()
    await expect(length).toHaveValue('5s')
    await window.keyboard.type('6s')
    await wall.click()
    await expect(clock(2)).toHaveText('6s')
    await expect(clock(1)).toHaveText('2s')
  } finally {
    await app.close()
  }
})

test('one undo restores the duration before a continuous drag on the filmstrip', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await startOf(page).getByRole('button', { name: '写剧本', exact: true }).click()
    await page.getByRole('textbox', { name: '剧本', exact: true }).fill('风停了。\n灯亮了。')
    await splitLines(page)
    const board = page.getByRole('main', { name: '分镜' })
    await board.getByRole('button', { name: '单镜', exact: true }).click()
    const strip = board.getByRole('region', { name: '镜头胶片条' })
    const grip = (n: number) => strip.getByRole('spinbutton', { name: `调整镜头 ${n} 时长` })
    await expect(grip(1)).toHaveAttribute('aria-valuenow', '3')
    const box = (await grip(1).boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 80, y, { steps: 8 })
    await page.mouse.move(x + 25, y, { steps: 6 })
    await page.mouse.up()
    await expect(grip(1)).toHaveAttribute('aria-valuenow', '3.5')
    await expect(grip(2)).toHaveAttribute('aria-valuenow', '3')
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await expect(grip(1)).toHaveAttribute('aria-valuenow', '3')
    await expect(grip(2)).toHaveAttribute('aria-valuenow', '3')
  } finally {
    await app.close()
  }
})
