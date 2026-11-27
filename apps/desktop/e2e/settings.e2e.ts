import { expect, test } from '@playwright/test'
import { launch } from './app'

/** Every section of the settings card, in the order its side list shows them. */
const SECTIONS = [
  '通用',
  '外观与动画',
  '新建图片',
  '快捷键',
  '引擎',
  '模型',
  '下载',
  '网站',
  '运行环境',
  'Agent',
  '外部 Agent',
  '插件',
  '存储',
  '分享',
  '远程访问',
  '关于与更新',
]

test('every settings section opens from its entry and shows its heading', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '菜单' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    const card = window.getByRole('dialog', { name: '设置' })
    await expect(card.locator('nav').getByRole('button')).toHaveText(SECTIONS)
    for (const name of SECTIONS) {
      await test.step(name, async () => {
        await card.locator('nav').getByRole('button', { name, exact: true }).click()
        await expect(card.getByRole('heading', { level: 2, name, exact: true })).toBeVisible()
      })
    }
  } finally {
    await app.close()
  }
})
