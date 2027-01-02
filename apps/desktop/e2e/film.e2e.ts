import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type ElectronApplication, type Locator } from '@playwright/test'
import { launch, newHome, splitLines, startOf, test } from './app'

const dockStill = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN4EBQEAAOaAYXYH7PuAAAAAElFTkSuQmCC', 'base64')
const lighthouseStill = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPwWJkFAAKYAVyZQEkNAAAAAElFTkSuQmCC',
  'base64',
)

async function twoStills(app: ElectronApplication) {
  const page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800))
  await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剪辑', exact: true }).click()
  const editor = page.getByRole('main', { name: '剪辑' })
  const button = (name: string) => editor.getByRole('button', { name, exact: true })
  await button('导入素材').click()
  const library = page.getByRole('complementary', { name: '素材与设定' })
  const upload = library.locator('input[type=file]')
  await upload.setInputFiles({ name: 'dock.png', mimeType: 'image/png', buffer: dockStill })
  await button('追加到末尾').click()
  await button('下一个切点').click()
  await upload.setInputFiles({ name: 'lighthouse.png', mimeType: 'image/png', buffer: lighthouseStill })
  await library.getByRole('button', { name: /^选段 lighthouse/ }).click()
  await button('插入').click()
  await expect(editor.getByRole('button', { name: /lighthouse.*72 帧/ })).toBeVisible()
  await button('关闭素材与设定').click()
  return { page, editor, button }
}

/** Brings `tool` of 「AI 工具」, which is open, into hand. */
async function chooseTool(editor: Locator, part: string, tool: string) {
  await editor.getByRole('group', { name: 'AI 工具分类' }).getByRole('button', { name: part }).click()
  await editor.getByRole('group', { name: part, exact: true }).getByRole('button', { name: tool, exact: true }).click()
}

async function openTool(editor: Locator, part: string, tool: string) {
  await editor.getByRole('button', { name: 'AI 工具', exact: true }).click()
  await chooseTool(editor, part, tool)
}

test('asks for missing text, then reads an unsplit script from the page without a paste into chat', async () => {
  const app = await launch(undefined, { PICREATION_FAKE_AGENT: '1' })
  try {
    const page = await app.firstWindow()
    await startOf(page).getByRole('button', { name: '写剧本', exact: true }).click()
    const script = page.getByRole('main', { name: '剧本' }).getByLabel('剧本', { exact: true })
    await script.blur()
    await page.keyboard.press('/')
    const line = page.getByRole('textbox', { name: '对小派说' })
    const talk = page.locator('.ask-panel .talk')
    await line.fill('演示读取剧本')
    await line.press('Enter')
    await expect(talk).toContainText('待补充')
    await script.fill('远处的雾笛响了两声。')
    await script.blur()
    if (!(await line.isVisible())) await page.keyboard.press('/')
    await line.fill('演示读取剧本')
    await line.press('Enter')
    await expect(talk).toContainText('剧本原文：远处的雾笛响了两声。')
  } finally {
    await app.close()
  }
})

test('reviews two independent agent changes on the timeline and keeps the original framing of one shot', async () => {
  const app = await launch(undefined, { PICREATION_FAKE_AGENT: '1' })
  try {
    const { page, editor } = await twoStills(app)
    await page.keyboard.press('/')
    const field = page.getByRole('textbox', { name: '对小派说' })
    await page.getByRole('button', { name: '剪辑先审后改' }).click()
    await field.fill('演示局部剪辑')
    await field.press('Enter')
    const panel = editor.getByRole('complementary', { name: '小派改动' })
    await expect(panel).toContainText('突出灯塔')
    await expect(field).toHaveCount(0)
    await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剧本', exact: true }).click()
    await expect(page.getByRole('main', { name: '剧本' })).toBeVisible()
    // Folded off the changes, it does not come back by itself.
    await page.getByRole('button', { name: /问小派$/ }).click()
    await page.getByRole('button', { name: /^跟随小派/ }).click()
    await expect(panel).toContainText('突出灯塔')
    await panel.getByRole('checkbox', { name: '接受第 2 组' }).uncheck()
    await panel.getByRole('button', { name: '预览所选' }).click()
    await expect(panel.getByRole('group', { name: '剪辑预览' })).toBeVisible()
    await panel.getByRole('button', { name: '接受所选并继续' }).click()
    await expect(panel.getByRole('heading', { name: '小派改动 · 已应用 1/2 组' })).toBeVisible()
    await panel.getByRole('button', { name: '检视 dock' }).click()
    const scale = editor.getByRole('spinbutton', { name: '画面缩放', exact: true })
    await expect(scale).toHaveValue('120')
    await editor.getByRole('button', { name: /lighthouse.*72 帧/ }).click()
    await expect(scale).toHaveValue('100')
  } finally {
    await app.close()
  }
})

test('reopens a private boxed note and replays only the chosen edit with the director’s reason', async () => {
  const home = newHome()
  const options = { PICREATION_FAKE_AGENT: '1' }
  let app = await launch(home, options)
  try {
    const { page, editor } = await twoStills(app)
    await page.keyboard.press('/')
    await page.getByRole('button', { name: '剪辑先审后改' }).click()
    const prompt = page.getByRole('textbox', { name: '对小派说' })
    await prompt.fill('演示局部剪辑')
    await prompt.press('Enter')
    const changes = editor.getByRole('complementary', { name: '小派改动' })
    await changes.getByRole('checkbox', { name: '接受第 2 组' }).uncheck()
    await changes.getByRole('textbox', { name: '决定理由' }).fill('保留第二镜的留白')
    await changes.getByRole('button', { name: '接受所选并继续' }).click()
    await expect(changes.getByRole('heading', { name: '小派改动 · 已应用 1/2 组' })).toBeVisible()
    await editor.getByRole('button', { name: '批注', exact: true }).click()
    const review = editor.getByRole('complementary', { name: '批注', exact: true })
    await review.getByRole('button', { name: '框选批注' }).click()
    await editor.getByRole('button', { name: '框选画面区域' }).press('Enter')
    await review.getByRole('textbox', { name: '批注内容' }).fill('灯塔的光暗一些')
    await review.getByRole('button', { name: '添加批注' }).click()
    await expect(review.getByRole('list', { name: '批注', exact: true })).toContainText('框选')
    await app.close()
    app = await launch(home, options)
    const reopened = await app.firstWindow()
    await reopened.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剪辑', exact: true }).click()
    await reopened.getByRole('button', { name: '批注', exact: true }).click()
    const panel = reopened.getByRole('complementary', { name: '批注', exact: true })
    await panel.getByRole('button', { name: /定位批注 .*灯塔的光暗一些/ }).click()
    await expect(reopened.locator('.film-box-area')).toBeVisible()
    await panel.getByRole('button', { name: '只看改动' }).click()
    await expect(panel).toContainText('保留第二镜的留白')
    await panel.getByRole('button', { name: '回放改动' }).click()
    for (const name of ['对比原版', '对比改后']) {
      const side = panel.getByRole('button', { name })
      await side.click()
      await expect(side).toHaveAttribute('aria-pressed', 'true')
    }
    await expect(panel.getByRole('button', { name: /循环改动/ })).toHaveAttribute('aria-pressed', 'true')
    await panel.getByRole('button', { name: '下一处' }).click()
    await expect(panel).toContainText('未采用的提案')
  } finally {
    await app.close()
  }
})

test('resolves a request to keep the original against the selected shot rather than undoing all the agent work', async () => {
  const app = await launch(undefined, { PICREATION_FAKE_AGENT: '1' })
  try {
    const { page, editor } = await twoStills(app)
    await page.keyboard.press('/')
    const field = page.getByRole('textbox', { name: '对小派说' })
    await field.fill('演示局部剪辑')
    await field.press('Enter')
    await expect(page.getByRole('button', { name: /^明细：/ })).toBeVisible()
    await expect(page.getByRole('button', { name: '查看剪辑改动' })).toBeVisible()
    await editor.getByRole('button', { name: /dock.*72 帧/ }).click()
    const scale = editor.getByRole('spinbutton', { name: '画面缩放', exact: true })
    await expect(scale).toHaveValue('120')
    await page.keyboard.press('/')
    await field.fill('这个镜头保留原版，其他继续')
    await expect(page.locator('.agent-correction')).toContainText('dock')
    await field.press('Enter')
    await expect(scale).toHaveValue('100')
    await editor.getByRole('button', { name: /lighthouse.*72 帧/ }).click()
    await expect(scale).toHaveValue('140')
  } finally {
    await app.close()
  }
})

test('applies the local directing instruction as an editable cut without silently changing protected timing', async () => {
  const app = await launch()
  try {
    const { editor, button } = await twoStills(app)
    await openTool(editor, '生成', '导演')
    await editor.getByLabel('导演意图', { exact: true }).fill('节奏紧凑，别动第一镜')
    await button('本地预览意图剪辑').click()
    const preview = editor.getByRole('dialog', { name: '预览', exact: true })
    await expect(preview).toContainText('收紧节奏')
    await expect(editor.getByRole('button', { name: /lighthouse.*72 帧/ })).toBeVisible()
    await preview.getByRole('button', { name: '应用到当前剪辑' }).click()
    await expect(editor.getByRole('button', { name: /dock.*72 帧/ })).toBeVisible()
    await expect(editor.getByRole('button', { name: /lighthouse.*72 帧/ })).toHaveCount(0)
    await expect(editor.getByRole('button', { name: /lighthouse.*帧/ })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('traces a script passage through the cut and returns to that exact line', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await startOf(page).getByRole('button', { name: '写剧本', exact: true }).click()
    const script = page.getByRole('main', { name: '剧本' })
    const text = script.getByRole('textbox', { name: '剧本', exact: true })
    const second = '灯塔亮起。'
    await text.fill(`海浪拍打礁石。\n${second}`)
    await splitLines(page)
    await expect(page.getByRole('main', { name: '分镜' })).toBeVisible()
    await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剪辑', exact: true }).click()
    const editor = page.getByRole('main', { name: '剪辑' })
    await openTool(editor, '生成', '导演')
    await editor.getByText('改动影响与局部更新', { exact: true }).click()
    await editor.getByRole('combobox', { name: '改动来源' }).selectOption({ label: `剧本 · 第 2 行 · ${second}` })
    const links = editor.getByRole('list', { name: '关联项' })
    await expect(links).toContainText('分镜 2')
    await expect(links).not.toContainText('海浪拍打礁石')
    await links.getByRole('button', { name: `查看剧本 ${second}` }).click()
    await expect(text).toBeFocused()
    await expect.poll(() => text.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe(second)
  } finally {
    await app.close()
  }
})

test('previews a chapter in Production and exposes its accepted range on the editable timeline', async () => {
  const app = await launch()
  try {
    const { editor, button } = await twoStills(app)
    await openTool(editor, '批量', '章节')
    await button('新建章节').click()
    await editor.getByLabel('章节或标记名称').fill('进港')
    await editor.getByLabel('起始帧', { exact: true }).fill('0')
    await editor.getByLabel('末帧（含）', { exact: true }).fill('71')
    await button('预览添加章节').click()
    const preview = editor.getByRole('dialog', { name: '预览', exact: true })
    const chapter = editor.getByRole('button', { name: /定位章节 .*进港/ })
    await expect(preview).toBeVisible()
    await expect(chapter).toHaveCount(0)
    await preview.getByRole('button', { name: '应用到当前剪辑' }).click()
    await expect(chapter).toBeVisible()
    await chapter.click()
    await expect(editor.getByRole('group', { name: '章节导航' })).toContainText('进港')
    await expect(editor.getByRole('button', { name: /dock.*72 帧/ })).toBeVisible()
    await chooseTool(editor, '批量', '导入导出')
    await editor.getByLabel('分段方式').selectOption('chapter')
    await expect(editor.getByLabel('导出分段')).toContainText(/进港.*72 帧/)
    await button('导出 OTIO 交接包').click()
    const dialog = editor.page().getByRole('dialog', { name: '导出成片' })
    await expect(dialog.getByRole('button', { name: '交接包', exact: true })).toHaveAttribute('aria-pressed', 'true')
  } finally {
    await app.close()
  }
})

test('saves local director findings and shows the limit and manual decisions before an automatic repair', async () => {
  const app = await launch()
  try {
    const { editor, button } = await twoStills(app)
    await openTool(editor, '生成', '导演')
    await editor.getByRole('checkbox', { name: '标记叙事问题' }).check()
    await button('分析叙事与情绪').click()
    const preview = editor.getByRole('dialog', { name: '预览', exact: true })
    await expect(preview).toContainText('按成片顺序 2 镜')
    await preview.getByRole('button', { name: '保存审片结果' }).click()
    await chooseTool(editor, '修整', '审片')
    await button('全选待修复').click()
    await editor.getByLabel('修复轮数上限').selectOption('2')
    await button('查看修复计划').click()
    const plan = editor.getByRole('dialog', { name: '修复计划' })
    await expect(plan).toContainText('最多 2 轮')
    await expect(plan).toContainText('不自动补写或调换镜头')
    await plan.getByRole('button', { name: '确认并执行修复' }).click()
    await expect(preview).toContainText('没有需要应用的改动')
    await expect(editor.getByRole('button', { name: /lighthouse.*72 帧/ })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('pre-renders an ordered stack on demand, plays the cached file and hands off editable original media', async () => {
  const home = newHome()
  const folder = mkdtempSync(join(home, 'handoff-'))
  const app = await launch(home)
  try {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] })
    }, folder)
    const { editor, page, button } = await twoStills(app)
    await editor.locator('.film-video').first().click()
    const inspector = editor.getByRole('complementary', { name: '检视器' })
    await inspector.getByRole('button', { name: '效果与遮罩' }).click()
    const add = inspector.getByLabel('添加效果', { exact: true })
    await add.selectOption('flipX')
    await add.selectOption('lut')
    await inspector.getByRole('button', { name: /上移效果 2 · LUT/ }).click()
    await inspector.getByRole('button', { name: /停用效果 2 · 水平翻转/ }).click()
    await expect(inspector.getByRole('button', { name: /启用效果 2 · 水平翻转/ })).toBeVisible()
    await button('预览缓存').click()
    const cache = page.getByRole('dialog', { name: '预览缓存' })
    await cache.getByRole('button', { name: '预渲染整片' }).click()
    await expect(cache.getByRole('button', { name: '重建预渲染' })).toBeEnabled({ timeout: 30_000 })
    await cache.getByRole('button', { name: '关闭预览缓存' }).click()
    await button('播放').click()
    const rendered = editor.getByRole('region', { name: '节目监视器' }).locator('video')
    await expect(rendered).toHaveAttribute('src', /film-cache\//)
    await expect.poll(() => rendered.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(0)
    await button('暂停').click()
    await button('导出').click()
    const dialog = page.getByRole('dialog', { name: '导出成片' })
    const modes = dialog.getByRole('navigation', { name: '导出方式' })
    const top = async () => Math.round((await modes.boundingBox())!.y)
    const initial = await top()
    for (const name of ['批量导出', '素材引用', '交接包']) {
      const tab = modes.getByRole('button', { name })
      await tab.click()
      await expect(tab).toHaveAttribute('aria-pressed', 'true')
      expect(await top()).toBe(initial)
    }
    await expect(dialog.getByText(/未剪入成片的内容也会交付/)).toBeVisible()
    await dialog.getByRole('button', { name: '保存 ZIP' }).click()
    // The exporter reserves an empty file under the final name before publishing the complete archive.
    await expect(dialog.getByRole('status').filter({ hasText: '已保存' })).toContainText(/\.zip$/)
    const zip = readdirSync(folder).find((name) => name.endsWith('.zip'))
    expect(zip).toBeTruthy()
    const file = readFileSync(join(folder, zip!))
    expect(file.includes('.otio')).toBe(true)
    expect(file.includes(dockStill)).toBe(true)
    expect(file.includes(lighthouseStill)).toBe(true)
    expect(file.includes('film-cache/')).toBe(false)
  } finally {
    await app.close()
  }
})

async function spokenCut(app: ElectronApplication) {
  const scene = await twoStills(app)
  const { button, editor } = scene
  await button('剪辑设置').click()
  await editor
    .getByLabel('字幕内容', { exact: true })
    .fill('1\n00:00:00,000 --> 00:00:01,000\n船来了\n\n2\n00:00:03,000 --> 00:00:04,000\n灯亮了')
  await button('检查字幕').click()
  await button('导入').click()
  await expect(editor.getByText('已追加 2 条')).toBeVisible()
  await openTool(editor, '修整', '文本')
  return scene
}

test('previews a transcript edit without writing and cuts picture time as well as the selected words', async () => {
  const app = await launch()
  try {
    const { editor, button } = await spokenCut(app)
    const words = editor.getByRole('checkbox', { name: /^选择字幕 .*船来了/ })
    const original = editor.getByRole('button', { name: /dock.*72 帧/ })
    await words.check()
    await button('预览删除').click()
    const preview = editor.getByRole('dialog', { name: '预览', exact: true })
    await expect(preview.getByRole('slider', { name: '方案播放头' })).toBeVisible()
    await expect(original).toBeVisible()
    await preview.getByRole('button', { name: '返回' }).click()
    await expect(original).toBeVisible()
    await words.check()
    await button('预览删除').click()
    await button('应用到当前剪辑').click()
    await expect(editor.getByRole('button', { name: /dock.*48 帧/ })).toBeVisible()
    await expect(words).toHaveCount(0)
    await expect(editor.getByRole('checkbox', { name: /^选择字幕 .*灯亮了/ })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('keeps translations editable after consent and applies both languages to the current version', async () => {
  const app = await launch(undefined, { PICREATION_FAKE_AGENT: '1' })
  try {
    const { page, editor, button } = await spokenCut(app)
    const sent: unknown[] = []
    page.on('request', (request) => {
      if (request.url().endsWith('/rpc/agentFilmAssist')) sent.push(request.postDataJSON()[0].task)
    })
    await chooseTool(editor, '生成', '配音')
    await editor.getByRole('checkbox', { name: '选择第 1 句' }).check()
    await editor.getByRole('checkbox', { name: '选择第 2 句' }).uncheck()
    await editor.getByRole('textbox', { name: '目标语言' }).fill('英语')
    await button('翻译空白句').click()
    const consent = editor.getByRole('dialog', { name: '发送确认' })
    await expect(consent).toContainText('船来了')
    await expect(consent).not.toContainText('灯亮了')
    await consent.getByRole('button', { name: '返回' }).click()
    expect(sent).toEqual([])
    await button('翻译空白句').click()
    await button('确认发送台词').click()
    const translated = editor.getByRole('textbox', { name: '第 1 句译文' })
    await expect(translated).toHaveValue('Line 1')
    expect(sent).toMatchObject([{ type: 'translate', ids: [expect.any(String)], language: '英语' }])
    await translated.fill('The boat is here.')
    await button('预览字幕').click()
    await button('应用到当前剪辑').click()
    await chooseTool(editor, '修整', '文本')
    await expect(editor.getByRole('checkbox', { name: /船来了.*The boat is here/ })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('searches locally before sharing one chosen visual and makes a trailer without replacing the active edit', async () => {
  const app = await launch(undefined, { PICREATION_FAKE_AGENT: '1' })
  try {
    const { page, editor, button } = await twoStills(app)
    const sent: unknown[] = []
    page.on('request', (request) => {
      if (request.url().endsWith('/rpc/agentFilmAssist')) sent.push(request.postDataJSON()[0].task)
    })
    await openTool(editor, '生成', '素材')
    await editor.getByRole('searchbox', { name: '搜索项目素材' }).fill('dock')
    await editor.getByRole('checkbox', { name: /^画面样本 dock/ }).check()
    await button('小派查找画面').click()
    await expect(editor.getByRole('dialog', { name: '发送确认' })).toContainText('dock')
    expect(sent).toEqual([])
    await button('确认发送画面').click()
    await expect(editor.getByText(/看见蓝色的海/)).toBeVisible()
    expect(sent).toMatchObject([{ type: 'vision', refs: [expect.any(String)], query: 'dock' }])
    await chooseTool(editor, '生成', '预告片')
    const versions = editor.getByLabel('剪辑版本', { exact: true })
    const original = await versions.inputValue()
    await editor.getByLabel('目标时长（秒）', { exact: true }).fill('2')
    await button('预览预告片').click()
    await button('新建预告片').click()
    await expect(versions.locator('option')).toHaveCount(2)
    await expect(versions).toHaveValue(original)
    await button('对比版本').click()
    await expect(editor.getByRole('group', { name: '版本对比' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('plans a local repair before writing and sends a continuity sheet only on explicit consent', async () => {
  const app = await launch(undefined, { PICREATION_FAKE_AGENT: '1' })
  try {
    const { page, editor, button } = await twoStills(app)
    const sent: string[] = []
    page.on('request', (r) => {
      if (r.url().endsWith('/rpc/agentContinuity')) sent.push(r.url())
    })
    await openTool(editor, '修整', '质检')
    await button('本地质检').click()
    const match = editor.getByRole('button', { name: /^定位 .*RGB/ })
    await expect(match).toBeVisible()
    await match.click()
    await expect(editor.getByRole('slider', { name: '播放头', exact: true })).toHaveAttribute('aria-valuenow', '72')
    await button('修复全部').click()
    await expect(editor.getByRole('heading', { name: /修复计划/ })).toBeVisible()
    await button('返回').click()
    await expect(match).toBeVisible()
    await button('修复全部').click()
    await button('确认本地修复').click()
    await expect(editor.getByRole('status').filter({ hasText: /项已修改，待复核/ })).toBeVisible()
    await button('小派看画面').click()
    await expect(editor.getByText(/faux-opus/)).toBeVisible()
    await button('返回').click()
    expect(sent).toEqual([])
    await button('小派看画面').click()
    await button('确认发送画面').click()
    const issue = /两个镜头中的外套颜色不同/
    await expect(editor.getByRole('button', { name: /^定位 两个镜头中的外套颜色不同/ })).toBeVisible()
    expect(sent).toHaveLength(1)
    await editor.getByRole('button', { name: /^忽略 两个镜头中的外套颜色不同/ }).click()
    await expect(editor.getByRole('button', { name: issue })).toHaveCount(0)
    await editor.getByLabel('问题状态').selectOption('ignored')
    await expect(editor.getByRole('button', { name: /^恢复 两个镜头中的外套颜色不同/ })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('keeps the active edit while comparing alternate cuts, and scopes the prompt to a marked picture without sending it', async () => {
  const app = await launch(undefined, { PICREATION_FAKE_AGENT: '1' })
  try {
    const { page, editor, button } = await twoStills(app)
    const submitted: string[] = []
    page.on('request', (r) => {
      if (r.url().endsWith('/rpc/agentPrompt')) submitted.push(r.url())
    })
    await button('设置入点').click()
    await button('框选画面').click()
    await button('框选画面区域').press('Enter')
    const prompt = page.getByRole('textbox', { name: '对小派说' })
    await expect(prompt).toBeFocused()
    await expect(page.getByRole('group', { name: '这句话附带的内容' })).toContainText(/画面选框 .*选段 /)
    await prompt.press('Escape')
    expect(submitted).toEqual([])
    await button('清除画面选框').click()
    await openTool(editor, '生成', '偏好')
    await button('添加偏好').click()
    await editor.getByLabel('偏好分类').selectOption('look')
    await editor.getByLabel('偏好内容').fill('海面偏冷，灯光偏暖')
    await button('保存偏好').click()
    await expect(editor.getByText('海面偏冷，灯光偏暖')).toBeVisible()
    await button('版本').click()
    const version = editor.getByLabel('剪辑版本', { exact: true })
    const first = await version.inputValue()
    await button('广告版').click()
    await button('生成备选剪辑').click()
    await expect(version.locator('option')).toHaveCount(4)
    await expect(version).toHaveValue(first)
    const compare = editor.getByRole('group', { name: '版本对比' })
    await expect(compare).toHaveAttribute('data-mode', 'split')
    await button('滑动对比').click()
    await expect(compare).toHaveAttribute('data-mode', 'wipe')
    const divider = compare.getByRole('separator', { name: '调整对比分界线' })
    await divider.press('Shift+ArrowRight')
    await expect(divider).toHaveAttribute('aria-valuenow', '60')
    await button('退出对比').click()
    await expect(compare).toHaveCount(0)
    await openTool(editor, '生成', '偏好')
    await expect(editor.getByText('海面偏冷，灯光偏暖')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('edits an overlay without a main picture and delivers only the closing title on a black background', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800))
    await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剪辑', exact: true }).click()
    const editor = page.getByRole('main', { name: '剪辑' })
    const button = (name: string) => editor.getByRole('button', { name, exact: true })
    await button('导入素材').click()
    const library = page.getByRole('complementary', { name: '素材与设定' })
    await library.locator('input[type=file]').setInputFiles({ name: 'dock.png', mimeType: 'image/png', buffer: dockStill })
    await library.getByRole('button', { name: /^选段 dock/ }).click()
    const source = library.getByRole('region', { name: '源监视器' })
    await source.getByRole('button', { name: '源下一帧' }).click()
    await source.getByRole('button', { name: '设置源入点' }).click()
    await source.getByRole('button', { name: '叠加画面' }).click()
    const ruler = editor.getByRole('slider', { name: '播放头', exact: true })
    await expect(ruler).toHaveAttribute('aria-valuenow', '0')
    await editor.getByRole('button', { name: /dock.*71 帧/ }).click()
    await editor.getByRole('button', { name: /^缓慢推进/ }).click()
    await button('下一个关键帧').click()
    await expect(ruler).toHaveAttribute('aria-valuenow', '70')
    await expect(editor.getByRole('spinbutton', { name: '画面缩放', exact: true })).toHaveValue('115')
    await button('下一个切点').click()
    await editor.getByRole('button', { name: /^标题(?: |$)/ }).click()
    await editor.getByRole('textbox', { name: '标题文字' }).fill('END')
    await button('设置入点').click()
    await button('下一个切点').click()
    await expect(ruler).toHaveAttribute('aria-valuenow', '119')
    await button('设置出点').click()
    await button('导出').click()
    const dialog = page.getByRole('dialog', { name: '导出成片' })
    await dialog.getByLabel('分辨率', { exact: true }).selectOption('720 × 1280')
    await dialog.getByText('入点到出点', { exact: true }).click()
    await expect(dialog.getByText('END', { exact: true })).toBeVisible()
    await dialog.getByText('草稿', { exact: true }).click()
    await dialog.getByRole('button', { name: '导出', exact: true }).click()
    const record = dialog.getByRole('region', { name: '导出验片' })
    await expect(record).toContainText('尺寸720 × 1280时长0:02帧率24 fps声音无质量草稿', { timeout: 20_000 })
    await expect(record).toContainText('入点 00:00:02:23 · 出点 00:00:04:23')
  } finally {
    await app.close()
  }
})

test('exports a two-shot episode with inspected previews after switching episodes', async () => {
  test.setTimeout(90_000)
  const app = await launch(undefined, { PICREATION_FAKE_AGENT: '1' })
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
    await splitLines(page)

    const board = page.getByRole('main', { name: '分镜' })
    const shots = board.getByLabel('分镜列表').getByRole('article')
    await expect(shots).toHaveCount(2)
    for (const [i, action] of ['码头上的阿遥', '灯塔前的阿遥'].entries()) {
      await shots
        .nth(i)
        .getByRole('button', { name: `镜头 ${i + 1}`, exact: true })
        .press('Enter')
      await board.getByLabel('画面', { exact: true }).fill(action)
      await board.getByRole('button', { name: '总览', exact: true }).click()
      await expect(shots.nth(i)).toContainText(action)
    }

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
    await secondScript.getByRole('button', { name: '自己写', exact: true }).click()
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
    const requests: string[] = []
    page.on('request', (r) => {
      if (r.url().endsWith('/rpc/agentPrompt')) requests.push(r.postData() ?? '')
    })
    const review = inspection.getByRole('button', { name: '小派看画面', exact: true })
    const send = inspection.getByRole('button', { name: '发送验片请求' })
    await review.click()
    await expect(send).toBeEnabled()
    await inspection.getByRole('button', { name: '取消', exact: true }).click()
    expect(requests).toEqual([])
    await review.click()
    await send.click()
    await expect(exportDialog).toBeHidden()
    expect(requests).toHaveLength(1)
    expect(requests[0]).not.toMatch(/data:image|base64/)
    const allow = page.getByRole('button', { name: '小派看画面', exact: true })
    await expect(page.getByText('faux · faux-opus', { exact: true })).toBeVisible()
    await allow.click()
    const talk = page.locator('.ask-panel .talk')
    await expect(talk.getByText(/收到 3 张验片画面。/)).toBeVisible()
    await talk.getByRole('button', { name: '查看成片' }).click()
    await expect(inspection).toBeVisible()
  } finally {
    await app.close()
  }
})
