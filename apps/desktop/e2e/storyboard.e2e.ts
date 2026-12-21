import { expect } from '@playwright/test'
import { launch, test } from './app'

test('a scene script becomes editable text shots, then unrun canvas cards that one undo removes together', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    const starters = window.getByRole('region', { name: '从这里开始' })
    await starters.getByRole('button', { name: '写剧本', exact: true }).click()

    const editor = window.getByRole('dialog', { name: '剧本与分镜' })
    await editor.getByLabel('场景名称').fill('潮声')
    await editor
      .getByLabel('剧本', { exact: true })
      .fill('人物：阿遥\n场景：海岛码头，黄昏\n阿遥提着录音机跑向灯塔。\n阿遥停下，听见远处的船笛。')
    await editor.getByRole('button', { name: '按行拆分', exact: true }).click()

    const shots = editor.getByLabel('分镜列表').locator('.story-shot')
    await expect(shots).toHaveCount(2)
    await expect(shots.first().getByLabel('人物')).toHaveValue('阿遥')
    await expect(shots.first().getByLabel('场景')).toHaveValue('海岛码头，黄昏')
    await expect(shots.getByText(/缺参考图/)).toHaveCount(2)
    await shots.first().getByLabel('画面').fill('阿遥沿海堤跑向灯塔。')

    await editor.getByRole('button', { name: '添加到画布', exact: true }).click()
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
    await expect(starters).toBeVisible()
  } finally {
    await app.close()
  }
})
