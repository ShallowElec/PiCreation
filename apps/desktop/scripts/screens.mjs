// Captures the built app in named states, one PNG each, for a person to judge the composition at a milestone checkpoint
// (.github/ISSUE_TEMPLATE/checkpoint.yml). It asserts nothing; a state it cannot reach stops it with Playwright's error.
// Run after `pnpm build`: node apps/desktop/scripts/screens.mjs <folder>
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { makePicture, newHome, node, start, startKernel } from '../e2e/app.ts'

const [folder] = process.argv.slice(2)
if (!folder) {
  console.error('usage: node apps/desktop/scripts/screens.mjs <folder>')
  process.exit(2)
}
const out = resolve(folder)
mkdirSync(out, { recursive: true })

/** The size the checkpoint judges the desktop at: a wide screen, where holes and lopsided weight show most. */
const WIDTH = 2000
const HEIGHT = 1080
// Longer than the longest move the app makes (a picture developing, 1.8 s), so each shot shows a state at rest; the
// star field twinkles forever, so waiting for two equal frames would never end.
const REST_MS = 2000

async function shot(page, name) {
  await page.waitForTimeout(REST_MS)
  const path = join(out, `${name}.png`)
  await page.screenshot({ path })
  console.log(path)
}

/** The app with `env` over the fake backend, its window at the checkpoint's size. */
async function desktop(env, use) {
  const app = await start(newHome(), env)
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]?.setContentSize(w, h), [WIDTH, HEIGHT])
    await window.waitForFunction(([w, h]) => globalThis.innerWidth === w && globalThis.innerHeight === h, [WIDTH, HEIGHT])
    await window.locator('.canvas').waitFor()
    await use(window)
  } finally {
    await app.close()
  }
}

/** Drags a line from `from`'s port to the socket of `to` that lies at `at`, a share of its box, and waits for `role`. */
async function link(window, from, to, at, role) {
  const box = await to.boundingBox()
  if (!box) throw new Error('the picture to link to has no box')
  await from.hover()
  await from.locator('.port').hover()
  await window.mouse.down()
  await window.mouse.move(box.x + box.width * at[0], box.y + box.height * at[1], { steps: 8 })
  await to.locator('.socket.on', { hasText: role }).waitFor()
  await window.mouse.up()
}

/** Clicks empty canvas, so the canvas has the keys and nothing is selected. */
const clearSelection = (window) => window.mouse.click(40, HEIGHT / 2)

// Without the demo backend nothing here can make a picture yet, so the empty canvas shows the ways to start.
await desktop({ PICREATION_FAKE_BACKEND: '' }, async (window) => {
  await window.getByRole('region', { name: '开始', exact: true }).waitFor()
  await shot(window, 'onboarding')
})

await desktop({}, async (window) => {
  const lighthouse = node(window, '雾中灯塔')
  const cabin = node(window, '海边的小屋')
  const both = node(window, '灯塔旁的小屋')
  await makePicture(window, [0.25, 0.25], '雾中灯塔')
  await lighthouse.waitFor()
  await makePicture(window, [0.25, 0.65], '海边的小屋')
  await cabin.waitFor()
  await makePicture(window, [0.6, 0.4], '灯塔旁的小屋')
  await both.waitFor()
  // The upper and lower ends of a picture's left side are its 参考 and 构图 sockets (canvas.e2e.ts drops lines there too).
  await link(window, lighthouse, both, [0, 1 / 6], '参考')
  await link(window, cabin, both, [-0.1, 5 / 6], '构图')
  await clearSelection(window)
  await shot(window, 'lines')

  await both.click()
  await window.keyboard.press('Enter')
  await window.locator('.pulled.shown').waitFor()
  await shot(window, 'depth')
  await window.keyboard.press('Escape')
  await window.locator('.layer[data-layer]').first().waitFor({ state: 'detached' })

  await clearSelection(window)
  await window.keyboard.press('Control+a')
  await window.keyboard.press('c')
  const compare = window.getByRole('dialog', { name: '对比' })
  await compare.waitFor()
  await shot(window, 'compare')
  await window.keyboard.press('Escape')
  await compare.waitFor({ state: 'detached' })

  await clearSelection(window)
  await window.keyboard.press('Control+a')
  await window.keyboard.press('Control+e')
  const exporting = window.getByRole('dialog', { name: '导出' })
  await exporting.waitFor()
  await shot(window, 'export')
  await window.keyboard.press('Escape')
  await exporting.waitFor({ state: 'detached' })

  // The projects' place today is the 项目 flyout of the corner menu.
  await window.getByRole('button', { name: '菜单' }).click()
  await window.getByRole('button', { name: '项目', exact: true }).click()
  await window.getByRole('button', { name: '打开项目…' }).waitFor()
  await shot(window, 'library')

  await window.getByRole('button', { name: '设置', exact: true }).click()
  await window.getByRole('dialog', { name: '设置' }).waitFor()
  await shot(window, 'settings')
})

// A phone reaches the kernel through its browser; Chrome's phone emulation stands in for one.
const { kernel, url } = await startKernel(newHome())
let browser
try {
  browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true })
  await page.goto(url)
  await makePicture(page, [0.5, 0.35], '雾中灯塔')
  await node(page, '雾中灯塔').waitFor()
  await shot(page, 'phone')
} finally {
  await browser?.close()
  // Exiting removes the kernel's home (newHome), so the kernel must be done writing to it first.
  const exited = new Promise((resolve) => kernel.once('exit', resolve))
  kernel.kill('SIGTERM')
  await exited
}
// The Xvfb that `start` runs on Linux (see e2e/app.ts) keeps the event loop alive; exiting closes its watchdog's pipe, which stops it.
process.exit(0)
