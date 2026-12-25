import { expect } from '@playwright/test'
import { launch, startOf, test } from './app'

const dockStill = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN4EBQEAAOaAYXYH7PuAAAAAElFTkSuQmCC', 'base64')
const lighthouseStill = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPwWJkFAAKYAVyZQEkNAAAAAElFTkSuQmCC',
  'base64',
)

test('exports a two-shot episode with inspected previews after switching episodes', async () => {
  test.setTimeout(90_000)
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800))
    const views = page.getByRole('navigation', { name: '视图' })

    await startOf(page).getByRole('button', { name: '写剧本', exact: true }).click()
    const script = page.getByRole('main', { name: '剧本' })
    await page.getByRole('button', { name: '外部 Agent', exact: true }).click()
    await page.getByRole('button', { name: '接入与管理', exact: true }).click()
    await page.getByRole('region', { name: '设置', exact: true }).getByRole('button', { name: '返回', exact: true }).click()
    await script.getByLabel('场景名称').fill('第一集 · 码头')
    await script.getByLabel('剧本', { exact: true }).fill('阿遥在码头听见船笛。\n她握紧录音机，跑向灯塔。')
    await script.getByRole('button', { name: '按行拆分', exact: true }).click()

    const board = page.getByRole('main', { name: '分镜' })
    const shots = board.getByLabel('分镜列表').getByRole('article')
    await expect(shots).toHaveCount(2)
    await shots.nth(0).getByLabel('画面').fill('码头上的阿遥')
    await shots.nth(1).getByLabel('画面').fill('灯塔前的阿遥')

    await views.getByRole('button', { name: '剪辑', exact: true }).click()
    const editor = page.getByRole('main', { name: '剪辑' })
    // The cut has the storyboard's shots by itself.
    await expect(editor.locator('.film-video')).toHaveCount(2)
    await expect(editor.locator('.film-video').first()).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await editor.getByRole('button', { name: '播放', exact: true }).click()
    await expect(editor.getByRole('button', { name: '暂停', exact: true })).toBeVisible()
    await editor.getByRole('button', { name: '暂停', exact: true }).click()
    await editor.locator('.film-video').last().click()
    const inspector = editor.getByRole('complementary', { name: '检视器' })
    await expect(inspector).toBeVisible()

    await page.locator('button.header-project').click()
    await page.getByRole('button', { name: '新建剧集', exact: true }).click()
    await page.getByLabel('剧集名称').fill('第 2 集')
    await page.getByRole('button', { name: '创建', exact: true }).click()
    await expect(page.getByRole('button', { name: '第 2 集', exact: true })).toBeVisible()
    await expect(inspector).toBeHidden()
    await expect(editor.locator('.film-video')).toHaveCount(0)
    await views.getByRole('button', { name: '剧本', exact: true }).click()
    const secondScript = page.getByRole('main', { name: '剧本' })
    await secondScript.getByLabel('剧本', { exact: true }).fill('第二集独立剧本。')
    await expect(secondScript.getByLabel('剧本', { exact: true })).toHaveValue('第二集独立剧本。')
    await views.getByRole('button', { name: '剪辑', exact: true }).click()
    const episode = page.locator('.header-episode')
    await episode.click()
    await page.getByRole('menuitemradio', { name: '第 1 集', exact: true }).click()
    await expect(episode).toHaveText('第 1 集')
    await expect(editor.locator('.film-video')).toHaveCount(2)

    await editor.getByRole('button', { name: /镜待补画面$/ }).click()
    await page.getByRole('button', { name: '设定与素材', exact: true }).click()
    const library = page.getByRole('complementary', { name: '素材与设定' })
    const upload = library.locator('input[type=file]')
    await upload.setInputFiles({ name: 'dock.png', mimeType: 'image/png', buffer: dockStill })
    await library.getByRole('button', { name: '填入镜头', exact: true }).last().click()
    await expect(editor.getByRole('button', { name: '1 镜待补画面', exact: true })).toBeVisible()
    await editor.getByRole('button', { name: /镜待补画面$/ }).click()
    await library.getByRole('button', { name: '素材', exact: true }).click()
    await upload.setInputFiles({ name: 'lighthouse.png', mimeType: 'image/png', buffer: lighthouseStill })
    await library.getByRole('button', { name: '填入镜头', exact: true }).last().click()
    await expect(editor.getByRole('button', { name: /镜待补画面$/ })).toHaveCount(0)

    await views.getByRole('button', { name: '画布', exact: true }).click()
    await expect(page.locator('.rail')).toBeVisible()
    // Each page has a panel of its own.
    await page.getByRole('button', { name: '设定与素材', exact: true }).click()
    await library.getByRole('button', { name: '展开管理器', exact: true }).click()
    await expect(page.locator('.rail')).toBeHidden()
    await library.getByRole('button', { name: '收起管理器', exact: true }).click()
    await expect(page.locator('.rail')).toBeVisible()
    await views.getByRole('button', { name: '剪辑', exact: true }).click()

    await editor.getByRole('button', { name: '导出', exact: true }).click()
    const exportDialog = page.getByRole('dialog', { name: '导出成片' })
    await expect(exportDialog).toBeVisible()
    await expect(exportDialog.getByText('正在检查媒体与导出条件…')).toHaveCount(0)
    const exportButton = exportDialog.getByRole('button', { name: '导出', exact: true })
    await expect(exportDialog.getByRole('alert')).toHaveCount(0)
    await expect(exportButton).toBeEnabled()
    await exportButton.click()

    const inspection = exportDialog.getByRole('region', { name: '导出验片' })
    // The film is encoded and looked through first, which takes a slow runner longer than the five seconds of a step.
    await expect(inspection).toBeVisible({ timeout: 30_000 })
    await expect(exportDialog.getByRole('alert')).toHaveCount(0)
    await expect(inspection).toContainText('尺寸1920 × 1080时长0:06帧率24 fps声音无')
    const previews = inspection.getByRole('region', { name: '首中尾帧' }).getByRole('img')
    await expect(previews).toHaveCount(3)
    await expect(previews.first()).toHaveAttribute('alt', '首帧')
    await expect(previews.nth(1)).toHaveAttribute('alt', '中间帧')
    await expect(previews.nth(2)).toHaveAttribute('alt', '尾帧')
    await expect
      .poll(() =>
        previews.evaluateAll((images) =>
          images.every((image) => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0),
        ),
      )
      .toBe(true)
    await expect(inspection.getByText('未检测到黑场。', { exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})
