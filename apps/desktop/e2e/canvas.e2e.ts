import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CARD_CHROME, CARD_GAP } from '@picreation/kernel/shared/layout'
import { expect, type ElectronApplication, type Locator, type Page, type Route } from '@playwright/test'
import {
  aimInput,
  cameraOf,
  draftAt,
  hoverWire,
  launch,
  openCurrentProject,
  makePicture,
  media,
  newHome,
  node,
  openSample,
  PROBING,
  resizeCopiedRecipes,
  startOf,
  stillCamera,
  test,
  TWO_RUNS,
  openSidebar,
  startWire,
  openProjects,
  openParams,
  askFor,
  openCard,
} from './app'

/** The panel of the selection's settings along the right edge. */
const inspectorOf = (window: Page) => window.getByRole('complementary', { name: '更多参数' })

/** The one-picture page and its own three regions. Edit tools make drafts until their named action runs them. */
const editPage = (window: Page) => window.locator('.edit-page')
const editRail = (window: Page) => editPage(window).getByRole('navigation', { name: '编辑工具' })
const editPanel = (window: Page) => editPage(window).getByRole('complementary', { name: '编辑面板' })
const editStates = (window: Page) => editPage(window).getByRole('list', { name: '编辑步骤' })

/** The pictures of the sample board the app comes with (resources/sample-board.picreation). */
const SAMPLE_PICTURES = ['海边灯塔', '水彩灯塔', '夜晚灯塔', '雪地红狐', '雨夜小巷', '白瓷花瓶']
/** The model every picture of the sample board names, which no backend of a test offers. */
const SAMPLE_MODEL = 'SDXL 1.0'

/** Turns the ways to start of an empty canvas into the platforms to choose from, all of them. */
async function showPlatforms(start: Locator) {
  await start.getByRole('button', { name: '选择平台', exact: true }).click()
  await start.getByRole('button', { name: /^其他平台/ }).click()
}

/** Gives 测试平台 (fixtures/platforms), chosen on an empty canvas, a key it refuses, and returns its row. */
async function refusedRow(start: Locator) {
  await showPlatforms(start)
  const row = start.locator('.start-list > li', { hasText: '测试平台' })
  await row.getByRole('button', { name: '使用 测试平台', exact: true }).click()
  // The platform refuses any key that does not start with good-.
  await row.getByLabel('测试平台的API 密钥').fill('bad-0123456789')
  await row.getByLabel('测试平台的API 密钥').press('Enter')
  await expect(row.getByText('密钥无效', { exact: true })).toBeVisible()
  return row
}

// Scheduled per test so the run's tail stays short as files grow; the total time did not change. Each test starts its
// app in a home of its own and the file keeps no state between tests, so they run in any order on any worker.
test.describe.configure({ mode: 'parallel' })

test('makes a picture where the user double-clicks, and still has it after a restart', async () => {
  const home = newHome()
  const first = await launch(home)
  try {
    const window = await first.firstWindow()
    await makePicture(window, [0.5, 0.5], '雾中灯塔')
    await expect(node(window, '雾中灯塔')).toBeVisible()
  } finally {
    await first.close()
  }
  const second = await launch(home)
  try {
    await expect(node(await second.firstWindow(), '雾中灯塔')).toBeVisible()
  } finally {
    await second.close()
  }
})

test('a first run with nothing installed makes no picture, and a new picture offers the ways to start on its card', async () => {
  // No backend named, as a user starts the app: the demo backend is not there to stand in. The backends that look for
  // an engine on this machine or ask the network are off, so a ComfyUI or A1111 running here neither makes a model
  // available nor gets a picture to make; the platforms stay, without their keys.
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '' })
  try {
    const window = await app.firstWindow()
    await draftAt(window, [0.5, 0.95])
    const card = window.locator('.draft-card')
    // Waits out the plugins starting, while which a picture asked for waits for its backend. The run button keeps its
    // word, with what it lacks as its badge.
    const blocked = card.getByRole('button', { name: '未安装：没有能运行的模型' })
    await expect(blocked).toHaveText('生成未安装')
    // Enter, as the run button, opens the ways to start on the card rather than make a picture nothing can run, and
    // goes to no place.
    await window.keyboard.type('雾中灯塔')
    await window.keyboard.press('Enter')
    const ways = window.locator('.menu.start-menu')
    await expect(ways.getByRole('region', { name: '这台电脑' })).toBeVisible()
    await expect(ways.getByRole('region', { name: '云端平台' })).toBeVisible()
    // Counted once the ways show, by when a picture Enter had asked for would be on the canvas.
    await expect(window.locator('.place')).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('words written on an empty canvas while nothing can make them are the first picture once a platform’s key is given there', async () => {
  // As the test above, with a platform of the test's own beside the built-in ones, all without their keys.
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
  const platform = fileURLToPath(new URL('./fixtures/platform', import.meta.url))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '', PICREATION_PLUGIN_DIRS: platform })
  try {
    const window = await app.firstWindow()
    const start = startOf(window)
    const words = start.getByRole('textbox', { name: '提示词', exact: true })
    await words.fill('雾中灯塔')
    // Beside the panel, which lets a double-click through to the canvas there, and is as it was once the new picture
    // goes without being made.
    await draftAt(window, [0.12, 0.5])
    await expect(window.locator('.draft-card .card2d-warn')).toHaveText('未安装')
    await window.keyboard.press('Escape')
    await expect(window.locator('.node')).toHaveCount(0)
    await expect(words).toHaveValue('雾中灯塔')

    await showPlatforms(start)
    await start.getByRole('button', { name: '使用 速写云', exact: true }).click()
    await start.getByLabel('速写云的API 密钥').fill('sk-test')
    await window.keyboard.press('Enter')
    await expect(start.getByRole('button', { name: '生成', exact: true })).toBeEnabled()
    await expect(words).toHaveValue('雾中灯塔')
    await expect(words).toBeFocused()
    // What was not shown with its price is not paid, so the press comes once the button has it.
    await expect(start).toContainText('US$0.20')
    await window.keyboard.press('Enter')
    await expect(node(window, '雾中灯塔')).toBeVisible()
    await expect(start).toHaveCount(0)
    // The first picture is selected, and 更多参数 does not open by itself.
    await expect(window.locator('.node.selected')).toHaveCount(1)
    await expect(inspectorOf(window)).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a key the platform refused stays refused on an empty canvas when a later check cannot reach the platform', async () => {
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
  const platforms = fileURLToPath(new URL('./fixtures/platforms', import.meta.url))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '', PICREATION_PLUGIN_DIRS: platforms })
  try {
    const window = await app.firstWindow()
    const row = await refusedRow(startOf(window))

    // The canvas says what is missing, so the place's icon does not say it again.
    await openSidebar(window)
    const engines = window.locator('.sidebar').getByRole('button', { name: /^引擎与平台/ })
    await expect(engines).not.toHaveAccessibleName(/没有可用的引擎或平台/)
    await engines.click()
    const card = window.getByRole('region', { name: '引擎与平台' }).locator('.engine-card', { hasText: '测试平台' })
    const check = card.getByRole('button', { name: '检查密钥' })
    await check.click()
    // Greyed while the platform is asked, as the click's render shows at once.
    await expect(check).toBeEnabled()
    await expect(card.getByText('密钥无效', { exact: true })).toBeVisible()
    await expect(card.getByText('未连接')).toHaveCount(0)

    await window.keyboard.press('Escape')
    await expect(row.getByText('密钥无效', { exact: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('an empty canvas opens the sample board as a project of its own, its pictures on the canvas with nothing to run them, untold of what they lack', async () => {
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '' })
  try {
    const window = await app.firstWindow()
    await startOf(window).getByRole('button', { name: '打开示例', exact: true }).click()
    // The page loads anew with the board.
    for (const name of SAMPLE_PICTURES) await expect(node(window, name)).toBeVisible()
    await expect(window.locator('.node')).toHaveCount(SAMPLE_PICTURES.length)
    // What it lacks waits until one of its pictures is run.
    await expect(window.locator('.import-notice')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('with nothing able to run, the sample’s notice comes once a picture is run, names its model and keeps each way forward on one line, unscrolled', async () => {
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '' })
  try {
    const window = await app.firstWindow()
    await startOf(window).getByRole('button', { name: '打开示例', exact: true }).click()
    // The page loads anew with the board.
    await expect(window.locator('.node')).toHaveCount(SAMPLE_PICTURES.length)
    await stillCamera(window)
    await node(window, SAMPLE_PICTURES[0] ?? '')
      .locator('.card2d-media')
      .click()
    // The board opens zoomed out, where a card has no room for its control row: its run button is in the bar over it.
    await window.locator('.selection-run button.card2d-run').click()
    const notice = window.locator('.import-notice')
    const way = notice.getByRole('button', { name: '去引擎与平台' })
    await expect(way).toBeVisible()
    const name = await notice.locator('.import-need-name').boundingBox()
    // One line of a button is under twice its font's size; a second line takes it past.
    const lines = await way.evaluate((b) => b.getBoundingClientRect().height / parseFloat(getComputedStyle(b).fontSize))
    const scrolls = await notice.evaluate((n) => n.scrollHeight > n.clientHeight || n.scrollWidth > n.clientWidth)
    expect({ named: (name?.width ?? 0) >= 60, oneLine: lines < 2, scrolls }).toEqual({ named: true, oneLine: true, scrolls: false })
  } finally {
    await app.close()
  }
})

/**
 * An empty canvas as the tests above have it, nothing able to make a picture, in the smallest window the app allows;
 * `env` adds to the app's environment, such as plugins of a test's own.
 */
async function smallFirstRun(env: Record<string, string> = {}) {
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '', ...env })
  const window = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
  await expect.poll(() => window.evaluate(() => [innerWidth, innerHeight])).toEqual([1024, 640])
  return { app, window, start: startOf(window) }
}

/** A plan of Diffusers' to start with, `model` by name, as a machine with a large graphics card is offered. */
const plan = (id: string, model: string, vramGb: number) => ({
  id: `picreation.backend-diffusers/${id}`,
  vramGb,
  licence: { id: 'CreativeML-OpenRAIL-M', name: 'OpenRAIL-M', commercial: true },
  engine: { plugin: 'picreation.backend-diffusers', backend: 'diffusers', env: 'diffusers', name: 'Diffusers 本地引擎', bytes: 4.2e9 },
  model: { name: model, page: `https://huggingface.co/example/${id}` },
})

/**
 * Opens the empty canvas anew with `plans` told to the page on the way, as a test's machine has no graphics card for
 * one, and with room on its disk for all of them.
 */
async function offerPlans(app: ElectronApplication, window: Page, plans: readonly object[]) {
  await app.context().route('**/rpc/firstRun', async (route) => {
    const info = (await (await route.fetch()).json()) as { disk: object }
    await route.fulfill({ json: { ...info, plans, disk: { ...info.disk, freeBytes: 500e9, totalBytes: 1000e9 } } })
  })
  await app.context().route('**/rpc/starterSize', (route) => route.fulfill({ json: { bytes: 5.3e9 } }))
  await window.reload()
  await openCurrentProject(window)
}

test('in the smallest window the wheel scrolls an empty canvas’s platforms down to the sample, and the camera stays', async () => {
  const { app, window, start } = await smallFirstRun()
  try {
    await showPlatforms(start)
    const sample = start.getByRole('button', { name: '打开示例', exact: true })
    await expect(sample).not.toBeInViewport({ ratio: 1 })
    const before = await stillCamera(window)
    const box = (await start.boundingBox())!
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    for (let i = 0; i < 6; i++) await window.mouse.wheel(0, 200)
    await expect(sample).toBeInViewport({ ratio: 1 })
    expect(await stillCamera(window)).toEqual(before)
  } finally {
    await app.close()
  }
})

async function dropPicture(app: ElectronApplication, window: Page, width: number, height: number) {
  const png = await app.evaluate(
    ({ nativeImage }, size) => Array.from(nativeImage.createFromBitmap(Buffer.alloc(size.width * size.height * 4, 0x80), size).toPNG()),
    { width, height },
  )
  const dataTransfer = await window.evaluateHandle((bytes) => {
    const data = new DataTransfer()
    data.items.add(new File([new Uint8Array(bytes)], 'lighthouse.png', { type: 'image/png' }))
    return data
  }, png)
  const at = { clientX: 512, clientY: 320 }
  await window.locator('.canvas').dispatchEvent('dragover', { dataTransfer, ...at })
  await window.locator('.canvas').dispatchEvent('drop', { dataTransfer, ...at })
  await expect(node(window, 'lighthouse')).toBeVisible()
}

test('a picture brought in on an empty canvas takes the place of what it starts with, which would cover it', async () => {
  const { app, window, start } = await smallFirstRun()
  try {
    await dropPicture(app, window, 64, 64)
    await expect(start).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('使用 on a platform of an empty canvas opens its key field, which has the keys and shows the focus ring', async () => {
  const { app, start } = await smallFirstRun()
  try {
    await start.getByRole('button', { name: '选择平台', exact: true }).click()
    const row = start.locator('.start-list > li').first()
    await row.getByRole('button', { name: /^使用/ }).click()
    const field = row.getByRole('textbox')
    await expect(field).toBeFocused()
    expect(await field.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid')
  } finally {
    await app.close()
  }
})

test('in the smallest window a refused key’s row on an empty canvas stays on one line, its field open by itself and closed', async () => {
  const platforms = fileURLToPath(new URL('./fixtures/platforms', import.meta.url))
  const { app, start } = await smallFirstRun({ PICREATION_PLUGIN_DIRS: platforms })
  try {
    const row = await refusedRow(start)
    const middle = async (part: Locator) => {
      const box = (await part.boundingBox())!
      return box.y + box.height / 2
    }
    const name = row.locator('.start-name')
    const offLine = async () => Math.abs((await middle(row.getByText('密钥无效', { exact: true }))) - (await middle(name)))
    // A refused key opens its field by itself, beside the name and 密钥无效; the name, of four characters as 火山方舟 is,
    // stays whole.
    await expect(row.getByLabel('测试平台的API 密钥')).toBeVisible()
    expect(await offLine()).toBeLessThan(2)
    expect(await name.evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0)
    await expect(row.getByRole('link', { name: '获取密钥' })).toBeVisible()
    // 取消 closes it, leaving 更换密钥 and 清除密钥 beside the name and 密钥无效.
    await row.getByRole('button', { name: '取消' }).click()
    await expect(row.getByRole('button', { name: '更换密钥' })).toBeVisible()
    expect(await offLine()).toBeLessThan(2)
  } finally {
    await app.close()
  }
})

test('in the smallest window the other models an empty canvas offers show whole names and their sizes, the further ways apart below', async () => {
  const { app, window, start } = await smallFirstRun()
  try {
    // Three of one engine, two of them names alike but at their ends.
    const plans = [
      plan('sdxl', 'SDXL Base 1.0', 12),
      plan('sd35', 'Stable Diffusion 3.5 Medium', 10),
      plan('sdxl-lightning', 'SDXL Lightning 4-step', 12),
    ]
    await offerPlans(app, window, plans)
    await start.getByRole('button', { name: '其他模型', exact: true }).click()
    const rows = start.getByRole('radiogroup', { name: '模型' }).getByRole('radio')
    for (const { model } of plans) await expect(rows.filter({ hasText: model.name })).toHaveCount(1)
    const panel = (await start.locator('.start-ask').boundingBox())!
    for (const row of await rows.all()) {
      const box = (await row.boundingBox())!
      const size = (await row.locator('.ui-mono').boundingBox())!
      const cut = await row.evaluate((r) =>
        [...r.querySelectorAll<HTMLElement>('.start-model, .start-engine, .ui-chip')]
          .filter((e) => e.scrollWidth > e.clientWidth)
          .map((e) => e.textContent),
      )
      expect({ cut, sizeInside: size.x + size.width <= box.x + box.width, rowInside: box.x + box.width <= panel.x + panel.width }).toEqual({
        cut: [],
        sizeInside: true,
        rowInside: true,
      })
    }
    const folder = (await start.getByRole('button', { name: '选择模型文件夹…', exact: true }).boundingBox())!
    const engines = (await start.getByRole('button', { name: '引擎与平台', exact: true }).boundingBox())!
    expect(engines.x - folder.x - folder.width).toBeCloseTo(20, 1)
  } finally {
    await app.close()
  }
})

test('the heading of an empty canvas keeps its place as the panel grows below it, which a low window takes only for as long', async () => {
  const { app, window, start } = await smallFirstRun()
  try {
    /** The heading's top, once the panel has risen into place. */
    const heading = () =>
      start.evaluate(async (panel) => {
        await Promise.all(panel.getAnimations().map((a) => a.finished))
        return panel.querySelector('h2')!.getBoundingClientRect().top
      })
    const choose = start.getByRole('button', { name: '选择平台', exact: true })
    const back = start.getByRole('button', { name: '云端平台', exact: true })
    // The smallest window has no room for the platforms below the heading's place.
    const low = await heading()
    await choose.click()
    await expect(back).toBeFocused()
    expect(await heading()).toBeLessThan(low)
    await back.click()
    await expect(choose).toBeFocused()
    expect(await heading()).toBe(low)

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 1000))
    await expect.poll(() => window.evaluate(() => [innerWidth, innerHeight])).toEqual([1600, 1000])
    const high = await heading()
    await choose.click()
    const row = start.locator('.start-list > li').first()
    await row.getByRole('button', { name: /^使用/ }).click()
    await expect(row.getByRole('textbox')).toBeFocused()
    expect(await heading()).toBe(high)
  } finally {
    await app.close()
  }
})

test('下载 on an empty canvas makes a new picture of the words typed so far, which waits for what is downloaded', async () => {
  const { app, window, start } = await smallFirstRun()
  try {
    const offered = plan('sdxl', 'SDXL Base 1.0', 12)
    await offerPlans(app, window, [{ ...offered, model: { ...offered.model, promptLanguages: ['en'] } }])
    // Taken, as the kernel answers, with nothing downloaded in a test.
    await app.context().route('**/rpc/startStarter', (route) => route.fulfill({ json: null }))
    await start.getByRole('textbox', { name: '提示词', exact: true }).fill('雾中灯塔')
    await expect(start.getByText('SDXL Base 1.0 看不懂中文提示词')).toBeVisible()
    await start.getByRole('button', { name: /^下载/ }).click()
    const card = window.locator('.draft-card')
    await expect(card.locator('.card2d-field')).toHaveValue('雾中灯塔')
    await expect(card.locator('.draft-start')).toBeVisible()
    await expect(card.getByText('SDXL Base 1.0 看不懂中文提示词')).toBeVisible()
    await expect(start).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('the first picture retries a failed model directly from its local card without restarting setup or losing its prompt', async () => {
  const { app, window, start } = await smallFirstRun()
  try {
    const chosen = plan('sdxl', 'SDXL Base 1.0', 12)
    const failed = { id: 'a', state: 'failed', name: chosen.model.name, parts: [], bytes: 0, starter: chosen.id, problem: '下载中断' }
    const calls: unknown[] = []
    await app.context().route('**/rpc/session', async (route) => {
      const session = (await (await route.fetch()).json()) as { downloads: object }
      await route.fulfill({ json: { ...session, downloads: { ...session.downloads, downloads: [failed] } } })
    })
    await app.context().route('**/rpc/{startStarter,resumeDownload}', async (route) => {
      calls.push([route.request().url().split('/').at(-1), route.request().postDataJSON()])
      await route.fulfill({ status: 503, json: { code: 'unavailable', error: '下载源暂时不可用' } })
    })
    await offerPlans(app, window, [chosen])
    await start.getByRole('textbox', { name: '提示词', exact: true }).fill('雾中灯塔')
    const local = start.getByRole('region', { name: '这台电脑' })
    await expect(local.getByText('模型下载失败')).toBeVisible()
    await expect(local.getByRole('button', { name: '查看原因' })).toBeVisible()
    await local.getByRole('button', { name: '重试', exact: true }).press('Enter')
    const card = window.locator('.draft-card')
    await expect(card.locator('.card2d-field')).toHaveValue('雾中灯塔')
    await expect(card.locator('.draft-start')).toContainText('下载源暂时不可用')
    expect(calls).toEqual([['resumeDownload', ['a', { starter: chosen.id }]]])
  } finally {
    await app.close()
  }
})

test('a saved cancellation on reopening the canvas can start a new download, not resume the discarded one', async () => {
  const { app, window, start } = await smallFirstRun()
  try {
    const chosen = plan('sdxl', 'SDXL Base 1.0', 12)
    const old = { id: 'old', state: 'cancelled', name: chosen.model.name, parts: [], bytes: 3e9, starter: chosen.id }
    const calls: unknown[] = []
    await app.context().route('**/rpc/session', async (route) => {
      const session = (await (await route.fetch()).json()) as { downloads: object }
      await route.fulfill({ json: { ...session, downloads: { ...session.downloads, downloads: [old] } } })
    })
    await app.context().route('**/rpc/{startStarter,resumeDownload,undoCancelSoonDownload}', async (route) => {
      calls.push([route.request().url().split('/').at(-1), route.request().postDataJSON()])
      await route.fulfill({ status: 503, json: { code: 'unavailable', error: '模型网站暂时不可用' } })
    })
    await offerPlans(app, window, [chosen])
    const local = start.getByRole('region', { name: '这台电脑' })
    await expect(local.getByText('已取消')).toBeVisible()
    const again = local.getByRole('button', { name: '重新下载 9.5 GB' })
    await expect(again).toBeEnabled()
    expect(calls).toEqual([])
    await start.getByRole('textbox', { name: '提示词', exact: true }).fill('雾中灯塔')
    await again.press('Enter')
    const card = window.locator('.draft-card')
    await expect(card.locator('.card2d-field')).toHaveValue('雾中灯塔')
    await expect(card.locator('.draft-start')).toContainText('模型网站暂时不可用')
    expect(calls).toEqual([['startStarter', [chosen.id]]])
  } finally {
    await app.close()
  }
})

test('what was typed and picked on an empty canvas is there after 剧本, the project page and the sample', async () => {
  const { app, window, start } = await smallFirstRun()
  try {
    const other = 'Stable Diffusion 3.5 Medium'
    await offerPlans(app, window, [plan('sdxl', 'SDXL Base 1.0', 12), plan('sd35', other, 10)])
    const field = start.getByRole('textbox', { name: '提示词', exact: true })
    await field.fill('雾中灯塔')
    await start.getByRole('button', { name: '其他模型', exact: true }).click()
    await start.getByRole('radio', { name: other }).click()
    const there = async (words: string) => {
      await expect(field).toHaveValue(words)
      await expect(start.getByText(other, { exact: true })).toBeVisible()
    }
    const views = window.getByRole('navigation', { name: '视图' })
    await views.getByRole('button', { name: '剧本', exact: true }).click()
    await expect(start).toHaveCount(0)
    await views.getByRole('button', { name: '画布', exact: true }).click()
    await there('雾中灯塔')
    // The field has the keys again, and one goes on after its words.
    await expect(field).toBeFocused()
    await window.keyboard.type('，雨夜')
    await there('雾中灯塔，雨夜')

    const home = window.getByRole('main', { name: '项目', exact: true })
    const itsCard = home.getByRole('button', { name: '打开「未命名项目」', exact: true })
    await openProjects(window)
    await itsCard.click()
    await there('雾中灯塔，雨夜')
    // The sample opens as another project, which loads the page anew.
    await start.getByRole('button', { name: '打开示例', exact: true }).click()
    await expect(node(window, '海边灯塔')).toBeVisible()
    await openProjects(window)
    await itsCard.click()
    await there('雾中灯塔，雨夜')
  } finally {
    await app.close()
  }
})

test('the first picture, waiting for a download, starts once something can make it, though the sample was open and 剧本 shows, and pays for nothing until its price was seen', async () => {
  const platform = fileURLToPath(new URL('./fixtures/platform', import.meta.url))
  const { app, window, start } = await smallFirstRun({ PICREATION_PLUGIN_DIRS: platform })
  /** Calls the kernel as the page does. */
  const call = (name: string, ...args: string[]) =>
    window.evaluate(
      async ([name, args]) => {
        const res = await fetch(`/rpc/${name}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(args),
        })
        if (!res.ok) throw new Error(await res.text())
        return (await res.json()) as unknown
      },
      [name, args] as const,
    )
  const session = async () =>
    (await call('session')) as { document: { nodes: Record<string, { params: { results?: unknown[] } }> }; runs: { state: string }[] }
  const results = async () => Object.values((await session()).document.nodes).map((n) => n.params.results?.length)
  try {
    await offerPlans(app, window, [plan('sdxl', 'SDXL Base 1.0', 12)])
    await app.context().route('**/rpc/startStarter', (route) => route.fulfill({ json: null }))
    await start.getByRole('textbox', { name: '提示词', exact: true }).fill('雾中灯塔')
    await start.getByRole('button', { name: /^下载/ }).click()
    await expect(window.locator('.draft-card .draft-start')).toBeVisible()
    // The sample opens as another project, which loads the page anew, and so does going back.
    const home = window.getByRole('main', { name: '项目', exact: true })
    await openProjects(window)
    await home.getByRole('button', { name: '打开', exact: true }).click()
    await window.getByRole('menuitem', { name: '打开示例', exact: true }).click()
    await expect(node(window, '海边灯塔')).toBeVisible()
    await openProjects(window)
    await home.getByRole('button', { name: '打开「未命名项目」', exact: true }).click()
    await expect(window.locator('.node .draft-start')).toBeVisible()

    const views = window.getByRole('navigation', { name: '视图' })
    await views.getByRole('button', { name: '剧本', exact: true }).click()
    await expect(window.getByRole('main', { name: '剧本' })).toBeVisible()
    // Nothing is downloaded in a test: a platform given its key can make the picture instead.
    expect(await results()).toEqual([0])
    await call('saveCredential', 'test.sketch-cloud', 'apiKey', 'sk-test')
    // It starts by itself, on a platform that charges and whose price nobody has seen, so it stops before it is sent.
    await expect.poll(async () => (await session()).runs.map((r) => r.state)).toEqual(['failed'])
    await views.getByRole('button', { name: '画布', exact: true }).click()
    // Its card names the price, on its button too, and one press makes it.
    const card = window.locator('.node', { hasText: '雾中灯塔' })
    await expect(card).toContainText('重试约 US$0.20。运行前未显示价格')
    expect(await results()).toEqual([0])
    const again = card.getByRole('button', { name: /^重试/ })
    await expect(again).toContainText('US$0.20')
    await again.click()
    await expect(node(window, '雾中灯塔')).toBeVisible()
    expect(await results()).toEqual([1])
  } finally {
    await app.close()
  }
})

test('while a clear on an empty canvas’s platform waits to be confirmed, 确认清除 and 取消 stand apart as two links', async () => {
  const platforms = fileURLToPath(new URL('./fixtures/platforms', import.meta.url))
  const { app, start } = await smallFirstRun({ PICREATION_PLUGIN_DIRS: platforms })
  try {
    // A key the platform takes would turn the platforms into the first picture's settings.
    const row = await refusedRow(start)
    await row.getByRole('button', { name: '取消' }).click()
    await row.getByRole('button', { name: '清除密钥' }).click()
    // Text links have no padding, so only the space between them keeps them from reading as one string, 确认清除取消.
    const confirm = (await row.getByRole('button', { name: '确认清除' }).boundingBox())!
    const cancel = (await row.getByRole('button', { name: '取消' }).boundingBox())!
    expect(Math.round(cancel.x - (confirm.x + confirm.width))).toBeGreaterThanOrEqual(8)
  } finally {
    await app.close()
  }
})

test('a picture being made shows its previews under the noise, and the picture itself once it is made', async () => {
  const app = await launch(newHome(), { PICREATION_MOCK_STEP_MS: '80' })
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '夜晚的灯塔')
    await expect(window.locator('.node img.card2d-preview')).toBeVisible()
    await expect(node(window, '夜晚的灯塔')).toBeVisible({ timeout: 15_000 })
    await expect(window.locator('.node img.card2d-preview')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a line dropped on the 底图 port of a picture feeds it in to redraw, and leaves it out of date until rerun', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.15, 0.3], '参考')
    await makePicture(window, [0.55, 0.3], '成图')
    const source = node(window, '参考')
    const target = node(window, '成图')
    await expect(target).toBeVisible(TWO_RUNS)
    await startWire(window, source)
    await aimInput(window, target, 'init')
    await expect(target.locator('.drop-zone.target .drop-zone-name')).toHaveText('作为底图')
    await window.mouse.up()
    await target.locator('.card2d-media').click()
    await expect(target.getByText('已改动', { exact: true })).toBeVisible()
    const panel = await openParams(window)
    await window.keyboard.press('Control+Enter')
    await expect(panel.locator('.run-estimate')).toHaveText(/^预计用时约 \d+ 秒预计花费免费$/)
  } finally {
    await app.close()
  }
})

test("the inspector never scrolls sideways, with an input's tip at its right edge and a full strip of results", async () => {
  // Two pictures and a second run of four make it.
  test.slow()
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.15, 0.4], '参考')
    await draftAt(window, [0.55, 0.4])
    await window.keyboard.type('成图')
    const card = window.locator('.draft-card')
    await askFor(window, 4)
    await card.getByRole('button', { name: '生成', exact: true }).click()
    const target = node(window, '成图')
    await expect(target).toBeVisible(TWO_RUNS)
    await startWire(window, node(window, '参考'))
    await aimInput(window, target, 'init')
    await window.mouse.up()
    await target.locator('.card2d-media').click()
    await window.keyboard.press('Control+Enter')
    const inspector = await openParams(window)
    await expect(inspector.getByRole('button', { name: /^第 \d 张/ })).toHaveCount(8, TWO_RUNS)
    await inspector.getByRole('button', { name: '断开「参考」' }).hover()
    // scrollWidth counts what sticks out even where it is clipped, so it tells what would scroll, not what shows.
    const { scrollWidth, clientWidth } = await inspector
      .locator('.inspector-body')
      .evaluate((body) => ({ scrollWidth: body.scrollWidth, clientWidth: body.clientWidth }))
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth)
  } finally {
    await app.close()
  }
})

test('double-clicking empty canvas drops an empty picture card to write and make there, which 关闭 takes away', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await draftAt(window, [0.4, 0.3])
    const card = window.locator('.draft-card')
    await expect(card.locator('.card2d-field')).toBeFocused()
    await expect(card.locator('[data-tip^="模型："]')).toBeVisible()
    await expect(card.getByRole('button', { name: '生成', exact: true })).toBeVisible()
    // Its button says what it does even in the two tight rows of a model with tiers, as the fake backend's first is.
    await expect(card.locator('.card2d-run .card2d-value')).toHaveText('生成')
    await expect(card.locator('.card2d-run .card2d-value')).toBeVisible()
    await card.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(card).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a picture card made by double-click by the bottom-right corner comes wholly into the canvas, clear of the zoom pill', async () => {
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '' })
  try {
    const window = await app.firstWindow()
    await draftAt(window, [0.8, 0.88])
    const card = window.locator('.draft-card')
    await expect(card).toBeVisible()
    await stillCamera(window)
    const [box, pill, size] = [
      await card.locator('.card2d-stack').boundingBox(),
      await window.locator('.zoom-cluster').boundingBox(),
      await window.evaluate(() => ({ w: innerWidth, h: innerHeight })),
    ]
    if (!box || !pill) throw new Error('no card or no zoom pill')
    const inside = box.x >= 0 && box.y >= 0 && box.x + box.width <= size.w && box.y + box.height <= size.h
    const underPill =
      box.x < pill.x + pill.width && pill.x < box.x + box.width && box.y < pill.y + pill.height && pill.y < box.y + box.height
    expect({ inside, underPill }).toEqual({ inside: true, underPill: false })
  } finally {
    await app.close()
  }
})

test('an empty canvas that can make pictures makes the first of the words in its field, in the middle of the window', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const start = startOf(window)
    for (const name of ['写剧本', '做分镜', '导入图片、视频或音频'])
      await expect(start.getByRole('button', { name, exact: true })).toBeVisible()
    await expect(start.getByRole('button', { name: '打开示例', exact: true })).toHaveCount(0)
    const run = start.getByRole('button', { name: '生成', exact: true })
    await expect(run).toBeDisabled()
    await start.getByRole('textbox', { name: '提示词', exact: true }).fill('雾中灯塔')
    await run.click()
    const card = node(window, '雾中灯塔')
    await expect(card).toBeVisible()
    await expect(start).toHaveCount(0)
    await stillCamera(window)
    const box = (await card.boundingBox())!
    const { w, h } = await window.evaluate(() => ({ w: innerWidth, h: innerHeight }))
    expect(box.x < w / 2 && w / 2 < box.x + box.width && box.y < h / 2 && h / 2 < box.y + box.height).toBe(true)
  } finally {
    await app.close()
  }
})

test('打开示例 on the project page opens the sample board, and each model it lacks is one line clear of the tool rail', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await openSample(window)
    await expect(window.locator('.node')).toHaveCount(SAMPLE_PICTURES.length)
    await expect(window.getByText('已导入「示例项目」')).toBeVisible()
    const notice = window.locator('.import-notice')
    const box = await notice.boundingBox()
    const rail = await window.getByRole('navigation', { name: '工具' }).boundingBox()
    expect(box && rail && box.x >= rail.x + rail.width).toBe(true)
    // The board's one model, by name, with one way forward: the demo backend's model in its place, in one undo step.
    const lines = notice.locator('.import-needs li')
    await expect(lines).toHaveCount(1)
    await expect(lines.getByRole('button')).toHaveText(['换成默认模型'])
    await lines.getByRole('button').click()
    await expect(lines).toHaveCount(0)
    await window.keyboard.press('Control+z')
    await expect(lines).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('the sample keeps both 底图 links visible but reveals picture settings only on selection', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Fit the whole board at a zoom where the cards have room for their controls.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 1000))
    await openSample(window)
    await window.locator('.import-notice').getByRole('button', { name: '关闭' }).click()
    await stillCamera(window)
    const source = node(window, '海边灯塔')
    const night = node(window, '夜晚灯塔')
    const image = night.locator('.card2d-media')
    const title = night.getByText('夜晚灯塔', { exact: true })
    const output = night.locator('[data-port]')
    const missing = night.getByText(/^缺 \d+ 项$/)
    const pictureOnly = async () => {
      await expect(image).toBeInViewport({ ratio: 1 })
      for (const part of [title, night.locator('.card2d-body'), output, missing, inspectorOf(window)]) await expect(part).toBeHidden()
    }
    await pictureOnly()
    await image.hover()
    await pictureOnly()
    const watercolour = node(window, '水彩灯塔').getByLabel('底图：已连接 1').locator('.port2d-tag')
    const input = night.getByLabel('底图：已连接 1')
    const branch = input.locator('.port2d-tag')
    for (const tag of [watercolour, branch]) {
      await expect(tag).toBeVisible()
      await expect(tag).toHaveText('底图', { useInnerText: true })
      const clear = await tag.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const images = document.querySelectorAll('.card2d-media')
        return (
          r.left >= 0 &&
          r.top >= 0 &&
          r.right <= innerWidth &&
          r.bottom <= innerHeight &&
          ![...images].some((image) => {
            const box = image.getBoundingClientRect()
            return box.left < r.right && box.right > r.left && box.top < r.bottom && box.bottom > r.top
          })
        )
      })
      expect(clear).toBe(true)
    }
    const rest = await watercolour.evaluate((el) => getComputedStyle(el).color)
    await source.locator('[data-port]').hover()
    await input.hover()
    await expect(input.getByText('在这张上重绘')).toBeVisible()

    await image.click()
    for (const part of [title, output, missing]) await expect(part).toBeVisible()
    await expect(night.locator('.card2d-prompt')).toHaveText(/at night/)
    await expect((await openParams(window)).getByText('海边灯塔', { exact: true })).toBeVisible()
    await expect(branch).not.toHaveCSS('color', rest)
    await expect(watercolour).toHaveCSS('color', rest)
    await hoverWire(window, source, night)
    await window.locator('.edge-chip').getByRole('button', { name: /^底图/ }).click()
    await window.getByRole('menuitemradio', { name: /^断开/ }).click()
    await expect(input).toBeHidden()
    await expect(watercolour).toBeVisible()
  } finally {
    await app.close()
  }
})

test('with nothing able to run, a sample step’s panel keeps its reason to two lines and each way forward on one line', async () => {
  const home = newHome()
  mkdirSync(join(home, 'user-data'))
  writeFileSync(join(home, 'user-data', 'prefs.json'), JSON.stringify({ disabledPlugins: PROBING }))
  const app = await launch(home, { PICREATION_FAKE_BACKEND: '' })
  try {
    const window = await app.firstWindow()
    await startOf(window).getByRole('button', { name: '打开示例', exact: true }).click()
    // The page loads anew with the board. With nothing able to run, it tells nothing of what it lacks until a picture is
    // run, so no notice is in the way.
    await expect(window.locator('.node')).toHaveCount(SAMPLE_PICTURES.length)
    await stillCamera(window)
    await node(window, '白瓷花瓶').locator('.card2d-media').click()
    await window.keyboard.press('e')
    await editRail(window).getByRole('button', { name: '放大', exact: true }).click()
    const foot = editPanel(window)
    const run = foot.getByRole('button', { name: '放大' })
    await expect(run).toBeVisible()
    // Lines of an element, by its height in its font's size: one is under twice it, two under three and a half.
    const lines = (l: Locator) => l.evaluate((el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).fontSize))
    const squeezed = await run.evaluate((b) => b.scrollWidth > b.clientWidth)
    expect({ reason: (await lines(foot.getByRole('status'))) < 3.5, squeezed }).toEqual({
      reason: true,
      squeezed: false,
    })
  } finally {
    await app.close()
  }
})

test('重新生成 on a sample picture opens what it lacks, whose 换成默认模型 lets it run, and one undo brings its model back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await openSample(window)
    await window.locator('.import-notice').getByRole('button', { name: '关闭' }).click()
    await stillCamera(window)
    const card = node(window, SAMPLE_PICTURES[0] ?? '')
    await card.locator('.card2d-media').click()
    // The board opens zoomed out, where a card has no room for its control row: its run button is in the bar over it.
    const bar = window.locator('.selection-run')
    const run = bar.locator('button.card2d-run')
    await run.click()
    await window.locator('.need-row').getByRole('button', { name: '换成默认模型' }).click()
    await expect(bar.locator('.readiness .chip')).toHaveCount(0)
    await run.click()
    // The button gives way to the stop of the run under way, which the undo of the swap leaves going.
    await expect(run).toHaveText(/停止生成|取消排队/)
    await window.keyboard.press('Control+z')
    const panel = await openParams(window)
    await expect(panel.getByRole('button', { name: SAMPLE_MODEL })).toBeVisible()
    // Closed by its ×, the panel hands the keyboard back to the button that opens it.
    await panel.getByRole('button', { name: /^关闭更多参数/ }).click()
    await expect(window.locator('.toolbar2d').getByRole('button', { name: /^更多参数/ })).toBeFocused()
  } finally {
    await app.close()
  }
})

test('the sample’s 9:7 picture open at 100% keeps 重新生成 and every chip whole, each with ⌄, once its estimate arrives', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await openSample(window)
    const notice = window.locator('.import-notice')
    await notice.locator('.import-needs li').getByRole('button', { name: '换成默认模型' }).click()
    await notice.getByRole('button', { name: '关闭' }).click()
    await stillCamera(window)
    const card = node(window, '雨夜小巷')
    await card.locator('.card2d-media').click()
    await window.keyboard.press('Control+0')
    await stillCamera(window)
    // By its key: at 100% its line is below the window.
    await window.keyboard.press('p')
    const run = card.locator('button.card2d-run')
    // The estimate is in the tip once the backend has answered, which is when it takes its room in the row.
    await expect(run).toHaveAttribute('data-tip', /预计/)
    const word = run.locator('.card2d-value')
    await expect(word).toHaveText(/^重新生成/)
    const { scrollWidth, clientWidth } = await word.evaluate((e) => ({ scrollWidth: e.scrollWidth, clientWidth: e.clientWidth }))
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth)
    // Every chip reads whole and shows ⌄, 模型 too: a name that leaves no room for the others has a row of its own.
    const chips = await card.locator('.card2d-row .chip:has(> .card2d-value)').evaluateAll((all) =>
      all.map((chip) => {
        const value = chip.querySelector('.card2d-value')
        const chevron = chip.querySelector('.chip-chevron')
        return {
          tip: chip.getAttribute('data-tip'),
          whole: !!value && value.scrollWidth <= value.clientWidth,
          chevron: !!chevron && getComputedStyle(chevron).display !== 'none',
        }
      }),
    )
    expect(chips.length).toBeGreaterThan(1)
    expect(chips).toEqual(chips.map((c) => ({ ...c, whole: true, chevron: true })))
  } finally {
    await app.close()
  }
})

test('the sample tidied and fitted, its cards drawn compact, keeps 白瓷花瓶’s name whole beside its badges', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // A desktop's window, in which the whole board fitted draws its cards compact, as the smallest one draws them blocks.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await openSample(window)
    const notice = window.locator('.import-notice')
    // Swapped, every picture's recipe differs from what made it: 已改动 beside the vase's edit step.
    await notice.locator('.import-needs li').getByRole('button', { name: '换成默认模型' }).click()
    await notice.getByRole('button', { name: '关闭' }).click()
    const vase = node(window, '白瓷花瓶')
    // Pressed while the kernel still carries the tidy out, the fit waits for the tidy's moves and fits where they land.
    // The tidy moves only cards, so the camera stilling alone could pass before the deferred fit starts: wait for the
    // fit to move the camera, which it does because the tidy changes the board's bounds, and then for it to stop.
    await stillCamera(window)
    const world = window.locator('.world')
    const before = await world.evaluate((e: HTMLElement) => e.style.transform)
    await window.keyboard.press('Shift+T')
    await window.keyboard.press('Shift+Digit1')
    await expect.poll(() => world.evaluate((e: HTMLElement) => e.style.transform)).not.toBe(before)
    await stillCamera(window)
    await vase.locator('.card2d-media').click()
    await expect(vase).toHaveAttribute('data-tier', 'compact')
    await expect(vase.locator('.card2d-title .card2d-tag')).toHaveCount(2)
    const name = vase.locator('.card2d-name')
    await expect(name).toBeVisible()
    const { scrollWidth, clientWidth } = await name.evaluate((e) => ({ scrollWidth: e.scrollWidth, clientWidth: e.clientWidth }))
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth)
  } finally {
    await app.close()
  }
})

test('fitting a compact picture keeps the toolbar clear of the prompt when it opens', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await openSample(window)
    await window.locator('.import-notice').getByRole('button', { name: '关闭' }).click()
    await stillCamera(window)
    const street = node(window, '雨夜小巷')
    await street.locator('.card2d-media').click()
    await window.keyboard.press('Shift+Digit1')
    await expect(street).toHaveAttribute('data-tier', 'compact')
    await stillCamera(window)
    await window.keyboard.press('Shift+Digit2')
    await stillCamera(window)
    await openCard(street)
    await expect(street.getByPlaceholder('描述你想要的画面，回车生成')).toBeFocused()
    await expect(window.locator('.toolbar2d-pill')).toBeInViewport({ ratio: 1 })
  } finally {
    await app.close()
  }
})

test('Shift+2 fits a picture with its run button in the window, and far out a frame’s long name is cut to its frame', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await openSample(window)
    const notice = window.locator('.import-notice')
    await notice.locator('.import-needs li').getByRole('button', { name: '换成默认模型' }).click()
    await notice.getByRole('button', { name: '关闭' }).click()
    await stillCamera(window)
    const vase = node(window, '白瓷花瓶')
    await vase.locator('.card2d-media').click()
    // In a desktop's window and in a small one, the control row the selection shows is fitted with the picture.
    for (const [w, h] of [
      [1600, 971],
      [1024, 640],
    ] as const) {
      await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setContentSize(...size), [w, h] as const)
      await expect.poll(() => window.evaluate(() => [innerWidth, innerHeight])).toEqual([w, h])
      // The canvas learns its new size from a resize observer, which reports with the next frame drawn.
      await stillCamera(window)
      await window.keyboard.press('Shift+Digit2')
      await stillCamera(window)
      const run = await vase.locator('button.card2d-run').boundingBox()
      expect(run && { top: run.y >= 0, bottom: run.y + run.height <= h }).toEqual({ top: true, bottom: true })
    }
    await window.keyboard.press('Control+g')
    await window.locator('.frame-name').dblclick()
    await window.locator('input.frame-name').fill('对比参数：质量 × 模型，一个比它的框更长的名字')
    await window.keyboard.press('Enter')
    await expect(window.locator('span.frame-name')).toHaveAttribute('data-tip', /^对比参数：质量 × 模型，一个比它的框更长的名字/)
    await window.keyboard.press('Shift+Digit1')
    await stillCamera(window)
    const widths = await window.locator('.frame').evaluateAll((frames) =>
      frames.map((frame) => ({
        frame: frame.getBoundingClientRect().width,
        name: frame.querySelector('.frame-name')?.getBoundingClientRect().width ?? 0,
      })),
    )
    expect(widths).toHaveLength(1)
    for (const { frame, name } of widths) expect(name).toBeLessThanOrEqual(frame)
  } finally {
    await app.close()
  }
})

const visibleLines = (field: Locator) =>
  field.evaluate((el) => {
    const style = getComputedStyle(el)
    return Math.floor((el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) + 1) / parseFloat(style.lineHeight))
  })

test('the first prompt grows and the wheel scrolls a long draft instead of zooming the canvas', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const start = startOf(window).locator('textarea.start-words')
    const lines = '远处，雾中的灯塔\n'.repeat(20)
    await start.fill(lines)
    expect(await visibleLines(start)).toBeGreaterThanOrEqual(5)
    await start.fill('')
    await start.press('Escape')
    await draftAt(window, [0.25, 0.22])
    const draft = window.locator('.draft-card .card2d-line textarea')
    await draft.fill(lines)
    await draft.press('Control+Home')
    const camera = await stillCamera(window)
    expect(await visibleLines(draft)).toBeGreaterThanOrEqual(7)
    await draft.hover()
    await window.mouse.wheel(0, 100)
    await expect.poll(() => draft.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    expect(await stillCamera(window)).toEqual(camera)
    await expect(draft).toHaveValue(lines)
  } finally {
    await app.close()
  }
})

test('the selected picture expands its prompt without losing a draft or putting the run action off screen', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], '黄昏灯塔')
    const card = window.locator('.node.selected')
    const field = card.locator('.card2d-line .card2d-field')
    const words = '雨夜小巷\n灯光\n雨丝\n行人\n冷雾\n胶片\n留白'
    await stillCamera(window)
    await openCard(card)
    await expect(field).toBeFocused()
    expect(await visibleLines(field)).toBeGreaterThanOrEqual(3)
    await field.fill(words)
    await expect.poll(() => visibleLines(field)).toBeGreaterThanOrEqual(7)
    await field.press('Control+End')
    await field.press('Shift+Enter')
    await window.keyboard.insertText('远景')
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => [innerWidth, innerHeight])).toEqual([1024, 640])
    await expect(field).toBeFocused()
    const run = card.locator('button.card2d-run')
    for (const control of [field, run, card.locator('.card2d-snippet-add')]) {
      await expect
        .poll(() =>
          control.evaluate((el) => {
            const r = el.getBoundingClientRect()
            return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
          }),
        )
        .toBe(true)
    }
    // It grows where it stands as far as the window's foot and then scrolls.
    await run.click({ trial: true })
    expect(await visibleLines(field)).toBeGreaterThanOrEqual(4)
    const atEnd = () =>
      field.evaluate(
        (el: HTMLTextAreaElement) =>
          document.activeElement === el && el.selectionStart === el.textLength && el.scrollTop + el.clientHeight >= el.scrollHeight - 1,
      )
    await expect.poll(atEnd).toBe(true)
    await expect(field).toHaveValue(`${words}\n远景`)
    // Enough to scroll even if a change of sides left room for all eight lines.
    await window.keyboard.insertText(`\n${words}`)
    await field.press('Control+Home')
    await expect.poll(() => field.evaluate((el) => el.scrollTop)).toBe(0)
    await field.press('Control+End')
    await expect.poll(() => field.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    await expect.poll(atEnd).toBe(true)
    await run.click({ trial: true })
    await field.press('Escape')
    await expect(field).toHaveCount(0)
    await expect(card.locator('.card2d-prompt')).toHaveText(`${words}\n远景\n${words}`)

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 971))
    await expect.poll(() => window.evaluate(() => [innerWidth, innerHeight])).toEqual([1600, 971])
    await stillCamera(window)
    await openCard(card)
    await expect.poll(() => visibleLines(field)).toBeGreaterThanOrEqual(7)
  } finally {
    await app.close()
  }
})

test('an open card with no room under its picture goes with it as the canvas is panned, and changes sides only after', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], '黄昏灯塔')
    const card = window.locator('.node.selected')
    await stillCamera(window)
    const at = () =>
      card.evaluate((el) => {
        const [media, body] = ['.card2d-media', '.card2d-body'].map((s) => el.querySelector(s)!.getBoundingClientRect())
        const field = el.querySelector('textarea')
        return {
          // Under the eye, to the pixel.
          apart: [Math.round(body!.left - media!.left), Math.round(body!.top - media!.top)],
          right: media!.right,
          foot: media!.bottom,
          under: body!.top >= media!.bottom,
          inside: body!.left >= 0 && body!.top >= 0 && body!.right <= innerWidth && body!.bottom <= innerHeight,
          caret: document.activeElement === field && field?.selectionStart,
        }
      })
    const size = await window.evaluate(() => ({ w: innerWidth, h: innerHeight }))
    /** Drags the canvas by the right button, and gives where the open part was at each step and once all stood still. */
    const pan = async (dx: number, dy: number) => {
      const from = { x: size.w * 0.2, y: (size.h - dy) / 2 }
      // Let go of at speed, it would throw the canvas on.
      await window.emulateMedia({ reducedMotion: 'reduce' })
      await window.mouse.move(from.x, from.y)
      await window.mouse.down({ button: 'right' })
      const along = []
      for (const k of [0.25, 0.5, 0.75, 1]) {
        await window.mouse.move(from.x + dx * k, from.y + dy * k)
        along.push((await at()).apart)
      }
      await window.mouse.up({ button: 'right' })
      await window.emulateMedia({ reducedMotion: 'no-preference' })
      await expect(window.locator('.canvas')).not.toHaveClass(/\bmoving\b/)
      await card.locator('.card2d-body').evaluate(async (el) => {
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
        await Promise.all(el.getAnimations().map((a) => a.finished))
      })
      return along
    }
    // Down to where only its line has room under it.
    await pan(0, size.h - 70 - (await at()).foot)
    await openCard(card)
    const field = card.locator('.card2d-line .card2d-field')
    await field.press('Home')
    await field.press('ArrowRight')
    await expect.poll(async () => (await at()).inside).toBe(true)
    await card.locator('.card2d-body').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => undefined))
    const { apart, under } = await at()
    expect(under).toBe(false)

    expect(await pan(0, -120)).toEqual([apart, apart, apart, apart])
    expect(await at()).toMatchObject({ apart, inside: true, caret: 1 })

    // Half out of the window, its side there holds it no more.
    expect(await pan(size.w + 160 - (await at()).right, 0)).toEqual([apart, apart, apart, apart])
    await expect.poll(async () => (await at()).inside).toBe(true)
    const moved = await at()
    expect(moved.apart).not.toEqual(apart)
    expect(moved.caret).toBe(1)
  } finally {
    await app.close()
  }
})

test('a selected text drawn compact boxes its field to whole lines, so written at its end it shows no part of one', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('a')
    await window.getByRole('dialog', { name: '添加' }).getByRole('option', { name: '新建提示词片段', exact: true }).click()
    const text = window.locator('.card2d.text')
    const field = text.locator('.card2d-field')
    await expect(field).toBeFocused()
    await field.fill(['一', '二', '三', '四', '五', '六', '七'].join('\n'))
    await window.keyboard.press('Escape')
    // Two steps out, 44 %, the zoom draws a text's words compact, twice as large, and the card holds three of its lines.
    for (let step = 0; step < 2; step++) await window.getByRole('button', { name: /^缩小/ }).click()
    await stillCamera(window)
    await expect(text).toHaveAttribute('data-tier', 'compact')
    await field.click()
    await window.keyboard.press('Control+End')
    await window.keyboard.type('末')
    const { client, beyond, line } = await field.evaluate((e) => ({
      client: e.clientHeight,
      beyond: e.scrollHeight - e.clientHeight,
      line: parseFloat(getComputedStyle(e).lineHeight),
    }))
    expect({ client: client % line, beyond: beyond % line, scrolls: beyond > 0 }).toEqual({ client: 0, beyond: 0, scrolls: true })
  } finally {
    await app.close()
  }
})

test('A then Enter starts a new picture with nothing written in its description', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('a')
    await expect(window.getByRole('dialog', { name: '添加' })).toBeVisible()
    await window.keyboard.press('Enter')
    const field = window.locator('.draft-card .card2d-field')
    await expect(field).toBeFocused()
    await expect(field).toHaveValue('')
  } finally {
    await app.close()
  }
})

test('a line dropped on empty canvas starts a new picture fed by it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '海')
    const source = node(window, '海')
    await source.hover()
    await source.locator('.card2d-out').hover()
    await window.mouse.down()
    const size = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move((size[0] ?? 0) * 0.6, (size[1] ?? 0) * 0.25, { steps: 5 })
    await window.mouse.up()
    // The panel offers compatible model/input pairs; this explicit choice keeps the line as a reference.
    await window
      .getByRole('dialog', { name: '添加' })
      .getByRole('option', { name: /参考图/ })
      .first()
      .click()
    await expect(window.locator('.draft-card .port2d.connected')).toHaveText(/^参/)
    await window.keyboard.type('海上的船')
    await window.keyboard.press('Enter')
    await expect(node(window, '海上的船')).toBeVisible()
    await expect(node(window, '海上的船').locator('.port2d.connected')).toHaveText(/^参/)
  } finally {
    await app.close()
  }
})

test('a line let go near the window’s right edge opens the add panel clear of its picture’s input ports and controls', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Wide enough that the room left of the picture is free, as it was where the panel used to cover its input ports.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 960))
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1600)
    await makePicture(window, [0.7, 0.3], '海')
    const source = node(window, '海')
    const out = source.locator('.card2d-out')
    await out.hover()
    const port = await out.boundingBox()
    if (!port) throw new Error('no output port')
    await window.mouse.down()
    const [w] = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move((w ?? 0) - 60, port.y + port.height / 2, { steps: 5 })
    await window.mouse.up()
    const panel = await window.getByRole('dialog', { name: '添加' }).boundingBox()
    if (!panel) throw new Error('no add panel')
    // At rest the card itself is the only target: empty input zones only appear while a wire is moved over it.
    const kept = [source, source.locator('.card2d-out'), source.locator('.card2d-media')]
    const boxes = await Promise.all(kept.map((el) => el.boundingBox()))
    const over = boxes.filter(
      (b) => b && b.x < panel.x + panel.width && panel.x < b.x + b.width && b.y < panel.y + panel.height && panel.y < b.y + b.height,
    )
    expect(boxes.every(Boolean)).toBe(true)
    expect(boxes.length).toBeGreaterThan(1)
    expect(over).toEqual([])
  } finally {
    await app.close()
  }
})

test('Escape on a new picture’s card with words keeps it and takes the camera back to the zoom it was at', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '海')
    await window.keyboard.press('Escape')
    await window.mouse.move(400, 300)
    for (let i = 0; i < 3; i++) await window.mouse.wheel(0, 100)
    const before = await stillCamera(window)
    expect(before.z).toBeLessThan(0.8)
    await draftAt(window, [0.6, 0.6])
    // The card comes near enough to write in.
    await expect.poll(async () => (await stillCamera(window)).z).toBeGreaterThan(0.95)
    await window.keyboard.type('a draft to keep')
    await window.keyboard.press('Escape')
    await expect(window.locator('.draft-card')).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(2)
    await expect.poll(async () => (await stillCamera(window)).z).toBeCloseTo(before.z, 3)
  } finally {
    await app.close()
  }
})

test('a line let go on empty canvas stays drawn while the add panel asks what to make, and goes with the panel', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '海')
    const source = node(window, '海')
    await source.hover()
    const out = source.locator('.card2d-out')
    await out.hover()
    const port = await out.boundingBox()
    if (!port) throw new Error('no output port')
    await window.mouse.down()
    const size = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move((size[0] ?? 0) * 0.6, (size[1] ?? 0) * 0.25, { steps: 5 })
    await window.mouse.up()
    const panel = window.getByRole('dialog', { name: '添加' })
    await expect(panel).toBeVisible()
    // The stretch of the line just out of the port, where nothing but the line is drawn on the ground.
    const stretch = { x: port.x + port.width + 8, y: port.y - 4, w: 24, h: port.height + 8 }
    const ground = () =>
      window.locator('canvas.ground').evaluate((canvas: HTMLCanvasElement, r) => {
        const box = canvas.getBoundingClientRect()
        const k = canvas.width / box.width
        const at = (n: number) => Math.round(n * k)
        const data = canvas.getContext('2d')?.getImageData(at(r.x - box.left), at(r.y - box.top), at(r.w), at(r.h)).data ?? []
        return Array.from(data).join(',')
      }, stretch)
    const drawn = await ground()
    await window.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect.poll(ground).not.toBe(drawn)
  } finally {
    await app.close()
  }
})

test('a card being written moves out from under 小派’s conversation only once as it grows, and the next letter lands in it', async () => {
  const app = await launch(newHome(), { PICREATION_FAKE_AGENT: '1' })
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], '黄昏灯塔')
    const card = window.locator('.node.selected')
    await window.getByRole('button', { name: '问小派', exact: true }).click()
    await expect(window.getByRole('textbox', { name: '对小派说' })).toBeVisible()
    await openCard(card)
    await stillCamera(window)
    const field = card.locator('.card2d-line .card2d-field')
    await field.press('Home')
    await field.press('ArrowRight')
    const steps = await field.evaluate(async (el: HTMLTextAreaElement) => {
      const body = el.closest('.card2d-body')!
      const talk = document.querySelector<HTMLElement>('.ask-panel')!
      const line = talk.querySelector<HTMLElement>('.agent-line')!
      const settled = async () => {
        // The resize observer asks for placement on the next frame. Count destinations, not frames of the slide.
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
        await Promise.all(body.getAnimations().map((a) => a.finished))
        return body.getBoundingClientRect()
      }
      let last = await settled()
      // Grow a reply in the card's column, up to the real conversation's limit.
      Object.assign(talk.style, { left: `${last.left}px`, right: 'auto' })
      const touch = last.top - talk.getBoundingClientRect().top
      const limit = parseFloat(getComputedStyle(line).maxHeight)
      const samples = []
      let moves = 0
      for (const height of [touch / 2, touch - 1, touch + 1, touch + 16, touch + 32, touch + 48, limit]) {
        line.style.height = `${height}px`
        const a = await settled()
        const b = talk.getBoundingClientRect()
        if (Math.abs(a.left - last.left) > 0.5 || Math.abs(a.top - last.top) > 0.5) moves++
        const clear = a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom
        samples.push({ moves, clear, caret: document.activeElement === el && el.selectionStart })
        last = a
      }
      return samples
    })
    expect(steps.map((s) => s.moves)).toEqual([0, 0, 1, 1, 1, 1, 1])
    for (const step of steps) expect(step).toMatchObject({ clear: true, caret: 1 })
    await window.keyboard.type('的')
    await expect(field).toHaveValue('黄的昏灯塔')
  } finally {
    await app.close()
  }
})

test('choosing a reference on a new picture’s card opens its popover, whose 从画布选 feeds it the picture clicked', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.25, 0.3], '海')
    await draftAt(window, [0.65, 0.3])
    const card = window.locator('.draft-card')
    await card.getByRole('button', { name: '添加输入' }).click()
    await card.getByRole('menuitem', { name: /参考图/ }).click()
    await window.getByRole('dialog', { name: '参考' }).getByRole('button', { name: '从画布选' }).click()
    await expect(window.getByRole('status').filter({ hasText: '点选一张图连到「参考图」' })).toBeVisible()
    await media(window, '海').click()
    await expect(card.locator('.port2d.connected')).toHaveText(/^参/)
    await expect(window.locator('.pick-banner')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a line drawn from a picture into the reference area of a new picture feeds it, and the new picture stays', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.25, 0.3], '海')
    await draftAt(window, [0.65, 0.3])
    const card = window.locator('.draft-card')
    const source = node(window, '海')
    await source.hover()
    await source.locator('.card2d-out').hover()
    await window.mouse.down()
    await aimInput(window, card, 'reference')
    await window.mouse.up()
    await expect(card.locator('.port2d.connected')).toHaveText(/^参/)
    await expect(window.getByRole('dialog', { name: '添加' })).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('生成 on a picture kept with a 参考 and no prompt queues nothing and asks for a prompt on its card', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.25, 0.3], '海')
    await draftAt(window, [0.65, 0.3])
    const card = window.locator('.draft-card')
    const source = node(window, '海')
    await source.hover()
    await source.locator('.card2d-out').hover()
    await window.mouse.down()
    await aimInput(window, card, 'reference')
    await window.mouse.up()
    await expect(card.locator('.port2d.connected')).toHaveText(/^参/)
    // A click on empty canvas keeps the new picture, fed as it is, unmade and selected.
    await window.mouse.click(120, 600)
    const kept = window.locator('.node.selected')
    await expect(kept).toHaveCount(1)
    await kept.locator('.card2d-run').click()
    await expect(window.locator('.toasts p', { hasText: '先输入提示词' })).toBeVisible()
    await expect(kept.locator('.card2d-field')).toBeFocused()
    await expect(inspectorOf(window)).toHaveCount(0)
    await expect(kept).not.toHaveClass(/\b(queued|running|failed)\b/)
  } finally {
    await app.close()
  }
})

test('Enter on the add panel’s first row starts a new picture whose description holds only what is typed next', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('a')
    await expect(window.getByRole('dialog', { name: '添加' }).getByRole('option', { name: '新建图片', selected: true })).toBeVisible()
    await window.keyboard.press('Enter')
    await window.keyboard.type('red fox')
    await expect(window.locator('.draft-card .card2d-field')).toHaveValue('red fox')
  } finally {
    await app.close()
  }
})

test("Enter in a picture's description sends the new description and makes the picture again", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '灯塔')
    await node(window, '灯塔').click()
    const inspector = await openParams(window)
    await openCard(node(window, '灯塔'))
    await node(window, '灯塔').locator('.card2d-field').fill('夜里的灯塔')
    await window.keyboard.press('Enter')
    await expect(node(window, '夜里的灯塔')).toBeVisible()
    await expect(inspector.getByRole('button', { name: /^第 \d 张/ })).toHaveCount(2)
    await expect(inspector.locator('.run-estimate')).toHaveText(/^预计用时约 \d+ 秒预计花费免费$/)
  } finally {
    await app.close()
  }
})

test("dragging a line's end to another socket changes what it does, and one undo puts it back", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // The smallest window, where the cards are closest to its edges.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => [innerWidth, innerHeight])).toEqual([1024, 640])
    await makePicture(window, [0.15, 0.3], '参考')
    await makePicture(window, [0.6, 0.3], '成图')
    const source = node(window, '参考')
    const target = node(window, '成图')
    await expect(target).toBeVisible(TWO_RUNS)
    await startWire(window, source)
    await aimInput(window, target, 'reference')
    await window.mouse.up()
    await expect(source).toHaveClass(/\bselected\b/)
    // A line's tag shows while the pointer is on the line.
    await hoverWire(window, source, target)
    await expect(window.locator('.edge-chip')).toHaveText('参考图')
    await window.locator('[data-edge-end]').hover()
    await window.mouse.down()
    await aimInput(window, target, 'control')
    await expect(target.locator('.drop-zone.target .drop-zone-name')).toHaveText('作为构图')
    await window.mouse.up()
    await expect(source).toHaveClass(/\bselected\b/)
    await hoverWire(window, source, target)
    await expect(window.locator('.edge-chip')).toContainText('构图')
    await window.mouse.click(120, 200)
    await window.keyboard.press('Control+z')
    await hoverWire(window, source, target)
    await expect(window.locator('.edge-chip')).toHaveText('参考图')
  } finally {
    await app.close()
  }
})

test("tidying two wired pictures leaves room on the wire between them for its label, off both of the wire's ports", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.15, 0.3], '参考')
    await makePicture(window, [0.6, 0.3], '成图')
    const source = node(window, '参考')
    const target = node(window, '成图')
    await expect(target).toBeVisible(TWO_RUNS)
    await startWire(window, source)
    await aimInput(window, target, 'reference')
    await window.mouse.up()
    await window.mouse.click(120, 200)
    await window.keyboard.press('Shift+T')
    await hoverWire(window, source, target)
    await expect(window.locator('.edge-chip')).toBeVisible()
    // What is on top at each port's centre: the port itself, not the label lying over it.
    const onTop = (port: Locator) =>
      port.evaluate((el) => {
        const r = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      })
    expect([await onTop(source.locator('.card2d-out')), await onTop(target.locator('[data-edge-end]'))]).toEqual([true, true])
  } finally {
    await app.close()
  }
})

test('double-clicking a picture outside its media opens its flat editor, where a crop changes the canvas and Escape goes back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    const picture = node(window, '灯塔')
    await expect(picture.locator('.card2d-state')).toHaveCount(0)
    const before = await media(window, '灯塔').boundingBox()
    await picture.locator('.card2d-title > svg').dblclick()
    const edit = window.locator('.edit-page')
    await expect(edit).toBeVisible()
    await edit.getByRole('navigation', { name: '编辑工具' }).getByRole('button', { name: '裁剪' }).click()
    await edit.getByRole('button', { name: '右转 90°' }).click()
    await edit.getByRole('complementary', { name: '编辑面板' }).getByRole('button', { name: '完成' }).click()
    await expect(edit.getByRole('list', { name: '编辑步骤' })).toContainText('裁剪')
    await window.keyboard.press('Escape')
    await expect(edit).toHaveCount(0)
    // Turned a quarter, the landscape picture now stands upright on the canvas.
    await expect
      .poll(async () => {
        const box = await media(window, '灯塔').boundingBox()
        return box && before ? box.height > box.width && before.width > before.height : false
      })
      .toBe(true)
  } finally {
    await app.close()
  }
})

test("a picture's bar opens its single-picture page with one named primary action", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    // Made first: a step added while the picture is still being made runs with it, and leaves nothing to run.
    await expect(node(window, '灯塔')).toBeVisible()
    await expect(node(window, '灯塔').locator('.card2d-state')).toHaveCount(0)
    await window.locator('.bar').getByRole('button', { name: /^编辑/ }).click()
    const edit = window.locator('.edit-page')
    const panel = edit.getByRole('complementary', { name: '编辑面板' })
    await expect(edit.getByRole('list', { name: '编辑步骤' })).toBeVisible()
    await expect(panel.locator('[data-edit-action]')).toHaveCount(1)
    await expect(panel.locator('[data-edit-action]')).toHaveText('修改')
  } finally {
    await app.close()
  }
})

test("the page's state row keeps left of its settings panel", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '灯塔')
    const picture = node(window, '灯塔')
    await picture.locator('.card2d-title > svg').dblclick()
    await editRail(window).getByRole('button', { name: '裁剪' }).click()
    const [row, settings] = [(await editStates(window).boundingBox())!, (await editPanel(window).boundingBox())!]
    expect(row.x + row.width).toBeLessThanOrEqual(settings.x)
  } finally {
    await app.close()
  }
})

test('in a short window the page keeps its state row and primary action visible', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1024)
    await makePicture(window, [0.4, 0.3], '灯塔')
    const picture = node(window, '灯塔')
    await picture.locator('.card2d-title > svg').dblclick()
    await editRail(window).getByRole('button', { name: '裁剪' }).click()
    await expect(editStates(window)).toBeVisible()
    await expect(editPanel(window).getByRole('button', { name: '完成' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('in a 1024×640 window the panel folds without covering the state row', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await expect.poll(() => window.evaluate(() => innerHeight)).toBe(640)
    await makePicture(window, [0.4, 0.3], '灯塔')
    const picture = node(window, '灯塔')
    await picture.locator('.card2d-title > svg').dblclick()
    const row = editStates(window)
    await editPanel(window)
      .getByRole('button', { name: /^收起编辑面板/ })
      .click()
    await expect(row).toBeVisible()
    await expect(editPage(window)).toHaveClass(/folded/)
  } finally {
    await app.close()
  }
})

test('choosing 原图 keeps the state row in place', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '灯塔')
    const picture = node(window, '灯塔')
    await picture.locator('.card2d-title > svg').dblclick()
    const row = editStates(window)
    const before = (await row.boundingBox())!
    await row.getByRole('button', { name: '原图' }).click()
    await expect(row.locator('.state-card.on')).toContainText('原图')
    expect((await row.boundingBox())!.x).toBe(before.x)
  } finally {
    await app.close()
  }
})

test("dragging the crop frame's right handle moves only its right edge, reading out the size kept meanwhile", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '灯塔')
    const picture = node(window, '灯塔')
    await picture.locator('.card2d-title > svg').dblclick()
    await editRail(window).getByRole('button', { name: '裁剪' }).click()
    const keep = window.locator('.crop-keep')
    // The page is still fitting the picture as it opens.
    await stillCamera(window)
    const before = (await keep.boundingBox())!
    const handle = (await window.locator('.crop-handle.e').boundingBox())!
    await window.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
    await window.mouse.down()
    await window.mouse.move(handle.x - before.width / 4, handle.y + 40, { steps: 6 })
    await expect(window.locator('.crop-size')).toHaveText(/^\d+×\d+$/)
    await window.mouse.up()
    await expect(window.locator('.crop-size')).toHaveCount(0)
    // The crop runs once let go. The picture's box on the canvas changes with it, but not where the picture shows, but
    // for the rounding of its size to the browser's layout units.
    await expect(editStates(window).getByRole('button', { name: '裁剪', exact: true })).toBeVisible()
    const after = (await keep.boundingBox())!
    for (const side of ['x', 'y', 'height'] as const) expect(Math.abs(after[side] - before[side])).toBeLessThan(0.5)
    expect(after.width).toBeLessThan(before.width * 0.85)
  } finally {
    await app.close()
  }
})

test('dragging a step card before another reorders the steps and undo puts them back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Wide enough that the timeline beside the step's settings shows all three steps.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1440)
    await makePicture(window, [0.5, 0.4], '灯塔')
    const picture = node(window, '灯塔')
    await expect(picture.locator('.card2d-state')).toHaveCount(0)
    await picture.locator('.card2d-title > svg').dblclick()
    const rail = editRail(window)
    const panel = editPanel(window)
    const names = editStates(window).locator('.state-name')
    const faces = editStates(window).locator('.state-face')
    const [turned, asked] = ['裁剪', '把天空换成黄昏']
    for (const [i, name] of ['裁剪', '指令编辑', '裁剪'].entries()) {
      await rail.getByRole('button', { name }).click()
      if (name === '裁剪') {
        await panel.getByRole('button', { name: '右转 90°' }).click()
        await expect(names).toHaveCount(i + 2)
        await panel.getByRole('button', { name: '完成' }).click()
      } else {
        await panel.getByLabel('修改内容').fill(asked)
        await panel.getByRole('button', { name: '修改', exact: true }).click()
      }
      await expect(editStates(window).locator('.state-card.on .state-name')).toHaveText(name === '裁剪' ? turned : asked, TWO_RUNS)
      await expect(panel.getByRole('button', { name: '停止' })).toHaveCount(0)
    }
    const third = await faces.nth(3).boundingBox()
    const first = await faces.nth(1).boundingBox()
    if (!third || !first) throw new Error('the cards are not on screen')
    await window.mouse.move(third.x + third.width / 2, third.y + third.height / 2)
    await window.mouse.down()
    await window.mouse.move(first.x + first.width / 4, first.y + first.height / 2, { steps: 8 })
    await window.mouse.up()
    await expect(names).toHaveText(['原图', turned, turned, asked])
    await window.keyboard.press('Control+z')
    await expect(names).toHaveText(['原图', turned, asked, turned])
  } finally {
    await app.close()
  }
})

test('the rail lights the redraw tool while the marking strip holds the brush, and Escape puts it down', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    const picture = node(window, '灯塔')
    await picture.locator('.card2d-title > svg').dblclick()
    const rail = editRail(window)
    const lit = rail.getByRole('button', { pressed: true })
    await rail.getByRole('button', { name: '局部重绘' }).click()
    await editPage(window).getByRole('button', { name: '画笔' }).click()
    await expect(lit).toHaveCount(1)
    await expect(lit).toHaveAccessibleName('局部重绘')
    await expect(window.locator('.mask-tool')).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(lit).toHaveCount(0)
    await expect(window.locator('.mask-tool')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('选择 puts down the mask tool everywhere: neither the rail nor the step’s settings still show a way to draw lit', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    const picture = node(window, '灯塔')
    await picture.locator('.card2d-title > svg').dblclick()
    const rail = editRail(window)
    await rail.getByRole('button', { name: '局部重绘' }).click()
    const modes = editPage(window).getByRole('toolbar', { name: '选区' })
    await expect(modes.getByRole('button', { name: '画笔', pressed: true })).toBeVisible()
    await modes.getByRole('button', { name: '画笔' }).click()
    await window.keyboard.press('v')
    await expect(modes).toHaveCount(0)
    await expect(rail.getByRole('button', { pressed: true })).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a step not set up cannot be run: the run button is greyed and says what the step lacks', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    const picture = node(window, '灯塔')
    await picture.locator('.card2d-title > svg').dblclick()
    await editRail(window).getByRole('button', { name: '局部重绘' }).click()
    const run = editPanel(window).getByRole('button', { name: '重绘' })
    await expect(run).toBeDisabled()
    await expect(run).toHaveAttribute('aria-description', /选区|画|涂|区域/)
  } finally {
    await app.close()
  }
})

test('Escape puts the crop away before a second Escape leaves the page', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    const picture = node(window, '灯塔')
    await picture.locator('.card2d-title > svg').dblclick()
    await editRail(window).getByRole('button', { name: '裁剪' }).click()
    await expect(window.locator('.crop-frame')).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(window.locator('.crop-frame')).toHaveCount(0)
    await expect(editPage(window)).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(editPage(window)).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a step run shows its result on the picture, and 对比 its input: while the pointer holds it, even off the button, and from one click to the next', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    const picture = node(window, '灯塔')
    await picture.locator('.card2d-title > svg').dblclick()
    await editRail(window).getByRole('button', { name: '裁剪' }).click()
    await expect(window.locator('.crop-frame')).toBeVisible()
    await editPage(window).getByRole('button', { name: '右转 90°' }).click()
    await editPanel(window).getByRole('button', { name: '完成' }).click()
    // The landscape picture turned a quarter stands upright: the result, with the crop frame put away.
    const upright = () =>
      picture
        .locator('.pile .card img')
        .first()
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalHeight > img.naturalWidth)
    await expect.poll(upright).toBe(true)
    await expect(window.locator('.crop-frame')).toHaveCount(0)
    const compare = editPage(window).getByRole('button', { name: /^对比/ })
    const box = (await compare.boundingBox())!
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await window.mouse.down()
    const pressed = Date.now()
    await window.mouse.move(box.x - 200, box.y - 200, { steps: 4 })
    await expect.poll(upright).toBe(false)
    // A press let go of within a quarter of a second is a click, however fast the picture changed.
    await expect.poll(() => Date.now() - pressed).toBeGreaterThan(300)
    await window.mouse.up()
    await expect.poll(upright).toBe(true)
    await compare.click()
    await expect.poll(upright).toBe(false)
    await expect(editPage(window).getByRole('status').filter({ hasText: '原图' })).toBeVisible()
    await compare.click()
    await expect.poll(upright).toBe(true)
  } finally {
    await app.close()
  }
})

/** Opens the redraw tool in object mode on the one-picture page. */
async function objectMode(window: Page) {
  await makePicture(window, [0.5, 0.4], '灯塔')
  const picture = node(window, '灯塔')
  await picture.locator('.card2d-title > svg').dblclick()
  await editRail(window).getByRole('button', { name: '局部重绘' }).click()
  // Taken in hand, the tool has the engine look at the picture; past its answer, every ask is of a click.
  const looked = window.waitForResponse('**/rpc/selectObject')
  await editPage(window).getByRole('button', { name: '选择对象' }).click()
  await looked
  const panel = editPanel(window)
  const tool = window.locator('.mask-tool')
  /** Clicks the picture at a share of its width and height, once the page has brought it to its place. */
  const click = async (x: number, y: number, alt = false) => {
    await stillCamera(window)
    const box = (await tool.boundingBox())!
    await tool.click({ position: { x: box.width * x, y: box.height * y }, modifiers: alt ? ['Alt'] : [] })
  }
  /** The mask's red at a share of its width and height: 255 selected, 0 not. */
  const shade = (x: number, y: number) =>
    tool
      .locator('canvas')
      .evaluate(
        (el: HTMLCanvasElement, [x, y]) =>
          el.getContext('2d')?.getImageData(Math.floor(el.width * x!), Math.floor(el.height * y!), 1, 1).data[0],
        [x, y],
      )
  return { panel, click, shade }
}

// The fake backend selects a disc around each point to include, less one around each point to exclude.
test('clicking an object in a redraw step fills the mask, another click adds to the object and an Alt-click takes from it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const { click, shade } = await objectMode(window)
    await click(0.5, 0.5)
    await expect.poll(async () => [await shade(0.5, 0.5), await shade(0.2, 0.5), await shade(0, 0)]).toEqual([255, 0, 0])
    // Each click asks again with all the object's points, and its answer replaces the object's part of the mask.
    await click(0.2, 0.5)
    await expect.poll(() => shade(0.2, 0.5)).toBe(255)
    expect(await shade(0.5, 0.5)).toBe(255)
    await click(0.5, 0.5, true)
    await expect.poll(() => shade(0.5, 0.5)).toBe(0)
    expect([await shade(0.2, 0.5), await shade(0, 0)]).toEqual([255, 0])
  } finally {
    await app.close()
  }
})

test('an Alt-click on an object first takes it out of the mask', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const { click, shade } = await objectMode(window)
    await editPage(window).getByRole('button', { name: '画笔' }).click()
    await click(0.2, 0.5)
    await expect.poll(() => shade(0.2, 0.5)).toBe(255)
    await editPage(window).getByRole('button', { name: '选择对象' }).click()
    await editPage(window).getByRole('button', { name: '反选' }).click()
    await expect.poll(() => shade(0.5, 0.5)).toBe(255)
    await click(0.5, 0.5, true)
    await expect.poll(() => shade(0.5, 0.5)).toBe(0)
    expect(await shade(0, 0)).toBe(255)
  } finally {
    await app.close()
  }
})

// The modes' buttons sit side by side, each with a hit area larger than it is drawn: one must not take another's click.
test('each selection mode of a redraw step is chosen by a click on its own button', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await objectMode(window)
    const modes = editPage(window).getByRole('toolbar', { name: '选区' })
    for (const name of ['画笔', '套索']) {
      await modes.getByRole('button', { name }).click()
      await expect(modes.getByRole('button', { name, pressed: true })).toBeVisible()
    }
  } finally {
    await app.close()
  }
})

test('an object’s clicks are marked on the picture: + for each that adds, − for one that takes away', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const { click, shade } = await objectMode(window)
    await click(0.5, 0.5)
    await click(0.2, 0.5)
    await click(0.5, 0.5, true)
    await expect.poll(() => shade(0.5, 0.5)).toBe(0)
    await expect(window.locator('.mask-point')).toHaveText(['+', '+', '−'])
  } finally {
    await app.close()
  }
})

test('a painted colour changes under the brush as the person picks another colour, without a generation press', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    const picture = node(window, '灯塔')
    await picture.locator('.card2d-title > svg').dblclick()
    await editRail(window).getByRole('button', { name: '只改颜色' }).click()
    const tool = window.locator('.mask-tool')
    await expect(tool).toBeVisible()
    await stillCamera(window)
    const shown = picture.locator('.pile .card img').first()
    const asset = () => shown.evaluate((img: HTMLImageElement) => img.currentSrc.split('/').at(-1)!)
    const middle = (previous: string) =>
      shown.evaluate((img: HTMLImageElement, before) => {
        if (!img.complete || !img.naturalWidth || img.currentSrc.split('/').at(-1) === before) return
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 1
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, Math.floor(img.naturalWidth / 2), Math.floor(img.naturalHeight / 2), 1, 1, 0, 0, 1, 1)
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
        return r! > Math.max(g!, b!) ? 'red' : b! > Math.max(r!, g!) ? 'blue' : 'other'
      }, previous)
    const colour = editPanel(window).getByLabel('目标颜色')
    await shown.evaluate((img: HTMLImageElement) => img.decode())
    const original = await asset()
    await colour.fill('#ff0000')
    await tool.click()
    await expect.poll(() => middle(original)).toBe('red')
    const red = await asset()
    await colour.fill('#0000ff')
    await expect.poll(() => middle(red)).toBe('blue')
    await expect(editPage(window).getByRole('button', { name: '画笔', pressed: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a single click paints a round mask without dragging and an Alt-click erases it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const { click, shade } = await objectMode(window)
    await editPage(window).getByRole('button', { name: '画笔' }).click()
    await click(0.5, 0.5)
    await expect.poll(() => shade(0.5, 0.5)).toBe(255)
    expect(await shade(0.52, 0.5)).toBe(255)
    expect(await shade(0.54, 0.5)).toBe(0)
    await click(0.5, 0.5, true)
    await expect.poll(() => shade(0.5, 0.5)).toBe(0)
  } finally {
    await app.close()
  }
})

test('the brush’s outline follows the pointer at the size it paints, and turns to the eraser’s while Alt is held', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await objectMode(window)
    await editPage(window).getByRole('button', { name: '画笔' }).click()
    const tool = window.locator('.mask-tool')
    // The page is still fitting the picture as it opens.
    await stillCamera(window)
    const box = (await tool.boundingBox())!
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    const outline = tool.locator('.mask-ring')
    // The brush is 6% of the picture's width across, at whatever zoom the picture is shown.
    await expect.poll(async () => Math.abs((await outline.boundingBox())!.width - box.width * 0.06)).toBeLessThan(1.5)
    await expect(tool.locator('.mask-ring.less')).toHaveCount(0)
    await window.keyboard.down('Alt')
    await window.mouse.move(box.x + box.width / 3, box.y + box.height / 2)
    await expect(tool.locator('.mask-ring.less')).toHaveCount(1)
    await window.keyboard.up('Alt')
  } finally {
    await app.close()
  }
})

test('inverting the mask while an object is being found drops the answer and stops saying the picture is being analysed', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const { click, shade } = await objectMode(window)
    await editPage(window).getByRole('button', { name: '画笔' }).click()
    await click(0.2, 0.5)
    const invert = editPage(window).getByRole('button', { name: '反选' })
    await expect(invert).toBeEnabled()
    const looked = window.waitForResponse('**/rpc/selectObject')
    await editPage(window).getByRole('button', { name: '选择对象' }).click()
    await looked
    let hold: (route: Route) => void = () => undefined
    const held = new Promise<Route>((resolve) => (hold = resolve))
    await app.context().route('**/rpc/selectObject', (route) => hold(route))
    await click(0.5, 0.5)
    await held
    await invert.click()
    await expect(editPage(window).getByText('正在分析图片…')).toHaveCount(0)
    await expect.poll(() => shade(0, 0)).toBe(255)
    const answered = window.waitForResponse('**/rpc/selectObject')
    await (await held).continue()
    await answered
    await expect.poll(async () => [await shade(0.5, 0.5), await shade(0, 0)]).toEqual([255, 255])
  } finally {
    await app.close()
  }
})

test('a redraw that makes two variants shows the first, a click shows another on its card, undo and → go between them, and → in another field leaves them', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const { panel, click } = await objectMode(window)
    await click(0.5, 0.5)
    await panel.locator('.field', { hasText: '数量' }).getByRole('radio', { name: '2' }).click()
    await panel.getByRole('button', { name: '重绘' }).click()
    const variants = panel.getByRole('radiogroup', { name: '结果' }).getByRole('radio')
    await expect(variants).toHaveCount(2, TWO_RUNS)
    const checked = () => variants.evaluateAll((els) => els.map((el) => el.getAttribute('aria-checked') === 'true'))
    await expect.poll(checked).toEqual([true, false])
    await variants.nth(1).click()
    await expect.poll(checked).toEqual([false, true])
    await window.keyboard.press('Control+z')
    await expect.poll(checked).toEqual([true, false])
    await window.keyboard.press('ArrowRight')
    await expect.poll(checked).toEqual([false, true])
    // → in another control of the panel is that control's own: the undo that follows takes back the → above, not a
    // choice made by this one.
    await panel.locator('.field', { hasText: '数量' }).getByRole('radio', { name: '2' }).focus()
    await window.keyboard.press('ArrowRight')
    await window.keyboard.press('Control+z')
    await expect.poll(checked).toEqual([true, false])
  } finally {
    await app.close()
  }
})

test('undo brings back a deleted picture', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '要删的图')
    await node(window, '要删的图').click()
    await window.keyboard.press('Delete')
    await expect(window.locator('.node')).toHaveCount(0)
    await window.keyboard.press('Control+z')
    await expect(node(window, '要删的图')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('in the 3D view a digit chooses a card and the wheel the next, and a change made in the inspector after it counts', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '海边')
    await node(window, '海边').click()
    await window.keyboard.press('Enter')
    await expect(window.locator('.focus-scene.open')).toHaveCount(1)
    // Two more results, so two older ones stand behind it.
    for (const results of [2, 3]) {
      await window.keyboard.press('Control+Enter')
      await expect(window.locator('.focus-card.result')).toHaveCount(results - 1, TWO_RUNS)
    }
    await window.keyboard.press('1')
    const chosen = window.locator('.focus-card.result.chosen')
    await expect(chosen).toHaveAttribute('aria-label', '第 2 张')
    await window.mouse.move(200, 400)
    await window.mouse.wheel(0, 120)
    await expect(chosen).toHaveAttribute('aria-label', '第 1 张')
    // The first Escape puts the card down, the second leaves.
    await window.keyboard.press('Escape')
    await expect(chosen).toHaveCount(0)
    await window.keyboard.press('Escape')
    await expect(window.locator('.focus-scene.open')).toHaveCount(0)
    // The scheduler is among the settings under 高级, which starts folded.
    const params = await openParams(window)
    await params.getByRole('button', { name: '高级', exact: true }).click()
    await params.getByRole('radio', { name: 'karras' }).click()
    await expect(node(window, '海边').locator('.card2d-tag.warn')).toHaveText('已改动')
  } finally {
    await app.close()
  }
})

test("an open picture's focus view fits in the window", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '海边')
    await node(window, '海边').click()
    await window.keyboard.press('Enter')
    await window.keyboard.press('Control+Enter')
    const cards = window.locator('.focus-scene.open .focus-card')
    await expect(window.locator('.focus-card.result')).toHaveCount(1, TWO_RUNS)
    // Measured once the camera has flown in.
    await expect(window.locator('.canvas.moving')).toHaveCount(0)
    const [width, height] = await window.evaluate(() => [innerWidth, innerHeight])
    for (const card of await cards.all()) {
      const box = (await card.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(width ?? 0)
      expect(box.y + box.height).toBeLessThanOrEqual(height ?? 0)
    }
  } finally {
    await app.close()
  }
})

test("a picture's 提交内容 section lists what it would run as, and shows the request it would send with no paths in it", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.4, 0.3], '海边')
    await node(window, '海边').click()
    const inspector = await openParams(window)
    // Folded at first, as it asks the kernel each time it shows.
    await inspector.getByRole('button', { name: '提交内容', exact: true }).click()
    await expect(inspector.locator('.flow-name')).toHaveText(['输入', '模型', 'LoRA', '采样', '尺寸', '编辑步骤', '输出'])
    await inspector.getByRole('switch', { name: '原始请求' }).click()
    await expect(inspector.locator('.flow-json')).toContainText('"prompt": "海边"')
    await expect(inspector.locator('.flow-json')).not.toContainText(/"(\/|[A-Za-z]:\\)/)
  } finally {
    await app.close()
  }
})

test("double-clicking a picture's name renames it", async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '旧名字')
    await node(window, '旧名字').click()
    const picture = window.locator('.node.selected')
    await picture.locator('.card2d-name').dblclick()
    await picture.locator('input.rename').fill('新名字')
    await window.keyboard.press('Enter')
    await expect(picture.locator('.card2d-name')).toHaveText('新名字')
    await expect(node(window, '新名字')).toBeVisible()
    // The Enter that ends the name opens nothing.
    await expect(window.locator('.focus-scene.open')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('dragging with the right button moves the canvas, and the mouse wheel zooms', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '海')
    await window.keyboard.press('Escape')
    const picture = node(window, '海')
    const before = await picture.boundingBox()
    await window.mouse.move(150, 500)
    await window.mouse.down({ button: 'right' })
    await window.mouse.move(250, 550, { steps: 4 })
    await window.mouse.up({ button: 'right' })
    await expect.poll(async () => ((await picture.boundingBox())?.x ?? 0) - (before?.x ?? 0)).toBeGreaterThanOrEqual(100)
    const wide = (await picture.boundingBox())?.width ?? 0
    await window.mouse.wheel(0, -100)
    await expect.poll(async () => (await picture.boundingBox())?.width ?? 0).toBeGreaterThan(wide * 1.1)
  } finally {
    await app.close()
  }
})

test('a picture loads the file that fits its size on screen: its smallest thumbnail far away, its full file close up', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '远山')
    const img = media(window, '远山').getByRole('img', { name: '远山' })
    await expect(img).toBeVisible()
    await window.keyboard.press('Escape')
    const box = await img.boundingBox()
    if (!box) throw new Error('the picture has no box')
    // Zoomed about the pointer, so the picture stays in view.
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    const zoom = async (notches: number, dy: number) => {
      await window.keyboard.down('Control')
      for (let i = 0; i < notches; i++) await window.mouse.wheel(0, dy)
      await window.keyboard.up('Control')
    }
    const decodedWidth = () => img.evaluate((i: HTMLImageElement) => (i.complete ? i.naturalWidth : 0))
    // About a tenth: further out the picture is a dot and loads nothing at all.
    await zoom(3, 100)
    await expect(img).toHaveAttribute('src', /^thumbs\/64\//)
    await expect.poll(decodedWidth).toBe(64)
    await zoom(12, -100)
    await expect(img).toHaveAttribute('src', /^assets\//)
    await expect.poll(decodedWidth).toBeGreaterThan(64)
  } finally {
    await app.close()
  }
})

test('far out, pictures become blocks and a frame name shrinks to the room above its frame', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.6, 0.3], '乙')
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    await node(window, '乙').click()
    await window.keyboard.press('l')
    await window.mouse.click(120, 600)
    await window.keyboard.press('Control+a')
    await window.getByRole('button', { name: /^编组/ }).click()
    await window.keyboard.press('Escape')
    await expect(window.locator('.node.selected')).toHaveCount(0)
    // Fitting a draft in a short window can leave the camera below 100%.
    await window.keyboard.press('Control+0')
    await expect.poll(async () => (await stillCamera(window)).z).toBe(1)
    const name = window.locator('.frame-name')
    const height = async () => (await name.boundingBox())?.height ?? 0
    const close = await height()
    const size = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move((size[0] ?? 0) / 2, (size[1] ?? 0) / 2)
    // Two steps leave a 320 px picture compact at 123 px; three put it well inside the block tier at 76 px.
    await window.keyboard.down('Control')
    for (let i = 0; i < 3; i++) await window.mouse.wheel(0, 40)
    await window.keyboard.up('Control')
    await expect(window.locator('.node[data-tier="block"]')).toHaveCount(2)
    await expect(window.locator('.canvas.moving')).toHaveCount(0)
    // Above a frame are the world px between cards and a card's chrome; a taller name lies on the card above.
    const room = await name.evaluate((el, above) => {
      const frame = el.closest<HTMLElement>('.frame')
      return frame ? (above * frame.getBoundingClientRect().width) / frame.offsetWidth : 0
    }, CARD_GAP + CARD_CHROME.top)
    expect(await height()).toBeLessThan(close)
    expect(await height()).toBeLessThanOrEqual(room + 0.5)
    // A liked block keeps its mark without drawing the full card's heart.
    await expect(node(window, '乙').getByRole('img', { name: '喜欢', exact: true })).toBeVisible()
    await expect(window.locator('.node[data-tier="block"] .card2d-liked')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('zoomed out to half, a picture still offers its port, and a line dragged onto another shows its sockets', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '参考')
    await makePicture(window, [0.6, 0.3], '成图')
    const source = node(window, '参考')
    const target = node(window, '成图')
    await expect(target).toBeVisible(TWO_RUNS)
    await window.keyboard.press('Escape')
    const size = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move((size[0] ?? 0) / 2, (size[1] ?? 0) * 0.4)
    // One notch: about half, where a 320 px picture is 160 px on screen, below the full level.
    await window.keyboard.down('Control')
    await window.mouse.wheel(0, 100)
    await window.keyboard.up('Control')
    await expect(source).toHaveAttribute('data-tier', 'compact')
    await startWire(window, source)
    // Over the picture, the dragged wire reveals only the compatible named input.
    await aimInput(window, target, 'reference')
    await expect(target.locator('.drop-zone.target .drop-zone-name')).toHaveText(/^作为参考图/)
    await window.mouse.up()
  } finally {
    await app.close()
  }
})

test('settings turn the stars on, remember the choice after a restart, and turn them off again', async () => {
  const home = newHome()
  const first = await launch(home)
  try {
    const window = await first.firstWindow()
    await expect(window.locator('.canvas')).toBeVisible()
    await expect(window.locator('canvas.sky')).toBeHidden()
    await makePicture(window, [0.4, 0.3], '灯塔')
    await expect(node(window, '灯塔')).toBeVisible()
    await expect(window.locator('canvas.sky')).toBeHidden()
    await openSidebar(window)
    await window.getByRole('button', { name: '设置', exact: true }).click()
    await expect(window.locator('canvas.sky')).toBeHidden()
    await window.getByRole('button', { name: '外观与动画', exact: true }).click()
    await window.getByRole('radio', { name: '星空', exact: true }).click()
    await window.keyboard.press('Escape')
    await expect(window.locator('.place')).toHaveCount(0)
    await expect(window.locator('canvas.sky')).toBeVisible()
  } finally {
    await first.close()
  }
  const second = await launch(home)
  try {
    const window = await second.firstWindow()
    await expect(node(window, '灯塔')).toBeVisible()
    await expect(window.locator('canvas.sky')).toBeVisible()
    await openSidebar(window)
    await window.getByRole('button', { name: '设置', exact: true }).click()
    await window.getByRole('button', { name: '外观与动画', exact: true }).click()
    await window.getByRole('radio', { name: '纯色', exact: true }).click()
    await window.keyboard.press('Escape')
    await expect(window.locator('canvas.sky')).toBeHidden()
  } finally {
    await second.close()
  }
})

test('with the 3D view off, Enter opens the picture page flat, without the way to 3D, and a change to 原图 there counts', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await openSidebar(window)
    await window.getByRole('button', { name: '设置', exact: true }).click()
    await window.getByRole('button', { name: '画布与输入', exact: true }).click()
    await window.getByRole('switch', { name: '3D 视图' }).click()
    await window.keyboard.press('Escape')
    await expect(window.locator('.place')).toHaveCount(0)
    await makePicture(window, [0.4, 0.3], '海边')
    await node(window, '海边').click()
    await window.keyboard.press('Enter')
    await expect(editPage(window)).toBeVisible()
    await expect(window.locator('.focus-scene')).toHaveCount(0)
    await expect(editPage(window).getByRole('button', { name: '3D 视图' })).toHaveCount(0)
    const original = editStates(window).locator('.state-card').filter({ hasText: '原图' })
    await original.locator('.state-open').click()
    // The scheduler is in 高级, under 更多参数: both start folded.
    await editPanel(window).getByText('更多参数', { exact: true }).click()
    await editPanel(window).getByRole('button', { name: '高级', exact: true }).click()
    await editPanel(window).getByRole('radio', { name: 'karras' }).click()
    await expect(original.locator('.state-tag')).toHaveText('已改动')
  } finally {
    await app.close()
  }
})

test('copy and paste brings a picture back next to the pointer, and one undo takes the paste away', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '复制我')
    await node(window, '复制我').click()
    await window.keyboard.press('Control+c')
    await window.mouse.move(700, 300)
    await window.keyboard.press('Control+v')
    await expect(node(window, '复制我')).toHaveCount(2)
    await window.keyboard.press('Control+z')
    await expect(node(window, '复制我')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('several selected pictures can be grouped, and moving the group moves the pictures in it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // The second picture's pan brings its output port clear of the window's edge too, which leaves the group's corner under the tool rail in the smallest window.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.6, 0.3], '乙')
    // Select-all belongs to the canvas only once the new picture is made and its description box has let go of the keys.
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    await window.mouse.click(120, 600)
    await window.keyboard.press('Control+a')
    await expect(window.locator('.selection-bar')).toContainText('已选 2 张')
    await window.getByRole('button', { name: /^编组/ }).click()
    await expect(window.locator('.frame')).toHaveCount(1)
    // The camera pans the new frame below the header. Drag from its settled corner, not the header above it.
    await stillCamera(window)
    const before = await node(window, '甲').boundingBox()
    const frame = await window.locator('.frame').boundingBox()
    await window.mouse.move((frame?.x ?? 0) + 12, (frame?.y ?? 0) + 12)
    await window.mouse.down()
    await window.mouse.move((frame?.x ?? 0) + 92, (frame?.y ?? 0) + 72, { steps: 5 })
    await window.mouse.up()
    await expect.poll(async () => ((await node(window, '甲').boundingBox())?.x ?? 0) - (before?.x ?? 0)).toBeGreaterThan(60)
  } finally {
    await app.close()
  }
})

type Box = { x: number; y: number; width: number; height: number } | null
/** Whether two boxes on screen overlap. */
const overlap = (a: Box, b: Box) => !!a && !!b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

test('the toolbar of pictures panned to the top of the window goes below them, inside the window', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.35, 0.3], '甲')
    await makePicture(window, [0.65, 0.3], '乙')
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    await window.keyboard.press('Escape')
    // Panned up by a drag with the right button until the pictures' cards meet the window's top edge.
    const top = (await node(window, '甲').boundingBox())?.y ?? 0
    const from = (await window.evaluate(() => innerHeight)) - 60
    await window.mouse.move(150, from)
    await window.mouse.down({ button: 'right' })
    await window.mouse.move(150, from - top, { steps: 4 })
    await window.mouse.up({ button: 'right' })
    await window.keyboard.press('Control+a')
    const bar = window.locator('.toolbar2d-pill')
    await expect(bar).toContainText('已选 2 张')
    const box = await bar.boundingBox()
    const card = await node(window, '甲').boundingBox()
    expect({ inside: (box?.y ?? -1) >= 0, below: (box?.y ?? 0) > (card?.y ?? 0) }).toEqual({ inside: true, below: true })
  } finally {
    await app.close()
  }
})

test('the toolbar of a picture with another just above it goes below it, clear of the one above', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Tall enough for the toolbar to fit below the lower picture, its control row and all.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900))
    await makePicture(window, [0.45, 0.18], '上')
    await makePicture(window, [0.45, 0.75], '下')
    await expect(node(window, '下')).toBeVisible(TWO_RUNS)
    await window.keyboard.press('Escape')
    // Dragged up by its picture until its card meets the bottom of the one above.
    const above = await node(window, '上').boundingBox()
    const below = await media(window, '下').boundingBox()
    const card = await node(window, '下').boundingBox()
    if (!above || !below || !card) throw new Error('the pictures are not on screen')
    const lift = card.y - (above.y + above.height)
    await window.mouse.move(below.x + below.width / 2, below.y + below.height / 2)
    await window.mouse.down()
    await window.mouse.move(below.x + below.width / 2, below.y + below.height / 2 - lift, { steps: 6 })
    await window.mouse.up()
    await node(window, '下').click()
    const bar = window.locator('.toolbar2d-pill')
    await expect(bar).toBeVisible()
    expect(overlap(await bar.boundingBox(), await node(window, '上').locator('.card2d-stack').boundingBox())).toBe(false)
  } finally {
    await app.close()
  }
})

test('in the smallest window the minimap is folded, and the zoom pill keeps its corner clear of the inspector and the toolbar', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await makePicture(window, [0.75, 0.8], '角落')
    await expect(node(window, '角落')).toBeVisible(TWO_RUNS)
    await stillCamera(window)
    const bar = window.locator('.toolbar2d-pill')
    const panel = await openParams(window)
    await stillCamera(window)
    await expect(bar).toBeVisible()
    const [pill, size] = [
      await window.locator('.zoom-cluster').boundingBox(),
      await window.evaluate(() => ({ w: innerWidth, h: innerHeight })),
    ]
    if (!pill) throw new Error('no zoom pill')
    expect({
      folded: await window.locator('.minimap.open').count(),
      cornered: pill.x + pill.width > size.w - 40 && pill.y + pill.height > size.h - 40,
      underInspector: overlap(pill, await panel.boundingBox()),
      underToolbar: overlap(pill, await bar.boundingBox()),
    }).toEqual({ folded: 0, cornered: true, underInspector: false, underToolbar: false })
  } finally {
    await app.close()
  }
})

test('a toast about a selected card at the bottom shows at the top, clear of the card', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await makePicture(window, [0.45, 0.85], '海边的小屋')
    await expect(node(window, '海边的小屋')).toBeVisible(TWO_RUNS)
    await stillCamera(window)
    // The camera brought the whole card in above where toasts show: panned down by a drag with the right button, it
    // reaches there. Motion is reduced meanwhile, as letting go of the drag would throw the canvas on.
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await window.mouse.move(800, 200)
    await window.mouse.down({ button: 'right' })
    await window.mouse.move(800, 260, { steps: 4 })
    await window.mouse.up({ button: 'right' })
    await window.emulateMedia({ reducedMotion: 'no-preference' })
    await stillCamera(window)
    await window.locator('.toolbar2d').getByRole('button', { name: '更多', exact: true }).click()
    await window.getByText('拖出到其他应用', { exact: true }).click()
    const toast = window.locator('.toasts p', { hasText: '拖到桌面或其他应用' })
    await expect(toast).toBeVisible()
    const [card, shown, h] = [
      await window.locator('.node.selected').boundingBox(),
      await toast.boundingBox(),
      await window.evaluate(() => innerHeight),
    ]
    if (!card || !shown) throw new Error('no card or no toast')
    // The card reaches down into the band above the window's bottom where toasts show.
    expect({ low: card.y + card.height > h - 64 - shown.height, covered: overlap(card, shown) }).toEqual({ low: true, covered: false })
  } finally {
    await app.close()
  }
})

test('a toast stays beside a 9:16 card that reaches both the top and bottom of a short window', async () => {
  const { app, window } = await smallFirstRun()
  try {
    await dropPicture(app, window, 90, 160)
    const selected = window.locator('.node.selected')
    await expect(selected).toBeVisible()
    await stillCamera(window)
    await window.locator('.toolbar2d').getByRole('button', { name: '更多', exact: true }).click()
    await window.getByText('拖出到其他应用', { exact: true }).click()
    const toast = window.locator('.toasts p', { hasText: '拖到桌面或其他应用' })
    await expect(toast).toBeInViewport({ ratio: 1 })
    const card = await selected.boundingBox()
    const shown = await toast.boundingBox()
    if (!card || !shown) throw new Error('no card or no toast')
    expect(card.y).toBeLessThan(64 + shown.height)
    expect(card.y + card.height).toBeGreaterThan(640 - 64 - shown.height)
    expect(overlap(card, shown)).toBe(false)
  } finally {
    await app.close()
  }
})

test('N and the view panel step from one group to the next, and Alt+← and Alt+→ walk back and forward through them', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Far enough apart that going from one to the other is a stop of its own in the camera's history.
    await makePicture(window, [0.15, 0.3], '甲')
    await makePicture(window, [0.85, 0.3], '乙')
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    // Bringing the second into the room moved the first out of the window: fit both back in.
    await window.keyboard.press('Escape')
    await window.keyboard.press('Shift+Digit1')
    for (const name of ['甲', '乙']) {
      await node(window, name).click()
      await window.keyboard.press('Control+g')
    }
    await window.keyboard.press('Escape')
    await expect(window.locator('.frame')).toHaveCount(2)
    /** The name of the frame the middle of the window is in, or null. */
    const centred = () =>
      window.evaluate(() => {
        const [x, y] = [innerWidth / 2, innerHeight / 2]
        const frame = [...document.querySelectorAll('.frame')].find((f) => {
          const r = f.getBoundingClientRect()
          return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
        })
        return frame?.querySelector('.frame-name')?.textContent ?? null
      })
    // Wait for the camera to rest: the glide to the frame may still be on when N is pressed.
    await window.evaluate(
      () =>
        new Promise<void>((resolve) => {
          let at = ''
          let same = 0
          const frame = () => {
            const now = [...document.querySelectorAll('.frame')].map((f) => f.getBoundingClientRect().x).join()
            same = now === at ? same + 1 : 0
            at = now
            if (same >= 3) resolve()
            else requestAnimationFrame(frame)
          }
          frame()
        }),
    )
    // From inside a frame N goes to the other one, from between them to the nearest: so which one it is depends on where the camera rests.
    const start = await centred()
    await window.keyboard.press('n')
    await expect
      .poll(async () => {
        const now = await centred()
        return now !== null && now !== start
      })
      .toBe(true)
    const first = await centred()
    const second = first === '画框 1' ? '画框 2' : '画框 1'
    await window.getByRole('button', { name: /^缩放 \d+%$/ }).click()
    await window.getByRole('button', { name: /^下一个画框/ }).click()
    await expect.poll(centred).toBe(second)
    await window.keyboard.press('Escape')
    await window.keyboard.press('Alt+ArrowLeft')
    await expect.poll(centred).toBe(first)
    await window.keyboard.press('Alt+ArrowRight')
    await expect.poll(centred).toBe(second)
  } finally {
    await app.close()
  }
})

test('a view saved from the view panel comes back with Alt+1 after a pan, shows nowhere on the canvas, stays after a restart, and renaming and deleting it undo', async () => {
  const home = newHome()
  const first = await launch(home)
  /** The saved views listed in the open view panel. */
  const saved = (window: Page) => window.locator('.saved-view .item')
  const openViewPanel = async (window: Page) => {
    await window.getByRole('button', { name: /^缩放 \d+%$/ }).click()
  }
  try {
    const window = await first.firstWindow()
    await makePicture(window, [0.5, 0.5], '灯塔')
    await expect(node(window, '灯塔')).toBeVisible()
    await window.keyboard.press('Escape')
    await openViewPanel(window)
    await window.getByRole('button', { name: '保存当前视图' }).click()
    await expect(saved(window)).toHaveCount(1)
    await expect(saved(window).locator('span')).toHaveText('视图 1')
    await window.keyboard.press('Escape')
    const camera = () => cameraOf(window)
    const before = await camera()
    await window.mouse.move(150, 500)
    await window.mouse.down({ button: 'right' })
    await window.mouse.move(450, 650, { steps: 4 })
    await window.mouse.up({ button: 'right' })
    await expect.poll(async () => (await camera()).x - before.x).toBeGreaterThanOrEqual(250)
    await window.keyboard.press('Alt+1')
    await expect
      .poll(async () => {
        const c = await camera()
        return Math.max(Math.abs(c.x - before.x), Math.abs(c.y - before.y), Math.abs(c.z - before.z) * 1000)
      })
      .toBeLessThan(1)
    await expect(window.locator('.missing-node')).toHaveCount(0)
  } finally {
    await first.close()
  }
  const second = await launch(home)
  try {
    const window = await second.firstWindow()
    await expect(node(window, '灯塔')).toBeVisible()
    await openViewPanel(window)
    await expect(saved(window).locator('span')).toHaveText(['视图 1'])
    await window.getByRole('button', { name: '重命名', exact: true }).click()
    await window.getByRole('textbox', { name: '视图名称' }).fill('海边')
    await window.keyboard.press('Enter')
    await expect(saved(window).locator('span')).toHaveText(['海边'])
    await window.getByRole('button', { name: '删除视图' }).click()
    await expect(saved(window)).toHaveCount(0)
    await window.keyboard.press('Control+z')
    await expect(saved(window).locator('span')).toHaveText(['海边'])
    await window.keyboard.press('Control+z')
    await expect(saved(window).locator('span')).toHaveText(['视图 1'])
  } finally {
    await second.close()
  }
})

test('Ctrl+F finds a picture by a word of its description, Enter glides there and flashes it, and Escape lets the others back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Far apart, so the camera has to move to have either in the middle.
    await makePicture(window, [0.15, 0.3], '海边的灯塔')
    await makePicture(window, [0.85, 0.3], '雪山下的木屋')
    await expect(node(window, '雪山下的木屋')).toBeVisible(TWO_RUNS)
    await window.mouse.click(120, 600)
    await window.keyboard.press('Control+f')
    await window.getByRole('textbox', { name: '搜索画布' }).fill('灯塔')
    await expect(window.locator('.flyout .hit')).toHaveCount(1)
    await expect(node(window, '雪山下的木屋')).toHaveClass(/\bdimmed\b/)
    await window.keyboard.press('Enter')
    const lighthouse = node(window, '海边的灯塔')
    await expect(lighthouse.locator('.pulse')).toHaveCount(1)
    // In the middle of the room right of the search, which stays open over the window's left, and clear of it.
    await expect
      .poll(() =>
        lighthouse.evaluate((el) => {
          const r = el.getBoundingClientRect()
          const search = document.querySelector('.search .flyout')!.getBoundingClientRect().right
          const [x, y] = [(search + innerWidth) / 2, innerHeight / 2]
          return r.left >= search && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
        }),
      )
      .toBe(true)
    await window.keyboard.press('Escape')
    await expect(window.getByRole('textbox', { name: '搜索画布' })).toHaveCount(0)
    await expect(window.locator('.node.dimmed')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('a choice in the zoom menu closes it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: /^缩放 \d+%$/ }).click()
    const menu = window.locator('.zoom-cluster .flyout')
    await menu.getByRole('button', { name: /^100%/ }).click()
    await expect(menu).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('Escape closes the tool rail’s ⋯ menu and leaves the picture selected', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.4], '灯塔')
    await window.getByRole('navigation', { name: '工具' }).getByRole('button', { name: '更多', exact: true }).click()
    const menu = window.locator('.rail .flyout')
    await expect(menu).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(window.locator('.node.selected')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('the minimap starts folded with one picture, M unfolds it opaque, dragging its view pans by as much, and it stays as left after a restart', async () => {
  const home = newHome()
  const first = await launch(home)
  try {
    const window = await first.firstWindow()
    await makePicture(window, [0.5, 0.5], '雪山')
    await expect(node(window, '雪山')).toBeVisible()
    await expect(window.getByRole('button', { name: /^展开小地图/ })).toBeVisible()
    await expect(window.locator('.minimap-map')).toHaveCount(0)
    await window.keyboard.press('Escape')
    await window.keyboard.press('m')
    const area = window.locator('.minimap-view')
    await expect(area).toBeVisible()
    // The map unfolds out of its button; until it has, a press on its far side lands on the canvas behind it.
    await window.locator('.minimap-map').evaluate((map) => Promise.all(map.getAnimations().map((a) => a.finished)))
    // Opaque at rest, only its tiles dimmed, so the cards under it do not show through.
    expect(await window.locator('.minimap-map').evaluate((map) => getComputedStyle(map).opacity)).toBe('1')
    const camera = () => cameraOf(window)
    const before = await camera()
    const box = await area.boundingBox()
    if (!box) throw new Error('the minimap shows no view')
    // Grabbed off its middle: the view must not jump to centre on the pointer.
    const grab = { x: box.x + box.width * 0.25, y: box.y + box.height * 0.25 }
    await window.mouse.move(grab.x, grab.y)
    await window.mouse.down()
    await window.mouse.move(grab.x + 20, grab.y + 10, { steps: 4 })
    await window.mouse.up()
    // Map px per world unit, from the view's width on the map and the window's in the world.
    const k = box.width / ((await window.evaluate(() => innerWidth)) / before.z)
    const after = await camera()
    expect(Math.abs(after.x - before.x - (-20 / k) * before.z)).toBeLessThan(2)
    expect(Math.abs(after.y - before.y - (-10 / k) * before.z)).toBeLessThan(2)
  } finally {
    await first.close()
  }
  const second = await launch(home)
  try {
    const window = await second.firstWindow()
    await expect(node(window, '雪山')).toBeVisible()
    await expect(window.locator('.minimap-map')).toBeVisible()
    await window.keyboard.press('m')
    await expect(window.locator('.minimap-map')).toHaveCount(0)
    await expect(window.getByRole('button', { name: /^展开小地图/ })).toBeVisible()
  } finally {
    await second.close()
  }
})

test('a double-click at the empty canvas’s bottom-left corner starts a new picture', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    // Where notices and questions come up: with none, nothing is there but the canvas.
    await window.mouse.dblclick(180, (await window.evaluate(() => innerHeight)) - 40)
    await expect(window.getByPlaceholder('描述你想要的画面，回车生成')).toBeFocused()
  } finally {
    await app.close()
  }
})

test('a box dragged from empty canvas selects the pictures it reaches into and no others', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.6, 0.3], '乙')
    await expect(node(window, '甲')).toBeVisible()
    await expect(node(window, '乙')).toBeVisible()
    await window.mouse.click(120, 600)
    await expect(window.locator('.canvas.moving')).toHaveCount(0)
    const box = await media(window, '甲').boundingBox()
    if (!box) throw new Error('甲 is not on screen')
    // From below its card, right of its middle: the second picture is placed clear of the first, so the first can sit
    // partly off the window's left edge, where its own left side is the tool rail.
    await window.mouse.move(box.x + box.width / 2 + 60, box.y + box.height + 70)
    await window.mouse.down()
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 })
    await window.mouse.up()
    await expect(node(window, '甲')).toHaveClass(/\bselected\b/)
    await expect(node(window, '乙')).not.toHaveClass(/\bselected\b/)
  } finally {
    await app.close()
  }
})

test('selected pictures compare side by side, a like given there stays on the canvas, and Escape brings them back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.65, 0.5], '乙')
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    await window.mouse.click(120, 600)
    await window.keyboard.press('Control+a')
    await window.keyboard.press('c')
    const compare = window.getByRole('dialog', { name: '对比' })
    await expect(compare.locator('.compare-slot')).toHaveCount(2)
    await compare.locator('.compare-label', { hasText: '乙' }).getByRole('button', { name: '喜欢 L' }).click()
    await window.keyboard.press('Escape')
    await expect(compare).toHaveCount(0)
    await expect(node(window, '乙').getByRole('img', { name: '喜欢', exact: true })).toHaveCount(1)
    await expect(node(window, '甲').getByRole('img', { name: '喜欢', exact: true })).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('comparing has its own way back in the top left, and the tool rail is hidden until it is taken', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.65, 0.5], '乙')
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    await window.mouse.click(120, 600)
    await window.keyboard.press('Control+a')
    await window.keyboard.press('c')
    const compare = window.getByRole('dialog', { name: '对比' })
    await expect(compare.locator('.compare-slot')).toHaveCount(2)
    await expect(window.getByRole('navigation', { name: '工具' })).toHaveCount(0)
    await window.getByRole('button', { name: /^回到画布/ }).click()
    await expect(compare).toHaveCount(0)
    await expect(window.getByRole('navigation', { name: '工具' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('Enter over a compared picture leaves comparing and opens that picture in the focus view', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '甲')
    await makePicture(window, [0.65, 0.5], '乙')
    await expect(node(window, '乙')).toBeVisible(TWO_RUNS)
    await window.mouse.click(120, 600)
    await window.keyboard.press('Control+a')
    await window.keyboard.press('c')
    const compare = window.getByRole('dialog', { name: '对比' })
    await expect(compare.locator('.compare-slot')).toHaveCount(2)
    await compare
      .locator('.compare-item', { has: window.locator('.compare-label', { hasText: '乙' }) })
      .locator('.compare-slot')
      .hover()
    await window.keyboard.press('Enter')
    await expect(compare).toHaveCount(0)
    await expect(window.locator('.focus-scene.open .focus-card.main')).toHaveAttribute('aria-label', '当前：乙')
  } finally {
    await app.close()
  }
})

/** Makes picture `prompt` with four results at once, and selects it. */
async function makeFour(window: Page, prompt: string) {
  await draftAt(window, [0.4, 0.3])
  await window.keyboard.type(prompt)
  const card = window.locator('.draft-card')
  await askFor(window, 4)
  await card.getByRole('button', { name: '生成', exact: true }).click()
  // The four show two by two on the card once they are made, until one is picked: the first, which the picture shows.
  const picture = node(window, prompt)
  await expect(picture.getByRole('group', { name: '这次生成的结果' }).getByRole('button')).toHaveCount(4, TWO_RUNS)
  await picture.getByRole('button', { name: '第 1 张', exact: true }).click()
  await expect(picture.getByRole('group', { name: '这次生成的结果' })).toHaveCount(0)
  await expect((await openParams(window)).getByRole('button', { name: /^第 \d 张/ })).toHaveCount(4)
}

test('变体 shows the current batch, cancels without a copy and starts only the chosen quantity', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    const vary = window.locator('.toolbar2d').getByRole('button', { name: /^变体 4 张/ })
    await vary.click()
    const menu = window.getByRole('dialog', { name: '生成变体' })
    await expect(menu.getByRole('radio', { name: '4 张' })).toBeChecked()
    await expect(menu.getByRole('status')).toContainText('免费')
    await window.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(node(window, '雾中灯塔')).toHaveCount(1)
    await vary.click()
    await menu.getByRole('radio', { name: '2 张' }).click()
    await menu.getByRole('button', { name: '生成 2 张' }).click()
    await expect(node(window, '雾中灯塔')).toHaveCount(2)
    await expect(window.getByRole('group', { name: '这次生成的结果' }).getByRole('button')).toHaveCount(2, TWO_RUNS)
  } finally {
    await app.close()
  }
})

test('一模一样 from review uses the highlighted result’s seed in a single unsubmitted draft', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    await window.keyboard.press('r')
    const review = window.getByRole('dialog', { name: '浏览结果' })
    await expect(review.locator('.review-label')).toContainText('1 / 4')
    await window.keyboard.press('ArrowRight')
    await expect(review.locator('.review-label')).toContainText('2 / 4')
    const seed = (await review.getByText(/^种子 \d+$/).innerText()).slice('种子 '.length)
    await review.getByRole('button', { name: '一模一样' }).click()
    await expect(review).toHaveCount(0)
    const draft = window.locator('.draft-card')
    await expect(draft.locator('.card2d-field')).toHaveValue('雾中灯塔')
    await draft.locator('[data-tip="更多设置"]').click()
    await expect(window.getByRole('menuitemradio', { name: '用原图的种子' })).toBeChecked()
    await expect(window.getByRole('menuitemradio', { name: '1 张', exact: true })).toBeChecked()
    await expect(window.locator('.menu-group').filter({ hasText: '用原图的种子' }).locator('input.number')).toHaveValue(seed)
    await expect(window.locator('.node')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('hover and keyboard focus compare inspector stills without choosing; Escape leaves the selection and click changes it', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    const panel = inspectorOf(window)
    const other = panel.getByRole('button', { name: '第 2 张', exact: true })
    const peek = panel.getByRole('group', { name: '结果对比' })
    const current = panel.locator('.card2d-strip button.current')
    await other.hover()
    await expect(peek.locator('img')).toHaveCount(2)
    await expect(peek.locator('figcaption')).toHaveText(['当前第 1 张', '预览第 2 张'])
    await expect(current).toHaveAttribute('aria-label', '第 1 张')
    await window.keyboard.press('Escape')
    await expect(peek).toBeHidden()
    await window.mouse.move(2, 2)
    await other.focus()
    await expect(peek).toBeVisible()
    await expect(current).toHaveAttribute('aria-label', '第 1 张')
    await other.blur()
    await expect(peek).toBeHidden()
    await other.click()
    await expect(current).toHaveAttribute('aria-label', '第 2 张')
    await expect(peek).toBeHidden()
  } finally {
    await app.close()
  }
})

test('C with one picture of four results compares the one it shows with the next, by their numbers', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    await window.keyboard.press('c')
    const compare = window.getByRole('dialog', { name: '对比' })
    await expect(compare.locator('.compare-slot')).toHaveCount(2)
    await expect(compare.locator('.compare-label')).toContainText(['第 1 张，当前', '第 2 张'])
  } finally {
    await app.close()
  }
})

test('R reviews the results of a picture, and → → Enter makes the third one the picture shows', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    await window.keyboard.press('r')
    const review = window.getByRole('dialog', { name: '浏览结果' })
    await expect(review.locator('.review-label')).toContainText('1 / 4')
    await window.keyboard.press('ArrowRight')
    await window.keyboard.press('ArrowRight')
    await expect(review.locator('.review-label')).toContainText('3 / 4')
    await window.keyboard.press('Enter')
    await expect(review).toHaveCount(0)
    await expect(inspectorOf(window).locator('.card2d-strip button.current')).toHaveAttribute('aria-label', '第 3 张')
  } finally {
    await app.close()
  }
})

test('the review’s 网格 button stays put from the result the picture shows to another', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    await window.keyboard.press('r')
    const review = window.getByRole('dialog', { name: '浏览结果' })
    const grid = review.getByRole('button', { name: /^网格/ })
    const pick = review.getByRole('button', { name: /^设为当前/ })
    await expect(review.locator('.review-label')).toContainText('1 / 4')
    await expect(pick).toHaveCount(0)
    const shown = await grid.boundingBox()
    await window.keyboard.press('ArrowRight')
    await expect(review.locator('.review-label')).toContainText('2 / 4')
    await expect(pick).toBeVisible()
    expect((await grid.boundingBox())?.x).toBeCloseTo(shown?.x ?? NaN, 0)
  } finally {
    await app.close()
  }
})

test('the review’s 设为当前, with no liked result to set while only liked ones show, looks as greyed as it is', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    await window.keyboard.press('r')
    const review = window.getByRole('dialog', { name: '浏览结果' })
    await window.keyboard.press('ArrowRight')
    const pick = review.getByRole('button', { name: /^设为当前/ })
    const lit = await pick.evaluate((e) => getComputedStyle(e).backgroundColor)
    await window.keyboard.press('f')
    await expect(review.getByText('还没有喜欢的结果')).toBeVisible()
    await expect(pick).toBeDisabled()
    // Once its glow has faded out, which it does over the pill's transition.
    await expect.poll(() => pick.evaluate((e) => getComputedStyle(e).boxShadow)).toBe('none')
    expect(await pick.evaluate((e) => getComputedStyle(e).backgroundColor)).not.toBe(lit)
  } finally {
    await app.close()
  }
})

test('review has its own way back in the top left, and the tool rail is hidden until it is taken', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    await window.keyboard.press('r')
    const review = window.getByRole('dialog', { name: '浏览结果' })
    await expect(review.locator('.review-label')).toContainText('1 / 4')
    await expect(window.getByRole('navigation', { name: '工具' })).toHaveCount(0)
    await window.getByRole('button', { name: /^回到画布/ }).click()
    await expect(review).toHaveCount(0)
    await expect(window.getByRole('navigation', { name: '工具' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('→ in review slides the strip in from the right, frame by frame, to the next result', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    await window.keyboard.press('r')
    const review = window.getByRole('dialog', { name: '浏览结果' })
    await expect(review.locator('.review-label')).toContainText('1 / 4')
    // Where the strip is on each frame from before the key until it has settled, or for two seconds of frames. The key
    // waits until the first frame is recorded: pressed sooner, the whole slide can pass before the recording starts.
    const recording = await review.locator('.review-strip').evaluateHandle(
      (strip) =>
        new Promise<{ moved: Promise<number[]> }>((started) => {
          const at: number[] = []
          const moved = new Promise<number[]>((done) => {
            const frame = () => {
              const transform = getComputedStyle(strip).transform
              at.push(transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m41)
              if (at.length === 1) started({ moved })
              const settled = at.some((x) => x !== 0) && strip.getAnimations().length === 0
              if (settled || at.length > 120) done(at)
              else requestAnimationFrame(frame)
            }
            requestAnimationFrame(frame)
          })
        }),
    )
    await window.keyboard.press('ArrowRight')
    const at = await recording.evaluate((r) => r.moved)
    await expect(review.locator('.review-label')).toContainText('2 / 4')
    const along = at.filter((x) => x !== 0)
    expect(new Set(along).size).toBeGreaterThanOrEqual(2)
    expect(along.every((x) => x > 0)).toBe(true)
    expect(along).toEqual(along.toSorted((a, b) => b - a))
  } finally {
    await app.close()
  }
})

test('the review grid shows every result, and a like given there shows on the canvas once Escape brings it back', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    await inspectorOf(window)
      .getByRole('button', { name: /^浏览全部/ })
      .click()
    const review = window.getByRole('dialog', { name: '浏览结果' })
    await window.keyboard.press('g')
    await expect(review.locator('.review-slot')).toHaveCount(4)
    await window.keyboard.press('l')
    await expect(review.locator('.review-liked')).toHaveCount(1)
    await window.keyboard.press('Escape')
    await expect(review).toHaveCount(0)
    await expect(node(window, '雾中灯塔').getByRole('img', { name: '喜欢', exact: true })).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('the wheel over a review leaves the canvas behind it where it was', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makeFour(window, '雾中灯塔')
    const picture = node(window, '雾中灯塔')
    const before = await picture.boundingBox()
    await window.keyboard.press('r')
    const review = window.getByRole('dialog', { name: '浏览结果' })
    await expect(review.locator('.review-label')).toContainText('1 / 4')
    const size = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move((size[0] ?? 0) / 2, (size[1] ?? 0) / 2)
    for (let i = 0; i < 3; i++) await window.mouse.wheel(0, 100)
    await window.keyboard.press('Escape')
    await expect(review).toHaveCount(0)
    const after = await picture.boundingBox()
    expect(after?.width).toBeCloseTo(before?.width ?? 0, 0)
    expect(after?.x).toBeCloseTo(before?.x ?? 0, 0)
  } finally {
    await app.close()
  }
})

/** The title of the recipe bar's 对比 chip. */
const COMPARE = '同时用其他模型生成'
/** The ⚙ of a new picture's card, which holds what it makes and the models it is made with too, among its settings. */
const DRAFT_MORE = '更多设置'

test('a model two backends offer asks once where it runs, runs there, and keeps the choice for it', async () => {
  const home = newHome()
  const env = { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/backends', import.meta.url)) }
  const first = await launch(home, env)
  const lines: string[] = []
  first.process().stdout?.on('data', (chunk: Buffer) => lines.push(...chunk.toString().split('\n')))
  try {
    const window = await first.firstWindow()
    await draftAt(window, [0.3, 0.2])
    const card = window.locator('.draft-card')
    // The 运行于 chip, beside 模型.
    const where = card.locator('.card2d-chips .chip').nth(1)
    await expect(where).toHaveText('未选运行位置')
    await expect(card.locator('.card2d-warn')).toHaveText('在哪里运行')
    await card.locator('[data-tip^="模型："]').click()
    await window.getByRole('menuitemradio', { name: 'MOSS-Image SFT' }).click()
    await expect(window.getByText('「MOSS-Image SFT」在哪里运行')).toBeVisible()
    const choices = window.locator('.places')
    const twin = choices.getByRole('menuitemradio', { name: '第二个演示后端' })
    await expect(twin).toContainText('FP16')
    await expect(twin).toContainText('暂无实测')
    await expect(choices).not.toContainText(/最快|最省显存|本机实测/)
    const more = choices.getByRole('menuitem', { name: '更多运行方案' })
    await expect(more).toHaveAttribute('aria-expanded', 'false')
    await expect(choices.getByText('Q4_K')).toHaveCount(0)
    await more.click()
    await expect(more).toHaveAttribute('aria-expanded', 'true')
    const alternative = choices.locator('.place-option').filter({ hasText: 'Q4_K' })
    await expect(alternative.getByText('Q4_K')).toBeVisible()
    await expect(alternative.getByText('GGUF')).toBeVisible()
    await expect(alternative.getByText('另需下载 1.5 GB')).toBeVisible()
    await expect(alternative.getByRole('button', { name: '去获取模型' })).toBeVisible()
    // The second file is not a third choice and opening it did not silently switch where the model runs.
    await expect(choices.getByRole('menuitemradio')).toHaveCount(2)
    await expect(where).toHaveText('未选运行位置')
    await twin.click()
    await expect(where).toHaveText('第二个演示后端')
    await card.locator('.card2d-field').click()
    await window.keyboard.type('灯塔')
    await window.keyboard.press('Enter')
    await expect(node(window, '灯塔')).toBeVisible()
    await expect.poll(() => lines).toContain('[test.twin] drew "灯塔"')
    // Selected again, its card says where its model runs.
    await node(window, '灯塔').click()
    await window.keyboard.press('Escape')
    await expect(window.locator('.node.selected')).toHaveCount(0)
    await node(window, '灯塔').click()
    await openCard(node(window, '灯塔'))
    await expect(node(window, '灯塔').getByRole('button', { name: '第二个演示后端', exact: true })).toBeVisible()
  } finally {
    await first.close()
  }
  // After a restart the picture's model still runs there, without asking.
  const second = await launch(home, env)
  try {
    const window = await second.firstWindow()
    await node(window, '灯塔').click()
    await openCard(node(window, '灯塔'))
    await expect(node(window, '灯塔').getByRole('button', { name: '第二个演示后端', exact: true })).toBeVisible()
    await expect(node(window, '灯塔').locator('.card2d-run')).toBeEnabled()
    await expect(node(window, '灯塔').locator('.card2d-go')).not.toHaveClass(/\bblocked\b/)
    // The same disclosure takes the user to the actual download, not another model picker.
    await node(window, '灯塔').getByRole('button', { name: '第二个演示后端', exact: true }).click()
    await window.getByRole('menuitem', { name: '更多运行方案' }).click()
    const alternative = window.locator('.place-option').filter({ hasText: 'Q4_K' })
    await alternative.getByRole('button', { name: '去获取模型' }).click()
    const offered = window.locator('.models-offered .library-name', { hasText: 'MOSS-Image SFT Q4' })
    await expect(offered).toBeVisible()
    await expect(offered).toBeInViewport()
  } finally {
    await second.close()
  }
})

test('a recipe made with a second model too lands as two pictures, which compare side by side by model once made', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await draftAt(window, [0.3, 0.15])
    await window.keyboard.type('雾中灯塔')
    const card = window.locator('.draft-card')
    await card.locator(`[data-tip="${DRAFT_MORE}"]`).click()
    await window.getByRole('menuitemcheckbox', { name: '同时用 MOSS-Image Base 高 生成' }).click()
    await window.keyboard.press('Escape')
    await expect(card.locator(`[data-tip="${DRAFT_MORE}"]`)).toHaveText('对比 1')
    await card.getByRole('button', { name: '生成', exact: true }).click()

    const compare = window.getByRole('dialog', { name: '对比' })
    await expect(compare.locator('.compare-slot')).toHaveCount(2, TWO_RUNS)
    const labels = compare.locator('.compare-label')
    await expect(labels.nth(0).locator('.ui-chip')).toHaveText(['MOSS-Image SFT', '高', '演示引擎'])
    await expect(labels.nth(1).locator('.ui-chip')).toHaveText(['MOSS-Image Base', '高', '演示引擎'])
    await window.keyboard.press('Escape')
    await expect(compare).toHaveCount(0)
    await expect(node(window, '雾中灯塔')).toHaveCount(2)
  } finally {
    await app.close()
  }
})

test('a node of a type no plugin provides shows as a card naming the plugin, which moves and deletes like a picture', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const created = await window.evaluate(async () => {
      const args = { type: 'someone.thing/box', position: { x: 0, y: 0 }, params: {} }
      const res = await fetch('/rpc/execute', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([{ command: 'node.create', args }]),
      })
      return ((await res.json()) as { ok: boolean }).ok
    })
    expect(created).toBe(true)
    const card = window.locator('.node.missing')
    await expect(card).toContainText('插件「someone.thing」未安装')

    const before = (await card.boundingBox())!
    // On its title row, inside the room the card's wrapper leaves around it.
    await window.mouse.move(before.x + 60, before.y + 24)
    await window.mouse.down()
    await window.mouse.move(before.x + 160, before.y + 24, { steps: 5 })
    await window.mouse.up()
    await expect(card).toHaveClass(/selected/)
    await expect.poll(async () => (await card.boundingBox())!.x).toBeGreaterThan(before.x + 50)

    await card.getByRole('button', { name: '删除' }).click()
    await expect(card).toHaveCount(0)
    await window.keyboard.press('Control+z')
    await expect(card).toContainText('插件「someone.thing」未安装')
  } finally {
    await app.close()
  }
})

test('the run shortcut makes a picture with the models picked in its bar too', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.15], '海边的灯塔')
    await expect(node(window, '海边的灯塔')).toBeVisible()
    const params = await openParams(window)
    await params.getByRole('button', { name: '对比模型', exact: true }).click()
    await params.locator(`[data-tip="${COMPARE}"]`).click()
    await window.getByRole('menuitemcheckbox', { name: '同时用 MOSS-Image Base 高 生成' }).click()
    await window.keyboard.press('Escape')
    await window.keyboard.press('Control+Enter')
    await expect(window.getByRole('dialog', { name: '对比' }).locator('.compare-slot')).toHaveCount(2, TWO_RUNS)
  } finally {
    await app.close()
  }
})

test('a 2 × 2 sweep of CFG and seed lands as a frame of four pictures named by their values', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '海边的灯塔')
    await expect(node(window, '海边的灯塔')).toBeVisible()
    const bar = await openParams(window)
    await bar.getByRole('button', { name: '对比参数', exact: true }).click()
    await bar.getByLabel('横轴的值').fill('3, 5')
    await bar.locator('[data-tip="纵轴参数"]').click()
    await window.getByRole('menuitemradio', { name: '种子' }).click()
    await bar.getByLabel('纵轴的值').fill('1, 2')
    await expect(bar.locator('.sweep-foot')).toContainText('2 × 2 = 4 张')
    await bar.getByRole('button', { name: '生成网格' }).click()

    await expect(window.locator('.frame .frame-name')).toHaveText('对比参数：CFG × 种子')
    await expect(window.locator('.node')).toHaveCount(5)
    // Runs go one at a time, so the last of four lands after about four fake runs.
    for (const name of ['CFG 3 种子 1', 'CFG 5 种子 1', 'CFG 3 种子 2', 'CFG 5 种子 2'])
      await expect(node(window, name)).toBeVisible({ timeout: 20_000 })
    // The selected cell's title stays clickable while the pointer is over a neighbour.
    const titleHits = (name: string) =>
      node(window, name)
        .locator('.card2d-title')
        .evaluate((el) => {
          const r = el.getBoundingClientRect()
          return !!el.closest('.node')?.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
        })
    const hits = []
    for (const [hovered, name] of [
      ['CFG 5 种子 1', 'CFG 3 种子 1'],
      ['CFG 3 种子 1', 'CFG 5 种子 1'],
      ['CFG 3 种子 1', 'CFG 3 种子 2'],
      ['CFG 5 种子 1', 'CFG 5 种子 2'],
    ] as const) {
      await media(window, name).click()
      await media(window, hovered).hover()
      await expect(node(window, name).getByText(name, { exact: true })).toBeVisible()
      hits.push(await titleHits(name))
    }
    expect(hits).toEqual([true, true, true, true])
  } finally {
    await app.close()
  }
})

test('a selected picture with results or a failure keeps to its footprint, clear of the cell below, and its open strip to its picture', async () => {
  // A picture, a copy that fails and a grid of six make it.
  test.slow()
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 971))
    await expect.poll(() => window.evaluate(() => [innerWidth, innerHeight])).toEqual([1600, 971])
    // Two at a time, so each cell of the grid has two results too.
    await draftAt(window, [0.4, 0.3])
    await window.keyboard.type('海边的灯塔')
    const draft = window.locator('.draft-card')
    await askFor(window, 2)
    await draft.getByRole('button', { name: '生成', exact: true }).click()
    await node(window, '海边的灯塔').locator('.card2d-media').click()
    await expect((await openParams(window)).getByRole('button', { name: /^第 \d 张/ })).toHaveCount(2, TWO_RUNS)

    // A copy asks for more pixels than the stand-in engine has memory for, and fails as a real engine would.
    await window.locator('.toolbar2d').getByRole('button', { name: '更多', exact: true }).click()
    await window.getByText('复制参数', { exact: true }).click()
    await expect(window.locator('.toasts p', { hasText: '已复制 1 张图片的参数' })).toBeVisible()
    await resizeCopiedRecipes(app, 2560)
    await window.mouse.move(1200, 300)
    await window.keyboard.press('Control+v')
    await expect(node(window, '海边的灯塔')).not.toHaveClass(/\bselected\b/)
    const copy = window.locator('.node.selected')
    const run = copy.locator('button.card2d-run')
    // What the run button says decides whether its row wraps, so the heights are taken once the engine has answered.
    await expect(run).toHaveAttribute('data-tip', /^无法生成：显存不足/)
    const worldHeight = async () => {
      const { z } = await stillCamera(window)
      return ((await copy.locator('.card2d-box').boundingBox())?.height ?? 0) / z
    }
    const fresh = await worldHeight()
    await window.keyboard.press('Control+Enter')
    await expect(copy.locator('.card2d-error')).toBeVisible(TWO_RUNS)
    await expect(run).toHaveAttribute('data-tip', /^无法生成：显存不足/)
    expect(await worldHeight()).toBeCloseTo(fresh, 0)

    await node(window, '海边的灯塔').locator('.card2d-media').click()
    const bar = await openParams(window)
    await bar.getByRole('button', { name: '对比参数', exact: true }).click()
    await bar.getByLabel('横轴的值').fill('3, 5, 7')
    await bar.locator('[data-tip="纵轴参数"]').click()
    await window.getByRole('menuitemradio', { name: '种子' }).click()
    await bar.getByLabel('纵轴的值').fill('1, 2')
    await bar.getByRole('button', { name: '生成网格' }).click()
    for (const name of ['CFG 3 种子 1', 'CFG 5 种子 1', 'CFG 7 种子 1', 'CFG 3 种子 2', 'CFG 5 种子 2', 'CFG 7 种子 2'])
      await expect(node(window, name)).toBeVisible({ timeout: 30_000 })
    // The top-left cell fitted, then at 100 % and a step out, 67 %, where the cards still draw their text in full.
    const cell = node(window, 'CFG 3 种子 1')
    await cell.locator('.card2d-media').click()
    await window.keyboard.press('Shift+Digit2')
    await stillCamera(window)
    await window.keyboard.press('Control+0')
    await stillCamera(window)
    await window.getByRole('button', { name: /^缩小/ }).click()
    await stillCamera(window)
    await expect(cell).toHaveAttribute('data-tier', 'full')
    await openCard(cell)
    // Its two show side by side once they are made, until one is picked, and its strip then lists them; if they are
    // listed already, this shows the first, which the cell shows already.
    await cell.getByRole('button', { name: '第 1 张', exact: true }).click()
    const strip = cell.locator('.card2d-strip')
    await expect(strip.getByRole('button', { name: /^第 \d 张/ })).toHaveCount(2)
    const box = async (locator: Locator) => (await locator.boundingBox())!
    const next = node(window, 'CFG 3 种子 2')
    // Check the whole card and its reserved title row, excluding the transparent padding around the node.
    const [shown, picture] = await Promise.all([box(strip), box(cell.locator('.card2d-media'))])
    await window.keyboard.press('Escape')
    await expect(strip).toHaveCount(0)
    await expect(cell).toHaveClass(/\bselected\b/)
    const [card, below, titleTop] = await Promise.all([
      box(cell.locator('.card2d-box')),
      box(next.locator('.card2d-stack')),
      next.locator('.card2d-title').evaluate((el) => el.getBoundingClientRect().top),
    ])
    expect(shown.y + shown.height).toBeLessThanOrEqual(picture.y + picture.height + 0.5)
    expect(overlap(card, below)).toBe(false)
    expect(card.y + card.height).toBeLessThanOrEqual(titleTop)
  } finally {
    await app.close()
  }
})

test('the toolbar of a cell in the top row of a grid keeps off the grid’s name', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '海边的灯塔')
    await expect(node(window, '海边的灯塔')).toBeVisible()
    const bar = await openParams(window)
    await bar.getByRole('button', { name: '对比参数', exact: true }).click()
    await bar.getByLabel('横轴的值').fill('3, 5')
    await bar.locator('[data-tip="纵轴参数"]').click()
    await window.getByRole('menuitemradio', { name: '种子' }).click()
    await bar.getByLabel('纵轴的值').fill('1, 2')
    await bar.getByRole('button', { name: '生成网格' }).click()
    await expect(node(window, 'CFG 3 种子 1')).toBeVisible({ timeout: 20_000 })
    // Everything in the window, then a step further out, so there is room above the grid for the toolbar.
    await window.keyboard.press('Escape')
    await window.keyboard.press('Shift+Digit1')
    await stillCamera(window)
    await window.getByRole('button', { name: /^缩小/ }).click()
    await stillCamera(window)
    await node(window, 'CFG 3 种子 1').click()
    const toolbar = window.locator('.toolbar2d-pill')
    await expect(toolbar).toBeVisible()
    await stillCamera(window)
    expect(overlap(await toolbar.boundingBox(), await window.locator('.frame .frame-name').boundingBox())).toBe(false)
  } finally {
    await app.close()
  }
})

test('a sweep of one model at two 质量 levels lands as two pictures named by their level', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.3, 0.3], '海边的灯塔')
    await expect(node(window, '海边的灯塔')).toBeVisible()
    const bar = await openParams(window)
    await bar.getByRole('button', { name: '对比参数', exact: true }).click()
    await bar.locator('[data-tip="横轴参数"]').click()
    await window.getByRole('menuitemradio', { name: '模型' }).click()
    await bar.locator('[data-tip="纵轴参数"]').click()
    await window.getByRole('menuitemradio', { name: '质量' }).click()
    await bar.locator('[data-tip="纵轴的质量"]').click()
    await window.getByRole('menuitemcheckbox', { name: /^最高/ }).click()
    await window.keyboard.press('Escape')
    await expect(bar.locator('.sweep-foot')).toContainText('1 × 2 = 2 张')
    await bar.getByRole('button', { name: '生成网格' }).click()

    await expect(window.locator('.frame .frame-name')).toHaveText('对比参数：模型 × 质量')
    for (const name of ['MOSS-Image SFT 高', 'MOSS-Image SFT 最高']) await expect(node(window, name)).toBeVisible(TWO_RUNS)
  } finally {
    await app.close()
  }
})

test('a click on a search hit selects it once the camera is there', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.15, 0.3], '海边的灯塔')
    await makePicture(window, [0.85, 0.3], '雪山下的木屋')
    await expect(node(window, '雪山下的木屋')).toBeVisible(TWO_RUNS)
    await window.keyboard.press('Control+f')
    await window.getByRole('textbox', { name: '搜索画布' }).fill('灯塔')
    await window.locator('.flyout .hit').click()
    await expect(node(window, '海边的灯塔')).toHaveClass(/\bselected\b/)
    await expect(node(window, '雪山下的木屋')).not.toHaveClass(/\bselected\b/)
  } finally {
    await app.close()
  }
})

test('a search hit for a long description fits the panel, with no sideways scroll', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.3], 'a cozy reading nook by a rainy window, warm lamp light, soft film grain')
    await window.keyboard.press('Control+f')
    await window.getByRole('textbox', { name: '搜索画布' }).fill('light')
    await expect(window.locator('.flyout .hit-match')).toHaveCount(1)
    expect(await window.locator('.flyout').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
  } finally {
    await app.close()
  }
})
