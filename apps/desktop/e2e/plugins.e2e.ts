import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ZipWriter } from '@picreation/kernel/zip'
import { expect, type Locator, type Page } from '@playwright/test'
import { catalogIn, launch as launchApp, launchAtStart, makePicture, newHome, node, openCurrentProject, test, openSidebar } from './app'
const fixtures = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url))

/** Launches the app with extra plugin folders, in `home` or a new one, and collects what the main process logs. */
async function launch(pluginDir: string, home?: string) {
  const app = await launchAtStart(home, { PICREATION_PLUGIN_DIRS: pluginDir })
  const lines: string[] = []
  const collect = (chunk: Buffer) => lines.push(...chunk.toString().split('\n'))
  app.process().stdout?.on('data', collect)
  app.process().stderr?.on('data', collect)
  await openCurrentProject(await app.firstWindow())
  return { app, lines }
}

/**
 * Waits for a plugin's three crashes one at a time: restarted after 1 s, after 2 s, then left off. Each wait then
 * covers one backoff and one process start, or the app's start and the plugin's first; all of them in one wait would
 * come close to the poll's 5 s.
 */
async function struck(lines: string[], plugin: string) {
  for (const line of [
    `[kernel] plugin ${plugin} exited with code 3; restarting in 1 s`,
    `[kernel] plugin ${plugin} exited with code 3; restarting in 2 s`,
    `[kernel] plugin ${plugin} exited with code 3; 3 crashes in 10 min, so it stays off`,
  ]) {
    await expect.poll(() => lines).toContain(line)
  }
}

test('activates valid plugins, each in its own process, and reports the ones that fail, without stopping the app', async () => {
  const { app, lines } = await launch(fixtures('plugins'))
  try {
    await expect.poll(() => lines).toContain('[kernel] activated plugin test.good')
    expect(lines).toContain('[test.good] hello from the plugin host')
    await expect.poll(() => lines).toContain('[kernel] plugin test.throws failed to activate: this plugin always fails')
    expect(lines.some((l) => l.startsWith('[kernel] skipped plugin folder ') && l.includes('broken'))).toBe(true)
    await expect((await app.firstWindow()).locator('.canvas')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('turns off a plugin that crashes while activating three times, and the other plugin keeps its one process', async () => {
  const { app, lines } = await launch(fixtures('crashing'))
  try {
    await struck(lines, 'test.crash')
    expect(lines.filter((l) => l === '[kernel] activated plugin test.good')).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('restarts a plugin that crashes after activating, and leaves it off after its third crash', async () => {
  const { app, lines } = await launch(fixtures('crash-later'))
  try {
    await struck(lines, 'test.later')
    expect(lines.filter((l) => l === '[kernel] activated plugin test.later')).toHaveLength(3)
    await expect((await app.firstWindow()).locator('.canvas')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('the plugins section shows which plugins run and why one failed or was stopped, and turning one off stops it', async () => {
  const { app } = await launch(fixtures('plugins'))
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await openSidebar(window)
    await window.getByRole('button', { name: '插件', exact: true }).click()
    const good = window.locator('.plugin', { hasText: 'test.good' })
    await expect(good).toContainText('运行中')
    const throws = window.locator('.plugin', { hasText: 'test.throws' })
    await expect(throws).toContainText('启动失败')
    // A plugin has the app's rights, so one that writes outside its own folders runs.
    await expect(window.locator('.plugin', { hasText: 'test.outside' })).toContainText('运行中')
    await good.getByRole('switch').click()
    await expect(good).toContainText('已停用')
    await throws.locator('.plugin-open').click()
    await window.locator('.plugin-page').getByRole('button', { name: '详情', exact: true }).click()
    await expect(window.locator('.plugin-page')).toContainText('this plugin always fails')
  } finally {
    await app.close()
  }
})

test("a plugin's command runs from its item under the tool rail's ⋯ and from its key, which the shortcuts list, beside its settings section", async () => {
  const { app, lines } = await launch(fixtures('commands'))
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await expect.poll(() => lines).toContain('[kernel] activated plugin test.notes')
    await window.getByRole('button', { name: '更多', exact: true }).click()
    await window.getByRole('button', { name: '添加便签', exact: true }).click()
    await expect(window.locator('[data-node]')).toHaveCount(1)
    await window.keyboard.press('Shift+J')
    await expect(window.locator('[data-node]')).toHaveCount(2)
    await openSidebar(window)
    await window.getByRole('button', { name: '设置', exact: true }).click()
    await window.getByRole('button', { name: '快捷键', exact: true }).click()
    const shortcut = window.locator('.settings-group', { hasText: '便签插件' }).locator('.pref', { hasText: '添加便签' })
    await expect(shortcut.locator('kbd')).toHaveText('Shift+J')
    // A plugin's section is on its page in 插件, with the rest of what the plugin brings.
    await window.locator('.sidebar').getByRole('button', { name: '插件', exact: true }).click()
    await window.getByRole('button', { name: '便签插件', exact: true }).click()
    const page = window.locator('.plugin-page')
    await expect(page.getByRole('heading', { level: 3, name: '便签', exact: true })).toBeVisible()
    await expect(page.getByText('便签文件')).toBeVisible()
  } finally {
    await app.close()
  }
})

/**
 * Opens 插件 from the sidebar, at its tab `tab`, and answers the tab's panel once the place has slid in: Playwright tries a
 * click on what still moves again, with that scrolled to the place's bottom edge, which moves a list scrolled before.
 */
async function openPlugins(window: Page, tab: '已安装' | '插件目录' = '已安装') {
  await window.locator('.canvas').waitFor()
  await openSidebar(window)
  await window.locator('.sidebar').getByRole('button', { name: '插件', exact: true }).click()
  await window.getByRole('tab', { name: tab }).click()
  await expect.poll(() => window.getByRole('region', { name: '插件' }).boundingBox()).toMatchObject({ x: 88, y: 48 })
  return window.getByRole('tabpanel', { name: tab })
}

/** Opens the page of the plugin named `name` from 插件, and answers it. */
async function openPlugin(window: Page, name: string) {
  await (await openPlugins(window)).getByRole('button', { name, exact: true }).click()
  return window.locator('.plugin-page')
}

test("Escape on a plugin's page goes back to the list, and only the next one leaves 插件 for the canvas", async () => {
  const app = await launchApp()
  try {
    const window = await app.firstWindow()
    const page = await openPlugin(window, 'Hugging Face')
    await expect(page).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.locator('.plugin-page')).toHaveCount(0)
    await expect(window.getByRole('tabpanel', { name: '已安装' })).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.getByRole('region', { name: '插件' })).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test("on a plugin's page the place's head says 返回 and goes back to the list, then names the project again", async () => {
  const app = await launchApp()
  try {
    const window = await app.firstWindow()
    await openPlugin(window, 'Hugging Face')
    const head = window.getByRole('region', { name: '插件' }).locator('.place-head')
    await expect(head.getByRole('button', { name: /^回到「/ })).toHaveCount(0)
    const back = head.getByRole('button', { name: '返回', exact: true })
    await expect(back).toHaveText(/返回\s*Esc/)
    await back.click()
    await expect(window.getByRole('tabpanel', { name: '已安装' })).toBeVisible()
    await expect(head.getByRole('button', { name: /^回到「/ })).toBeVisible()
  } finally {
    await app.close()
  }
})

test("Escape on a plugin's page opened low in the list goes back to the list where it was, that plugin's row in sight", async () => {
  const app = await launchApp()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    // Too short for the list, so the last plugin is reached by scrolling.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 480))
    const list = await openPlugins(window)
    const place = window.getByRole('region', { name: '插件' })
    const last = list.locator('.plugin-open').last()
    const name = await last.getAttribute('aria-label')
    const top = await place.evaluate((el) => {
      el.scrollTo({ top: el.scrollHeight })
      return el.scrollTop
    })
    expect(top).toBeGreaterThan(100)
    await last.click()
    await expect(window.locator('.plugin-page').getByRole('heading', { level: 2, name: name ?? '' })).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.locator('.plugin-page')).toHaveCount(0)
    await expect.poll(() => place.evaluate((el) => el.scrollTop)).toBe(top)
    await expect(list.getByRole('button', { name: name ?? '', exact: true })).toBeInViewport()
  } finally {
    await app.close()
  }
})

test("a plugin's page opened low in the list slides in while the list leaves from where it showed, not from its top", async () => {
  const app = await launchApp()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 480))
    const list = await openPlugins(window)
    const place = window.getByRole('region', { name: '插件' })
    const last = list.locator('.plugin-open').last()
    const top = await place.evaluate((el) => {
      el.scrollTo({ top: el.scrollHeight })
      return el.scrollTop
    })
    expect(top).toBeGreaterThan(100)
    const shows = await last.evaluate((el) => el.getBoundingClientRect().top)
    // Where the row is as the list's slide out starts: by then the place has scrolled to the page's top.
    await window.evaluate(() => {
      document.addEventListener('animationstart', (e) => {
        const page = e.target instanceof Element && e.target.matches('.place-pages.across > .place-page.leaving') && e.target
        const row = page && [...page.querySelectorAll('.plugin-open')].at(-1)
        if (row && document.body.dataset.rowAt === undefined) document.body.dataset.rowAt = String(row.getBoundingClientRect().top)
      })
    })
    await last.click()
    await expect.poll(async () => Number(await window.evaluate(() => document.body.dataset.rowAt))).toBeCloseTo(shows, 0)
  } finally {
    await app.close()
  }
})

test('a plugin component with hooks renders and calls its host', async () => {
  const { app, lines } = await launch(fixtures('plugins'))
  try {
    const window = await app.firstWindow()
    const page = await openPlugin(window, '界面插件')
    await expect.poll(() => lines).toContain('[kernel] activated plugin test.ui')
    const add = page.getByRole('button', { name: /^加一/ })
    await add.click()
    await expect(add).toHaveText('加一（1）')
    await expect(page.getByText('插件进程答：2')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a crashing plugin component is contained', async () => {
  const { app, lines } = await launch(fixtures('plugins'))
  try {
    const window = await app.firstWindow()
    const page = await openPlugin(window, '界面插件')
    const failed = page.locator('.plugin-failed')
    await expect(failed).toContainText('插件「界面插件」的界面出错了')
    await failed.getByRole('button', { name: '详情' }).click()
    await expect(failed).toContainText('this component always fails')
    const logged = '[test.ui] page: Broken: this component always fails'
    const times = () => lines.filter((line) => line === logged).length
    await expect.poll(() => lines).toContain(logged)
    const before = times()
    // Loading it once more is tried in earnest, and fails as before.
    await failed.getByRole('button', { name: '重新加载' }).click()
    await expect.poll(times).toBeGreaterThan(before)
    await expect(failed).toContainText('插件「界面插件」的界面出错了')
    // The rest of the page keeps working: the plugin's other component, and the canvas beside the place.
    await expect(page.getByRole('button', { name: '加一（0）' })).toBeVisible()
    // Escape steps back from the plugin's page to the list first, then leaves the place.
    await window.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: '加一（0）' })).toHaveCount(0)
    await window.keyboard.press('Escape')
    await expect(window.locator('.place')).toHaveCount(0)
    // Left, the place takes the sidebar with it, which no longer takes the first click on the canvas.
    await expect(window.getByRole('button', { name: '菜单', exact: true, expanded: false })).toBeVisible()
    await makePicture(window, [0.5, 0.5], '雪山')
    await expect(node(window, '雪山')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a new version of a plugin replaces its page module', async () => {
  const parent = newHome()
  const folder = join(parent, 'ui-good')
  cpSync(fixtures('plugins/ui-good'), folder, { recursive: true })
  const { app } = await launch(parent)
  try {
    const window = await app.firstWindow()
    const page = await openPlugin(window, '界面插件')
    await expect(page.getByRole('button', { name: '加一（0）' })).toBeVisible()
    const manifest = join(folder, 'manifest.json')
    writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('"version": "1.0.0"', '"version": "1.0.1"'))
    // Only a module the entry imports changes, which a new address for the entry alone would not import again.
    const label = join(folder, 'ui', 'label.js')
    writeFileSync(label, readFileSync(label, 'utf8').replace("'加一'", "'再加一'"))
    // Turned off and on again, the plugin is read afresh from its folder.
    await window.getByRole('region', { name: '插件' }).getByRole('button', { name: '返回', exact: true }).click()
    const row = window.locator('.plugin', { hasText: '界面插件' })
    await row.getByRole('switch').click()
    await expect(row).toContainText('已停用')
    await row.getByRole('switch').click()
    await expect(row).toContainText('v1.0.1')
    await row.getByRole('button', { name: '界面插件', exact: true }).click()
    await expect(page.getByRole('button', { name: '再加一（0）' })).toBeVisible()
  } finally {
    await app.close()
  }
})

/** Makes a picture and opens it in edit mode. */
async function editPicture(window: Page, name: string) {
  await makePicture(window, [0.5, 0.4], name)
  const picture = node(window, name)
  await expect(picture.locator('.card2d-state')).toHaveCount(0)
  await picture.click()
  await window.keyboard.press('e')
}

/** Takes an edit tool from its page rail. Fixture steps without a group are under 更多. */
async function addStep(window: Page, name: string) {
  const rail = window.locator('.edit-page').getByRole('navigation', { name: '编辑工具' })
  await rail.getByRole('button', { name: '更多', exact: true }).click()
  await window.getByRole('menuitem', { name }).click()
}

test("a step's plugin draws its panel, and one that throws gives way to the generated form, which says so", async () => {
  const { app } = await launch(fixtures('steps'))
  try {
    const window = await app.firstWindow()
    await editPicture(window, '灯塔')
    const panel = window.getByRole('complementary', { name: '编辑面板' })
    await addStep(window, '自带面板')
    await expect(panel.getByText('插件自己的强度')).toBeVisible()
    await addStep(window, '出错的面板')
    await expect(panel.getByRole('alert')).toHaveText('插件界面出错，已改用通用设置')
    await expect(panel.getByText('强度', { exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a picture keeps a step whose plugin was removed, shown as a missing-plugin card that can be deleted', async () => {
  const home = newHome()
  const plugins = newHome()
  const folder = join(plugins, 'panels')
  cpSync(fixtures('steps/panels'), folder, { recursive: true })
  const first = await launch(plugins, home)
  try {
    const window = await first.app.firstWindow()
    await editPicture(window, '灯塔')
    await addStep(window, '自带面板')
    // A tool in the hand is no step yet: the first thing set makes it one.
    await window.getByRole('complementary', { name: '编辑面板' }).getByRole('slider').press('ArrowRight')
    await expect(window.getByRole('list', { name: '编辑步骤' })).toContainText('自带面板')
  } finally {
    await first.app.close()
  }
  rmSync(folder, { recursive: true })
  const second = await launch(plugins, home)
  try {
    const window = await second.app.firstWindow()
    await node(window, '灯塔').click()
    await window.keyboard.press('e')
    const row = window.getByRole('list', { name: '编辑步骤' })
    const card = row.locator('.state-card').filter({ hasText: '缺少插件' })
    await card.locator('.state-open').click()
    const panel = window.getByRole('complementary', { name: '编辑面板' })
    await expect(panel).toContainText('未安装：插件「test.steps」，安装后恢复')
    await card.getByRole('button', { name: '更多', exact: true }).click()
    await window.getByRole('menuitem', { name: '移除' }).click()
    await expect(card).toHaveCount(0)
  } finally {
    await second.app.close()
  }
})

/**
 * Publishes a catalog where `home`'s kernel reads it (`catalogIn`): the fixture plugin folders `plugins`, each packed
 * into an archive, and the block list `blocked`, signed by a key made for the test. Answers the environment that has the
 * kernel check catalogs with that key, since the publisher's private key is in no test's reach.
 */
async function publishCatalog(home: string, plugins: string[], blocked: { id: string; versions: string; reason: string }[] = []) {
  const dir = dirname(catalogIn(home))
  mkdirSync(dir, { recursive: true })
  const entries = []
  for (const folder of plugins) {
    const manifest = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8')) as Record<string, string>
    const pieces: Buffer[] = []
    const zip = new ZipWriter(async (piece) => void pieces.push(Buffer.from(piece)))
    for (const file of readdirSync(folder)) await zip.add(file, readFileSync(join(folder, file)))
    await zip.finish()
    const bytes = Buffer.concat(pieces)
    const url = `${manifest['id']}-${manifest['version']}.zip`
    writeFileSync(join(dir, url), bytes)
    const { id, name, version, license } = manifest
    entries.push({
      id,
      name,
      version,
      license,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      url,
    })
  }
  const key = generateKeyPairSync('ed25519')
  const catalog = Buffer.from(JSON.stringify({ schemaVersion: 1, generated: new Date().toISOString(), plugins: entries, blocked }))
  writeFileSync(catalogIn(home), catalog)
  writeFileSync(`${catalogIn(home)}.sig`, sign(null, catalog, key.privateKey).toString('base64'))
  const publicKey = join(dir, 'public-key.pem')
  writeFileSync(publicKey, key.publicKey.export({ type: 'spki', format: 'pem' }))
  return { PICREATION_PLUGIN_CATALOG_KEY: publicKey }
}

/** The plugin rows of a tab of 插件 that name `name`. */
const rowIn = (tab: Locator, name: string) => tab.locator('.plugin', { hasText: name })

test('a catalog plugin installs with one click, says once that it has the app’s rights, and its page changes its setting', async () => {
  const home = newHome()
  const app = await launchApp(home, await publishCatalog(home, [fixtures('catalog/stamp')]))
  try {
    const window = await app.firstWindow()
    const catalog = await openPlugins(window, '插件目录')
    const offered = rowIn(catalog, '印章插件')
    await expect(offered.locator('.ui-stat', { hasText: '标识' })).toContainText('test.stamp')
    await expect(offered.locator('.ui-stat', { hasText: '许可证' })).toContainText('Apache-2.0')
    await offered.getByRole('button', { name: '安装', exact: true }).click()
    await expect(offered).toHaveCount(0)
    await window.getByRole('tab', { name: '已安装' }).click()
    const tab = window.getByRole('tabpanel', { name: '已安装' })
    const installed = rowIn(tab, '印章插件')
    await expect(installed).toContainText('运行中')
    // Above both tabs, as it is read before a plugin is first turned on.
    const plugins = window.getByRole('region', { name: '插件' })
    const notice = plugins.getByText('第三方插件拥有和应用相同的权限，只安装信任的插件。')
    await expect(notice).toBeVisible()
    await plugins.getByRole('button', { name: '知道了' }).click()
    await expect(notice).toHaveCount(0)
    await installed.getByRole('button', { name: '印章插件', exact: true }).click()
    const page = window.locator('.plugin-page')
    await expect(page.getByRole('heading', { level: 2 })).toHaveText('印章插件')
    const style = page.locator('.pref', { hasText: '印章样式' })
    await expect(style.getByRole('radio', { name: '圆形' })).toHaveAttribute('aria-checked', 'true')
    await style.getByRole('radio', { name: '方形' }).click()
    // The value is the kernel's: it comes back with the plugin's info when the page opens again.
    await window.getByRole('region', { name: '插件' }).getByRole('button', { name: '返回', exact: true }).click()
    await installed.getByRole('button', { name: '印章插件', exact: true }).click()
    await expect(style.getByRole('radio', { name: '方形' })).toHaveAttribute('aria-checked', 'true')
  } finally {
    await app.close()
  }
})

test('卸载 asks first, saying what it deletes, and only 确认卸载 removes the plugin', async () => {
  const home = newHome()
  const app = await launchApp(home, await publishCatalog(home, [fixtures('catalog/stamp')]))
  try {
    const window = await app.firstWindow()
    const catalog = await openPlugins(window, '插件目录')
    await rowIn(catalog, '印章插件').getByRole('button', { name: '安装', exact: true }).click()
    await expect(rowIn(catalog, '印章插件')).toHaveCount(0)
    await window.getByRole('tab', { name: '已安装' }).click()
    const tab = window.getByRole('tabpanel', { name: '已安装' })
    await rowIn(tab, '印章插件').getByRole('button', { name: '印章插件', exact: true }).click()
    const page = window.locator('.plugin-page')
    await page.getByRole('button', { name: '卸载「印章插件」' }).click()
    await expect(page.getByText('插件的文件夹和它的 Python 运行环境会被删除，无法撤销。')).toBeVisible()
    await page.getByRole('button', { name: '取消' }).click()
    await page.getByRole('button', { name: '卸载「印章插件」' }).click()
    await page.getByRole('button', { name: '确认卸载' }).click()
    await expect(rowIn(window.getByRole('tabpanel', { name: '已安装' }), '印章插件')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a blocked plugin shows its reason', async () => {
  const home = newHome()
  const blocked = [
    { id: 'picreation.bfl', versions: '*', reason: '接口已停用' },
    { id: 'test.stamp', versions: '*', reason: '会删除用户的文件' },
  ]
  const app = await launchApp(home, await publishCatalog(home, [fixtures('catalog/stamp')], blocked))
  try {
    const window = await app.firstWindow()
    const bfl = rowIn(await openPlugins(window), 'Black Forest Labs')
    await expect(bfl).toContainText('已封禁')
    await expect(bfl).toContainText('接口已停用')
    await window.getByRole('tab', { name: '插件目录' }).click()
    const offered = rowIn(window.getByRole('tabpanel', { name: '插件目录' }), '印章插件')
    await expect(offered).toContainText('已封禁：会删除用户的文件')
    await expect(offered.getByRole('button', { name: '安装', exact: true })).toHaveCount(0)
  } finally {
    await app.close()
  }
})
