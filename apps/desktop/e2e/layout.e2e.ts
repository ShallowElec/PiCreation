import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type Locator, type Page } from '@playwright/test'
import { draftAt, launch, newHome, node, PROBING, test, TWO_RUNS, openParams } from './app'

const env = { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/backends', import.meta.url)) }
const layout = (card: Locator) => card.getByRole('button', { name: /^布局 \d/ })
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true })
const editor = (page: Page) => page.getByRole('dialog', { name: '画面布局' })

async function draft(page: Page) {
  await draftAt(page, [0.32, 0.3])
  const card = page.locator('.draft-card')
  await card.locator('[data-tip^="模型："]').click()
  await page.getByRole('menuitemradio', { name: 'MOSS-Image SFT' }).click()
  await page.getByRole('menuitemradio', { name: '第二个演示后端' }).click()
  await layout(card).click()
  await expect(editor(page)).toBeVisible()
  return card
}

async function drag(page: Page, box: Locator, start: [number, number], end: [number, number]) {
  const r = await box.boundingBox()
  if (!r) throw new Error('No drawing surface')
  await page.mouse.move(r.x + r.width * start[0], r.y + r.height * start[1])
  await page.mouse.down()
  await page.mouse.move(r.x + r.width * end[0], r.y + r.height * end[1], { steps: 5 })
  await page.mouse.up()
}

test('MOSS boxes survive another engine, a run and a restart, and changing the layout is one undo step', async () => {
  const home = newHome()
  // Only the demo and twin backends should compete for this model, on both launches.
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
  const app = await launch(home, env)
  try {
    const page = await app.firstWindow()
    const card = await draft(page)
    const board = page.locator('.layout-board')
    await button(page, '小派规划').click()
    await expect(editor(page)).toContainText('设置 › Agent')
    await button(page, '返回').click()
    await field(page, '整体描述').fill('海边海报')
    await drag(page, board, [0.8, 0.85], [0.2, 0.35])
    await field(page, '区域描述').fill('一艘帆船')
    await drag(page, board, [0.4, 0.6], [0.5, 0.65])
    await drag(page, board.locator('[data-corner="se"]'), [0.5, 0.5], [-2, -2])
    await button(page, '人物').click()
    await drag(page, board, [0.45, 0.42], [0.6, 0.75])
    await field(page, '区域描述').fill('穿白衣的水手')
    await button(page, '文字').click()
    await drag(page, board, [0.08, 0.04], [0.92, 0.3])
    await button(page, '应用布局').click()
    await expect(field(page, '框内文字')).toBeFocused()
    await field(page, '框内文字').fill('风起\n归航')
    await field(page, '区域描述').fill('粗体，左对齐')
    await button(page, '隐藏区域 2').click()
    await expect(board.locator('.layout-region')).toHaveCount(2)
    await button(page, '应用布局').click()
    await expect(layout(card)).toHaveAccessibleName('布局 2')
    await card.locator('[data-tip^="运行于："]').click()
    await page.getByRole('menuitemradio', { name: '演示引擎', exact: true }).click()
    await expect(layout(card)).toHaveCount(0)
    await card.locator('[data-tip^="运行于："]').click()
    await page.getByRole('menuitemradio', { name: '第二个演示后端' }).click()
    await expect(layout(card)).toHaveAccessibleName('布局 2')
    await card.locator('.card2d-field').press('Enter')
    const made = node(page, '海边海报')
    await expect(made).toBeVisible(TWO_RUNS)
    await layout(made).click()
    await button(page, '显示区域 2').click()
    await button(page, '删除区域 1').click()
    await button(page, '删除区域 2').click()
    await button(page, '应用布局').click()
    await expect(layout(made)).toHaveAccessibleName('布局 1')
    await page.keyboard.press('Control+z')
    await expect(layout(made)).toHaveAccessibleName('布局 2')
  } finally {
    await app.close()
  }
  const reopened = await launch(home, env)
  try {
    const page = await reopened.firstWindow()
    const made = node(page, '海边海报')
    await made.locator('.card2d-media').click()
    await layout(made).click()
    const box = page.locator('.layout-region').first()
    const board = await page.locator('.layout-board').boundingBox()
    const item = await box.boundingBox()
    if (!board || !item) throw new Error('Missing saved box')
    expect((item.x - board.x) / board.width).toBeCloseTo(0.3, 2)
    expect(item.width / board.width).toBeLessThan(0.55)
    await button(page, '显示区域 2').click()
    await expect(page.locator('.layout-region')).toHaveCount(3)
    await button(page, '选择区域 3').click()
    await expect(field(page, '框内文字')).toHaveValue('风起\n归航')
    await button(page, '取消').click()
    await expect(layout(made)).toHaveAccessibleName('布局 2')
  } finally {
    await reopened.close()
  }
})

test('tracing stays local unless image analysis is confirmed, and a plan can be discarded without changing the picture', async () => {
  const app = await launch(newHome(), { ...env, PICREATION_FAKE_AGENT: '1' })
  try {
    const page = await app.firstWindow()
    const sent: unknown[] = []
    page.on('request', (r) => {
      if (r.url().endsWith('/rpc/agentLayout')) sent.push(r.postDataJSON())
    })
    const card = await draft(page)
    await field(page, '整体描述').fill('等到停止')
    await button(page, '小派规划').click()
    await button(page, '发送描述规划').click()
    await expect(editor(page)).toContainText('小派正在规划布局')
    await button(page, '停止').click()
    await expect(field(page, '整体描述')).toHaveValue('等到停止')
    await expect.poll(() => sent.length).toBe(1)
    sent.length = 0
    await field(page, '整体描述').fill('黄昏的灯塔')
    await button(page, '应用布局').click()
    await card.locator('.card2d-field').press('Enter')
    const made = node(page, '黄昏的灯塔')
    await expect(made).toBeVisible(TWO_RUNS)
    // Trace a square picture on a wide board. The boxes must follow its letterboxed position.
    // 比例 is on the card, or in 更多参数 where the card's row has no room for it.
    await openParams(page)
    await page.locator('.node.selected, .inspector').locator('[data-tip^="尺寸 "]').click()
    await page.getByRole('menuitemradio', { name: /1344×768/ }).click()
    await layout(made).click()
    await button(page, '描图底板').click()
    await page.locator('.layout-assets button').first().click()
    await expect(page.getByRole('slider', { name: '底板不透明度' })).toBeVisible()
    await button(page, '看图拆框').click()
    await expect(editor(page)).toContainText('faux-opus')
    await button(page, '返回').click()
    expect(sent).toEqual([])
    await button(page, '小派规划').click()
    await button(page, '发送描述规划').click()
    const preview = editor(page).getByRole('button', { name: /预览草案/ })
    await preview.click()
    expect(sent).toMatchObject([[{ prompt: '黄昏的灯塔' }]])
    expect(sent[0]).not.toMatchObject([{ asset: expect.anything() }])
    await expect(field(page, '整体描述')).toHaveValue('灯塔海报')
    await button(page, '撤销替换').click()
    await expect(field(page, '整体描述')).toHaveValue('黄昏的灯塔')
    await button(page, '看图拆框').click()
    await button(page, '发送图片拆框').click()
    await preview.click()
    expect(sent[1]).toMatchObject([{ prompt: '', asset: expect.any(String) }])
    await expect(field(page, '整体描述')).toHaveValue('从图中提取的构图')
    const surface = await page.locator('.layout-board').boundingBox()
    const subject = await page.locator('.layout-region').first().boundingBox()
    if (!surface || !subject) throw new Error('Missing plan')
    expect(subject.width / surface.height).toBeCloseTo(0.5, 2)
    expect((subject.x - surface.x) / surface.width).toBeCloseTo(0.5 - (0.3 * 768) / 1344, 2)
    await button(page, '移除底板').click()
    await expect(page.locator('.layout-region')).toHaveCount(2)
    await button(page, '取消').click()
    await expect(layout(made)).toHaveAccessibleName('布局 0')
    await expect(page.locator('.node')).toHaveCount(1)
  } finally {
    await app.close()
  }
})
