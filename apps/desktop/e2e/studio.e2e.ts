import { expect } from '@playwright/test'
import { launch, launchAtStart, test, openProjects } from './app'

for (const output of ['图片', '视频']) {
  test(`the studio opens an editable ${output} draft without starting a run`, async () => {
    const app = await launchAtStart()
    try {
      const page = await app.firstWindow()
      await page.getByRole('button', { name: `新建项目：${output}`, exact: true }).click()
      const draft = page.locator('.draft-card')
      await expect(draft.locator('.card2d-line textarea')).toBeFocused()
      await draft.locator('[data-tip="更多设置"]').click()
      await expect(page.getByRole('menuitemradio', { name: output, exact: true })).toBeChecked()
      await expect(page.locator('.node:not(.draft-card)')).toHaveCount(0)
    } finally {
      await app.close()
    }
  })
}

test('the external agent menu opens under its button in the header and leads to connection settings', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const button = page.locator('.frame-header').getByRole('button', { name: '外部 Agent', exact: true })
    await button.click()
    const manage = page.getByRole('button', { name: '接入与管理', exact: true })
    await expect(manage).toBeVisible()
    const [anchor, menu] = await Promise.all([button.boundingBox(), page.locator('.at-work-list').boundingBox()])
    if (!anchor || !menu) throw new Error('The button or its menu disappeared')
    expect(menu.x).toBeLessThan(anchor.x + anchor.width)
    await manage.click()
    await expect(page.getByRole('heading', { name: '外部 Agent', exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('the assistant takes multiline text to the canvas and back without sending it', async () => {
  const app = await launchAtStart(undefined, { PICREATION_FAKE_AGENT: '1' })
  try {
    const page = await app.firstWindow()
    const idea = page.getByRole('textbox', { name: '问小派' })
    await expect(idea).toBeVisible()
    await page.keyboard.press('/')
    await expect(idea).toBeFocused()
    await idea.fill('黄昏的海岸\n远处的灯塔')
    await idea.press('Enter')
    const draft = page.getByRole('textbox', { name: '让 Agent 做' })
    await expect(draft).toBeFocused()
    await expect(draft).toHaveValue('黄昏的海岸\n远处的灯塔')
    await draft.press('Control+End')
    await draft.press('Shift+Enter')
    await page.keyboard.insertText('亮起了灯')
    await draft.press('Escape')
    await openProjects(page)
    await expect(idea).toHaveValue('黄昏的海岸\n远处的灯塔\n亮起了灯')
    await page.getByRole('button', { name: '带到画布' }).click()
    await expect(draft).toHaveValue('黄昏的海岸\n远处的灯塔\n亮起了灯')
    await expect(page.getByRole('button', { name: /^任务结果：Agent/ })).toHaveCount(0)
    await expect(page.locator('.node')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('the project page starts a script, returns to its pages and only appends shots on confirmation', async () => {
  const app = await launchAtStart()
  try {
    const page = await app.firstWindow()
    const open = (name: string) => page.getByRole('button', { name, exact: true }).click()
    const script = page.getByRole('textbox', { name: '剧本', exact: true })
    await open('新建项目：剧本')
    await expect(script).toBeFocused()
    await script.fill('林夏走到海边。')
    await openProjects(page)
    // The project has words now, so this starts another.
    await open('新建项目：分镜')
    await expect(page.locator('.header-project')).toHaveText('未命名项目 2')
    const split = page.getByRole('textbox', { name: '拆分分镜', exact: true })
    await expect(split).toBeFocused()
    const shots = page.getByLabel('分镜列表').getByRole('article')
    await split.fill('海面升起雾。\n\n灯塔亮了。')
    await expect(shots).toHaveCount(0)
    await open('追加到分镜')
    await expect(shots).toHaveCount(2)
    await openProjects(page)
    await expect(page.getByText('停在分镜', { exact: true })).toBeVisible()
    await open('剪辑')
    await expect(page.getByRole('main', { name: '剪辑', exact: true })).toBeVisible()
    await openProjects(page)
    await open('打开「未命名项目」')
    await expect(page.locator('.header-project')).toHaveText('未命名项目')
    await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剧本', exact: true }).click()
    await expect(script).toHaveValue('林夏走到海边。')
  } finally {
    await app.close()
  }
})
