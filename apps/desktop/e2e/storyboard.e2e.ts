import { expect } from '@playwright/test'
import { launch, openCurrentProject, startOf, test } from './app'

test('a scene script becomes editable text shots, then unrun canvas cards that one undo removes together', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    const start = startOf(window)
    await start.getByRole('button', { name: '写剧本', exact: true }).click()

    const editor = window.getByRole('main', { name: '剧本' })
    await editor.getByLabel('场景名称').fill('潮声')
    await editor
      .getByLabel('剧本', { exact: true })
      .fill('人物：阿遥\n场景：海岛码头，黄昏\n阿遥提着录音机跑向灯塔。\n阿遥停下，听见远处的船笛。')
    await editor.getByRole('button', { name: '按行拆分', exact: true }).click()

    const board = window.getByRole('main', { name: '分镜' })
    const shots = board.getByLabel('分镜列表').getByRole('article')
    await expect(shots).toHaveCount(2)
    await expect(shots.getByText('缺参考图', { exact: true })).toHaveCount(2)
    await shots.first().getByRole('button', { name: '详情', exact: true }).click()
    const detail = board.getByRole('complementary', { name: '镜头详情' })
    await expect(detail.getByLabel('人物')).toHaveValue('阿遥')
    await expect(detail.getByLabel('场景')).toHaveValue('海岛码头，黄昏')
    await detail.getByRole('button', { name: '关闭详情' }).click()
    await shots.first().getByLabel('画面').fill('阿遥沿海堤跑向灯塔。')

    await board.getByRole('button', { name: '添加到画布', exact: true }).click()
    await expect(board).toHaveCount(0)
    await expect(editor).toHaveCount(0)
    await expect(window.locator('.frame')).toHaveCount(1)
    const pictures = window.locator('.node.card2d:not(.text)')
    await expect(pictures).toHaveCount(2)
    await expect(window.locator('.node.card2d.text')).toHaveCount(3)
    await pictures.first().click()
    await expect(pictures.first().locator('.prompt-field .card2d-field')).toHaveValue('阿遥沿海堤跑向灯塔，阿遥，海岛码头，黄昏')
    // Reviewing and applying a shot list only creates unrun picture cards.
    await expect(window.locator('.node.card2d.busy')).toHaveCount(0)
    await expect(window.locator('.node.card2d img')).toHaveCount(0)

    await window.keyboard.press('Control+z')
    await expect(window.locator('.frame')).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(0)
    await expect(start).toBeVisible()
    await window.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '分镜', exact: true }).click()
    await expect(shots).toHaveCount(2)
    await expect(shots.first().getByLabel('画面')).toHaveValue('阿遥沿海堤跑向灯塔。')
    await expect(board.getByRole('button', { name: '添加到画布', exact: true })).toBeEnabled()
  } finally {
    await app.close()
  }
})

test('做分镜 on an empty canvas opens 分镜 with one empty shot, whose 画面 takes and keeps what is typed next', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await startOf(window).getByRole('button', { name: '做分镜', exact: true }).click()
    const shots = window.getByRole('main', { name: '分镜' }).getByLabel('分镜列表').getByRole('article')
    await expect(shots).toHaveCount(1)
    await expect(shots.getByLabel('画面')).toBeFocused()
    await window.keyboard.type('阿遥提着录音机跑向灯塔')
    await expect(shots.getByLabel('画面')).toHaveValue('阿遥提着录音机跑向灯塔')
    // Until then the page holds its window open.
    await expect(window.locator('.story-topbar').getByText('已保存', { exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('写剧本 on an empty canvas opens 剧本, which takes what is typed next after the words already there', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const write = startOf(window).getByRole('button', { name: '写剧本', exact: true })
    const script = window.getByRole('main', { name: '剧本' }).getByRole('textbox', { name: '剧本', exact: true })
    await write.click()
    await expect(script).toBeFocused()
    await window.keyboard.type('海边灯塔')
    // A script puts nothing on the canvas by itself, which still begins with 写剧本.
    await window.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '画布', exact: true }).click()
    await write.click()
    await expect(script).toBeFocused()
    await window.keyboard.type('，夜')
    await expect(script).toHaveValue('海边灯塔，夜')
    // Until then the page holds its window open.
    await expect(window.locator('.story-topbar').getByText('已保存', { exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a selection stays in the project after reopening without placing anything on the canvas', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const views = page.getByRole('navigation', { name: '视图' })
    const script = page.getByRole('main', { name: '剧本' })
    const body = script.getByRole('textbox', { name: '剧本', exact: true })
    const passage = '  只听见水声。\n\n有一封信从门下滑进来。'
    await views.getByRole('button', { name: '剧本', exact: true }).click()
    await body.fill(passage)
    await body.press('Control+a')
    await script.getByRole('button', { name: '添加到分镜', exact: true }).click()
    await expect(body).toHaveValue(passage)
    await views.getByRole('button', { name: '画布', exact: true }).click()
    await expect(startOf(page)).toBeVisible()
    await expect(page.locator('.node')).toHaveCount(0)
    await page.reload()
    await openCurrentProject(page)
    await expect(page.locator('.node')).toHaveCount(0)
    await views.getByRole('button', { name: '剧本', exact: true }).click()
    await expect(body).toHaveValue(passage)
    await views.getByRole('button', { name: '分镜', exact: true }).click()
    await expect(page.getByRole('main', { name: '分镜' }).getByRole('textbox', { name: '画面' })).toHaveValue(passage)
  } finally {
    await app.close()
  }
})
