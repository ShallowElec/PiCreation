import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { draftAt, launch, makePicture, newHome, node, startAgain, test, openSidebar } from './app'

test('opens one window titled PiCreation whose enabled star field resizes its canvas', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await expect(window).toHaveTitle('PiCreation')
    expect(app.windows()).toHaveLength(1)
    await expect(window.locator('.canvas')).toBeVisible()
    await openSidebar(window)
    await window.getByRole('button', { name: '设置', exact: true }).click()
    await window.getByRole('button', { name: '外观与动画', exact: true }).click()
    await window.getByRole('radio', { name: '星空', exact: true }).click()
    await window.keyboard.press('Escape')
    // A bare canvas keeps its default 300 px backing store; StarField resizes it to the window.
    const sky = window.locator('canvas.sky')
    await expect.poll(() => sky.evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(300)
  } finally {
    await app.close()
  }
})

test('quitting stops the kernel cleanly, which removes the kernel.json it published', async () => {
  const home = newHome()
  const published = join(home, 'user-data', 'kernel.json')
  const app = await launch(home)
  try {
    await expect(await app.firstWindow()).toHaveTitle('PiCreation')
    expect(existsSync(published)).toBe(true)
  } finally {
    await app.close()
  }
  // Only the kernel's own shutdown removes it; a kernel that dies reading the shell's message leaves it behind.
  expect(existsSync(published)).toBe(false)
})

test('a kernel that dies is started again under the window, which then sends what was edited meanwhile, and a new picture once asked again', async () => {
  const home = newHome()
  // A port of its own: the app of a test beside this one may take the default one while no kernel holds it.
  mkdirSync(join(home, 'user-data'), { recursive: true })
  writeFileSync(join(home, 'user-data', 'local-port.json'), JSON.stringify({ port: 47700 + test.info().parallelIndex }))
  const app = await launch(home)
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '灯塔')
    await expect(node(window, '灯塔')).toBeVisible()
    const project = () => readFileSync(join(home, 'projects', '未命名项目', 'project.json'), 'utf8')
    // The result, which the page can show before it is in the file, would be gone with the kernel.
    await expect.poll(project).toContain('"asset"')
    await window.keyboard.press('Escape')
    const { pid } = JSON.parse(readFileSync(join(home, 'user-data', 'kernel.json'), 'utf8')) as { pid: number }
    // The next kernel can be there before all of it is written, and the page is not to find it until then.
    const written = Promise.withResolvers<void>()
    await app.context().route(/\/events\?client=/, (route) => written.promise.then(() => route.continue()))
    process.kill(pid, 'SIGKILL')
    const lost = window.getByText('连接已断开，正在重连…')
    await expect(lost).toBeVisible()
    await node(window, '灯塔').locator('.card2d-media').click()
    const name = window.locator('.node .card2d-name')
    await name.dblclick()
    await name.locator('input.rename').fill('夜里的灯塔')
    await name.locator('input.rename').press('Enter')
    await draftAt(window, [0.7, 0.3])
    await window.keyboard.type('沙漠')
    await window.keyboard.press('Enter')
    await expect(window.locator('.toasts')).toContainText('未连接，未生成')
    written.resolve()
    await expect(lost).toHaveCount(0, { timeout: 20_000 })
    await expect.poll(project).toContain('夜里的灯塔')
    const words = window.locator('.draft-card .card2d-field')
    await expect(words).toHaveValue('沙漠')
    await words.press('Enter')
    await expect(node(window, '沙漠')).toBeVisible({ timeout: 10_000 })
    expect(app.windows()).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('after the kernel is killed a turn waits for confirmation and does not restart again after an explicit stop', async () => {
  const home = newHome()
  const app = await launch(home, { PICREATION_FAKE_AGENT: '1' })
  try {
    const page = await app.firstWindow()
    await page.keyboard.press('/')
    const line = page.getByRole('textbox', { name: '对小派说' })
    await line.fill('先做一张灯塔')
    await line.press('Enter')
    const ends = page.getByRole('button', { name: /^明细：/ })
    await expect(ends).toHaveCount(1)
    await expect(page.locator('.node')).toContainText('先做一张灯塔')
    const ledger = () => readFileSync(join(home, 'projects', '未命名项目', 'agent', 'ledger.jsonl'), 'utf8')
    const before = ledger()
    await line.fill('等到停止')
    await line.press('Enter')
    const stop = page.locator('.ask-panel').getByRole('button', { name: '停止', exact: true })
    await expect(stop).toBeVisible()
    // The opening canvas lookup is recorded only after the new task is durable.
    await expect.poll(() => ledger().slice(before.length)).toContain('看画布')
    const { pid } = JSON.parse(readFileSync(join(home, 'user-data', 'kernel.json'), 'utf8')) as { pid: number }
    process.kill(pid, 'SIGKILL')
    const list = page.getByRole('button', { name: '查看中断任务' })
    await expect(list).toBeVisible({ timeout: 20000 })
    await expect(stop).toHaveCount(0)
    await list.click()
    const task = page.getByRole('dialog', { name: '中断任务' })
    await expect(task).toContainText('等到停止')
    await task.getByRole('button', { name: '确认续作' }).click()
    await stop.click()
    // The first, the one the kernel was killed in, and the one that went on from it.
    await expect(ends).toHaveCount(3)
    await expect(page.locator('.talk-ended').last()).toHaveText('已停止')
    await expect(list).toHaveCount(0)
    await expect(page.locator('.node')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('starting the app again ends that start, and the app that runs brings its one window to the front', async () => {
  const home = newHome()
  const app = await launch(home)
  try {
    // Which window is in front is up to a window manager, which Xvfb has none of: what the app does is ask.
    const focused = app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!
      return new Promise<boolean>((resolve) => (window.focus = () => resolve(true)))
    })
    expect(await startAgain(home)).toBe(0)
    expect(await focused).toBe(true)
    expect(app.windows()).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('the app quits although its hidden page no longer answers', async () => {
  const app = await launch()
  await app.firstWindow()
  // Only once the window is hidden: the trace is saved before that, for which the page has to answer.
  await app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows()
    window!.once('hide', () => void window!.webContents.executeJavaScript('for (;;);'))
  })
  // Playwright forgets the process once the app is closed.
  const child = app.process()
  await app.close()
  await expect.poll(() => child.exitCode).toBe(0)
})

test('a launch after one that died before its window painted goes without hardware acceleration, once', async () => {
  const home = newHome()
  const pending = join(home, 'user-data', 'start-pending')
  // What a launch that crashed before its window painted leaves behind.
  mkdirSync(join(home, 'user-data'), { recursive: true })
  writeFileSync(pending, '')
  const app = await launch(home)
  try {
    await expect(await app.firstWindow()).toHaveTitle('PiCreation')
    expect(await app.evaluate(({ app }) => app.isHardwareAccelerationEnabled())).toBe(false)
    // Whether the next launch then gets the GPU is up to the machine: where GL does not start, as under CI's Xvfb,
    // Chromium reports no acceleration either way. What this launch owes the next is to leave no mark once it painted.
    await expect.poll(() => existsSync(pending)).toBe(false)
  } finally {
    await app.close()
  }
})
